import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { connect, CLIENTS } from "../lib/connect.mjs";

const TOKEN = "t0ken-0123456789abcdef-SECRET";

// Every test gets its own HOME; nothing here reads or writes the real user's client configs.
function sandbox({ auth = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-connect-"));
  fs.mkdirSync(path.join(home, ".config", "acctmux"), { recursive: true });
  const cfg = { port: 19000 };
  if (auth) {
    fs.writeFileSync(path.join(home, ".config", "acctmux", "token"), TOKEN + "\n", { mode: 0o600 });
    cfg.auth = { tokenFile: "~/.config/acctmux/token" };
  }
  fs.writeFileSync(path.join(home, ".config", "acctmux", "config.json"), JSON.stringify(cfg));
  const ctx = { home, env: {}, platform: "linux" };
  const run = (...argv) => {
    const out = [], err = [];
    const code = connect(argv, ctx, (m) => out.push(m), (m) => err.push(m));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { home, ctx, run, clean: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const cursorFile = (home) => path.join(home, ".cursor", "mcp.json");

test("adds the entry to a new file, never prints the token, mode 600", () => {
  const s = sandbox();
  try {
    const r = s.run("cursor");
    assert.equal(r.code, 0, r.err);
    assert.ok(!r.out.includes(TOKEN) && r.out.includes("***"));
    const doc = JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8"));
    assert.deepEqual(doc.mcpServers.acctmux, { url: "http://[::1]:19000/mcp", headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(fs.statSync(cursorFile(s.home)).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(cursorFile(s.home) + ".acctmux.bak"));
  } finally { s.clean(); }
});

test("keeps other servers and keys, backs up once, tightens mode, is idempotent", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const original = JSON.stringify({ theme: "x", mcpServers: { other: { command: "foo" } } }, null, 1);
    fs.writeFileSync(f, original, { mode: 0o640 });
    fs.chmodSync(f, 0o640);
    assert.equal(s.run("cursor").code, 0);
    const doc = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(doc.theme, "x");
    assert.deepEqual(doc.mcpServers.other, { command: "foo" });
    assert.ok(doc.mcpServers.acctmux);
    assert.equal(fs.readFileSync(f + ".acctmux.bak", "utf8"), original);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600); // tightened: the file now holds the token
    const before = fs.readFileSync(f, "utf8");
    const again = s.run("cursor");
    assert.equal(again.code, 0);
    assert.match(again.out, /already up to date/);
    assert.equal(fs.readFileSync(f, "utf8"), before);
    // A changed token updates the entry but must not overwrite the first backup.
    fs.writeFileSync(path.join(s.home, ".config", "acctmux", "token"), "another-token-0123456789\n", { mode: 0o600 });
    assert.match(s.run("cursor").out, /updated/);
    assert.equal(fs.readFileSync(f + ".acctmux.bak", "utf8"), original);
    // The file differs from the first backup, so the second change also leaves a timestamped copy.
    const names = fs.readdirSync(path.dirname(f)).sort();
    assert.equal(names.length, 3);
    assert.ok(names.some((n) => /^mcp\.json\.acctmux\.\d{4}-.*\.bak$/.test(n)));
  } finally { s.clean(); }
});

test("refuses a file that is not valid JSON and leaves it untouched", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '{ "mcpServers": { // comment\n}');
    const r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /not plain JSON.*comments/);
    assert.equal(fs.readFileSync(f, "utf8"), '{ "mcpServers": { // comment\n}');
    assert.ok(!fs.existsSync(f + ".acctmux.bak"));
    fs.writeFileSync(f, '{"mcpServers": []}');
    assert.equal(s.run("cursor").code, 1);
    assert.equal(s.run("cursor", "--uninstall").code, 1);
  } finally { s.clean(); }
});

test("--uninstall removes only the acctmux entry", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { other: { command: "foo" }, acctmux: { url: "http://[::1]:19000/mcp", headers: { Authorization: "Bearer old" } } } }));
    assert.equal(s.run("cursor", "--uninstall").code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { mcpServers: { other: { command: "foo" } } });
    assert.match(s.run("cursor", "--uninstall").out, /nothing to do/);
    const missing = s.run("windsurf", "--uninstall");
    assert.equal(missing.code, 0);
    assert.ok(!fs.existsSync(path.join(s.home, ".codeium")));
  } finally { s.clean(); }
});

