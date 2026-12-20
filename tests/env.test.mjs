import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandVars, isForbiddenEnv, stripRouterSecrets } from "../lib/env.mjs";
import { PRESETS } from "../lib/presets.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-envtest-"));
const running = [];
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });

const fake = (extra = {}) => ({ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a"], ...extra });
const writeCfg = (config) => {
  const file = path.join(TMP, `cfg-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify({ sdkRoot: SDK_ROOT, ...config }), { mode: 0o600 });
  return file;
};
const baseEnv = (file, env = {}) => ({ PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: file, ...env });

// Runs the router just to see whether the config loads; returns exit status and stderr.
function tryConfig(config, env = {}) {
  const r = spawnSync(process.execPath, [ROUTER], { env: baseEnv(writeCfg({ port: 1, ...config }), env), encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
  return { status: r.status, err: r.stderr };
}

async function start(config, env = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, [ROUTER], { env: baseEnv(writeCfg({ port, ...config }), env), stdio: ["ignore", "ignore", "pipe"] });
  running.push(proc);
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  const t0 = Date.now();
  while (!/router listening/.test(log)) {
    if (proc.exitCode !== null) throw new Error("router exited early: " + log);
    if (Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await new Promise((r) => setTimeout(r, 25));
  }
  let id = 0;
  const rpc = async (method, params = {}, token) => {
    const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const envget = async (name, token) => JSON.parse((await rpc("tools/call", { name: "envget", arguments: { name } }, token)).result.content[0].text);
  return { rpc, envget, log: () => log };
}

after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

describe("expandVars", () => {
  const run = (s, env) => { const errs = []; const out = expandVars(s, (m) => errs.push(m), env); return { out, errs }; };
  test("expands set variables, defaults and escapes", () => {
    assert.equal(run("a-${X}-b", { X: "1" }).out, "a-1-b");
    assert.equal(run("${X:-dflt}", {}).out, "dflt");
    assert.equal(run("${X:-dflt}", { X: "" }).out, "dflt");
    assert.equal(run("${X:-dflt}", { X: "v" }).out, "v");
    assert.equal(run("${X}", { X: "" }).out, "");
    assert.equal(run("$${X} and $HOME and {account}", { X: "1" }).out, "${X} and $HOME and {account}");
    assert.equal(run("${A}${B}", { A: "1", B: "2" }).out, "12");
  });
  test("unset and malformed references are reported by name", () => {
    const r = run("x ${NOPE_VAR}", {});
    assert.equal(r.errs.length, 1);
    assert.match(r.errs[0], /NOPE_VAR/);
    assert.equal(run("${1bad}", {}).errs.length, 1);
    assert.equal(run("${unterminated", {}).errs.length, 1);
  });
});

test("forbidden list covers code-loading variables and not PATH", () => {
  for (const k of ["NODE_OPTIONS", "LD_PRELOAD", "ld_library_path", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "ENV", "PYTHONSTARTUP", "PERL5OPT", "RUBYOPT", "JAVA_TOOL_OPTIONS"]) assert.ok(isForbiddenEnv(k), k);
  for (const k of ["PATH", "TAVILY_API_KEY", "ENVIRONMENT", "HOME"]) assert.ok(!isForbiddenEnv(k), k);
});

test("stripRouterSecrets removes the token under any case", () => {
  assert.deepEqual(stripRouterSecrets({ ACCTMUX_TOKEN: "x", acctmux_token: "y", A: "1" }), { A: "1" });
});

test("the google-workspace preset still passes NODE_OPTIONS and loads", () => {
  assert.match("NODE_OPTIONS", new RegExp(PRESETS["google-workspace"].envPass));
  const r = tryConfig({ upstreams: [{ preset: "google-workspace" }] });
  assert.doesNotMatch(r.err, /refused|allowUnsafeEnv|invalid/i);
});

describe("config validation", () => {
  test("forbidden key in upstream env and account env is refused with every problem listed", () => {
    const r = tryConfig({ upstreams: [fake({ env: { NODE_OPTIONS: "--require /x.js", LD_PRELOAD: "/x.so" }, accounts: { a: { env: { PYTHONSTARTUP: "/x.py" } } } })] });
    assert.equal(r.status, 1);
    assert.match(r.err, /env\.NODE_OPTIONS/);
    assert.match(r.err, /env\.LD_PRELOAD/);
    assert.match(r.err, /accounts\.a\.env\.PYTHONSTARTUP/);
    assert.match(r.err, /allowUnsafeEnv/);
    assert.doesNotMatch(r.err, /--require/);
  });
  test("allowUnsafeEnv opts out per key and is validated", () => {
    assert.doesNotMatch(tryConfig({ upstreams: [fake({ env: { NODE_OPTIONS: "--max-old-space-size=512" }, allowUnsafeEnv: ["node_options"] })] }, {}).err, /refused|allowUnsafeEnv/);
    const still = tryConfig({ upstreams: [fake({ env: { NODE_OPTIONS: "x", LD_PRELOAD: "y" }, allowUnsafeEnv: ["NODE_OPTIONS"] })] });
    assert.match(still.err, /LD_PRELOAD/);
    assert.doesNotMatch(still.err, /env\.NODE_OPTIONS/);
    assert.match(tryConfig({ upstreams: [fake({ allowUnsafeEnv: "NODE_OPTIONS" })] }).err, /allowUnsafeEnv.*list/);
  });
  test("unset variable is an error naming the key path and variable, collected with others", () => {
    const r = tryConfig({ upstreams: [fake({ env: { TOKEN: "${ACCTMUX_TEST_UNSET_1}" }, args: [FAKE, "${ACCTMUX_TEST_UNSET_2}"] })] });
    assert.equal(r.status, 1);
    assert.match(r.err, /upstreams\[0\] \(fk\): env\.TOKEN needs environment variable ACCTMUX_TEST_UNSET_1/);
    assert.match(r.err, /args\[1\] needs environment variable ACCTMUX_TEST_UNSET_2/);
  });
  test("a secret in the environment never appears in log output", () => {
    const r = tryConfig({ upstreams: [fake({ env: { A: "${SECRET_FOR_TEST}", B: "${NOPE_B}" } })] }, { SECRET_FOR_TEST: "s3cr3t-value-xyz" });
    assert.doesNotMatch(r.err, /s3cr3t-value-xyz/);
  });
});

describe("running router", () => {
  test("child never receives ACCTMUX_TOKEN even when envPass matches it", async () => {
    const token = "t".repeat(32);
    const r = await start({ upstreams: [fake({ env: { FAKE_ENVTOOL: "1" }, envPass: "^(PATH|HOME|ACCTMUX_.*|MARK_.*)$" })] }, { ACCTMUX_TOKEN: token, MARK_X: "visible", ACCTMUX_OTHER: "o" });
    assert.equal(await r.envget("MARK_X", token), "visible");
    assert.equal(await r.envget("ACCTMUX_OTHER", token), "o");
    assert.equal(await r.envget("ACCTMUX_TOKEN", token), null);
  });
  test("child does not get the token when the config env sets it from ${VAR}", async () => {
    const token = "u".repeat(32);
    const r = await start({ upstreams: [fake({ env: { ACCTMUX_TOKEN: "${ACCTMUX_TOKEN}", FAKE_ENVTOOL: "1" } })] }, { ACCTMUX_TOKEN: token });
    assert.equal(await r.envget("ACCTMUX_TOKEN", token), null);
  });
  test("${VAR} expands in command, args, env and account env; escape stays literal", async () => {
    const r = await start({ upstreams: [fake({
      command: "${ACCTMUX_T_NODE}",
      args: ["${ACCTMUX_T_FAKE}"],
      env: { FAKE_ENVTOOL: "1", E1: "pre-${ACCTMUX_T_V}", E2: "${ACCTMUX_T_MISSING:-fallback}", E3: "$${ACCTMUX_T_V}" },
      accounts: { a: { env: { E4: "acct-${ACCTMUX_T_V}-{account}" } } },
    })] }, { ACCTMUX_T_NODE: process.execPath, ACCTMUX_T_FAKE: FAKE, ACCTMUX_T_V: "val" });
    assert.equal(await r.envget("E1"), "pre-val");
    assert.equal(await r.envget("E2"), "fallback");
    assert.equal(await r.envget("E3"), "${ACCTMUX_T_V}");
    assert.equal(await r.envget("E4"), "acct-val-a");
  });
  test("an allowed NODE_OPTIONS reaches the child; a preset-style envPass pass-through works", async () => {
    const r = await start({ upstreams: [fake({ env: { NODE_OPTIONS: "--no-warnings", FAKE_ENVTOOL: "1" }, allowUnsafeEnv: ["NODE_OPTIONS"] })] });
    assert.equal(await r.envget("NODE_OPTIONS"), "--no-warnings");
    const r2 = await start({ upstreams: [fake({ envPass: "^(PATH|HOME|NODE_OPTIONS)$", env: { FAKE_ENVTOOL: "1" } })] }, { NODE_OPTIONS: "--no-warnings" });
    assert.equal(await r2.envget("NODE_OPTIONS"), "--no-warnings");
  });
});
