import { log, sanitizeTools } from "./util.mjs";
import { accountNames, pickDefault } from "./accounts.mjs";
import { state, hooks, CONNECT_TIMEOUT_MS } from "./runtime.mjs";
import { child, arm, MAX_LIST_PAGES } from "./workers.mjs";

// Config check for the key: lib/toolttl.mjs.
// Optional refresh of an upstream's cached tool and prompt lists. Without "toolsTtlMs" the lists are read once, as before.
//
// With it, the first list or call after the TTL starts a refresh in the background: callers never wait for it and are
// served the old list meanwhile. A refresh that fails keeps the old list and tries again after another TTL. If the
// child sends notifications/tools/list_changed (or prompts/list_changed) the list is refreshed at once. When the tool
// list differs afterwards, hooks.toolsChanged() tells listening clients. Refreshed lists go through sanitizeTools
// like the first load. Prompts are refreshed too; they have no change hook, so a changed prompt list is served from
// the next prompts/list on.

// A new load counts as a fresh read.
export const stampTools = (s, now = Date.now()) => { s.toolsAt = now; };

// Called for every child: a change notification from any account makes the shared list stale.
export function watchToolList(s, client) {
  if (!s.u.toolsTtlMs) return;
  const stale = () => { s.toolsAt = 0; refreshStale(); };
  try {
    client.setNotificationHandler("notifications/tools/list_changed", stale);
    client.setNotificationHandler("notifications/prompts/list_changed", stale);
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

// Prefer an account whose child is already running, so a refresh does not start a process for nothing.
function refreshAccount(s) {
  const names = accountNames(s.u);
  return names.find((n) => s.children.has(n)) ?? pickDefault(s.u, names);
}

export async function refreshTools(s) {
  const account = refreshAccount(s);
  const entry = await child(s, account);
  entry.busy++;
  try {
    const tools = sanitizeTools(s.u.name, await listAll(entry, "tools/list", "tools"));
    const clash = tools.find((t) => t.inputSchema?.properties && Object.hasOwn(t.inputSchema.properties, s.u.selector));
    if (clash) throw new Error(`tool "${clash.name}" has an argument named "${s.u.selector}"`);
    const prompts = s.caps.prompts ? await listAll(entry, "prompts/list", "prompts") : undefined;
    const changed = JSON.stringify(tools) !== JSON.stringify(s.baseTools);
    if (changed) s.baseTools = tools;
    if (prompts) s.prompts = prompts;
    return changed;
  } finally {
    entry.busy--;
    arm(s, account, entry);
  }
}

// Starts a background refresh for every upstream whose lists are older than its TTL. Never waits, never throws.
export function refreshStale(now = Date.now(), run = refreshTools) {
  for (const s of state.values()) {
    const ttl = s.u.toolsTtlMs;
    if (!ttl || !s.baseTools || s.refreshing || now - (s.toolsAt ?? 0) < ttl) continue;
    s.toolsAt = now;
    s.refreshing = run(s)
      .then((changed) => { if (changed) { log("tool list of", s.u.name, "changed"); hooks.toolsChanged(); } })
      .catch((e) => log("tool list refresh failed for", s.u.name, "(keeping the old list):", e.message))
      .finally(() => { s.refreshing = null; });
  }
}
