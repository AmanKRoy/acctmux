import { errorResult, stripAlwaysLoad } from "./util.mjs";

// Search mode: instead of every tool, tools/list shows search_tools, describe_tool and call_tool. Inner tools are the normal
// surface() entries (already filtered by policy and overrides), so a denied or disabled tool is simply not there: it is
// reported exactly like an unknown name. call_tool goes through the same callTool() as a direct tools/call.
const obj = (properties, required) => ({ type: "object", properties, required });
export const META_TOOLS = [
  { name: "search_tools", description: "Find tools by keyword. Returns matching tool names with a one-line description, best match first. Use describe_tool for the full schema and call_tool to run one.",
    inputSchema: obj({ query: { type: "string", description: "Words describing what you want to do" }, limit: { type: "number", description: "Maximum results (default 10, at most 50)" } }, ["query"]) },
  { name: "describe_tool", description: "Full description and input schema of one tool found with search_tools.",
    inputSchema: obj({ name: { type: "string", description: "Tool name as returned by search_tools" } }, ["name"]) },
  { name: "call_tool", description: "Run a tool found with search_tools, with the arguments from its describe_tool schema (including the account argument, if it has one).",
    inputSchema: obj({ name: { type: "string", description: "Tool name as returned by search_tools" }, arguments: { type: "object", description: "Arguments for the tool" } }, ["name"]) },
];

export const searchTools = () => META_TOOLS.map((t) => structuredClone(t));

// Lower-case word tokens; splits on non-alphanumerics, underscores and camelCase.
export const tokens = (text) => String(text ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export const oneLine = (text, max = 160) => {
  const line = String(text ?? "").trim().split(/\r?\n/)[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

// Entries: [{ name, description, upstream, params }]. Weights: name token 5, name substring 3, description token 2, parameter or upstream name 1.
export const MAX_QUERY_CHARS = 256, MAX_QUERY_TOKENS = 16;
export function rank(entries, query, limit = 10) {
  const q = [...new Set(tokens(String(query).slice(0, MAX_QUERY_CHARS)))].slice(0, MAX_QUERY_TOKENS);
  const scored = entries.map((e) => {
    const nameTok = new Set(tokens(e.name)), descTok = new Set(tokens(e.description)), otherTok = new Set([...e.params.flatMap(tokens), ...tokens(e.upstream)]);
    const lname = e.name.toLowerCase();
    let score = 0;
    for (const t of q) {
      if (nameTok.has(t)) score += 5;
      else if (lname.includes(t)) score += 3;
      if (descTok.has(t)) score += 2;
      if (otherTok.has(t)) score += 1;
    }
    return { e, score };
  });
  const hits = q.length ? scored.filter((x) => x.score > 0) : scored;
  return hits.sort((a, b) => b.score - a.score || (a.e.name < b.e.name ? -1 : 1)).slice(0, limit).map((x) => x.e);
}

// The index depends only on the loaded tool lists (policy and overrides are static config), so it is reused until an
// upstream's tool list is replaced (a refresh assigns a new baseTools array) or an exposed name changes (a late upstream can add a clash prefix).
// One cache per scope (null is the main token), so scoped clients do not evict each other. The description is part of the key
// because an override change on reload alters it without replacing the tool object.
const caches = new Map();
function index(surface, scopeKey = null) {
  const map = surface();
  const key = [...map.values()].flatMap((e) => [e.tool, e.exposed, e.description]);
  const cache = caches.get(scopeKey) ?? { key: [], entries: [] };
  if (key.length === cache.key.length && key.every((t, i) => t === cache.key[i])) return { map, entries: cache.entries };
  const entries = [...map.values()].map((e) => ({ name: e.exposed, description: e.description ?? e.tool.description ?? "", upstream: e.s.u.name, params: Object.keys(e.tool.inputSchema?.properties ?? {}) }));
  caches.set(scopeKey, { key, entries });
  return { map, entries };
}

const text = (t) => ({ content: [{ type: "text", text: t }] });

export async function searchCall(params, extra, { surface, withSelector, callTool, scopeKey = null }) {
  const args = params.arguments ?? {};
  const bad = (what) => errorResult(`Argument "${what}" is required and must be a string`);
  if (params.name === "search_tools") {
    if (typeof args.query !== "string") return bad("query");
    const limit = Number.isFinite(args.limit) ? Math.min(50, Math.max(1, Math.floor(args.limit))) : 10;
    const hits = rank(index(surface, scopeKey).entries, args.query, limit);
    if (!hits.length) return text("No tools match. Try other words.");
    return text(hits.map((e) => `${e.name}: ${oneLine(e.description) || "(no description)"}`).join("\n"));
  }
  if (params.name === "describe_tool") {
    if (typeof args.name !== "string") return bad("name");
    const hit = surface().get(args.name);
    if (!hit) return errorResult(`Unknown tool "${args.name}"`);
    const t = { ...stripAlwaysLoad(hit.tool), name: hit.exposed, ...(hit.description === undefined ? {} : { description: hit.description }), inputSchema: withSelector(hit.tool, hit.s, hit.choices) };
    return text(JSON.stringify(t, null, 2));
  }
  if (params.name === "call_tool") {
    if (typeof args.name !== "string") return bad("name");
    if (args.arguments !== undefined && (typeof args.arguments !== "object" || args.arguments === null || Array.isArray(args.arguments)))
      return errorResult('Argument "arguments" must be an object');
    return callTool(args.name, args.arguments, extra);
  }
  return errorResult(`Unknown tool "${params.name}"`);
}
