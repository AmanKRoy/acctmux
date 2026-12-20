import { test, before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadClients, checkBearer, parseEndpoint, makeScope, scopeSurface } from "../lib/clients.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROUTER = path.join(HERE, "..", "router.mjs");
const FAKE = path.join(HERE, "fake-upstream.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(HERE, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-clients-"));
const running = [];
after(() => { for (const p of running) p.kill("SIGKILL"); fs.rmSync(TMP, { recursive: true, force: true }); });

const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex");
const fake = (name, extra = {}) => ({ name, command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", profileEnv: "FAKE_PROFILE", defaultAccount: "a", accounts: ["a", "b"], ...extra });
const parseMessage = (text) => { const line = text.split("\n").find((l) => l.startsWith("data:")); return JSON.parse(line ? line.slice(5) : text); };

const TOK = { root: "root-token-0123456789abcdef", ro: "readonly-token-0123456789", other: "other-token-0123456789ab", files: "from-file-token-0123456789" };

async function startRouter(config) {
  const port = await freePort();
  const file = path.join(TMP, `cfg-${port}.json`);
  fs.writeFileSync(file, JSON.stringify({ port, sdkRoot: SDK_ROOT, ...config }));
  fs.chmodSync(file, 0o600);
  const proc = spawn(process.execPath, [ROUTER], { env: { PATH: process.env.PATH, ACCTMUX_EXIT_WITH_PARENT: "1", HOME: TMP, ACCTMUX_CONFIG: file }, stdio: ["ignore", "ignore", "pipe"] });
  let log = "";
  proc.stderr.on("data", (d) => { log += d; });
  running.push(proc);
  const t0 = Date.now();
  while (!/router listening/.test(log)) {
    if (proc.exitCode !== null) throw new Error("router exited early: " + log);
    if (Date.now() - t0 > 10000) throw new Error("router did not start: " + log);
    await new Promise((r) => setTimeout(r, 25));
  }
  let id = 0;
  // Returns { status, headers, text, body } for POST <path> with an optional bearer token.
  const post = async (p, token, method = "tools/list", params = {}, headers = {}) => {
    const r = await fetch(`http://[::1]:${port}${p}`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await r.text();
    return { status: r.status, headers: Object.fromEntries([...r.headers].filter(([k]) => k !== "date")), text, body: r.status === 200 ? parseMessage(text) : null };
  };
  return { port, proc, post, log: () => log };
}

describe("loadClients (unit)", () => {
  const run = (raw, names = ["fk"]) => { const errors = []; const m = loadClients(raw, names, (e) => errors.push(e)); return { m, errors }; };

  test("valid client with hash", () => {
    const { m, errors } = run({ ro: { tokenSha256: sha(TOK.ro), upstreams: ["fk"], accounts: { fk: ["a"] }, deny: ["crash"] } });
    assert.deepEqual(errors, []);
    assert.equal(m.get("ro").hash.toString("hex"), sha(TOK.ro));
  });
  test("rejects plaintext token, bad slug, unknown upstream, bad hash, both token forms, duplicates", () => {
    const h = sha(TOK.ro);
    const { errors } = run({
      a: { token: "x".repeat(20) },
      "Bad Slug": { tokenSha256: h },
      b: { tokenSha256: "zz" },
      c: { tokenSha256: h, tokenFile: "/x" },
      d: { tokenSha256: h, upstreams: ["nope"] },
      e: { tokenSha256: h },
    });
    const all = errors.join("\n");
    assert.match(all, /clients\.a: unknown key "token"/);
    assert.match(all, /slug must match/);
    assert.match(all, /64 hex/);
    assert.match(all, /exactly one of/);
    assert.match(all, /unknown upstream "nope"/);
    assert.match(all, /same token as clients\.d/);
  });
  test("a FIFO as tokenFile is rejected without blocking", () => {
    const f = path.join(TMP, "fifo-token");
    execFileSync("mkfifo", [f]);
    const code = `import { loadClients } from ${JSON.stringify(path.join(HERE, "..", "lib", "clients.mjs"))};
      const errs = []; loadClients({ x: { tokenFile: ${JSON.stringify(f)} } }, [], (e) => errs.push(e)); console.log(errs.join());`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 4000, encoding: "utf8" });
    assert.equal(r.error, undefined, "loadClients hung on a FIFO");
    assert.match(r.stdout, /not a regular file/);
  });
  test("tokenFile must be mode 600", () => {
    const f = path.join(TMP, "tok");
    fs.writeFileSync(f, TOK.files); fs.chmodSync(f, 0o644);
    assert.match(run({ x: { tokenFile: f } }).errors.join(), /readable by others/);
    fs.chmodSync(f, 0o600);
    const { m, errors } = run({ x: { tokenFile: f } });
    assert.deepEqual(errors, []);
    assert.equal(m.get("x").hash.toString("hex"), sha(TOK.files));
  });
  test("accounts without upstreams limits the client to the upstreams named in accounts", () => {
    const { m, errors } = run({ x: { tokenSha256: sha(TOK.ro), accounts: { fk: ["a"] } } }, ["fk", "zz"]);
    assert.deepEqual(errors, []);
    assert.deepEqual([...m.get("x").upstreams], ["fk"]);
  });
  test("warns on a token under 32 chars and on a bare allow name across several upstreams", () => {
    const f = path.join(TMP, "short-tok");
    fs.writeFileSync(f, TOK.files, { mode: 0o600 });
    const warns = [];
    loadClients({ x: { tokenFile: f, allow: ["echo", "fk__echo"] } }, ["fk", "zz"], () => {}, (w) => warns.push(w));
    assert.equal(warns.length, 2);
    assert.match(warns[0], /openssl rand -hex 32/);
    assert.match(warns[1], /"echo".*every upstream/);
    assert.ok(!warns.join().includes(TOK.files));
  });
  test("tokenFile must be a regular file", () => {
    assert.match(run({ x: { tokenFile: TMP } }).errors.join(), /not a regular file|EISDIR/);
  });
  test("errors never contain the token", () => {
    assert.ok(!run({ x: { tokenSha256: "q", token: TOK.ro } }).errors.join().includes(TOK.ro));
  });
});

describe("checkBearer and parseEndpoint (unit)", () => {
  const h = crypto.createHash("sha256").update(TOK.ro).digest();
  test("accepts only the right token", () => {
    assert.equal(checkBearer(`Bearer ${TOK.ro}`, h), true);
    assert.equal(checkBearer(`Bearer ${TOK.other}`, h), false);
    assert.equal(checkBearer(undefined, h), false);
    assert.equal(checkBearer("Basic abc", h), false);
  });
  test("no expected hash (unknown slug) never passes, even with any token", () => {
    assert.equal(checkBearer(`Bearer ${TOK.ro}`, undefined), false);
    assert.equal(checkBearer(undefined, undefined), false);
  });
  test("parseEndpoint", () => {
    assert.deepEqual(parseEndpoint("/mcp"), { slug: null });
    assert.deepEqual(parseEndpoint("/mcp?x=1"), { slug: null });
    assert.deepEqual(parseEndpoint("/mcp/ro"), { slug: "ro" });
    assert.equal(parseEndpoint("/mcpx"), null);
    assert.equal(parseEndpoint("/mcp/a/b"), null);
  });
});

describe("scopeSurface (unit)", () => {
  const u = { name: "fk" };
  const s = { u, pools: new Map([["both", { members: ["a", "b"] }], ["onlya", { members: ["a"] }]]) };
  const entry = (name) => ({ s, tool: { name }, names: ["a", "b"], choices: ["a", "b", "both", "onlya"], exposed: name });
  const full = new Map(["echo", "crash"].map((n) => [n, entry(n)]));
  const mk = (c) => makeScope({ slug: "t", upstreams: null, accounts: null, allow: null, deny: new Set(), ...c });
  test("narrows accounts, pools need every member", () => {
    const out = scopeSurface(full, mk({ accounts: new Map([["fk", new Set(["a"])]]) }), () => true);
    assert.deepEqual(out.get("echo").names, ["a"]);
    assert.deepEqual(out.get("echo").choices, ["a", "onlya"]);
  });
  test("deny and allow, also by prefixed name", () => {
    assert.deepEqual([...scopeSurface(full, mk({ deny: new Set(["fk__crash"]) }), () => true).keys()], ["echo"]);
    assert.deepEqual([...scopeSurface(full, mk({ allow: new Set(["echo"]) }), () => true).keys()], ["echo"]);
  });
  test("cannot widen upstream policy", () => {
    assert.equal(scopeSurface(full, mk({ allow: new Set(["echo", "crash"]) }), (_u, _a, t) => t !== "crash").has("crash"), false);
  });
});

describe("router integration", () => {
  let r;
  const tokenFile = () => { const f = path.join(TMP, "main-token"); fs.writeFileSync(f, TOK.root, { mode: 0o600 }); return f; };
  before(async () => {
    r = await startRouter({
      auth: { tokenFile: tokenFile() },
      upstreams: [fake("fk", { pools: { both: { members: ["a", "b"], failoverMatch: "quota", tools: ["echo"] } }, policy: { "*": { deny: ["sleep"] } } }), fake("zz", { prefix: "always" })],
      clients: {
        ro: { tokenSha256: sha(TOK.ro), upstreams: ["fk"], accounts: { fk: ["a"] }, allow: ["echo", "whoami", "sleep"], deny: ["whoami"] },
        other: { tokenSha256: sha(TOK.other), upstreams: ["zz"] },
      },
    });
  });

  const names = (resp) => resp.body.result.tools.map((t) => t.name).sort();

  test("legacy: main token still gets everything on /mcp, no token refused", async () => {
    const ok = await r.post("/mcp", TOK.root);
    assert.equal(ok.status, 200);
    assert.ok(names(ok).includes("crash"));
    assert.equal((await r.post("/mcp")).status, 401);
    assert.equal((await r.post("/mcp", TOK.ro)).status, 401);
  });

  test("scoped list: upstream subset, tool allow/deny, policy still applies, account enum narrowed", async () => {
    const resp = await r.post("/mcp/ro", TOK.ro);
    assert.equal(resp.status, 200);
    assert.deepEqual(names(resp), ["echo"]);
    const sel = resp.body.result.tools[0].inputSchema.properties.account;
    assert.deepEqual(sel.enum, ["a"]);
    // "sleep" is allowed by the client but denied by upstream policy: scope cannot widen.
    assert.ok(!names(resp).includes("sleep"));
  });

  test("scoped client sees only its upstream", async () => {
    const resp = await r.post("/mcp/other", TOK.other);
    assert.ok(names(resp).length > 0);
    assert.ok(resp.body.result.tools.every((t) => t.inputSchema.properties.account.enum.length === 2));
    assert.ok(names(resp).every((n) => n.startsWith("zz__")));
  });

  test("enumeration: unknown slug and wrong token on a real slug answer identically", async () => {
    const wrong = await r.post("/mcp/ro", TOK.other);
    const missing = await r.post("/mcp/ro");
    const unknown = await r.post("/mcp/nosuch", TOK.ro);
    const unknownNoTok = await r.post("/mcp/nosuch");
    const badShape = await r.post("/mcp/Bad%20Slug", TOK.ro);
    for (const x of [wrong, missing, unknown, unknownNoTok, badShape]) {
      assert.equal(x.status, 401);
      assert.deepEqual(x.headers, wrong.headers);
      assert.equal(x.text, wrong.text);
    }
  });

  test("cross-client token refused on the other slug and on /mcp", async () => {
    assert.equal((await r.post("/mcp/other", TOK.ro)).status, 401);
    assert.equal((await r.post("/mcp/ro", TOK.other)).status, 401);
    assert.equal((await r.post("/mcp/ro", TOK.root)).status, 401);
    assert.equal((await r.post("/mcp", TOK.other)).status, 401);
  });

  test("scoped call: hidden tool refused, disallowed account refused, pool with ungranted member refused", async () => {
    const okCall = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "echo", arguments: { text: "hi", account: "a" } });
    assert.equal(okCall.body.result.content[0].text, "hi");
    const hidden = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "crash", arguments: {} });
    assert.equal(hidden.body.result.isError, true);
    const denied = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "whoami", arguments: {} });
    assert.equal(denied.body.result.isError, true);
    const badAcct = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "echo", arguments: { text: "x", account: "b" } });
    assert.equal(badAcct.body.result.isError, true);
    assert.match(badAcct.body.result.content[0].text, /Unknown account/);
    const pool = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "echo", arguments: { text: "x", account: "both" } });
    assert.equal(pool.body.result.isError, true);
    // Other upstream's tools are unknown to ro even by their exposed name.
    const other = await r.post("/mcp/ro", TOK.ro, "tools/call", { name: "zz__echo", arguments: { text: "x" } });
    assert.equal(other.body.result.isError, true);
    // The unscoped token can still use the same account and pool.
    const root = await r.post("/mcp", TOK.root, "tools/call", { name: "echo", arguments: { text: "r", account: "b" } });
    assert.equal(root.body.result.content[0].text, "r");
    const rootPool = await r.post("/mcp", TOK.root, "tools/call", { name: "echo", arguments: { text: "p", account: "both" } });
    assert.equal(rootPool.body.result.content[0].text, "p");
  });

  test("session reuse: a session id from one client gives no access with another client's token or slug", async () => {
    const init = await r.post("/mcp/ro", TOK.ro, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const sid = init.headers["mcp-session-id"] ?? "borrowed-session-id";
    const sess = { "Mcp-Session-Id": sid };
    assert.equal((await r.post("/mcp/other", TOK.ro, "tools/list", {}, sess)).status, 401);
    assert.equal((await r.post("/mcp", TOK.ro, "tools/list", {}, sess)).status, 401);
    // With the right token for the other slug the session id grants nothing of ro's: the view is other's.
    const viaOther = await r.post("/mcp/other", TOK.other, "tools/list", {}, sess);
    assert.ok(names(viaOther).every((n) => n.startsWith("zz__")));
    // And ro's own endpoint stays ro's view even when a root-issued session id is presented.
    const viaRo = await r.post("/mcp/ro", TOK.ro, "tools/list", {}, { "Mcp-Session-Id": "x" });
    assert.deepEqual(names(viaRo), ["echo"]);
  });

  test("selector description shows only pools the client may use", async () => {
    const ro = await r.post("/mcp/ro", TOK.ro);
    assert.ok(!JSON.stringify(ro.body).includes("both"));
    const root = await r.post("/mcp", TOK.root);
    assert.ok(JSON.stringify(root.body).includes("both"));
  });

  test("auth failures are logged per endpoint without the token", async () => {
    await r.post("/mcp/ro", TOK.other);
    await new Promise((res) => setTimeout(res, 100));
    assert.match(r.log(), /rejected request to \/mcp\/ro without a valid bearer token/);
    assert.ok(!r.log().includes(TOK.other));
    await r.post("/mcp/nosuch", TOK.other);
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(!r.log().includes("nosuch"));
  });

});

