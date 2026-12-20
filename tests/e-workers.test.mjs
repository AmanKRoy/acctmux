import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Regression tests for the E-workers fix round (E1, E12, E16, E17, E19, E27): a call or startup that began under one
// worker/config generation must not be affected by, or affect, its replacement.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-eworkers-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => {
  for (const t0 = Date.now(); ; await sleep(20)) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const read = (f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "");
const lines = (f) => read(f).split("\n").filter(Boolean);

let seq = 0;
// A router over one fake upstream "u". `mod(u)` edits the upstream; every child logs its start to `pids` and its calls to `trace`.
async function boot(mod, graceMs = 5000) {
  const dir = path.join(TMP, `r${seq++}`);
  fs.mkdirSync(dir);
  const port = await freePort();
  const pids = path.join(dir, "pids");
  const trace = path.join(dir, "trace");
  const audit = path.join(dir, "audit");
  const file = path.join(dir, "config.json");
  const u = { name: "u", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "first", accounts: { first: {} }, env: { FAKE_PID_FILE: pids, FAKE_CALL_LOG: trace } };
  mod(u, { dir, pids, trace });
  const cfg = { port, sdkRoot: path.join(HERE, ".."), upstreams: [u], reload: { graceMs }, audit: { file: audit } };
  const save = () => { fs.writeFileSync(file, JSON.stringify(cfg), { mode: 0o600 }); };
  save();
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: dir, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  running.push(proc);
  await until(() => /router listening/.test(log) || (proc.exitCode !== null && Promise.reject(new Error("router exited: " + log))), "router start", 10000);
  await until(() => /cached \d+ tools/.test(log), "first tool load");
  const url = `http://[::1]:${port}/mcp`;
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const call = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); return r.result?.content?.[0]?.text ?? r.error?.message ?? JSON.stringify(r); };
  const reload = async (edit) => {
    const n = (log.match(/reload \(SIGHUP\) (applied|rejected|failed)/g) ?? []).length;
    edit(u, cfg);
    save();
    proc.kill("SIGHUP");
    await until(() => (log.match(/reload \(SIGHUP\) (applied|rejected|failed)/g) ?? []).length > n, "reload outcome");
    assert.match(log, /reload \(SIGHUP\) applied/);
  };
  const raw = (body, onReq) => new Promise((res) => {
    const req = http.request(url, { method: "POST", agent: false, headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, (r) => { r.resume(); r.on("end", () => res()); });
    req.on("error", () => res());
    onReq(req);
    req.end(JSON.stringify(body));
  });
  return { port, proc, rpc, call, reload, raw, log: () => log, pids, trace, audit, starts: () => lines(pids).length };
}

test("E1: a call waiting on a child a reload replaced does not run where the replacement's policy denies it", async () => {
  const r = await boot((u) => { u.accounts = { first: {}, slow: { env: { FAKE_START_DELAY: 500, FAKE_USER: "old" } } }; }, 0);
  const pending = r.call("whoami", { account: "slow" });
  await until(() => r.starts() === 2, "slow child spawn");
  await r.reload((u) => { u.accounts.slow.env = { FAKE_USER: "replacement" }; u.policy = { slow: { deny: ["whoami"] } }; });
  assert.match(await pending, /not permitted for account "slow"/);
  assert.equal(lines(r.trace).includes("whoami"), false, "the denied call never reached a worker");
  assert.match(await r.call("whoami", { account: "slow" }), /not permitted/, "a fresh call is refused too");
});

test("E1 control: with no policy change the waiting call still moves to the replacement child", async () => {
  const r = await boot((u) => { u.accounts = { first: {}, slow: { env: { FAKE_START_DELAY: 500, FAKE_USER: "old" } } }; }, 0);
  const pending = r.call("whoami", { account: "slow" });
  await until(() => r.starts() === 2, "slow child spawn");
  await r.reload((u) => { u.accounts.slow.env = { FAKE_USER: "replacement" }; });
  assert.equal(JSON.parse(await pending).user, "replacement");
});

test("E12: a failed catalog reload does not close a worker a call is already using", async () => {
  const r = await boot((u, { dir }) => { u.env.FAKE_LIST_FAIL_FILE = path.join(dir, "failmark"); });
  fs.writeFileSync(path.join(path.dirname(r.pids), "failmark"), "fail");
  // The reload replaces the child and loads the catalog again (slow, then failing) while a long call lands on the new child.
  await r.reload((u) => { u.env.FAKE_LIST_DELAY = 250; });
  const text = await r.call("sleep", { ms: 700 });
  assert.equal(text, "sleep", "the call finished instead of seeing a closed connection");
});

test("E16: a retired child's late success does not erase the replacement's failure backoff", async () => {
  const r = await boot((u) => { u.accounts = { first: {}, slow: { env: { FAKE_START_DELAY: 700, FAKE_USER: "old" } } }; });
  const pending = r.call("echo", { account: "slow", text: "old" });
  await until(() => r.starts() === 2, "slow child spawn");
  await r.reload((u) => { u.accounts.slow.env = { FAKE_FAIL_START: "1" }; });
  const first = await r.call("echo", { account: "slow", text: "new" });
  assert.match(first, /Failed to start/);
  const afterFail = r.starts();
  assert.match(await r.call("echo", { account: "slow", text: "new" }), /Failed to start/);
  assert.equal(r.starts(), afterFail, "the cached failure answers without another start");
  assert.equal(await pending, "old", "the in-flight call finished on its own child");
  assert.match(await r.call("echo", { account: "slow", text: "new" }), /Failed to start/);
  assert.equal(r.starts(), afterFail, "the old child's success left the backoff alone");
});

test("E17: a start that fails during the initial catalog fallback is cached like any other start failure", async () => {
  const r = await boot((u) => { u.accounts = { first: { env: { FAKE_FAIL_START: "1" } }, second: {} }; });
  const before = r.starts();
  assert.equal(before, 2, "first failed, second served the catalog");
  assert.match(await r.call("whoami", { account: "first" }), /Failed to start account "first"/);
  assert.equal(r.starts(), before, "no immediate retry of the account that just failed");
});

test("E19: an in-flight call keeps the login rule of the worker it runs on after a reload drops the rule", async () => {
  const r = await boot((u) => {
    u.accounts = { first: {}, slow: { env: { FAKE_AUTH_RESULT: "1", FAKE_AUTH_DELAY: "600" } } };
    u.authRequired = { resultMatch: "ACTION REQUIRED", message: "log in again" };
  });
  const pending = r.call("echo", { account: "slow", text: "x" });
  await until(() => lines(r.trace).includes("echo"), "call reached the worker");
  await r.reload((u) => { delete u.authRequired; });
  assert.equal(await pending, "log in again");
});

test("E27: a call cancelled while its worker starts is not audited as served by that worker", async () => {
  const r = await boot((u) => { u.accounts = { first: {}, slow: { env: { FAKE_START_DELAY: 500 } } }; });
  let req;
  const done = r.raw({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: { account: "slow" } } }, (q) => { req = q; });
  await until(() => r.starts() === 2, "slow child spawn");
  req.destroy();
  await done;
  await until(() => lines(r.audit).length > 0, "audit line", 4000);
  const rec = JSON.parse(lines(r.audit).at(-1));
  assert.equal(rec.requested, "slow");
  assert.ok(rec.account == null, `account must stay empty, got ${rec.account}`);
  assert.equal(lines(r.trace).includes("whoami"), false);
});
