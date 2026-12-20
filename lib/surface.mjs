import { PKG, log, errorResult, stripAlwaysLoad } from "./util.mjs";
import { accountNames, pickDefault, allowed } from "./accounts.mjs";
import { Server, CONFIG, state, FAIL_TTL_MS } from "./runtime.mjs";
import { callPool } from "./pool.mjs";
import { redact, redactResult, redactValue } from "./redact.mjs";
import { buildInstructions } from "./instructions.mjs";
import { gateError, gateSchema } from "./risk.mjs";
import { forward, withChild, ensureLoaded } from "./workers.mjs";
import { createAudit, outcomeOf } from "./audit.mjs";
import { createRateLimiter, limitMessage } from "./ratelimit.mjs";
import { visibleTools } from "./overrides.mjs";
import { searchTools, searchCall } from "./search.mjs";

export function selectorDescription(s) {
  if (!s.pools.size) return s.u.selectorDescription;
  const pools = [...s.pools.values()].map((p) => `"${p.name}" (${p.strategy} over ${p.members.join(", ")})`).join("; ");
  return `${s.u.selectorDescription}. Pools pick a member account for you and switch to the next one when an account's quota is exhausted: ${pools}`;
}

export function withSelector(tool, s, choices) {
  const schema = structuredClone(tool.inputSchema ?? { type: "object", properties: {} });
  const prop = { type: "string", enum: choices, description: selectorDescription(s) };
  if (!s.u.requireAccount) prop.default = pickDefault(s.u, choices);
  schema.properties = { [s.u.selector]: prop, ...(schema.properties ?? {}) };
  if (s.u.requireAccount) schema.required = [s.u.selector, ...(schema.required ?? []).filter((k) => k !== s.u.selector)];
  return schema;
}

// Name clashes are counted among loaded upstreams with prefix "conditional" only; an upstream with prefix "always" is
// always exposed as "<upstream>__<name>", so its names do not change when another upstream loads later.
const clashCount = (loaded, items) => {
  const count = new Map();
  for (const s of loaded) if (s.u.prefix !== "always") for (const x of items(s)) count.set(x.name, (count.get(x.name) ?? 0) + 1);
  return count;
};
const exposedName = (s, count, name) => (s.u.prefix === "always" || count.get(name) > 1 ? `${s.u.name}__${name}` : name);

// Exposed tool name -> { s, tool }. A name offered by more than one upstream is prefixed "<upstream>__".
export function surface() {
  const loaded = [...state.values()].filter((s) => s.baseTools);
  const visible = new Map(loaded.map((s) => [s, visibleTools(s)]));
  const count = clashCount(loaded, (s) => visible.get(s));
  const out = new Map();
  for (const s of loaded) {
    const names = accountNames(s.u);
    const choices = s.pools.size ? [...names, ...[...s.pools.keys()].filter((p) => !names.includes(p))] : names;
    for (const { tool: t, name, description } of visible.get(s)) {
      if (!names.some((n) => allowed(s.u, n, t.name))) continue;
      const exposed = exposedName(s, count, name);
      out.set(exposed, { s, tool: t, names, choices, exposed, description });
    }
  }
  return out;
}

// Prompts are account-independent templates: served from each upstream's default account, prefixed "<upstream>__" on name collisions.
export function promptSurface() {
  const loaded = [...state.values()].filter((s) => s.baseTools && s.caps.prompts);
  const count = clashCount(loaded, (s) => s.prompts);
  const out = new Map();
  for (const s of loaded) {
    if (!allowed(s.u, pickDefault(s.u, accountNames(s.u)), "prompts/get")) continue;
    for (const p of s.prompts) out.set(exposedName(s, count, p.name), { s, prompt: p });
  }
  return out;
}

// Resources are account-specific, so their URIs are namespaced: acctmux://<upstream>/<account>/<encoded original uri>.
// resources/list shows each upstream's default account; resources/read accepts any account's URI.
export const wrapUri = (s, account, uri) => `acctmux://${s.u.name}/${account}/${encodeURIComponent(uri)}`;
export const unwrapUri = (uri) => { const m = /^acctmux:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(uri); return m && { upstream: m[1], account: m[2], uri: decodeURIComponent(m[3]) }; };

// Tool results reach the client scrubbed when "redactResults" is on (per upstream, else top level). Runs after forward() and
// the pool checks, which need the raw text.
const scrubbing = (s) => (s?.u.redactResults ?? CONFIG.redactResults);
const scrub = (s, r) => (scrubbing(s) ? redactResult(r) : r);
// For prompts/get and resources/read, whose results must keep their shape: a failure throws instead of returning an error result.
const scrubStrict = (s, r) => (scrubbing(s) ? redactValue(r) : r);

