import { expand, log, errorResult, readableByOthers, backoffMs, unknownKeys, readSecretFile, MAX_TIMER_MS } from "./util.mjs";
import { accountNames, allowed } from "./accounts.mjs";
import { breakerOf, PROBE_GRACE_MS } from "./breaker.mjs";
import { safeFetch } from "./ssrf.mjs";

// Optional usage lookup for a pool: one HTTP GET per member, refreshed lazily (only when a pool call finds the data older than ttlMs).
const USAGE_KEYS = ["url", "keyFile", "used", "remaining", "limit", "headers", "minRemaining", "ttlMs", "skipAbovePct", "cost"];
const POOL_KEYS = ["members", "strategy", "usage", "failoverMatch", "tools", "cooldownMs"];

export function loadUsage(raw, at, fail) {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail(`${at}: usage must be an object`);
  unknownKeys(raw, USAGE_KEYS, `${at}: usage: `, fail);
  // A complete URL: the bare scheme prefix ("https://") would pass a prefix check and only fail at lookup time.
  let urlOk = typeof raw.url === "string";
  if (urlOk) { try { const x = new URL(raw.url); urlOk = (x.protocol === "http:" || x.protocol === "https:") && !!x.hostname; } catch { urlOk = false; } }
  if (!urlOk) fail(`${at}: usage.url must be an http(s) URL with a host`);
  if (typeof raw.keyFile !== "string" || !raw.keyFile) fail(`${at}: usage.keyFile must name a file holding the member's key ({account} is replaced)`);
  for (const k of ["limit", ...(raw.remaining === undefined ? ["used"] : [])]) if (typeof raw[k] !== "string" || !raw[k]) fail(`${at}: usage.${k} must be a dot path into the JSON response`);
  if (raw.remaining !== undefined && (typeof raw.remaining !== "string" || !raw.remaining || raw.used !== undefined)) fail(`${at}: usage.remaining must be a dot path and cannot be combined with usage.used`);
  const headers = raw.headers ?? { Authorization: "Bearer {key}" };
  if (typeof headers !== "object" || headers === null || Array.isArray(headers) || Object.values(headers).some((v) => typeof v !== "string")) fail(`${at}: usage.headers must map header names to strings ({key} is replaced)`);
  const num = (k, d, ok) => { const v = raw[k] ?? d; if (typeof v !== "number" || !Number.isFinite(v) || !ok(v)) fail(`${at}: usage.${k} is out of range`); return v; };
  return {
    url: raw.url, keyFile: raw.keyFile, used: raw.used, remaining: raw.remaining, limit: raw.limit, headers,
    minRemaining: num("minRemaining", 0, (v) => v >= 0),
    ttlMs: num("ttlMs", 1800000, (v) => v >= 1000),
    skipAbovePct: num("skipAbovePct", 95, (v) => v > 0 && v <= 100),
    cost: num("cost", 1, (v) => v >= 0),
  };
}

// Typical login/permission error texts. A failoverMatch that matches one of these is warned about at load (not refused:
// some providers do report quota as 403), because a logged-out member would be cooled down as if out of quota.
export const AUTH_SAMPLES = ["401 Unauthorized", "403 Forbidden", "Unauthorized: missing or invalid API key", "invalid_grant", "Authentication required", "token has expired"];

// A half-open probe older than the upstream's call timeout plus this grace is treated as lost, so a probe that never
// settles cannot keep its member out of rotation for good.
export { PROBE_GRACE_MS };
// Probe tokens are counters, not clock readings (a wall-clock step back must not make two probes share one).
let probeSeq = 0;
const probeLive = (s, c, now) => c.probing && now - (c.probeAt ?? 0) < (s.u.callTimeoutMs ?? 300000) + PROBE_GRACE_MS;

// Account pools: a selector value that rotates over member accounts and fails over on quota errors (opt-in per upstream).
// With report, every problem is passed to it (first one per pool); without, they are printed and the process exits.
const STOP = new Error("pool config error");

