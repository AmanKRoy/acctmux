import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classify, gated, gateError } from "../lib/risk.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-risk-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const fake = (extra = {}) => ({ name: "f", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], env: { FAKE_RISK: "1" }, ...extra });

async function start(upstream, { expectFail = false } = {}) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, upstreams: [upstream] }), { mode: 0o600 });
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  running.push(proc);
  if (expectFail) { await new Promise((r) => proc.on("exit", r)); return { log }; }
  const t0 = Date.now();
  while (!/router listening/.test(log)) {
    if (proc.exitCode !== null) throw new Error("router exited early: " + log);
    if (Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await new Promise((r) => setTimeout(r, 25));
  }
  let id = 0;
  const rpc = async (method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text);
  };
  const call = async (name, args = {}) => (await rpc("tools/call", { name, arguments: args })).result;
  return { rpc, call, log: () => log };
}

test("classify: annotations, MCP defaults, fail safe", () => {
  assert.equal(classify({ name: "t", annotations: { readOnlyHint: true } }), "read");
  assert.equal(classify({ name: "t", annotations: { readOnlyHint: false, destructiveHint: false } }), "write");
  assert.equal(classify({ name: "t", annotations: { destructiveHint: false } }), "write");
  assert.equal(classify({ name: "t", annotations: { readOnlyHint: false, destructiveHint: true } }), "destructive");
  assert.equal(classify({ name: "t", annotations: { readOnlyHint: true, destructiveHint: true } }), "destructive");
  assert.equal(classify({ name: "t", annotations: { idempotentHint: true } }), "destructive");
  assert.equal(classify({ name: "t" }), "destructive");
  assert.equal(classify({ name: "t", annotations: { readOnlyHint: "yes" } }), "destructive");
});

test("classify: overrides win over annotations, destructive over readOnly", () => {
  const ro = { name: "t", annotations: { readOnlyHint: true } };
  assert.equal(classify(ro, { destructive: ["t"] }), "destructive");
  assert.equal(classify({ name: "t" }, { readOnly: ["t"] }), "read");
  assert.equal(classify({ name: "t" }, { readOnly: ["t"], destructive: ["t"] }), "destructive");
});

test("gated and gateError honour requireAccountFor levels", () => {
  const w = { name: "w", annotations: { destructiveHint: false } }, r = { name: "r", annotations: { readOnlyHint: true } }, d = { name: "d" };
  const u = (requireAccountFor) => ({ name: "f", selector: "account", requireAccountFor });
  assert.deepEqual([r, w, d].map((t) => gated(u(undefined), t)), [false, false, false]);
  assert.deepEqual([r, w, d].map((t) => gated(u("none"), t)), [false, false, false]);
  assert.deepEqual([r, w, d].map((t) => gated(u("destructive"), t)), [false, false, true]);
  assert.deepEqual([r, w, d].map((t) => gated(u("write"), t)), [false, true, true]);
  assert.match(gateError(u("destructive"), d, undefined, ["a", "b"]), /"account" is required.*a, b/);
  assert.equal(gateError(u("destructive"), d, "a", ["a"]), undefined);
});

test("router: destructive and unannotated calls need the selector, read-only keep the default", async () => {
  const r = await start(fake({ requireAccountFor: "destructive" }));
  const refused = await r.call("nuke");
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /"account" is required.*a, b/);
  assert.equal((await r.call("liar")).isError, true);
  assert.equal((await r.call("echo", { text: "x" })).isError, true);
  assert.equal((await r.call("nuke", { account: "b" })).content[0].text, "nuke");
  assert.equal((await r.call("nuke", { account: null })).isError, true, "null selector must not fall back to the default account");
  assert.equal((await r.call("nuke", { account: 5 })).isError, true);
  assert.equal((await r.call("peek")).content[0].text, "peek");
  assert.equal((await r.call("tweak")).content[0].text, "tweak");
});

test("router: tools/list marks the selector required without a default for gated tools only", async () => {
  const r = await start(fake({ requireAccountFor: "destructive" }));
  const tools = Object.fromEntries((await r.rpc("tools/list")).result.tools.map((t) => [t.name, t]));
  assert.deepEqual(tools.nuke.inputSchema.required, ["account"]);
  assert.equal(tools.nuke.inputSchema.properties.account.default, undefined);
  assert.equal(tools.peek.inputSchema.properties.account.default, "a");
  assert.equal(tools.peek.inputSchema.required.includes("account"), false);
  assert.deepEqual(tools.nuke.annotations, { readOnlyHint: false, destructiveHint: true });
});

test("router: default off keeps the old behaviour", async () => {
  const r = await start(fake());
  assert.equal((await r.call("nuke")).content[0].text, "nuke");
});

test("router: requireAccountFor write also gates write tools; risk overrides apply", async () => {
  const r = await start(fake({ requireAccountFor: "write", risk: { readOnly: ["liar"], destructive: ["peek"] } }));
  assert.equal((await r.call("tweak")).isError, true);
  assert.equal((await r.call("liar")).content[0].text, "liar");
  assert.equal((await r.call("peek")).isError, true);
});

test("router: a pool name counts as choosing an account", async () => {
  const r = await start(fake({ requireAccountFor: "destructive", pools: { both: { strategy: "round-robin", members: ["a", "b"], failoverMatch: "quota", tools: ["nuke"] } } }));
  assert.equal((await r.call("nuke", { account: "both" })).content[0].text, "nuke");
  assert.equal((await r.call("nuke")).isError, true);
});

test("config: bad requireAccountFor and risk values are rejected", async () => {
  for (const bad of [{ requireAccountFor: "always" }, { risk: { readOnly: "x" } }, { risk: { nope: [] } }, { risk: [] }]) {
    const { log } = await start(fake(bad), { expectFail: true });
    assert.match(log, /requireAccountFor|risk/, JSON.stringify(bad));
  }
});
