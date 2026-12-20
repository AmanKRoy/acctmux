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

import { visibleTools, validateToolOverrides, overrideWarnings } from "../lib/overrides.mjs";

const textOf = (r) => r.result.content[0].text;
const names = async (r) => (await r.tools()).map((t) => t.name).sort();

describe("validateToolOverrides", () => {
  const run = (o) => { const errs = []; validateToolOverrides(o, (m) => errs.push(m)); return errs; };
  test("accepts valid overrides and undefined", () => {
    assert.deepEqual(run(undefined), []);
    assert.deepEqual(run({ a: { name: "b", description: "d", enabled: true }, c: { enabled: false } }), []);
  });
  test("rejects bad shapes, names, unknown keys, duplicate targets", () => {
    assert.equal(run([]).length, 1);
    assert.equal(run({ a: "x" }).length, 1);
    assert.equal(run({ a: { name: "has space" } }).length, 1);
    assert.equal(run({ a: { name: "x__y" } }).length, 1);
    assert.equal(run({ a: { enabled: "no" } }).length, 1);
    assert.match(run({ a: { nmae: "x" } })[0], /did you mean "name"/);
    assert.match(run({ a: { name: "z" }, b: { name: "z" } })[0], /already the new name/);
  });
  test("search mode's meta tool names are reserved", () => {
    for (const n of ["search_tools", "describe_tool", "call_tool"]) assert.match(run({ a: { name: n } })[0], /reserved for search mode/);
  });
  test("a disabled tool's rename does not count as a duplicate", () => {
    assert.deepEqual(run({ a: { name: "z", enabled: false }, b: { name: "z" } }), []);
  });
});

describe("overrideWarnings", () => {
  const real = new Set(["a", "b"]);
  const pool = new Map([["p", { name: "p", tools: new Set(["x"]) }]]);
  test("override key that names no tool", () => {
    const w = overrideWarnings({ name: "u", toolOverrides: { a: { enabled: false }, typo: { enabled: false } }, policy: {} }, new Map(), real);
    assert.equal(w.length, 1);
    assert.match(w[0], /unknown tool "typo"/);
  });
  test("policy and pool entries naming a rename target", () => {
    const u = { name: "u", toolOverrides: { a: { name: "x" } }, policy: { "*": { deny: ["x", "b"] } } };
    const w = overrideWarnings(u, pool, real);
    assert.equal(w.length, 2);
    assert.ok(w.every((m) => /uses renamed name "x"; use the original name "a"/.test(m)));
  });
  test("no warnings for a clean config", () => {
    assert.deepEqual(overrideWarnings({ name: "u", toolOverrides: { a: { name: "x" } }, policy: { "*": { deny: ["a"] } } }, new Map(), real), []);
  });
});

describe("visibleTools", () => {
  const mk = (toolOverrides) => ({ u: { name: "u", toolOverrides }, baseTools: [{ name: "a", description: "da" }, { name: "b", description: "db" }] });
  test("rename, description and disable apply; original tool objects stay untouched", () => {
    const s = mk({ a: { name: "x", description: "new" }, b: { enabled: false } });
    const v = visibleTools(s);
    assert.deepEqual(v.map((x) => [x.name, x.description, x.tool.name]), [["x", "new", "a"]]);
  });
  test("rename onto another tool's name is refused (renamed tool dropped)", () => {
    const v = visibleTools(mk({ a: { name: "b" } }));
    assert.deepEqual(v.map((x) => x.tool.name), ["b"]);
  });
  test("swap is allowed", () => {
    const v = visibleTools(mk({ a: { name: "b" }, b: { name: "a" } }));
    assert.deepEqual(v.map((x) => [x.tool.name, x.name]), [["a", "b"], ["b", "a"]]);
  });
  test("a prototype key is not an override", () => {
    const s = { u: { name: "u", toolOverrides: {} }, baseTools: [{ name: "constructor" }] };
    assert.deepEqual(visibleTools(s).map((x) => x.name), ["constructor"]);
  });
});