test("--dry-run writes nothing and masks the token", () => {
  const s = sandbox();
  try {
    const r = s.run("vscode", "--dry-run");
    assert.equal(r.code, 0);
    assert.match(r.out, /dry run/);
    assert.ok(!r.out.includes(TOKEN));
    assert.ok(!fs.existsSync(path.join(s.home, ".config", "Code")));
  } finally { s.clean(); }
});

test("each file client writes its own shape under its own path", () => {
  const s = sandbox();
  try {
    const url = "http://[::1]:19000/mcp";
    const want = {
      vscode: [path.join(s.home, ".config", "Code", "User", "mcp.json"), "servers", { type: "http", url, headers: { Authorization: `Bearer ${TOKEN}` } }],
      windsurf: [path.join(s.home, ".codeium", "windsurf", "mcp_config.json"), "mcpServers", { serverUrl: url, headers: { Authorization: `Bearer ${TOKEN}` } }],
      "claude-desktop": [path.join(s.home, ".config", "Claude", "claude_desktop_config.json"), "mcpServers", { command: "npx", args: ["-y", "mcp-remote@0.19.0", url, "--header", "Authorization:${ACCTMUX_AUTH}", "--allow-http"], env: { ACCTMUX_AUTH: `Bearer ${TOKEN}` } }],
    };
    for (const [id, [file, key, entry]] of Object.entries(want)) {
      assert.equal(s.run(id).code, 0, id);
      assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8"))[key].acctmux, entry, id);
    }
    assert.deepEqual(Object.keys(CLIENTS).sort(), ["claude-code", "claude-desktop", "cursor", "vscode", "windsurf"]);
  } finally { s.clean(); }
});

test("claude-code prints the command with a token reference and edits nothing", () => {
  const s = sandbox();
  try {
    const r = s.run("claude-code");
    assert.equal(r.code, 0);
    assert.ok(r.out.includes("claude mcp add --transport http acctmux 'http://[::1]:19000/mcp'"));
    assert.ok(r.out.includes("$(cat "));
    assert.ok(!r.out.includes(TOKEN));
    assert.ok(!fs.existsSync(path.join(s.home, ".claude.json")));
    assert.match(s.run("claude-code", "--uninstall").out, /claude mcp remove acctmux/);
  } finally { s.clean(); }
});

test("no auth configured: entry without headers; bad usage fails", () => {
  const s = sandbox({ auth: false });
  try {
    assert.equal(s.run("cursor").code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux, { url: "http://[::1]:19000/mcp" });
    assert.equal(s.run("nope").code, 2);
    assert.equal(s.run().code, 2);
    assert.equal(s.run("cursor", "--bogus").code, 2);
  } finally { s.clean(); }
});

test("symlinked config is edited through the link and the link survives", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const real = path.join(s.home, "dotfiles-mcp.json");
    fs.writeFileSync(real, "{}");
    fs.symlinkSync(real, f);
    assert.equal(s.run("cursor").code, 0);
    assert.ok(fs.lstatSync(f).isSymbolicLink());
    assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).mcpServers.acctmux);
  } finally { s.clean(); }
});

test("CLI: acctmux connect runs from router.mjs with a throwaway HOME", () => {
  const s = sandbox();
  try {
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, "..", "router.mjs"), "connect", "cursor"], { env: { PATH: process.env.PATH, HOME: s.home }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes(TOKEN));
    assert.ok(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux);
  } finally { s.clean(); }
});

const seed = (s, obj, mode = 0o600) => {
  const f = cursorFile(s.home);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof obj === "string" ? obj : JSON.stringify(obj), { mode });
  fs.chmodSync(f, mode);
  return f;
};

test("a 0644 client file that now holds the token is tightened to 600 and says so", () => {
  const s = sandbox();
  try {
    const f = seed(s, {}, 0o644);
    const r = s.run("cursor");
    assert.equal(r.code, 0);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.match(r.out, /644 -> 600/);
  } finally { s.clean(); }
});

