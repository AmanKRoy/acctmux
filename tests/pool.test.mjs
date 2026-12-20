import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { loadUsage, loadPools, memberState, pickMember, noMemberMessage, callPool, fetchUsage, usageSig, PROBE_GRACE_MS } from "../lib/pool.mjs";

const TTL = 1000;
const upstream = (pools) => ({ name: "up", accounts: ["a", "b", "c"], defaultAccount: "a", policy: {}, pools });
const raw = { members: ["a", "b", "c"], failoverMatch: "quota", tools: ["search"] };
const pool = (extra = {}) => loadPools(upstream({ p: { ...raw, ...extra } })).get("p");
const st = () => ({ u: upstream({}), failures: new Map(), cool: new Map(), usage: new Map(), usageTry: new Map() });
const ok = (text) => ({ content: [{ type: "text", text }] });
// s.usage holds one slot per lookup signature for each account.
const put = (s, m, x) => s.usage.set(m, new Map([[x.sig, x]]));
const first = (s, m) => [...(s.usage.get(m)?.values() ?? [])][0];
const quota = { isError: true, content: [{ type: "text", text: "quota exceeded" }] };

describe("pool probe tokens", () => {
  test("probe tokens are counters: two probes started at the same clock reading do not share one", () => {
    const s = st(), p = pool();
    const realNow = Date.now, fixed = realNow();
    Date.now = () => fixed; // a clock that stalled or stepped back onto the same reading
    try {
      s.cool.set("a", { until: fixed - 1, probing: false });
      const first = pickMember(s, p, "search", ["a"], new Set(), TTL);
      s.cool.get("a").probing = false; // the first probe was declared lost
      const second = pickMember(s, p, "search", ["a"], new Set(), TTL);
      assert.ok(first.probeId && second.probeId && first.probeId !== second.probeId);
    } finally { Date.now = realNow; }
  });
});

describe("pool selection", () => {
  test("memberState reports why a member cannot take a call", () => {
    const s = st(), p = pool(), now = 10000;
    assert.equal(memberState(s, "a", "search", now, p, TTL), null);
    assert.equal(memberState(s, "zz", "search", now, p, TTL).why, "missing");
    s.u.policy = { b: { deny: ["search"] } };
    assert.equal(memberState(s, "b", "search", now, p, TTL).why, "denied");
    s.failures.set("c", { at: now - 10 });
    assert.equal(memberState(s, "c", "search", now, p, TTL).why, "failed");
    assert.equal(memberState(s, "c", "search", now + TTL, p, TTL), null, "failure expires after failTtlMs");
    s.cool.set("a", { until: now + 5, probing: false });
    assert.equal(memberState(s, "a", "search", now, p, TTL).why, "cooling");
    assert.equal(memberState(s, "a", "search", now + 6, p, TTL), null, "cooldown over means half-open, not blocked");
  });

  test("a half-open member admits exactly one probe", () => {
    const s = st(), p = pool(), now = 10000;
    s.cool.set("a", { until: now - 1, probing: false });
    const first = pickMember(s, p, "search", ["a"], new Set(), TTL);
    assert.deepEqual([first.member, first.probe], ["a", true]);
    assert.equal(pickMember(s, p, "search", ["a"], new Set(), TTL), null, "concurrent call skips the probing member");
  });

  test("a probe that never settles is declared lost after callTimeoutMs plus grace, and the member is picked again", () => {
    const s = st(), p = pool();
    s.u.callTimeoutMs = 1000;
    s.cool.set("a", { until: Date.now() - 1, probing: false });
    const first = pickMember(s, p, "search", ["a"], new Set(), TTL);
    assert.equal(first.probe, true);
    assert.equal(pickMember(s, p, "search", ["a"], new Set(), TTL), null, "probe still live");
    s.cool.get("a").probeAt -= 1000 + PROBE_GRACE_MS;
    const staleAt = s.cool.get("a").probeAt;
    const again = pickMember(s, p, "search", ["a"], new Set(), TTL);
    assert.equal(again?.member, "a", "stale probe no longer blocks the member");
    assert.ok(again.probeAt > staleAt, "a fresh probe replaced the lost one");
  });

  test("a member at or above skipAbovePct of its quota is skipped", () => {
    const s = st(), p = pool({ usage: { url: "https://x.test/u", keyFile: "/k/{account}", used: "u", limit: "l", skipAbovePct: 90 } });
    const sig = (m) => usageSig(p.usage, m), at = Date.now();
    put(s, "a", { used: 91, limit: 100, at, sig: sig("a") });
    put(s, "b", { used: 89, limit: 100, at, sig: sig("b") });
    assert.equal(memberState(s, "a", "search", Date.now(), p, TTL).why, "low");
    assert.equal(memberState(s, "b", "search", Date.now(), p, TTL), null);
  });

  test("a member with fewer credits left than minRemaining is skipped", () => {
    const s = st(), p = pool({ usage: { url: "https://x.test/u", keyFile: "/k/{account}", remaining: "r", limit: "l", minRemaining: 10, skipAbovePct: 100 } });
    const sig = (m) => usageSig(p.usage, m), at = Date.now();
    put(s, "a", { used: 995, limit: 1000, at, sig: sig("a") });
    put(s, "b", { used: 989, limit: 1000, at, sig: sig("b") });
    assert.equal(memberState(s, "a", "search", Date.now(), p, TTL).why, "low");
    assert.equal(memberState(s, "b", "search", Date.now(), p, TTL), null);
  });

  test("usage data older than two ttls, or from another usage config, never blocks a member", () => {
    const usage = { url: "https://x.test/u", keyFile: "/k/{account}", used: "u", limit: "l", skipAbovePct: 90, ttlMs: 1000 };
    const s = st(), p = pool({ usage }), now = Date.now();
    const snap = (at, sig = usageSig(p.usage, "a")) => ({ used: 99, limit: 100, at, sig });
    put(s, "a", snap(now - 1500));
    assert.equal(memberState(s, "a", "search", now, p, TTL).why, "low", "within two ttls the reading still counts");
    put(s, "a", snap(now - 2500));
    assert.equal(memberState(s, "a", "search", now, p, TTL), null, "a lookup outage must not block the member past two ttls");
    put(s, "a", snap(now, "other config"));
    assert.equal(memberState(s, "a", "search", now, p, TTL), null, "a snapshot from another lookup config is not this pool's");
    const other = pool({ usage: { ...usage, url: "https://y.test/u" } });
    put(s, "a", snap(now));
    assert.equal(memberState(s, "a", "search", now, other, TTL), null, "two pools sharing a member do not read each other's numbers");
  });

  test("noMemberMessage names the earliest recovery when every member is cooling", () => {
    const s = st(), p = pool(), now = Date.now();
    for (const [m, d] of [["a", 60000], ["b", 30000], ["c", 90000]]) s.cool.set(m, { until: now + d, probing: false });
    const msg = noMemberMessage(s, p, "search", null, TTL);
    assert.match(msg, /All members of pool "p" \(a, b, c\) are cooling down/);
    assert.match(msg, /The earliest, "b"/);
  });
});