describe("scoped clients get no prompts/resources", () => {
  test("the main endpoint serves them, a scoped endpoint advertises and serves nothing", async () => {
    const f = path.join(TMP, "main-token-res");
    fs.writeFileSync(f, TOK.root, { mode: 0o600 });
    const r = await startRouter({
      auth: { tokenFile: f },
      upstreams: [fake("fk", { accounts: ["a"], env: { FAKE_RESOURCES: "1" } })],
      clients: { ro: { tokenSha256: sha(TOK.ro), upstreams: ["fk"] } },
    });
    const init = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
    const uri = `acctmux://fk/a/${encodeURIComponent("fake:///a/doc1")}`;
    // Proof the capabilities are really on: the main token lists and reads them.
    const caps = (await r.post("/mcp", TOK.root, "initialize", init)).body.result.capabilities;
    assert.ok(caps.resources && caps.prompts, JSON.stringify(caps));
    assert.ok((await r.post("/mcp", TOK.root, "resources/list")).body.result.resources.length > 0);
    assert.ok((await r.post("/mcp", TOK.root, "prompts/list")).body.result.prompts.some((x) => x.name.endsWith("greet")));
    assert.match(JSON.stringify((await r.post("/mcp", TOK.root, "resources/read", { uri })).body.result), /body of/);
    // The scoped client sees none of it.
    const scaps = (await r.post("/mcp/ro", TOK.ro, "initialize", init)).body.result.capabilities;
    assert.ok(!scaps.resources && !scaps.prompts, JSON.stringify(scaps));
    for (const [m, params] of [["resources/list", {}], ["resources/templates/list", {}], ["resources/read", { uri }], ["prompts/list", {}], ["prompts/get", { name: "greet" }]]) {
      const resp = await r.post("/mcp/ro", TOK.ro, m, params);
      assert.ok(resp.body.error, `${m}: ${resp.text}`);
      assert.ok(!resp.text.includes("body of") && !resp.text.includes("say hi"), `${m} leaked: ${resp.text}`);
    }
  });
});

