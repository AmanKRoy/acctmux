import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Breaker, loadBreaker, isUpstreamFailure, withBreaker, breakerOf, PROBE_GRACE_MS } from "../lib/breaker.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-breaker-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], ...extra });

async function startRouter(config, { expectReady = true, env = {} } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, ...config }));
  fs.chmodSync(file, 0o600);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file, ...env }, stdio: ["ignore", "ignore", "pipe"] });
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
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  const text = async (name, args) => (await call(name, args)).content[0].text;
  return { proc, exited, rpc, call, text, log: () => log, stop: () => proc.kill("SIGKILL") };
}

describe("Breaker (unit)", () => {
  const mk = (failures = 3, cooldownMs = 1000) => { const clock = { t: 1000 }; const b = new Breaker({ failures, cooldownMs }, () => clock.t); return { b, clock }; };

  test("opens after N consecutive failures and then fails fast", () => {
    const { b } = mk();
    for (let i = 0; i < 2; i++) { assert.ok(b.admit("a").ok); b.failure("a", false, "boom"); }
    assert.ok(b.admit("a").ok, "two failures are below the threshold");
    b.failure("a", false, "boom");
    const gate = b.admit("a");
    assert.equal(gate.ok, false);
    assert.equal(gate.last, "boom");
    assert.ok(b.peek("a"));
  });

  test("a success in between resets the count", () => {
    const { b } = mk();
    b.failure("a", false); b.failure("a", false); b.success("a");
    b.failure("a", false); b.failure("a", false);
    assert.ok(b.admit("a").ok);
  });

  test("a stale in-flight success cannot close an open or half-open breaker", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    b.success("a", false);
    assert.equal(b.admit("a").ok, false, "still open");
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    b.success("a", false);
    assert.equal(b.admit("a").ok, false, "half-open with a probe running: a non-probe success does not close it");
    b.success("a", true);
    assert.deepEqual(b.admit("a"), { ok: true, probe: false });
  });

  test("a straggler failure does not free the probe slot", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    b.failure("a", false, "late");
    assert.equal(b.admit("a").ok, false, "the probe is still the only call allowed");
  });

  test("clean entries are dropped and removed accounts pruned", () => {
    const { b } = mk(3);
    b.failure("a", false); b.failure("gone", false);
    b.success("a", false);
    assert.deepEqual([...b.keys.keys()], ["gone"]);
    b.prune(["a", "b"]);
    assert.equal(b.keys.size, 0);
    assert.ok(b.admit("zz").ok);
    assert.equal(b.keys.size, 0, "admit does not create entries");
  });

  test("keys are independent", () => {
    const { b } = mk(1);
    b.failure("a", false);
    assert.equal(b.admit("a").ok, false);
    assert.ok(b.admit("b").ok);
  });

  test("after the cooldown exactly one probe goes through", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    clock.t += 999;
    assert.equal(b.admit("a").ok, false);
    clock.t += 1;
    assert.equal(b.peek("a"), null, "a half-open breaker accepts the probe, so a pool may pick it");
    const probe = b.admit("a");
    assert.deepEqual([probe.ok, probe.probe], [true, true]);
    const second = b.admit("a");
    assert.equal(second.ok, false);
    assert.equal(second.probing, true);
    assert.ok(b.peek("a")?.probing, "a pool skips the member while the probe runs");
  });

  test("a failed probe reopens for another cooldown, a good one closes", () => {
    const { b, clock } = mk(3);
    for (let i = 0; i < 3; i++) b.failure("a", false);
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    b.failure("a", true);
    assert.equal(b.admit("a").ok, false, "one failed probe is enough to reopen");
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    b.success("a", true);
    for (let i = 0; i < 2; i++) { assert.deepEqual(b.admit("a"), { ok: true, probe: false }); b.failure("a", false); }
    assert.ok(b.admit("a").ok, "the count started again from zero");
  });

  test("a released probe frees the slot; a lost probe is replaced after a cooldown", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    b.release("a", true);
    assert.ok(b.admit("a").probe, "released without a verdict: next call may probe");
    clock.t += 1000;
    assert.ok(b.admit("a").probe, "no verdict ever came: replaced");
  });

  test("a replaced probe settling late cannot close, reopen or free the replacement probe", () => {
    for (const verdict of ["success", "failure", "release"]) {
      const { b, clock } = mk(1);
      b.failure("a", false);
      clock.t += 1000;
      const first = b.admit("a");
      clock.t += 1000;
      const second = b.admit("a");
      assert.ok(first.probe && second.probe && first.probeId !== second.probeId, verdict);
      if (verdict === "success") b.success("a", first.probeId);
      else if (verdict === "failure") b.failure("a", first.probeId, "late");
      else b.release("a", first.probeId);
      assert.equal(b.admit("a").ok, false, `${verdict}: the replacement probe still owns the slot`);
      b.success("a", second.probeId);
      assert.deepEqual(b.admit("a"), { ok: true, probe: false }, `${verdict}: the live probe closes it`);
    }
  });

  test("a replaced probe failing after its successor closed the breaker leaves no stale count", () => {
    const { b, clock } = mk(2);
    b.failure("a", false); b.failure("a", false);
    clock.t += 1000;
    const first = b.admit("a");
    b.probeLostMs = 500;
    clock.t += 1000;
    const second = b.admit("a");
    b.success("a", second.probeId);
    assert.equal(b.keys.size, 0);
    b.failure("a", first.probeId, "late");
    assert.equal(b.keys.size, 0, "a verdict of a replaced probe creates no entry");
    assert.deepEqual(b.admit("a"), { ok: true, probe: false });
  });

  test("verdicts of a forgotten incarnation (a retired child) are ignored", () => {
    const { b, clock } = mk(1);
    const gen = b.genOf("a");
    b.forget("a");
    b.failure("a", false, "late", gen);
    assert.equal(b.keys.size, 0, "a late failure does not poison the replacement");
    b.failure("a", false);
    const gen2 = b.genOf("a");
    b.success("a", false, gen);
    assert.equal(b.admit("a").ok, false, "a late success does not clear it either");
    clock.t += 1000;
    const probe = b.admit("a");
    b.forget("a");
    b.failure("a", probe.probeId, "late", gen2);
    b.release("a", probe.probeId, gen2);
    assert.equal(b.keys.size, 0);
  });

  test("a slow probe is not replaced after the cooldown, only after probeLostMs", () => {
    const { b, clock } = mk(1);
    b.probeLostMs = 5000;
    b.failure("a", false);
    clock.t += 1000;
    assert.ok(b.admit("a").probe);
    clock.t += 3000;
    assert.equal(b.admit("a").ok, false, "still within the call deadline");
    assert.ok(b.peek("a")?.probing);
    clock.t += 2000;
    assert.ok(b.admit("a").probe, "lost after the deadline");
  });

  test("breakerOf derives the lost-probe window from callTimeoutMs", () => {
    const u = { name: "u", callTimeoutMs: 1000, breaker: { failures: 1, cooldownMs: 100 } };
    const s = { u };
    assert.equal(breakerOf(s).probeLostMs, 1000 + PROBE_GRACE_MS);
    u.callTimeoutMs = 5000;
    assert.equal(breakerOf(s).probeLostMs, 5000 + PROBE_GRACE_MS, "a callTimeoutMs change applies without resetting the counts");
  });

  test("probe tokens survive a wall clock stepping backwards", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    clock.t += 1000;
    const first = b.admit("a");
    clock.t -= 1;
    b.probeLostMs = 0; // force replacement
    const second = b.admit("a");
    assert.notEqual(first.probeId, second.probeId);
    b.failure("a", first.probeId, "late");
    assert.equal(b.admit("a").ok, false, "the replacement still owns the slot");
  });

  test("a straggler failing while open does not extend the pause", () => {
    const { b, clock } = mk(1);
    b.failure("a", false);
    clock.t += 500;
    b.failure("a", false);
    clock.t += 500;
    assert.ok(b.admit("a").probe);
  });
});

