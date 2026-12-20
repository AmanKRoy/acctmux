import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";
import { loadClients } from "../lib/clients.mjs";
import { accountList } from "../lib/accounts.mjs";
import { createAudit } from "../lib/audit.mjs";
import { init } from "../lib/init.mjs";

// Config loading, secret files and startup files. Nothing here reads the operator's real config: every config is a temp file.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "..", "lib");
const SCRIPT = path.join(HERE, "..", "scripts", "dguido-to-taylor.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-startup-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
let n = 0;
const fresh = (name) => path.join(TMP, `${name}-${n++}`);
const up = (extra = {}) => ({ name: "one", command: "x", accounts: ["a"], ...extra });

function load(user, env = {}) {
  const f = fresh("cfg") + ".json";
  fs.writeFileSync(f, JSON.stringify({ sdkRoot: path.join(HERE, ".."), upstreams: [up()], ...user }), { mode: 0o600 });
  const old = { c: process.env.ACCTMUX_CONFIG, t: process.env.ACCTMUX_TOKEN, p: process.env.ACCTMUX_PORT };
  process.env.ACCTMUX_CONFIG = f;
  delete process.env.ACCTMUX_TOKEN; delete process.env.ACCTMUX_PORT;
  Object.assign(process.env, env);
  try { return { cfg: loadConfig(), errors: [] }; }
  catch (e) { if (!(e instanceof ConfigInvalid)) throw e; return { errors: e.errors }; }
  finally {
    for (const [k, v] of [["ACCTMUX_CONFIG", old.c], ["ACCTMUX_TOKEN", old.t], ["ACCTMUX_PORT", old.p]]) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
const errs = (user, env) => load(user, env).errors.join("\n");

// Runs loadToken in a child (it calls process.exit) with a deadline, so a blocking open fails the test instead of hanging it.
function tokenChild(cfgAuth, env = {}) {
  const code = `import { loadToken } from ${JSON.stringify(path.join(LIB, "config.mjs"))};
    const h = loadToken({ auth: ${JSON.stringify(cfgAuth)} }); console.log(h ? "hash" : "null");`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 4000, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
}

describe("auth section must yield a credential (A1)", () => {
  test("empty auth object, empty token and empty tokenFile are rejected", () => {
    assert.match(errs({ auth: {} }), /"auth" needs a token or tokenFile/);
    assert.match(errs({ auth: { tokenFile: "" } }), /auth\.tokenFile must be a non-empty string/);
    assert.match(errs({ auth: { token: "" } }), /auth\.token must be a non-empty string/);
    assert.match(errs({ auth: { tokenFile: 5 } }), /auth\.tokenFile must be a non-empty string/);
  });
  test("an environment override satisfies an otherwise empty auth section; a good tokenFile passes", () => {
    assert.equal(errs({ auth: {} }, { ACCTMUX_TOKEN: "x".repeat(32) }), "");
    assert.equal(errs({ auth: { tokenFile: "/some/file" } }), "");
  });
  test("tokenFile that expands to an empty string is rejected", () => {
    assert.match(errs({ auth: { tokenFile: "${ACCTMUX_TEST_UNSET:-}" } }), /non-empty string/);
  });
  test("loadToken never returns null for a configured auth section", () => {
    const r = tokenChild({});
    assert.equal(r.status, 1);
    assert.match(r.stderr, /auth is set but holds no token/);
    assert.equal(tokenChild(null).stdout.trim(), "null");
  });
});

describe("main auth.tokenFile is read through a checked descriptor (A10, G6)", () => {
  test("a FIFO is rejected without blocking", () => {
    const f = fresh("fifo");
    execFileSync("mkfifo", [f]);
    const r = tokenChild({ tokenFile: f });
    assert.equal(r.error, undefined, "loadToken hung on a FIFO");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /not a regular file/);
  });
  test("a directory and a group-readable file are rejected, a private one is accepted", () => {
    assert.match(tokenChild({ tokenFile: TMP }).stderr, /not a regular file|EISDIR/);
    const f = fresh("tok");
    fs.writeFileSync(f, "a".repeat(40) + "\n", { mode: 0o640 });
    fs.chmodSync(f, 0o640);
    assert.match(tokenChild({ tokenFile: f }).stderr, /readable by others/);
    fs.chmodSync(f, 0o600);
    assert.equal(tokenChild({ tokenFile: f }).stdout.trim(), "hash");
  });
  test("connect refuses a FIFO token file without blocking", () => {
    const home = fresh("home");
    fs.mkdirSync(path.join(home, ".config", "acctmux"), { recursive: true });
    const f = path.join(home, "fifo");
    execFileSync("mkfifo", [f]);
    fs.writeFileSync(path.join(home, ".config", "acctmux", "config.json"), JSON.stringify({ auth: { tokenFile: f } }));
    const code = `import { connect } from ${JSON.stringify(path.join(LIB, "connect.mjs"))};
      const err = []; connect(["cursor"], { home: ${JSON.stringify(home)}, env: {}, platform: "linux" }, () => {}, (m) => err.push(m)); console.log(err.join());`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 4000, encoding: "utf8" });
    assert.equal(r.error, undefined, "connect hung on a FIFO");
    assert.match(r.stdout, /not a regular file/);
  });
});

