import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { diff, childKey, spawnSpec } from "../lib/reload.mjs";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-reload-"));
const running = [];
// lib/reloader.mjs pulls in lib/runtime.mjs, which loads the operator's config on import (and exits without one): point it at a fixture.
const BOOT = path.join(TMP, "boot.json");
fs.writeFileSync(BOOT, JSON.stringify({ upstreams: [{ name: "fx", command: process.execPath, accounts: ["a"] }] }), { mode: 0o600 });
const prevEnv = { c: process.env.ACCTMUX_CONFIG, t: process.env.ACCTMUX_TOKEN };
process.env.ACCTMUX_CONFIG = BOOT;
delete process.env.ACCTMUX_TOKEN;
const { mergePools } = await import("../lib/reloader.mjs");
if (prevEnv.c === undefined) delete process.env.ACCTMUX_CONFIG; else process.env.ACCTMUX_CONFIG = prevEnv.c;
if (prevEnv.t !== undefined) process.env.ACCTMUX_TOKEN = prevEnv.t;
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], prefix: "always", ...extra });
const cfgOf = (upstreams, extra = {}) => ({ upstreams, ...extra });

describe("reload plan (pure)", () => {
  const env = { PATH: "/bin", SECRET: "x" };
  const opts = { processEnv: env };
  const base = () => cfgOf([fake("one", { env: { FAKE_USER: "u1" } }), fake("two")]);
  const names = (l) => l.map((x) => (typeof x === "string" ? x : `${x.upstream}/${x.account}`)).sort();

  test("unchanged config keeps everything", () => {
    const p = diff(base(), base(), opts);
    assert.deepEqual(p.upstreams, { keep: ["one", "two"], start: [], stop: [], changed: [] });
    assert.deepEqual(names(p.accounts.keep), ["one/a", "one/b", "two/a", "two/b"]);
    assert.deepEqual([p.accounts.start, p.accounts.stop, p.accounts.changed], [[], [], []]);
  });

  test("key order in the config does not matter", () => {
    const a = cfgOf([fake("one", { env: { A: "1", B: "2" } })]);
    const b = cfgOf([{ ...fake("one", { env: { B: "2", A: "1" } }) }]);
    assert.deepEqual(diff(a, b, opts).upstreams.keep, ["one"]);
  });

  test("env change replaces the child (the key covers env)", () => {
    const n = base();
    n.upstreams[0].env.FAKE_USER = "other";
    const p = diff(base(), n, opts);
    assert.deepEqual(p.upstreams.changed, ["one"]);
    assert.deepEqual(names(p.accounts.changed), ["one/a", "one/b"]);
    assert.deepEqual(names(p.accounts.keep), ["two/a", "two/b"]);
  });

  test("per-account env change replaces only that account", () => {
    const o = cfgOf([fake("one", { accounts: { a: { env: { T: "1" } }, b: { env: { T: "2" } } } })]);
    const n = cfgOf([fake("one", { accounts: { a: { env: { T: "1" } }, b: { env: { T: "3" } } } })]);
    const p = diff(o, n, opts);
    assert.deepEqual(names(p.accounts.changed), ["one/b"]);
    assert.deepEqual(names(p.accounts.keep), ["one/a"]);
  });

  test("command, args, envPass, profileEnv and warmup change the key; callTimeoutMs and policy do not", () => {
    const k = (extra) => childKey({ ...fake("one"), ...extra }, "b", [{ name: "b", env: {} }], { PATH: "/bin", HOME: "/h" });
    const ref = k({});
    for (const extra of [{ command: "other" }, { args: ["x"] }, { envPass: "^PATH$" }, { profileEnv: "OTHER" }, { warmup: { tool: "t" } }, { authRequired: { message: "m" } }]) assert.notEqual(k(extra), ref, JSON.stringify(extra));
    for (const extra of [{ callTimeoutMs: 5 }, { policy: { "*": { deny: ["x"] } } }, { prefix: "conditional" }]) assert.equal(k(extra), ref, JSON.stringify(extra));
  });

  test("envPass change only matters through the resolved env", () => {
    const o = fake("one", { envPass: "^PATH$" }), n = fake("one", { envPass: "^(PATH)$" });
    assert.equal(childKey(o, "a", [], env), childKey(n, "a", [], env));
    assert.notEqual(childKey(o, "a", [], env), childKey(fake("one", { envPass: "^(PATH|SECRET)$" }), "a", [], env));
  });

  test("removed account is stopped, new account is started, the rest is kept", () => {
    const n = base();
    n.upstreams[0].accounts = ["b", "c"];
    n.upstreams[0].defaultAccount = "b";
    const p = diff(base(), n, opts);
    assert.deepEqual(names(p.accounts.stop), ["one/a"]);
    assert.deepEqual(names(p.accounts.start), ["one/c"]);
    assert.ok(names(p.accounts.changed).includes("one/b"), "defaultAccount moved, so profileEnv differs for b and a");
  });

  test("added and removed upstreams", () => {
    const n = cfgOf([fake("two"), fake("three")]);
    const p = diff(base(), n, opts);
    assert.deepEqual(p.upstreams, { keep: ["two"], start: ["three"], stop: ["one"], changed: [] });
    assert.deepEqual(names(p.accounts.stop), ["one/a", "one/b"]);
    assert.deepEqual(names(p.accounts.start), ["three/a", "three/b"]);
  });

  test("a live child is judged by the key it was spawned with, not the old config", () => {
    const n = base();
    const live = { one: { a: "spawned-with-something-else", b: childKey(base().upstreams[0], "b", undefined, env) } };
    const p = diff(base(), n, { ...opts, liveKey: (up, account) => live[up]?.[account] });
    assert.deepEqual(names(p.accounts.changed), ["one/a"]);
    assert.ok(names(p.accounts.keep).includes("one/b"));
  });

  test("pools with unchanged settings keep their live object, others are replaced", () => {
    const poolRaw = { members: ["a", "b"], strategy: "round-robin" };
    const oldPool = { name: "p", members: ["a", "b"], cursor: 1 }, otherOld = { name: "q", members: ["a"], cursor: 3 };
    const s = { u: { pools: { p: poolRaw, q: { members: ["a"] } } }, pools: new Map([["p", oldPool], ["q", otherOld]]) };
    const u = { pools: { p: { ...poolRaw }, q: { members: ["b"] }, r: { members: ["a"] } } };
    const fresh = new Map([["p", { name: "p", cursor: 0 }], ["q", { name: "q", cursor: 0 }], ["r", { name: "r", cursor: 0 }]]);
    const out = mergePools(s, u, fresh);
    assert.equal(out.get("p"), oldPool);
    assert.equal(out.get("q"), fresh.get("q"));
    assert.equal(out.get("r"), fresh.get("r"));
  });

  test("spawnSpec resolves {account}, profileEnv and per-account env like the real spawn", () => {
    const u = fake("one", { args: ["--p", "{account}"], env: { X: "{account}-x" }, accounts: { a: { env: { Y: "ya" } }, b: { env: { Y: "yb" } } } });
    const s = spawnSpec(u, "b", undefined, env);
    assert.deepEqual(s.args, ["--p", "b"]);
    assert.deepEqual(s.env, { PATH: "/bin", X: "b-x", Y: "yb", FAKE_PROFILE: "b" });
    assert.equal(spawnSpec(u, "a", undefined, env).env.FAKE_PROFILE, undefined);
  });
});

