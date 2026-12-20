import { log, unknownKeys } from "./util.mjs";

// Per-upstream tool overrides: { "<original tool name>": { name?, description?, enabled? } }.
// Policy, pools and forwarding always use the ORIGINAL tool name; an override only changes what clients see.
const OVERRIDE_KEYS = ["name", "description", "enabled"];
const EXPOSED_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// Reports every problem through bad(message). Rename targets must be valid and unique within the upstream.
export function validateToolOverrides(overrides, bad) {
  if (overrides === undefined) return;
  if (!isObject(overrides)) return bad('"toolOverrides" must be an object of original tool names to {name?, description?, enabled?}');
  const seen = new Map();
  for (const [orig, o] of Object.entries(overrides)) {
    const at = `toolOverrides ${JSON.stringify(orig)}: `;
    if (!isObject(o)) { bad(`${at}must be an object with name, description and/or enabled`); continue; }
    unknownKeys(o, OVERRIDE_KEYS, at, bad);
    if (o.description !== undefined && typeof o.description !== "string") bad(`${at}"description" must be a string`);
    if (o.enabled !== undefined && typeof o.enabled !== "boolean") bad(`${at}"enabled" must be true or false`);
    if (o.name === undefined) continue;
    if (typeof o.name !== "string" || !EXPOSED_NAME.test(o.name) || o.name.includes("__"))
      bad(`${at}"name" must match ${EXPOSED_NAME} and must not contain "__" (that separator is reserved for upstream prefixes)`);
    else if (o.enabled !== false) {
      if (seen.has(o.name)) bad(`${at}name ${JSON.stringify(o.name)} is already the new name of ${JSON.stringify(seen.get(o.name))}`);
      else seen.set(o.name, orig);
    }
  }
}

const warned = new Set();
const warnOnce = (key, msg) => { if (!warned.has(key)) { warned.add(key); log(msg); } };

// Tools of one loaded upstream as clients may see them: [{ tool (original, untouched), name (exposed base name), description }].
// Disabled tools are absent. A rename that collides with another tool of the same upstream is refused: the renamed tool is dropped
// (fail closed) and the clash is logged once, because the tool list is only known at runtime.
export function visibleTools(s) {
  const ov = s.u.toolOverrides ?? {};
  const list = [];
  for (const tool of s.baseTools) {
    const o = Object.hasOwn(ov, tool.name) ? ov[tool.name] : undefined;
    if (o?.enabled === false) continue;
    list.push({ tool, name: o?.name ?? tool.name, description: o?.description ?? tool.description, renamed: o?.name !== undefined && o.name !== tool.name });
  }
  const count = new Map();
  for (const x of list) count.set(x.name, (count.get(x.name) ?? 0) + 1);
  return list.filter((x) => {
    if (!x.renamed || count.get(x.name) === 1) return true;
    warnOnce(`${s.u.name}\0${x.tool.name}\0${x.name}`, `upstream ${s.u.name}: tool ${JSON.stringify(x.tool.name)} renamed to ${JSON.stringify(x.name)} clashes with another tool; the renamed tool is not exposed`);
    return false;
  });
}
