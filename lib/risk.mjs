// Risk classification from MCP tool annotations, and the opt-in gate that refuses risky calls without an explicit account.
// Levels: "read" < "write" < "destructive". An unannotated tool is "destructive" (fail safe), as the MCP spec defaults
// destructiveHint to true whenever readOnlyHint is not true.
export const LEVELS = ["read", "write", "destructive"];
export const GATE_VALUES = ["none", "write", "destructive"];

// tool: an upstream tool definition. risk: the upstream's optional { readOnly: [names], destructive: [names] } override.
// A name in "destructive" wins over "readOnly" (fail safe).
export function classify(tool, risk) {
  if (risk?.destructive?.includes(tool.name)) return "destructive";
  if (risk?.readOnly?.includes(tool.name)) return "read";
  const a = tool.annotations;
  const ro = typeof a?.readOnlyHint === "boolean" ? a.readOnlyHint : false;
  const de = typeof a?.destructiveHint === "boolean" ? a.destructiveHint : undefined;
  if (ro && de !== true) return "read";
  if (de === false) return "write"; // non-read-only but explicitly non-destructive
  return "destructive";
}

// True when a call to this tool must name its account (the upstream's requireAccountFor covers the tool's level).
export function gated(u, tool) {
  const gate = u.requireAccountFor;
  if (!gate || gate === "none") return false;
  return LEVELS.indexOf(classify(tool, u.risk)) >= LEVELS.indexOf(gate);
}

// Refusal text when a gated call omits the selector, else undefined.
export function gateError(u, tool, picked, choices) {
  if (picked !== undefined || !gated(u, tool)) return undefined;
  return `Tool "${tool.name}" is ${classify(tool, u.risk)} and ${u.name} sets requireAccountFor "${u.requireAccountFor}": argument "${u.selector}" is required. Available: ${choices.join(", ")}`;
}

// tools/list schema for a gated tool: the selector is required and has no default.
export function gateSchema(schema, u, tool) {
  if (!gated(u, tool)) return schema;
  const prop = { ...schema.properties[u.selector] };
  delete prop.default;
  return { ...schema, properties: { ...schema.properties, [u.selector]: prop }, required: [u.selector, ...(schema.required ?? []).filter((k) => k !== u.selector)] };
}

// Config check for the "risk" and "requireAccountFor" upstream keys; calls bad(message) per problem.
export function validateRisk(u, bad, unknownKeys) {
  if (u.requireAccountFor !== undefined && !GATE_VALUES.includes(u.requireAccountFor)) bad(`"requireAccountFor" must be one of ${GATE_VALUES.map((v) => JSON.stringify(v)).join(", ")}, got ${JSON.stringify(u.requireAccountFor)}`);
  if (u.risk === undefined) return;
  if (typeof u.risk !== "object" || u.risk === null || Array.isArray(u.risk)) return bad('"risk" must be an object with readOnly and/or destructive');
  unknownKeys(u.risk, ["readOnly", "destructive"], "risk: ", bad);
  for (const k of ["readOnly", "destructive"])
    if (u.risk[k] !== undefined && (!Array.isArray(u.risk[k]) || u.risk[k].some((x) => typeof x !== "string"))) bad(`"risk.${k}" must be a list of tool names`);
}
