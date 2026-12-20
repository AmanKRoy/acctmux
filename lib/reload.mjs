import crypto from "node:crypto";
import { stripRouterSecrets } from "./env.mjs";
import { expand } from "./util.mjs";
import { subst, accountList } from "./accounts.mjs";

// Pure half of config hot reload: how a child is spawned, a key that says whether a live child still matches the
// config, and the plan that compares two configs. Nothing here touches the running router.

// What one (upstream, account) child is started with. spawnChild in workers.mjs uses this too, so the reuse key can
// never drift from the real spawn: command, args and the environment after envPass, upstream env, per-account env,
// {account} substitution and profileEnv.
export function spawnSpec(u, account, accounts = accountList(u), processEnv = process.env) {
  const extra = accounts.find((a) => a.name === account)?.env ?? {};
  const re = new RegExp(u.envPass);
  const env = Object.fromEntries(Object.entries(processEnv).filter(([k]) => re.test(k)));
  for (const [k, v] of Object.entries({ ...u.env, ...extra })) env[k] = expand(subst(v, account));
  if (u.profileEnv) {
    delete env[u.profileEnv];
    if (account !== u.defaultAccount) env[u.profileEnv] = account;
  }
  stripRouterSecrets(env);
  return { command: expand(u.command), args: u.args.map((a) => expand(subst(a, account))), env };
}

// Key order must not matter, so objects are written with sorted keys.
export function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v instanceof Map) return `Map${stable(Object.fromEntries([...v].map(([k, x]) => [String(k), x])))}`;
  if (v instanceof Set) return `Set[${[...v].map(stable).sort().join(",")}]`;
  if (Buffer.isBuffer(v)) return `"${v.toString("hex")}"`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

// A live child is reused only when this is equal. Besides the spawn spec it covers what the child's closures were built
// from (authRequired, warmup), because those are not re-read from the config after the spawn. The cwd is not
// configurable (children inherit the router's), so it is not part of the key. Only a hash leaves this function, since
// the env holds tokens.
export function childKey(u, account, accounts, processEnv) {
  return crypto.createHash("sha256").update(stable({ ...spawnSpec(u, account, accounts, processEnv), authRequired: u.authRequired ?? null, warmup: u.warmup ?? null })).digest("hex");
}

// diff(oldConfig, newConfig) -> { upstreams: {keep, start, stop, changed}, accounts: {keep, start, stop, changed} }
// upstreams: names. keep = identical config, changed = same name but any setting differs, start = new, stop = gone.
// accounts: { upstream, account } for every (upstream, account) pair. keep = same reuse key (a live child stays),
// changed = key differs (a live child is replaced), start = new pair, stop = removed pair or removed upstream.
// liveKey(upstream, account) returns the key a running child was spawned with (or undefined).
// liveAccounts(upstream) lists the accounts that have a live child: a scanned account whose directory has vanished is
// missing from both configs but must still be stopped.
// accountsOf and processEnv can be injected for tests; accounts are evaluated now, so a scan config reflects the disk.
export function diff(oldCfg, newCfg, { accountsOf = accountList, processEnv = process.env, liveKey, liveAccounts } = {}) {
  const oldUp = new Map(oldCfg.upstreams.map((u) => [u.name, u]));
  const newUp = new Map(newCfg.upstreams.map((u) => [u.name, u]));
  const upstreams = { keep: [], start: [], stop: [], changed: [] };
  const accounts = { keep: [], start: [], stop: [], changed: [] };
  const keys = (u) => { const list = accountsOf(u); return new Map(list.map((a) => [a.name, childKey(u, a.name, list, processEnv)])); };
  for (const [name, u] of oldUp) {
    const n = newUp.get(name);
    const before = keys(u);
    const order = [...before.keys()].join("\0");
    // A live child is judged by the key it was spawned with, not by what the old config would give today.
    for (const account of liveAccounts?.(name) ?? []) if (!before.has(account)) before.set(account, "");
    for (const account of before.keys()) { const live = liveKey?.(name, account); if (live) before.set(account, live); }
    if (!n) {
      upstreams.stop.push(name);
      for (const account of before.keys()) accounts.stop.push({ upstream: name, account });
      continue;
    }
    const after = keys(n);
    // The first account is the implicit default, so a reorder alone (invisible to stable(), which sorts keys) is a change.
    upstreams[stable(u) === stable(n) && order === [...after.keys()].join("\0") ? "keep" : "changed"].push(name);
    for (const [account, key] of before) {
      if (!after.has(account)) accounts.stop.push({ upstream: name, account });
      else accounts[after.get(account) === key ? "keep" : "changed"].push({ upstream: name, account });
    }
    for (const account of after.keys()) if (!before.has(account)) accounts.start.push({ upstream: name, account });
  }
  for (const [name, n] of newUp) {
    if (oldUp.has(name)) continue;
    upstreams.start.push(name);
    for (const account of keys(n).keys()) accounts.start.push({ upstream: name, account });
  }
  return { upstreams, accounts };
}

// Top-level settings that are read once at startup (listeners, limits, auth, SDK location). A reload keeps the running
// values and warns when the file now says something else.
export const RESTART_ONLY = ["port", "host", "tcp", "socket", "sdkRoot", "auth", "idleMs", "maxBody", "connectTimeoutMs", "loadWaitMs", "failTtlMs", "accountPollMs", "audit", "redact", "redactResults", "searchMode", "clients"];

// A loaded client carries upstreamNames (derived from the upstream list, not from the clients section), so an upstream
// added, removed or renamed must not look like a change to the clients.
const settingOf = (cfg, k) => {
  if (k !== "clients" || !(cfg.clients instanceof Map)) return cfg[k];
  return new Map([...cfg.clients].map(([slug, c]) => { const rest = { ...c }; delete rest.upstreamNames; return [slug, rest]; }));
};
export const restartRequired = (oldCfg, newCfg) => RESTART_ONLY.filter((k) => stable(settingOf(oldCfg, k)) !== stable(settingOf(newCfg, k)));
