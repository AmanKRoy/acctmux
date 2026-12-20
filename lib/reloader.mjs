import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { expand, envVar, log } from "./util.mjs";
import { loadConfig, resolveToken, ConfigInvalid } from "./config.mjs";
import { CONFIG, state, makeState, hooks, liveUpstreamNames } from "./runtime.mjs";
import { closeEntry, loadAttempt, selectorClash, warnPolicy } from "./workers.mjs";
import { surface, listedTool } from "./surface.mjs";
import { makeScope, scopeSurface } from "./clients.mjs";
import { accountNames, allowed } from "./accounts.mjs";
import { diff, restartRequired, stable } from "./reload.mjs";
import { breakerOf } from "./breaker.mjs";

// Config hot reload (SIGHUP, optionally a file watch). The new file is parsed and validated completely before anything
// changes; any error keeps the running config. Upstream settings are swapped in place on the existing per-upstream
// records, so requests that are mid-flight keep a consistent view. Children whose reuse key (see reload.mjs) is
// unchanged are untouched, so their sessions survive. Replaced or removed children are taken out of the table at once
// (new calls start fresh ones) and closed, process group included, once their in-flight calls finish or after
// reload.graceMs (default 30000), whichever comes first. See docs/CONFIG.md, "Reloading the config".

export const DEFAULT_GRACE_MS = 30000;
export const DEFAULT_DEBOUNCE_MS = 300;

// Children that were replaced but may still be finishing calls; shutdown must close them too.
export const retiring = new Set();

export let shuttingDown = false;

function retire(entry, graceMs) {
  entry.retired = true;
  retiring.add(entry);
  const started = Date.now();
  const tick = () => {
    // A child that is still starting counts as busy: a request is waiting on it.
    if ((entry.busy || entry.starting) && Date.now() - started < graceMs) { setTimeout(tick, 100).unref(); return; }
    clearTimeout(entry.timer);
    closeEntry(entry).finally(() => retiring.delete(entry));
  };
  tick();
}

// What listening clients see: the main list plus every scoped client's own view (a policy change can empty only that one).
// Clients are restart-only, so their scopes are built once.
let scopes;
const sig = () => {
  scopes ??= [...CONFIG.clients.values()].map((c) => makeScope(c, liveUpstreamNames));
  const view = (m, scope) => [...m].map(([name, e]) => [name, e.choices, listedTool(e, scope)]);
  return JSON.stringify([view(surface(), null), ...scopes.map((sc) => view(scopeSurface(surface(sc), sc, allowed), sc))]);
};

// Forgets everything the router learned about one account (failures, login state, breaker, pool cooldown and usage), for
// an account that a reload replaced or removed: new credentials must not inherit the old ones' penalties.
export function resetAccount(s, account) {
  s.failures.delete(account);
  s.authBroken.delete(account);
  s.breaker?.forget(account);
  // Incarnation counter for pool calls (see callPool): a late verdict from the old credentials must not touch the new ones.
  (s.gens ??= new Map()).set(account, (s.gens.get(account) ?? 0) + 1);
  s.cool.delete(account);
  s.usage.delete(account);
  s.usageTry.delete(account);
}

// A pool whose settings did not change keeps its live object (round-robin cursor, usage lookup in flight).
export function mergePools(s, u, pools) {
  const out = new Map();
  for (const [name, p] of pools) out.set(name, s.pools.has(name) && stable(s.u.pools?.[name]) === stable(u.pools?.[name]) ? s.pools.get(name) : p);
  return out;
}

// Loads the new config and applies it. Never throws and never exits; resolves to { ok, ... } and logs the outcome.
export async function reloadConfig(reason = "manual") {
  if (shuttingDown) { log(`reload (${reason}) ignored: shutting down`); return { ok: false, errors: ["shutting down"] }; }
  try { return apply(reason); }
  catch (e) { log(`reload (${reason}) failed, keeping the current config:`, e.message); return { ok: false, errors: [e.message] }; }
}

function reject(reason, errors) {
  log(`reload (${reason}) rejected, keeping the current config. ${errors.length} problem(s):`);
  for (const m of errors) console.error(`  ${m}`);
  return { ok: false, errors };
}

