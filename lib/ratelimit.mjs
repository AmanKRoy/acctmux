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
// Bounds that keep the bucket arithmetic and the "retry after" seconds finite.
const MIN_PER_MINUTE = 1e-6;
const MAX_RATE = 1e9;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

function checkLimit(v, where, bad) {
  if (!isObject(v)) { bad(`${where} must be an object with perMinute and optional burst`); return; }
  unknownKeys(v, ["perMinute", "burst"], `${where}: `, bad);
  if (typeof v.perMinute !== "number" || !Number.isFinite(v.perMinute) || v.perMinute < MIN_PER_MINUTE || v.perMinute > MAX_RATE) bad(`${where}.perMinute must be a positive number (${MIN_PER_MINUTE} to ${MAX_RATE}), got ${JSON.stringify(v.perMinute)}`);
  if (v.burst !== undefined && (typeof v.burst !== "number" || !Number.isFinite(v.burst) || v.burst < 1 || v.burst > MAX_RATE)) bad(`${where}.burst must be a number of at least 1 (at most ${MAX_RATE}), got ${JSON.stringify(v.burst)}`);
}

// Config check, used by loadConfig; `bad` records one error. `ctx` (optional) = { upstream, accounts, pools, dynamic, warn }:
// the upstream's name, its account names, its pool names, whether accounts are scanned at runtime (accounts.root), and a
// warning sink. Account names are only known for sure when `dynamic` is false, so a stray key is an error then and a warning otherwise.
export function checkRateLimit(rl, bad, ctx = {}) {
  if (rl === undefined || rl === null) return;
  if (!isObject(rl)) { bad('"rateLimit" must be an object'); return; }
  unknownKeys(rl, ["perMinute", "burst", "accounts", "tools"], "rateLimit: ", bad);
  if (rl.perMinute !== undefined || rl.burst !== undefined) checkLimit({ perMinute: rl.perMinute, burst: rl.burst }, "rateLimit", bad);
  for (const k of ["accounts", "tools"]) {
    if (rl[k] === undefined) continue;
    if (!isObject(rl[k])) { bad(`"rateLimit.${k}" must be an object of ${k === "tools" ? "tool" : "account"} names to limits`); continue; }
    for (const [n, v] of Object.entries(rl[k])) {
      checkLimit(v, `rateLimit.${k}.${n}`, bad);
      if (k === "accounts") {
        if (ctx.pools?.includes(n)) bad(`rateLimit.accounts.${n} is a pool name; limits apply per member account, so list the member accounts (pools are limited member by member)`);
        else if (ctx.accounts && !ctx.accounts.includes(n)) {
          if (ctx.dynamic) ctx.warn?.(`warning: upstream ${ctx.upstream}: rateLimit.accounts.${n} matches no account known at startup (accounts are scanned at runtime)`);
          else bad(`rateLimit.accounts.${n} is not an account of this upstream. Known: ${ctx.accounts.join(", ")}`);
        }
      } else if (ctx.upstream && n.startsWith(`${ctx.upstream}__`)) ctx.warn?.(`warning: upstream ${ctx.upstream}: rateLimit.tools.${n} looks like an exposed "<upstream>__<tool>" name; tool limits are keyed on the upstream's own tool name (without the prefix)`);
    }
  }
  if (rl.perMinute === undefined && rl.burst === undefined && !Object.keys(rl.accounts ?? {}).length && !Object.keys(rl.tools ?? {}).length)
    bad('"rateLimit" sets no limit: give perMinute, accounts or tools');
}

const capacity = (lim) => Math.max(1, lim.burst ?? lim.perMinute);

// `source` is a list of upstreams (fixed config) or a function name -> rateLimit config, read at every take() so a config
// reload applies. A bucket whose limit changed starts full again; one whose limit is unchanged keeps its tokens.
export function createRateLimiter(source, { now = () => performance.now(), maxBuckets = MAX_BUCKETS } = {}) {
  let lookup = source;
  if (typeof source !== "function") {
    const cfg = new Map();
    for (const u of source) if (u?.rateLimit) cfg.set(u.name, u.rateLimit);
    if (!cfg.size) return { enabled: false, take: () => ({ ok: true }), size: () => 0 };
    lookup = (name) => cfg.get(name);
  }
  const buckets = new Map(); // key -> { tokens, at }

  const refill = (b, lim, t) => {
    b.tokens = Math.min(capacity(lim), b.tokens + ((t - b.at) / 60000) * lim.perMinute);
    b.at = t;
  };
  // A full bucket behaves like a missing one, so idle buckets can be dropped without changing any decision.
  const evict = (t) => {
    for (const [k, b] of buckets) if (t - b.at > 60000 * (b.cap / b.rate) && buckets.size > maxBuckets / 2) buckets.delete(k);
    while (buckets.size > maxBuckets) buckets.delete(buckets.keys().next().value); // oldest use first: the map is kept in LRU order
  };

  return {
    enabled: true,
    size: () => buckets.size,
    // Checks every bucket that applies, then spends one token from each; spends nothing when any is empty.
    // `client` is the scoped client's slug (null for the main token): clients never share a bucket with each other or with the main token.
    take(upstream, account, tool, client = null) {
      const rl = lookup(upstream);
      // A bucket whose limit is currently off is dropped, so restoring the limit later starts from a full bucket instead of
      // resurrecting tokens spent before it was removed (a call while it is off is what clears it).
      const keyA = JSON.stringify([client, upstream, account]), keyP = JSON.stringify([client, upstream, account, tool]);
      if (!rl) { buckets.delete(keyA); buckets.delete(keyP); return { ok: true }; }
      const acct = (rl.accounts && Object.hasOwn(rl.accounts, account) ? rl.accounts[account] : null) ?? (rl.perMinute !== undefined ? rl : null);
      const per = rl.tools && Object.hasOwn(rl.tools, tool) ? rl.tools[tool] : null;
      const applies = [];
      if (acct) applies.push({ key: keyA, lim: acct, scope: `${upstream}/${account}` }); else buckets.delete(keyA);
      if (per) applies.push({ key: keyP, lim: per, scope: `${upstream}/${account} tool "${tool}"` }); else buckets.delete(keyP);
      if (!applies.length) return { ok: true };
      const t = now();
      let wait = 0, blocked = null;
      for (const a of applies) {
        let b = buckets.get(a.key);
        if (b && (b.cap !== capacity(a.lim) || b.rate !== a.lim.perMinute)) b = undefined;
        if (!b) { b = { tokens: capacity(a.lim), at: t, cap: capacity(a.lim), rate: a.lim.perMinute }; buckets.set(a.key, b); }
        refill(b, a.lim, t);
        a.b = b;
        buckets.delete(a.key); buckets.set(a.key, b); // most recently used goes last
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
