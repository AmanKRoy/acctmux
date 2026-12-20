import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandConfig } from "./env.mjs";
import { shq, readSecretFile } from "./util.mjs";

const NAME = "acctmux";
const MAX_BYTES = 1024 * 1024;
const KEEP_BACKUPS = 3;
const MCP_REMOTE = "mcp-remote@0.19.0"; // exact pin, like the presets: npx -y runs whatever it fetches

// One row per client. `file(ctx)` is the config path; `key` the object that holds servers; `entry(url, token)` builds the
// value stored under "acctmux". Add a client by adding a row. `print` clients are never edited: we only print the command.
// certainty: "high" = path and shape documented by the client; "medium" = shape needs a helper (see note).
const bearer = (token) => (token ? { Authorization: `Bearer ${token}` } : undefined);
const withHeaders = (o, token) => (token ? { ...o, headers: bearer(token) } : o);
const abs = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : undefined);
const appData = (c) => abs(c.env.APPDATA) || path.join(c.home, "AppData", "Roaming");
const byOs = (c, { linux, darwin, win32 }) => ({ linux, darwin, win32 }[c.platform] ?? linux);
const lib = (c) => path.join(c.home, "Library", "Application Support");
const xdg = (c) => abs(c.env.XDG_CONFIG_HOME) || path.join(c.home, ".config");

export const CLIENTS = {
  "claude-code": {
    label: "Claude Code", certainty: "high", print: true,
    note: "Claude Code keeps its servers in ~/.claude.json next to unrelated state, so acctmux prints the command instead of editing it.",
    add: (url, tokenRef) => `claude mcp add --transport http ${NAME} '${url}'${tokenRef ? ` --header "Authorization: Bearer ${tokenRef}"` : ""}`,
    remove: () => `claude mcp remove ${NAME}`,
  },
  "claude-desktop": {
    label: "Claude Desktop", certainty: "medium", key: "mcpServers",
    note: "Claude Desktop reads stdio servers from this file, so acctmux uses the mcp-remote bridge (needs npx).",
    file: (c) => path.join(byOs(c, { linux: xdg(c), darwin: lib(c), win32: appData(c) }), "Claude", "claude_desktop_config.json"),
    entry: (url, token) => ({
      command: "npx", args: ["-y", MCP_REMOTE, url, ...(token ? ["--header", "Authorization:${ACCTMUX_AUTH}"] : []), "--allow-http"],
      ...(token ? { env: { ACCTMUX_AUTH: `Bearer ${token}` } } : {}),
    }),
  },
  cursor: {
    label: "Cursor", certainty: "high", key: "mcpServers",
    file: (c) => path.join(c.home, ".cursor", "mcp.json"),
    entry: (url, token) => withHeaders({ url }, token),
  },
  vscode: {
    label: "VS Code (user mcp.json)", certainty: "high", key: "servers",
    file: (c) => path.join(byOs(c, { linux: xdg(c), darwin: lib(c), win32: appData(c) }), "Code", "User", "mcp.json"),
    entry: (url, token) => withHeaders({ type: "http", url }, token),
  },
  windsurf: {
    label: "Windsurf", certainty: "high", key: "mcpServers",
    file: (c) => path.join(c.home, ".codeium", "windsurf", "mcp_config.json"),
    entry: (url, token) => withHeaders({ serverUrl: url }, token),
  },
};

const USAGE = `Usage: acctmux connect <client> [--uninstall] [--dry-run] [--force] [--config FILE]
Adds (or with --uninstall removes) an "acctmux" entry, with the endpoint URL and bearer token, in a client's MCP config.
  clients: ${Object.keys(CLIENTS).join(", ")}
Only the "acctmux" entry is touched. The file must be plain JSON (no comments); it is backed up before the first change and replaced atomically.
The token is written into the client file (mode set to 600) and is masked in this command's output.
  --dry-run   show the resulting entry (token masked) without writing
  --force     with --uninstall: also remove an "acctmux" entry that this command would not have written
  --config    acctmux config to read the port and token from (default $ACCTMUX_CONFIG or ~/.config/acctmux/config.json)`;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const exp = (c, p) => (typeof p === "string" ? p.replace(/^~(?=$|[\\/])/, c.home) : p);