describe("reload config key", () => {
  const load = (reload) => {
    const f = path.join(TMP, `k-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify({ sdkRoot: SDK_ROOT, reload, upstreams: [fake("one")] }), { mode: 0o600 });
    const old = process.env.ACCTMUX_CONFIG;
    process.env.ACCTMUX_CONFIG = f;
    try { return loadConfig(); } finally { if (old === undefined) delete process.env.ACCTMUX_CONFIG; else process.env.ACCTMUX_CONFIG = old; }
  };
  test("accepts watch, graceMs, debounceMs", () => assert.deepEqual(load({ watch: true, graceMs: 10, debounceMs: 0 }).reload, { watch: true, graceMs: 10, debounceMs: 0 }));
  test("rejects unknown keys and bad types", () => {
    for (const bad of [{ wach: true }, { watch: "yes" }, { graceMs: -1 }, "x"]) assert.throws(() => load(bad), (e) => e instanceof ConfigInvalid && /reload/.test(e.message), JSON.stringify(bad));
  });
});

async function startRouter(config, extra = {}, { link = false } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  // Write beside the file and rename over it: a watcher must never read a truncated, half-written config.
  const write = (c) => { fs.writeFileSync(`${file}.tmp`, typeof c === "string" ? c : JSON.stringify({ port, sdkRoot: SDK_ROOT, ...c }), { mode: 0o600 }); fs.renameSync(`${file}.tmp`, file); };
  write(config);
  let conf = file;
  if (link === "same") { conf = path.join(TMP, `same-${port}.json`); fs.symlinkSync(file, conf); } // link and target share a directory
  else if (link) { const d = path.join(TMP, `link-${port}`); fs.mkdirSync(d); conf = path.join(d, "config.json"); fs.symlinkSync(file, conf); }
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: conf, ...extra }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  running.push(proc);
  await until(() => /router listening/.test(log) || (proc.exitCode !== null && Promise.reject(new Error("router exited: " + log))), "router start", 10000);
  const url = `http://[::1]:${port}/mcp`;
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const who = async (name, args = {}) => { const r = await rpc("tools/call", { name, arguments: args }); return JSON.parse(r.result.content[0].text); };
  const count = (re) => (log.match(re) ?? []).length;
  const reload = async (reason = "SIGHUP") => {
    const n = count(new RegExp(`reload \\(${reason}\\) (applied|rejected|failed)`, "g"));
    proc.kill("SIGHUP");
    await until(() => count(new RegExp(`reload \\(${reason}\\) (applied|rejected|failed)`, "g")) > n, "reload outcome");
  };
  return { port, proc, rpc, who, write, file, conf, reload, log: () => log, count, tools: async () => (await rpc("tools/list")).result.tools.map((t) => t.name) };
}

test("SIGHUP keeps unchanged children, replaces changed ones, adds an account, and survives a bad config", async () => {
  const one = (extra = {}) => fake("one", { env: { FAKE_USER: "v1" }, ...extra });
  const two = (extra = {}) => fake("two", { env: { FAKE_USER: "t1" }, ...extra });
  const r = await startRouter(cfgOf([one(), two()]));
  const a1 = await r.who("one__whoami", { account: "a" });
  const t1 = await r.who("two__whoami", { account: "a" });
  assert.equal(t1.user, "t1");
  const notWanted = await r.rpc("tools/call", { name: "one__whoami", arguments: { account: "c" } });
  assert.match(notWanted.result.content[0].text, /Unknown account/);

  // Add account c to "one" (child a must survive) and change env of "two" (its child must be replaced).
  r.write(cfgOf([one({ accounts: { a: {}, b: {}, c: { env: { FAKE_USER: "cc" } } } }), two({ env: { FAKE_USER: "t2" }, callTimeoutMs: 1234 })]));
  await r.reload();
  assert.match(r.log(), /reload \(SIGHUP\) applied/);

  const a2 = await r.who("one__whoami", { account: "a" });
  assert.equal(a2.pid, a1.pid, "unchanged child keeps its pid");
  assert.ok(alive(a1.pid));
  assert.equal(a2.calls, a1.calls + 1, "its state (call counter) survived");
  const c = await r.who("one__whoami", { account: "c" });
  assert.equal(c.user, "cc");
  const t2 = await r.who("two__whoami", { account: "a" });
  assert.equal(t2.user, "t2", "env change is applied");
  assert.notEqual(t2.pid, t1.pid);
  await until(() => !alive(t1.pid), "replaced child to be stopped");

  // An invalid config (typo key) is refused and the old one keeps serving.
  r.write({ upstreams: [one({ comand: "x" })] });
  await r.reload();
  assert.match(r.log(), /reload \(SIGHUP\) rejected/);
  assert.match(r.log(), /comand/);
  assert.equal(r.proc.exitCode, null, "router still running");
  assert.equal((await r.who("one__whoami", { account: "a" })).pid, a1.pid);
  assert.equal((await r.who("one__whoami", { account: "c" })).user, "cc");

  // Broken JSON too.
  r.write("{ nope");
  await r.reload();
  assert.equal((await r.who("two__whoami", { account: "a" })).user, "t2");
  assert.equal(r.proc.exitCode, null);
});

test("removed account and removed upstream stop their children; tools/list follows", async () => {
  const r = await startRouter(cfgOf([fake("one"), fake("two", { accounts: ["a"] })]));
  const b = await r.who("one__whoami", { account: "b" });
  const t = await r.who("two__whoami", { account: "a" });
  assert.ok((await r.tools()).includes("two__whoami"));
  r.write(cfgOf([fake("one", { accounts: ["a"] })]));
  await r.reload();
  await until(() => !alive(b.pid) && !alive(t.pid), "removed children to stop");
  assert.ok(!(await r.tools()).includes("two__whoami"));
  const gone = await r.rpc("tools/call", { name: "one__whoami", arguments: { account: "b" } });
  assert.match(gone.result.content[0].text, /Unknown account/);
});

test("an in-flight call finishes before its replaced child is closed", async () => {
  const mk = (user) => fake("one", { env: { FAKE_USER: user }, accounts: ["a"] });
  const r = await startRouter(cfgOf([mk("old")]));
  const first = await r.who("one__whoami", { account: "a" });
  const slow = r.rpc("tools/call", { name: "one__sleep", arguments: { account: "a", ms: 1200 } });
  await sleep(200);
  r.write(cfgOf([mk("new")]));
  await r.reload();
  assert.ok(alive(first.pid), "old child still alive while its call runs");
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "new", "new calls use the new child");
  assert.equal((await slow).result.content[0].text, "sleep", "in-flight call completed");
  await until(() => !alive(first.pid), "old child to close after its call");
});

test("restart-only settings are refused with a warning, upstream changes still apply", async () => {
  const r = await startRouter(cfgOf([fake("one", { env: { FAKE_USER: "x" }, accounts: ["a"] })]));
  await r.who("one__whoami", { account: "a" });
  r.write(cfgOf([fake("one", { env: { FAKE_USER: "y" }, accounts: ["a"] })], { port: r.port + 1, idleMs: 5000 }));
  await r.reload();
  assert.match(r.log(), /restart required for port, idleMs/);
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "y", "still served on the old port");
});

test("reload.watch applies a file change after a debounce, ignoring unchanged writes", async () => {
  const mk = (u) => fake("one", { env: { FAKE_USER: u }, accounts: ["a"] });
  const r = await startRouter(cfgOf([mk("w1")], { reload: { watch: true, debounceMs: 50 } }));
  assert.match(r.log(), /watching/);
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "w1");
  r.write(cfgOf([mk("w2")], { reload: { watch: true, debounceMs: 50 } }));
  // Generous deadlines: under load the fs event and the debounce can lag well past their nominal times.
  await until(() => r.count(/reload \(file change\) applied/g) === 1, "watch reload", 30000);
  await until(async () => (await r.who("one__whoami", { account: "a" })).user === "w2", "w2 to be served", 30000);
  r.write(cfgOf([mk("w2")], { reload: { watch: true, debounceMs: 50 } }));
  await sleep(1000);
  assert.equal(r.count(/reload \(file change\)/g), 1, "identical rewrite is ignored");
});

