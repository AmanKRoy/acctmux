import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactMessage as redact, buildStatus } from "../lib/status.mjs";
import { inc, render, resetMetrics, MAX_SERIES } from "../lib/metrics.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-status-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const TOKEN = "tok-0123456789abcdefghij";
const SECRET = "envsecret-value-42";

async function start(config, token) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, ...config }), { mode: 0o600 });
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file, ...(token ? { ACCTMUX_TOKEN: token } : {}) }, stdio: ["ignore", "ignore", "pipe"] });
  running.push(proc);
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  for (const t0 = Date.now(); !/router listening/.test(log); await new Promise((r) => setTimeout(r, 25))) if (Date.now() - t0 > 10000) throw new Error("no start: " + log);
  // node:http, not fetch: fetch will not send a forged Host or Origin header.
  const get = (p, headers = {}) => new Promise((resolve, reject) => {
    const req = http.get({ host: "::1", port, path: p, headers }, (res) => { let t = ""; res.on("data", (d) => { t += d; }); res.on("end", () => resolve({ status: res.statusCode, text: async () => t })); });
    req.on("error", reject);
  });
  const rpc = (method, params, id = 1) => fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) }).then((r) => r.text());
  return { port, get, rpc, proc };
}

const upstream = (extra = {}) => ({ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", env: { FAKE_USER: SECRET }, defaultAccount: "a", accounts: { a: {}, b: { env: { FAKE_FAIL_START: "1" } } }, ...extra });

test("redact strips token-shaped text and configured values, and stays short", () => {
  const out = redact(`failed Bearer abc.def.ghi1234 ghp_${"a1B2".repeat(10)} token=zzzzz1 https://user:pw@host/x ${SECRET} Zk3Qw9Xc2Vb7Nm4Lp8Hj5Gf1Dt6Ys0Ra3Ue9Ii2\nline2`, [SECRET]);
  for (const bad of ["abc.def.ghi1234", "a1B2a1B2", "zzzzz1", "user:pw", SECRET, "Zk3Qw9Xc2Vb7", "\n"]) assert.ok(!out.includes(bad), `${bad} leaked in ${out}`);
  assert.ok(redact("x".repeat(500) + " y y").length <= 210);
  assert.equal(redact("spawn ENOENT"), "spawn ENOENT");
});

test("redact catches quoted JSON tokens and PEM bodies, and is linear on adversarial input", () => {
  const out = redact('{"token":"abc12345"} and {"password": "hunter2hunter2"}');
  assert.ok(!out.includes("abc12345") && !out.includes("hunter2"), out);
  const pem = redact("boom -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY----- tail");
  assert.ok(!pem.includes("MIIEvQ"), pem);
  for (const input of ["a-".repeat(50000), "token".repeat(20000), "x=".repeat(50000), "-----BEGIN PRIVATE KEY-----".repeat(4000)]) {
    const t0 = performance.now();
    redact(input, ["secretvalue"]);
    assert.ok(performance.now() - t0 < 200, `slow on ${input.slice(0, 12)}: ${performance.now() - t0} ms`);
  }
});

test("buildStatus redacts a resolved env value that is not in the raw config", () => {
  const s = { u: { name: "up", env: { API_KEY: "{account}-x" }, accounts: ["a"] }, children: new Map(), failures: new Map([["a", { at: 1, n: 1, err: new Error("died with resolvedvalue123 here") }]]), authBroken: new Map(), cool: new Map() };
  const text = JSON.stringify(buildStatus(new Map([["up", s]]), 2, () => ({ API_KEY: "resolvedvalue123" })));
  assert.ok(!text.includes("resolvedvalue123"), text);
});

test("buildStatus reports accounts, failures, auth failures and pool cooldowns without env values", () => {
  const now = Date.now();
  const s = {
    u: { name: "up", env: { API_KEY: SECRET }, accounts: { a: { env: {} }, b: { env: { AUTH_T: "other-secret-value" } } }, command: "cmd-should-not-appear", args: ["--arg-should-not-appear"] },
    children: new Map([["a", {}]]),
    failures: new Map([["b", { at: now, n: 2, err: new Error(`bad start ${SECRET}`) }]]),
    authBroken: new Map([["a", "login needed"]]),
    pools: new Map([["p", { name: "p", members: ["a", "b"] }]]),
    cool: new Map([["a", { until: now + 60000 }], ["b", { until: now - 1 }]]),
    baseTools: [{ name: "t" }],
  };
  const st = buildStatus(new Map([["up", s]]), now);
  const up = st.upstreams[0];
  assert.equal(up.toolCount, 1);
  assert.deepEqual(up.accounts.map((a) => [a.name, a.running]), [["a", true], ["b", false]]);
  assert.equal(up.accounts[1].lastStartFailure.count, 2);
  assert.equal(up.accounts[0].authFailure, "login needed");
  assert.equal(up.pools[0].members[0].cooldownUntil, new Date(now + 60000).toISOString());
  assert.equal(up.pools[0].members[1].cooldownUntil, null);
  const text = JSON.stringify(st);
  for (const bad of [SECRET, "other-secret-value", "cmd-should-not-appear", "arg-should-not-appear"]) assert.ok(!text.includes(bad));
  assert.ok(st.version && st.uptimeSeconds >= 0);
});

test("metrics render Prometheus text and cap the number of series", () => {
  resetMetrics();
  inc("acctmux_calls_total", { upstream: "u", tool: 't"x\n', outcome: "ok" });
  inc("acctmux_calls_total", { upstream: "u", tool: 't"x\n', outcome: "ok" });
  const text = render([{ name: "acctmux_pool_cooldown_members", labels: { upstream: "u" }, value: 3 }]);
  assert.match(text, /# TYPE acctmux_calls_total counter/);
  assert.match(text, /acctmux_calls_total\{upstream="u",tool="t\\"x\\n",outcome="ok"\} 2/);
  assert.match(text, /acctmux_pool_cooldown_members\{upstream="u"\} 3/);
  for (let i = 0; i < MAX_SERIES + 50; i++) inc("acctmux_calls_total", { upstream: "u", tool: `t${i}`, outcome: "ok" });
  const lines = render().split("\n").filter((l) => l.startsWith("acctmux_calls_total"));
  assert.ok(lines.length <= MAX_SERIES + 4);
  assert.ok(lines.some((l) => l.includes('tool="other"')));
  resetMetrics();
});

test("one noisy metric cannot hide another, and upstream-only metrics never fold", () => {
  resetMetrics();
  for (let i = 0; i < MAX_SERIES + 50; i++) inc("acctmux_calls_total", { upstream: "u", tool: `t${i}`, outcome: "ok" });
  for (let i = 0; i < MAX_SERIES + 50; i++) inc("acctmux_child_starts_total", { upstream: `up${i}` });
  inc("acctmux_calls_total", { upstream: "other-up", tool: "zzz", outcome: "tool_error" });
  const text = render();
  assert.match(text, /acctmux_calls_total\{upstream="other-up",tool="other",outcome="tool_error"\} 1/);
  assert.match(text, /acctmux_child_starts_total\{upstream="up1049"\} 1/);
  assert.ok(!/overflow/.test(text));
  resetMetrics();
});

test("metric labels are cut by code point and never hold a lone surrogate", () => {
  resetMetrics();
  inc("m", { v: "😀".repeat(150) });
  inc("m", { v: "a".repeat(99) + "😀" });
  inc("m", { v: "x\ud800y" });
  const text = render();
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text));
  assert.ok(text.includes(`v="${"😀".repeat(100)}"`));
  resetMetrics();
});

test("/_status is cached for a second", async () => {
  const r = await start({ upstreams: [upstream()] });
  await new Promise((res) => setTimeout(res, 300));
  const a = await (await r.get("/_status")).text();
  const b = await (await r.get("/_status")).text();
  assert.equal(a, b);
});

test("healthz is open, readyz/status/metrics need the bearer token, nothing secret in /_status", async () => {
  const r = await start({ upstreams: [upstream()], auth: {} }, TOKEN);
  const h = await r.get("/_healthz");
  assert.equal(h.status, 200);
  assert.equal((await h.text()).trim(), "ok");
  for (const p of ["/_readyz", "/_status", "/metrics"]) {
    assert.equal((await r.get(p)).status, 401, p);
    assert.equal((await r.get(p, { Authorization: "Bearer wrong-token-0000000000" })).status, 401, p);
    assert.equal((await r.get(p, { Authorization: `Bearer ${TOKEN}`, Origin: "http://evil.example" })).status, 403, p);
    assert.equal((await r.get(p, { Authorization: `Bearer ${TOKEN}`, Host: "evil.example" })).status, 403, p);
  }
  const auth = { Authorization: `Bearer ${TOKEN}` };
  await new Promise((res) => setTimeout(res, 300));
  assert.equal((await r.get("/_readyz", auth)).status, 200);
  assert.equal((await fetch(`http://[::1]:${r.port}/_status`, { method: "POST", headers: auth })).status, 405);
  // A call to the account that cannot start records a failure.
  await r.rpc("tools/call", { name: "whoami", arguments: { account: "b" } });
  const body = await (await r.get("/_status", auth)).text();
  const st = JSON.parse(body);
  assert.equal(st.upstreams[0].name, "fk");
  assert.equal(st.upstreams[0].toolCount > 0, true);
  const b = st.upstreams[0].accounts.find((a) => a.name === "b");
  assert.equal(b.running, false);
  assert.ok(b.lastStartFailure.message.length > 0 && b.lastStartFailure.message.length < 250);
  for (const bad of [TOKEN, SECRET, FAKE, "FAKE_FAIL_START", "FAKE_USER"]) assert.ok(!body.includes(bad), `${bad} leaked`);
  const m = await (await r.get("/metrics", auth)).text();
  assert.match(m, /acctmux_child_starts_total\{upstream="fk"\} \d+/);
  assert.match(m, /acctmux_calls_total\{upstream="fk",tool="whoami",outcome="router_error"\} 1/);
  assert.match(m, /acctmux_child_failures_total\{upstream="fk"\} 1/);
  assert.ok(!m.includes(TOKEN) && !m.includes(SECRET));
});

test("without auth configured the ops endpoints answer, and readyz is 503 while no upstream loaded", async () => {
  const r = await start({ upstreams: [upstream({ accounts: { b: { env: { FAKE_FAIL_START: "1" } } }, defaultAccount: "b" })] });
  assert.equal((await r.get("/_healthz")).status, 200);
  assert.equal((await r.get("/_readyz")).status, 503);
  assert.equal((await r.get("/_status")).status, 200);
});