const audit = createAudit(CONFIG.audit);
let auditWarned = false;
// Waits for queued audit lines, at most ms, so a shutdown does not lose the tail of the log or hang on a stuck disk.
export const flushAudit = (ms = 1000) => Promise.race([audit.flush(), new Promise((r) => setTimeout(r, ms).unref())]);
const limiter = createRateLimiter(CONFIG.upstreams);
export const poolCtx = { forward, failTtlMs: FAIL_TTL_MS };

// forward() with the rate limit in front. A limited call is a router-made result that never started, so a pool
// moves on to its next member (whose bucket is separate). `rec` collects what the audit line needs.
// rec.limited ends true only when every attempt of the call was refused by the limiter (the final result is then the
// router's rate-limit error); one attempt that got through, or failed for another reason, clears it.
const guarded = (rec) => async (s, account, tool, args, extra) => {
  rec.account = account;
  const d = limiter.take(s.u.name, account, tool.name);
  rec.attempts = (rec.attempts ?? 0) + 1;
  if (!d.ok) rec.refused = (rec.refused ?? 0) + 1;
  rec.limited = rec.refused === rec.attempts;
  if (!d.ok) return { upstream: false, started: false, result: errorResult(limitMessage(d)) };
  return forward(s, account, tool, args, extra);
};

// One tool call by exposed name: the single path for direct calls and for search mode's call_tool. `rec` collects
// what the audit line needs.
export async function callTool(name, rawArgs, extra, rec = {}) {
  const hit = surface().get(name);
  if (!hit) return errorResult(`Unknown tool "${name}"`);
  const { s, tool, names, choices } = hit;
  const { [s.u.selector]: given, ...args } = rawArgs ?? {};
  // null counts as "not given", so it can never slip past requireAccount or the risk gate into the default account.
  const picked = given ?? undefined;
  const account = typeof picked === "string" ? picked : pickDefault(s.u, choices);
  // Only names the config knows are recorded; anything else is "?" plus its length (a client may paste secrets there).
  const known = typeof account === "string" && (choices.includes(account) || s.authBroken.has(account));
  Object.assign(rec, { upstream: s.u.name, tool: tool.name, exposed: name, requested: known ? account : "?", args });
  delete rec.toolLen;
  if (known) delete rec.requestedLen; else rec.requestedLen = typeof account === "string" ? account.length : 0;
  if (picked !== undefined && typeof picked !== "string") return errorResult(`Argument "${s.u.selector}" must be a string. Available: ${choices.join(", ")}`);
  if (picked === undefined && s.u.requireAccount) return errorResult(`Argument "${s.u.selector}" is required for ${s.u.name}. Available: ${choices.join(", ")}`);
  const gate = gateError(s.u, tool, picked, choices);
  if (gate) { rec.denied = true; return errorResult(gate); }
  const gForward = guarded(rec);
  const pool = s.pools.get(account);
  if (pool) return scrub(s, await callPool({ ...poolCtx, forward: gForward, onDenied: () => { rec.denied = true; } }, s, pool, tool, args, extra));
  if (!names.includes(account) && s.authBroken.has(account)) return errorResult(s.authBroken.get(account));
  if (!names.includes(account))
    return errorResult(`Unknown account "${account}". Available: ${names.join(", ")}`);
  if (!allowed(s.u, account, tool.name)) {
    rec.denied = true;
    return errorResult(`Tool "${tool.name}" is not permitted for account "${account}"`);
  }
  return scrub(s, (await gForward(s, account, tool, args, extra)).result);
}

