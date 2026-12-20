import fs from "node:fs";
import { PKG, log, AuthError, ConfigError, errorResult, backoffMs, sanitizeTools, tailText, tailWords } from "./util.mjs";
import { redact, registerEnvSecrets, settings as redactSettings } from "./redact.mjs";
import { overrideWarnings } from "./overrides.mjs";
import { subst, accountNames, pickDefault, allowed } from "./accounts.mjs";
import * as metrics from "./metrics.mjs";
import { spawnSpec, childKey } from "./reload.mjs";
import { withBreaker } from "./breaker.mjs";
import { watchToolList, stampTools, refreshStale } from "./toolcache.mjs";
import { Client, StdioClientTransport, IDLE_MS, CONNECT_TIMEOUT_MS, LOAD_WAIT_MS, FAIL_TTL_MS, state, hooks } from "./runtime.mjs";

// On Linux each child starts through setsid(1) and so leads its own process group. Upstreams started through npx, uvx or
// sh -c run the real server one level down; when the child closes (idle-kill, crash, shutdown) the rest of its group is
// sent SIGTERM, then SIGKILL after GROUP_KILL_GRACE_MS, so grandchildren are not orphaned. setsid execs in place (a
// non-detached child never leads a group), so the pid the SDK sees is the group id. Elsewhere only the child is killed.
export const SETSID = process.platform === "linux" ? ["/usr/bin/setsid", "/bin/setsid"].find((p) => fs.existsSync(p)) : undefined;
export const GROUP_KILL_GRACE_MS = 2000;

// Sends sig to process group pgid (0 only checks that it exists). Never signals pid 0, 1 or a negative id.
export function signalGroup(pgid, sig) {
  if (!SETSID || !Number.isInteger(pgid) || pgid <= 1) return false;
  try { process.kill(-pgid, sig); return true; } catch { return false; }
}

// Groups that were sent SIGTERM and wait for their SIGKILL. A closed child is already gone from every table, so an exit
// (shutdown, no upstream available) consults this set: otherwise its pending SIGKILL dies with the process.
const pending = new Set();
export const pendingGroups = () => [...pending];

// SIGTERM to what is left of a child's group, SIGKILL after the grace. Runs once per child: the pid is cleared first.
function stopGroup(entry) {
  const pgid = entry.pid;
  entry.pid = null;
  if (!signalGroup(pgid, "SIGTERM")) return;
  pending.add(pgid);
  setTimeout(() => { signalGroup(pgid, "SIGKILL"); pending.delete(pgid); }, GROUP_KILL_GRACE_MS).unref();
}

// Waits until no group is left (the SIGKILL timers fire on their own), then kills what a deadline leaves. Call before exiting.
export async function settleGroups(extra = [], ms = GROUP_KILL_GRACE_MS + 500) {
  const groups = () => new Set([...pending, ...extra]);
  for (const t0 = Date.now(); Date.now() - t0 < ms && [...groups()].some((g) => signalGroup(g, 0)); ) await new Promise((r) => setTimeout(r, 50));
  for (const g of groups()) signalGroup(g, "SIGKILL");
  pending.clear();
}

// Set at shutdown: no worker may start while the router is closing the ones it has.
let draining = false;
export const beginDrain = () => { draining = true; };

// Closes a child and then stops what is left of its process group. The SDK's own close event can wait forever when a
// grandchild holds the child's stdout open, so the group kill runs here, after close() returns.
export function closeEntry(entry) {
  return entry.client.close().catch(() => {}).finally(() => stopGroup(entry));
}

// With setsid in front, a missing command no longer fails the spawn; setsid prints why and exits. Use that line.
const startError = (entry, e) => {
  const why = SETSID && /setsid: failed to execute [^\n]*/.exec(entry.errTail)?.[0];
  return why ? new Error(redactSettings.logs ? redact(why) : why) : e;
};

// The environment a child gets: envPass-matched process.env, then the upstream and account env (placeholders and
// $VARs expanded), then the profile variable, minus router secrets. Also the source of truth for what counts as a secret.
export function resolvedEnv(s, account) {
  const { u } = s;
  return spawnSpec(u, account).env;
}

