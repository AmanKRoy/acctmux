import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Worker lifecycle, reload, shutdown and tool-cache races. The first half runs in this process against a temp config (the
// runtime reads ACCTMUX_CONFIG at import), the second half starts routers.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-lifecycle-"));
const SCAN = path.join(TMP, "scan");
fs.mkdirSync(path.join(SCAN, "profiles", "x"), { recursive: true });
fs.mkdirSync(path.join(SCAN, "profiles", "y"), { recursive: true });
for (const d of ["x", "y"]) fs.writeFileSync(path.join(SCAN, "profiles", d, "m"), "");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = [];
const alive = (pid) => { try { process.kill(pid, 0); } catch { return false; } try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; } };
const until = async (fn, what, ms = 8000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(50)) if (await fn()) return; throw new Error(`timed out waiting for ${what}`); };

const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], prefix: "always", ...extra });
const tool = { name: "t", inputSchema: { type: "object", properties: {} } };
const mkCfg = ({ up = {}, sc = {} } = {}) => ({
  port: 1,
  sdkRoot: SDK_ROOT,
  upstreams: [
    fake("up", { accounts: { a: { env: { K: "1" } }, b: {}, c: {} }, pools: { p: { members: ["a", "b"], failoverMatch: "quota", tools: ["t"] } }, ...up }),
    fake("sc", { accounts: { root: SCAN, marker: "m", profilesDir: "profiles" }, defaultAccount: "x", ...sc }),
  ],
  clients: { c1: { tokenSha256: "0".repeat(64), upstreams: ["up"], accounts: { up: ["b"] } } },
});
const CFG = path.join(TMP, "config.json");
const writeCfg = (c) => { fs.writeFileSync(CFG, JSON.stringify(c)); fs.chmodSync(CFG, 0o600); };
writeCfg(mkCfg());
process.env.ACCTMUX_CONFIG = CFG;
process.env.HOME = TMP;

const rt = await import("../lib/runtime.mjs");
const w = await import("../lib/workers.mjs");
const rl = await import("../lib/reloader.mjs");
const tc = await import("../lib/toolcache.mjs");
const { diff } = await import("../lib/reload.mjs");
const { render } = await import("../lib/metrics.mjs");

const deadClient = { close: async () => {} };
const fakeEntry = (extra = {}) => ({ client: deadClient, timer: null, busy: 0, key: "k", ...extra });
const failures = () => Number(/acctmux_child_failures_total\{upstream="lc"\} (\d+)/.exec(render())?.[1] ?? 0);