describe("tool overrides in the router", () => {
  test("rename and description show in tools/list; original name and disabled tool are unknown", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { echo: { name: "say", description: "Says text back" }, sleep: { enabled: false } } })] });
    const list = await r.tools();
    const say = list.find((t) => t.name === "say");
    assert.equal(say.description, "Says text back");
    assert.ok(say.inputSchema.properties.text, "schema of the original tool is kept");
    assert.ok(say.inputSchema.properties.account, "account selector is still added");
    assert.ok(!list.some((t) => t.name === "echo" || t.name === "sleep"));
    assert.ok(list.some((t) => t.name === "whoami"));
    assert.equal(textOf(await r.call("say", { text: "hi" })), "hi");
    const unknown = await r.call("nothing-here");
    for (const n of ["echo", "sleep"]) {
      const res = await r.call(n, { text: "x", ms: 1 });
      assert.equal(res.result.isError, true);
      assert.equal(textOf(res), `Unknown tool "${n}"`);
      assert.equal(textOf(res).replace(n, "nothing-here"), textOf(unknown));
    }
  });

  test("policy runs on the ORIGINAL name: denying echo hides its renamed tool", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { echo: { name: "say" } }, policy: { "*": { deny: ["echo"] } } })] });
    assert.ok(!(await names(r)).includes("say"));
    assert.equal((await r.call("say", { text: "x" })).result.isError, true);
    assert.equal((await r.call("echo", { text: "x" })).result.isError, true);
  });

  test("policy naming the NEW name does not match: allow list keyed on the original", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { echo: { name: "say" } }, policy: { "*": { allow: ["say", "whoami"] } } })] });
    assert.deepEqual(await names(r), ["whoami"]);
  });

  test("a denied tool renamed onto an allowed tool's name cannot take its place", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { sleep: { name: "echo" } }, policy: { "*": { deny: ["sleep"] } } })] });
    assert.equal(textOf(await r.call("echo", { text: "real" })), "real");
  });

  test("a rename that clashes with another tool is dropped, the other tool keeps its name", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { whoami: { name: "echo" } } })] });
    const list = await r.tools();
    assert.equal(list.filter((t) => t.name === "echo").length, 1);
    assert.ok(!list.some((t) => t.name === "whoami"));
    assert.equal(textOf(await r.call("echo", { text: "real" })), "real");
    assert.match(r.log(), /clashes with another tool/);
  });

  test("works with prefix always and with clash prefixing across upstreams", async () => {
    const r = await startRouter({ upstreams: [
      fake("a", { prefix: "always", toolOverrides: { echo: { name: "say" } } }),
      fake("b", { toolOverrides: { echo: { name: "shout" } } }),
      fake("c"),
    ] });
    const n = await names(r);
    assert.ok(n.includes("a__say") && !n.includes("say") && !n.includes("a__echo"));
    assert.ok(n.includes("shout") && n.includes("echo"), "renaming one upstream's echo removes the clash");
    assert.equal(textOf(await r.call("a__say", { text: "q" })), "q");
    assert.equal(textOf(await r.call("shout", { text: "w" })), "w");
    assert.equal((await r.call("a__echo", { text: "x" })).result.isError, true);
    assert.equal(textOf(await r.call("echo", { text: "e" })), "e");
  });

  test("load warns about a typo'd override key and about policy using the new name", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { ech0: { enabled: false }, echo: { name: "say" } }, policy: { "*": { deny: ["say"] } } })] });
    await r.tools();
    assert.match(r.log(), /toolOverrides of upstream u names unknown tool "ech0"/);
    assert.match(r.log(), /uses renamed name "say"; use the original name "echo"/);
  });

  test("config refuses a meta tool name as rename target", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { echo: { name: "call_tool" } } })] }, { expectReady: false });
    assert.notEqual(await r.exited, 0);
    assert.match(r.log(), /reserved for search mode/);
  });

  test("renamed tool works with an explicit account", async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: { whoami: { name: "me" } } })] });
    assert.equal((await r.who("me", { account: "b" })).profile, "b");
  });

  for (const [why, overrides, re] of [
    ["duplicate rename targets", { echo: { name: "z" }, whoami: { name: "z" } }, /already the new name/],
    ["bad name", { echo: { name: "a b" } }, /"name" must match/],
    ["unknown key", { echo: { rename: "z" } }, /unknown key "rename"/],
  ]) test(`config refuses ${why}`, async () => {
    const r = await startRouter({ upstreams: [fake("u", { toolOverrides: overrides })] }, { expectReady: false });
    assert.notEqual(await r.exited, 0);
    assert.match(r.log(), re);
  });
});