// Reads port, host and bearer token the way the router does (env, auth.token, auth.tokenFile) without starting it.
// `needToken: false` (uninstall) only computes the URL.
export function endpoint(ctx, configArg, { needToken = true } = {}) {
  const file = path.resolve(exp(ctx, configArg ?? ctx.env.ACCTMUX_CONFIG ?? path.join(ctx.home, ".config", "acctmux", "config.json")));
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`${file} is not valid JSON; fix it first`); }
    if (!isObj(cfg)) throw new Error(`${file} must be a JSON object`);
    // The router expands ${VAR} and ${VAR:-default} in these fields, so a token written for a client must be the expanded one.
    const problems = [];
    cfg = expandConfig(cfg, (m) => problems.push(m), ctx.env);
    const mine = problems.filter((m) => m.startsWith("auth."));
    if (needToken && mine.length && !ctx.env.ACCTMUX_TOKEN) throw new Error(`${file}: ${mine.join("; ")}`);
  }
  // Same rule as lib/http.mjs: scoped clients without a main token close /mcp, so an entry for it would only ever get 401.
  const scoped = isObj(cfg.clients) ? Object.keys(cfg.clients) : [];
  if (needToken && scoped.length && !(ctx.env.ACCTMUX_TOKEN ?? cfg.auth?.token ?? cfg.auth?.tokenFile)) {
    throw new Error(`${file} configures scoped clients (${scoped.join(", ")}) but no main auth token, so the root endpoint /mcp is closed and would answer 401; set auth.tokenFile (or auth.token) for the root endpoint, or point the client at /mcp/<slug> with that client's own token by hand`);
  }
  if (cfg.tcp === false) throw new Error(`${file} has "tcp": false; there is no TCP endpoint to point a client at`);
  // Same precedence as the router (lib/config.mjs): ACCTMUX_PORT is only the default, an explicit config port wins.
  const rawPort = cfg.port ?? (ctx.env.ACCTMUX_PORT || 18704);
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`port must be an integer between 1 and 65535, got ${JSON.stringify(rawPort)}`);
  const host = cfg.host === "127.0.0.1" ? "127.0.0.1" : "[::1]";
  const url = `http://${host}:${port}/mcp`;
  if (!needToken) return { url };
  let token = ctx.env.ACCTMUX_TOKEN ?? cfg.auth?.token;
  let tokenRef = ctx.env.ACCTMUX_TOKEN ? "$ACCTMUX_TOKEN" : undefined;
  if (!token && cfg.auth?.tokenFile) {
    const tf = path.resolve(exp(ctx, cfg.auth.tokenFile));
    try { token = readSecretFile(tf); }
    catch (e) { throw new Error(e.code ? `cannot read auth.tokenFile ${tf}: ${e.code}` : e.message); }
    tokenRef = `$(cat ${shq(tf)})`;
  }
  if (token !== undefined && (typeof token !== "string" || token.length < 16)) throw new Error("auth token must be a string of at least 16 characters");
  return { url, token: token || undefined, tokenRef: tokenRef ?? (token ? "<token>" : undefined) };
}

// JSON.parse accepts duplicate keys (last wins) and rounds big integers, so a rewrite would silently lose data. Detect both.
function lossy(text) {
  const stack = [];
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    if (ch === "{") stack.push(new Set());
    else if (ch === "[") stack.push(null);
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      let k = j + 1;
      while (k < n && /\s/.test(text[k])) k++;
      const top = stack[stack.length - 1];
      if (top && text[k] === ":") {
        const key = JSON.parse(text.slice(i, j + 1));
        if (top.has(key)) return `duplicate key ${JSON.stringify(key)}`;
        top.add(key);
      }
      i = j;
    }
  }
  // Every number must survive parse + stringify with the same value (1e400 -> null, 9007199254740993e0 -> ...992, -0 -> 0).
  let bad = null;
  JSON.parse(text, (_k, v, c) => { if (!bad && typeof v === "number" && !sameNumber(c?.source, v)) bad = c?.source ?? String(v); return v; });
  return bad ? `number ${bad} cannot be rewritten without changing its value` : null;
}

