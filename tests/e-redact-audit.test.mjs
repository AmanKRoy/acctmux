import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redact, redactResult, redactValue, PLACEHOLDER } from "../lib/redact.mjs";
import { createAudit } from "../lib/audit.mjs";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-e-redact-audit-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
};
const fake = (extra = {}) => ({ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a"], ...extra });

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
  const reload = async () => {
    const n = (log.match(/reload \(SIGHUP\) applied/g) ?? []).length;
    proc.kill("SIGHUP");
    await until(() => (log.match(/reload \(SIGHUP\) applied/g) ?? []).length > n, "reload");
  };
  return { rpc, write, reload, log: () => log, proc };
}

describe("E7: standalone Basic and Bearer credentials", () => {
  test("alphabetic credentials are redacted, prose after the scheme is kept", () => {
    for (const s of ["Basic dXNlcjpwYXNz", "Bearer abcdefghijklmnop", "got Bearer opaquetokenvalue here"]) {
      const out = redact(s);
      assert.ok(!/dXNlcjpwYXNz|abcdefghijklmnop|opaquetokenvalue/.test(out), `${s} -> ${out}`);
    }
    for (const s of ["Bearer authentication", "Basic authentication is weak", "Bearer token"]) assert.equal(redact(s), s);
  });
});

describe("E8: Cookie headers", () => {
  test("every pair of a Cookie or Set-Cookie header goes, not just the first", () => {
    for (const s of ["Cookie: id=first123; other=second456; third=ccc789", "set-cookie: sid=abc123; Path=/; secondpart=zzz999; HttpOnly"]) {
      const out = redact(`before\n${s}\nafter`);
      assert.ok(!/first123|second456|ccc789|abc123|zzz999/.test(out), out);
      assert.ok(out.startsWith("before\n") && out.endsWith("\nafter"), out);
    }
  });
  test("adversarial inputs stay fast (500 KB)", () => {
    const cases = ["Cookie: " + "a=b;".repeat(125000), ("Cookie: x=1;\n").repeat(38000), "Cookie:".repeat(70000), "cookie ".repeat(70000), "Basic ".repeat(80000), "Bearer ".repeat(70000), "Basic " + "a".repeat(499000), ("Basic " + "a".repeat(9) + " ").repeat(40000)];
    for (const c of cases) {
      const t0 = Date.now();
      assert.equal(typeof redact(c.slice(0, 500000)), "string");
      assert.ok(Date.now() - t0 < 2000, `slow: ${Date.now() - t0} ms for ${c.slice(0, 15)}`);
    }
  });
});

describe("E30: an unscannable string fails the whole result", () => {
  const big = "x".repeat(1024 * 1024 + 1);
  test("redactResult turns the envelope into an error result", () => {
    for (const r of [{ content: [{ type: "text", text: big }] }, { content: [{ type: "text", text: "ok" }], structuredContent: { a: [big] } }]) {
      const out = redactResult(r);
      assert.equal(out.isError, true);
      assert.deepEqual(out.content, [{ type: "text", text: PLACEHOLDER }]);
      assert.equal(out.structuredContent, undefined);
    }
    assert.throws(() => redactValue({ contents: [{ text: big }] }));
  });
  test("a normal result is unchanged", () => assert.deepEqual(redactResult({ content: [{ type: "text", text: "fine" }] }), { content: [{ type: "text", text: "fine" }] }));
});

describe("E9: config errors never echo a value", () => {
  // loadConfig reads the file named by ACCTMUX_CONFIG.
  const load = (cfg) => {
    const f = path.join(TMP, `e9-${Math.random().toString(36).slice(2)}.json`);
    fs.writeFileSync(f, JSON.stringify(cfg), { mode: 0o600 });
    const prev = process.env.ACCTMUX_CONFIG;
    process.env.ACCTMUX_CONFIG = f;
    try { return loadConfig(); } finally { if (prev === undefined) delete process.env.ACCTMUX_CONFIG; else process.env.ACCTMUX_CONFIG = prev; fs.rmSync(f, { force: true }); }
  };
  test("auth.token wrapped in an array or object", () => {
    for (const bad of [["synthetic-invalid-value"], { v: "synthetic-invalid-value" }, 12345678]) {
      const cfg = { auth: { token: bad }, upstreams: [{ name: "u", command: "x", accounts: ["a"] }] };
      assert.throws(() => load(cfg), (e) => e instanceof ConfigInvalid && /auth\.token/.test(e.message) && !/synthetic-invalid-value|12345678/.test(e.message), JSON.stringify(bad));
    }
  });
  test("other mistyped values name only their type", () => {
    const cfg = { maxBody: "synthetic-invalid-value", host: "synthetic-invalid-value", upstreams: [{ name: "u", command: "x", accounts: ["a"], callTimeoutMs: "synthetic-invalid-value" }] };
    assert.throws(() => load(cfg), (e) => e instanceof ConfigInvalid && /maxBody/.test(e.message) && !/synthetic-invalid-value/.test(e.message));
  });
});

describe("E28 / E29: audit bounds", () => {
  const dir = fs.mkdtempSync(path.join(TMP, "audit-"));
  const lines = (f) => fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  test("a record of multibyte strings never takes a file past maxBytes", async () => {
    const f = path.join(dir, "a.jsonl");
    const a = createAudit({ file: f, chain: true, maxBytes: 1024 });
    const wide = "界".repeat(128);
    a.record({ upstream: wide, tool: wide, exposed: wide, requested: wide, account: wide, outcome: "ok", ms: 1, args: {} });
    a.record({ tool: "small", args: {} });
    await a.flush();
    for (const x of [f, f + ".1"]) if (fs.existsSync(x)) assert.ok(fs.statSync(x).size <= 1024, `${x}: ${fs.statSync(x).size}`);
    assert.ok(lines(f).some((l) => l.tool === "small"));
  });
  test("a final dropped-record count is written by flush", async () => {
    const f = path.join(dir, "b.jsonl");
    const a = createAudit({ file: f });
    for (let i = 0; i < 1002; i++) a.record({ tool: "t", args: {} });
    await a.flush();
    const all = lines(f);
    assert.equal(all.filter((l) => l.tool === "t").length, 1000);
    assert.equal(all.find((l) => l.dropped)?.dropped, 2);
    await a.flush();
    assert.equal(lines(f).filter((l) => l.dropped).length, 1);
  });
});

describe("E31: router-made errors go through redaction", () => {
  test("an unknown account selector holding a secret is not echoed", async () => {
    const r = await startRouter({ redactResults: true, upstreams: [fake({ accounts: ["a", "b"] })] });
    for (const sel of ["password=syntheticvalue", "token=abcdefgh12345"]) {
      const res = (await r.rpc("tools/call", { name: "echo", arguments: { account: sel, text: "x" } })).result;
      assert.equal(res.isError, true);
      assert.ok(!/syntheticvalue|abcdefgh12345/.test(JSON.stringify(res)), JSON.stringify(res));
    }
    const unknown = (await r.rpc("tools/call", { name: "password=syntheticvalue", arguments: {} })).result;
    assert.ok(!JSON.stringify(unknown).includes("syntheticvalue"), JSON.stringify(unknown));
  });
  test("with redaction off the message is unchanged", async () => {
    const r = await startRouter({ upstreams: [fake({ accounts: ["a", "b"] })] });
    const res = (await r.rpc("tools/call", { name: "echo", arguments: { account: "password=syntheticvalue", text: "x" } })).result;
    assert.match(res.content[0].text, /syntheticvalue/);
  });
});

describe("E6: redaction is decided once per request", () => {
  test("a reload that turns scrubbing off does not unscrub a read in flight", async () => {
    const mk = (on) => ({ upstreams: [fake({ redactResults: on, accounts: { a: {}, slow: { env: { FAKE_START_DELAY: "400" } } }, env: { FAKE_RESOURCES: "1" } })] });
    const r = await startRouter(mk(true));
    const uri = `acctmux://fk/slow/${encodeURIComponent("fake:///file?password=syntheticvalue")}`;
    const pending = r.rpc("resources/read", { uri });
    await sleep(150); // the slow child is starting; the read was admitted with scrubbing on
    r.write(mk(false));
    await r.reload();
    const res = await pending;
    assert.ok(!JSON.stringify(res).includes("syntheticvalue"), JSON.stringify(res));
  });
});
