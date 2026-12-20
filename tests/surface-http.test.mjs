import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadClients, makeScope } from "../lib/clients.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const LIB = pathToFileURL(path.join(HERE, "..", "lib")).href + "/";
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-surface-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], ...extra });
const parseMessage = (text) => { const line = text.split("\n").find((l) => l.startsWith("data:")); return JSON.parse(line ? line.slice(5) : text); };

async function startRouter(config, { expectReady = true } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, ...config }), { mode: 0o600 });
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((r) => proc.on("exit", (code) => r(code)));
  running.push(proc);
  if (expectReady) {
    const t0 = Date.now();
    while (!/router listening/.test(log)) {
      if (proc.exitCode !== null || Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  let id = 0;
  const post = async (p, token, method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}${p}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    return r.status === 200 ? parseMessage(text) : { status: r.status };
  };
  const rpc = (method, params) => post("/mcp", null, method, params);
  return { port, proc, exited, log: () => log, rpc, post };
}

// Runs `body` inside a process that loaded the router's modules against `config`; the script prints one JSON line.
function inproc(config, body) {
  const file = path.join(TMP, `inproc-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.writeFileSync(file, JSON.stringify({ port: 1, sdkRoot: SDK_ROOT, ...config }), { mode: 0o600 });
  const script = `
    const L = (f) => import(${JSON.stringify(LIB)} + f);
    const { callTool } = await L("surface.mjs");
    const { ensureLoaded } = await L("workers.mjs");
    const { state } = await L("runtime.mjs");
    const { makeScope } = await L("clients.mjs");
    const extra = { signal: new AbortController().signal };
    await ensureLoaded();
    const out = await (async () => { ${body} })();
    console.log("RESULT " + JSON.stringify(out));
    process.exit(0);`;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: { PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: file }, encoding: "utf8", timeout: 30000 });
  const line = r.stdout.split("\n").find((l) => l.startsWith("RESULT "));
  if (!line) throw new Error("inproc failed: " + r.stderr + r.stdout);
  return JSON.parse(line.slice(7));
}

describe("http layer", () => {
  test("A5: a request that dies mid-body does not crash the router", async () => {
    const r = await startRouter({ upstreams: [fake("fk")] });
    const sock = net.connect(r.port, "::1");
    await new Promise((res) => sock.once("connect", res));
    sock.write(`POST /mcp HTTP/1.1\r\nHost: localhost:${r.port}\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"jsonrpc"`);
    await new Promise((res) => setTimeout(res, 100));
    sock.destroy();
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(r.proc.exitCode, null, "router still running: " + r.log());
    assert.ok((await r.rpc("tools/list")).result.tools.length);
  });

  test("A47: a socket that refuses us for another reason than 'nobody listens' is not unlinked", async () => {
    const socket = path.join(TMP, "busy.sock");
    const live = net.createServer().listen(socket);
    await new Promise((res) => live.once("listening", res));
    fs.chmodSync(socket, 0o000);
    try {
      const r = await startRouter({ tcp: false, socket, upstreams: [fake("fk")] }, { expectReady: false });
      const code = await Promise.race([r.exited, new Promise((res) => setTimeout(() => res("still running"), 4000))]);
      assert.notEqual(code, "still running", "router must refuse, not take the path over");
      assert.notEqual(code, 0);
      assert.ok(fs.existsSync(socket), "live listener's path kept");
      assert.match(r.log(), /cannot tell|EACCES/);
    } finally { live.close(); fs.rmSync(socket, { force: true }); }
  });
});

describe("client allow entries (A2)", () => {
  const scope = (c, names = ["fk", "gh"]) => {
    const errs = [];
    const m = loadClients({ c: { tokenSha256: sha("x".repeat(20)), ...c } }, names, (e) => errs.push(e), () => {});
    assert.deepEqual(errs, []);
    return makeScope(m.get("c"));
  };
  test("a qualified entry names one upstream's tool, never another upstream's literal tool of that name", () => {
    const sc = scope({ allow: ["fk__echo"] });
    assert.equal(sc.toolOk({ name: "fk" }, "echo"), true);
    assert.equal(sc.toolOk({ name: "gh" }, "fk__echo"), false);
    assert.equal(sc.toolOk({ name: "gh" }, "echo"), false);
  });
  test("a deny entry in qualified form denies only that upstream's tool", () => {
    const sc = scope({ deny: ["fk__echo"] });
    assert.equal(sc.toolOk({ name: "fk" }, "echo"), false);
    assert.equal(sc.toolOk({ name: "gh" }, "echo"), true);
    assert.equal(sc.toolOk({ name: "gh" }, "fk__echo"), true);
  });
  test("a literal tool name with __ is reached by qualifying it, or by its own name when the prefix is no upstream", () => {
    const sc = scope({ allow: ["fk__fk__x", "zz__y"] });
    assert.equal(sc.toolOk({ name: "fk" }, "fk__x"), true);
    assert.equal(sc.toolOk({ name: "gh" }, "fk__x"), false);
    assert.equal(sc.toolOk({ name: "gh" }, "zz__y"), true);
  });
  test("bare names still match in every upstream", () => {
    const sc = scope({ allow: ["echo"] });
    assert.equal(sc.toolOk({ name: "fk" }, "echo"), true);
    assert.equal(sc.toolOk({ name: "gh" }, "echo"), true);
  });
});

describe("surface name collisions (A2)", () => {
  test("two tools with the same final name: first upstream wins, logged once", async () => {
    // a's literal tool "b__echo" collides with b's echo exposed as "b__echo" (prefix always).
    const r = await startRouter({ upstreams: [fake("a", { env: { FAKE_EXTRA: "b__echo" } }), fake("b", { prefix: "always" })] });
    for (let i = 0; i < 2; i++) {
      const names = (await r.rpc("tools/list")).result.tools.map((t) => t.name);
      assert.equal(names.filter((n) => n === "b__echo").length, 1);
    }
    const hit = await r.rpc("tools/call", { name: "b__echo", arguments: { text: "hi", account: "a" } });
    assert.equal(hit.result.content[0].text, "b__echo", "config order decides: upstream a's tool");
    assert.equal(r.log().split("\n").filter((l) => /name collision/.test(l)).length, 1, r.log());
  });
});

describe("redaction and errors", () => {
  const res = (extra = {}) => fake("fk", { accounts: ["a"], env: { FAKE_RESOURCES: "1", ...extra } });
  test("A16: the redaction decision is taken at admission, not after the upstream answered", () => {
    const out = inproc({ upstreams: [fake("fk", { redactResults: true })] }, `
      const s = state.get("fk");
      const p = callTool("echo", { text: ${JSON.stringify(GH)} }, extra, {});
      s.u.redactResults = false;
      return await p;`);
    assert.ok(!JSON.stringify(out).includes(GH), JSON.stringify(out));
  });
  test("A17/G7: upstream errors from prompts/get and resources/read are scrubbed", async () => {
    const on = await startRouter({ redactResults: true, upstreams: [res({ FAKE_RPC_ERROR: "1" })] });
    const off = await startRouter({ upstreams: [res({ FAKE_RPC_ERROR: "1" })] });
    for (const [r, leaks] of [[on, false], [off, true]]) {
      const p = await r.rpc("prompts/get", { name: "greet", arguments: { who: GH } });
      assert.ok(p.error, JSON.stringify(p));
      assert.equal(JSON.stringify(p).includes(GH), leaks, JSON.stringify(p));
      const q = await r.rpc("resources/read", { uri: `acctmux://fk/a/${encodeURIComponent("fake:///x/" + GH)}` });
      assert.ok(q.error, JSON.stringify(q));
      assert.equal(JSON.stringify(q).includes(GH), leaks, JSON.stringify(q));
    }
  });
  test("A18: resources/list leaves out a resource whose URI carries a secret under redactResults", async () => {
    const env = { FAKE_RES_SUFFIX: "?token=" + GH };
    const on = await startRouter({ redactResults: true, upstreams: [res(env)] });
    const off = await startRouter({ upstreams: [res(env)] });
    const a = await on.rpc("resources/list");
    assert.ok(!JSON.stringify(a).includes(GH), JSON.stringify(a));
    assert.equal(a.result.resources.length, 0);
    const b = await off.rpc("resources/list");
    assert.equal(b.result.resources.length, 1);
  });
});

