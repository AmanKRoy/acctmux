import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRateLimiter } from "../lib/ratelimit.mjs";
import { Breaker, breakerOf } from "../lib/breaker.mjs";
import { searchCall } from "../lib/search.mjs";
import { restartRequired } from "../lib/reload.mjs";
import { buildStatus } from "../lib/status.mjs";

// lib/runtime.mjs loads the operator's config when imported (and exits without one), so point it at a throwaway fixture first.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-integ-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const CONF = path.join(TMP, "config.json");
fs.writeFileSync(CONF, JSON.stringify({ upstreams: [{ name: "fx", command: process.execPath, accounts: ["a"] }] }), { mode: 0o600 });
const prevConfig = process.env.ACCTMUX_CONFIG, prevToken = process.env.ACCTMUX_TOKEN;
process.env.ACCTMUX_CONFIG = CONF;
delete process.env.ACCTMUX_TOKEN;
const { anyLoaded } = await import("../lib/workers.mjs");
const { state } = await import("../lib/runtime.mjs");
if (prevConfig === undefined) delete process.env.ACCTMUX_CONFIG; else process.env.ACCTMUX_CONFIG = prevConfig;
if (prevToken !== undefined) process.env.ACCTMUX_TOKEN = prevToken;

const clock = () => { const c = { t: 1_000_000, now: () => c.t, adv: (ms) => { c.t += ms; } }; return c; };

describe("rate limiter follows the live config and separates clients", () => {
  test("a changed limit applies at the next call; an unchanged one keeps its tokens", () => {
    const c = clock();
    let rl = { perMinute: 60, burst: 2 };
    const l = createRateLimiter(() => rl, { now: c.now });
    assert.equal(l.take("up", "a", "t").ok, true);
    assert.equal(l.take("up", "a", "t").ok, true);
    assert.equal(l.take("up", "a", "t").ok, false);
    rl = { perMinute: 60, burst: 2 };
    assert.equal(l.take("up", "a", "t").ok, false, "same settings: bucket kept");
    rl = { perMinute: 60, burst: 5 };
    assert.equal(l.take("up", "a", "t").ok, true, "new settings: fresh bucket");
    rl = undefined;
    assert.equal(l.take("up", "a", "t").ok, true, "limit removed");
  });

  test("clients and the main token use separate buckets", () => {
    const l = createRateLimiter(() => ({ perMinute: 60, burst: 1 }), { now: clock().now });
    assert.equal(l.take("up", "a", "t", null).ok, true);
    assert.equal(l.take("up", "a", "t", null).ok, false);
    assert.equal(l.take("up", "a", "t", "ci").ok, true);
    assert.equal(l.take("up", "a", "t", "ci").ok, false);
    assert.equal(l.take("up", "a", "t", "reader").ok, true);
  });
});

describe("breaker across reloads", () => {
  test("breakerOf rebuilds only when the settings change", () => {
    const s = { u: { breaker: { failures: 2, cooldownMs: 1000 } } };
    const a = breakerOf(s);
    assert.equal(breakerOf(s), a);
    s.u = { breaker: { failures: 3, cooldownMs: 1000 } };
    const b = breakerOf(s);
    assert.notEqual(b, a);
    assert.equal(b.failures, 3);
    s.u = {};
    assert.equal(breakerOf(s), null);
  });

  test("forget drops one account's state", () => {
    const b = new Breaker({ failures: 1, cooldownMs: 1000 });
    b.failure("x", false, "boom");
    b.failure("y", false, "boom");
    assert.ok(b.peek("x"));
    b.forget("x");
    assert.equal(b.peek("x"), null);
    assert.ok(b.peek("y"));
  });
});

describe("search mode", () => {
  const entry = (description) => ({ tool: { name: "t", inputSchema: {} }, exposed: "t", description, s: { u: { name: "up" } }, choices: ["a"] });
  const deps = (map, scopeKey) => ({ surface: () => map, withSelector: (t) => ({ marked: true, ...t.inputSchema }), callTool: async () => ({}), scopeKey });
  const find = async (map, scopeKey, query) => (await searchCall({ name: "search_tools", arguments: { query } }, {}, deps(map, scopeKey))).content[0].text;

  test("describe_tool uses the injected schema builder", async () => {
    const map = new Map([["t", entry("hello")]]);
    const r = await searchCall({ name: "describe_tool", arguments: { name: "t" } }, {}, deps(map, null));
    assert.equal(JSON.parse(r.content[0].text).inputSchema.marked, true);
  });

  test("a changed description is found, and scopes do not evict each other", async () => {
    const one = new Map([["t", entry("alpha thing")]]);
    assert.match(await find(one, null, "alpha"), /alpha thing/);
    assert.match(await find(new Map([["t", entry("zulu thing")]]), "ci", "zulu"), /zulu thing/);
    // same tool object, new description (an override changed on reload)
    one.set("t", { ...one.get("t"), description: "bravo thing" });
    assert.match(await find(one, null, "bravo"), /bravo thing/);
    assert.match(await find(one, null, "alpha"), /No tools match/);
  });
});

describe("reload and status details", () => {
  test("audit, redact, redactResults, searchMode and clients need a restart", () => {
    for (const k of ["audit", "redact", "redactResults", "searchMode"])
      assert.deepEqual(restartRequired({ [k]: 1 }, { [k]: 2 }), [k]);
    // clients is a Map of slug -> { hash: Buffer, ... } in the loaded config
    const cl = (hash, allow) => new Map([["ro", { slug: "ro", hash: Buffer.from(hash, "hex"), allow }]]);
    assert.deepEqual(restartRequired({ clients: cl("aa", ["x"]) }, { clients: cl("bb", ["x"]) }), ["clients"]);
    assert.deepEqual(restartRequired({ clients: cl("aa", ["x"]) }, { clients: cl("aa", ["y"]) }), ["clients"]);
    assert.deepEqual(restartRequired({ clients: cl("aa", ["x"]) }, { clients: new Map() }), ["clients"]);
    assert.deepEqual(restartRequired({ clients: cl("aa", ["x"]) }, { clients: cl("aa", ["x"]) }), []);
  });

  test("the main token value is scrubbed from status messages", () => {
    process.env.ACCTMUX_TOKEN = "hunter2-secret-token";
    try {
      const s = { u: { name: "up", accounts: ["a"], env: {} }, baseTools: [], children: new Map(), failures: new Map([["a", { at: 0, n: 1, err: new Error("bad hunter2-secret-token here") }]]), authBroken: new Map(), cool: new Map(), pools: new Map() };
      const out = JSON.stringify(buildStatus(new Map([["up", s]])));
      assert.ok(!out.includes("hunter2-secret-token"));
      assert.match(out, /\[redacted\]/);
    } finally { delete process.env.ACCTMUX_TOKEN; }
  });
});

test("anyLoaded with a scope checks only the client's upstreams", () => {
  state.set("zz-a", { u: { name: "zz-a" }, baseTools: [{}] });
  state.set("zz-b", { u: { name: "zz-b" }, baseTools: null });
  try {
    assert.equal(anyLoaded(), true);
    assert.equal(anyLoaded({ upstreamOk: (u) => u.name === "zz-b" }), false);
    assert.equal(anyLoaded({ upstreamOk: (u) => u.name === "zz-a" }), true);
  } finally { state.delete("zz-a"); state.delete("zz-b"); }
});
