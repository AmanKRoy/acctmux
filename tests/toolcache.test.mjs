import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadToolsTtl } from "../lib/toolttl.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-toolcache-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], ...extra });

async function startRouter(config, { expectReady = true } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, ...config }));
  fs.chmodSync(file, 0o600);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((r) => proc.on("exit", r));
  running.push(proc);
  const t0 = Date.now();
  while (expectReady && !/router listening/.test(log)) {
    if (proc.exitCode !== null) throw new Error("router exited early: " + log);
    if (Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await sleep(25);
  }
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const t = await r.text();
    const line = t.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : t);
  };
  const names = async () => (await rpc("tools/list")).result.tools.map((t) => t.name);
  // Polls tools/list (each call also gives the TTL a chance to start a refresh) until the predicate holds.
  const until = async (pred, ms = 4000) => {
    const t = Date.now();
    for (;;) {
      const n = await names();
      if (pred(n)) return n;
      if (Date.now() - t > ms) throw new Error("timed out; tools: " + n.join(",") + "\n" + log);
      await sleep(60);
    }
  };
  return { proc, file, exited, rpc, names, until, log: () => log, stop: () => proc.kill("SIGKILL") };
}

const toolsFile = (name, lines = "") => { const f = path.join(TMP, name); if (lines) fs.writeFileSync(f, lines); return f; };

describe("toolsTtlMs config", () => {
  test("accepts a positive number and rejects the rest", () => {
    const e = [];
    assert.equal(loadToolsTtl(undefined, (m) => e.push(m)), null);
    assert.equal(loadToolsTtl(500, (m) => e.push(m)), 500);
    assert.deepEqual(e, []);
    for (const bad of [0, -5, "10", NaN, true]) loadToolsTtl(bad, (m) => e.push(m));
    assert.equal(e.length, 5);
    assert.match(e[0], /"toolsTtlMs" must be a positive number/);
  });

  test("must be whole milliseconds that setTimeout can hold", () => {
    const e = [];
    assert.equal(loadToolsTtl(2 ** 31 - 1, (m) => e.push(m)), 2 ** 31 - 1);
    assert.deepEqual(e, []);
    for (const bad of [2 ** 31, 1e300, Infinity, 1.5, 0.4]) loadToolsTtl(bad, (m) => e.push(m));
    assert.equal(e.length, 5);
    assert.match(e[0], /whole, at most 2147483647/);
  });

  test("the router refuses a bad value", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: -1 })] }, { expectReady: false });
    assert.notEqual(await r.exited, 0);
    assert.match(r.log(), /"toolsTtlMs" must be a positive number/);
  });
});