// opts.warmup false skips the configured warmup tool call (doctor starts children but never calls tools).
export function spawnChild(s, account, { warmup = true } = {}) {
  if (draining) throw new Error("the router is shutting down");
  const { u } = s;
  const { command, args, env } = spawnSpec(u, account);
  registerEnvSecrets(env); // the child's secret-named values never reach a log line, whatever their shape
  const transport = new StdioClientTransport(SETSID ? { command: SETSID, args: ["--", command, ...args], env, stderr: "pipe" } : { command, args, env, stderr: "pipe" });
  const client = new Client({ name: "acctmux", version: PKG.version }, { capabilities: {} });
  const entry = { client, timer: null, busy: 0, authFailed: null, errTail: "", pid: null, key: childKey(u, account), starting: true };
  metrics.inc("acctmux_child_starts_total", { upstream: u.name });
  // The SDK forgets the pid once the child exits, so keep it for the group kill.
  const start = transport.start.bind(transport);
  transport.start = async () => { await start(); entry.pid = entry.pgid = transport.pid; }; // pgid outlives stopGroup, which clears pid
  // Decode as one UTF-8 stream, so a character split across two chunks is not garbled.
  transport.stderr?.setEncoding("utf8");
  transport.stderr?.on("data", (d) => { entry.errTail = tailWords(entry.errTail + d, 1000); });
  if (u.authRequired) {
    // An upstream that wants interactive login blocks its call for minutes; spot that on stderr and fail fast instead.
    const re = u.authRequired.match && new RegExp(u.authRequired.match);
    let tail = "";
    // A reload may change or null s.u.authRequired while this child still runs: its login rules stay the ones it started with.
    entry.authMessage = u.authRequired.message;
    entry.authResultMatch = u.authRequired.resultMatch;
    transport.stderr?.on("data", (d) => {
      if (!re || entry.authFailed || entry.retired) return;
      tail = tailText(tail + d, 2000);
      if (re.test(tail)) markAuthFailed(s, account, entry);
    });
  }
  const showStderr = entry.showStderr = () => { if (entry.errTail.trim()) log("child stderr", u.name, account, JSON.stringify(redactSettings.logs ? redact(entry.errTail.trim()) : entry.errTail.trim())); entry.errTail = ""; };
  entry.ready = client.connect(transport, { timeout: CONNECT_TIMEOUT_MS }).then(async () => {
    if (u.warmup && warmup) {
      try {
        await client.request(
          { method: "tools/call", params: { name: u.warmup.tool, arguments: u.warmup.arguments ?? {} } },
          { timeout: CONNECT_TIMEOUT_MS },
        );
      } catch (e) { log("warmup failed", u.name, account, e.message); }
    }
    return entry;
  });
  entry.ready.then(() => { entry.starting = false; }, () => { entry.starting = false; setTimeout(showStderr, 200).unref(); });
  watchToolList(s, account, client);
  client.onclose = () => {
    clearTimeout(entry.timer);
    if (s.children.get(account) === entry) s.children.delete(account);
    stopGroup(entry);
  };
  return entry;
}

export function markAuthFailed(s, account, entry) {
  entry.authFailed = subst(entry.authMessage ?? "login required", account);
  // A child replaced by a config reload must not leave its auth state on the account's new child.
  if (s.children.get(account) !== entry) { closeEntry(entry); return; }
  s.authBroken.set(account, entry.authFailed);
  s.failures.set(account, { at: Date.now(), n: (s.failures.get(account)?.n ?? 0) + 1, err: new AuthError(entry.authFailed) });
  log("auth required", s.u.name, account);
  closeEntry(entry);
}

export function arm(s, account, entry) {
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (entry.busy) return arm(s, account, entry);
    log("idle-kill", s.u.name, account);
    if (s.children.get(account) === entry) s.children.delete(account);
    closeEntry(entry);
  }, IDLE_MS);
  entry.timer.unref?.();
}

// One metric event per failed start, however many callers waited on it.
function countStartFailure(s, entry) {
  if (entry.failCounted) return;
  entry.failCounted = true;
  metrics.inc("acctmux_child_failures_total", { upstream: s.u.name });
}

