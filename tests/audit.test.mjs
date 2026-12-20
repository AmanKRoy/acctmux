import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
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


import { createAudit, canonicalJson, hashArgs, checkAudit, outcomeOf, TOO_DEEP } from "../lib/audit.mjs";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const KEY = Buffer.alloc(32, 7);
const hmac = (f, args) => hashArgs(args, fs.readFileSync(f + ".key"));
const readLines = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const waitFor = async (fn, ms = 4000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error("timed out"); await new Promise((r) => setTimeout(r, 20)); } };
const dir = () => fs.mkdtempSync(path.join(TMP, "audit-"));

describe("audit unit", () => {
  test("canonical JSON sorts keys at every level, so key order never changes the hash", () => {
    assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } }), '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}');
    assert.equal(hashArgs({ a: 1, b: 2 }, KEY), hashArgs({ b: 2, a: 1 }, KEY));
    assert.notEqual(hashArgs({ a: 1 }, KEY), hashArgs({ a: 2 }, KEY));
    assert.equal(hashArgs(undefined, KEY), crypto.createHmac("sha256", KEY).update("{}").digest("hex"));
    assert.notEqual(hashArgs({}, KEY), sha("{}"), "keyed, not a bare SHA-256");
  });

  test("canonicalJson is depth-capped and never throws", () => {
    let deep = {}; for (let i = 0; i < 100000; i++) deep = { a: deep };
    assert.doesNotThrow(() => canonicalJson(deep));
    assert.ok(canonicalJson(deep).includes(TOO_DEEP));
    const cyc = {}; cyc.self = cyc;
    assert.equal(hashArgs(cyc, KEY).length, 64);
  });

  test("a throw inside record does not escape", () => {
    const a = createAudit({ file: path.join(dir(), "a.jsonl") });
    assert.doesNotThrow(() => a.record({ tool: "t", args: { n: 1n } }));
  });

  test("config check rejects bad values", () => {
    const errs = (a) => { const e = []; checkAudit(a, (m) => e.push(m)); return e; };
    assert.deepEqual(errs(undefined), []);
    assert.deepEqual(errs({ file: "/x" }), []);
    assert.ok(errs("x")[0].includes("must be an object"));
    assert.ok(errs({})[0].includes("audit.file"));
    assert.ok(errs({ file: "/x", keep: 0 })[0].includes("keep"));
    assert.ok(errs({ file: "/x", maxBytes: 10 })[0].includes("maxBytes"));
    assert.ok(errs({ file: "/x", chain: "yes" })[0].includes("chain"));
    assert.ok(errs({ file: "/x", fil: 1 }).some((m) => m.includes("unknown key")));
  });

  test("outcomeOf classifies results", () => {
    const err = (t) => ({ isError: true, content: [{ type: "text", text: t }] });
    assert.equal(outcomeOf({}, { content: [] }), "ok");
    assert.equal(outcomeOf({ denied: true }, err("anything")), "denied");
    assert.equal(outcomeOf({}, err('Tool "x" is not permitted for account "a"')), "error", "message text is not trusted");
    assert.equal(outcomeOf({}, err("boom")), "error");
    assert.equal(outcomeOf({ limited: true }, err("boom")), "rate_limited");
  });

  test("writes 0600 lines, hashes args, and never stores them", async () => {
    const f = path.join(dir(), "sub", "a.jsonl");
    const a = createAudit({ file: f });
    a.record({ upstream: "u", tool: "t", outcome: "ok", ms: 1, args: { secret: "hunter2" } });
    await a.flush();
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(f, "utf8").includes("hunter2"));
    assert.equal(readLines(f)[0].argsHash, hmac(f, { secret: "hunter2" }));
    assert.equal(fs.statSync(f + ".key").mode & 0o777, 0o600);
    assert.equal(fs.statSync(f + ".key").size, 32);
  });

  test("the hash key is reused across instances; a loose or short key is replaced", async () => {
    const f = path.join(dir(), "a.jsonl");
    let a = createAudit({ file: f });
    const h = a.hash({ x: 1 });
    assert.equal(createAudit({ file: f }).hash({ x: 1 }), h);
    fs.chmodSync(f + ".key", 0o644);
    const h2 = createAudit({ file: f }).hash({ x: 1 });
    assert.notEqual(h2, h);
    assert.equal(fs.statSync(f + ".key").mode & 0o777, 0o600);
    assert.equal(createAudit({ file: f }).hash({ x: 1 }), h2);
  });

  test("a key path that is a symlink is not followed", () => {
    const d = dir(), f = path.join(d, "a.jsonl");
    fs.writeFileSync(path.join(d, "target"), "x".repeat(32), { mode: 0o600 });
    fs.symlinkSync(path.join(d, "target"), f + ".key");
    createAudit({ file: f });
    assert.equal(fs.readFileSync(path.join(d, "target"), "utf8"), "x".repeat(32));
  });

  test("strings are capped at 128 characters", async () => {
    const f = path.join(dir(), "a.jsonl");
    const a = createAudit({ file: f });
    a.record({ tool: "x".repeat(5000), requested: "y".repeat(300), args: {} });
    await a.flush();
    const l = readLines(f)[0];
    assert.equal(l.tool.length, 128); assert.equal(l.requested.length, 128);
  });

  test("two writers on one file rotate by the real size and keep every line", async () => {
    const f = path.join(dir(), "a.jsonl");
    const a = createAudit({ file: f, maxBytes: 2048, keep: 50 }), b = createAudit({ file: f, maxBytes: 2048, keep: 50 });
    for (let i = 0; i < 30; i++) { a.record({ tool: "a" + i, pad: "x".repeat(100), args: {} }); await a.flush(); b.record({ tool: "b" + i, pad: "x".repeat(100), args: {} }); await b.flush(); } // taking turns: a simultaneous rotation by two routers can lose a rotated file, see docs
    const files = fs.readdirSync(path.dirname(f)).filter((n) => /^a\.jsonl(\.\d+)?$/.test(n));
    let total = 0;
    for (const n of files) { const sz = fs.statSync(path.join(path.dirname(f), n)).size; assert.ok(sz <= 2048 + 300, n + " " + sz); total += fs.readFileSync(path.join(path.dirname(f), n), "utf8").split("\n").filter(Boolean).length; }
    assert.ok(files.length > 1 && total >= 55, `files ${files.length} lines ${total}`);
  });

  test("a chain re-reads the head when another writer appended", async () => {
    const f = path.join(dir(), "a.jsonl");
    const a = createAudit({ file: f, chain: true }), b = createAudit({ file: f, chain: true });
    a.record({ tool: "1", args: {} }); await a.flush();
    b.record({ tool: "2", args: {} }); await b.flush();
    a.record({ tool: "3", args: {} }); await a.flush();
    const raw = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    assert.equal(raw.length, 3);
    for (let i = 1; i < 3; i++) assert.equal(JSON.parse(raw[i]).prev, sha(raw[i - 1]));
  });

  test("with the hash chain on, no file grows past maxBytes", async () => {
    for (let pad = 40; pad <= 160; pad += 9) { // line lengths vary, so some land in the window the chain field used to overflow
      const f = path.join(dir(), `pad${pad}.jsonl`);
      const a = createAudit({ file: f, chain: true, maxBytes: 1024, keep: 5 });
      for (let i = 0; i < 40; i++) a.record({ tool: "t" + i, pad: "x".repeat(pad), args: {} });
      await a.flush();
      for (const x of [f, f + ".1", f + ".2"]) assert.ok(fs.statSync(x).size <= 1024, `${x}: ${fs.statSync(x).size}`);
    }
  });

  test("a chain continues from file.1 when the live file is missing", async () => {
    const f = path.join(dir(), "a.jsonl");
    let a = createAudit({ file: f, chain: true, maxBytes: 1024 });
    for (let i = 0; i < 12; i++) a.record({ tool: "t" + i, pad: "x".repeat(100), args: {} });
    await a.flush();
    const lastOld = fs.readFileSync(f, "utf8").split("\n").filter(Boolean).at(-1);
    fs.renameSync(f, f + ".9");
    fs.rmSync(f + ".1", { force: true }); fs.renameSync(f + ".9", f + ".1");
    a = createAudit({ file: f, chain: true });
    a.record({ tool: "next", args: {} }); await a.flush();
    assert.equal(readLines(f)[0].prev, sha(lastOld));
  });

  test("dropped lines are counted and reported when writing resumes", async () => {
    const f = path.join(dir(), "a.jsonl");
    const a = createAudit({ file: f });
    for (let i = 0; i < 1300; i++) a.record({ tool: "t", args: {} });
    await a.flush();
    a.record({ tool: "after", args: {} });
    await a.flush();
    const lines = readLines(f);
    const d = lines.find((l) => l.dropped);
    assert.equal(d.dropped, 300);
    assert.equal(lines.length, 1000 + 1 + 1);
    assert.equal(lines.at(-1).tool, "after");
  });

  test("a loose existing file is repaired to 0600 and appended to", async () => {
    const f = path.join(dir(), "a.jsonl");
    fs.writeFileSync(f, '{"old":1}\n', { mode: 0o644 });
    fs.chmodSync(f, 0o644);
    const a = createAudit({ file: f });
    a.record({ tool: "t", args: {} });
    await a.flush();
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    assert.equal(readLines(f).length, 2);
  });

  test("rotation renames to .1 .. .keep and drops the oldest", async () => {
    const f = path.join(dir(), "a.jsonl");
    const a = createAudit({ file: f, maxBytes: 1024, keep: 2 });
    for (let i = 0; i < 40; i++) a.record({ tool: "t" + i, pad: "x".repeat(100), args: {} });
    await a.flush();
    assert.ok(fs.existsSync(f + ".1") && fs.existsSync(f + ".2"));
    assert.ok(!fs.existsSync(f + ".3"));
    for (const x of [f, f + ".1", f + ".2"]) assert.ok(fs.statSync(x).size <= 1024 + 200, x);
    assert.equal(fs.statSync(f + ".1").mode & 0o777, 0o600);
  });

  test("hash chain links each line to the previous one, also across a restart", async () => {
    const f = path.join(dir(), "a.jsonl");
    let a = createAudit({ file: f, chain: true });
    a.record({ tool: "one", args: {} }); a.record({ tool: "two", args: {} });
    await a.flush();
    a = createAudit({ file: f, chain: true });
    a.record({ tool: "three", args: {} });
    await a.flush();
    const raw = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
    assert.equal(JSON.parse(raw[0]).prev, "0".repeat(64));
    assert.equal(JSON.parse(raw[1]).prev, sha(raw[0]));
    assert.equal(JSON.parse(raw[2]).prev, sha(raw[1]));
  });

  test("a write failure does not throw, and recording is not blocked", async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, "blocker"), "x");
    const a = createAudit({ file: path.join(d, "blocker", "a.jsonl") }); // parent is a file: mkdir fails
    assert.doesNotThrow(() => { a.record({ tool: "t", args: {} }); a.record({ tool: "t", args: {} }); });
    await a.flush();
  });

  test("no config means a disabled no-op", async () => {
    const a = createAudit(undefined);
    assert.equal(a.enabled, false);
    a.record({}); await a.flush();
  });

  test("loadConfig reports a bad audit section as ConfigInvalid", () => {
    const f = path.join(dir(), "c.json");
    fs.writeFileSync(f, JSON.stringify({ sdkRoot: SDK_ROOT, audit: { file: 5 }, upstreams: [fake("fk")] }), { mode: 0o600 });
    const old = process.env.ACCTMUX_CONFIG; process.env.ACCTMUX_CONFIG = f;
    try { assert.throws(() => loadConfig(), (e) => e instanceof ConfigInvalid && e.errors.some((m) => m.includes("audit.file"))); }
    finally { if (old === undefined) delete process.env.ACCTMUX_CONFIG; else process.env.ACCTMUX_CONFIG = old; }
  });
});

