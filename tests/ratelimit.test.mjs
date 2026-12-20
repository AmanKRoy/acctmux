import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-test-"));
const running = [];

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const fake = (name, extra = {}) => ({
  name,
  command: process.execPath,
  args: [FAKE],
  envPass: "^(PATH|HOME)$",
  profileEnv: "FAKE_PROFILE",
  defaultAccount: "a",
  accounts: ["a", "b"],
  ...extra,
});

// The SDK answers with a JSON body or one SSE event, depending on the protocol era; both carry one message.
const parseMessage = (text) => {
  const line = text.split("\n").find((l) => l.startsWith("data:"));
  return JSON.parse(line ? line.slice(5) : text);
};

async function startRouter(config, { expectReady = true, token, headers = {}, env = {}, configMode = 0o600 } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, ...config }));
  fs.chmodSync(file, configMode);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const exited = Promise.race([
    new Promise((r) => proc.on("exit", (code) => r(code))),
    new Promise((_, rej) => setTimeout(() => rej(new Error("router did not exit")), 8000).unref()),
  ]);
  exited.catch(() => {});
  running.push(proc);
  const t0 = Date.now();
  const want = (config.tcp === false ? 0 : 1) + (config.socket ? 1 : 0);
  const ready = () => (log.match(/router listening/g) ?? []).length >= want;
  while (expectReady && !ready()) {
    if (proc.exitCode !== null) throw new Error("router exited early: " + log);
    if (Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await new Promise((r) => setTimeout(r, 25));
  }
  const url = `http://[::1]:${port}/mcp`;
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    return parseMessage(await r.text());
  };
  const call = async (name, args = {}) => {
    const body = await rpc("tools/call", { name, arguments: args });
    return body;
  };
  const who = async (name, args = {}) => JSON.parse((await call(name, args)).result.content[0].text);
  return { port, url, proc, exited, rpc, call, who, log: () => log, tools: async () => (await rpc("tools/list")).result.tools };
}

after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });


import { createRateLimiter, checkRateLimit, limitMessage } from "../lib/ratelimit.mjs";

const tool = (r) => r.result.content[0].text;
const clock = () => { const c = { t: 1_000_000, now: () => c.t, adv: (ms) => { c.t += ms; } }; return c; };
const lim = (rateLimit, c = clock(), opts = {}) => ({ c, l: createRateLimiter([{ name: "up", rateLimit }], { now: c.now, ...opts }) });

