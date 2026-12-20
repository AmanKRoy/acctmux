import { log, sanitizeTools } from "./util.mjs";
import { refreshDueAt, noteRefresh, refreshCurrent, toolsFingerprint, warnUnknownPolicyTools } from "./toolttl.mjs";
import { state, hooks, CONNECT_TIMEOUT_MS } from "./runtime.mjs";
import { arm, MAX_LIST_PAGES } from "./workers.mjs";

// Config check and scheduling helpers: lib/toolttl.mjs.
// Optional refresh of an upstream's cached tool and prompt lists. Without "toolsTtlMs" the lists are read once, as before.
//
// With it, the first list or call after the TTL starts a refresh in the background: callers never wait for it and are
// served the old list meanwhile. The refresh goes only through the account the first load used (s.toolsAccount) and
// only while that account's child is already running: it never starts a process, so idle-kill still works, and it
// never writes s.failures. With no live child the list just stays stale and the next call tries again. A failed
// refresh keeps the old list and backs off (TTL, 2 x TTL, ...); one log line says when the list is over 10 x TTL old.
// A notifications/tools/list_changed (or prompts/list_changed) from that account's child marks the list dirty: it is
// refreshed after a short debounce, but at most once per max(1 s, TTL / 10). When the tool list differs afterwards
// (compared by a stable fingerprint, so reordering is not a change), hooks.toolsChanged() tells listening clients.
// Refreshed lists go through sanitizeTools like the first load and the unknown-policy-tool warning runs again.
// Prompts are refreshed too; they have no change hook, so a changed prompt list is served from the next prompts/list.

// A load counts as a fresh read and fixes the account every refresh goes through.
export const stampTools = (s, account, now = Date.now()) => { s.toolsAccount = account; s.toolsAt = now; s.toolsFails = 0; s.toolsDirty = false; s.toolsWarned = false; };

const DEBOUNCE_MS = 100;

function kick(s) {
  if (s.toolsKick) return;
  const wait = Math.max(DEBOUNCE_MS, refreshDueAt(s) - Date.now());
  s.toolsKick = setTimeout(() => { s.toolsKick = null; refreshStale(); }, wait);
  s.toolsKick.unref?.();
}

// Called for every child; only the refresh account's notifications count. Installed whatever the TTL is: a reload can
// enable toolsTtlMs on a kept child, which is never spawned again.
export function watchToolList(s, account, client) {
  const dirty = () => {
    if (!s.u.toolsTtlMs || account !== s.toolsAccount) return;
    s.toolsDirty = true;
    s.toolsGen = (s.toolsGen ?? 0) + 1;
    kick(s);
  };
  try {
    client.setNotificationHandler("notifications/tools/list_changed", dirty);
    client.setNotificationHandler("notifications/prompts/list_changed", dirty);
  } catch (e) { log("cannot watch list changes of", s.u.name, e.message); }
}

async function listAll(entry, method, key) {
  const out = [];
  let cursor;
  const deadline = Date.now() + CONNECT_TIMEOUT_MS;
  for (let page = 0; ; page++) {
    if (page >= MAX_LIST_PAGES) throw new Error(`${method} returned more than ${MAX_LIST_PAGES} pages`);
    const r = await entry.client.request({ method, params: cursor ? { cursor } : {} }, { timeout: Math.max(1, deadline - Date.now()) });
    if (!Array.isArray(r[key])) throw new Error(`${method} returned no ${key} list`);
    out.push(...r[key]);
    cursor = r.nextCursor;
    if (!cursor) return out;
  }
}

// The running child of the refresh account, or null. Never spawns, never touches s.failures.
function liveEntry(s) {
  const account = s.toolsAccount;
  const entry = account && s.children.get(account);
  if (!entry || entry.authFailed || s.failures.has(account)) return null;
  return entry;
}

// Resolves true when the list changed, false when it did not, null when the answer was discarded (child replaced).
export async function refreshTools(s, entry) {
  const account = s.toolsAccount;
  entry.busy++;
  try {
    await entry.ready;
    const tools = sanitizeTools(s.u.name, await listAll(entry, "tools/list", "tools"));
    const prompts = s.caps.prompts ? await listAll(entry, "prompts/list", "prompts") : undefined;
    // A reload replaced or removed this child while it was listing: its answer must not overwrite the new state.
    if (!refreshCurrent(s, entry)) return null;
    // Checked last: a reload can change the selector without replacing the child while the lists load.
    const clash = tools.find((t) => t.inputSchema?.properties && Object.hasOwn(t.inputSchema.properties, s.u.selector));
    if (clash) throw new Error(`tool "${clash.name}" has an argument named "${s.u.selector}"`);
    const changed = toolsFingerprint(tools) !== toolsFingerprint(s.baseTools);
    if (changed) { s.baseTools = tools; warnUnknownPolicyTools(s, tools); }
    if (prompts) s.prompts = prompts;
    return changed;
  } finally {
    entry.busy--;
    if (s.children.get(account) === entry) arm(s, account, entry);
  }
}

// Starts a background refresh for every upstream whose lists are due. Never waits, never throws. `run` is for tests.
export function refreshStale(now = Date.now(), run = refreshTools) {
  for (const s of state.values()) {
    if (!s.u.toolsTtlMs || !s.baseTools || s.refreshing || now < refreshDueAt(s)) continue;
    const entry = liveEntry(s);
    if (!entry) continue;
    const gen = s.toolsGen ?? 0; // undefined would make noteRefresh read the generation at the end, hiding a first notification
    s.refreshing = run(s, entry)
      .then((changed) => { if (changed === null) return; noteRefresh(s, true, Date.now(), gen); if (changed) { log("tool list of", s.u.name, "changed"); hooks.toolsChanged(); } })
      .catch((e) => {
        const first = noteRefresh(s, false, Date.now());
        log("tool list refresh failed for", s.u.name, "(keeping the old list):", e.message);
        if (first) log("warning: tool list of", s.u.name, "is more than 10 x toolsTtlMs old; refreshes keep failing");
      })
      .finally(() => { s.refreshing = null; if (s.toolsDirty) kick(s); }); // a list_changed that came mid-refresh is still owed a read
  }
}
