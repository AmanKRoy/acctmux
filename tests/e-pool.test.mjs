import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Deep-review fixes E13..E15, E21..E25, E39: pool state races, breaker/rate-limit reload reconciliation, usage lookups.
// The first half runs in this process against a temp config (the runtime reads ACCTMUX_CONFIG at import).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-epool-"));
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], prefix: "always", ...extra });
const mkCfg = (up = {}) => ({ port: 1, sdkRoot: SDK_ROOT, upstreams: [fake("up", { accounts: { a: { env: { K: "1" } }, b: {} }, ...up })] });
const CFG = path.join(TMP, "config.json");
const writeCfg = (c) => { fs.writeFileSync(CFG, JSON.stringify(c)); fs.chmodSync(CFG, 0o600); };
writeCfg(mkCfg());
process.env.ACCTMUX_CONFIG = CFG;
process.env.HOME = TMP;

const rt = await import("../lib/runtime.mjs");
const rl = await import("../lib/reloader.mjs");
const { loadPools, loadUsage, callPool, fetchUsage, usageSig } = await import("../lib/pool.mjs");
const { breakerOf } = await import("../lib/breaker.mjs");
const { createRateLimiter } = await import("../lib/ratelimit.mjs");

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

const ok = (text) => ({ content: [{ type: "text", text }] });
const quota = { isError: true, content: [{ type: "text", text: "quota exceeded" }] };
const upstream = (pools, extra = {}) => ({ name: "up", accounts: ["a", "b"], defaultAccount: "a", policy: {}, pools, ...extra });
const mk = (pool = {}, extra = {}) => {
  const u = upstream({ p: { members: ["a", "b"], failoverMatch: "quota", tools: ["echo"], ...pool } }, extra);
  return { u, pools: loadPools(u), cool: new Map(), usage: new Map(), usageTry: new Map(), failures: new Map(), authBroken: new Map() };
};
const call = (forward, s, name = "p", extra = {}) => callPool({ forward, failTtlMs: 1000 }, s, s.pools.get(name), { name: "echo" }, {}, extra);

describe("late results of a retired account (E13)", () => {
  test("a quota error that arrives after the account was replaced does not cool the replacement", async () => {
    const s = mk({ members: ["a"] });
    const out = await call(async () => { await rl.resetAccount(s, "a"); return { upstream: true, result: quota }; }, s);
    assert.equal(out.isError, true);
    assert.equal(s.cool.size, 0, "the replacement credentials start clean");
  });

  test("a late success does not count against the replacement's usage reading", async () => {
    const usage = { url: "http://127.0.0.1:9/u", keyFile: "/k/{account}", used: "u", limit: "l", cost: 5 };
    const s = mk({ members: ["a"], usage });
    const sig = usageSig(s.pools.get("p").usage, "a");
    const reading = { used: 1, limit: 100, at: Date.now(), sig };
    s.usage.set("a", new Map([[sig, reading]]));
    await call(async () => { rl.resetAccount(s, "a"); s.usage.set("a", new Map([[sig, reading]])); return { upstream: true, result: ok("x") }; }, s);
    assert.equal(reading.used, 1);
  });

  test("resetAccount bumps the account's incarnation, not its neighbours'", () => {
    const s = mk();
    rl.resetAccount(s, "a"); rl.resetAccount(s, "a"); rl.resetAccount(s, "b");
    assert.deepEqual([s.gens.get("a"), s.gens.get("b")], [2, 1]);
  });
});