after(async () => {
  for (const s of rt.state.values()) for (const e of s.children.values()) await w.closeEntry(e);
  for (const p of running) p.kill("SIGKILL");
  await sleep(100);
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe("worker lifecycle (in process)", () => {
  test("an in-flight start that fails after its upstream or account was removed does not respawn", async () => {
    const mk = () => { const s = rt.makeState({ ...rt.CONFIG.upstreams[0], name: "lc" }, new Map()); const e = fakeEntry({ retired: true, ready: Promise.reject(new Error("boom")) }); e.ready.catch(() => {}); return { s, e }; };
    for (const how of ["upstream", "account"]) {
      const { s, e } = mk();
      s.children.set("a", e);
      const p = w.child(s, "a");
      s.children.delete("a"); // what the reloader does when it retires the entry
      if (how === "upstream") s.removed = true; else s.u = { ...s.u, accounts: ["b"] };
      await assert.rejects(p);
      assert.equal(s.children.size, 0, `${how}: nothing was spawned`);
    }
  });

  test("concurrent waiters on one failed start count one failure", async () => {
    const s = rt.makeState({ ...rt.CONFIG.upstreams[0], name: "lc", env: { FAKE_FAIL_START: "1" } }, new Map());
    const before = failures();
    const out = await Promise.allSettled([w.child(s, "a"), w.child(s, "a"), w.child(s, "a")]);
    assert.ok(out.every((r) => r.status === "rejected"));
    assert.equal(failures() - before, 1);
  });

  test("late login output from a retired child cannot crash the router after authRequired was removed", async () => {
    const crashed = [];
    const onCrash = (e) => crashed.push(e);
    process.on("uncaughtException", onCrash);
    try {
      const u = { ...rt.CONFIG.upstreams[0], name: "lc", env: { FAKE_STDERR: "please LOGIN now" }, authRequired: { match: "LOGIN", message: "log in {account}" } };
      const s = rt.makeState(u, new Map());
      const entry = w.spawnChild(s, "a");
      s.u = { ...u, authRequired: null }; // a reload removed it before the banner arrived
      await sleep(800);
      assert.deepEqual(crashed, []);
      assert.equal(entry.authFailed, "log in a");
      await w.closeEntry(entry);
    } finally { process.off("uncaughtException", onCrash); }
  });

  test("a selector set during the prompts read is rechecked before the list is published", async () => {
    const s = rt.makeState({ ...rt.CONFIG.upstreams[0], name: "lc", selector: "account", toolsTtlMs: 1000 }, new Map());
    s.caps = { prompts: {} }; s.baseTools = [tool]; s.toolsAccount = "a";
    const entry = fakeEntry({ ready: Promise.resolve(), client: { request: async ({ method }) => {
      if (method === "tools/list") return { tools: [{ name: "t", inputSchema: { type: "object", properties: { sel: {} } } }] };
      s.u = { ...s.u, selector: "sel" }; // a reload changes the selector while prompts load
      return { prompts: [] };
    } } });
    s.children.set("a", entry);
    await assert.rejects(tc.refreshTools(s, entry), /sel/);
    assert.deepEqual(s.baseTools, [tool]);
    clearTimeout(entry.timer);
  });

  test("a selector set during the first load's prompts read is rechecked too", async () => {
    const s = rt.makeState({ ...rt.CONFIG.upstreams[0], name: "lc", selector: "account" }, new Map());
    const entry = fakeEntry({ ready: Promise.resolve(), client: { getServerCapabilities: () => ({ prompts: {} }), getServerVersion: () => undefined, getInstructions: () => undefined, request: async ({ method }) => {
      if (method === "tools/list") return { tools: [{ name: "t", inputSchema: { type: "object", properties: { sel: {} } } }] };
      s.u = { ...s.u, selector: "sel" };
      return { prompts: [] };
    } } });
    s.children.set("a", entry);
    await assert.rejects(w.loadBaseFrom(s, "a"), /sel/);
    assert.equal(s.baseTools, null);
    clearTimeout(entry.timer);
  });
});

describe("tool list cache bookkeeping (in process)", () => {
  const withState = async (name, s, fn) => { rt.state.set(name, s); try { await fn(); } finally { rt.state.delete(name); } };
  const mkS = (extra = {}) => ({ u: { name: "tc", selector: "account", toolsTtlMs: 1000, policy: {} }, baseTools: [tool], caps: {}, toolsAccount: "a", toolsAt: 0, children: new Map([["a", fakeEntry({ ready: Promise.resolve() })]]), failures: new Map(), ...extra });

  test("the first list_changed during the first refresh keeps the list dirty", async () => {
    const s = mkS();
    await withState("tc", s, async () => {
      tc.refreshStale(5000, async () => { s.toolsGen = (s.toolsGen ?? 0) + 1; s.toolsDirty = true; return false; });
      await s.refreshing;
      assert.equal(s.toolsDirty, true);
      clearTimeout(s.toolsKick);
    });
  });

  test("a refresh discarded because the child was replaced leaves the schedule alone", async () => {
    const s = mkS();
    const entry = s.children.get("a");
    entry.client = { request: async () => { s.children.delete("a"); return { tools: [tool] }; } };
    await withState("tc", s, async () => {
      tc.refreshStale(5000);
      await s.refreshing;
      assert.equal(s.toolsAt, 0, "still due");
      assert.equal(entry.timer, null, "no idle timer armed for a child that is no longer the account's");
    });
  });

  test("list_changed handlers are installed even without a TTL and honour one enabled later", () => {
    const handlers = {};
    const s = mkS({ u: { name: "tc", toolsTtlMs: undefined } });
    tc.watchToolList(s, "a", { setNotificationHandler: (m, f) => { handlers[m] = f; } });
    assert.ok(handlers["notifications/tools/list_changed"], "installed");
    handlers["notifications/tools/list_changed"]();
    assert.ok(!s.toolsDirty, "ignored while off");
    s.u = { ...s.u, toolsTtlMs: 600000 }; // a reload enabled it
    handlers["notifications/tools/list_changed"]();
    assert.equal(s.toolsDirty, true);
    clearTimeout(s.toolsKick);
  });
});

describe("reload (in process)", () => {
  test("the plan sees a scanned account whose directory vanished but whose child is live", () => {
    const accountsOf = () => [{ name: "a", env: {} }];
    const cfg = { upstreams: [fake("one", { accounts: ["a"] })] };
    const p = diff(cfg, cfg, { accountsOf, processEnv: {}, liveKey: (_u, a) => (a === "gone" ? "k" : undefined), liveAccounts: () => ["a", "gone"] });
    assert.deepEqual(p.accounts.stop, [{ upstream: "one", account: "gone" }]);
  });

  test("a reload retires the child of a scanned account that disappeared", async () => {
    const s = rt.state.get("sc");
    const e = fakeEntry();
    s.children.set("y", e);
    fs.rmSync(path.join(SCAN, "profiles", "y"), { recursive: true });
    const r = await rl.reloadConfig("test");
    assert.ok(r.ok, JSON.stringify(r.errors));
    assert.equal(s.children.has("y"), false);
    assert.equal(e.retired, true);
  });

  test("replacing an account resets its cooldown, usage and failure state but not its neighbours'", async () => {
    const s = rt.state.get("up");
    for (const m of ["a", "b"]) {
      s.cool.set(m, { until: Date.now() + 3600000, probing: false });
      s.usage.set(m, { used: 5, limit: 5, at: Date.now() });
      s.usageTry.set(m, Date.now());
      s.failures.set(m, { at: Date.now(), n: 1, err: new Error("x") });
    }
    writeCfg(mkCfg({ up: { accounts: { a: { env: { K: "2" } }, b: {}, c: {} } } }));
    const r = await rl.reloadConfig("test");
    assert.ok(r.ok, JSON.stringify(r.errors));
    for (const m of [s.cool, s.usage, s.usageTry, s.failures]) { assert.equal(m.has("a"), false); assert.equal(m.has("b"), true); }
  });

  test("a policy change that only affects a scoped client still notifies", async () => {
    const s = rt.state.get("up");
    s.baseTools = [tool];
    const saved = rt.hooks.toolsChanged;
    let n = 0;
    rt.hooks.toolsChanged = () => { n++; };
    try {
      // The main list keeps t (account a may still use it); client c1 only holds account b.
      writeCfg(mkCfg({ up: { accounts: { a: { env: { K: "2" } }, b: {}, c: {} }, policy: { b: { deny: ["t"] } } } }));
      const r = await rl.reloadConfig("test");
      assert.ok(r.ok, JSON.stringify(r.errors));
      assert.equal(n, 1);
    } finally { rt.hooks.toolsChanged = saved; }
  });
});

// ---- routers ----

async function startRouter(config, { env = {}, expectReady = true } = {}) {
  const sock = net.createServer();
  const port = await new Promise((res) => sock.listen(0, "::1", () => { const p = sock.address().port; sock.close(() => res(p)); }));
  const file = path.join(TMP, `r-${port}.json`);
  const write = (c) => { fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, ...c })); fs.chmodSync(file, 0o600); };
  write(config);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((r) => proc.on("exit", (code) => r(code)));
  running.push(proc);
  if (expectReady) await until(() => /router listening/.test(log) || proc.exitCode !== null, "router start", 10000);
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const t = await r.text();
    const line = t.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : t);
  };
  const names = async () => (await rpc("tools/list")).result.tools.map((t) => t.name);
  return { proc, exited, write, rpc, names, log: () => log };
}
const pidsOf = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map(Number);

