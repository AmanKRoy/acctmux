import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// One real router, one temp config, a few calls through the authenticated HTTP pipeline:
// scoped client + searchMode + audit + rateLimit + redactResults together.
const HERE = import.meta.dirname;
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-e2e-"));
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const TOK = { ro: "readonly-token-0123456789", rw: "readwrite-token-0123456789" };
const GH = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
let proc;
after(() => { proc?.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const up = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a"], ...extra });

test("scoped clients through search, audit, redaction and per-client rate limits", async () => {
  const port = await freePort();
  const audit = path.join(TMP, "audit.jsonl");
  const cfg = path.join(TMP, "config.json");
  fs.writeFileSync(cfg, JSON.stringify({
    port, sdkRoot: SDK_ROOT, searchMode: true, redactResults: true, audit: { file: audit },
    upstreams: [up("fk", { rateLimit: { perMinute: 1, burst: 2 } }), up("zz")],
    clients: { ro: { tokenSha256: sha(TOK.ro), upstreams: ["fk"] }, rw: { tokenSha256: sha(TOK.rw), upstreams: ["fk"] } },
  }), { mode: 0o600 });
  proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, HOME: TMP, ACCTMUX_CONFIG: cfg, ACCTMUX_EXIT_WITH_PARENT: "1" }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  for (const t0 = Date.now(); !/router listening/.test(log); await new Promise((r) => setTimeout(r, 25))) {
    if (proc.exitCode !== null || Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
  }
  let id = 0;
  const rpc = async (slug, token, method, params = {}) => {
    const r = await fetch(`http://[::1]:${port}/mcp/${slug}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line ? line.slice(5) : text).result;
  };
  const call = (slug, token, name, args) => rpc(slug, token, "tools/call", { name: "call_tool", arguments: { name, arguments: args } });

  // searchMode: a scoped client sees only the three search tools, finds only in-scope tools and cannot call out-of-scope ones.
  const list = await rpc("ro", TOK.ro, "tools/list");
  assert.deepEqual(list.tools.map((t) => t.name).sort(), ["call_tool", "describe_tool", "search_tools"]);
  const found = (await rpc("ro", TOK.ro, "tools/call", { name: "search_tools", arguments: { query: "echo", limit: 50 } })).content[0].text;
  assert.match(found, /^echo:/m);
  assert.ok(!/zz__/.test(found), found);
  for (const name of ["zz__echo", "fk__echo"]) assert.equal((await call("ro", TOK.ro, name, { text: "x" })).isError, true, name);

  // Redaction applies to a call result, and the audit line carries the client slug (and never the secret).
  const echoed = await call("ro", TOK.ro, "echo", { text: `token ${GH}` });
  assert.ok(!echoed.isError && !JSON.stringify(echoed).includes(GH), JSON.stringify(echoed));

  // Rate limit is per client: ro spent one token above, burst is 2, so its third call is refused while rw still has its own bucket.
  assert.ok(!(await call("ro", TOK.ro, "echo", { text: "2" })).isError);
  const limited = await call("ro", TOK.ro, "echo", { text: "3" });
  assert.equal(limited.isError, true);
  assert.match(limited.content[0].text, /Retry after/);
  assert.ok(!(await call("rw", TOK.rw, "echo", { text: "rw" })).isError);

  let lines = [];
  for (const t0 = Date.now(); Date.now() - t0 < 3000; await new Promise((r) => setTimeout(r, 50))) {
    lines = fs.existsSync(audit) ? fs.readFileSync(audit, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    if (lines.some((l) => l.client === "rw")) break;
  }
  assert.ok(!JSON.stringify(lines).includes(GH));
  const mine = lines.filter((l) => l.tool === "echo");
  assert.ok(mine.length >= 4, JSON.stringify(lines));
  assert.ok(mine.every((l) => l.client === "ro" || l.client === "rw"), JSON.stringify(mine));
  assert.ok(mine.some((l) => l.client === "ro" && l.outcome === "rate_limited"), JSON.stringify(mine));
  assert.ok(mine.some((l) => l.client === "rw" && l.outcome === "ok"), JSON.stringify(mine));
});
