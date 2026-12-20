import crypto from "node:crypto";
import fs from "node:fs";
import { PRESETS } from "./presets.mjs";
import { PKG, ROOT, ownSdk, envVar, expand, ACCOUNT_NAME, readableByOthers, unknownKeys, readSecretFile, MAX_TIMER_MS } from "./util.mjs";
import { loadPools } from "./pool.mjs";
import { expandConfig, checkUpstreamEnv } from "./env.mjs";
import { validateRisk } from "./risk.mjs";
import { checkAudit } from "./audit.mjs";
import { checkRateLimit } from "./ratelimit.mjs";
import { validateToolOverrides } from "./overrides.mjs";
import { loadClients } from "./clients.mjs";
import { registerSecrets } from "./redact.mjs";
import { loadBreaker } from "./breaker.mjs";
import { loadToolsTtl } from "./toolttl.mjs";

const UPSTREAM_DEFAULTS = {
  args: [],
  env: {},
  envPass: "^(PATH|HOME|USER|LANG|LC_.*|TZ|XDG_.*)$",
  profileEnv: null,
  defaultAccount: "default",
  requireAccount: false,
  callTimeoutMs: 300000,
  warmup: null,
  authRequired: null,
  policy: {},
  prefix: "conditional",
};

// Every key the config may hold, per section. Keys starting with "_", "//" or "$" are free for comments and "$schema".
const TOP_KEYS = ["port", "idleMs", "maxBody", "connectTimeoutMs", "loadWaitMs", "failTtlMs", "host", "selector", "tcp", "accountPollMs", "socket", "sdkRoot", "upstreams", "auth", "stateful", "sessionTtlMs", "maxSessions", "redact", "redactResults", "audit", "searchMode", "clients", "reload"];
const COMMENT_KEY = /^(_|\/\/|\$)/;
const UPSTREAM_KEYS = ["name", "preset", "command", "args", "env", "envPass", "profileEnv", "defaultAccount", "requireAccount", "callTimeoutMs", "warmup", "authRequired", "policy", "accounts", "pools", "selector", "selectorDescription", "instructionsOverride", "prefix", "redactResults", "allowUnsafeEnv", "requireAccountFor", "risk", "rateLimit", "toolOverrides", "breaker", "toolsTtlMs"];

// The router exposes "<upstream>__<tool>" on clashes, so "__" or an edge "_" in an upstream name would make that ambiguous.
const UPSTREAM_NAME = /^[A-Za-z0-9-](?:[A-Za-z0-9-]|_(?!_))*$/;
const upstreamNameOk = (n) => UPSTREAM_NAME.test(n) && !n.endsWith("_");

// Thrown by loadConfig with every problem found, so the caller decides what to do (exit at startup).
export class ConfigInvalid extends Error {
  constructor(errors) { super(errors.join("\n")); this.errors = errors; }
}

const timerOk = (v, min) => typeof v === "number" && Number.isInteger(v) && v >= min && v <= MAX_TIMER_MS;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envValueOk = (v) => ["string", "number", "boolean"].includes(typeof v);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// " at line L column C" for a JSON.parse error, or "" when V8 gives no position. Never returns any of the text itself.
function jsonPosition(text, e) {
  const m = /\bposition (\d+)/.exec(String(e?.message));
  if (!m) return "";
  const pos = Math.min(Number(m[1]), text.length);
  const before = text.slice(0, pos);
  const line = before.split("\n").length;
  return ` at line ${line} column ${pos - (before.lastIndexOf("\n") + 1) + 1}`;
}