describe("failure classification and wrapper (unit)", () => {
  const code = (c) => Object.assign(new Error("x"), { code: c });
  test("transport errors count, protocol answers and aborts do not", () => {
    assert.ok(isUpstreamFailure(code("REQUEST_TIMEOUT")));
    assert.ok(isUpstreamFailure(code("CONNECTION_CLOSED")));
    assert.ok(isUpstreamFailure(code("SEND_FAILED")));
    assert.ok(!isUpstreamFailure(new TypeError("x is not a function")), "router bugs are not upstream failures");
    assert.ok(!isUpstreamFailure(new Error("EPIPE")), "errors without an SDK transport code are not counted");
    assert.ok(!isUpstreamFailure(code(-32602)), "the upstream answered with a JSON-RPC error: it is alive");
    assert.ok(!isUpstreamFailure(code("NOT_CONNECTED")));
    const ac = new AbortController(); ac.abort();
    assert.ok(!isUpstreamFailure(code("CONNECTION_CLOSED"), { signal: ac.signal }), "the caller aborted");
  });

  const s = { u: { name: "u", breaker: { failures: 2, cooldownMs: 60000 } } };
  const tool = { name: "t" };
  const run = (fn, extra = {}) => withBreaker(fn)(s, "a", tool, {}, extra);

  test("router-made and non-upstream outcomes never trip it", async () => {
    delete s.breaker;
    const outs = [
      { upstream: false, started: false, result: { isError: true } },           // start failure (failTtlMs handles it)
      { upstream: false, auth: true, result: { isError: true } },               // login needed
      { upstream: true, result: { isError: true, content: [{ type: "text", text: "quota exceeded" }] } }, // quota: pool cooldown
      { upstream: false, result: { isError: true } },                           // router-made
    ];
    for (let i = 0; i < 5; i++) for (const o of outs) assert.equal((await run(async () => o)), o);
    assert.equal((await run(async () => ({ upstream: true, result: {} }))).upstream, true, "still closed");
  });

  test("thrown timeouts open it; calls then fail fast without running the upstream", async () => {
    delete s.breaker;
    let hits = 0;
    const boom = async () => { hits++; throw code("REQUEST_TIMEOUT"); };
    await assert.rejects(run(boom));
    await assert.rejects(run(boom));
    const out = await run(boom);
    assert.equal(hits, 2);
    assert.equal(out.started, false);
    assert.equal(out.breaker, true);
    assert.match(out.result.content[0].text, /circuit breaker/);
  });

  test("caller aborts do not count", async () => {
    delete s.breaker;
    const ac = new AbortController(); ac.abort();
    for (let i = 0; i < 5; i++) await assert.rejects(run(async () => { throw code("CONNECTION_CLOSED"); }, { signal: ac.signal }));
    assert.ok((await run(async () => ({ upstream: true, result: {} }))).upstream);
  });

  test("turning the breaker off drops its state, so turning it on again starts clean", () => {
    const s = { u: { name: "p", breaker: { failures: 2, cooldownMs: 1000 } } };
    const b = breakerOf(s);
    b.failure("a", false); b.failure("a", false);
    assert.equal(b.admit("a").ok, false);
    s.u = { name: "p", breaker: null };
    assert.equal(breakerOf(s), null);
    s.u = { name: "p", breaker: { failures: 2, cooldownMs: 1000 } };
    assert.equal(breakerOf(s).admit("a").ok, true, "stale openUntil must not come back");
  });

  test("an upstream without the key is passed straight through", async () => {
    const plain = { u: { name: "p" } };
    assert.equal(breakerOf(plain), null);
    assert.equal((await withBreaker(async () => ({ upstream: true }))(plain, "a", tool, {}, {})).upstream, true);
  });
});