test("a rejected reload does not block the next one", async () => {
  const mk = (u) => fake("one", { env: { FAKE_USER: u }, accounts: ["a"] });
  const r = await startRouter(cfgOf([mk("g1")]));
  await r.who("one__whoami", { account: "a" });
  r.write("{ nope");
  await r.reload();
  r.write(cfgOf([mk("g2")]));
  await r.reload();
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "g2");
});

test("a selector that clashes with a cached tool argument rejects the whole reload", async () => {
  const mk = (extra) => fake("one", { accounts: ["a"], env: { FAKE_ACCT_TOOL: "1" }, selector: "sel", ...extra });
  const r = await startRouter(cfgOf([mk({})]));
  await r.who("one__whoami", { account: "a", sel: "a" }).catch(() => {});
  r.write(cfgOf([mk({ selector: "account", callTimeoutMs: 99 })]));
  await r.reload();
  assert.match(r.log(), /reload \(SIGHUP\) rejected/);
  assert.match(r.log(), /already has an argument named "account"/);
  const t = (await r.rpc("tools/list")).result.tools.find((x) => x.name === "one__whoami");
  assert.ok(t.inputSchema.properties.sel, "old selector still in effect");
});

test("a child replaced while it starts finishes the waiting call and leaves no failure behind", async () => {
  const mk = (u) => fake("one", { env: { FAKE_USER: u, FAKE_START_DELAY: "800" } });
  const r = await startRouter(cfgOf([mk("s1")]));
  await r.who("one__whoami", { account: "a" });
  const slow = r.who("one__whoami", { account: "b" });
  await sleep(250);
  r.write(cfgOf([mk("s2")]));
  await r.reload();
  assert.equal((await slow).user, "s1", "waiting call was served, not failed");
  assert.equal((await r.who("one__whoami", { account: "b" })).user, "s2");
  assert.doesNotMatch(r.log(), /Failed to start/);
});

