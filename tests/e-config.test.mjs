import { test, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, ConfigInvalid } from "../lib/config.mjs";
import { visibleTools } from "../lib/overrides.mjs";

// Regression tests for the E-config fix round (E26, E36, E37, E38, E40).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-econfig-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });
let n = 0;
const up = (extra = {}) => ({ name: "one", command: "x", accounts: ["a"], ...extra });

function load(user) {
  const f = path.join(TMP, `cfg-${n++}.json`);
  fs.writeFileSync(f, JSON.stringify({ sdkRoot: path.join(HERE, ".."), upstreams: [up()], ...user }), { mode: 0o600 });
  const old = { c: process.env.ACCTMUX_CONFIG, t: process.env.ACCTMUX_TOKEN };
  process.env.ACCTMUX_CONFIG = f;
  delete process.env.ACCTMUX_TOKEN;
  try { return { cfg: loadConfig(), errors: [] }; }
  catch (e) { if (!(e instanceof ConfigInvalid)) throw e; return { errors: e.errors }; }
  finally { for (const [k, v] of [["ACCTMUX_CONFIG", old.c], ["ACCTMUX_TOKEN", old.t]]) if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
const errs = (user) => load(user).errors.join("\n");

describe("E26: rename onto a disabled tool's name", () => {
  const s = (toolOverrides) => ({ u: { name: "up", toolOverrides }, baseTools: [{ name: "echo", description: "e" }, { name: "whoami", description: "w" }] });
  test("the renamed tool is not exposed under the disabled original name", () => {
    const names = visibleTools(s({ echo: { enabled: false }, whoami: { name: "echo" } })).map((x) => x.name);
    assert.deepEqual(names, []);
  });
  test("an ordinary rename and a disabled tool still work", () => {
    assert.deepEqual(visibleTools(s({ echo: { enabled: false }, whoami: { name: "me" } })).map((x) => x.name), ["me"]);
  });
});

describe("config validation", () => {
  test("E36: a non-string selectorDescription is refused", () => {
    assert.match(errs({ upstreams: [up({ selectorDescription: 42 })] }), /selectorDescription.*string/);
    assert.equal(load({ upstreams: [up({ selectorDescription: "Which one" })] }).errors.length, 0);
  });
  test("E37: pool errors are listed even when another upstream field is bad", () => {
    const e = errs({ upstreams: [up({ bad: true, pools: { p: { members: [] } } })] });
    assert.match(e, /unknown key "bad"/);
    assert.match(e, /pool "p"/);
  });
  test("E38: comment keys are allowed inside a policy map and dropped", () => {
    const { cfg, errors } = load({ upstreams: [up({ policy: { _comment: "text", "//": ["x"], $note: 1, a: { deny: ["t"] } } })] });
    assert.deepEqual(errors, []);
    assert.deepEqual(Object.keys(cfg.upstreams[0].policy), ["a"]);
    assert.match(errs({ upstreams: [up({ policy: { a: "no" } })] }), /policy "a"/);
  });
});

describe("E40: resource cursors", () => {
  const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
  const parse = (text) => { const l = text.split("\n").find((x) => x.startsWith("data:")); return JSON.parse(l ? l.slice(5) : text); };
  const cur = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  test("non-canonical encodings, extra fields and unknown upstreams are refused", async () => {
    const port = await freePort();
    const file = path.join(TMP, `r-${port}.json`);
    fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: path.join(HERE, ".."), upstreams: [{ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a"], env: { FAKE_RESOURCES: "1" } }] }), { mode: 0o600 });
    const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
    running.push(proc);
    let log = "";
    proc.stderr.on("data", (d) => { log += d; });
    for (const t0 = Date.now(); !/router listening/.test(log); await new Promise((r) => setTimeout(r, 25))) if (Date.now() - t0 > 10000) throw new Error("no start: " + log);
    let id = 0;
    const rpc = async (method, params) => {
      const r = await fetch(`http://[::1]:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
      return parse(await r.text());
    };
    const first = await rpc("resources/list");
    const good = first.result.nextCursor;
    for (const c of [good + "!", good + "=", cur([{ u: "fk", bad: "p2" }]), cur([{ u: "nope", c: "p2" }])]) {
      assert.match((await rpc("resources/list", { cursor: c })).error?.message ?? "", /Invalid cursor/, c);
    }
    assert.equal((await rpc("resources/list", { cursor: good })).result.resources.length, 1);
    proc.kill("SIGKILL");
  });
});