describe("shutdown and startup failure (routers)", () => {
  test("a failed start with a SIGTERM-resistant descendant does not leave it behind when the router gives up", { skip: process.platform !== "linux" && "process groups are only used on Linux" }, async () => {
    const f = path.join(TMP, "stubborn-fail");
    const r = await startRouter({ upstreams: [fake("fk", { accounts: ["a"], env: { FAKE_FAIL_START: "1", FAKE_STUBBORN: f } })] }, { expectReady: false });
    try {
      assert.equal(await r.exited, 1);
      for (const pid of pidsOf(f)) assert.ok(!alive(pid), `descendant ${pid} survived the router`);
    } finally { for (const pid of fs.existsSync(f) ? pidsOf(f) : []) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  });

  test("shutdown also stops the group of a child that had already closed", { skip: process.platform !== "linux" && "process groups are only used on Linux" }, async () => {
    const f = path.join(TMP, "stubborn-stop");
    const r = await startRouter({ upstreams: [fake("fk", { accounts: ["a"], env: { FAKE_STUBBORN: f } })] });
    try {
      await r.names();
      await r.rpc("tools/call", { name: "fk__crash", arguments: {} }); // the child exits; its group is now only waiting for SIGKILL
      await sleep(300);
      const [pid] = pidsOf(f);
      assert.ok(alive(pid), "the descendant ignores SIGTERM");
      r.proc.kill("SIGTERM");
      assert.equal(await r.exited, 0);
      assert.ok(!alive(pid), "descendant survived shutdown");
    } finally { for (const pid of fs.existsSync(f) ? pidsOf(f) : []) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  });

  test("replacing the only upstream while its first load is still running keeps the router up", async () => {
    const bad = fake("bad", { accounts: ["a"], env: { FAKE_START_DELAY: "3000", FAKE_FAIL_AFTER: "1200" } });
    const good = fake("good", { accounts: ["a"], env: { FAKE_LIST_DELAY: "2500" } });
    const r = await startRouter({ upstreams: [bad] });
    await sleep(300);
    r.write({ upstreams: [good] });
    r.proc.kill("SIGHUP");
    await sleep(4500);
    assert.equal(r.proc.exitCode, null, "router exited: " + r.log());
    await until(async () => (await r.names()).includes("good__whoami"), "the replacement's tools", 4000);
  });
});

describe("pool call across a reload", () => {
  test("a pool replaced between two attempts is not dispatched on any more", async () => {
    const { loadPools, callPool } = await import("../lib/pool.mjs");
    const up = { name: "up", accounts: ["a", "b"], defaultAccount: "a", policy: {}, pools: { p: { members: ["a", "b"], failoverMatch: "quota", tools: ["search"] } } };
    const pool = loadPools(up).get("p");
    const s = { u: up, failures: new Map(), cool: new Map(), usage: new Map(), usageTry: new Map(), pools: new Map([["p", pool]]) };
    const seen = [];
    const forward = async (_s, member) => { seen.push(member); s.pools = new Map([["p", { ...pool }]]); return { upstream: true, result: { isError: true, content: [{ type: "text", text: "quota exceeded" }] } }; };
    const out = await callPool({ forward, failTtlMs: 1000 }, s, pool, { name: "search" }, {}, {});
    assert.equal(seen.length, 1, "the second member was not tried on the old pool");
    assert.match(out.content[0].text, /reload/);
  });
});