test("a symlinked config is watched, including editor-style replacement of the target", async () => {
  const mk = (u) => fake("one", { env: { FAKE_USER: u }, accounts: ["a"] });
  const conf = (u) => cfgOf([mk(u)], { reload: { watch: true, debounceMs: 50 } });
  const r = await startRouter(conf("l1"), {}, { link: true });
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "l1");
  const tmp = `${r.file}.swp`;
  fs.writeFileSync(tmp, JSON.stringify({ port: r.port, sdkRoot: SDK_ROOT, ...conf("l2") }), { mode: 0o600 });
  fs.renameSync(tmp, r.file);
  await until(() => r.count(/reload \(file change\) applied/g) >= 1, "watch reload through symlink");
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "l2");
});

test("a symlinked config whose target is in the same directory notices the link being replaced", async () => {
  const mk = (u) => fake("one", { env: { FAKE_USER: u }, accounts: ["a"] });
  const conf = (u) => cfgOf([mk(u)], { reload: { watch: true, debounceMs: 50 } });
  const r = await startRouter(conf("s1"), {}, { link: "same" });
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "s1");
  const next = path.join(TMP, `next-${r.port}.json`);
  fs.writeFileSync(next, JSON.stringify({ port: r.port, sdkRoot: SDK_ROOT, ...conf("s2") }), { mode: 0o600 });
  const tmpLink = `${r.conf}.new`;
  fs.symlinkSync(next, tmpLink);
  fs.renameSync(tmpLink, r.conf); // atomic retarget of the link itself; no file named like the old target changes
  await until(() => r.count(/reload \(file change\) applied/g) >= 1, "watch reload after the link was replaced");
  assert.equal((await r.who("one__whoami", { account: "a" })).user, "s2");
});

test("a reload that only changes a tool description or a risk gate still notifies listening clients", async () => {
  const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
  const up = (extra = {}) => fake("fk", { accounts: ["a"], ...extra });
  const r = await startRouter(cfgOf([up()]));
  const seen = [];
  const client = new Client({ name: "t", version: "1" }, { versionNegotiation: { mode: "auto" }, listChanged: { tools: { onChanged: (err, tools) => { if (!err && tools) seen.push(tools); } } } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://[::1]:${r.port}/mcp`)));
  running.push({ kill: () => client.close().catch(() => {}) });
  try {
    await client.listTools();
    r.write(cfgOf([up({ toolOverrides: { echo: { description: "brand new words" } } })]));
    await r.reload();
    await until(() => seen.some((t) => t.some((x) => x.description === "brand new words")), "list_changed after a description-only reload", 5000);
    const before = seen.length;
    r.write(cfgOf([up({ toolOverrides: { echo: { description: "brand new words" } }, requireAccount: true })]));
    await r.reload();
    await until(() => seen.length > before, "list_changed after a requireAccount-only reload", 5000);
  } finally { await client.close().catch(() => {}); }
});
