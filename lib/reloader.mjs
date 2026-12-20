import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { expand, envVar, log } from "./util.mjs";
import { loadConfig, ConfigInvalid } from "./config.mjs";
import { CONFIG, state, makeState, hooks } from "./runtime.mjs";
import { closeEntry, loadAttempt } from "./workers.mjs";
import { surface } from "./surface.mjs";
import { diff, restartRequired } from "./reload.mjs";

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

function retire(entry, graceMs) {
  retiring.add(entry);
  const started = Date.now();
  const tick = () => {
    if (entry.busy && Date.now() - started < graceMs) { setTimeout(tick, 100).unref(); return; }
    clearTimeout(entry.timer);
    closeEntry(entry).finally(() => retiring.delete(entry));
  };
  tick();
}

const sig = () => JSON.stringify([...surface()].map(([name, e]) => [name, e.choices, e.s.u.selector, e.tool.inputSchema ?? null]));

// Loads the new config and applies it. Never throws and never exits; resolves to { ok, ... } and logs the outcome.
export async function reloadConfig(reason = "manual") {
  let next;
  try { next = loadConfig(); }
  catch (e) {
    if (!(e instanceof ConfigInvalid)) { log(`reload (${reason}) failed, keeping the current config:`, e.message); return { ok: false, errors: [e.message] }; }
    log(`reload (${reason}) rejected, keeping the current config. ${e.errors.length} problem(s):`);
    for (const m of e.errors) console.error(`  ${m}`);
    return { ok: false, errors: e.errors };
  }
  const stale = restartRequired(CONFIG, next);
  if (stale.length) log(`warning: restart required for ${stale.join(", ")}; the running values stay in effect`);

  const plan = diff(CONFIG, next);
  const graceMs = next.reload?.graceMs ?? DEFAULT_GRACE_MS;
  const before = sig();
  const newUp = new Map(next.upstreams.map((u) => [u.name, u]));
  const stopped = new Set();
  const stopAccount = (s, account) => {
    const entry = s.children.get(account);
    s.failures.delete(account);
    s.authBroken.delete(account);
    if (!entry) return;
    s.children.delete(account);
    stopped.add(entry);
    retire(entry, graceMs);
  };

  // Everything below is synchronous: no request sees a half-applied plan.
  for (const name of plan.upstreams.stop) {
    const s = state.get(name);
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
    s.u = u;
    s.pools = next.pools.get(name);
    // Cooldown and usage state survives for members that still exist in a pool; the rest is dropped.
    const members = new Set([...s.pools.values()].flatMap((p) => p.members));
    for (const m of [s.cool, s.usage, s.usageTry]) for (const k of [...m.keys()]) if (!members.has(k)) m.delete(k);
    // A new config gets a fresh chance at an upstream that was failing to load.
    if (!s.baseTools) { s.loadFail = 0; s.loadFails = 0; }
    if (!s.baseTools || plan.accounts.changed.some((a) => a.upstream === name)) reload.push(s);
  }
  for (const name of plan.upstreams.start) {
    const s = makeState(newUp.get(name), next.pools.get(name));
    state.set(name, s);
    reload.push(s);
  }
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
// Reloads never overlap: a request that arrives while one runs waits for it.
export const requestReload = (reason) => (chain = chain.then(() => reloadConfig(reason)));

const configFile = () => path.resolve(expand(envVar("CONFIG") || "~/.config/acctmux/config.json"));
const fileHash = () => { try { return crypto.createHash("sha256").update(fs.readFileSync(configFile())).digest("hex"); } catch { return null; } };

let watcher = null;
let timer = null;
let seen = null;

// Editors replace the file instead of writing it, so the directory is watched and events are filtered by name.
function syncWatch() {
  const want = CONFIG.reload?.watch === true;
  if (!want && watcher) { watcher.close(); watcher = null; clearTimeout(timer); log("config watch off"); }
  if (!want || watcher) return;
  const file = configFile();
  seen = fileHash();
  try {
    watcher = fs.watch(path.dirname(file), { persistent: false }, (_ev, name) => {
      if (name && name !== path.basename(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const h = fileHash();
        if (h === seen) return;
        seen = h;
        requestReload("file change");
      }, CONFIG.reload?.debounceMs ?? DEFAULT_DEBOUNCE_MS);
      timer.unref();
    });
    watcher.on("error", (e) => { log("config watch error", e.message); watcher?.close(); watcher = null; });
    log("watching", file);
  } catch (e) { log("config watch failed:", e.message); }
}

export function installReload() {
  process.on("SIGHUP", () => { seen = fileHash(); requestReload("SIGHUP"); });
  syncWatch();
}