export function loadConfig() {
  const errors = [];
  const err = (m) => { errors.push(m); };
  const file = expand(envVar("CONFIG") || "~/.config/acctmux/config.json");
  let user = {};
  if (fs.existsSync(file)) {
    try { user = JSON.parse(fs.readFileSync(file, "utf8")); }
    // V8 quotes a slice of the source in JSON errors (in a format that changes between versions), and that can be part of a token.
    // So no part of e.message is shown: only a line and column worked out here from the position V8 reports.
    catch (e) { throw new ConfigInvalid([`bad config ${file}: not valid JSON${jsonPosition(fs.readFileSync(file, "utf8"), e)}`]); }
    if (!isObject(user)) throw new ConfigInvalid([`bad config ${file}: must be a JSON object`]);
    if (readableByOthers(file)) console.error(`warning: ${file} is readable by other users and may hold tokens; run chmod 600 ${file}`);
  } else {
    throw new ConfigInvalid([envVar("CONFIG") ? `config not found: ${file}` : `${PKG.name}: no config file at ${file}.
Create it (or point ACCTMUX_CONFIG at one) with at least one upstream, for example:
${JSON.stringify({ upstreams: [{ name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"], accounts: { work: { env: { NOTION_TOKEN: "ntn_..." } }, personal: { env: { NOTION_TOKEN: "ntn_..." } } }, defaultAccount: "work" }] }, null, 2)}
More examples: config.example.json and docs/CONFIG.md. For Google use {"preset": "google-workspace"}.`]);
  }
  unknownKeys(user, TOP_KEYS, "", err);
  user = expandConfig(user, err);
  const cfg = {
    port: Number(envVar("PORT") || 18704),
    idleMs: Number(envVar("IDLE_MS") || 150000),
    maxBody: Number(envVar("MAX_BODY") || 32 * 1024 * 1024),
    connectTimeoutMs: 15000,
    loadWaitMs: 20000,
    failTtlMs: 30000,
    host: "::1",
    selector: "account",
    searchMode: false,
    tcp: true,
    accountPollMs: 5000,
    socket: envVar("SOCKET") || null,
    sdkRoot: ownSdk() ? ROOT : null,
    redact: true,
    redactResults: false,
    ...user,
  };
  for (const k of ["idleMs", "connectTimeoutMs", "loadWaitMs", "failTtlMs", "accountPollMs"]) {
    if (!timerOk(cfg[k], 1)) err(`${k} must be a positive number of milliseconds (whole, at most ${MAX_TIMER_MS}), got ${JSON.stringify(cfg[k])}`);
  }
  if (typeof cfg.maxBody !== "number" || !Number.isFinite(cfg.maxBody) || cfg.maxBody <= 0) err(`maxBody must be a positive number, got ${JSON.stringify(cfg.maxBody)}`);
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) err(`port must be a whole number between 1 and 65535, got ${JSON.stringify(cfg.port)}`);
  for (const k of ["stateful", "sessionTtlMs", "maxSessions"]) if (user[k] !== undefined) console.error(`warning: "${k}" is no longer supported and is ignored (the MCP SDK v2 front end has no protocol sessions; clients that listen get list_changed through subscriptions/listen)`);
  if (cfg.sdkRoot !== null && typeof cfg.sdkRoot !== "string") err(`sdkRoot must be a directory path, got ${JSON.stringify(cfg.sdkRoot)}`);
  else if (!cfg.sdkRoot) err('the MCP SDK is not installed next to router.mjs: run npm install there, or set "sdkRoot" to a directory whose node_modules has @modelcontextprotocol/server, /client and /node');
  for (const k of ["redact", "redactResults"]) if (typeof cfg[k] !== "boolean") err(`${k} must be true or false, got ${JSON.stringify(cfg[k])}`);
  if (typeof cfg.tcp !== "boolean") err(`tcp must be true or false, got ${JSON.stringify(cfg.tcp)}`);
  if (typeof cfg.searchMode !== "boolean") err(`searchMode must be true or false, got ${JSON.stringify(cfg.searchMode)}`);
  if (user.reload !== undefined) {
    if (!isObject(user.reload)) err('"reload" must be an object like {"watch": true}');
    else {
      unknownKeys(user.reload, ["watch", "graceMs", "debounceMs"], "reload: ", err);
      if (user.reload.watch !== undefined && typeof user.reload.watch !== "boolean") err('reload.watch must be true or false');
      for (const k of ["graceMs", "debounceMs"]) if (user.reload[k] !== undefined && !timerOk(user.reload[k], 0)) err(`reload.${k} must be a whole number of milliseconds (0 to ${MAX_TIMER_MS}), got ${JSON.stringify(user.reload[k])}`);
    }
  }
  if (cfg.host !== "::1" && cfg.host !== "127.0.0.1") err(`host must be "::1" or "127.0.0.1", got ${JSON.stringify(cfg.host)}`);
  if (cfg.socket !== null && (typeof cfg.socket !== "string" || !cfg.socket)) err(`socket must be a file path, got ${JSON.stringify(cfg.socket)}`);
  if (cfg.auth !== undefined && cfg.auth !== null) {
    if (!isObject(cfg.auth)) err('"auth" must be an object with token or tokenFile');
    else {
      unknownKeys(cfg.auth, ["token", "tokenFile"], "auth: ", err);
      // An auth section that yields no credential would leave the endpoint open, so it is an error, not "auth off" (omit "auth" for that).
      for (const k of ["token", "tokenFile"]) if (cfg.auth[k] !== undefined && (typeof cfg.auth[k] !== "string" || !cfg.auth[k])) err(`auth.${k} must be a non-empty string, got ${typeof cfg.auth[k] === "string" ? '""' : JSON.stringify(cfg.auth[k])}`);
      if (!cfg.auth.token && !cfg.auth.tokenFile && !envVar("TOKEN")) err('"auth" needs a token or tokenFile (omit "auth" entirely to run without authentication)');
    }
  }
  checkAudit(cfg.audit, (m) => err(m));
  if (!cfg.tcp && !cfg.socket) err("nothing to listen on: tcp is false and no socket is set");
  // Not a name Object.prototype owns ("__proto__", "constructor", "toString", ...) nor "prototype": it would be read or set through the prototype chain.
  const selectorOk = (sel) => typeof sel === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(sel) && sel !== "prototype" && !Object.getOwnPropertyNames(Object.prototype).includes(sel);
  if (!selectorOk(cfg.selector)) err(`selector must be an identifier like "account" (not a built-in object property name such as "constructor"), got ${JSON.stringify(cfg.selector)}`);
  if (user.upstreams === undefined) err('"upstreams" is required: list at least one MCP server (see config.example.json)');
  else if (!Array.isArray(user.upstreams) || !user.upstreams.length) err(`"upstreams" must be a non-empty list`);
  if (!Array.isArray(user.upstreams) || !user.upstreams.length) throw new ConfigInvalid(errors);

  const SKIP = Symbol("unknown preset");
  const ups = user.upstreams.map((u, i) => {
    checkUpstreamEnv(u, (m) => err(`upstreams[${i}]${typeof u?.name === "string" ? ` (${u.name})` : typeof u?.preset === "string" ? ` (${u.preset})` : ""}: ${m}`));
    if (typeof u?.preset !== "string") return u;
    if (!Object.hasOwn(PRESETS, u.preset)) { err(`upstreams[${i}]: unknown preset ${JSON.stringify(u.preset)}; known: ${Object.keys(PRESETS).join(", ")}`); return SKIP; }
    const { preset, ...rest } = u;
    return { ...structuredClone(PRESETS[preset]), name: preset, ...rest };
  });
  const valid = ups.map((u, i) => {
    if (u === SKIP) return false;
    const before = errors.length;
    const bad = (why) => err(`upstreams[${i}]${typeof u?.name === "string" ? ` (${u.name})` : ""}: ${why}`);
    if (!isObject(u)) { bad("must be an object"); return false; }
    unknownKeys(u, UPSTREAM_KEYS, "", bad);
    if (typeof u.name !== "string" || !u.name) bad('"name" is required');
    else if (/^[A-Za-z0-9_-]+$/.test(u.name) && !upstreamNameOk(u.name)) bad(`upstream name ${JSON.stringify(u.name)} must not contain "__" or start or end with "_" (clashing tools are exposed as "<upstream>__<tool>")`);
    if (typeof u.command !== "string" || !u.command) bad('"command" is required');
    const a = u.accounts;
    let names = [];
    if (!isObject(a) && !Array.isArray(a)) bad('"accounts" is required (a list, an object of per-account env, or {root, marker, profilesDir})');
    else if (Array.isArray(a)) {
      if (!a.length || a.some((x) => typeof x !== "string" || !x)) bad('"accounts" as a list must hold non-empty account names');
      else names = a;
    } else if (a.root !== undefined) {
      if (typeof a.root !== "string" || !a.root) bad('"accounts.root" must be a non-empty string');
      else {
        for (const k of ["marker", "profilesDir"]) if (typeof a[k] !== "string" || !a[k]) bad(`"accounts.${k}" is required with "accounts.root"`);
        unknownKeys(a, ["root", "marker", "profilesDir"], "accounts: ", bad);
      }
    } else {
      names = Object.keys(a);
      if (!names.length) bad('"accounts" must not be empty (at least one account is needed)');
      for (const [n, v] of Object.entries(a)) {
        if (isObject(v)) unknownKeys(v, ["env"], `accounts.${n}: `, bad);
        else bad(`accounts.${n} must be an object like {"env": {...}} (use {} for an account with no extra env)`);
      }
    }
    for (const n of [...names, ...(u.defaultAccount !== undefined ? [u.defaultAccount] : [])]) {
      if (typeof n !== "string" || !ACCOUNT_NAME.test(n)) bad(`account name ${JSON.stringify(n)} must match ${ACCOUNT_NAME} (letters, digits, dot, underscore, hyphen; it is used in file paths and command templates)`);
    }
    if (u.authRequired !== undefined && u.authRequired !== null) {
      if (!isObject(u.authRequired)) bad('"authRequired" must be an object with match and message');
      else {
        unknownKeys(u.authRequired, ["match", "resultMatch", "message"], "authRequired: ", bad);
        // An empty pattern would match nothing useful (resultMatch "" silently turned login detection off), so it is refused.
        for (const k of ["match", "resultMatch"]) if (u.authRequired[k] !== undefined && (typeof u.authRequired[k] !== "string" || !u.authRequired[k])) bad(`authRequired.${k} must be a non-empty regular expression string`);
        if (u.authRequired.message !== undefined && typeof u.authRequired.message !== "string") bad("authRequired.message must be a string");
      }
    }
    if (u.warmup !== undefined && u.warmup !== null) {
      if (!isObject(u.warmup) || typeof u.warmup.tool !== "string" || !u.warmup.tool) bad('"warmup" must be an object with a tool name: {"tool": "...", "arguments": {...}}');
      else {
        unknownKeys(u.warmup, ["tool", "arguments"], "warmup: ", bad);
        if (u.warmup.arguments !== undefined && !isObject(u.warmup.arguments)) bad('warmup.arguments must be an object');
      }
    }
    if (u.callTimeoutMs !== undefined && !timerOk(u.callTimeoutMs, 1)) bad(`"callTimeoutMs" must be a positive number of milliseconds (whole, at most ${MAX_TIMER_MS}), got ${JSON.stringify(u.callTimeoutMs)}`);
    if (u.instructionsOverride !== undefined && typeof u.instructionsOverride !== "string") bad('"instructionsOverride" must be a string');
    if (u.selectorDescription !== undefined && typeof u.selectorDescription !== "string") bad('"selectorDescription" must be a string');
    if (u.requireAccount !== undefined && typeof u.requireAccount !== "boolean") bad('"requireAccount" must be true or false');
    if (u.redactResults !== undefined && typeof u.redactResults !== "boolean") bad('"redactResults" must be true or false');
    validateRisk(u, bad, unknownKeys);
    if (u.prefix !== undefined && u.prefix !== "always" && u.prefix !== "conditional") bad('"prefix" must be "always" or "conditional"');
    validateToolOverrides(u.toolOverrides, bad);
    u.breaker = loadBreaker(u.breaker, bad);
    loadToolsTtl(u.toolsTtlMs, bad);
    const checkEnv = (env, at) => {
      if (!isObject(env)) { bad(`${at} must be an object of variable names to values`); return; }
      for (const [k, v] of Object.entries(env)) {
        if (!ENV_NAME.test(k)) bad(`${at}: ${JSON.stringify(k)} is not a valid variable name (letters, digits and "_", not starting with a digit)`);
        else if (!envValueOk(v)) bad(`${at}.${k} must be a string, number or true/false`);
      }
    };
    if (u.env !== undefined) checkEnv(u.env, '"env"');
    if (isObject(a) && a.root === undefined) for (const [n, v] of Object.entries(a)) if (isObject(v) && v.env !== undefined) checkEnv(v.env, `"accounts.${n}.env"`);
    if (u.envPass !== undefined && (typeof u.envPass !== "string" || !u.envPass)) bad('"envPass" must be a non-empty regular expression string (an empty one would pass every variable)');
    if (u.profileEnv !== undefined && u.profileEnv !== null && (typeof u.profileEnv !== "string" || !ENV_NAME.test(u.profileEnv))) bad(`"profileEnv" must be null or an environment variable name, got ${JSON.stringify(u.profileEnv)}`);
    if (u.args !== undefined && (!Array.isArray(u.args) || u.args.some((x) => typeof x !== "string"))) bad('"args" must be a list of strings');
    if (u.selector !== undefined && !selectorOk(u.selector)) err(`selector must be an identifier like "account" (not a built-in object property name such as "constructor"), got ${JSON.stringify(u.selector)}`);
    for (const [k, v] of [...(typeof u.envPass === "string" ? [["envPass", u.envPass]] : []), ["authRequired.match", u.authRequired?.match], ["authRequired.resultMatch", u.authRequired?.resultMatch]]) {
      if (v === undefined) continue;
      try { new RegExp(v); } catch (e) { bad(`${k} is not a valid regular expression: ${e.message}`); }
    }
    checkRateLimit(u.rateLimit, bad, { upstream: u.name, accounts: names.length || (isObject(a) && a.root !== undefined) ? names : undefined, pools: isObject(u.pools) ? Object.keys(u.pools) : [], dynamic: isObject(a) && a.root !== undefined, warn: (m) => console.error(m) });
    const policy = u.policy === undefined ? {} : u.policy;
    const badPolicy = (where, why) => err(`upstream ${u.name}: policy${where}: ${why}`);
    if (!isObject(policy)) badPolicy("", "must be an object");
    else for (const [who, entry] of Object.entries(policy)) {
      if (COMMENT_KEY.test(who)) continue; // "_comment", "//" and "$..." keys are free for comments here too
      if (!isObject(entry)) { badPolicy(` "${who}"`, "must be an object with allow and/or deny"); continue; }
      unknownKeys(entry, ["allow", "deny"], "", (m) => badPolicy(` "${who}"`, m));
      for (const k of ["allow", "deny"]) {
        if (entry[k] !== undefined && (!Array.isArray(entry[k]) || entry[k].some((x) => typeof x !== "string"))) badPolicy(` "${who}".${k}`, "must be a list of tool names");
      }
    }
    return errors.length === before;
  });
  const names = ups.filter((u) => isObject(u)).map((u) => u.name);
  if (names.some((n) => typeof n === "string" && n && !/^[A-Za-z0-9_-]+$/.test(n)) || new Set(names).size !== names.length) err("upstreams need unique names matching [A-Za-z0-9_-]+");
  cfg.upstreams = ups.map((u) => isObject(u) && { ...UPSTREAM_DEFAULTS, selector: cfg.selector, selectorDescription: `${u.name} account to use`, ...u });
  // Comment keys in a policy map are documentation only: drop them so nothing downstream sees them as an account name.
  for (const u of cfg.upstreams) if (isObject(u) && isObject(u.policy)) u.policy = Object.fromEntries(Object.entries(u.policy).filter(([k]) => !COMMENT_KEY.test(k)));
  // Pools are checked here too, so their errors are listed with the rest, even when the upstream has other errors
  // (only an upstream whose name or accounts are too broken to inspect is skipped).
  cfg.pools = new Map();
  cfg.upstreams.forEach((u, i) => {
    if (valid[i]) { cfg.pools.set(u.name, loadPools(u, err)); return; }
    if (!isObject(u) || typeof u.name !== "string" || !u.name || (!Array.isArray(u.accounts) && !isObject(u.accounts)) || u.pools === undefined) return;
    try { loadPools(u, err); } catch { /* inputs too malformed to inspect; already reported above */ }
  });
  cfg.clients = loadClients(user.clients, names.filter((n) => typeof n === "string"), err);
  if (errors.length) throw new ConfigInvalid(errors);
  return cfg;
}

