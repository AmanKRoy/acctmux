import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diff } from "../lib/reload.mjs";
import { makeScope } from "../lib/clients.mjs";
import { accountList } from "../lib/accounts.mjs";
import { resolveToken } from "../lib/config.mjs";

// Regression tests for the deep-review reload findings E2, E3, E4, E5, E18, E20 and E35.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-ereload-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const until = async (fn, what, ms = 8000) => {
  for (const t0 = Date.now(); ; await sleep(25)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
  }
};
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], ...extra });

async function startRouter(config, env = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  const write = (c) => { fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, ...c })); fs.chmodSync(file, 0o600); };
  write(config);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file, ...env }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  running.push(proc);
  await until(() => /router listening/.test(log) || (proc.exitCode !== null && Promise.reject(new Error("router exited: " + log))), "router start", 10000);
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const who = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); return JSON.parse(r.result.content[0].text); };
  const outcome = /reload \(SIGHUP\) (applied|rejected|failed)/g;
  const reload = async () => {
    const n = (log.match(outcome) ?? []).length;
    proc.kill("SIGHUP");
    await until(() => (log.match(outcome) ?? []).length > n, "reload outcome");
  };
  return { rpc, who, write, reload, log: () => log, tools: async () => (await rpc("tools/list")).result.tools.map((t) => t.name) };
}

describe("E2: client grants follow the current upstream names", () => {
  test("an upstream added later makes an existing 'b__echo' entry qualified", () => {
    let names = new Set(["a"]);
    const sc = makeScope({ slug: "c", upstreams: null, accounts: null, allow: new Set(["b__echo"]), deny: new Set(), upstreamNames: new Set(["a"]) }, () => names);
    assert.equal(sc.toolOk({ name: "a" }, "b__echo"), true, "no upstream b yet: a bare name");
    names = new Set(["a", "b"]);
    assert.equal(sc.toolOk({ name: "a" }, "b__echo"), false, "b exists now: the entry names b's echo only");
    assert.equal(sc.toolOk({ name: "b" }, "echo"), true);
  });
});

describe("E3: account order", () => {
  test("reordering object-form accounts makes the upstream changed (the first one is the implicit default)", () => {
    const cfg = (accounts) => ({ upstreams: [fake("u", { accounts })] });
    const p = diff(cfg({ one: {}, two: {} }), cfg({ two: {}, one: {} }), { processEnv: {} });
    assert.deepEqual(p.upstreams.changed, ["u"]);
    assert.deepEqual(diff(cfg({ one: {}, two: {} }), cfg({ one: {}, two: {} }), { processEnv: {} }).upstreams.keep, ["u"]);
  });

  test("a reload applies the new implicit default", async () => {
    const mk = (accounts) => ({ upstreams: [fake("u", { accounts, defaultAccount: "zzz" })] });
    const r = await startRouter(mk({ one: {}, two: {} }));
    assert.equal((await r.who("whoami")).profile, "one");
    r.write(mk({ two: {}, one: {} }));
    await r.reload();
    assert.equal((await r.who("whoami")).profile, "two");
  });
});

describe("E4: upstream order decides a tool-name collision", () => {
  test("a reload that reorders upstreams changes the winner", async () => {
    const a = fake("a", { env: { FAKE_USER: "from-a", FAKE_EXTRA: "b__whoami" }, accounts: ["x"], defaultAccount: "x" });
    const b = fake("b", { env: { FAKE_USER: "from-b" }, accounts: ["x"], defaultAccount: "x", prefix: "always" });
    const r = await startRouter({ upstreams: [a, b] });
    const text = async () => (await r.rpc("tools/call", { name: "b__whoami", arguments: {} })).result.content[0].text;
    assert.equal(await text(), "b__whoami", "a's literal tool (plain text answer) wins while a is first");
    r.write({ upstreams: [b, a] });
    await r.reload();
    assert.equal(JSON.parse(await text()).user, "from-b", "b's whoami wins once b is first");
  });
});

describe("scanned accounts", () => {
  const scanDir = (name) => {
    const dir = fs.mkdtempSync(path.join(TMP, `${name}-`));
    const marker = path.join(dir, "marker");
    fs.writeFileSync(marker, "");
    return { dir, marker, mk: (profile) => { fs.mkdirSync(path.join(dir, "profiles", profile), { recursive: true }); fs.writeFileSync(path.join(dir, "profiles", profile, "marker"), ""); } };
  };

  test("E5: with no account left, prompts and resources start nothing", async () => {
    const s = scanDir("e5");
    const pids = path.join(s.dir, "pids");
    const r = await startRouter({ upstreams: [fake("a", { defaultAccount: "default", accounts: { root: s.dir, marker: "marker", profilesDir: "profiles" }, env: { FAKE_RESOURCES: "1", FAKE_PID_FILE: pids } })] });
    assert.ok((await r.rpc("tools/list")).result.tools.length);
    const started = () => fs.readFileSync(pids, "utf8").trim().split("\n").length;
    const before = started();
    fs.unlinkSync(s.marker);
    assert.equal((await r.rpc("tools/list")).result.tools.length, 0);
    assert.deepEqual((await r.rpc("prompts/list")).result.prompts, []);
    assert.ok((await r.rpc("prompts/get", { name: "greet" })).error, "prompts/get is refused");
    assert.deepEqual((await r.rpc("resources/list")).result.resources, []);
    assert.equal(started(), before, "no worker was started");
  });

  test("E18: removing the account that refreshes the tool list hands the refresh to a live one", async () => {
    const s = scanDir("e18");
    s.mk("two");
    const more = path.join(s.dir, "more");
    const r = await startRouter({ upstreams: [fake("a", { defaultAccount: "default", toolsTtlMs: 100, accounts: { root: s.dir, marker: "marker", profilesDir: "profiles" }, env: { FAKE_TOOLS_FILE: more } })] });
    await r.who("whoami", { account: "default" });
    fs.unlinkSync(s.marker);
    await r.reload();
    await r.who("whoami", { account: "two" });
    fs.writeFileSync(more, "fresh\n");
    await until(async () => { await sleep(150); return (await r.tools()).includes("fresh"); }, "the added tool to appear");
  });

  test("E35: a profile named like the default account does not list it twice", () => {
    const s = scanDir("e35");
    s.mk("default");
    s.mk("other");
    const names = accountList({ defaultAccount: "default", accounts: { root: s.dir, marker: "marker", profilesDir: "profiles" } }).map((a) => a.name);
    assert.deepEqual(names, ["default", "other"]);
  });
});

describe("E20: a reload is validated like a startup", () => {
  test("resolveToken throws what startup would exit on", () => {
    assert.throws(() => resolveToken({ auth: { token: "tiny" } }), /at least 16/);
    assert.throws(() => resolveToken({ auth: {} }), /holds no token/);
    assert.equal(resolveToken({}), null);
    assert.ok(resolveToken({ auth: { token: "x".repeat(20) } }).hash.length === 32);
  });

  test("a config with a short auth token is refused and the old one keeps serving", async () => {
    const mk = (user, extra = {}) => ({ upstreams: [fake("u", { env: { FAKE_USER: user }, accounts: ["a"] })], ...extra });
    const r = await startRouter(mk("old"));
    assert.equal((await r.who("whoami")).user, "old");
    r.write(mk("new", { auth: { token: "tiny" } }));
    await r.reload();
    assert.match(r.log(), /reload \(SIGHUP\) rejected/);
    assert.match(r.log(), /at least 16/);
    assert.equal((await r.who("whoami")).user, "old", "the upstream change was not applied");
  });
});