// Decimal source token -> [digits without leading/trailing zeros, exponent of the digit string's last place].
function decimal(tok) {
  const m = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(tok);
  if (!m) return null;
  let digits = m[1] + (m[2] ?? "");
  let e = Number(m[3] ?? 0) - (m[2]?.length ?? 0);
  const trimmed = digits.replace(/0+$/, "");
  e += digits.length - trimmed.length;
  digits = trimmed.replace(/^0+/, "");
  return digits ? `${digits}e${e}` : "0";
}
function sameNumber(source, v) {
  if (typeof source !== "string" || !Number.isFinite(v) || Object.is(v, -0)) return false;
  const a = decimal(source), b = decimal(JSON.stringify(v));
  return a !== null && a === b;
}

// Pretty-printed when that fits the size limit, else compact, else refuse: connect must never write a file it would later refuse to read.
function serialize(doc) {
  for (const t of [JSON.stringify(doc, null, 2) + "\n", JSON.stringify(doc) + "\n"]) if (Buffer.byteLength(t) <= MAX_BYTES) return t;
  throw new Error(`the result would be larger than ${MAX_BYTES} bytes, which this command refuses to manage later; nothing was changed`);
}

// Does this entry look like one `connect` wrote for this endpoint? (url / serverUrl, or the mcp-remote bridge shape)
// The bridge shape is exactly what Claude Desktop's entry() writes: npx -y mcp-remote[@version] <url> ...; other npx entries are not ours.
const owned = (entry, url) => isObj(entry) && (entry.url === url || entry.serverUrl === url
  || (entry.command === "npx" && Array.isArray(entry.args) && entry.args[0] === "-y" && /^mcp-remote(@[\w.+-]+)?$/.test(entry.args[1]) && entry.args[2] === url));

// Keeps fields the user added (disabled, autoApprove, timeout, extra headers or env); ours win on conflict.
function merge(have, wanted) {
  if (!isObj(have)) return wanted;
  const out = { ...have, ...wanted };
  for (const k of ["headers", "env"]) if (isObj(have[k]) && isObj(wanted[k])) out[k] = { ...have[k], ...wanted[k] };
  // HTTP header names are case-insensitive: drop an old "authorization" before our "Authorization" goes in.
  if (isObj(have.headers) && isObj(wanted.headers)) {
    const ours = new Set(Object.keys(wanted.headers).map((k) => k.toLowerCase()));
    out.headers = { ...Object.fromEntries(Object.entries(have.headers).filter(([k]) => !ours.has(k.toLowerCase()))), ...wanted.headers };
  }
  // Auth was switched off: the credential we wrote earlier must not linger. Other headers and env the user added stay.
  if (wanted.headers === undefined && isObj(have.headers)) {
    const h = Object.fromEntries(Object.entries(have.headers).filter(([k]) => k.toLowerCase() !== "authorization"));
    if (Object.keys(h).length) out.headers = h; else delete out.headers;
  }
  if (wanted.env === undefined && isObj(have.env) && Object.hasOwn(have.env, "ACCTMUX_AUTH")) {
    const e = { ...have.env };
    delete e.ACCTMUX_AUTH;
    if (Object.keys(e).length) out.env = e; else delete out.env;
  }
  return out;
}

// Pure planning step: returns { action: "add"|"update"|"remove"|"none"|"foreign", text } and throws on a file it must not touch.
export function plan(client, raw, wanted, { url, force = false } = {}) {
  let doc = {};
  if (raw !== undefined) {
    const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
    try { doc = JSON.parse(text); } catch { throw new Error("not plain JSON (comments, trailing commas and other JSONC syntax are not supported); fix it or merge the entry by hand, nothing was changed"); }
    if (!isObj(doc)) throw new Error("top level is not a JSON object; nothing was changed");
    const bad = lossy(text);
    if (bad) throw new Error(`${bad}; rewriting would change the file's data, so nothing was changed`);
  }
  const key = client.key;
  if (doc[key] !== undefined && !isObj(doc[key])) throw new Error(`"${key}" is not an object; nothing was changed`);
  const have = doc[key]?.[NAME];
  if (wanted === null) {
    if (have === undefined) return { action: "none" };
    if (!force && !owned(have, url)) return { action: "foreign" };
    delete doc[key][NAME];
    return { action: "remove", text: serialize(doc) };
  }
  const next = have === undefined ? wanted : merge(have, wanted);
  if (have !== undefined && isDeepStrictEqual(have, next)) return { action: "none" };
  doc[key] = { ...doc[key], [NAME]: next };
  return { action: have === undefined ? "add" : "update", text: serialize(doc) };
}