describe("pool config validation", () => {
  const rejects = (cfg, re) => {
    const exit = process.exit, err = console.error;
    let msg = "";
    process.exit = () => { throw new Error("exit"); };
    console.error = (m) => { msg += m; };
    try { assert.throws(() => loadPools(upstream({ p: { ...raw, ...cfg } })), /exit/); } finally { process.exit = exit; console.error = err; }
    assert.match(msg, re);
  };
  test("rejects a missing failoverMatch, an empty retry list, an unknown strategy and a member that is not an account", () => {
    rejects({ failoverMatch: undefined }, /failoverMatch .* is required/);
    rejects({ tools: [] }, /tools must list/);
    rejects({ strategy: "random" }, /strategy must be/);
    rejects({ members: ["a", "nope"] }, /unknown member account "nope"/);
    rejects({ strategy: "most-remaining" }, /needs a usage block/);
  });
  test("a failoverMatch that also matches login errors is warned about, a quota-only one is not", () => {
    const err = console.error;
    let msg = "";
    console.error = (...m) => { msg += m.join(" ") + "\n"; };
    try {
      pool({ failoverMatch: "401|quota" });
      assert.match(msg, /failoverMatch "401\|quota" also matches login errors such as "401 Unauthorized"/);
      msg = "";
      pool({ failoverMatch: "usage limit exceeded|quota" });
      assert.equal(msg, "");
    } finally { console.error = err; }
  });
  test("loadUsage fills defaults and refuses a bad URL", () => {
    const u = loadUsage({ url: "https://x.test/u", keyFile: "/k", used: "a.b", limit: "c" }, "pool", (m) => { throw new Error(m); });
    assert.deepEqual([u.ttlMs, u.skipAbovePct, u.cost], [1800000, 95, 1]);
    assert.throws(() => loadUsage({ url: "ftp://x", keyFile: "/k", used: "a", limit: "c" }, "pool", (m) => { throw new Error(m); }), /http\(s\) URL/);
  });
});

