import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { refreshDueAt, noteRefresh, refreshCurrent, minGapMs, toolsFingerprint } from "../lib/toolttl.mjs";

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

describe("refresh bookkeeping (unit)", () => {
  test("a list_changed that arrived during a refresh keeps the list dirty", () => {
    const s = mk(); s.toolsGen = 3; s.toolsDirty = true;
    const gen = s.toolsGen;
    s.toolsGen++; s.toolsDirty = true; // notification while the read was in flight
    noteRefresh(s, true, 5000, gen);
    assert.equal(s.toolsDirty, true);
    noteRefresh(s, true, 6000, s.toolsGen);
    assert.equal(s.toolsDirty, false, "nothing arrived during this read");
  });

  test("a refresh through a retired or removed child is not current", () => {
    const entry = {};
    const s = { toolsAccount: "a", children: new Map([["a", entry]]) };
    assert.equal(refreshCurrent(s, entry), true);
    assert.equal(refreshCurrent(s, { retired: true }), false, "another entry");
    entry.retired = true;
    assert.equal(refreshCurrent(s, entry), false);
    entry.retired = false; s.children.delete("a");
    assert.equal(refreshCurrent(s, entry), false);
    s.children.set("a", entry); s.removed = true;
    assert.equal(refreshCurrent(s, entry), false);
  });
});