// Atomic replace: temp file in the same directory (so rename stays on one filesystem), flushed, mode set explicitly.
// `unchanged()` runs right before the rename so a file edited meanwhile is not overwritten.
// When the target was absent (`exclusive`) it is published with a hard link, which fails if someone created the file meanwhile.
function writeAtomic(file, data, mode, unchanged, exclusive = false) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try {
    try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (!unchanged()) throw new Error("the file changed while acctmux was working on it; nothing was written, run the command again");
    if (exclusive) {
      try { fs.linkSync(tmp, file); return; }
      catch (e) {
        if (e.code === "EEXIST") throw new Error("the file was created while acctmux was working on it; nothing was written, run the command again");
        // filesystem without hard links: fall through to the checked rename
      }
    }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// First change keeps `<file>.acctmux.bak` (the original, never overwritten). Later changes to a file that differs from it
// get a timestamped copy first, so edits made after connect are recoverable too; at most KEEP_BACKUPS of those stay.
// `original` is the exact bytes connect read, so the copy comes from the validated descriptor and is private (a loose file may
// hold an older token). Only names this function generates are pruned.
// Reads an existing backup without following a symlink or blocking on a FIFO or device: O_NONBLOCK lets the open return
// at once, and only a regular file is read.
function readRegular(file) {
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW); }
  catch (e) { throw new Error(`${file} exists but cannot be opened as a regular file (${e.code}); move it away and run the command again`); }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} exists but is not a regular file; move it away and run the command again`);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function backup(file, original) {
  const first = `${file}.acctmux.bak`;
  const copy = (dest) => {
    const fd = fs.openSync(dest, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    try { fs.writeFileSync(fd, original); fs.fchmodSync(fd, 0o600); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  };
  let made;
  try { copy(first); made = first; }
  catch (e) {
    if (e.code !== "EEXIST") throw e;
    if (readRegular(first).equals(original)) return "";
    made = `${file}.acctmux.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
    copy(made);
  }
  const dir = path.dirname(file), base = path.basename(file);
  const stamped = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.acctmux\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z\\.bak$`);
  const old = fs.readdirSync(dir).filter((f) => stamped.test(f) && fs.lstatSync(path.join(dir, f)).isFile()).sort();
  for (const f of old.slice(0, Math.max(0, old.length - KEEP_BACKUPS))) fs.rmSync(path.join(dir, f), { force: true });
  return `; backup ${made}`;
}

export function connect(argv, ctx = { home: os.homedir(), env: process.env, platform: process.platform }, out = console.log, errOut = console.error) {
  const o = { uninstall: false, dry: false, force: false };
  const rest = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--uninstall") o.uninstall = true;
      else if (a === "--dry-run") o.dry = true;
      else if (a === "--force") o.force = true;
      else if (a === "--help" || a === "-h") o.help = true;
      else if (a === "--config") { if (i + 1 >= argv.length) throw new Error("--config needs a value"); o.config = argv[++i]; }
      else if (a.startsWith("-")) throw new Error(`unknown option ${a}`);
      else rest.push(a);
    }
    if (rest.length > 1) throw new Error("only one client at a time");
  } catch (e) { errOut(`${e.message}\n${USAGE}`); return 2; }
  if (o.help) { out(USAGE); return 0; }
  const id = rest[0];
  if (!id) { errOut(USAGE); return 2; }
  const client = Object.hasOwn(CLIENTS, id) ? CLIENTS[id] : undefined;
  if (!client) { errOut(`acctmux connect: unknown client ${JSON.stringify(id)}; known: ${Object.keys(CLIENTS).join(", ")}`); return 2; }
  const fail = (m) => { errOut(`acctmux connect: ${m}`); return 1; };

  if (client.print) {
    if (o.uninstall) { out(`${client.label}: run\n  ${client.remove()}`); return 0; }
    let ep;
    try { ep = endpoint(ctx, o.config); } catch (e) { return fail(e.message); }
    out(`${client.label}: run\n  ${client.add(ep.url, ep.tokenRef)}\n${client.note}`);
    return 0;
  }

  let file;
  try {
    file = client.file(ctx);
    // A dotfile manager may link the config; edit the target and keep the link. A dangling link is not ours to fill in.
    let linked = false;
    try { fs.lstatSync(file); linked = true; } catch { /* absent */ }
    if (linked) {
      try { file = fs.realpathSync(file); } catch { return fail(`${file} is a dangling symlink; fix or remove it first`); }
    }
    const ep = endpoint(ctx, o.config, { needToken: !o.uninstall });
    const wanted = o.uninstall ? null : client.entry(ep.url, ep.token);
    const shown = wanted && JSON.stringify(client.entry(ep.url, ep.token ? "***" : undefined), null, 2); // built with a placeholder, so no real token is ever formatted for display
    let raw, mode = 0o600, before, bytes;
    // One descriptor for the checks, the read and (via `bytes`) the backup, so they all describe the same file.
    let fd;
    try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch (e) { if (e.code !== "ENOENT") throw e; }
    if (fd !== undefined) {
      try {
        before = fs.fstatSync(fd);
        if (!before.isFile()) return fail(`${file} is not a regular file`);
        if (before.size > MAX_BYTES) return fail(`${file} is larger than ${MAX_BYTES} bytes; not touching it`);
        bytes = fs.readFileSync(fd);
        raw = bytes.toString("utf8");
        mode = before.mode & 0o7777;
      } finally { fs.closeSync(fd); }
    }
    let p;
    try { p = plan(client, raw, wanted, { url: ep.url, force: o.force }); } catch (e) { return fail(`${file}: ${e.message}`); }
    if (p.action === "none" && wanted && ep.token && (mode & 0o077)) {
      // Entry is current but the file is world/group readable: that alone needs fixing (a client may have rewritten it).
      const note = `mode ${(mode & 0o777).toString(8)} -> 600 because the file holds the token`;
      if (o.dry) { out(`${client.label}: would tighten ${file} (dry run, nothing written); ${note}`); return 0; }
      fs.chmodSync(file, 0o600);
      out(`${client.label}: entry already up to date in ${file}; ${note}`);
      return 0;
    }
    if (p.action === "none") { out(`${client.label}: ${o.uninstall ? "no acctmux entry in" : "already up to date:"} ${file}; nothing to do`); return 0; }
    if (p.action === "foreign") return fail(`${file}: the "${NAME}" entry is not one this command would write (it does not point at ${ep.url}); use --uninstall --force to remove it anyway`);
    const verb = { add: "add", update: "update", remove: "remove" }[p.action];
    const chmodNote = wanted && ep.token && (mode & 0o077) ? `; mode ${(mode & 0o777).toString(8)} -> 600 because the file now holds the token` : "";
    if (chmodNote) mode = 0o600;
    if (o.dry) {
      out(`${client.label}: would ${verb} the "${NAME}" entry in ${file} (dry run, nothing written)${chmodNote}${shown ? `\n${shown}` : ""}`);
      if (client.note && wanted) out(client.note);
      return 0;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const note = raw !== undefined ? backup(file, bytes) : "";
    const unchanged = () => {
      try { const now = fs.statSync(file); return before !== undefined && now.mtimeMs === before.mtimeMs && now.size === before.size && now.ino === before.ino; }
      catch (e) { return e.code === "ENOENT" && before === undefined; }
    };
    writeAtomic(file, p.text, mode, unchanged, before === undefined);
    out(`${client.label}: ${{ add: "added", update: "updated", remove: "removed" }[p.action]} the "${NAME}" entry in ${file}${note}${chmodNote}${shown ? `\n${shown}` : ""}`);
    if (client.note && wanted) out(client.note);
    return 0;
  } catch (e) { return fail(`${file ?? id}: ${e.message}`); }
}