test("a token file readable by others is refused", () => {
  const s = sandbox();
  try {
    fs.chmodSync(path.join(s.home, ".config", "acctmux", "token"), 0o644);
    const r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /readable by others/);
    assert.ok(!fs.existsSync(cursorFile(s.home)));
  } finally { s.clean(); }
});

test("a token with JSON-special characters never shows up, raw or escaped, in any output", () => {
  const s = sandbox({ auth: false });
  const odd = 'ab"cd\\ef/ghijk<lmn>0123456789';
  try {
    s.ctx.env.ACCTMUX_TOKEN = odd;
    const outs = [s.run("cursor", "--dry-run"), s.run("cursor"), s.run("claude-desktop"), s.run("claude-code")];
    for (const r of outs) {
      assert.equal(r.code, 0, r.err);
      for (const bad of [odd, JSON.stringify(odd), JSON.stringify(odd).slice(1, -1)]) assert.ok(!r.out.includes(bad) && !r.err.includes(bad));
    }
    assert.equal(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux.headers.Authorization, `Bearer ${odd}`);
  } finally { s.clean(); }
});

test("update keeps fields the user added and merges headers", () => {
  const s = sandbox();
  try {
    const f = seed(s, { mcpServers: { acctmux: { url: "http://[::1]:1/mcp", disabled: true, autoApprove: ["x"], timeout: 5, headers: { "X-Extra": "1", Authorization: "Bearer stale" } } } });
    assert.equal(s.run("cursor").code, 0);
    const e = JSON.parse(fs.readFileSync(f, "utf8")).mcpServers.acctmux;
    assert.equal(e.url, "http://[::1]:19000/mcp");
    assert.equal(e.disabled, true);
    assert.deepEqual(e.autoApprove, ["x"]);
    assert.equal(e.timeout, 5);
    assert.deepEqual(e.headers, { "X-Extra": "1", Authorization: `Bearer ${TOKEN}` });
    assert.match(s.run("cursor").out, /already up to date/);
  } finally { s.clean(); }
});

test("--uninstall leaves a user-written acctmux entry alone unless --force", () => {
  const s = sandbox();
  try {
    const f = seed(s, { mcpServers: { acctmux: { command: "my-own-thing" } } });
    const r = s.run("cursor", "--uninstall");
    assert.equal(r.code, 1);
    assert.match(r.err, /--force/);
    assert.ok(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers.acctmux);
    assert.equal(s.run("cursor", "--uninstall", "--force").code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")), { mcpServers: {} });
    // The Claude Desktop (mcp-remote) shape is recognised as ours.
    assert.equal(s.run("claude-desktop").code, 0);
    assert.equal(s.run("claude-desktop", "--uninstall").code, 0);
  } finally { s.clean(); }
});

test("a file edited after the first backup gets a timestamped backup; at most 3 are kept", async () => {
  const s = sandbox();
  try {
    const f = seed(s, { a: 1 });
    assert.equal(s.run("cursor").code, 0);
    for (let i = 0; i < 5; i++) {
      const doc = JSON.parse(fs.readFileSync(f, "utf8"));
      doc.edit = i;
      doc.mcpServers.acctmux.url = `http://[::1]:${100 + i}/mcp`;
      fs.writeFileSync(f, JSON.stringify(doc));
      assert.equal(s.run("cursor").code, 0);
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(f + ".acctmux.bak", "utf8")), { a: 1 });
    const stamped = fs.readdirSync(path.dirname(f)).filter((n) => /\.acctmux\..+\.bak$/.test(n));
    assert.equal(stamped.length, 3);
  } finally { s.clean(); }
});

test("lossy JSON (duplicate keys, huge integers) is refused; a BOM is accepted; JSONC error mentions comments", () => {
  const s = sandbox();
  try {
    const f = seed(s, '{"mcpServers": {}, "mcpServers": {"x": {}}}');
    let r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /duplicate key/);
    fs.writeFileSync(f, '{"id": 12345678901234567890, "mcpServers": {}}');
    r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /cannot be rewritten/);
    fs.writeFileSync(f, "{ // c\n}");
    assert.match(s.run("cursor").err, /comments/);
    fs.writeFileSync(f, '\ufeff{"keep": 1.5, "mcpServers": {"a": {"n": [1, {"k": 1}, {"k": 2}]}}}');
    assert.equal(s.run("cursor").code, 0);
    const doc = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(doc.keep, 1.5);
    assert.ok(doc.mcpServers.acctmux && doc.mcpServers.a);
  } finally { s.clean(); }
});

