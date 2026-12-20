import { backoffMs, log, MAX_TIMER_MS } from "./util.mjs";

// Config check for the upstream key "toolsTtlMs" (see toolcache.mjs). Kept apart so config.mjs does not pull in the runtime.
export function loadToolsTtl(raw, bad) {
  if (raw === undefined || raw === null) return null;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_TIMER_MS) { bad(`"toolsTtlMs" must be a positive number of milliseconds (whole, at most ${MAX_TIMER_MS}), got ${JSON.stringify(raw)}`); return null; }
  return raw;
}

// Scheduling and comparison helpers, pure so tests can drive them with a clock (the refresh itself is in toolcache.mjs).

export const MIN_NOTIFY_GAP_MS = 1000;
// A change notification may refresh early, but never more often than this.
export const minGapMs = (ttl) => Math.max(MIN_NOTIFY_GAP_MS, ttl / 10);

// When the next refresh attempt is allowed for upstream state s (fields: toolsAt, toolsTry, toolsFails, toolsDirty).
// Failures back off exponentially (ttl, 2 ttl, 4 ttl ... up to the shared cap); a change notification (toolsDirty)
// skips the TTL wait but not the minimum gap or the back-off.
export function refreshDueAt(s) {
  const ttl = s.u.toolsTtlMs;
  const back = s.toolsFails ? (s.toolsTry ?? 0) + backoffMs(ttl, s.toolsFails) : 0;
  const base = s.toolsDirty ? (s.toolsTry ?? 0) + minGapMs(ttl) : (s.toolsAt ?? 0) + ttl;
  return Math.max(base, back);
}

// Records the end of an attempt. Returns true when this failure is the first one past 10 x TTL of staleness (log once).
// `gen` is s.toolsGen as it was when the attempt started: a list_changed that arrived since then (it bumps toolsGen) is
// not covered by this read, so the list stays dirty.
export function noteRefresh(s, ok, now, gen = s.toolsGen) {
  s.toolsTry = now;
  if (ok) { s.toolsAt = now; s.toolsFails = 0; s.toolsDirty = (s.toolsGen ?? 0) !== (gen ?? 0); s.toolsWarned = false; return false; }
  s.toolsFails = (s.toolsFails ?? 0) + 1;
  if (!s.toolsWarned && now - (s.toolsAt ?? 0) > 10 * s.u.toolsTtlMs) { s.toolsWarned = true; return true; }
  return false;
}

// Is a refresh that read through `entry` still about the live child of this upstream? A reload may have retired it.
export const refreshCurrent = (s, entry) => !s.removed && !entry.retired && !!s.toolsAccount && s.children.get(s.toolsAccount) === entry;

// Order-insensitive, key-order-insensitive comparison: an upstream that lists the same tools in another order, or
// serialises object keys differently, has not changed.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
export const toolsFingerprint = (tools) => JSON.stringify(canon([...(tools ?? [])].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))));

// Same warning loadBaseFrom gives at first load, for a refreshed list.
export function warnUnknownPolicyTools(s, tools) {
  const known = new Set([...tools.map((t) => t.name), "prompts/get", "resources/list", "resources/read"]);
  for (const [who, pol] of Object.entries(s.u.policy)) {
    for (const n of [...(pol.allow ?? []), ...(pol.deny ?? [])]) if (!known.has(n)) log("warning: policy", JSON.stringify(who), "of upstream", s.u.name, "names unknown tool", JSON.stringify(n));
  }
}
