import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-doctor-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let n = 0;
function doctor(config, env = {}) {
  const file = path.join(TMP, `cfg-${++n}.json`);
  fs.writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const r = spawnSync(process.execPath, [ROUTER, "doctor"], { env: { PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: file, ...env }, encoding: "utf8", timeout: 30000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const up = (extra = {}) => ({ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a", "b"], ...extra });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("doctor passes when every account starts and lists tools, and leaves no child running", () => {
  const pids = path.join(TMP, "pids");
  const r = doctor({ upstreams: [up({ env: { FAKE_PID_FILE: pids } })] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /OK\s+fk\/a: \d+ tools/);
  assert.match(r.out, /OK\s+fk\/b: \d+ tools/);
  const list = fs.readFileSync(pids, "utf8").trim().split("\n").map(Number);
  assert.ok(list.length >= 2);
  for (const pid of list) assert.equal(alive(pid), false, `child ${pid} still running`);
});

test("doctor exits 1 and names the failing account, other accounts still reported", () => {
  const r = doctor({ upstreams: [up({ accounts: { a: {}, b: { env: { FAKE_FAIL_START: "1" } } } })] });
  assert.equal(r.code, 1);
  assert.match(r.out, /OK\s+fk\/a/);
  assert.match(r.out, /FAIL fk\/b: /);
  assert.match(r.out, /1 of 2 checks failed/);
});

test("doctor times out a hung start, redacts its reason, and kills the child", () => {
  const pids = path.join(TMP, "pids-slow");
  const secret = "supersecretvalue-123456";
  const r = doctor({ upstreams: [up({ accounts: ["a"], env: { FAKE_START_DELAY: "60000", FAKE_PID_FILE: pids, FAKE_USER: secret } })] }, { ACCTMUX_DOCTOR_TIMEOUT_MS: "800" });
  assert.equal(r.code, 1);
  assert.match(r.out, /FAIL fk\/a: .*timed out/);
  assert.ok(!r.out.includes(secret));
  for (const pid of fs.readFileSync(pids, "utf8").trim().split("\n").map(Number)) assert.equal(alive(pid), false);
});

test("doctor rejects an invalid config with exit 1 before starting anything", () => {
  const r = doctor({ upstreams: [up({ bogusKey: 1 })] });
  assert.equal(r.code, 1);
  assert.match(r.err, /unknown key "bogusKey"/);
});

test("doctor reports an account whose upstream asks for an interactive login as FAIL", () => {
  const r = doctor({ upstreams: [up({ accounts: ["a"], env: { FAKE_STDERR: "Please authorize this app" }, authRequired: { match: "authorize", message: "login needed for {account}" } })] });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /FAIL fk\/a: .*(login needed for a|Connection closed)/);
});

test("doctor does not run the warmup tool call", () => {
  const log = path.join(TMP, "calls");
  const r = doctor({ upstreams: [up({ accounts: ["a"], warmup: { tool: "warm" }, env: { FAKE_CALL_LOG: log } })] });
  assert.equal(r.code, 0, r.out + r.err);
  assert.ok(!fs.existsSync(log) || !/warm/.test(fs.readFileSync(log, "utf8")));
});

test("doctor ignores an invalid ACCTMUX_DOCTOR_TIMEOUT_MS with a warning", () => {
  const r = doctor({ upstreams: [up({ accounts: ["a"] })] }, { ACCTMUX_DOCTOR_TIMEOUT_MS: "-5" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, /ACCTMUX_DOCTOR_TIMEOUT_MS.*positive integer/);
});

test("doctor ignores an ACCTMUX_DOCTOR_TIMEOUT_MS that setTimeout cannot hold", () => {
  const r = doctor({ upstreams: [up({ accounts: ["a"] })] }, { ACCTMUX_DOCTOR_TIMEOUT_MS: "2147483648" });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.err, /ACCTMUX_DOCTOR_TIMEOUT_MS.*at most 2147483647/);
});

test("SIGINT stops doctor and every child it started", async () => {
  const pids = path.join(TMP, "pids-int");
  const file = path.join(TMP, "cfg-int.json");
  fs.writeFileSync(file, JSON.stringify({ upstreams: [up({ env: { FAKE_START_DELAY: "60000", FAKE_PID_FILE: pids } })] }), { mode: 0o600 });
  const p = spawn(process.execPath, [ROUTER, "doctor"], { env: { PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: file }, stdio: "ignore" });
  const closed = new Promise((res) => p.on("close", (code) => res(code)));
  try {
    for (const t0 = Date.now(); !(fs.existsSync(pids) && fs.readFileSync(pids, "utf8").trim().split("\n").length >= 2); await new Promise((r) => setTimeout(r, 50))) if (Date.now() - t0 > 10000) throw new Error("children did not start");
    p.kill("SIGINT");
    assert.equal(await closed, 130);
    await new Promise((r) => setTimeout(r, 200));
    for (const pid of fs.readFileSync(pids, "utf8").trim().split("\n").map(Number)) assert.equal(alive(pid), false, `child ${pid} survived`);
  } finally {
    p.kill("SIGKILL");
    if (fs.existsSync(pids)) for (const pid of fs.readFileSync(pids, "utf8").trim().split("\n").map(Number)) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
});

test("doctor fails an upstream whose tools/list never ends instead of reporting a truncated count", () => {
  const r = doctor({ upstreams: [up({ accounts: ["a"], env: { FAKE_INFINITE_CURSOR: "1" } })] });
  assert.equal(r.code, 1, r.out + r.err);
  assert.match(r.out, /FAIL fk\/a: .*more than 100 pages/);
});

test("doctor still SIGKILLs the process group when the child died before the check ended", { skip: process.platform !== "linux" && "process groups are only used on Linux" }, () => {
  const dir = fs.mkdtempSync(path.join(TMP, "grp-"));
  const gpid = path.join(dir, "grandchild.pid");
  // Answers initialize, leaves a SIGTERM-proof grandchild in its group, then dies on the first tools/list.
  const script = path.join(dir, "up.mjs");
  fs.writeFileSync(script, `import { spawn } from "node:child_process"; import fs from "node:fs"; import readline from "node:readline";
    readline.createInterface({ input: process.stdin }).on("line", (l) => { const m = JSON.parse(l);
      if (m.method === "initialize") return console.log(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "x", version: "1" } } }));
      if (m.method === "tools/list") { const c = spawn("sh", ["-c", "trap '' TERM; exec sleep 300"], { stdio: "ignore" }); fs.writeFileSync(${JSON.stringify(gpid)}, String(c.pid)); setTimeout(() => process.exit(1), 100); } });`);
  try {
    const r = doctor({ upstreams: [up({ accounts: ["a"], command: process.execPath, args: [script] })] });
    assert.equal(r.code, 1, r.out + r.err);
    const pid = Number(fs.readFileSync(gpid, "utf8"));
    assert.equal(alive(pid), false, `grandchild ${pid} outlived doctor`);
  } finally {
    if (fs.existsSync(gpid)) try { process.kill(Number(fs.readFileSync(gpid, "utf8")), "SIGKILL"); } catch { /* gone */ }
  }
});
