import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NAME = "acctmux";

// One row per client. `file(ctx)` is the config path; `key` the object that holds servers; `entry(url, token)` builds the
// value stored under "acctmux". Add a client by adding a row. `print` clients are never edited: we only print the command.
// certainty: "high" = path and shape documented by the client; "medium" = shape needs a helper (see note).
const bearer = (token) => (token ? { Authorization: `Bearer ${token}` } : undefined);
const withHeaders = (o, token) => (token ? { ...o, headers: bearer(token) } : o);
const appData = (c) => c.env.APPDATA || path.join(c.home, "AppData", "Roaming");
const byOs = (c, { linux, darwin, win32 }) => ({ linux, darwin, win32 }[c.platform] ?? linux);
const lib = (c) => path.join(c.home, "Library", "Application Support");
const xdg = (c) => c.env.XDG_CONFIG_HOME || path.join(c.home, ".config");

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
      command: "npx", args: ["-y", "mcp-remote", url, ...(token ? ["--header", "Authorization:${ACCTMUX_AUTH}"] : []), "--allow-http"],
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

const USAGE = `Usage: acctmux connect <client> [--uninstall] [--dry-run] [--config FILE]
Adds (or with --uninstall removes) an "acctmux" entry, with the endpoint URL and bearer token, in a client's MCP config.
  clients: ${Object.keys(CLIENTS).join(", ")}
Only the "acctmux" entry is touched. The file must be valid JSON; it is backed up once to <file>.acctmux.bak and replaced atomically.
  --dry-run   show the resulting entry (token masked) without writing
  --config    acctmux config to read the port and token from (default $ACCTMUX_CONFIG or ~/.config/acctmux/config.json)`;

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const mask = (text, token) => (token ? text.split(token).join("***") : text);
const exp = (c, p) => (typeof p === "string" ? p.replace(/^~(?=$|[\\/])/, c.home) : p);

// Reads port, host and bearer token the way the router does (env, auth.token, auth.tokenFile) without starting it.
export function endpoint(ctx, configArg) {
  const file = path.resolve(exp(ctx, configArg ?? ctx.env.ACCTMUX_CONFIG ?? path.join(ctx.home, ".config", "acctmux", "config.json")));
  let cfg = {};
  if (fs.existsSync(file)) {
    try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new Error(`${file} is not valid JSON; fix it first`); }
    if (!isObj(cfg)) throw new Error(`${file} must be a JSON object`);
  }
  if (cfg.tcp === false) throw new Error(`${file} has "tcp": false; there is no TCP endpoint to point a client at`);
  const port = Number(ctx.env.ACCTMUX_PORT || cfg.port || 18704);
  const host = cfg.host === "127.0.0.1" ? "127.0.0.1" : "[::1]";
  let token = ctx.env.ACCTMUX_TOKEN ?? cfg.auth?.token;
  let tokenRef = ctx.env.ACCTMUX_TOKEN ? "$ACCTMUX_TOKEN" : undefined;
  if (!token && cfg.auth?.tokenFile) {
    const tf = path.resolve(exp(ctx, cfg.auth.tokenFile));
    try { token = fs.readFileSync(tf, "utf8").trim(); } catch (e) { throw new Error(`cannot read auth.tokenFile ${tf}: ${e.code ?? e.message}`); }
    tokenRef = `$(cat ${tf})`;
  }
  if (token !== undefined && (typeof token !== "string" || token.length < 16)) throw new Error("auth token must be a string of at least 16 characters");
  return { url: `http://${host}:${port}/mcp`, token: token || undefined, tokenRef: tokenRef ?? (token ? "<token>" : undefined) };
}

// Atomic replace: temp file in the same directory (so rename stays on one filesystem), flushed, original mode kept.
function writeAtomic(file, data, mode) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
  try {
    try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

// Pure planning step: returns { action: "add"|"update"|"remove"|"none", text } and throws on a file it must not touch.
export function plan(client, raw, wanted) {
  let doc = {};
  if (raw !== undefined) {
    try { doc = JSON.parse(raw); } catch { throw new Error("not valid JSON (comments and trailing commas included); fix or remove it, nothing was changed"); }
    if (!isObj(doc)) throw new Error("top level is not a JSON object; nothing was changed");
  }
  const key = client.key;
  if (doc[key] !== undefined && !isObj(doc[key])) throw new Error(`"${key}" is not an object; nothing was changed`);
  const have = doc[key]?.[NAME];
  if (wanted === null) {
    if (have === undefined) return { action: "none" };
    delete doc[key][NAME];
    return { action: "remove", text: JSON.stringify(doc, null, 2) + "\n" };
  }
  if (have !== undefined && same(have, wanted)) return { action: "none" };
  doc[key] = { ...doc[key], [NAME]: wanted };
  return { action: have === undefined ? "add" : "update", text: JSON.stringify(doc, null, 2) + "\n" };
}

export function connect(argv, ctx = { home: os.homedir(), env: process.env, platform: process.platform }, out = console.log, errOut = console.error) {
  const o = { uninstall: false, dry: false };
  const rest = [];
  try {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a === "--uninstall") o.uninstall = true;
      else if (a === "--dry-run") o.dry = true;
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
    // A dotfile manager may link the config; edit the target and keep the link.
    try { file = fs.realpathSync(file); } catch { /* does not exist yet */ }
    let ep = null;
    let wanted = null;
    if (!o.uninstall) { ep = endpoint(ctx, o.config); wanted = client.entry(ep.url, ep.token); }
    let raw, mode = 0o600;
    try { raw = fs.readFileSync(file, "utf8"); mode = fs.statSync(file).mode & 0o7777; }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    let p;
    try { p = plan(client, raw, wanted); } catch (e) { return fail(`${file}: ${e.message}`); }
    const shown = mask(JSON.stringify(wanted, null, 2), ep?.token);
    if (p.action === "none") { out(`${client.label}: ${o.uninstall ? "no acctmux entry in" : "already up to date:"} ${file}; nothing to do`); return 0; }
    const verb = { add: "add", update: "update", remove: "remove" }[p.action];
    if (o.dry) {
      out(`${client.label}: would ${verb} the "${NAME}" entry in ${file} (dry run, nothing written)${wanted ? `\n${shown}` : ""}`);
      if (client.note && wanted) out(client.note);
      return 0;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let backup = "";
    if (raw !== undefined) {
      try { fs.copyFileSync(file, `${file}.acctmux.bak`, fs.constants.COPYFILE_EXCL); backup = `; backup ${file}.acctmux.bak`; }
      catch (e) { if (e.code !== "EEXIST") throw e; }
    }
    writeAtomic(file, p.text, mode);
    out(`${client.label}: ${verb === "add" ? "added" : verb === "update" ? "updated" : "removed"} the "${NAME}" entry in ${file}${backup}${wanted ? `\n${shown}` : ""}`);
    if (client.note && wanted) out(client.note);
    return 0;
  } catch (e) { return fail(`${file ?? id}: ${e.message}`); }
}