test("dangling symlink, directory and oversized file are refused", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.symlinkSync(path.join(s.home, "missing.json"), f);
    assert.match(s.run("cursor").err, /dangling/);
    assert.ok(!fs.existsSync(path.join(s.home, "missing.json")));
    fs.rmSync(f);
    fs.mkdirSync(f);
    assert.match(s.run("cursor").err, /not a regular file/);
    fs.rmdirSync(f);
    fs.writeFileSync(f, " ".repeat(1024 * 1024 + 1));
    assert.match(s.run("cursor").err, /larger than/);
  } finally { s.clean(); }
});

test("bad port is refused, relative XDG_CONFIG_HOME is ignored, claude-code paths are single-quoted, mcp-remote is pinned", () => {
  const s = sandbox();
  try {
    const cfgFile = path.join(s.home, ".config", "acctmux", "config.json");
    const good = fs.readFileSync(cfgFile, "utf8");
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 70000 }));
    assert.match(s.run("cursor").err, /port/);
    fs.writeFileSync(cfgFile, "{}");
    s.ctx.env.ACCTMUX_PORT = "70000";
    assert.match(s.run("cursor").err, /port/);
    delete s.ctx.env.ACCTMUX_PORT;
    fs.writeFileSync(cfgFile, good);
    s.ctx.env.XDG_CONFIG_HOME = "relative/dir";
    assert.equal(s.run("vscode").code, 0);
    assert.ok(fs.existsSync(path.join(s.home, ".config", "Code", "User", "mcp.json")));
    assert.match(s.run("claude-code").out, /\$\(cat '[^']+'\)/);
    s.run("claude-desktop");
    const e = JSON.parse(fs.readFileSync(path.join(s.home, ".config", "Claude", "claude_desktop_config.json"), "utf8")).mcpServers.acctmux;
    assert.ok(e.args.some((a) => /^mcp-remote@\d+\.\d+\.\d+$/.test(a)));
  } finally { s.clean(); }
});

test("${VAR} in auth.tokenFile and auth.token is expanded like the router does", () => {
  const s = sandbox({ auth: false });
  try {
    fs.writeFileSync(path.join(s.home, ".config", "acctmux", "tok2"), TOKEN + "\n", { mode: 0o600 });
    const cfgFile = path.join(s.home, ".config", "acctmux", "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000, auth: { tokenFile: "${TOKDIR}/tok2" } }));
    s.ctx.env = { TOKDIR: path.join(s.home, ".config", "acctmux") };
    assert.equal(s.run("cursor").code, 0);
    assert.equal(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux.headers.Authorization, `Bearer ${TOKEN}`);
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000, auth: { token: "${ROUTER_TOK:-" + TOKEN + "}" } }));
    s.ctx.env = {};
    fs.rmSync(cursorFile(s.home));
    assert.equal(s.run("cursor").code, 0);
    assert.equal(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux.headers.Authorization, `Bearer ${TOKEN}`, "default value used");
  } finally { s.clean(); }
});

test("turning auth off removes the stale Authorization header and ACCTMUX_AUTH on the next connect", () => {
  const s = sandbox();
  try {
    const cfgFile = path.join(s.home, ".config", "acctmux", "config.json");
    assert.equal(s.run("cursor").code, 0);
    assert.equal(s.run("claude-desktop").code, 0);
    const desktop = s.ctx.platform === "linux" ? path.join(s.home, ".config", "Claude", "claude_desktop_config.json") : null;
    // a header and env var the user added themselves must survive
    const cf = cursorFile(s.home);
    const d = JSON.parse(fs.readFileSync(cf, "utf8")); d.mcpServers.acctmux.headers["X-Extra"] = "1"; fs.writeFileSync(cf, JSON.stringify(d));
    const dd = JSON.parse(fs.readFileSync(desktop, "utf8")); dd.mcpServers.acctmux.env.KEEP = "1"; fs.writeFileSync(desktop, JSON.stringify(dd));
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000 }));
    assert.equal(s.run("cursor").code, 0);
    assert.equal(s.run("claude-desktop").code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(cf, "utf8")).mcpServers.acctmux.headers, { "X-Extra": "1" });
    const e = JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers.acctmux;
    assert.deepEqual(e.env, { KEEP: "1" });
    assert.ok(!JSON.stringify(e).includes(TOKEN));
    // with nothing else left, the empty container goes too
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000, auth: { token: TOKEN } }));
    fs.rmSync(cf);
    assert.equal(s.run("cursor").code, 0);
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000 }));
    assert.equal(s.run("cursor").code, 0);
    assert.deepEqual(JSON.parse(fs.readFileSync(cf, "utf8")).mcpServers.acctmux, { url: "http://[::1]:19000/mcp" });
  } finally { s.clean(); }
});