describe("loadBreaker (config)", () => {
  const errs = (raw) => { const e = []; const out = loadBreaker(raw, (m) => e.push(m)); return { e, out }; };
  test("off by default, true gives defaults, objects merge over them", () => {
    assert.equal(errs(undefined).out, null);
    assert.equal(errs(false).out, null);
    assert.deepEqual(errs(true).out, { failures: 5, cooldownMs: 30000 });
    assert.deepEqual(errs({ failures: 2 }).out, { failures: 2, cooldownMs: 30000 });
  });
  test("bad values are reported", () => {
    assert.match(errs({ failures: 0 }).e[0], /failures must be a positive integer/);
    assert.match(errs({ cooldownMs: -1 }).e[0], /cooldownMs must be a positive number/);
    assert.match(errs({ cooldownMs: 2 ** 31 }).e[0], /cooldownMs must be a positive number of milliseconds \(whole, at most 2147483647\)/);
    assert.match(errs({ cooldownMs: 1.5 }).e[0], /cooldownMs/);
    assert.match(errs({ cooldownMs: Infinity }).e[0], /cooldownMs/);
    assert.match(errs({ failures: 1e300 }).e[0], /failures must be a positive integer/);
    assert.deepEqual(errs({ failures: 1, cooldownMs: 2 ** 31 - 1 }).e, []);
    assert.match(errs({ faliures: 3 }).e[0], /unknown key "faliures" \(did you mean "failures"\?\)/);
    assert.match(errs("yes").e[0], /must be true, false or an object/);
  });
});

