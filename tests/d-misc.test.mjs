import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";
import { loadClients } from "../lib/clients.mjs";
import { restartRequired } from "../lib/reload.mjs";
import { classify, safeFetch, SsrfError } from "../lib/ssrf.mjs";
import { isForbiddenEnv } from "../lib/env.mjs";

// Regression tests for the D-misc fix round (config validation, selector names, prompts, connect backup, Origin, SSRF).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "..", "lib");
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-dmisc-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });
let n = 0;
const up = (extra = {}) => ({ name: "one", command: "x", accounts: ["a"], ...extra });

function load(user, rawText) {
  const f = path.join(TMP, `cfg-${n++}.json`);
  fs.writeFileSync(f, rawText ?? JSON.stringify({ sdkRoot: path.join(HERE, ".."), upstreams: [up()], ...user }), { mode: 0o600 });
  const old = { c: process.env.ACCTMUX_CONFIG, t: process.env.ACCTMUX_TOKEN };
  process.env.ACCTMUX_CONFIG = f;
  delete process.env.ACCTMUX_TOKEN;
  try { return { cfg: loadConfig(), errors: [] }; }
  catch (e) { if (!(e instanceof ConfigInvalid)) throw e; return { errors: e.errors }; }
  finally { for (const [k, v] of [["ACCTMUX_CONFIG", old.c], ["ACCTMUX_TOKEN", old.t]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const errs = (user) => load(user).errors.join("\n");

describe("config validation", () => {
  test("D1: a JSON syntax error never echoes any of the file, whatever the V8 message looks like", () => {
    const texts = [
      '{"a":1,"b":SECRET_TOKEN_ABC1234567890}',
      "SECRET_TOKEN_ABC1234567890",
      '{"auth":{"token":"SECRET_TOKEN_ABC1234567890" "x":1}}',
      '{"auth":{"token":"SECRET_TOKEN_ABC1234567890"',
      '{\n  "auth": {\n    "token": SECRET_TOKEN_ABC1234567890\n  }\n}',
    ];
    for (const t of texts) {
      const e = load({}, t).errors.join("\n");
      assert.match(e, /not valid JSON/, e);
      assert.ok(!/SECRET|TOKEN_ABC/.test(e), e);
    }
    assert.match(load({}, '{\n  "a": 1\n  "b": 2\n}').errors[0], / at line 3 column 3$/);
  });

  test("D4: pool cooldownMs is bounded", () => {
    const pool = (cooldownMs) => errs({ upstreams: [up({ accounts: ["a", "b"], pools: { p: { members: ["a", "b"], failoverMatch: "quota", tools: ["t"], cooldownMs } } })] });
    assert.match(pool(1e16), /cooldownMs/);
    assert.match(pool(2 ** 31), /cooldownMs/);
    assert.equal(pool(3600000), "");
    assert.equal(pool(1500.5), "");
  });

  test("D5: selector names that Object.prototype owns are refused", () => {
    for (const sel of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "prototype"]) {
      assert.match(errs({ selector: sel }), /selector must be an identifier/, sel);
      assert.match(errs({ upstreams: [up({ selector: sel })] }), /selector must be an identifier/, sel);
    }
    assert.equal(errs({ selector: "acct_name" }), "");
  });

  test("D12: tcp must be a boolean", () => {
    assert.match(errs({ tcp: "false", socket: "/tmp/x.sock" }), /tcp must be true or false/);
    assert.match(errs({ tcp: 0, socket: "/tmp/x.sock" }), /tcp must be true or false/);
    assert.equal(errs({ tcp: false, socket: "/tmp/x.sock" }), "");
  });

  test("D18: malformed accounts, authRequired, warmup and client scopes are refused", () => {
    assert.match(errs({ upstreams: [up({ accounts: { a: "x", b: 123, c: null } })] }), /accounts\.a must be an object/);
    assert.match(errs({ upstreams: [up({ accounts: { a: "x", b: 123, c: null } })] }), /accounts\.c must be an object/);
    assert.match(errs({ upstreams: [up({ accounts: {} })] }), /must not be empty/);
    assert.equal(errs({ upstreams: [up({ accounts: { a: {}, b: { env: { X: "1" } } } })] }), "");
    assert.match(errs({ upstreams: [up({ authRequired: { resultMatch: "" } })] }), /authRequired\.resultMatch must be a non-empty/);
    assert.match(errs({ upstreams: [up({ authRequired: { match: "" } })] }), /authRequired\.match must be a non-empty/);
    assert.match(errs({ upstreams: [up({ authRequired: { match: "x", message: 12345 } })] }), /authRequired\.message must be a string/);
    assert.equal(errs({ upstreams: [up({ authRequired: { match: "login", resultMatch: "sign in", message: "log in" } })] }), "");
    assert.match(errs({ upstreams: [up({ warmup: { tool: "echo", arguments: "nope" } })] }), /warmup\.arguments must be an object/);
    assert.equal(errs({ upstreams: [up({ warmup: { tool: "echo", arguments: {} } })] }), "");
    const hash = crypto.randomBytes(32).toString("hex");
    const bad = [];
    loadClients({ c1: { tokenSha256: hash, upstreams: [] } }, ["one"], (m) => bad.push(m));
    loadClients({ c2: { tokenSha256: crypto.randomBytes(32).toString("hex"), accounts: {} } }, ["one"], (m) => bad.push(m));
    assert.equal(bad.length, 2, bad.join("\n"));
    assert.match(bad.join("\n"), /must not be empty/);
  });

  test("D19: GIT_PAGER, PYTHONBREAKPOINT, SSLKEYLOGFILE and similar are forbidden env", () => {
    for (const k of ["GIT_PAGER", "PYTHONBREAKPOINT", "SSLKEYLOGFILE", "git_askpass", "GIT_CONFIG_KEY_0", "OPENSSL_CONF"]) {
      assert.ok(isForbiddenEnv(k), k);
      assert.match(errs({ upstreams: [up({ env: { [k]: "x" } })] }), /refused/, k);
    }
    assert.equal(errs({ upstreams: [up({ env: { SSLKEYLOGFILE: "/tmp/k" }, allowUnsafeEnv: ["SSLKEYLOGFILE"] })] }), "");
    assert.ok(!isForbiddenEnv("GIT_AUTHOR_NAME") && !isForbiddenEnv("HTTPS_PROXY"));
  });
});

describe("reload", () => {
  test("D6: an upstream change alone does not report clients as needing a restart", () => {
    const hash = crypto.randomBytes(32).toString("hex");
    const clientsFor = (names) => { const m = loadClients({ ro: { tokenSha256: hash } }, names, () => {}); return m; };
    assert.deepEqual(restartRequired({ clients: clientsFor(["u1", "u2"]) }, { clients: clientsFor(["u1", "u2", "u3"]) }), []);
    assert.deepEqual(restartRequired({ clients: clientsFor(["u1"]) }, { clients: loadClients({ ro: { tokenSha256: hash, deny: ["x"] } }, ["u1"], () => {}) }), ["clients"]);
  });
});

describe("ssrf", () => {
  test("D16: NAT64 local-use metadata and Alibaba metadata are never allowed", () => {
    for (const a of ["64:ff9b:1::169.254.169.254", "64:ff9b:1::a9fe:a9fe", "100.100.100.200", "::ffff:100.100.100.200", "64:ff9b::100.100.100.200"]) assert.equal(classify(a)?.never, true, a);
    assert.equal(classify("64:ff9b:1::8.8.8.8")?.never, false);
    assert.equal(classify("100.100.100.201")?.never, false);
    assert.equal(classify("100.64.0.1")?.never, false);
  });

  test("D17: a malformed redirect Location is an SsrfError, not a TypeError", async () => {
    const srv = http.createServer((req, res) => { res.writeHead(302, { Location: "http://[::1" }).end(); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      await assert.rejects(safeFetch(`http://127.0.0.1:${srv.address().port}/x`, {}, { allowPrivate: true }), (e) => e instanceof SsrfError && /invalid redirect/.test(e.message));
    } finally { srv.close(); }
  });
});

describe("connect", () => {
  test("D8: a FIFO at <file>.acctmux.bak is refused instead of hanging", () => {
    const home = fs.mkdtempSync(path.join(TMP, "home-"));
    fs.mkdirSync(path.join(home, ".config", "acctmux"), { recursive: true });
    const cfg = path.join(home, ".config", "acctmux", "config.json");
    fs.writeFileSync(cfg, JSON.stringify({ port: 19000 }));
    fs.mkdirSync(path.join(home, ".cursor"));
    const f = path.join(home, ".cursor", "mcp.json");
    fs.writeFileSync(f, "{}");
    assert.equal(spawnSync("mkfifo", [f + ".acctmux.bak"]).status, 0);
    const script = `import { connect } from ${JSON.stringify(path.join(LIB, "connect.mjs"))};
      const err = []; const code = connect(["cursor", "--config", ${JSON.stringify(cfg)}], { home: ${JSON.stringify(home)}, env: {}, platform: "linux" }, () => {}, (m) => err.push(m));
      console.log(JSON.stringify({ code, err }));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000, killSignal: "SIGKILL", env: { PATH: process.env.PATH, HOME: home } });
    assert.equal(r.signal, null, "connect hung on the FIFO");
    const out = JSON.parse(r.stdout);
    assert.equal(out.code, 1);
    assert.match(out.err.join("\n"), /not a regular file|regular file/);
    assert.equal(fs.readFileSync(f, "utf8"), "{}", "the client file is untouched");
  });
});

// Router-level checks.
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
async function startRouter(config) {
  const port = await freePort();
  const file = path.join(TMP, `r-${n++}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: path.join(HERE, ".."), ...config }), { mode: 0o600 });
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  running.push(proc);
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const t0 = Date.now();
  while (!/router listening/.test(log)) {
    if (proc.exitCode !== null || Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await new Promise((r) => setTimeout(r, 25));
  }
  return { port, proc };
}
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a"], ...extra });

describe("http", () => {
  test("D13: an empty Origin header is still an Origin and is refused", async () => {
    const r = await startRouter({ upstreams: [fake("fk")] });
    const post = (headers) => new Promise((resolve, reject) => {
      const req = http.request({ host: "::1", port: r.port, path: "/mcp", method: "POST", headers: { "Content-Type": "application/json", ...headers } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
    });
    assert.equal(await post({ Origin: "https://evil.example" }), 403);
    assert.equal(await post({ Origin: "" }), 403);
    assert.notEqual(await post({}), 403);
    r.proc.kill("SIGKILL");
  });
});

describe("prompts", () => {
  test("D7: a final prompt name collision keeps the earlier upstream and logs once", () => {
    const file = path.join(TMP, `p-${n++}.json`);
    const res = (name, prompt) => fake(name, { env: { FAKE_RESOURCES: "1", ...(prompt ? { FAKE_PROMPT_NAME: prompt } : {}) } });
    fs.writeFileSync(file, JSON.stringify({ port: 1, sdkRoot: path.join(HERE, ".."), upstreams: [res("u1", "u2__greet"), res("u2"), res("u3")] }), { mode: 0o600 });
    const script = `
      const { promptSurface } = await import(${JSON.stringify(path.join(LIB, "surface.mjs"))});
      const { ensureLoaded } = await import(${JSON.stringify(path.join(LIB, "workers.mjs"))});
      await ensureLoaded();
      const a = promptSurface(), b = promptSurface();
      console.log("RESULT " + JSON.stringify({ names: [...a.keys()].sort(), owner: a.get("u2__greet")?.s.u.name, again: b.get("u2__greet")?.s.u.name }));
      process.exit(0);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: file }, encoding: "utf8", timeout: 30000 });
    const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
    assert.ok(line, r.stderr + r.stdout);
    const out = JSON.parse(line.slice(7));
    assert.equal(out.owner, "u1");
    assert.equal(out.again, "u1");
    assert.deepEqual(out.names, ["u2__greet", "u3__greet"]);
    assert.equal(r.stderr.split("\n").filter((l) => /name collision: prompt/.test(l)).length, 1, r.stderr);
  });
});