describe("audit integration", () => {
  test("every tools/call is logged with account, pool member, outcome and argument hash, but no arguments", async () => {
    const f = path.join(dir(), "audit.jsonl");
    const r = await startRouter({
      audit: { file: f },
      upstreams: [fake("fk", { accounts: ["a", "b", "c"], policy: { b: { deny: ["echo"] } }, pools: { p: { members: ["a", "c"], failoverMatch: "never-matches", tools: ["whoami"] } } })],
    });
    await r.call("echo", { account: "a", text: "top-secret-text" });
    await r.call("echo", { account: "b", text: "x" });
    await r.call("nope", {});
    await r.call("whoami", { account: "p" });
    const lines = await waitFor(() => { try { const l = readLines(f); return l.length >= 4 && l; } catch { return false; } });
    const [ok, denied, unknown, pooled] = lines;
    assert.equal(ok.outcome, "ok");
    assert.deepEqual([ok.upstream, ok.tool, ok.exposed, ok.requested, ok.account], ["fk", "echo", "echo", "a", "a"]);
    assert.equal(ok.argsHash, hmac(f, { text: "top-secret-text" }));
    assert.ok(Number.isInteger(ok.ms) && !Number.isNaN(Date.parse(ok.t)));
    assert.equal(denied.outcome, "denied");
    assert.equal(denied.account, null);
    assert.equal(unknown.outcome, "error");
    assert.deepEqual([unknown.tool, unknown.toolLen], ["?", 4]);
    assert.equal(pooled.requested, "p");
    assert.ok(["a", "c"].includes(pooled.account), "records the pool member that served");
    assert.ok(!fs.readFileSync(f, "utf8").includes("top-secret-text"));
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  });

  test("router-made denials are marked by the router, unknown names are not recorded, and message text proves nothing", async () => {
    const f = path.join(dir(), "a.jsonl");
    const long = "z".repeat(500);
    const r = await startRouter({
      audit: { file: f },
      upstreams: [fake("fk", { accounts: ["a", "b", "c"], requireAccountFor: "destructive", env: { FAKE_RISK: "1" }, envPass: "^(PATH|HOME|FAKE_RISK)$", policy: { a: { deny: ["echo"] }, b: { deny: ["echo"] } }, pools: { p: { members: ["a", "b"], failoverMatch: "never-matches", tools: ["whoami"] } } })],
    });
    await r.call("nuke", {});          // risk gate refusal
    await r.call("echo", { account: "p", text: "x" }); // no pool member may run it
    await r.call("peek", { account: long });           // unknown account
    await r.call(long, {});                            // unknown tool
    const l = await waitFor(() => { try { const x = readLines(f); return x.length >= 4 && x; } catch { return false; } });
    assert.deepEqual(l.map((x) => x.outcome), ["denied", "denied", "error", "error"]);
    assert.equal(l[0].requested, "a", "filled in before the gate check");
    assert.equal(l[0].tool, "nuke");
    assert.deepEqual([l[2].requested, l[2].requestedLen, l[2].tool], ["?", 500, "peek"]);
    assert.deepEqual([l[3].tool, l[3].toolLen], ["?", 500]);
    assert.ok(!fs.readFileSync(f, "utf8").includes("zzzzzzzz"));
  });

  test("an unwritable audit path does not break tool calls", async () => {
    const d = dir();
    fs.writeFileSync(path.join(d, "blocker"), "x");
    const r = await startRouter({ audit: { file: path.join(d, "blocker", "a.jsonl") }, upstreams: [fake("fk")] });
    assert.equal((await r.call("echo", { text: "hi" })).result.content[0].text, "hi");
    await waitFor(() => r.log().includes("audit: cannot write"));
    assert.equal((await r.call("echo", { text: "again" })).result.content[0].text, "again");
    assert.equal((r.log().match(/audit: cannot write/g) ?? []).length, 1, "logged once");
  });

});