describe("child environment settings are validated (A11)", () => {
  test("envPass must be a non-empty string", () => {
    assert.match(errs({ upstreams: [up({ envPass: [] })] }), /"envPass" must be a non-empty regular expression string/);
    assert.match(errs({ upstreams: [up({ envPass: "" })] }), /"envPass" must be a non-empty/);
    assert.equal(errs({ upstreams: [up({ envPass: "^PATH$" })] }), "");
  });
  test("profileEnv must be null or a variable name", () => {
    assert.match(errs({ upstreams: [up({ profileEnv: { a: 1 } })] }), /"profileEnv" must be null or an environment variable name/);
    assert.match(errs({ upstreams: [up({ profileEnv: "A B" })] }), /"profileEnv"/);
    assert.equal(errs({ upstreams: [up({ profileEnv: "MY_PROFILE" })] }), "");
    assert.equal(errs({ upstreams: [up({ profileEnv: null })] }), "");
  });
  test("env keys and values are checked, upstream and per account", () => {
    assert.match(errs({ upstreams: [up({ env: { "A=B": "x" } })] }), /not a valid variable name/);
    assert.match(errs({ upstreams: [up({ env: { A: { x: 1 } } })] }), /"env"\.A must be a string, number or true\/false/);
    assert.match(errs({ upstreams: [up({ accounts: { a: { env: { A: null } } } })] }), /accounts\.a\.env"\.A must be/);
    assert.equal(errs({ upstreams: [up({ env: { A: "x", B: 1, C: true } })] }), "");
  });
});

describe("defaultAccount and accounts.root are validated (A12)", () => {
  test("a non-string or malformed defaultAccount is rejected", () => {
    assert.match(errs({ upstreams: [up({ defaultAccount: 5 })] }), /account name 5 must match/);
    assert.match(errs({ upstreams: [up({ defaultAccount: ["../x"] })] }), /account name/);
    assert.match(errs({ upstreams: [up({ defaultAccount: "../x" })] }), /account name "\.\.\/x"/);
  });
  test("an empty accounts.root is rejected", () => {
    assert.match(errs({ upstreams: [up({ accounts: { root: "", marker: "m", profilesDir: "p" } })] }), /accounts\.root" must be a non-empty string/);
  });
});

describe("port and timer ranges (A54)", () => {
  test("ports must be whole numbers in 1..65535, including from the environment", () => {
    assert.match(errs({ port: 1.5 }), /port must be a whole number between 1 and 65535/);
    assert.match(errs({ port: 70000 }), /port must be a whole number/);
    assert.match(errs({}, { ACCTMUX_PORT: "99999" }), /port must be a whole number/);
    assert.equal(errs({ port: 65535 }), "");
  });
  test("timers must be whole numbers no larger than setTimeout supports", () => {
    assert.match(errs({ idleMs: 2 ** 31 }), /idleMs must be a positive number of milliseconds \(whole, at most 2147483647\)/);
    assert.match(errs({ accountPollMs: 0.5 }), /accountPollMs/);
    assert.match(errs({ reload: { graceMs: 1e12 } }), /reload\.graceMs must be a whole number/);
    assert.match(errs({ upstreams: [up({ callTimeoutMs: 1e10 })] }), /callTimeoutMs/);
    assert.equal(errs({ idleMs: 2 ** 31 - 1, reload: { debounceMs: 0 } }), "");
  });
});

describe("malformed client allow/deny lists are collected, not thrown (A53)", () => {
  test("non-list allow and deny report errors and do not throw", () => {
    const e = [];
    const out = loadClients({ a: { tokenSha256: "a".repeat(64), allow: 5, deny: { x: 1 } }, b: { tokenSha256: "b".repeat(64), allow: "echo", deny: 7 } }, ["one", "two"], (m) => e.push(m), () => {});
    assert.equal(out.size, 2);
    assert.equal(e.filter((m) => /must be a list of tool names/.test(m)).length, 4);
  });
});

describe("account directory scan survives read errors (A13)", () => {
  test("a profiles dir that turns into a file keeps the last known accounts", () => {
    const root = fresh("acc");
    fs.mkdirSync(path.join(root, "profiles", "p1"), { recursive: true });
    fs.writeFileSync(path.join(root, "profiles", "p1", "m"), "");
    const u = { defaultAccount: "default", accounts: { root, marker: "m", profilesDir: "profiles" } };
    assert.deepEqual(accountList(u).map((x) => x.name), ["p1"]);
    fs.rmSync(path.join(root, "profiles"), { recursive: true });
    fs.writeFileSync(path.join(root, "profiles"), "not a dir");
    let got;
    assert.doesNotThrow(() => { got = accountList(u).map((x) => x.name); });
    assert.deepEqual(got, ["p1"]);
  });
});

describe("audit file and key are opened without blocking (A22, A23, G22)", () => {
  const audit = (body) => spawnSync(process.execPath, ["--input-type=module", "-e", `import { createAudit } from ${JSON.stringify(path.join(LIB, "audit.mjs"))};\n${body}`], { timeout: 5000, encoding: "utf8" });
  test("a FIFO as the audit key does not hang startup", () => {
    const f = fresh("auditfifo");
    execFileSync("mkfifo", [`${f}.key`]);
    const r = audit(`const a = createAudit({ file: ${JSON.stringify(f)} }); console.log(typeof a.hash({ x: 1 }));`);
    assert.equal(r.error, undefined, "createAudit hung on a key FIFO");
    assert.match(r.stdout, /string/);
  });
  test("a FIFO as the audit file fails fast and keeps the queue moving", () => {
    const f = fresh("auditfile");
    execFileSync("mkfifo", [f]);
    const r = audit(`const a = createAudit({ file: ${JSON.stringify(f)} }); a.record({ upstream: "u", args: {} }); await a.flush(); console.log("flushed");`);
    assert.equal(r.error, undefined, "audit write hung on a FIFO");
    assert.match(r.stdout, /flushed/);
  });
  test("a loose file swapped in after the first append is tightened again", async () => {
    const f = fresh("audit") + ".jsonl";
    const a = createAudit({ file: f });
    a.record({ upstream: "u", args: {} });
    await a.flush();
    fs.rmSync(f);
    fs.writeFileSync(f, "");
    fs.chmodSync(f, 0o666);
    a.record({ upstream: "u", args: {} });
    await a.flush();
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  });
});

describe("init snippets quote the token path (G21, A43)", () => {
  test("spaces and shell metacharacters stay inside single quotes", () => {
    const dir = fresh("my dir");
    const tok = path.join(dir, "to'ken $(x)");
    const lines = [], log = console.log;
    console.log = (m) => lines.push(m);
    try { assert.equal(init(["--preset", "notion", "--accounts", "a", "--config", path.join(dir, "c.json"), "--token-file", tok]), 0); }
    finally { console.log = log; }
    const text = lines.join("\n");
    const q = `'${tok.replace(/'/g, `'\\''`)}'`;
    assert.ok(text.includes(`"$(cat ${q})"`), "headersHelper quotes the path");
    assert.ok(!/cat [^'"$]/.test(text), "no unquoted cat argument");
    assert.ok(text.includes(`export ACCTMUX_TOKEN="$(cat ${q})"`));
  });
});

describe("dguido-to-taylor stays inside its output directory (A44)", () => {
  const src = fresh("src");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "tokens.json"), JSON.stringify({ access_token: "AT", refresh_token: "rt-secret-value", scope: "s1" }));
  fs.writeFileSync(path.join(src, "credentials.json"), JSON.stringify({ installed: { client_id: "CID", client_secret: "cs-secret-value" } }));
  const run = (email, out) => spawnSync(process.execPath, [SCRIPT, "--source", src, "--email", email, "--out", out], { encoding: "utf8" });
  test("path separators and traversal in the address are refused", () => {
    const out = fresh("out");
    for (const bad of ["../escape", "a/b@x.com", "..", ".hidden@x.com", "a@x.com/../../y"]) assert.equal(run(bad, out).status, 2, bad);
    assert.ok(!fs.existsSync(path.join(path.dirname(out), "escape.json")));
  });
  test("an existing symlink at the target is replaced, never written through", () => {
    const out = fresh("out");
    fs.mkdirSync(out);
    const victim = fresh("victim");
    fs.writeFileSync(victim, "keep");
    fs.symlinkSync(victim, path.join(out, "a@x.com.json"));
    assert.equal(run("a@x.com", out).status, 0);
    assert.equal(fs.readFileSync(victim, "utf8"), "keep");
    assert.ok(!fs.lstatSync(path.join(out, "a@x.com.json")).isSymbolicLink());
    assert.equal(fs.statSync(path.join(out, "a@x.com.json")).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(out), ["a@x.com.json"]);
  });
});