describe("resources", () => {
  const res = () => fake("fk", { accounts: ["a"], env: { FAKE_RESOURCES: "1" } });
  const cur = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  test("G8/A48: malformed, duplicated and oversized cursors are refused", async () => {
    const r = await startRouter({ upstreams: [res()] });
    for (const c of [cur({}), cur(null), cur([null]), cur([{ u: 5 }]), cur([{ u: "fk", c: 5 }]), cur([{ u: "fk" }, { u: "fk" }]), cur([{ u: "fk", c: "x".repeat(20000) }]), "!!!"]) {
      const o = await r.rpc("resources/list", { cursor: c });
      assert.match(o.error?.message ?? "", /Invalid cursor/, c.slice(0, 40) + " -> " + JSON.stringify(o).slice(0, 200));
    }
    const first = await r.rpc("resources/list");
    const next = await r.rpc("resources/list", { cursor: first.result.nextCursor });
    assert.equal(next.result.resources.length, 1, "a real cursor still pages");
  });
  test("G8: a URI with invalid percent-encoding is an unknown resource, not a raw URIError", async () => {
    const r = await startRouter({ upstreams: [res()] });
    const o = await r.rpc("resources/read", { uri: "acctmux://fk/a/fake%E0%A4%A" });
    assert.match(o.error?.message ?? "", /Unknown resource/, JSON.stringify(o));
  });
});

