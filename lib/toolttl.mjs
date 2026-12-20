// Config check for the upstream key "toolsTtlMs" (see toolcache.mjs). Kept apart so config.mjs does not pull in the runtime.
export function loadToolsTtl(raw, bad) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) { bad(`"toolsTtlMs" must be a positive number, got ${JSON.stringify(raw)}`); return null; }
  return raw;
}