// Thrown by child() when `admit` refuses the call after a reload replaced the child it was waiting for.
export class AdmissionError extends Error {}

// The first caller to see a start fail records it (backoff, metric, cleanup); later ones find entry.failErr set.
// A retired entry's failure belongs to the config it started under, so it never enters the account's failure cache.
function noteStartFailure(s, account, entry, e) {
  if (entry.failErr) return;
  entry.failErr = entry.authFailed ? new AuthError(entry.authFailed) : startError(entry, e);
  if (!entry.retired) s.failures.set(account, { at: Date.now(), n: (s.failures.get(account)?.n ?? 0) + 1, err: entry.failErr });
  countStartFailure(s, entry);
  if (s.children.get(account) === entry) s.children.delete(account);
  closeEntry(entry);
}

// `admit` (optional) re-runs the caller's admission checks: a call that waited for a child the reload replaced must not
// run on the replacement unless the replacement's config still allows it. Returns an error message or null.
export async function child(s, account, admit) {
  const failed = s.failures.get(account);
  if (failed && Date.now() - failed.at < backoffMs(FAIL_TTL_MS, failed.n)) throw failed.err;
  let entry = s.children.get(account);
  if (!entry) { entry = spawnChild(s, account); s.children.set(account, entry); log("spawn", s.u.name, account); }
  try {
    await entry.ready;
    if (entry.authFailed) throw new AuthError(entry.authFailed);
  } catch (e) {
    // Replaced by a config reload while starting: that failure belongs to the old config, so try again with a fresh child.
    // Not when the reload removed the upstream or the account: that would start a child nobody tracks.
    if (entry.retired && s.children.get(account) !== entry) {
      if (s.removed || !accountNames(s.u).includes(account)) throw new Error(`account "${account}" was removed by a reload`);
      const refused = admit?.();
      if (refused) throw new AdmissionError(refused);
      return child(s, account, admit);
    }
    // Every waiter on this start lands here: the first one records and cleans up, the rest report the same error.
    noteStartFailure(s, account, entry, e);
    throw entry.failErr;
  }
  // A child a reload retired while it started must not clear what the replacement recorded (its failure backoff, its login state).
  if (s.children.get(account) === entry) { s.failures.delete(account); s.authBroken.delete(account); }
  return entry;
}

// Startup waits for the first load, so the fallback over other accounts is bounded by time (fast failures cost nothing).
export const BASE_LOAD_BUDGET_FACTOR = 3;
export const MAX_LIST_PAGES = 100;

export async function loadBase(s) {
  let lastErr;
  const started = Date.now();
  const tried = new Set();
  // Accounts are read again on every round: a config reload can change them while this runs.
  for (;;) {
    if (s.removed) throw new Error(`upstream ${s.u.name} was removed by a reload`);
    const names = accountNames(s.u);
    if (!names.length) throw new Error(`no accounts found for ${s.u.name}`);
    const first = pickDefault(s.u, names);
    const account = [first, ...names.filter((n) => n !== first)].find((n) => !tried.has(n));
    if (!account || (lastErr && Date.now() - started >= BASE_LOAD_BUDGET_FACTOR * CONNECT_TIMEOUT_MS)) throw lastErr;
    tried.add(account);
    try { await loadBaseFrom(s, account); return; }
    catch (e) {
      lastErr = e;
      log("base load failed", s.u.name, account, e.message);
      if (e instanceof ConfigError) throw lastErr;
    }
  }
}

// Why a tool list cannot be served with this upstream's selector, or null.
export function selectorClash(u, tools) {
  const clash = tools.find((t) => t.inputSchema?.properties && Object.hasOwn(t.inputSchema.properties, u.selector));
  return clash ? `tool "${clash.name}" already has an argument named "${u.selector}"; set "selector" (globally or on upstream "${u.name}") to another name` : null;
}

