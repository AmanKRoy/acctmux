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

import { rank, tokens, oneLine, MAX_QUERY_TOKENS } from "../lib/search.mjs";

const textOf = (r) => r.result.content[0].text;
const E = (name, description, params = [], upstream = "u") => ({ name, description, params, upstream });

describe("search ranking", () => {
  test("tokens split camelCase, underscores and punctuation", () => {
    assert.deepEqual(tokens("getFileContents_v2-beta"), ["get", "file", "contents", "v2", "beta"]);
  });
  test("name matches outrank description matches; ties sort by name", () => {
    const es = [E("b_tool", "send email"), E("send_email", "does things"), E("a_tool", "send email")];
    assert.deepEqual(rank(es, "send email").map((e) => e.name), ["send_email", "a_tool", "b_tool"]);
  });
  test("no matching token returns nothing; empty query lists tools; limit applies", () => {
    const es = [E("a", "x"), E("b", "y"), E("c", "z")];
    assert.deepEqual(rank(es, "zzz"), []);
    assert.equal(rank(es, "").length, 3);
    assert.equal(rank(es, "", 2).length, 2);
  });
  test("parameter names and the upstream name are searchable", () => {
    const es = [E("a", "x", ["calendar_id"]), E("b", "y", [], "drive")];
    assert.deepEqual(rank(es, "calendar").map((e) => e.name), ["a"]);
    assert.deepEqual(rank(es, "drive").map((e) => e.name), ["b"]);
  });
  test("query is capped: at most 16 distinct words and 256 characters count", () => {
    const es = [E("zeta", "x")];
    const words = Array.from({ length: MAX_QUERY_TOKENS }, (_, i) => `w${i}`).join(" ");
    assert.equal(rank(es, `${words} zeta`).length, 0, "the 17th word is ignored");
    assert.equal(rank(es, `zeta ${words}`).length, 1);
    assert.equal(rank(es, `${"a".repeat(256)} zeta`).length, 0, "text past 256 characters is ignored");
    assert.equal(rank(es, "x".repeat(1e6)).length, 0);
  });
  test("oneLine keeps the first line and truncates", () => {
    assert.equal(oneLine("first\nsecond"), "first");
    assert.equal(oneLine("x".repeat(500)).length, 160);
  });
});

describe("search mode in the router", () => {
  const up = (extra = {}) => fake("u", { toolOverrides: { sleep: { enabled: false }, echo: { name: "say", description: "Says text back" } }, policy: { "*": { deny: ["crash"] } }, ...extra });

  test("tools/list shows only the three meta tools; inner tools are not directly callable", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [up()] });
    assert.deepEqual(await names(r), ["call_tool", "describe_tool", "search_tools"]);
    const direct = await r.call("whoami");
    assert.equal(direct.result.isError, true);
    assert.equal(textOf(direct), 'Unknown tool "whoami"');
  });

  test("without searchMode nothing changes", async () => {
    const r = await startRouter({ upstreams: [up()] });
    assert.ok((await names(r)).includes("whoami"));
    assert.ok(!(await names(r)).includes("search_tools"));
  });

  test("search_tools ranks and describes with overridden names and descriptions", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [up()] });
    const hit = textOf(await r.call("search_tools", { query: "says text" }));
    assert.match(hit.split("\n")[0], /^say: Says text back$/);
    assert.equal(textOf(await r.call("search_tools", { query: "qqqq" })), "No tools match. Try other words.");
    assert.equal(textOf(await r.call("search_tools", { query: "whoami", limit: 1 })).split("\n").length, 1);
  });

  test("describe_tool returns the schema with the account selector; denied, disabled and original-name tools look unknown", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [up()] });
    const d = JSON.parse(textOf(await r.call("describe_tool", { name: "say" })));
    assert.equal(d.name, "say");
    assert.ok(d.inputSchema.properties.text && d.inputSchema.properties.account);
    const unknown = textOf(await r.call("describe_tool", { name: "zzz" }));
    for (const n of ["crash", "sleep", "echo"]) {
      const res = await r.call("describe_tool", { name: n });
      assert.equal(res.result.isError, true);
      assert.equal(textOf(res).replace(n, "zzz"), unknown);
    }
  });

  test("call_tool runs through the normal path (account selection) and refuses denied, disabled, renamed-away tools", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [up()] });
    assert.equal(textOf(await r.call("call_tool", { name: "say", arguments: { text: "hey" } })), "hey");
    const who = JSON.parse(textOf(await r.call("call_tool", { name: "whoami", arguments: { account: "b" } })));
    assert.equal(who.profile, "b");
    const unknown = textOf(await r.call("call_tool", { name: "zzz" }));
    for (const n of ["crash", "sleep", "echo", "search_tools", "call_tool"]) {
      const res = await r.call("call_tool", { name: n, arguments: { text: "x", ms: 1 } });
      assert.equal(res.result.isError, true);
      assert.equal(textOf(res).replace(n, "zzz"), unknown);
    }
    assert.equal(textOf(await r.call("call_tool", { name: "whoami", arguments: { account: "nope" } })).startsWith("Unknown account"), true);
  });

  test("a per-account deny holds through call_tool", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [fake("u", { policy: { b: { deny: ["echo"] } } })] });
    assert.equal(textOf(await r.call("call_tool", { name: "echo", arguments: { text: "ok", account: "a" } })), "ok");
    const res = await r.call("call_tool", { name: "echo", arguments: { text: "no", account: "b" } });
    assert.equal(res.result.isError, true);
    assert.match(textOf(res), /not permitted/);
  });

  test("requireAccount still applies to call_tool", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [fake("u", { requireAccount: true })] });
    const res = await r.call("call_tool", { name: "echo", arguments: { text: "x" } });
    assert.equal(res.result.isError, true);
    assert.match(textOf(res), /is required/);
  });

  test("bad meta arguments are errors, not crashes", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [up()] });
    for (const [n, a] of [["search_tools", {}], ["describe_tool", { name: 5 }], ["call_tool", {}], ["call_tool", { name: "say", arguments: [] }]])
      assert.equal((await r.call(n, a)).result.isError, true);
  });

  test("clashing tool names across upstreams are listed with their prefixes", async () => {
    const r = await startRouter({ searchMode: true, upstreams: [fake("a"), fake("b")] });
    const hit = textOf(await r.call("search_tools", { query: "echo" }));
    assert.match(hit, /^a__echo:/m);
    assert.match(hit, /^b__echo:/m);
    assert.equal(textOf(await r.call("call_tool", { name: "b__echo", arguments: { text: "z" } })), "z");
  });

  test("the index follows a late upstream that adds a clash prefix", async () => {
    const r = await startRouter({ searchMode: true, loadWaitMs: 200, upstreams: [fake("one"), fake("two", { accounts: ["x"], defaultAccount: "x", env: { FAKE_START_DELAY: "1500" } })] });
    assert.match(textOf(await r.call("search_tools", { query: "whoami" })), /^whoami:/m, "unique while two is loading");
    await new Promise((res) => setTimeout(res, 2500));
    const hit = textOf(await r.call("search_tools", { query: "whoami" }));
    assert.match(hit, /^one__whoami:/m);
    assert.match(hit, /^two__whoami:/m);
    assert.doesNotMatch(hit, /^whoami:/m);
  });

  test("searchMode must be a boolean", async () => {
    const r = await startRouter({ searchMode: "yes", upstreams: [fake("u")] }, { expectReady: false });
    assert.notEqual(await r.exited, 0);
    assert.match(r.log(), /searchMode must be true or false/);
  });
});

const names = async (r) => (await r.tools()).map((t) => t.name).sort();