describe("a replaced half-open probe (E14)", () => {
  test("the old probe's late quota error does not reopen a member the replacement recovered", async () => {
    const s = mk({ members: ["a"] });
    s.cool.set("a", { until: Date.now() - 1000, probing: false });
    let finish;
    const old = call(() => new Promise((r) => { finish = r; }), s);
    await Promise.resolve();
    s.cool.get("a").probeAt -= 400000; // declared lost: a replacement probe takes over
    await call(async () => ({ upstream: true, result: ok("fine") }), s);
    assert.equal(s.cool.size, 0, "the replacement recovered the member");
    finish({ upstream: true, result: quota });
    await old;
    assert.equal(s.cool.size, 0, "the stale probe's verdict is ignored");
  });

  test("a replaced probe's quota error leaves the replacement's cooldown record alone", async () => {
    const s = mk({ members: ["a"] });
    s.cool.set("a", { until: Date.now() - 1000, probing: false });
    let finish;
    const old = call(() => new Promise((r) => { finish = r; }), s);
    await Promise.resolve();
    s.cool.get("a").probeAt -= 400000;
    let release;
    const replacement = call(() => new Promise((r) => { release = r; }), s);
    await Promise.resolve();
    const rec = s.cool.get("a"), until = rec.until;
    finish({ upstream: true, result: quota });
    await old;
    assert.equal(s.cool.get("a"), rec);
    assert.equal(rec.until, until);
    assert.equal(rec.probing, true, "the live probe still owns the slot");
    release({ upstream: true, result: ok("fine") });
    await replacement;
    assert.equal(s.cool.size, 0);
  });
});

describe("a pool removed during its final attempt (E15)", () => {
  test("the executed call's own result is returned (a retry error would invite repeating its side effects) and no state is written", async () => {
    const s = mk({ members: ["a"] });
    const out = await call(async () => { s.pools = new Map(); return { upstream: true, result: ok("done") }; }, s); // a reload removed the pool mid-call
    assert.equal(out.content[0].text, "done");
  });

  test("a failover that would need the next member reports the reload instead", async () => {
    const s = mk();
    const out = await call(async () => { s.pools = new Map(); return { upstream: true, result: quota }; }, s);
    assert.match(out.content[0].text, /changed by a config reload/);
  });
});

describe("breaker reconciles on reload (E21)", () => {
  test("off and on again with no call in between starts from a closed breaker", async () => {
    writeCfg(mkCfg({ breaker: { failures: 1, cooldownMs: 30000 } }));
    assert.ok((await rl.reloadConfig("test")).ok);
    const s = rt.state.get("up");
    breakerOf(s).failure("a", false, "boom");
    assert.ok(breakerOf(s).peek("a"), "open");
    writeCfg(mkCfg());
    assert.ok((await rl.reloadConfig("test")).ok);
    writeCfg(mkCfg({ breaker: { failures: 1, cooldownMs: 30000 } }));
    assert.ok((await rl.reloadConfig("test")).ok);
    assert.equal(breakerOf(s).peek("a"), null);
  });
});

describe("rate limit restore (E23)", () => {
  test("removing a limit and restoring it starts from a full bucket", () => {
    let rl1 = { perMinute: 1 };
    const t = 0;
    const lim = createRateLimiter(() => rl1, { now: () => t });
    assert.equal(lim.take("u", "a", "echo").ok, true);
    assert.equal(lim.take("u", "a", "echo").ok, false);
    rl1 = undefined;
    assert.equal(lim.take("u", "a", "echo").ok, true, "off");
    rl1 = { perMinute: 1 };
    assert.equal(lim.take("u", "a", "echo").ok, true, "back on: the spent token is not resurrected");
  });

  test("a removed per-tool or per-account limit forgets its bucket", () => {
    let cfg = { perMinute: 1, tools: { echo: { perMinute: 1 } } };
    const lim = createRateLimiter(() => cfg, { now: () => 0 });
    assert.equal(lim.take("u", "a", "echo").ok, true);
    cfg = { perMinute: 1 }; // tool limit removed
    assert.equal(lim.take("u", "a", "other").ok, false, "account bucket kept its spend");
    cfg = { accounts: {} }; // account limit removed
    assert.equal(lim.take("u", "a", "echo").ok, true);
    cfg = { perMinute: 1, tools: { echo: { perMinute: 1 } } };
    assert.equal(lim.take("u", "a", "echo").ok, true, "both buckets start full again");
  });
});