test("an already-current entry in a loose file is tightened to 600 (dry run only reports it)", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    assert.equal(s.run("cursor").code, 0);
    fs.chmodSync(f, 0o644); // a client rewrote the file with loose permissions, entry unchanged
    const dry = s.run("cursor", "--dry-run");
    assert.match(dry.out, /644 -> 600/);
    assert.equal(fs.statSync(f).mode & 0o777, 0o644);
    const r = s.run("cursor");
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /644 -> 600/);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.match(s.run("cursor").out, /already up to date/);
  } finally { s.clean(); }
});

test("backups of a loose file are private, and cleanup only removes generated timestamp names", async () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { acctmux: { url: "http://[::1]:19000/mcp", headers: { Authorization: "Bearer old-token-0123456789" } } } }));
    fs.chmodSync(f, 0o644);
    const mine = ["mcp.json.acctmux.notes.bak", "mcp.json.acctmux.2020.bak"].map((n) => path.join(path.dirname(f), n));
    for (const m of mine) fs.writeFileSync(m, "keep me");
    assert.equal(s.run("cursor").code, 0);
    assert.equal(fs.statSync(f + ".acctmux.bak").mode & 0o777, 0o600);
    for (let i = 0; i < 5; i++) { // force several timestamped backups
      await new Promise((r) => setTimeout(r, 5));
      fs.writeFileSync(f, JSON.stringify({ n: i, mcpServers: {} }));
      assert.equal(s.run("cursor").code, 0);
    }
    for (const n of fs.readdirSync(path.dirname(f)).filter((x) => x.endsWith(".bak") && !mine.some((m) => m.endsWith(x)))) assert.equal(fs.statSync(path.join(path.dirname(f), n)).mode & 0o777, 0o600, n);
    for (const m of mine) assert.equal(fs.readFileSync(m, "utf8"), "keep me");
  } finally { s.clean(); }
});

test("a file created by someone else while connect works is not overwritten", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    // The file appears after connect saw it absent (hooked at mkdirSync, which runs right before publishing).
    const realMkdir = fs.mkdirSync;
    fs.mkdirSync = (...a) => { const r = realMkdir(...a); if (!fs.existsSync(f)) fs.writeFileSync(f, '{"theirs":true}'); return r; };
    let r;
    try { r = s.run("cursor"); } finally { fs.mkdirSync = realMkdir; }
    assert.equal(r.code, 1);
    assert.match(r.err, /changed while acctmux was working/);
    assert.equal(fs.readFileSync(f, "utf8"), '{"theirs":true}');
  } finally { s.clean(); }
});

test("ACCTMUX_PORT does not override an explicit config port (router precedence)", () => {
  const s = sandbox();
  try {
    s.ctx.env.ACCTMUX_PORT = "19999";
    assert.equal(s.run("cursor").code, 0);
    assert.equal(JSON.parse(fs.readFileSync(cursorFile(s.home), "utf8")).mcpServers.acctmux.url, "http://[::1]:19000/mcp");
    fs.writeFileSync(path.join(s.home, ".config", "acctmux", "config.json"), "{}");
    assert.equal(s.run("windsurf").code, 0);
    assert.match(fs.readFileSync(path.join(s.home, ".codeium", "windsurf", "mcp_config.json"), "utf8"), /:19999\/mcp/);
  } finally { s.clean(); }
});