describe("tool list TTL cache (router)", () => {
  test("without toolsTtlMs the list is read once, as before", async () => {
    const f = toolsFile("off.txt");
    const r = await startRouter({ upstreams: [fake("fk", { env: { FAKE_TOOLS_FILE: f } })] });
    await r.names();
    fs.writeFileSync(f, "late\n");
    await sleep(400);
    for (let i = 0; i < 3; i++) assert.ok(!(await r.names()).includes("late"));
    r.stop();
  });

  test("after the TTL a stale list is served at once and the refresh lands in the background", async () => {
    const f = toolsFile("ttl.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 300, env: { FAKE_TOOLS_FILE: f } })] });
    assert.ok(!(await r.names()).includes("late"));
    fs.writeFileSync(f, "late\n");
    assert.ok(!(await r.names()).includes("late"), "inside the TTL nothing is re-read");
    await sleep(350);
    const first = await r.names();
    assert.ok(!first.includes("late"), "the call that finds the list stale is still served the old one");
    await r.until((n) => n.includes("late"));
    assert.match(r.log(), /tool list of fk changed/);
    r.stop();
  });

  test("a slow refresh never delays a call", async () => {
    const f = toolsFile("slow.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 200, env: { FAKE_TOOLS_FILE: f, FAKE_LIST_DELAY: "700" } })] });
    await r.names();
    fs.writeFileSync(f, "late\n");
    await sleep(250);
    const t0 = Date.now();
    await r.names();
    const call = await r.rpc("tools/call", { name: "echo", arguments: { text: "x" } });
    assert.ok(Date.now() - t0 < 400, `served from cache, took ${Date.now() - t0} ms`);
    assert.equal(call.result.content[0].text, "x");
    await r.until((n) => n.includes("late"));
    r.stop();
  });

  test("a failed refresh keeps the old list and a later one recovers", async () => {
    const f = toolsFile("fail.txt");
    const bad = path.join(TMP, "fail-flag.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 250, env: { FAKE_TOOLS_FILE: f, FAKE_LIST_FAIL_FILE: bad } })] });
    const before = await r.names();
    fs.writeFileSync(f, "late\n");
    fs.writeFileSync(bad, "x");
    await sleep(300);
    await r.names();
    await sleep(300);
    assert.match(r.log(), /tool list refresh failed for fk \(keeping the old list\)/);
    assert.deepEqual(await r.names(), before, "old list still served");
    fs.rmSync(bad);
    await r.until((n) => n.includes("late"));
    r.stop();
  });

  test("tools removed upstream disappear and the sanitize pass still runs", async () => {
    const f = toolsFile("san.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 200, env: { FAKE_TOOLS_FILE: f } })] });
    await r.names();
    fs.writeFileSync(f, "echo\n");
    await sleep(250);
    await r.names();
    await sleep(500);
    const n = await r.names();
    assert.equal(n.filter((x) => x === "echo").length, 1, "a duplicate tool name from the refreshed list is dropped like at first load");
    r.stop();
  });

  test("a tools/list_changed notification from the child refreshes at once", async () => {
    const f = toolsFile("notify.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 600000, env: { FAKE_TOOLS_FILE: f, FAKE_LIST_CHANGED: "1" } })] });
    assert.ok(!(await r.names()).includes("late"));
    fs.writeFileSync(f, "late\n");
    await sleep(100);
    assert.ok(!(await r.names()).includes("late"), "the TTL is long, so nothing refreshed yet");
    await r.rpc("tools/call", { name: "notify", arguments: {} });
    await r.until((n) => n.includes("late"), 3000);
    r.stop();
  });

  test("notifications are ignored when no TTL is configured", async () => {
    const f = toolsFile("notify-off.txt");
    const r = await startRouter({ upstreams: [fake("fk", { env: { FAKE_TOOLS_FILE: f, FAKE_LIST_CHANGED: "1" } })] });
    await r.names();
    fs.writeFileSync(f, "late\n");
    await r.rpc("tools/call", { name: "notify", arguments: {} });
    await sleep(500);
    assert.ok(!(await r.names()).includes("late"));
    r.stop();
  });

  test("an idle-killed child is never respawned just to refresh", async () => {
    const f = toolsFile("idle.txt");
    const r = await startRouter({ idleMs: 250, upstreams: [fake("fk", { toolsTtlMs: 200, env: { FAKE_TOOLS_FILE: f } })] });
    await r.names();
    await sleep(900);
    assert.match(r.log(), /idle-kill fk a/);
    const spawns = () => (r.log().match(/\bspawn\b/g) ?? []).length;
    const before = spawns();
    fs.writeFileSync(f, "late\n");
    for (let i = 0; i < 4; i++) { assert.ok(!(await r.names()).includes("late")); await sleep(150); }
    assert.equal(spawns(), before, "listing did not start a process");
    await r.rpc("tools/call", { name: "echo", arguments: { text: "wake" } });
    await r.until((n) => n.includes("late"));
    r.stop();
  });

  test("removing the account that refreshes the lists hands the refresh to a surviving one", async () => {
    const f = toolsFile("moved.txt");
    // No profileEnv: the surviving account's spawn spec stays identical, so only the removed account differs.
    const r = await startRouter({ upstreams: [fake("fk", { profileEnv: undefined, toolsTtlMs: 300, env: { FAKE_TOOLS_FILE: f } })] });
    await r.names();
    const cfg = JSON.parse(fs.readFileSync(r.file, "utf8"));
    cfg.upstreams[0].accounts = ["b"]; cfg.upstreams[0].defaultAccount = "b";
    fs.writeFileSync(r.file, JSON.stringify(cfg));
    r.proc.kill("SIGHUP");
    for (const t0 = Date.now(); !/cached \d+ tools from fk b/.test(r.log()); await sleep(50)) if (Date.now() - t0 > 5000) throw new Error("reload did not reload the lists\n" + r.log());
    fs.writeFileSync(f, "late\n");
    await r.until((n) => n.includes("late"));
    r.stop();
  });

  test("a reused live child is not idle-killed or closed while a reload reads its lists", async () => {
    const f = toolsFile("reuse.txt");
    const r = await startRouter({ idleMs: 400, upstreams: [fake("fk", { env: { FAKE_TOOLS_FILE: f, FAKE_LIST_DELAY: "1000" } })] });
    await r.names();
    const cfg = JSON.parse(fs.readFileSync(r.file, "utf8"));
    cfg.upstreams[0].accounts = { a: {}, b: { env: { CHANGED: "1" } } }; // b is replaced, so the lists are re-read through the kept child a
    fs.writeFileSync(r.file, JSON.stringify(cfg));
    r.proc.kill("SIGHUP");
    for (const t0 = Date.now(); !(r.log().includes("reload (SIGHUP)") && /cached \d+ tools from fk/.test(r.log().split("reload (SIGHUP)").pop())); await sleep(50)) if (Date.now() - t0 > 8000) throw new Error("no reload load\n" + r.log());
    const after = r.log().split("reload (SIGHUP)").pop();
    assert.ok(!/base load failed fk a/.test(after), after);
    r.stop();
  });

  test("a list_changed from another account is ignored", async () => {
    const f = toolsFile("other.txt");
    const r = await startRouter({ upstreams: [fake("fk", { toolsTtlMs: 600000, env: { FAKE_TOOLS_FILE: f, FAKE_LIST_CHANGED: "1" } })] });
    await r.names();
    fs.writeFileSync(f, "late\n");
    await r.rpc("tools/call", { name: "notify", arguments: { account: "b" } });
    await sleep(500);
    assert.ok(!(await r.names()).includes("late"), "account b is not the refresh account");
    await r.rpc("tools/call", { name: "notify", arguments: {} });
    await r.until((n) => n.includes("late"), 3000);
    r.stop();
  });
});