describe("circuit breaker (router)", () => {
  const spawns = (r) => (r.log().match(/\bspawn\b/g) ?? []).length;

  test("crashes open it, calls fail fast without spawning, a probe closes it", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { breaker: { failures: 3, cooldownMs: 500 } })] });
    for (let i = 0; i < 3; i++) assert.equal((await r.rpc("tools/call", { name: "crash", arguments: {} })).result?.isError ?? true, true);
    const before = spawns(r);
    const t0 = Date.now();
    const blocked = await r.call("echo", { text: "hi" });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /paused by the circuit breaker/);
    assert.ok(Date.now() - t0 < 300, "fails fast");
    assert.equal(spawns(r), before, "no process was started for the refused call");
    assert.match((await r.call("echo", { text: "hi", account: "b" })).content[0].text, /^hi$/, "other accounts are unaffected");
    await sleep(600);
    assert.equal(await r.text("echo", { text: "back" }), "back");
    assert.equal(await r.text("echo", { text: "closed" }), "closed");
    r.stop();
  });

  test("without the key the same crashes change nothing (control)", async () => {
    const r = await startRouter({ upstreams: [fake("fk")] });
    for (let i = 0; i < 4; i++) await r.rpc("tools/call", { name: "crash", arguments: {} });
    assert.equal(await r.text("echo", { text: "fine" }), "fine");
    r.stop();
  });

  test("call timeouts count", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { callTimeoutMs: 150, breaker: { failures: 2, cooldownMs: 60000 } })] });
    for (let i = 0; i < 2; i++) await r.rpc("tools/call", { name: "sleep", arguments: { ms: 2000 } });
    assert.match(await r.text("echo", { text: "x" }), /circuit breaker/);
    r.stop();
  });

  test("quota errors, policy denials and logins do not trip it", async () => {
    const errFile = path.join(TMP, "quota.txt");
    fs.writeFileSync(errFile, "quota exceeded");
    const r = await startRouter({ upstreams: [fake("fk", { breaker: { failures: 2, cooldownMs: 60000 }, policy: { a: { deny: ["status"] } }, env: { FAKE_ERROR_FILE: errFile } })] }, { env: {} });
    for (let i = 0; i < 6; i++) {
      assert.match(await r.text("echo", { text: "x" }), /quota exceeded/);
      assert.match(await r.text("status", {}), /not permitted/);
      assert.match(await r.text("nosuch", {}), /Unknown tool/);
      assert.match(await r.text("echo", { text: "x", account: "zz" }), /Unknown account/);
    }
    fs.rmSync(errFile);
    assert.equal(await r.text("echo", { text: "ok" }), "ok");
    r.stop();
    const au = await startRouter({ upstreams: [fake("fk", { breaker: { failures: 2, cooldownMs: 60000 }, authRequired: { resultMatch: "Authentication Needed", message: "login {account}" }, env: { FAKE_AUTH_RESULT: "1" } })] });
    for (let i = 0; i < 5; i++) assert.match(await au.text("echo", { text: "x" }), /login a/);
    assert.doesNotMatch(au.log(), /circuit breaker/);
    assert.doesNotMatch(await au.text("echo", { text: "x" }), /circuit breaker/);
    au.stop();
  });

  test("a pool skips a member whose breaker is open", async () => {
    const pool = { members: ["a", "b"], strategy: "sticky", failoverMatch: "quota", tools: ["whoami"] };
    const r = await startRouter({ upstreams: [fake("fk", { breaker: { failures: 2, cooldownMs: 60000 }, pools: { p: pool } })] });
    const who = async () => JSON.parse(await r.text("whoami", { account: "p" })).profile ?? "a";
    assert.equal(await who(), "a");
    for (let i = 0; i < 2; i++) await r.rpc("tools/call", { name: "crash", arguments: { account: "a" } });
    assert.equal(await who(), "b");
    for (let i = 0; i < 2; i++) await r.rpc("tools/call", { name: "crash", arguments: { account: "b" } });
    assert.match(await r.text("whoami", { account: "p" }), /paused by the circuit breaker/);
    r.stop();
  });

  test("bad breaker config is refused with every problem listed", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { breaker: { failures: 0, cooldwn: 1 } })] }, { expectReady: false });
    assert.notEqual(await r.exited, 0);
    assert.match(r.log(), /failures must be a positive integer/);
    assert.match(r.log(), /unknown key "cooldwn"/);
  });
});

describe("pool and breaker", () => {
  test("a breaker refusal does not burn the quota probe slot of the member", async () => {
    const { memberState, pickMember } = await import("../lib/pool.mjs");
    const clock = { t: 10000 };
    const s = { u: { name: "u", accounts: ["a", "b"], policy: {}, breaker: { failures: 1, cooldownMs: 60000 } }, failures: new Map(), usage: new Map(), cool: new Map([["a", { until: 5000, probing: false }]]) };
    s.breaker = new Breaker(s.u.breaker, () => clock.t);
    s.breaker.failure("a", false);
    const pool = { members: ["a", "b"] };
    assert.equal(memberState(s, "a", "t", clock.t, pool, 1000)?.why, "breaker");
    const pick = pickMember(s, pool, "t", ["a", "b"], new Set(), 1000);
    assert.equal(pick.member, "b");
    assert.equal(s.cool.get("a").probing, false, "the cooldown probe of a was not claimed");
  });
});
