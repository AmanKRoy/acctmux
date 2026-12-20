import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { refreshDueAt, noteRefresh, minGapMs, toolsFingerprint } from "../lib/toolttl.mjs";

const mk = (ttl = 1000) => ({ u: { name: "u", toolsTtlMs: ttl }, toolsAt: 0 });

describe("refresh schedule (unit)", () => {
  test("due one TTL after the last read", () => {
    const s = mk(); s.toolsAt = 5000;
    assert.equal(refreshDueAt(s), 6000);
  });

  test("a change notification skips the TTL but not the minimum gap", () => {
    const s = mk(100000); s.toolsAt = 5000; s.toolsDirty = true; s.toolsTry = 5000;
    assert.equal(minGapMs(100000), 10000);
    assert.equal(refreshDueAt(s), 15000, "a storm of notifications is spaced by ttl/10");
    assert.equal(minGapMs(500), 1000, "never below one second");
  });

  test("failures back off exponentially and a success resets", () => {
    const s = mk(1000); s.toolsAt = 0;
    noteRefresh(s, false, 2000); assert.equal(refreshDueAt(s), 3000);
    noteRefresh(s, false, 3000); assert.equal(refreshDueAt(s), 5000);
    noteRefresh(s, false, 5000); assert.equal(refreshDueAt(s), 9000);
    noteRefresh(s, true, 9000); assert.equal(refreshDueAt(s), 10000);
  });

  test("warns once when the list is older than 10 x TTL", () => {
    const s = mk(1000);
    assert.equal(noteRefresh(s, false, 5000), false);
    assert.equal(noteRefresh(s, false, 11000), true);
    assert.equal(noteRefresh(s, false, 20000), false, "only once");
    noteRefresh(s, true, 21000);
    assert.equal(noteRefresh(s, false, 40000), true, "again after a recovery");
  });
});

describe("tool list fingerprint", () => {
  const t1 = { name: "a", description: "x", inputSchema: { type: "object", properties: { p: { type: "string" }, q: { type: "number" } } } };
  const t2 = { name: "b", inputSchema: { type: "object" } };
  test("order of tools and of keys does not matter", () => {
    const t1b = { inputSchema: { properties: { q: { type: "number" }, p: { type: "string" } }, type: "object" }, description: "x", name: "a" };
    assert.equal(toolsFingerprint([t1, t2]), toolsFingerprint([t2, t1b]));
  });
  test("a real difference does", () => {
    assert.notEqual(toolsFingerprint([t1, t2]), toolsFingerprint([t1]));
    assert.notEqual(toolsFingerprint([t1]), toolsFingerprint([{ ...t1, description: "y" }]));
  });
});