export function warnPolicy(u, tools) {
  const toolNames = new Set([...tools.map((t) => t.name), "prompts/get", "resources/list", "resources/read"]);
  for (const [who, pol] of Object.entries(u.policy)) {
    for (const n of [...(pol.allow ?? []), ...(pol.deny ?? [])]) if (!toolNames.has(n)) log("warning: policy", JSON.stringify(who), "of upstream", u.name, "names unknown tool", JSON.stringify(n));
  }
}

export async function loadBaseFrom(s, account) {
  // A reload can leave a live child for this account; reuse it instead of replacing (and leaking) it.
  const fresh = !s.children.has(account);
  const entry = s.children.get(account) ?? spawnChild(s, account);
  s.children.set(account, entry);
  // Busy while the lists are read, so the idle timer cannot kill a reused child under it.
  entry.busy++;
  let started = false;
  try {
    await entry.ready;
    started = true;
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    const listAll = async (method, key) => {
      const out = [];
      let cursor;
      for (let page = 0; ; page++) {
        if (page >= MAX_LIST_PAGES) throw new Error(`${method} returned more than ${MAX_LIST_PAGES} pages`);
        const r = await entry.client.request({ method, params: cursor ? { cursor } : {} }, { timeout: Math.max(1, deadline - Date.now()) });
        if (!Array.isArray(r[key])) throw new Error(`${method} returned no ${key} list`);
        out.push(...r[key]);
        cursor = r.nextCursor;
        if (!cursor) return out;
      }
    };
    const tools = sanitizeTools(s.u.name, await listAll("tools/list", "tools"));
    if (s.removed || entry.retired) throw new ConfigError(`${s.u.name} was reloaded while its tools loaded`);
    const clash = selectorClash(s.u, tools);
    if (clash) throw new ConfigError(clash);
    const caps = entry.client.getServerCapabilities() ?? {};
    const prompts = caps.prompts ? await listAll("prompts/list", "prompts") : undefined;
    warnPolicy(s.u, tools);
    for (const w of overrideWarnings(s.u, s.pools, new Set([...tools.map((t) => t.name), "prompts/get", "resources/list", "resources/read"]))) log(w);
    if (s.removed || entry.retired) throw new ConfigError(`${s.u.name} was reloaded while its tools loaded`);
    // The selector may have changed while the prompts loaded.
    const late = selectorClash(s.u, tools);
    if (late) throw new ConfigError(late);
    s.caps = caps;
    if (prompts) s.prompts = prompts;
    s.serverInfo = entry.client.getServerVersion() ?? s.serverInfo;
    s.instructions = entry.client.getInstructions();
    s.baseTools = tools;
  } catch (e) {
    // A reused child that started fine may be serving other calls: a failed list read does not justify closing it.
    // Nor does a fresh one that other calls already use (busy counts this load too): they own it now, and the idle timer ends it.
    if (!started) {
      noteStartFailure(s, account, entry, e);
      setTimeout(entry.showStderr, 200).unref();
    } else if (fresh && entry.busy <= 1) {
      setTimeout(entry.showStderr, 200).unref();
      if (s.children.get(account) === entry) s.children.delete(account);
      closeEntry(entry);
    }
    throw startError(entry, e);
  } finally {
    entry.busy--;
    if (s.children.get(account) === entry) arm(s, account, entry);
  }
  stampTools(s, account);
  log("cached", s.baseTools.length, "tools from", s.u.name, account);
}

// Loads start in the background right after the port opens. A request waits for upstreams that have not finished their
// first attempt, but only up to loadWaitMs; later retries of a failed upstream never delay anyone.
export const loadAttempt = (s) => (s.loading ??= loadBase(s)
  .then(() => hooks.toolsChanged())
  .catch((e) => { s.loadFail = Date.now(); s.loadFails = (s.loadFails ?? 0) + 1; log("upstream unavailable", s.u.name, e.message); })
  .finally(() => { s.loading = null; }));