describe("JSON-RPC error answers end a failure streak (E22)", () => {
  test("timeout, JSON-RPC error, timeout does not open a breaker of 2", async () => {
    const { withBreaker } = await import("../lib/breaker.mjs");
    const s = { u: { name: "u", accounts: ["a"], breaker: { failures: 2, cooldownMs: 30000 } } };
    const run = withBreaker(async (_s, _a, t) => { if (t.name === "ok") return { upstream: true, result: {} }; throw Object.assign(new Error(t.name), { code: t.code }); });
    const go = (name, code) => run(s, "a", { name, code }, {}, {}).catch((e) => e);
    await go("t", "REQUEST_TIMEOUT");
    await go("rpc", -32603);
    await go("t", "REQUEST_TIMEOUT");
    const out = await go("ok");
    assert.equal(out.upstream, true, "still closed");
    assert.equal(out.breaker, undefined);
  });
});

describe("usage lookups (E24, E25, E39)", () => {
  const usageCfg = (url) => ({ url, keyFile: path.join(TMP, "{account}.key"), used: "u", limit: "l" });
  const pool2 = (urlA, urlB) => {
    const u = upstream({
      pa: { members: ["a"], failoverMatch: "quota", tools: ["echo"], usage: usageCfg(urlA) },
      pb: { members: ["a"], failoverMatch: "quota", tools: ["echo"], usage: usageCfg(urlB) },
    });
    return { u, pools: loadPools(u), cool: new Map(), usage: new Map(), usageTry: new Map(), failures: new Map() };
  };
  const serve = async (handler) => {
    const http = await import("node:http");
    const srv = http.createServer(handler);
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    return { srv, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(r); }) };
  };

  test("one pool's failing lookup does not suppress another pool's lookup of the same member", async () => {
    fs.writeFileSync(path.join(TMP, "a.key"), "k\n", { mode: 0o600 });
    const hits = [];
    const sv = await serve((req, res) => { hits.push(req.url); if (req.url === "/bad") return res.writeHead(503).end(); res.end(JSON.stringify({ u: 1, l: 10 })); });
    try {
      const s = pool2(sv.url + "/bad", sv.url + "/good");
      await fetchUsage(s, s.pools.get("pa"), "a");
      const { refreshUsage } = await import("../lib/pool.mjs");
      await refreshUsage(s, s.pools.get("pb"));
      assert.deepEqual(hits, ["/bad", "/good"], "b's lookup was not skipped by a's failure");
    } finally { await sv.close(); }
  });

  test("alternating pools each keep a fresh reading of the shared member", async () => {
    fs.writeFileSync(path.join(TMP, "a.key"), "k\n", { mode: 0o600 });
    const hits = [];
    const sv = await serve((req, res) => { hits.push(req.url); res.end(JSON.stringify({ u: 1, l: 10 })); });
    try {
      const s = pool2(sv.url + "/x", sv.url + "/y");
      const { refreshUsage } = await import("../lib/pool.mjs");
      for (const n of ["pa", "pb", "pa", "pb"]) await refreshUsage(s, s.pools.get(n));
      assert.deepEqual(hits, ["/x", "/y"], "no refetch while both readings are fresh");
    } finally { await sv.close(); }
  });

  test("a key containing replacement sequences is sent verbatim", async () => {
    const key = "qa-$&-$1-$`-$'-$$-end";
    fs.writeFileSync(path.join(TMP, "a.key"), key + "\n", { mode: 0o600 });
    let seen;
    const sv = await serve((req, res) => { seen = req.headers.authorization; res.end(JSON.stringify({ u: 1, l: 10 })); });
    try {
      const s = pool2(sv.url + "/x", sv.url + "/y");
      await fetchUsage(s, s.pools.get("pa"), "a");
      assert.equal(seen, `Bearer ${key}`);
    } finally { await sv.close(); }
  });

  test("usage.url must be a complete http(s) URL with a host", () => {
    const bad = (url) => { const errs = []; loadUsage({ url, keyFile: "/k", used: "u", limit: "l" }, "pool p", (m) => { errs.push(m); throw new Error(m); }); return errs; };
    for (const url of ["https://", "http://", "ftp://x/y", "https", 42]) assert.throws(() => bad(url), /usage\.url/, String(url));
    assert.ok(loadUsage({ url: "https://api.example.com/usage", keyFile: "/k", used: "u", limit: "l" }, "pool p", () => { throw new Error("no"); }));
  });
});