export function loadPools(u, report) {
  const raw = u.pools ?? {};
  const errors = [];
  const fail = (m) => { errors.push(`upstream ${u.name}: ${m}`); throw STOP; };
  const pools = new Map();
  const done = () => {
    if (!errors.length) return pools;
    if (report) { errors.forEach((m) => report(m)); return pools; }
    for (const m of errors) console.error(m);
    process.exit(1);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { errors.push(`upstream ${u.name}: pools must be an object`); return done(); }
  const accounts = accountNames(u);
  const scan = !Array.isArray(u.accounts) && !!u.accounts?.root;
  for (const [name, p] of Object.entries(raw)) {
    try { loadPool(name, p); } catch (e) { if (e !== STOP) throw e; }
  }
  return done();

  function loadPool(name, p) {
    const at = `pool "${name}"`;
    if (p !== null && typeof p === "object" && !Array.isArray(p)) unknownKeys(p, POOL_KEYS, `${at}: `, (m) => errors.push(`upstream ${u.name}: ${m}`));
    if (!/^[A-Za-z0-9_-]+$/.test(name)) fail(`${at}: name must match [A-Za-z0-9_-]+`);
    if (accounts.includes(name)) fail(`${at}: name collides with an account of the same name`);
    const members = p?.members;
    if (!Array.isArray(members) || !members.length || members.some((m) => typeof m !== "string") || new Set(members).size !== members.length)
      fail(`${at}: members must be a non-empty list of distinct account names`);
    for (const m of members) {
      if (Object.hasOwn(raw, m)) fail(`${at}: member "${m}" is a pool; pools cannot be nested`);
      if (!accounts.includes(m)) {
        if (!scan) fail(`${at}: unknown member account "${m}"`);
        log("warning:", at, "member", m, "is not a discovered account yet; skipped until it appears");
      }
    }
    const strategy = p.strategy ?? "round-robin";
    if (!["round-robin", "sticky", "most-remaining"].includes(strategy)) fail(`${at}: strategy must be "round-robin", "sticky" or "most-remaining"`);
    const usage = loadUsage(p.usage, at, fail);
    if (strategy === "most-remaining" && !usage) fail(`${at}: strategy "most-remaining" needs a usage block`);
    if (typeof p.failoverMatch !== "string" || !p.failoverMatch) fail(`${at}: failoverMatch (regex for the quota error text) is required`);
    let re;
    try { re = new RegExp(p.failoverMatch); } catch (e) { fail(`${at}: failoverMatch is not a valid regex: ${e.message}`); }
    const authHit = AUTH_SAMPLES.find((x) => re.test(x));
    if (authHit) log("warning:", at, "failoverMatch", JSON.stringify(p.failoverMatch), "also matches login errors such as", JSON.stringify(authHit) + "; a logged-out member would be cooled down as if it were out of quota");
    if (!Array.isArray(p.tools) || !p.tools.length || p.tools.some((t) => typeof t !== "string" || !t))
      fail(`${at}: tools must list the tool names that may be retried on another member (there is no default, for safety)`);
    const cooldownMs = p.cooldownMs ?? 3600000;
    // Bounded: Date.now() + cooldownMs must stay a representable date (the cooldown end is printed as an ISO time).
    if (typeof cooldownMs !== "number" || !Number.isFinite(cooldownMs) || cooldownMs <= 0 || cooldownMs > MAX_TIMER_MS) fail(`${at}: cooldownMs must be a positive number of milliseconds, at most ${MAX_TIMER_MS}`);
    pools.set(name, { name, members, strategy, re, cooldownMs, tools: new Set(p.tools), cursor: 0, usage, inflight: null });
  }
}

// Why a member cannot take a call right now, or null if it can. A member whose cooldown has expired is half-open:
// exactly one call may probe it, concurrent calls skip it until the probe finishes.
export function memberState(s, m, toolName, now, pool, failTtlMs) {
  if (!accountNames(s.u).includes(m)) return { why: "missing" };
  if (!allowed(s.u, m, toolName)) return { why: "denied" };
  const f = s.failures.get(m);
  if (f && now - f.at < backoffMs(failTtlMs, f.n)) return { why: "failed", until: f.at + backoffMs(failTtlMs, f.n) };
  const brk = breakerOf(s)?.peek(m);
  if (brk) return { why: "breaker", until: brk.until };
  const c = s.cool.get(m);
  if (c && (c.until > now || probeLive(s, c, now))) return { why: "cooling", until: c.until, probing: probeLive(s, c, now) };
  const u = pool?.usage && usageOf(s, pool, m, now);
  if (u && pool.usage.minRemaining > 0 && u.limit - u.used < pool.usage.minRemaining) return { why: "low", used: u.used, limit: u.limit };
  if (u && u.limit > 0 && (u.used / u.limit) * 100 >= pool.usage.skipAbovePct) return { why: "low", used: u.used, limit: u.limit };
  return null;
}

// A usage snapshot is only valid for the exact lookup that produced it (url, key file, paths, headers): two pools that
// share a member, or a reload that points a pool elsewhere, must not read each other's numbers.
export const usageSig = (cfg, m) => JSON.stringify([cfg.url, expand(cfg.keyFile.replaceAll("{account}", () => m)), cfg.used ?? null, cfg.remaining ?? null, cfg.limit, cfg.headers]);
// Data older than this many ttlMs is not trusted: a long usage-service outage must not keep a member blocked on the
// last reading it ever got (its quota has probably reset), so a failed lookup never blocks a call.
export const USAGE_MAX_AGE_TTLS = 2;
// s.usage and s.usageTry hold, per account, one slot per lookup signature: a failed or alternating lookup of one pool must
// not hide or evict another pool's independent reading of the same member.
const slotOf = (map, m) => { let x = map.get(m); if (!x) map.set(m, (x = new Map())); return x; };
function usageOf(s, pool, m, now = Date.now()) {
  const u = s.usage.get(m)?.get(usageSig(pool.usage, m));
  if (!u || now - u.at > pool.usage.ttlMs * USAGE_MAX_AGE_TTLS) return undefined;
  return u;
}
// Drops the slots of lookup configurations no pool uses any more (a reload pointed the pool elsewhere).
function pruneUsage(s, pool, m) {
  const liveSigs = new Set([...(s.pools?.values() ?? [pool])].filter((p) => p.usage && p.members.includes(m)).map((p) => usageSig(p.usage, m)));
  for (const map of [s.usage, s.usageTry]) {
    const x = map.get(m);
    if (!x) continue;
    for (const k of [...x.keys()]) if (!liveSigs.has(k)) x.delete(k);
    if (!x.size) map.delete(m);
  }
  return liveSigs;
}

const dig = (o, p) => p.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const USAGE_RETRY_MS = 60000;
const keyWarned = new Set();

// Cap on the usage response body.
const USAGE_MAX_BYTES = 1024 * 1024;

export async function fetchUsage(s, pool, m) {
  const cfg = pool.usage;
  const sig = usageSig(cfg, m);
  try {
    const keyFile = expand(cfg.keyFile.replaceAll("{account}", () => m));
    if (!keyWarned.has(keyFile) && readableByOthers(keyFile)) { keyWarned.add(keyFile); log(`warning: ${keyFile} is readable by other users; run chmod 600`); }
    // readSecretFile never blocks on a FIFO; loose: a key file with a loose mode only earns the warning above, as before.
    const key = readSecretFile(keyFile, { loose: true });
    const headers = Object.fromEntries(Object.entries(cfg.headers).map(([k, v]) => [k, v.replaceAll("{key}", () => key)]));
    // The operator configured this exact URL, so its own host may be private or loopback (a local usage proxy); anything a
    // redirect points elsewhere goes through the full guard, and cross-origin hops drop the key headers.
    const host = new URL(cfg.url).hostname;
    const r = await safeFetch(cfg.url, { headers }, { allowHosts: [host], deadlineMs: 5000, maxBytes: USAGE_MAX_BYTES });
    if (r.status < 200 || r.status > 299) throw new Error(`HTTP ${r.status}`);
    const body = JSON.parse(r.body.toString("utf8"));
    const limit = Number(dig(body, cfg.limit));
    const used = cfg.remaining ? limit - Number(dig(body, cfg.remaining)) : Number(dig(body, cfg.used));
    if (!Number.isFinite(used) || !Number.isFinite(limit)) throw new Error("used/limit not found in the response");
    // A reload may have retired this lookup's config (or the member) while it ran: drop the late result.
    if (!pruneUsage(s, pool, m).has(sig)) return;
    slotOf(s.usage, m).set(sig, { used, limit, at: Date.now(), sig });
    log("pool", s.u.name, pool.name, m, "usage", `${used}/${limit}`);
  } catch (e) {
    if (pruneUsage(s, pool, m).has(sig)) slotOf(s.usageTry, m).set(sig, Date.now());
    log("pool", s.u.name, pool.name, m, "usage lookup failed:", e.message === "fetch failed" ? "network error" : e.message);
  }
}

// Lazy and shared by all callers: nothing runs while the pool is idle, and concurrent calls wait on one refresh.
export function refreshUsage(s, pool) {
  if (!pool.usage) return null;
  if (pool.inflight) return pool.inflight;
  const now = Date.now();
  const names = accountNames(s.u);
  const stale = pool.members.filter((m) => {
    const sig = usageSig(pool.usage, m);
    const u = s.usage.get(m)?.get(sig);
    const age = u ? now - u.at : Infinity;
    return names.includes(m) && age > pool.usage.ttlMs && now - (s.usageTry.get(m)?.get(sig) ?? 0) > USAGE_RETRY_MS;
  });
  if (!stale.length) return null;
  pool.inflight = Promise.all(stale.map((m) => fetchUsage(s, pool, m))).finally(() => { pool.inflight = null; });
  return pool.inflight;
}

export function pickMember(s, pool, toolName, order, tried, failTtlMs) {
  const now = Date.now();
  for (const m of order) {
    if (tried.has(m) || memberState(s, m, toolName, now, pool, failTtlMs)) continue;
    const c = s.cool.get(m);
    if (c) { c.probing = true; c.probeAt = now; c.probeId = ++probeSeq; }
    return { member: m, probe: !!c, probeAt: c ? now : undefined, probeId: c?.probeId };
  }
  return null;
}

const at = (t) => `${new Date(t).toISOString()} (in ${Math.max(0, Math.ceil((t - Date.now()) / 1000))} s)`;

export function noMemberMessage(s, pool, toolName, last, failTtlMs) {
  const now = Date.now();
  const st = pool.members.map((m) => ({ m, ...(memberState(s, m, toolName, now, pool, failTtlMs) ?? { why: "free" }) }));
  if (st.every((x) => x.why === "denied")) return `Tool "${toolName}" is not permitted for any member of pool "${pool.name}"`;
  const live = st.filter((x) => x.why !== "denied");
  let text;
  if (live.every((x) => x.why === "cooling")) {
    const first = live.reduce((a, b) => (b.until < a.until ? b : a));
    text = `All members of pool "${pool.name}" (${live.map((x) => x.m).join(", ")}) are cooling down after quota errors. ` +
      (first.until > now ? `The earliest, "${first.m}", recovers at ${at(first.until)}.` : `A recovery probe of "${first.m}" is in progress; retry shortly.`);
  } else {
    const why = (x) => ({ cooling: () => `cooling down until ${at(x.until)}`, breaker: () => `paused by the circuit breaker until ${at(x.until)}`, failed: () => `failed to start, retried after ${at(x.until)}`, missing: () => "not a current account", low: () => `usage ${x.used}/${x.limit}, at or above the skip threshold`, free: () => "already tried for this call" })[x.why]();
    text = `No member of pool "${pool.name}" can take this call: ${live.map((x) => `${x.m} ${why(x)}`).join("; ")}.`;
  }
  const lastText = last?.result.content?.find((c) => c.type === "text")?.text;
  return lastText ? `${text}\nLast error (from "${last.member}"): ${lastText}` : text;
}

// Incarnation of an account: the reloader bumps it when it replaces or removes the account (resetAccount), so a late
// verdict of a call that started on the old credentials can be told apart and must not change the replacement's state.
const genOf = (s, m) => s.gens?.get(m) ?? 0;

// Ends the probe this call started. A probe that was declared lost and replaced by a newer one is left alone.
function endProbe(s, member, probeId) {
  const c = s.cool.get(member);
  if (c && c.probeId === probeId) c.probing = false;
  return c;
}

// ctx = { forward, failTtlMs }: the router injects the call path so this module needs no server or SDK.
export async function callPool(ctx, s, pool, tool, args, extra) {
  if (!allowed(s.u, pool.name, tool.name)) { ctx.onDenied?.(); return errorResult(`Tool "${tool.name}" is not permitted for pool "${pool.name}"`); }
  const n = pool.members.length;
  await refreshUsage(s, pool);
  const start = pool.cursor;
  if (pool.strategy === "round-robin") pool.cursor = (start + 1) % n;
  const rotated = pool.members.map((_, i) => pool.members[(start + i) % n]);
  const left = (m) => { const u = pool.usage && usageOf(s, pool, m); return u && u.limit > 0 ? u.limit - u.used : Infinity; };
  const order = pool.strategy === "most-remaining" ? [...pool.members].sort((a, b) => left(b) - left(a)) : rotated;
  const retry = pool.tools.has(tool.name);
  const tried = new Set();
  let last = null;
  for (;;) {
    // A reload that removed the upstream or swapped this pool while the call waited (usage lookup, an earlier member)
    // must not keep dispatching on the old membership and retry rules.
    if (s.removed || (s.pools && s.pools.get(pool.name) !== pool)) return errorResult(`Pool "${pool.name}" was changed by a config reload while this call ran; retry the call`);
    const pick = pickMember(s, pool, tool.name, order, tried, ctx.failTtlMs);
    if (!pick) {
      if (!tried.size && pool.members.every((m) => !allowed(s.u, m, tool.name))) ctx.onDenied?.();
      return errorResult(noMemberMessage(s, pool, tool.name, last, ctx.failTtlMs));
    }
    const { member, probe, probeId } = pick;
    const gen = genOf(s, member);
    tried.add(member);
    if (pool.strategy === "sticky") pool.cursor = pool.members.indexOf(member);
    log("pool", s.u.name, pool.name, "->", member, tool.name, ...(probe ? ["(half-open probe)"] : []));
    let out;
    try { out = await ctx.forward(s, member, tool, args, extra); }
    catch (e) { if (probe) endProbe(s, member, probeId); throw e; }
    const { upstream, result } = out;
    if (out.auth) {
      // A login problem is the user's to fix: report it for the member that was picked instead of quietly serving the
      // call from another account. The member's failure is cached, so later calls skip it until its backoff ends.
      if (probe) endProbe(s, member, probeId);
      log("pool", s.u.name, pool.name, member, "needs a login - not moved to another member");
      const text = result.content?.find((c) => c.type === "text")?.text ?? "login required";
      return errorResult(`${text}\n(Pool "${pool.name}" picked "${member}". The call was not sent to another member; calls in the next few minutes skip "${member}".)`);
    }
    if (!upstream && result.isError && (out.started === false || retry) && !extra.signal?.aborted) {
      if (probe) endProbe(s, member, probeId);
      last = { member, result };
      continue;
    }
    const exhausted = upstream && result.isError && result.content?.some((c) => c.type === "text" && pool.re.test(c.text));
    // A late result of a retired account (replaced or removed while the call ran) changes none of the member's state.
    const fresh = genOf(s, member) === gen;
    if (!exhausted) {
      const u = fresh && pool.usage && !result.isError && usageOf(s, pool, member);
      if (u) u.used += pool.usage.cost;
      const c = probe && endProbe(s, member, probeId);
      if (c && c.probeId === probeId && upstream && c.until <= Date.now()) { s.cool.delete(member); log("pool", s.u.name, pool.name, member, "recovered"); }
      return result;
    }
    const cool = s.cool.get(member);
    // A probe's verdict counts only while its cooldown record is still its own: one that was declared lost and replaced
    // (and whose replacement may already have recovered the member) must not reopen the member.
    const mine = fresh && (!probe || cool?.probeId === probeId);
    const until = Date.now() + pool.cooldownMs;
    if (mine) {
      const stale = pool.usage && usageOf(s, pool, member);
      if (stale) stale.at = 0;
      if (pool.usage) s.usageTry.get(member)?.delete(usageSig(pool.usage, member));
      // Extend an existing entry in place: replacing it would drop a probe that another call is running on this member.
      if (cool) { cool.until = Math.max(until, cool.until); if (probe) endProbe(s, member, probeId); }
      else s.cool.set(member, { until, probing: false });
    }
    last = { member, result };
    const again = retry && !extra.signal?.aborted;
    log("pool", s.u.name, pool.name, member, mine ? `quota exhausted, cooling down until ${new Date(until).toISOString()}` : "late quota error ignored (the member was replaced or its probe was superseded)", again ? "- rotating" : "- not retried");
    if (!again) return result;
  }
}