// Deep-review E10: numbers the JSON round trip would change make connect refuse instead of rewriting.
test("refuses to rewrite a file whose numbers would change (exponents, overflow, -0), keeps ones that round-trip", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    for (const raw of ['{"id":9007199254740993e0}', '{"x":1e400}', '{"x":-0}', '{"x":0.1234567890123456789}', '{"x":12345678901234567890}']) {
      fs.writeFileSync(f, raw);
      const r = s.run("cursor");
      assert.equal(r.code, 1, raw);
      assert.match(r.err, /cannot be rewritten without changing its value/);
      assert.equal(fs.readFileSync(f, "utf8"), raw);
    }
    fs.writeFileSync(f, '{"a":1.5e3,"b":0.1,"c":1E2,"d":-2.50,"e":0,"f":9007199254740992}');
    assert.equal(s.run("cursor").code, 0);
  } finally { s.clean(); }
});

// E11: only the mcp-remote bridge shape connect writes counts as ours.
test("--uninstall keeps an unrelated npx entry that merely mentions the URL, removes the real bridge entry", () => {
  const s = sandbox();
  try {
    const url = "http://[::1]:19000/mcp";
    const cd = path.join(s.home, ".config", "Claude", "claude_desktop_config.json");
    fs.mkdirSync(path.dirname(cd), { recursive: true });
    fs.writeFileSync(cd, JSON.stringify({ mcpServers: { acctmux: { command: "npx", args: ["other-client", url] } } }));
    assert.equal(s.run("claude-desktop", "--uninstall").code, 1);
    assert.ok(JSON.parse(fs.readFileSync(cd, "utf8")).mcpServers.acctmux);
    assert.equal(s.run("claude-desktop", "--uninstall", "--force").code, 0);
  } finally { s.clean(); }
});

// E32
test("refuses when only scoped clients are configured (root /mcp is closed), still allows --uninstall", () => {
  const s = sandbox({ auth: false });
  try {
    const cfgFile = path.join(s.home, ".config", "acctmux", "config.json");
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000, clients: { alice: { tokenSha256: "a".repeat(64) } } }));
    const r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /scoped clients \(alice\).*closed/);
    assert.ok(!fs.existsSync(cursorFile(s.home)));
    assert.equal(s.run("cursor", "--uninstall").code, 0);
    // With a main token the root endpoint is open to it: fine.
    fs.writeFileSync(cfgFile, JSON.stringify({ port: 19000, auth: { token: TOKEN }, clients: { alice: { tokenSha256: "a".repeat(64) } } }));
    assert.equal(s.run("cursor").code, 0);
  } finally { s.clean(); }
});

// E33
test("updating the token replaces a differently cased Authorization header", () => {
  const s = sandbox();
  try {
    const f = seed(s, { mcpServers: { acctmux: { url: "http://[::1]:19000/mcp", headers: { authorization: "Bearer old", "X-Keep": "1" } } } });
    assert.equal(s.run("cursor").code, 0);
    const h = JSON.parse(fs.readFileSync(f, "utf8")).mcpServers.acctmux.headers;
    assert.deepEqual(h, { "X-Keep": "1", Authorization: `Bearer ${TOKEN}` });
  } finally { s.clean(); }
});

// E34
test("never writes a file larger than the limit it enforces on input", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    // Compact input that only fits compact: pretty-printing would exceed the limit, so connect keeps it compact.
    const compact = JSON.stringify({ data: "a".repeat(1048576 - 1000), l: Array.from({ length: 100 }, () => 1) });
    fs.writeFileSync(f, compact);
    assert.equal(s.run("cursor").code, 0);
    assert.ok(fs.statSync(f).size <= 1048576);
    assert.equal(s.run("cursor").code, 0); // still manageable afterwards
    // Even compact does not fit: refuse, file untouched, no backup.
    const big = JSON.stringify({ data: "a".repeat(1048576 - 120) });
    fs.writeFileSync(f, big);
    const r = s.run("cursor");
    assert.equal(r.code, 1);
    assert.match(r.err, /larger than/);
    assert.equal(fs.readFileSync(f, "utf8"), big);
  } finally { s.clean(); }
});