describe("clients without a main token", () => {
  test("root endpoint is closed, client endpoint works; invalid config exits with errors", async () => {
    const r = await startRouter({ upstreams: [fake("fk")], clients: { ro: { tokenSha256: sha(TOK.ro) } } });
    assert.equal((await r.post("/mcp")).status, 401);
    assert.equal((await r.post("/mcp", TOK.ro)).status, 401);
    assert.equal((await r.post("/mcp/ro", TOK.ro)).status, 200);
    const bad = await startRouter({ upstreams: [fake("fk")], clients: { ro: { tokenSha256: "nope" } } }).catch((e) => e);
    assert.match(String(bad.message), /64 hex/);
  });
});

describe("scoped views and startup checks", () => {
  test("name prefixes in a scoped view ignore out-of-scope upstreams", async () => {
    const r = await startRouter({ upstreams: [fake("fk"), fake("yy")], auth: { tokenFile: (() => { const f = path.join(TMP, "t2"); fs.writeFileSync(f, TOK.root, { mode: 0o600 }); return f; })() }, clients: { solo: { tokenSha256: sha(TOK.ro), upstreams: ["fk"] } } });
    const root = (await r.post("/mcp", TOK.root)).body.result.tools.map((t) => t.name);
    assert.ok(root.includes("fk__echo") && root.includes("yy__echo"));
    const solo = (await r.post("/mcp/solo", TOK.ro)).body.result.tools.map((t) => t.name);
    assert.ok(solo.includes("echo"));
    assert.ok(!solo.some((n) => n.includes("__")));
    const call = await r.post("/mcp/solo", TOK.ro, "tools/call", { name: "echo", arguments: { text: "z" } });
    assert.equal(call.body.result.content[0].text, "z");
    const prefixed = await r.post("/mcp/solo", TOK.ro, "tools/call", { name: "fk__echo", arguments: { text: "z" } });
    assert.equal(prefixed.body.result.isError, true);
  });

  test("a client token equal to the main token is refused at startup, without printing it", async () => {
    const f = path.join(TMP, "t3"); fs.writeFileSync(f, TOK.root, { mode: 0o600 });
    const e = await startRouter({ upstreams: [fake("fk")], auth: { tokenFile: f }, clients: { dup: { tokenSha256: sha(TOK.root) } } }).catch((x) => x);
    assert.match(e.message, /clients\.dup: its token is the same as the main auth token/);
    assert.ok(!e.message.includes(TOK.root));
  });

  test("startup log says the root endpoint is closed when clients are set without auth", async () => {
    const r = await startRouter({ upstreams: [fake("fk")], clients: { ro: { tokenSha256: sha(TOK.ro) } } });
    assert.match(r.log(), /root endpoint \/mcp closed: clients set, no auth/);
    assert.ok(!/warning: auth is off/.test(r.log()));
  });
});
