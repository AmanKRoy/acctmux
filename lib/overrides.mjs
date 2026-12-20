import { log, unknownKeys } from "./util.mjs";

// Per-upstream tool overrides: { "<original tool name>": { name?, description?, enabled? } }.
// Policy, pools and forwarding always use the ORIGINAL tool name; an override only changes what clients see.
const OVERRIDE_KEYS = ["name", "description", "enabled"];
const EXPOSED_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const META_NAMES = ["search_tools", "describe_tool", "call_tool"];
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
    if (typeof o.name === "string" && META_NAMES.includes(o.name)) bad(`${at}"name" ${JSON.stringify(o.name)} is reserved for search mode`);
    else if (typeof o.name !== "string" || !EXPOSED_NAME.test(o.name) || o.name.includes("__"))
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
  const disabled = new Set();
  for (const tool of s.baseTools) {
    const o = Object.hasOwn(ov, tool.name) ? ov[tool.name] : undefined;
    if (o?.enabled === false) { disabled.add(tool.name); continue; }
    list.push({ tool, name: o?.name ?? tool.name, description: o?.description ?? tool.description, renamed: o?.name !== undefined && o.name !== tool.name });
  }
  const count = new Map();
  for (const x of list) count.set(x.name, (count.get(x.name) ?? 0) + 1);
  return list.filter((x) => {
    if (!x.renamed) return true;
    // A disabled tool's original name stays reserved, so it keeps answering Unknown tool instead of reaching another tool.
    if (disabled.has(x.name)) {
      warnOnce(`${s.u.name}\0${x.tool.name}\0${x.name}`, `upstream ${s.u.name}: tool ${JSON.stringify(x.tool.name)} renamed to ${JSON.stringify(x.name)}, the name of a disabled tool; the renamed tool is not exposed`);
      return false;
    }
    if (count.get(x.name) === 1) return true;
    warnOnce(`${s.u.name}\0${x.tool.name}\0${x.name}`, `upstream ${s.u.name}: tool ${JSON.stringify(x.tool.name)} renamed to ${JSON.stringify(x.name)} clashes with another tool; the renamed tool is not exposed`);
    return false;
  });
}

// Load-time warnings for one upstream, given the real tool names: override keys that match no tool (a typo'd
// "enabled": false would silently leave the tool exposed), and policy or pool entries that name a rename target
// instead of the original name (policy only ever matches original names, so such an entry does nothing).
export function overrideWarnings(u, pools, toolNames) {
  const ov = u.toolOverrides ?? {};
  const out = [];
  for (const k of Object.keys(ov)) if (!toolNames.has(k)) out.push(`warning: toolOverrides of upstream ${u.name} names unknown tool ${JSON.stringify(k)}`);
  const target = new Map();
  for (const [orig, o] of Object.entries(ov)) if (o?.name !== undefined && toolNames.has(orig) && !toolNames.has(o.name)) target.set(o.name, orig);
  const hint = (where, n) => `warning: ${where} of upstream ${u.name} uses renamed name ${JSON.stringify(n)}; use the original name ${JSON.stringify(target.get(n))}`;
  for (const [who, pol] of Object.entries(u.policy ?? {}))
    for (const n of [...(pol.allow ?? []), ...(pol.deny ?? [])]) if (target.has(n)) out.push(hint(`policy ${JSON.stringify(who)}`, n));
  for (const p of pools?.values() ?? []) for (const n of p.tools) if (target.has(n)) out.push(hint(`pool ${JSON.stringify(p.name)} tools`, n));
  return out;
}