describe("rate limit unit", () => {
  test("a burst is allowed, then calls are refused with a retry-after, and tokens refill", () => {
    const { c, l } = lim({ perMinute: 60, burst: 3 });
    for (let i = 0; i < 3; i++) assert.equal(l.take("up", "a", "t").ok, true);
    const d = l.take("up", "a", "t");
    assert.equal(d.ok, false);
    assert.equal(d.retryAfterSec, 1);
    assert.match(limitMessage(d), /Retry after 1 second\./);
    c.adv(1000);
    assert.equal(l.take("up", "a", "t").ok, true);
    assert.equal(l.take("up", "a", "t").ok, false);
  });

  test("retry-after reflects the refill rate", () => {
    const { l } = lim({ perMinute: 2, burst: 1 });
    l.take("up", "a", "t");
    assert.equal(l.take("up", "a", "t").retryAfterSec, 30);
  });

  test("accounts have separate buckets and per-account overrides", () => {
    const { l } = lim({ perMinute: 60, burst: 1, accounts: { b: { perMinute: 60, burst: 2 } } });
    assert.equal(l.take("up", "a", "t").ok, true);
    assert.equal(l.take("up", "a", "t").ok, false);
    assert.equal(l.take("up", "b", "t").ok, true);
    assert.equal(l.take("up", "b", "t").ok, true);
    assert.equal(l.take("up", "b", "t").ok, false);
  });

  test("per-tool buckets add to the account bucket and a refusal spends nothing", () => {
    const { l } = lim({ perMinute: 60, burst: 10, tools: { send: { perMinute: 60, burst: 1 } } });
    assert.equal(l.take("up", "a", "send").ok, true);
    const d = l.take("up", "a", "send");
    assert.equal(d.ok, false);
    assert.match(d.scope, /tool "send"/);
    for (let i = 0; i < 9; i++) assert.equal(l.take("up", "a", "other").ok, true, "other tools use only the account bucket (9 left)");
    assert.equal(l.take("up", "a", "other").ok, false);
  });

  test("upstreams without rateLimit are unlimited", () => {
    const l = createRateLimiter([{ name: "up" }, { name: "x", rateLimit: { perMinute: 1 } }]);
    for (let i = 0; i < 50; i++) assert.equal(l.take("up", "a", "t").ok, true);
  });

  test("the bucket table is bounded", () => {
    const { l } = lim({ perMinute: 1, burst: 1 }, clock(), { maxBuckets: 10 });
    for (let i = 0; i < 100; i++) l.take("up", "acct" + i, "t");
    assert.ok(l.size() <= 10, String(l.size()));
  });

  test("an account named like an Object.prototype key gets the upstream default", () => {
    const { l } = lim({ perMinute: 60, burst: 1 });
    for (const a of ["constructor", "__proto__", "toString"]) { assert.equal(l.take("up", a, "t").ok, true); assert.equal(l.take("up", a, "t").ok, false); }
    const { l: l2 } = lim({ accounts: { b: { perMinute: 60, burst: 1 } } });
    assert.equal(l2.take("up", "constructor", "t").ok, true, "no upstream-wide limit, so unlimited");
  });

  test("eviction is least-recently-used", () => {
    const c = clock();
    const { l } = lim({ perMinute: 0.001, burst: 1 }, c, { maxBuckets: 3 });
    for (const a of ["a", "b", "c"]) l.take("up", a, "t");
    assert.equal(l.take("up", "a", "t").ok, false); // touches a: b is now the oldest
    l.take("up", "d", "t"); // evicts b
    assert.equal(l.take("up", "b", "t").ok, true, "b was evicted, so it starts full");
    assert.equal(l.take("up", "a", "t").ok, false, "a survived");
  });

  test("the default clock is monotonic (performance.now)", () => {
    const l = createRateLimiter([{ name: "up", rateLimit: { perMinute: 60, burst: 1 } }]);
    assert.equal(l.take("up", "a", "t").ok, true);
    assert.equal(l.take("up", "a", "t").ok, false);
  });

  test("config check ties accounts and tools to names", () => {
    const run = (v, ctx) => { const e = [], w = []; checkRateLimit(v, (m) => e.push(m), { ...ctx, warn: (m) => w.push(m) }); return { e, w }; };
    const base = { upstream: "up", accounts: ["a", "b"], pools: ["p"], dynamic: false };
    assert.deepEqual(run({ accounts: { a: { perMinute: 1 } } }, base).e, []);
    assert.ok(run({ accounts: { p: { perMinute: 1 } } }, base).e[0].includes("pool name"));
    assert.ok(run({ accounts: { zz: { perMinute: 1 } } }, base).e[0].includes("not an account"));
    const dyn = run({ accounts: { zz: { perMinute: 1 } } }, { ...base, dynamic: true });
    assert.deepEqual(dyn.e, []); assert.equal(dyn.w.length, 1);
    assert.equal(run({ perMinute: 1, tools: { up__send: { perMinute: 1 } } }, base).w.length, 1);
    assert.equal(run({ perMinute: 1, tools: { send: { perMinute: 1 } } }, base).w.length, 0);
  });

  test("config check", () => {
    const errs = (v) => { const e = []; checkRateLimit(v, (m) => e.push(m)); return e; };
    assert.deepEqual(errs(undefined), []);
    assert.deepEqual(errs({ perMinute: 5, burst: 2, tools: { t: { perMinute: 1 } } }), []);
    assert.ok(errs({ perMinute: 0 }).some((m) => m.includes("perMinute")));
    assert.ok(errs({ perMinute: 5, burst: 0.5 }).some((m) => m.includes("burst")));
    assert.ok(errs({ burst: 5 }).some((m) => m.includes("perMinute")));
    assert.ok(errs({}).some((m) => m.includes("sets no limit")));
    assert.ok(errs({ perMinute: 5, tools: { t: {} } }).some((m) => m.includes("rateLimit.tools.t.perMinute")));
    assert.ok(errs({ perMinute: 5, accounts: [] }).some((m) => m.includes("accounts")));
    assert.ok(errs({ perMinut: 5 }).some((m) => m.includes("unknown key")));
  });

  test("config check keeps numbers finite and within bounds", () => {
    const errs = (v) => { const e = []; checkRateLimit(v, (m) => e.push(m)); return e; };
    assert.deepEqual(errs({ perMinute: 1e9, burst: 1e9 }), []);
    assert.deepEqual(errs({ perMinute: 0.001, burst: 1 }), []);
    assert.ok(errs({ perMinute: 1e300 }).some((m) => m.includes("perMinute")));
    assert.ok(errs({ perMinute: 1e-320 }).some((m) => m.includes("perMinute")));
    assert.ok(errs({ perMinute: 5, burst: 1e300 }).some((m) => m.includes("burst")));
    assert.ok(errs({ perMinute: 5, tools: { t: { perMinute: Infinity } } }).some((m) => m.includes("rateLimit.tools.t.perMinute")));
  });
});