// Every unloaded upstream gets its attempt started, but only the scope's own upstreams are waited for, and not at all with
// `wait: false` (the MCP handlers: the HTTP layer already waited once for this request, so loadWaitMs is paid at most once).
export async function ensureLoaded(scope = null, { wait = true } = {}) {
  refreshStale();
  const waits = [];
  for (const s of state.values()) {
    if (s.baseTools) continue;
    const first = !s.loadFail && wait && (!scope || scope.upstreamOk(s.u));
    if (s.loading) { if (first) waits.push(s.loading); continue; }
    if (Date.now() - s.loadFail >= backoffMs(FAIL_TTL_MS, s.loadFails)) { const p = loadAttempt(s); if (first) waits.push(p); }
  }
  if (!waits.length) return;
  let timer;
  await Promise.race([Promise.all(waits), new Promise((r) => { timer = setTimeout(r, LOAD_WAIT_MS); })]);
  clearTimeout(timer);
}

// With a scope (scoped client endpoint) only the client's in-scope upstreams count.
export const anyLoaded = (scope = null) => [...state.values()].some((s) => s.baseTools && (!scope || scope.upstreamOk(s.u)));

// A server is built from what has loaded, so a request that finds nothing loaded after the wait is told to retry.
export async function loadedOrRetry(res, scope = null) {
  await ensureLoaded(scope);
  if (anyLoaded(scope)) return true;
  res.writeHead(503, { "Retry-After": "5" }).end();
  return false;
}

export async function withChild(s, account, fn) {
  const entry = await resourceChild(s, account);
  entry.busy++;
  try { return await fn(entry); }
  finally { entry.busy--; arm(s, account, entry); }
}

export async function resourceChild(s, account) {
  try { return await child(s, account); }
  catch (e) { throw new Error(e instanceof AuthError ? e.message : `Failed to start account "${account}": ${e.message}`); }
}

// One tools/call on one account. `upstream` is false when the result was made by the router (start failure, login needed);
// `auth` is true when the account needs a login, so a pool reports it instead of quietly serving the call from another member.
// Metrics wrap the breaker-guarded forward, so a call refused by an open breaker still counts.
const guardedForward = withBreaker(forwardRaw);
export async function forward(s, account, tool, args, extra) {
  let outcome = "exception";
  try {
    const r = await guardedForward(s, account, tool, args, extra);
    outcome = r.auth ? "auth" : r.breaker ? "breaker_open" : !r.upstream ? "router_error" : r.result?.isError ? "tool_error" : "ok";
    return r;
  } finally { metrics.inc("acctmux_calls_total", { upstream: s.u.name, tool: tool.name, outcome }); }
}

// Errors of calls cancelled before anything reached the worker, so the audit log does not name a worker that never saw them.
export const undispatched = new WeakSet();

async function forwardRaw(s, account, tool, args, extra) {
  let entry;
  // Admission was decided on the config of the moment: a retry onto a reload's replacement child repeats the policy check.
  const admit = () => (allowed(s.u, account, tool.name) ? null : `Tool "${tool.name}" is not permitted for account "${account}"`);
  try { entry = await child(s, account, admit); }
  catch (e) {
    if (e instanceof AdmissionError) return { upstream: false, started: false, result: errorResult(e.message) };
    if (e instanceof AuthError) return { upstream: false, started: false, auth: true, result: errorResult(e.message) };
    return { upstream: false, started: false, result: errorResult(`Failed to start account "${account}": ${e.message}`) };
  }
  entry.busy++;
  try {
    // An already-aborted request is rejected by the SDK before anything is sent: mark that error as never dispatched.
    const aborted = extra?.signal?.aborted;
    let result;
    try {
      result = await entry.client.request(
        { method: "tools/call", params: { name: tool.name, arguments: args } },
        { timeout: s.u.callTimeoutMs, signal: extra.signal },
      );
    } catch (e) { if (aborted && e && typeof e === "object") undispatched.add(e); throw e; }
    const rm = entry.authResultMatch;
    if (rm && result.isError && result.content?.some((c) => c.type === "text" && new RegExp(rm).test(c.text))) {
      markAuthFailed(s, account, entry);
      return { upstream: false, auth: true, result: errorResult(entry.authFailed) };
    }
    return { upstream: true, result };
  } catch (e) {
    if (entry.authFailed) return { upstream: false, auth: true, result: errorResult(entry.authFailed) };
    throw e;
  } finally {
    entry.busy--;
    arm(s, account, entry);
  }
}