describe("callPool", () => {
  const run = async (s, p, results, tool = { name: "search" }, extra = {}) => {
    const calls = [];
    const forward = async (_s, member) => { calls.push(member); const r = results[member]; return typeof r === "function" ? r() : r; };
    const out = await callPool({ forward, failTtlMs: TTL }, s, p, tool, {}, extra);
    return { out, calls };
  };

  test("round-robin advances one member per call", async () => {
    const s = st(), p = pool();
    const all = { a: { upstream: true, result: ok("a") }, b: { upstream: true, result: ok("b") }, c: { upstream: true, result: ok("c") } };
    const seen = [];
    for (let i = 0; i < 4; i++) seen.push((await run(s, p, all)).calls[0]);
    assert.deepEqual(seen, ["a", "b", "c", "a"]);
  });

  test("a quota error cools the member down and a retry-listed tool moves on to the next", async () => {
    const s = st(), p = pool();
    const { out, calls } = await run(s, p, { a: { upstream: true, result: quota }, b: { upstream: true, result: ok("from b") } });
    assert.deepEqual(calls, ["a", "b"]);
    assert.equal(out.content[0].text, "from b");
    assert.ok(s.cool.get("a").until > Date.now());
  });

  test("a tool outside the retry list returns the quota error without a second member", async () => {
    const s = st(), p = pool();
    const { out, calls } = await run(s, p, { a: { upstream: true, result: quota }, b: { upstream: true, result: ok("b") } }, { name: "write" });
    assert.deepEqual(calls, ["a"]);
    assert.equal(out, quota);
  });

  test("a member that could not start is skipped for any tool, and the error mentions the last one when nobody is left", async () => {
    const s = st(), p = pool({ members: ["a", "b"] });
    const fail = { upstream: false, started: false, result: { isError: true, content: [{ type: "text", text: "Failed to start" }] } };
    const { out, calls } = await run(s, p, { a: fail, b: fail }, { name: "write" });
    assert.deepEqual(calls, ["a", "b"]);
    assert.match(out.content[0].text, /No member of pool "p" can take this call/);
    assert.match(out.content[0].text, /Last error \(from "b"\): Failed to start/);
  });

  test("a login failure on the picked member is reported for that member and never moved to another, even for a retry-listed tool", async () => {
    const s = st(), p = pool({ members: ["a", "b"] });
    const login = { upstream: false, auth: true, result: { isError: true, content: [{ type: "text", text: 'Account "a" needs a login.' }] } };
    const { out, calls } = await run(s, p, { a: login, b: { upstream: true, result: ok("b") } });
    assert.deepEqual(calls, ["a"], "zero calls to b");
    assert.equal(out.isError, true);
    assert.match(out.content[0].text, /^Account "a" needs a login\.\n\(Pool "p" picked "a"/);
    assert.equal(s.cool.get("a"), undefined, "a login failure is not treated as quota exhaustion");
  });

  test("a login failure at start (cached AuthError) is not moved on either", async () => {
    const s = st(), p = pool({ members: ["a", "b"] });
    const login = { upstream: false, started: false, auth: true, result: { isError: true, content: [{ type: "text", text: "login" }] } };
    const { calls } = await run(s, p, { a: login, b: { upstream: true, result: ok("b") } }, { name: "write" });
    assert.deepEqual(calls, ["a"]);
  });

  test("a probe that got a login failure ends, so the member is not stuck as probing", async () => {
    const s = st(), p = pool({ members: ["a"] });
    s.cool.set("a", { until: Date.now() - 1, probing: false });
    await run(s, p, { a: { upstream: false, auth: true, result: { isError: true, content: [{ type: "text", text: "login" }] } } });
    assert.equal(s.cool.get("a").probing, false);
  });

  test("a quota error from a call already in flight extends the cooldown without dropping a running probe", async () => {
    const s = st(), p = pool({ members: ["a"] });
    const gates = [];
    const forward = () => new Promise((r) => gates.push(r));
    const ctx = { forward, failTtlMs: TTL };
    const x = callPool(ctx, s, p, { name: "search" }, {}, {});
    await new Promise((r) => setImmediate(r));
    s.cool.set("a", { until: Date.now() - 1, probing: false });
    const y = callPool(ctx, s, p, { name: "search" }, {}, {});
    await new Promise((r) => setImmediate(r));
    assert.equal(gates.length, 2);
    assert.equal(s.cool.get("a").probing, true, "y is the probe");
    gates[0]({ upstream: true, result: quota });
    await x;
    assert.equal(s.cool.get("a").probing, true, "x's quota error kept y's probe");
    assert.ok(s.cool.get("a").until > Date.now());
    gates[1]({ upstream: true, result: ok("a") });
    await y;
    assert.equal(s.cool.get("a").probing, false);
    assert.ok(s.cool.has("a"), "still cooling: x extended the cooldown");
  });

  test("a tool denied for the pool is refused without calling anyone", async () => {
    const s = st(), p = pool();
    s.u.policy = { p: { deny: ["search"] } };
    const { out, calls } = await run(s, p, {});
    assert.deepEqual(calls, []);
    assert.match(out.content[0].text, /not permitted for pool "p"/);
  });
});

describe("usage lookups go through the SSRF-guarded client", () => {
  const listen = (handler) => new Promise((res) => { const s = http.createServer(handler).listen(0, "127.0.0.1", () => res({ s, port: s.address().port })); });
  const closeAll = (...ss) => Promise.all(ss.map((x) => new Promise((r) => { x.closeAllConnections(); x.close(r); })));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-usage-"));
  fs.writeFileSync(path.join(dir, "a.key"), "SECRETKEY\n", { mode: 0o600 });
  const mkPool = (url, extra = {}) => pool({ usage: { url, keyFile: path.join(dir, "{account}.key"), used: "u", limit: "l", headers: { "X-Api-Key": "{key}" }, ...extra } });
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test("a configured loopback URL works; a cross-origin redirect does not carry the key header", async () => {
    const seen = [];
    const other = await listen((req, res) => { seen.push(req.headers["x-api-key"]); res.end(JSON.stringify({ u: 1, l: 2 })); });
    const main = await listen((req, res) => {
      if (req.url === "/redir") return res.writeHead(302, { Location: `http://127.0.0.1:${other.port}/` }).end();
      seen.push(req.headers["x-api-key"]);
      res.end(JSON.stringify({ u: 3, l: 10 }));
    });
    try {
      const s = st(), direct = mkPool(`http://127.0.0.1:${main.port}/usage`);
      s.pools = new Map([["p", direct]]);
      await fetchUsage(s, direct, "a");
      assert.deepEqual([first(s, "a")?.used, first(s, "a")?.limit], [3, 10], "the operator's own loopback URL is allowed");
      assert.deepEqual(seen, ["SECRETKEY"]);
      seen.length = 0;
      const redir = mkPool(`http://127.0.0.1:${main.port}/redir`);
      s.pools = new Map([["p", redir]]);
      s.usage.clear();
      await fetchUsage(s, redir, "a");
      assert.deepEqual(seen, [undefined], "the key header is dropped on a redirect to another origin");
    } finally { await closeAll(main.s, other.s); }
  });

  test("an oversized usage response is refused", async () => {
    const big = await listen((req, res) => res.end("x".repeat(2 * 1024 * 1024)));
    try {
      const s = st(), p = mkPool(`http://127.0.0.1:${big.port}/`);
      s.pools = new Map([["p", p]]);
      await fetchUsage(s, p, "a");
      assert.equal(s.usage.get("a"), undefined);
      assert.ok(s.usageTry.get("a"));
    } finally { await closeAll(big.s); }
  });

  test("a result that arrives after a reload retired its config is dropped", async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const srv = await listen(async (req, res) => { await gate; res.end(JSON.stringify({ u: 99, l: 100 })); });
    try {
      const s = st(), p = mkPool(`http://127.0.0.1:${srv.port}/`);
      s.pools = new Map([["p", p]]);
      const run = fetchUsage(s, p, "a");
      await new Promise((r) => setTimeout(r, 50));
      s.pools = new Map([["p", mkPool("http://127.0.0.1:1/elsewhere")]]); // reload pointed the pool elsewhere
      release();
      await run;
      assert.equal(s.usage.get("a"), undefined);
    } finally { release(); await closeAll(srv.s); }
  });
});