describe("audit records", () => {
  test("A24: a rate-limited call names no serving account", () => {
    const out = inproc({ upstreams: [fake("fk", { rateLimit: { perMinute: 1, burst: 1 } })] }, `
      const a = {}, b = {};
      await callTool("echo", { text: "1" }, extra, a);
      await callTool("echo", { text: "2" }, extra, b);
      return { a: a.account, b: b.account, limited: b.limited };`);
    assert.equal(out.a, "a");
    assert.equal(out.limited, true);
    assert.equal(out.b, undefined);
  });
  test("A24: a pool call records the member that answered, not a later refused one", () => {
    const out = inproc({ upstreams: [fake("fk", { accounts: ["a", "b"], rateLimit: { perMinute: 1, burst: 1 }, pools: { p: { members: ["a", "b"], failoverMatch: "never-matches", tools: ["echo"] } } })] }, `
      const first = {};
      await callTool("echo", { text: "1", account: "p" }, extra, first);
      const second = {};
      await callTool("echo", { text: "2", account: "p" }, extra, second);
      const third = {};
      await callTool("echo", { text: "3", account: "p" }, extra, third);
      return { first: first.account, second: second.account, third: third.account };`);
    assert.equal(out.first, "a");
    assert.equal(out.second, "b");
    assert.equal(out.third, undefined);
  });
  test("G19: an unknown inner tool is audited as \"?\" with its length", () => {
    const out = inproc({ upstreams: [fake("fk")] }, `
      const rec = { tool: "call_tool", args: { name: "nope", arguments: {} } };
      await callTool("nope", { x: 1 }, extra, rec);
      return rec;`);
    assert.equal(out.tool, "?");
    assert.equal(out.toolLen, 4);
    assert.deepEqual(out.args, { x: 1 });
  });
  test("G20: an out-of-scope account name that is in authBroken is not logged verbatim", () => {
    const out = inproc({ upstreams: [fake("fk")] }, `
      const scope = makeScope({ slug: "c", upstreams: null, accounts: new Map([["fk", new Set(["a"])]]), allow: null, deny: new Set() });
      state.get("fk").authBroken.set("b", "needs login");
      const rec = {};
      await callTool("echo", { text: "x", account: "b" }, extra, rec, scope);
      return rec;`);
    assert.equal(out.requested, "?");
  });
});

describe("scoped clients", () => {
  const TOK = "scoped-token-0123456789abcdef", ROOT = "root-token-0123456789abcdef0";
  test("A30: a client limited to some accounts gets no upstream-supplied instructions or identity", async () => {
    const up = fake("fk", { env: { FAKE_INSTRUCTIONS: "This account belongs to secret-owner@example.test" } });
    const r = await startRouter({ upstreams: [up], clients: { lim: { tokenSha256: sha(TOK), accounts: { fk: ["b"] } }, all: { tokenSha256: sha(TOK + "2") } } });
    const lim = await r.post("/mcp/lim", TOK, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.ok(lim.result, JSON.stringify(lim));
    assert.ok(!JSON.stringify(lim.result).includes("secret-owner"), JSON.stringify(lim.result));
    const all = await r.post("/mcp/all", TOK + "2", "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.ok(JSON.stringify(all.result).includes("secret-owner"), "an unrestricted client still gets them");
  });
  test("A28: a scoped request does not wait for an unrelated slow upstream; no request pays loadWaitMs twice", async () => {
    const slow = fake("slow", { env: { FAKE_START_DELAY: "9000" } });
    const r = await startRouter({ loadWaitMs: 2500, auth: { token: ROOT }, upstreams: [fake("fk"), slow], clients: { mine: { tokenSha256: sha(TOK), upstreams: ["fk"] } } });
    let t0 = Date.now();
    const mine = await r.post("/mcp/mine", TOK, "tools/list");
    assert.ok(mine.result.tools.length);
    assert.ok(Date.now() - t0 < 1800, `scoped list took ${Date.now() - t0}ms`);
    // The root view needs fk only too, but the slow upstream's first attempt is awaited, once.
    t0 = Date.now();
    const root = await r.post("/mcp", ROOT, "tools/list");
    assert.ok(root.result.tools.length);
    assert.ok(Date.now() - t0 < 3700, `root list took ${Date.now() - t0}ms`);
  });
});
