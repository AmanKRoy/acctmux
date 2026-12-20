import { test, describe, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redact, redactResult, registerSecrets, registerEnvSecrets, clearSecrets } from "../lib/redact.mjs";
import { redactMessage, buildStatus } from "../lib/status.mjs";
import { loadToken } from "../lib/config.mjs";
import { loadClients } from "../lib/clients.mjs";
import { log } from "../lib/util.mjs";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-redactfix-"));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
afterEach(() => clearSecrets());

describe("A9: structured values under a secret-named key", () => {
  test("short and low-entropy values go whole, nested objects and arrays included", () => {
    const r = redactResult({ content: [], structuredContent: { password: "hunter2", api_key: "abcd", nested: { access_token: "plainword", list: [{ authorization: "Token xyz123" }] }, secrets: ["one-pw", { deep: "two-pw" }], name: "alice", count: 3 } });
    const j = JSON.stringify(r);
    for (const leak of ["hunter2", "abcd", "plainword", "xyz123", "one-pw", "two-pw"]) assert.ok(!j.includes(leak), `${leak} leaked: ${j}`);
    assert.equal(r.structuredContent.name, "alice");
    assert.equal(r.structuredContent.count, 3);
  });
  test("placeholder words and the content framing are kept", () => {
    const r = redactResult({ content: [{ type: "text", text: "hi" }], structuredContent: { token_type: "bearer", password: "" } });
    assert.equal(r.content[0].type, "text");
    assert.equal(r.structuredContent.token_type, "bearer");
    assert.equal(r.structuredContent.password, "");
  });
});

describe("A20 / G4: no suffix left behind", () => {
  const tail = "Zq9lowentropytail";
  test("token rules and Authorization values longer than the old bounds go whole", () => {
    for (const s of [`ghp_${"a1".repeat(200)}${tail}`, `ya29.${"a".repeat(2500)}${tail}`, `Authorization: Bearer ${"a1".repeat(1500)}${tail}`, `Bearer ${"a1".repeat(1500)}${tail}`, `sk-${"a1".repeat(200)}${tail}`]) {
      assert.ok(!redact(s).includes(tail), s.slice(0, 30));
      assert.ok(!redact(s).includes("a1a1"), s.slice(0, 30));
    }
  });
  test("a private key longer than 32 KiB, or without an END line, goes whole", () => {
    const body = ("QUJDREVGR0hJSktMTU5PUA".repeat(3) + "\n").repeat(1000);
    assert.ok(!redact(`-----BEGIN PRIVATE KEY-----\n${body}-----END PRIVATE KEY-----\nafter`).includes("QUJD"));
    assert.ok(redact(`-----BEGIN PRIVATE KEY-----\n${body}-----END PRIVATE KEY-----\nafter`).includes("after"));
    assert.ok(!redact(`-----BEGIN PRIVATE KEY-----\n${body}`).includes("QUJD"));
  });
  test("key-value bodies longer than 100000 characters go whole", () => {
    const v = "ab ".repeat(40000);
    assert.ok(!redact(`password="${v}${tail}"`).includes(tail));
    assert.ok(!redact(`password=${"x1".repeat(60000)}${tail}`).includes(tail));
  });
  test("other Authorization schemes", () => {
    for (const s of ["Authorization: Token mysecretvalue", "Authorization: Api-Key mysecretvalue", "authorization=ApiKey s3cr3t", "Authorization: Digest username=\"bob\", realm=\"r\", response=\"mysecretvalue\"", "{\"Authorization\": \"Bot mysecretvalue\", \"x\": 1}", "Authorization: Custom mysecretvalue"]) {
      const out = redact(s);
      assert.ok(!/mysecretvalue|s3cr3t/.test(out), `${s} -> ${out}`);
    }
    assert.ok(redact('{"Authorization": "Bot mysecretvalue", "x": 1}').includes('"x": 1'));
  });
  test("prose after Authorization is not eaten", () => assert.match(redact("Authorization: failed for the request"), /request/));
});

describe("G3: multi-line quoted values", () => {
  test("a quoted secret keeps no line after the first", () => {
    const out = redact('password="line1\nsecretLine2\nline3"\nnext: ok');
    assert.ok(!out.includes("secretLine2") && !out.includes("line3"), out);
    assert.ok(out.includes("next: ok"));
  });
  test("an unterminated quote fails closed to the end of the text", () => assert.ok(!redact('password="abc\nsecretLine2').includes("secretLine2")));
});

describe("A19 / A21: known secret values", () => {
  const HEX = "0123456789abcdef".repeat(4); // a 64-hex string is exempt from the high-entropy rule
  test("registered values are scrubbed from redact() and the log path", () => {
    assert.ok(redact(`x ${HEX} y`).includes(HEX));
    registerSecrets([HEX, "short"]);
    assert.ok(!redact(`x ${HEX} y`).includes(HEX));
    assert.equal(redact("short"), "short"); // under the minimum length: not registered
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.join(" "));
    try { log("child said", HEX); } finally { console.error = orig; }
    assert.ok(!lines.join("").includes(HEX));
  });
  test("env values are registered only for secret-looking names", () => {
    registerEnvSecrets({ SERVICE_TOKEN: "lowentropy-secret-v1", LOG_LEVEL: "verbose-debug-x", DB_PASSWORD: "hunter2hunter2" });
    assert.ok(!redact("a lowentropy-secret-v1 b").includes("lowentropy-secret-v1"));
    assert.ok(!redact("hunter2hunter2").includes("hunter2"));
    assert.ok(redact("verbose-debug-x").includes("verbose-debug-x"));
  });
  test("auth.token and a client tokenFile are scrubbed from /_status messages", () => {
    const main = "mainunlabelledtoken-0001";
    assert.notEqual(loadToken({ auth: { token: main } }), null);
    const file = path.join(TMP, "ctok");
    fs.writeFileSync(file, "clientunlabelledtoken-02\n", { mode: 0o600 });
    const errors = [];
    loadClients({ c1: { tokenFile: file } }, [], (e) => errors.push(e));
    assert.deepEqual(errors, []);
    const s = { u: { name: "u", env: {}, accounts: { default: {} } }, failures: new Map([["default", { at: 1, n: 1, err: new Error(`bad ${main} and clientunlabelledtoken-02`) }]]), authBroken: new Map(), children: new Map(), cool: new Map() };
    const msg = buildStatus(new Map([["u", s]])).upstreams[0].accounts[0].lastStartFailure.message;
    assert.ok(!msg.includes(main) && !msg.includes("clientunlabelledtoken-02"), msg);
    assert.ok(!redactMessage(`x ${main}`).includes(main));
  });
  test("auth.tokenFile content is scrubbed", () => {
    const file = path.join(TMP, "mtok");
    fs.writeFileSync(file, "filetokenunlabelled-0003\n", { mode: 0o600 });
    loadToken({ auth: { tokenFile: file } });
    assert.ok(!redactMessage("boom filetokenunlabelled-0003").includes("filetokenunlabelled"));
  });
});
