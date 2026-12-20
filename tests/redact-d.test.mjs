import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { redact, redactResult, registerEnvSecrets, clearSecrets } from "../lib/redact.mjs";
import { redactMessage } from "../lib/status.mjs";

afterEach(() => clearSecrets());
const leaks = (out, ...bad) => { for (const b of bad) assert.ok(!out.includes(b), `${b} leaked in ${out}`); };

describe("redaction review round 2", () => {
  test("D2: unknown Authorization scheme with a short credential leaks nothing", () => {
    leaks(redact("Authorization: Custom abcdef"), "abcdef", "Custom");
    leaks(redact('{"Authorization": "Custom abc"}'), "abc\"");
    assert.match(redact("Authorization: failed for the request"), /request/);
  });

  test("D3: long random runs go whole and base64 with + / = is caught", () => {
    const run = "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7".repeat(19);
    leaks(redact(`${run}LEAKEDTAIL9`), "LEAKEDTAIL9", "aB3dE6");
    leaks(redact("Ab3+Cd5/Ef7+Gh9/Ij1+Kl3/Mn5+Op7/Qr9+St1="), "Ab3+Cd5", "St1=");
    assert.equal(redact("see /usr/local/lib/node_modules/some-package/dist/index.js now"), "see /usr/local/lib/node_modules/some-package/dist/index.js now");
  });

  test("D9: preset and vendor key prefixes", () => {
    for (const s of ["tvly-dev-AbCdEf12345678", "ntn_1234567890abcdef12345678", "secret_AbCdEf1234567890GhIjKl", "glpat" + "-AbCdEf12345678901234", "ABIAIOSFODNN7EXAMPLE", "AROAIOSFODNN7EXAMPLE"]) {
      assert.match(redact(`key ${s} end`), /^key \[REDACTED:[a-z-]+\] end$/, s);
    }
    assert.equal(redact("secret_access_key is unset"), "secret_access_key is unset");
  });

  test("D10: structured values under password keys, short and numeric", () => {
    const r = (v) => JSON.stringify(redactResult({ structuredContent: v }));
    leaks(r({ password: "abc" }), "abc");
    leaks(r({ credentials: { user: "bob", pass: "xy" } }), "xy");
    leaks(r({ password: 123456 }), "123456");
    leaks(r({ passphrase: "q" }), '"q"');
    assert.match(r({ password: "true" }), /true/);
    assert.match(r({ passwordLength: "required", count: 5 }), /"count":5/);
  });

  test("D11: SSH2 and other digit-bearing PEM labels", () => {
    leaks(redact("-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----\nSECRET_MATERIAL_HERE\n-----END SSH2 ENCRYPTED PRIVATE KEY-----"), "SECRET_MATERIAL_HERE");
  });

  test("D14: passphrase env names are registered", () => {
    registerEnvSecrets({ PASS_PHRASE: "correcthorse", GPG_PASSPHRASE: "batterystaple" });
    leaks(redact("leak: correcthorse batterystaple"), "correcthorse", "batterystaple");
  });

  test("D15: URL credentials with a very long username", () => {
    leaks(redact(`https://${"u".repeat(105)}:secretpass@example.com/`), "secretpass");
  });

  test("D20: status keeps non-secret env values, scrubs secret-named ones", async () => {
    const { buildStatus } = await import("../lib/status.mjs");
    const s = { u: { name: "x", env: { HOME: "/home/developer", API_TOKEN: "tok-supersecret-1" }, accounts: { a: {} }, defaultAccount: "a" }, failures: new Map([["a", { at: 0, n: 1, err: new Error("cannot open /home/developer/c.json with tok-supersecret-1") }]]), authBroken: new Map(), children: new Map(), cool: new Map() };
    const msg = buildStatus(new Map([["x", s]])).upstreams[0].accounts[0].lastStartFailure.message;
    assert.match(msg, /\/home\/developer\/c\.json/);
    leaks(msg, "tok-supersecret-1");
    assert.equal(redactMessage("cannot open /home/developer/c.json", []), "cannot open /home/developer/c.json");
  });

  test("adversarial 500 KB inputs stay fast", () => {
    const N = 500_000;
    const cases = {
      longRun: "aB3".repeat(N / 3),
      b64: "Ab3+".repeat(N / 4),
      slashes: "/".repeat(N),
      urlNoAt: "http://u:".repeat(N / 9),
      urlLongUser: "https://" + "u".repeat(N),
      urlShort: "x://".repeat(N / 4),
      pemTags: "-----BEGIN SSH2 PRIVATE KEY-----".repeat(N / 31),
      almostRun: ("a1".repeat(15) + " ").repeat(N / 31),
      authShort: "Authorization: x a ".repeat(N / 18),
    };
    for (const [name, input] of Object.entries(cases)) {
      const t0 = performance.now();
      redact(input);
      const ms = performance.now() - t0;
      if (process.env.SHOWMS) console.log(name, ms.toFixed(0)); assert.ok(ms < 2000, `${name}: ${ms.toFixed(0)} ms`);
    }
  });
});
