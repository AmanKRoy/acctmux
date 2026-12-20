import { unknownKeys } from "./util.mjs";

// Token-bucket rate limits per (upstream, account) and optionally per (upstream, account, tool).
// Keys are server-side facts only: the upstream name, the account (or pool member) the router chose, and the tool name
// it resolved. Nothing the client sends (headers, session ids) takes part, so a client cannot dodge or share a bucket.
//
// Config, on an upstream:
//   "rateLimit": { "perMinute": 60, "burst": 10,
//                  "accounts": { "work": { "perMinute": 120 } },
//                  "tools":    { "send_email": { "perMinute": 5, "burst": 2 } } }
// perMinute is the refill rate, burst the bucket size (default: perMinute, at least 1). `accounts.<name>` replaces the
// upstream-wide limit for that account; `tools.<name>` adds a second bucket per (account, tool) that must also have room.

const MAX_BUCKETS = 2048;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function checkLimit(v, where, bad) {
  if (!isObject(v)) { bad(`${where} must be an object with perMinute and optional burst`); return; }
  unknownKeys(v, ["perMinute", "burst"], `${where}: `, bad);
  if (typeof v.perMinute !== "number" || !Number.isFinite(v.perMinute) || v.perMinute <= 0) bad(`${where}.perMinute must be a positive number, got ${JSON.stringify(v.perMinute)}`);
  if (v.burst !== undefined && (typeof v.burst !== "number" || !Number.isFinite(v.burst) || v.burst < 1)) bad(`${where}.burst must be a number of at least 1, got ${JSON.stringify(v.burst)}`);
}

// Config check, used by loadConfig; `bad` records one error.
export function checkRateLimit(rl, bad) {
  if (rl === undefined || rl === null) return;
  if (!isObject(rl)) { bad('"rateLimit" must be an object'); return; }
  unknownKeys(rl, ["perMinute", "burst", "accounts", "tools"], "rateLimit: ", bad);
  if (rl.perMinute !== undefined || rl.burst !== undefined) checkLimit({ perMinute: rl.perMinute, burst: rl.burst }, "rateLimit", bad);
  for (const k of ["accounts", "tools"]) {
    if (rl[k] === undefined) continue;
    if (!isObject(rl[k])) { bad(`"rateLimit.${k}" must be an object of ${k === "tools" ? "tool" : "account"} names to limits`); continue; }
    for (const [n, v] of Object.entries(rl[k])) checkLimit(v, `rateLimit.${k}.${n}`, bad);
  }
  if (rl.perMinute === undefined && rl.burst === undefined && !Object.keys(rl.accounts ?? {}).length && !Object.keys(rl.tools ?? {}).length)
    bad('"rateLimit" sets no limit: give perMinute, accounts or tools');
}

const capacity = (lim) => Math.max(1, lim.burst ?? lim.perMinute);

export function createRateLimiter(upstreams, { now = Date.now, maxBuckets = MAX_BUCKETS } = {}) {
  const cfg = new Map();
  for (const u of upstreams) if (u?.rateLimit) cfg.set(u.name, u.rateLimit);
  const buckets = new Map(); // key -> { tokens, at }
  if (!cfg.size) return { enabled: false, take: () => ({ ok: true }), size: () => 0 };

  const refill = (b, lim, t) => {
    b.tokens = Math.min(capacity(lim), b.tokens + ((t - b.at) / 60000) * lim.perMinute);
    b.at = t;
  };
  // A full bucket behaves like a missing one, so idle buckets can be dropped without changing any decision.
  const evict = (t) => {
    for (const [k, b] of buckets) if (t - b.at > 60000 * (b.cap / b.rate) && buckets.size > maxBuckets / 2) buckets.delete(k);
    while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value);
  };

  return {
    enabled: true,
    size: () => buckets.size,
    // Checks every bucket that applies, then spends one token from each; spends nothing when any is empty.
    take(upstream, account, tool) {
      const rl = cfg.get(upstream);
      if (!rl) return { ok: true };
      const acct = rl.accounts?.[account] ?? (rl.perMinute !== undefined ? rl : null);
      const per = rl.tools && Object.hasOwn(rl.tools, tool) ? rl.tools[tool] : null;
      const applies = [];
      if (acct) applies.push({ key: JSON.stringify([upstream, account]), lim: acct, scope: `${upstream}/${account}` });
      if (per) applies.push({ key: JSON.stringify([upstream, account, tool]), lim: per, scope: `${upstream}/${account} tool "${tool}"` });
      if (!applies.length) return { ok: true };
      const t = now();
      let wait = 0, blocked = null;
      for (const a of applies) {
        let b = buckets.get(a.key);
        if (!b) { b = { tokens: capacity(a.lim), at: t, cap: capacity(a.lim), rate: a.lim.perMinute }; buckets.set(a.key, b); }
        refill(b, a.lim, t);
        a.b = b;
        if (b.tokens < 1) {
          const w = ((1 - b.tokens) / a.lim.perMinute) * 60000;
          if (w > wait) { wait = w; blocked = a; }
        }
      }
      if (blocked) {
        if (buckets.size > maxBuckets) evict(t);
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil(wait / 1000)), scope: blocked.scope, perMinute: blocked.lim.perMinute };
      }
      for (const a of applies) a.b.tokens -= 1;
      if (buckets.size > maxBuckets) evict(t);
      return { ok: true };
    },
  };
}

export const limitMessage = (d) =>
  `Rate limit exceeded for ${d.scope} (${d.perMinute} calls per minute). Retry after ${d.retryAfterSec} second${d.retryAfterSec === 1 ? "" : "s"}. The call was not sent to the upstream.`;
