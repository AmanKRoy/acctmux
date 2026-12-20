import { errorResult, unknownKeys } from "./util.mjs";
import { accountNames } from "./accounts.mjs";

// Circuit breaker per (upstream, account). Opt-in through the upstream key "breaker" (true or {failures, cooldownMs}).
//
// Model: consecutive upstream failures. After `failures` in a row the breaker opens and calls fail fast, without
// touching the upstream, for `cooldownMs`. Then it is half-open: exactly one call (the probe) is let through while the
// others keep failing fast. A probe that gets any answer closes the breaker; one that fails reopens it for another
// cooldown. Any answer from the upstream resets the count, so only an unbroken run of failures opens it.
//
// What counts as a failure: a call that threw with an SDK transport code (REQUEST_TIMEOUT, CONNECTION_CLOSED,
// SEND_FAILED), which is what a crashed, hung up or unwritable child produces. Other errors (TypeError, validation
// errors, anything without such a code) are the router's own and are never counted. A slow tool that hits callTimeoutMs
// counts like any timeout: a run of timeouts with no success in between is the signal, and one success resets it.
// What does not count (the call is released without a verdict): errors the router makes itself (policy, unknown
// tool or account, validation; these never reach forward), start failures (the failTtlMs cache already backs those
// off, so counting them too would punish the same fault twice), login problems (authRequired), quota errors (the
// pool cooldown handles them), and calls the caller aborted. An upstream that answers at all, including with an
// isError result or a JSON-RPC error, is alive: those never trip the breaker, by design.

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

const isProbe = (p) => p !== false && p != null;
const ownsProbe = (e, probe) => probe === true || e.probeAt === probe;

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

  // { ok: true, probe, probeAt } when the call may go ahead (probe is true for the half-open trial, probeAt identifies it), else { ok: false, until, last }.
  admit(key) {
    const e = this.keys.get(key);
    const now = this.now();
    if (!e?.openUntil) return { ok: true, probe: false };
    if (e.openUntil > now) return { ok: false, until: e.openUntil, last: e.last };
    // A probe whose verdict never came (a bug or a lost call) must not wedge the breaker: after a cooldown it is replaced.
    if (e.probing && now - e.probeAt < this.cooldownMs) return { ok: false, until: e.probeAt + this.cooldownMs, last: e.last, probing: true };
    e.probing = true;
    e.probeAt = now;
    return { ok: true, probe: true, probeAt: now };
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

  // Only the probe, or any success while the breaker is closed, resets state. A success of a call that was already
  // running when the breaker opened says nothing about recovery and must not close it.
  // `probe` is false for an ordinary call, else the probeAt that admit() returned (true is accepted and means "the live
  // probe"). A probe that was replaced after a cooldown no longer owns the slot, so its late verdict is ignored.
  success(key, probe = false) {
    const e = this.keys.get(key);
    if (!e) return;
    if (isProbe(probe) ? ownsProbe(e, probe) : !e.openUntil) this.keys.delete(key);
  }

  failure(key, probe, why = "") {
    const e = this.entry(key);
    e.last = why;
    e.fails++;
    // Only the probe's own failure ends the probe; a straggler must not free the slot for a second probe.
    if (isProbe(probe)) { if (ownsProbe(e, probe)) { e.probing = false; e.openUntil = this.now() + this.cooldownMs; } }
    else if (!e.openUntil && e.fails >= this.failures) e.openUntil = this.now() + this.cooldownMs;
    return !!e.openUntil;
  }

  forget(key) { this.keys.delete(key); }

  // Forget keys that are not in `keep` (accounts that no longer exist).
  prune(keep) {
    for (const k of this.keys.keys()) if (!keep.includes(k)) this.keys.delete(k);
  }

  // The call ended without telling anything about the upstream: free the probe slot, keep the count.
  release(key, probe) {
    const e = this.keys.get(key);
    if (isProbe(probe) && e && ownsProbe(e, probe)) e.probing = false;
  }
}

// The breaker of an upstream, created on first use; null when the upstream has none.
export function breakerOf(s) {
  // Turning the breaker off drops its state, so turning it on again later starts from a clean count.
  if (!s.u.breaker) { s.breaker = null; return null; }
  // A reload that changes the settings builds a new breaker (counts restart); unchanged settings keep the live state.
  const b = s.u.breaker;
  if (!s.breaker || s.breaker.failures !== b.failures || s.breaker.cooldownMs !== b.cooldownMs) s.breaker = new Breaker(b);
  return s.breaker;
}

const TRANSPORT_CODES = new Set(["REQUEST_TIMEOUT", "CONNECTION_CLOSED", "SEND_FAILED"]);

// Did this thrown error come from a sick upstream (as opposed to the caller or a protocol answer)?
export function isUpstreamFailure(e, extra) {
  if (extra?.signal?.aborted) return false;
  return TRANSPORT_CODES.has(e?.code);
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
    if (isUpstreamFailure(e, extra)) { br.failure(account, gate.probe ? gate.probeAt : false, e?.message ?? String(e)); br.prune(accountNames(s.u)); }
    else br.release(account, gate.probe ? gate.probeAt : false);
    throw e;
  }
  if (out.upstream) br.success(account, gate.probe ? gate.probeAt : false);
  else br.release(account, gate.probe ? gate.probeAt : false);
  return out;
};
