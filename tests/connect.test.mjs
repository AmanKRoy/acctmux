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

test("keeps other servers and keys, backs up once, keeps mode, is idempotent", () => {
  const s = sandbox();
  try {
    const f = cursorFile(s.home);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const original = JSON.stringify({ theme: "x", mcpServers: { other: { command: "foo" } } }, null, 1);
    fs.writeFileSync(f, original, { mode: 0o640 });
    assert.equal(s.run("cursor").code, 0);
    const doc = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(doc.theme, "x");
    assert.deepEqual(doc.mcpServers.other, { command: "foo" });
    assert.ok(doc.mcpServers.acctmux);
    assert.equal(fs.readFileSync(f + ".acctmux.bak", "utf8"), original);
    assert.equal(fs.statSync(f).mode & 0o777, 0o640);
    const before = fs.readFileSync(f, "utf8");
    const again = s.run("cursor");
    assert.equal(again.code, 0);
    assert.match(again.out, /already up to date/);
    assert.equal(fs.readFileSync(f, "utf8"), before);
    // A changed token updates the entry but must not overwrite the first backup.
    fs.writeFileSync(path.join(s.home, ".config", "acctmux", "token"), "another-token-0123456789\n", { mode: 0o600 });
    assert.match(s.run("cursor").out, /updated/);
    assert.equal(fs.readFileSync(f + ".acctmux.bak", "utf8"), original);
    assert.deepEqual(fs.readdirSync(path.dirname(f)).sort(), ["mcp.json", "mcp.json.acctmux.bak"]);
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
    assert.match(r.err, /not valid JSON/);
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
    fs.writeFileSync(f, JSON.stringify({ mcpServers: { other: { command: "foo" }, acctmux: { url: "old" } } }));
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
      "claude-desktop": [path.join(s.home, ".config", "Claude", "claude_desktop_config.json"), "mcpServers", { command: "npx", args: ["-y", "mcp-remote", url, "--header", "Authorization:${ACCTMUX_AUTH}", "--allow-http"], env: { ACCTMUX_AUTH: `Bearer ${TOKEN}` } }],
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
