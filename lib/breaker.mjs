import { errorResult, unknownKeys } from "./util.mjs";

// Circuit breaker per (upstream, account). Opt-in through the upstream key "breaker" (true or {failures, cooldownMs}).
//
// Model: consecutive upstream failures. After `failures` in a row the breaker opens and calls fail fast, without
// touching the upstream, for `cooldownMs`. Then it is half-open: exactly one call (the probe) is let through while the
// others keep failing fast. A probe that gets any answer closes the breaker; one that fails reopens it for another
// cooldown. Any answer from the upstream resets the count, so only an unbroken run of failures opens it.
//
// What counts as a failure: a call that threw because the child timed out, crashed, closed its pipe or could not be
// written to (SDK codes REQUEST_TIMEOUT, CONNECTION_CLOSED, SEND_FAILED, or any error without a protocol code).
// What does not count (the call is released without a verdict): errors the router makes itself (policy, unknown
// tool or account, validation; these never reach forward), start failures (the failTtlMs cache already backs those
// off, so counting them too would punish the same fault twice), login problems (authRequired), quota errors (the
// pool cooldown handles them; they are ordinary tool results), JSON-RPC errors the upstream answered with (it is
// alive), and calls the caller aborted.

export const BREAKER_DEFAULTS = { failures: 5, cooldownMs: 30000 };
const KEYS = ["failures", "cooldownMs"];

// Returns the normalised settings (or null when off) and reports problems through bad(message).
export function loadBreaker(raw, bad) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (raw === true) return { ...BREAKER_DEFAULTS };
  if (typeof raw !== "object" || Array.isArray(raw)) { bad('"breaker" must be true, false or an object with failures and cooldownMs'); return null; }
  unknownKeys(raw, KEYS, "breaker: ", bad);
  const out = { ...BREAKER_DEFAULTS, ...raw };
  if (!Number.isInteger(out.failures) || out.failures < 1) bad(`breaker.failures must be a positive integer, got ${JSON.stringify(out.failures)}`);
  if (typeof out.cooldownMs !== "number" || !Number.isFinite(out.cooldownMs) || out.cooldownMs <= 0) bad(`breaker.cooldownMs must be a positive number, got ${JSON.stringify(out.cooldownMs)}`);
  return out;
}

export class Breaker {
  constructor({ failures, cooldownMs }, now = Date.now) {
    this.failures = failures;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.keys = new Map();
  }

  entry(key) {
    let e = this.keys.get(key);
    if (!e) this.keys.set(key, (e = { fails: 0, openUntil: 0, probing: false, probeAt: 0, last: "" }));
    return e;
  }

  // { ok: true, probe } when the call may go ahead (probe is true for the half-open trial), else { ok: false, until, last }.
  admit(key) {
    const e = this.entry(key);
    const now = this.now();
    if (!e.openUntil) return { ok: true, probe: false };
    if (e.openUntil > now) return { ok: false, until: e.openUntil, last: e.last };
    // A probe whose verdict never came (a bug or a lost call) must not wedge the breaker: after a cooldown it is replaced.
    if (e.probing && now - e.probeAt < this.cooldownMs) return { ok: false, until: e.probeAt + this.cooldownMs, last: e.last, probing: true };
    e.probing = true;
    e.probeAt = now;
    return { ok: true, probe: true };
  }

  // Read-only: is the key refusing calls right now? Used by pools to skip a member without taking the probe slot.
  peek(key) {
    const e = this.keys.get(key);
    if (!e?.openUntil) return null;
    const now = this.now();
    if (e.openUntil > now) return { until: e.openUntil };
    if (e.probing && now - e.probeAt < this.cooldownMs) return { until: e.probeAt + this.cooldownMs, probing: true };
    return null;
  }

  success(key) {
    const e = this.entry(key);
    e.fails = 0;
    e.openUntil = 0;
    e.probing = false;
  }

  failure(key, probe, why = "") {
    const e = this.entry(key);
    e.last = why;
    e.fails++;
    e.probing = false;
    // A failure of a call that was already running when the breaker opened does not extend the pause.
    if (probe || (!e.openUntil && e.fails >= this.failures)) e.openUntil = this.now() + this.cooldownMs;
    return !!e.openUntil;
  }

  // The call ended without telling anything about the upstream: free the probe slot, keep the count.
  release(key, probe) {
    if (probe) this.entry(key).probing = false;
  }
}

// The breaker of an upstream, created on first use; null when the upstream has none.
export function breakerOf(s) {
  if (!s.u.breaker) return null;
  return (s.breaker ??= new Breaker(s.u.breaker));
}

const TRANSPORT_CODES = new Set(["REQUEST_TIMEOUT", "CONNECTION_CLOSED", "SEND_FAILED"]);

// Did this thrown error come from a sick upstream (as opposed to the caller or a protocol answer)?
export function isUpstreamFailure(e, extra) {
  if (extra?.signal?.aborted) return false;
  if (typeof e?.code === "number") return false;
  if (e?.name === "AbortError") return false;
  return typeof e?.code !== "string" || TRANSPORT_CODES.has(e.code);
}

const when = (t, now) => `${new Date(t).toISOString()} (in ${Math.max(0, Math.ceil((t - now) / 1000))} s)`;

export function openMessage(s, account, gate, now = Date.now()) {
  const why = gate.probing ? "a recovery probe is in progress" : `retry after ${when(gate.until, now)}`;
  return `Account "${account}" of ${s.u.name} is paused by the circuit breaker after repeated upstream failures; ${why}.` + (gate.last ? ` Last error: ${gate.last}` : "");
}

// Wraps a forward function: fails fast while the breaker is open and feeds it the outcome of every call.
export const withBreaker = (forward) => async (s, account, tool, args, extra) => {
  const br = breakerOf(s);
  if (!br) return forward(s, account, tool, args, extra);
  const gate = br.admit(account);
  if (!gate.ok) return { upstream: false, started: false, breaker: true, result: errorResult(openMessage(s, account, gate, br.now())) };
  let out;
  try { out = await forward(s, account, tool, args, extra); }
  catch (e) {
    if (isUpstreamFailure(e, extra)) br.failure(account, gate.probe, e?.message ?? String(e));
    else br.release(account, gate.probe);
    throw e;
  }
  if (out.upstream) br.success(account);
  else br.release(account, gate.probe);
  return out;
};