function apply(reason) {
  let next;
  try { next = loadConfig(); }
  catch (e) {
    if (!(e instanceof ConfigInvalid)) { log(`reload (${reason}) failed, keeping the current config:`, e.message); return { ok: false, errors: [e.message] }; }
    return reject(reason, e.errors);
  }
  // Startup refuses a config whose auth section is unusable (or whose main token a client shares); a reload that would
  // fail the next restart is refused too. The running token stays in force either way (auth is restart-only).
  try {
    const t = resolveToken(next);
    if (t) for (const c of next.clients.values()) if (c.hash.equals(t.hash)) return reject(reason, [`clients.${c.slug}: its token is the same as the main auth token; give every client its own token`]);
  } catch (e) { return reject(reason, [e.message]); }
  const stale = restartRequired(CONFIG, next);
  if (stale.length) log(`warning: restart required for ${stale.join(", ")}; the running values stay in effect`);

  const plan = diff(CONFIG, next, { liveKey: (up, account) => state.get(up)?.children.get(account)?.key, liveAccounts: (up) => [...(state.get(up)?.children.keys() ?? [])] });
  const graceMs = next.reload?.graceMs ?? DEFAULT_GRACE_MS;
  const newUp = new Map(next.upstreams.map((u) => [u.name, u]));

  // Everything that can fail is checked before the first change, so a rejected or broken reload leaves nothing half-applied.
  const problems = [];
  for (const name of plan.upstreams.stop) if (!state.has(name)) problems.push(`internal: upstream ${name} is not running`);
  const merged = new Map();
  for (const name of plan.upstreams.changed) {
    const s = state.get(name), u = newUp.get(name);
    if (!s || !next.pools.get(name)) { problems.push(`internal: cannot update upstream ${name}`); continue; }
    if (s.baseTools) { const clash = selectorClash(u, s.baseTools); if (clash) problems.push(`upstream ${name}: ${clash}`); }
    merged.set(name, mergePools(s, u, next.pools.get(name)));
  }
  for (const name of plan.upstreams.start) if (state.has(name) || !next.pools.get(name)) problems.push(`internal: cannot start upstream ${name}`);
  if (problems.length) return reject(reason, problems);

  const before = sig();
  const stopped = new Set();
  const stopAccount = (s, account) => {
    const entry = s.children.get(account);
    resetAccount(s, account);
    if (!entry) return;
    s.children.delete(account);
    stopped.add(entry);
    retire(entry, graceMs);
  };

  for (const name of plan.upstreams.stop) {
    const s = state.get(name);
    s.removed = true;
    for (const account of [...s.children.keys()]) stopAccount(s, account);
    state.delete(name);
  }
  for (const { upstream, account } of [...plan.accounts.stop, ...plan.accounts.changed]) {
    const s = state.get(upstream);
    if (s) stopAccount(s, account);
  }
  const reload = [];
  for (const name of plan.upstreams.changed) {
    const s = state.get(name);
    const u = newUp.get(name);
    const policyMoved = stable(s.u.policy) !== stable(u.policy);
    s.u = u;
    // Reconcile the breaker now, not on the next call: off and on again between two calls must not revive the old open state.
    breakerOf(s);
    s.pools = merged.get(name);
    // Cooldown and usage state survives for members that still exist in a pool; the rest is dropped.
    const members = new Set([...s.pools.values()].flatMap((p) => p.members));
    for (const m of [s.cool, s.usage, s.usageTry]) for (const k of [...m.keys()]) if (!members.has(k)) m.delete(k);
    // An account that is gone (a scanned directory vanished) leaves no child to stop, only its failure state.
    const names = new Set(accountNames(u));
    for (const k of [...s.failures.keys(), ...s.authBroken.keys()]) if (!names.has(k)) resetAccount(s, k);
    // A new config gets a fresh chance at an upstream that was failing to load.
    if (!s.baseTools) { s.loadFail = 0; s.loadFails = 0; }
    else if (policyMoved) warnPolicy(u, s.baseTools);
    if (!s.baseTools || plan.accounts.changed.some((a) => a.upstream === name)) reload.push(s);
  }
  // Removing the account that refreshes the lists leaves toolsTtlMs pointing at a dead child; a reload re-picks it. This
  // applies to an unchanged definition too: a scanned account can vanish from disk under an identical config.
  for (const name of [...plan.upstreams.keep, ...plan.upstreams.changed]) {
    const s = state.get(name);
    if (s?.baseTools && !reload.includes(s) && plan.accounts.stop.some((a) => a.upstream === name && a.account === s.toolsAccount)) reload.push(s);
  }
  for (const name of plan.upstreams.start) {
    const s = makeState(newUp.get(name), next.pools.get(name));
    state.set(name, s);
    reload.push(s);
  }
  // The first upstream in the file wins a tool-name collision, so the live table follows the file's order.
  const live = new Map(state);
  state.clear();
  for (const u of next.upstreams) if (live.has(u.name)) state.set(u.name, live.get(u.name));
  CONFIG.upstreams = next.upstreams;
  CONFIG.pools = next.pools;
  CONFIG.selector = next.selector;
  CONFIG.reload = next.reload;
  syncWatch();

  // The base tool list is re-read through the new children. The old list stays until the new one loads, so a failing
  // upstream is never wiped from tools/list.
  for (const s of reload) { const go = () => loadAttempt(s); if (s.loading) s.loading.finally(go); else go(); }
  if (sig() !== before) hooks.toolsChanged();

  const names = (l) => l.length ? ` ${l.join(",")}` : " -";
  log(`reload (${reason}) applied: upstreams started${names(plan.upstreams.start)} stopped${names(plan.upstreams.stop)} changed${names(plan.upstreams.changed)} unchanged${names(plan.upstreams.keep)};`,
    `children kept ${[...state.values()].reduce((n, s) => n + s.children.size, 0)} replaced-or-stopped ${stopped.size}`);
  return { ok: true, plan, restartRequired: stale };
}