// Optional bearer auth. Token comes from ACCTMUX_TOKEN, auth.token or auth.tokenFile (must be a private regular file owned by the user).
// resolveToken is the checking half (throws instead of exiting, registers nothing) so a hot reload can refuse a config
// whose auth section would stop the router from restarting. Returns { token, hash } or null when auth is off.
export function resolveToken(cfg) {
  let token = envVar("TOKEN") ?? cfg.auth?.token;
  if (!token && cfg.auth?.tokenFile) {
    const file = expand(cfg.auth.tokenFile);
    try { token = readSecretFile(file); }
    catch (e) { throw new Error(`auth.tokenFile: ${e.code ? `cannot read ${file}: ${e.code}` : e.message}`); }
  }
  // A configured auth section that produced nothing must not turn authentication off.
  if (token === undefined && cfg.auth) throw new Error("auth is set but holds no token (check auth.token / auth.tokenFile)");
  if (token === undefined) return null;
  if (typeof token !== "string" || token.length < 16) throw new Error("auth token must be a string of at least 16 characters");
  return { token, hash: crypto.createHash("sha256").update(token).digest() };
}

export function loadToken(cfg) {
  let r;
  try { r = resolveToken(cfg); }
  catch (e) { console.error(e.message); process.exit(1); }
  if (!r) return null;
  registerSecrets([r.token]); // scrubbed from logs and /_status wherever it appears, whichever source it came from
  return r.hash;
}