export function makeServer() {
  const first = [...state.values()].find((s) => s.baseTools) ?? [...state.values()][0];
  const multi = state.size > 1;
  const entry = (s) => ({ name: s.u.name, trusted: s.u.instructionsOverride != null, text: s.u.instructionsOverride ?? s.instructions });
  const instructions = buildInstructions(multi ? [...state.values()].map(entry) : [entry(first)], multi);
  const loaded = [...state.values()].filter((s) => s.baseTools);
  const capabilities = { tools: { listChanged: true } };
  if (loaded.some((s) => s.caps.prompts)) capabilities.prompts = {};
  if (loaded.some((s) => s.caps.resources)) capabilities.resources = {};
  const server = new Server(multi ? { name: "acctmux", version: PKG.version } : first.serverInfo, { capabilities, instructions });
  if (capabilities.prompts) {
    server.setRequestHandler("prompts/list", async () => {
      await ensureLoaded();
      return { prompts: [...promptSurface()].map(([name, { prompt }]) => ({ ...prompt, name })) };
    });
    server.setRequestHandler("prompts/get", async (req) => {
      await ensureLoaded();
      const hit = promptSurface().get(req.params.name);
      if (!hit) throw new Error(`Unknown prompt "${req.params.name}"`);
      const r = await withChild(hit.s, pickDefault(hit.s.u, accountNames(hit.s.u)), (entry) =>
        entry.client.request({ method: "prompts/get", params: { ...req.params, name: hit.prompt.name } } ));
      return scrubStrict(hit.s, r);
    });
  }
  if (capabilities.resources) {
    server.setRequestHandler("resources/list", async (req) => {
      await ensureLoaded();
      let pending;
      try { pending = req.params?.cursor ? JSON.parse(Buffer.from(req.params.cursor, "base64url").toString()) : null; }
      catch { throw new Error("Invalid cursor"); }
      const targets = (pending ?? loaded.filter((x) => x.caps.resources).map((x) => ({ u: x.u.name, c: undefined })))
        .map((t) => ({ ...t, s: state.get(t.u) }))
        .filter((t) => t.s?.baseTools && t.s.caps.resources && allowed(t.s.u, pickDefault(t.s.u, accountNames(t.s.u)), "resources/list"));
      const resources = [];
      const next = [];
      await Promise.all(targets.map(async (t) => {
        const account = pickDefault(t.s.u, accountNames(t.s.u));
        try {
          const r = await withChild(t.s, account, (entry) =>
            entry.client.request({ method: "resources/list", params: t.c ? { cursor: t.c } : {} }));
          resources.push(...r.resources.map((x) => ({ ...x, uri: wrapUri(t.s, account, x.uri) })));
          if (r.nextCursor) next.push({ u: t.u, c: r.nextCursor });
        } catch (e) { log("resources/list failed", t.u, e.message); }
      }));
      return { resources, ...(next.length ? { nextCursor: Buffer.from(JSON.stringify(next)).toString("base64url") } : {}) };
    });
    server.setRequestHandler("resources/read", async (req) => {
      await ensureLoaded();
      const w = unwrapUri(req.params.uri);
      const s = w && state.get(w.upstream);
      if (!s?.baseTools || !s.caps.resources) throw new Error(`Unknown resource "${req.params.uri}"`);
      const names = accountNames(s.u);
      if (!names.includes(w.account)) throw new Error(`Unknown account "${w.account}". Available: ${names.join(", ")}`);
      if (!allowed(s.u, w.account, "resources/read")) throw new Error(`Reading resources is not permitted for account "${w.account}"`);
      const r = await withChild(s, w.account, (entry) =>
        entry.client.request({ method: "resources/read", params: { uri: w.uri } }));
      const clean = scrubStrict(s, r);
      return { ...clean, contents: clean.contents.map((c, i) => ({ ...c, uri: wrapUri(s, w.account, r.contents[i].uri) })) };
    });
  }
  server.setRequestHandler("tools/list", async () => {
    await ensureLoaded();
    if (CONFIG.searchMode) return { tools: searchTools() };
    return { tools: [...surface().values()].map((e) => ({ ...stripAlwaysLoad(e.tool), name: e.exposed, ...(e.description === undefined ? {} : { description: e.description }), inputSchema: gateSchema(withSelector(e.tool, e.s, e.choices), e.s.u, e.tool) })) };
  });
  server.setRequestHandler("tools/call", async (req, ctx) => {
    const extra = { signal: ctx.mcpReq.signal };
    await ensureLoaded();
    const nm = req.params.name;
    const rec = { args: req.params.arguments, tool: "?", exposed: "?", toolLen: typeof nm === "string" ? nm.length : 0 }, t0 = Date.now();
    let result;
    try {
      return (result = CONFIG.searchMode
        ? await searchCall(req.params, extra, { surface, withSelector, callTool: (n, a, x) => callTool(n, a, x, rec) })
        : await callTool(req.params.name, req.params.arguments, extra, rec));
    }
    catch (e) {
      // With redaction on, an error thrown by the forward or the pool is scrubbed like a result, not passed on raw.
      const s = state.get(rec.upstream);
      if (s ? scrubbing(s) : CONFIG.redactResults) return (result = errorResult(redact(String(e?.message ?? e))));
      result = errorResult(e.message);
      throw e;
    }
    finally {
      if (audit.enabled) {
        try {
          const e = { ...rec };
          for (const k of ["args", "limited", "denied", "attempts", "refused"]) delete e[k];
          audit.record({ upstream: null, requested: null, account: null, ...e, outcome: outcomeOf(rec, result), ms: Date.now() - t0, args: rec.args });
        } catch (e) { if (!auditWarned) { auditWarned = true; log("audit: record failed -", e.message, "(the call result is unaffected)"); } }
      }
    }
  });
  return server;
}