let chain = Promise.resolve();
// Reloads never overlap: a request that arrives while one runs waits for it. A failed reload never blocks the next one.
export const requestReload = (reason) => (chain = chain.then(() => reloadConfig(reason)).catch((e) => { log("reload error:", e.message); return { ok: false, errors: [e.message] }; }));

const configFile = () => path.resolve(expand(envVar("CONFIG") || "~/.config/acctmux/config.json"));
const realOr = (f) => { try { return fs.realpathSync(f); } catch { return f; } };
const fileHash = () => { try { return crypto.createHash("sha256").update(fs.readFileSync(configFile())).digest("hex"); } catch { return null; } };

const watchers = new Map();
let timer = null;
let retry = null;
let retryMs = 1000;
let seen = null;
let watching = false; // true from the first setup until watching is turned off; a retry after an error keeps `seen`
let watched = new Map(); // directory -> basenames of the config file and of its symlink target there; callbacks read the current value

const closeWatchers = () => { for (const w of watchers.values()) w.close(); watchers.clear(); clearTimeout(timer); };

function onChange() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const h = fileHash();
    if (h === seen) return;
    seen = h;
    requestReload("file change");
  }, CONFIG.reload?.debounceMs ?? DEFAULT_DEBOUNCE_MS);
  timer.unref();
}

function retryLater(e) {
  log(`config watch disabled (${e.message}); retrying in ${retryMs / 1000}s`);
  clearTimeout(retry);
  retry = setTimeout(syncWatch, retryMs);
  retry.unref();
  retryMs = Math.min(retryMs * 2, 60000);
}

// Editors replace the file instead of writing it, so directories are watched and events are filtered by name. For a
// symlinked config both the link's directory and the target's are watched, and re-resolved on every event. The link and
// its target may share a directory, so a directory can carry two names.
function syncWatch() {
  const want = CONFIG.reload?.watch === true && !shuttingDown;
  if (!want) { if (watchers.size) { closeWatchers(); log("config watch off"); } clearTimeout(retry); watching = false; return; }
  const file = configFile();
  watched = new Map();
  for (const f of [file, realOr(file)]) watched.set(path.dirname(f), (watched.get(path.dirname(f)) ?? new Set()).add(path.basename(f)));
  for (const [dir, w] of watchers) if (!watched.has(dir)) { w.close(); watchers.delete(dir); }
  if (!watching) { seen = fileHash(); watching = true; }
  for (const dir of watched.keys()) {
    if (watchers.has(dir)) continue;
    try {
      const w = fs.watch(dir, { persistent: false }, (_ev, name) => {
        if (name && !watched.get(dir)?.has(name)) return;
        syncWatch();
        onChange();
      });
      w.on("error", (e) => { closeWatchers(); retryLater(e); });
      watchers.set(dir, w);
      retryMs = 1000;
      log("watching", path.join(dir, [...watched.get(dir)].join(",")));
    } catch (e) { retryLater(e); }
  }
  // Edits made while the watcher was down (after an error, before the retry) are not lost.
  if (watchers.size && fileHash() !== seen) onChange();
}

// Called by the shutdown handler: no reload may start new children while the router is closing them.
export function stopReloading() {
  shuttingDown = true;
  closeWatchers();
  clearTimeout(retry);
}

export function installReload() {
  process.on("SIGHUP", () => { seen = fileHash(); requestReload("SIGHUP"); });
  syncWatch();
}
