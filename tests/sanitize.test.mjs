import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitizeTools } from "../lib/util.mjs";

const obj = { type: "object", properties: { q: { type: "string" } } };

test("a malformed tool is dropped with one warning and the others are kept", () => {
  const warnings = [];
  const warn = (...a) => warnings.push(a.join(" "));
  const tools = [{ name: "a", inputSchema: obj }, { name: "b", inputSchema: "not a schema" }, { name: "c", inputSchema: obj }];
  assert.deepEqual(sanitizeTools("up1", tools, warn).map((t) => t.name), ["a", "c"]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /upstream up1 tool "b" has an inputSchema that is not an object schema; it is not offered/);
  sanitizeTools("up1", tools, warn);
  assert.equal(warnings.length, 1, "logged once per tool and problem");
});

test("each kind of bad input schema or name drops the tool", () => {
  const bad = [
    { inputSchema: obj },
    { name: "", inputSchema: obj },
    null,
    "x",
    { name: "n1", inputSchema: null },
    { name: "n2", inputSchema: [] },
    { name: "n3", inputSchema: { type: "string" } },
    { name: "n4", inputSchema: { type: "object", properties: "abc" } },
    { name: "n5", inputSchema: { type: "object", properties: {}, required: "q" } },
    { name: "n6", inputSchema: { type: "object", properties: {}, required: [1] } },
  ];
  assert.deepEqual(sanitizeTools("up2", bad, () => {}), []);
});

test("a duplicate name keeps the first tool", () => {
  const out = sanitizeTools("up3", [{ name: "d", description: "first", inputSchema: obj }, { name: "d", description: "second", inputSchema: obj }], () => {});
  assert.deepEqual(out.map((t) => t.description), ["first"]);
});

test("a bad outputSchema or description is removed and the tool kept", () => {
  const warnings = [];
  const out = sanitizeTools("up4", [{ name: "o", inputSchema: obj, outputSchema: "nope", description: 7 }], (...a) => warnings.push(a.join(" ")));
  assert.equal(out.length, 1);
  assert.equal("outputSchema" in out[0], false);
  assert.equal("description" in out[0], false);
  assert.match(warnings[0], /malformed outputSchema and description; offered without it/);
});

test("well-formed tools pass through unchanged, including a missing inputSchema", () => {
  const tools = [{ name: "x" }, { name: "y", inputSchema: obj, outputSchema: { type: "object" } }];
  const out = sanitizeTools("up5", tools, () => { throw new Error("no warning expected"); });
  assert.equal(out[0], tools[0]);
  assert.equal(out[1], tools[1]);
});

test("a tools value that is not a list gives no tools and a warning", () => {
  const warnings = [];
  assert.deepEqual(sanitizeTools("up6", undefined, (...a) => warnings.push(a.join(" "))), []);
  assert.equal(warnings.length, 1);
});