describe("usage keyFile is read without blocking", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-keyfifo-"));
  test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // fetchUsage runs in a child with a deadline: a blocking read of a FIFO would never return, and a sync read cannot be timed out in-process.
  const run = (keyFile) => spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { fetchUsage } = await import(process.argv[1]);
    const { loadPools } = await import(process.argv[1]);
    const p = loadPools({ name: "up", accounts: ["a"], defaultAccount: "a", policy: {}, pools: { p: { members: ["a"], failoverMatch: "q", tools: ["t"], usage: { url: "http://127.0.0.1:9/u", keyFile: process.argv[2], used: "u", limit: "l" } } } }).get("p");
    const s = { u: { name: "up" }, pools: new Map([["p", p]]), usage: new Map(), usageTry: new Map() };
    await fetchUsage(s, p, "a");
    console.log(JSON.stringify({ tried: s.usageTry.has("a") }));
  `, path.join(import.meta.dirname, "..", "lib", "pool.mjs"), keyFile], { encoding: "utf8", timeout: 5000 });

  test("a FIFO as keyFile fails the lookup instead of hanging the router", () => {
    const fifo = path.join(dir, "a.fifo");
    execFileSync("mkfifo", [fifo]);
    const r = run(fifo);
    assert.equal(r.error, undefined, "fetchUsage hung on the FIFO");
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /"tried":true/);
    assert.match(r.stderr, /usage lookup failed: .*not a regular file/);
  });

  test("a key file with a loose mode is still read (a warning only)", () => {
    const f = path.join(dir, "loose.key");
    fs.writeFileSync(f, "K\n", { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    const r = run(f);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /readable by other users/);
    assert.doesNotMatch(r.stderr, /not a regular file|readable by others; run/);
  });
});