describe("rate limit integration", () => {
  test("calls over the limit return an MCP error with retry-after and never reach the upstream", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { rateLimit: { perMinute: 1, burst: 2 } })] });
    assert.equal((await r.who("whoami", { account: "a" })).calls, 1);
    assert.equal((await r.who("whoami", { account: "a" })).calls, 2);
    const third = (await r.call("whoami", { account: "a" })).result;
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /Rate limit exceeded for fk\/a.*Retry after \d+ seconds?\./);
    // account b has its own bucket, and the child of a only ever saw two calls
    assert.equal((await r.who("whoami", { account: "b" })).calls, 1);
  });

  test("a per-tool bucket limits that tool", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { rateLimit: { perMinute: 1, burst: 1, tools: { echo: { perMinute: 1, burst: 1 } } } })] });
    assert.equal(tool(await r.call("echo", { text: "x" })), "x");
    assert.equal((await r.call("echo", { text: "x" })).result.isError, true);
  });

  test("a client cannot change its bucket with headers", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { rateLimit: { perMinute: 1, burst: 1 } })] });
    assert.equal((await r.call("echo", { text: "1" })).result.isError, undefined);
    const rpc = await fetch(r.url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-For": "9.9.9.9", "Mcp-Session-Id": "other", "X-Client-Id": "fresh" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "echo", arguments: { text: "2" } } }) });
    assert.equal(parseMessage(await rpc.text()).result.isError, true);
  });

  test("a pool limits per member: a limited member hands the call to the next, all limited gives an error", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { accounts: ["a", "b"], rateLimit: { perMinute: 1, burst: 1 }, pools: { p: { members: ["a", "b"], failoverMatch: "never-matches", tools: ["whoami"] } } })] });
    const first = await r.who("whoami", { account: "p" });
    const second = await r.who("whoami", { account: "p" });
    assert.equal(first.calls, 1);
    assert.equal(second.calls, 1, "the other member served the second call");
    assert.notEqual(first.pid, second.pid);
    const third = (await r.call("whoami", { account: "p" })).result;
    assert.equal(third.isError, true);
    assert.match(third.content[0].text, /Rate limit exceeded/);
  });

  test("a bad rateLimit stops the router with a config error", async () => {
    const r = await startRouter({ upstreams: [fake("fk", { rateLimit: { perMinute: -1 } })] }, { expectReady: false });
    assert.equal(await r.exited, 1);
    assert.match(r.log(), /rateLimit\.perMinute must be a positive number/);
  });

  test("rate limited calls appear in the audit log as rate_limited", async () => {
    const f = path.join(fs.mkdtempSync(path.join(TMP, "rl-")), "a.jsonl");
    const r = await startRouter({ audit: { file: f }, upstreams: [fake("fk", { rateLimit: { perMinute: 1, burst: 1 } })] });
    await r.call("echo", { text: "1" });
    await r.call("echo", { text: "2" });
    const lines = await (async () => { for (let i = 0; i < 100; i++) { try { const l = fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)); if (l.length >= 2) return l; } catch { /* not yet */ } await new Promise((x) => setTimeout(x, 20)); } throw new Error("no audit"); })();
    assert.deepEqual(lines.map((l) => l.outcome), ["ok", "rate_limited"]);
  });
});
