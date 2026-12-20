import { PKG, log, errorResult, stripAlwaysLoad } from "./util.mjs";
import { accountNames, pickDefault, allowed } from "./accounts.mjs";
import { Server, CONFIG, state, FAIL_TTL_MS } from "./runtime.mjs";
import { callPool } from "./pool.mjs";
import { redact, redactResult, redactValue } from "./redact.mjs";
import { buildInstructions } from "./instructions.mjs";
import { gateError, gateSchema } from "./risk.mjs";
import { forward, withChild, ensureLoaded, undispatched } from "./workers.mjs";
import { createAudit, outcomeOf } from "./audit.mjs";
import { createRateLimiter, limitMessage } from "./ratelimit.mjs";
import { visibleTools } from "./overrides.mjs";
import { scopeSurface } from "./clients.mjs";
import { breakerOf } from "./breaker.mjs";
import * as metrics from "./metrics.mjs";
import { searchTools, searchCall, META_TOOLS } from "./search.mjs";

export function selectorDescription(s, scope = null) {
  const visible = [...s.pools.values()].filter((p) => !scope || scope.accountOk(s, p.name));
  if (!visible.length) return s.u.selectorDescription;
  const pools = visible.map((p) => `"${p.name}" (${p.strategy} over ${p.members.join(", ")})`).join("; ");
  return `${s.u.selectorDescription}. Pools pick a member account for you and switch to the next one when an account's quota is exhausted: ${pools}`;
}

// The tool as tools/list shows it (also what a reload compares to decide whether clients must be told).
export const listedTool = (e, scope = null) => ({ ...stripAlwaysLoad(e.tool), name: e.exposed, ...(e.description === undefined ? {} : { description: e.description }), inputSchema: gateSchema(withSelector(e.tool, e.s, e.choices, scope), e.s.u, e.tool) });

export function withSelector(tool, s, choices, scope = null) {
  const schema = structuredClone(tool.inputSchema ?? { type: "object", properties: {} });
  const prop = { type: "string", enum: choices, description: selectorDescription(s, scope) };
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

const warnedClash = new Set();
// Exposed tool name -> { s, tool }. A name offered by more than one upstream is prefixed "<upstream>__".
// A scoped view counts name clashes only among in-scope upstreams, so prefixes never reveal an upstream the client cannot use.
export function surface(scope = null) {
  const loaded = [...state.values()].filter((s) => s.baseTools && (!scope || scope.upstreamOk(s.u)));
  const visible = new Map(loaded.map((s) => [s, visibleTools(s)]));
  const count = clashCount(loaded, (s) => visible.get(s));
  const out = new Map();
  for (const s of loaded) {
    const names = accountNames(s.u);
    const choices = s.pools.size ? [...names, ...[...s.pools.keys()].filter((p) => !names.includes(p))] : names;
    for (const { tool: t, name, description } of visible.get(s)) {
      if (!names.some((n) => allowed(s.u, n, t.name))) continue;
      const exposed = exposedName(s, count, name);
      // Two upstreams can still end on the same final name (a literal "b__echo" next to upstream b's "echo"): the earlier upstream
      // in the config keeps it, so which tool a name reaches never depends on load order, and the loss is logged once.
      const prev = out.get(exposed);
      if (prev && prev.s !== s) {
        const key = `${exposed}\0${prev.s.u.name}\0${s.u.name}`;
        if (!warnedClash.has(key)) { warnedClash.add(key); log(`name collision: "${exposed}" is offered by ${prev.s.u.name} and ${s.u.name}; only ${prev.s.u.name}'s is exposed`); }
        continue;
      }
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
    // No account right now (a scanned directory vanished): nothing to serve a prompt from, and starting a worker for "undefined" would run on ambient credentials.
    const account = pickDefault(s.u, accountNames(s.u));
    if (account === undefined || !allowed(s.u, account, "prompts/get")) continue;
    for (const p of s.prompts) {
      const exposed = exposedName(s, count, p.name);
      // Same rule as tools: the earlier upstream keeps a final-name collision, logged once.
      const prev = out.get(exposed);
      if (prev && prev.s !== s) {
        const key = `prompt\0${exposed}\0${prev.s.u.name}\0${s.u.name}`;
        if (!warnedClash.has(key)) { warnedClash.add(key); log(`name collision: prompt "${exposed}" is offered by ${prev.s.u.name} and ${s.u.name}; only ${prev.s.u.name}'s is exposed`); }
        continue;
      }
      out.set(exposed, { s, prompt: p });
    }
  }
  return out;
}

// Resources are account-specific, so their URIs are namespaced: acctmux://<upstream>/<account>/<encoded original uri>.
// resources/list shows each upstream's default account; resources/read accepts any account's URI.
export const wrapUri = (s, account, uri) => `acctmux://${s.u.name}/${account}/${encodeURIComponent(uri)}`;
export const unwrapUri = (uri) => {
  const m = /^acctmux:\/\/([^/]+)\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) return null;
  try { return { upstream: m[1], account: m[2], uri: decodeURIComponent(m[3]) }; }
  catch { return null; } // invalid percent-encoding: not one of ours
};

// Tool results reach the client scrubbed when "redactResults" is on (per upstream, else top level). Runs after forward() and
// the pool checks, which need the raw text.
const scrubbing = (s) => (s?.u.redactResults ?? CONFIG.redactResults);
// For prompts/get and resources/read, whose results must keep their shape: a failure throws instead of returning an error result.
// `on` is the setting read once when the request was admitted, so a reload while it runs cannot switch scrubbing off for its response.
const scrubStrict = (on, r) => (on ? redactValue(r) : r);
// A failure of prompts/get or resources/read keeps its error shape but loses any secret the upstream put in its message.
const guardErrors = async (on, fn) => {
  try { return await fn(); }
  catch (e) { if (on) throw new Error(redact(String(e?.message ?? e))); throw e; }
};

const audit = createAudit(CONFIG.audit);
let auditWarned = false;
// Waits for queued audit lines, at most ms, so a shutdown does not lose the tail of the log or hang on a stuck disk.
export const flushAudit = (ms = 1000) => Promise.race([audit.flush(), new Promise((r) => setTimeout(r, ms).unref())]);
// Reads the upstream's current rateLimit on every call, so a config reload applies (audit settings stay restart-only).
const limiter = createRateLimiter((name) => state.get(name)?.u.rateLimit);
export const poolCtx = { forward, failTtlMs: FAIL_TTL_MS };

// forward() with the rate limit in front. A limited call is a router-made result that never started, so a pool
// moves on to its next member (whose bucket is separate). `rec` collects what the audit line needs.
// rec.limited ends true only when every attempt of the call was refused by the limiter (the final result is then the
// router's rate-limit error); one attempt that got through, or failed for another reason, clears it.
// An account whose breaker is refusing calls skips the limiter, so a call the breaker will refuse spends no token.
// rec.account is the account whose upstream the call reached, set only then: a call the limiter or breaker refused, or whose
// start failed, names none, and a failover keeps the member that answered rather than a later one that never ran it.
const guarded = (rec, client = null) => async (s, account, tool, args, extra) => {
  const sent = async () => {
    let r;
    try { r = await forward(s, account, tool, args, extra); } catch (e) { if (!undispatched.has(e)) rec.account = account; throw e; }
    if (r.started !== false) rec.account = account;
    return r;
  };
  if (breakerOf(s)?.peek(account)) { rec.attempts = (rec.attempts ?? 0) + 1; rec.limited = rec.refused === rec.attempts; return sent(); }
  const d = limiter.take(s.u.name, account, tool.name, client);
  rec.attempts = (rec.attempts ?? 0) + 1;
  if (!d.ok) rec.refused = (rec.refused ?? 0) + 1;
  rec.limited = rec.refused === rec.attempts;
  if (!d.ok) metrics.inc("acctmux_calls_total", { upstream: s.u.name, tool: tool.name, outcome: "rate_limited" });
  if (!d.ok) return { upstream: false, started: false, result: errorResult(limitMessage(d)) };
  return sent();
};

// One tool call by exposed name: the single path for direct calls and for search mode's call_tool. `rec` collects
// what the audit line needs.
export async function callTool(name, rawArgs, extra, rec = {}, scope = null) {
  const hit = (scope ? scopeSurface(surface(scope), scope, allowed) : surface()).get(name);
  if (!hit) {
    // Search mode's call_tool pre-labelled the record with the meta tool; an unknown inner name is "?" plus its length, like a direct call.
    Object.assign(rec, { tool: "?", exposed: "?", toolLen: typeof name === "string" ? name.length : 0, args: rawArgs });
    // No upstream to ask: the top-level setting decides, since the name may hold anything the client typed.
    return CONFIG.redactResults ? redactResult(errorResult(`Unknown tool "${name}"`)) : errorResult(`Unknown tool "${name}"`);
  }
  const { s, tool, names, choices } = hit;
  // Decided once, at admission: a reload while the call runs must not change how its result or error is treated.
  const scrubOn = rec.scrubbed = scrubbing(s);
  const scrub = (r) => (scrubOn ? redactResult(r) : r);
  // Every router-made error below goes through the same boundary as an upstream result: it can echo what the client typed.
  const fail = (text) => scrub(errorResult(text));
  // Own properties only: "constructor" or "__proto__" must not be read off Object.prototype when the client omits it.
  const raw = rawArgs ?? {};
  const given = Object.hasOwn(raw, s.u.selector) ? raw[s.u.selector] : undefined;
  const args = Object.fromEntries(Object.entries(raw).filter(([k]) => k !== s.u.selector));
  // null counts as "not given", so it can never slip past requireAccount or the risk gate into the default account.
  const picked = given ?? undefined;
  const account = typeof picked === "string" ? picked : pickDefault(s.u, choices);
  // Only names the config knows are recorded; anything else is "?" plus its length (a client may paste secrets there).
  const known = typeof account === "string" && (choices.includes(account) || (s.authBroken.has(account) && (!scope || scope.accountOk(s, account))));
  Object.assign(rec, { upstream: s.u.name, tool: tool.name, exposed: name, requested: known ? account : "?", args });
  delete rec.toolLen;
  if (known) delete rec.requestedLen; else rec.requestedLen = typeof account === "string" ? account.length : 0;
  if (picked !== undefined && typeof picked !== "string") return fail(`Argument "${s.u.selector}" must be a string. Available: ${choices.join(", ")}`);
  if (picked === undefined && s.u.requireAccount) return fail(`Argument "${s.u.selector}" is required for ${s.u.name}. Available: ${choices.join(", ")}`);
  if (scope && !scope.accountOk(s, account)) return fail(`Unknown account "${account}". Available: ${choices.join(", ")}`);
  const gate = gateError(s.u, tool, picked, choices);
  if (gate) { rec.denied = true; return fail(gate); }
  const gForward = guarded(rec, scope?.slug ?? null);
  const pool = s.pools.get(account);
  if (pool) return scrub(await callPool({ ...poolCtx, forward: gForward, onDenied: () => { rec.denied = true; } }, s, pool, tool, args, extra));
  if (!names.includes(account) && s.authBroken.has(account)) return fail(s.authBroken.get(account));
  if (!names.includes(account))
    return fail(`Unknown account "${account}". Available: ${names.join(", ")}`);
  if (!allowed(s.u, account, tool.name)) {
    rec.denied = true;
    return fail(`Tool "${tool.name}" is not permitted for account "${account}"`);
  }
  return scrub((await gForward(s, account, tool, args, extra)).result);
}

// `scope` (from lib/clients.mjs) narrows a scoped client's view; null is the full-access main token. Scoped clients get
// no prompts or resources (they are per-upstream default-account views that a scope cannot express) and only the
// instructions of upstreams they may use.
// resources/list cursors are ours but travel through the client, so they are checked: a list of at most one { u, c } per
// upstream (u an upstream name, c that upstream's own cursor), small. Anything else would let a client fan one request out into many.
const MAX_CURSOR = 8192;
function parseCursor(raw) {
  if (!raw) return null;
  if (typeof raw !== "string" || raw.length > MAX_CURSOR) throw new Error("Invalid cursor");
  let v;
  // Canonical base64url only (Buffer would skip stray characters), and the cursor must re-encode to itself.
  try {
    const buf = Buffer.from(raw, "base64url");
    if (!/^[A-Za-z0-9_-]+$/.test(raw) || buf.toString("base64url") !== raw) throw new Error("x");
    v = JSON.parse(buf.toString());
  } catch { throw new Error("Invalid cursor"); }
  const seen = new Set();
  const ok = Array.isArray(v) && v.length <= state.size && v.every((t) => {
    if (typeof t !== "object" || t === null || typeof t.u !== "string" || seen.has(t.u) || !state.has(t.u) || Object.keys(t).some((k) => k !== "u" && k !== "c") || (t.c !== undefined && typeof t.c !== "string")) return false;
    seen.add(t.u);
    return true;
  });
  if (!ok) throw new Error("Invalid cursor");
  return v.map((t) => ({ u: t.u, c: t.c }));
}

export function makeServer(scope = null) {
  const mine = [...state.values()].filter((s) => !scope || scope.upstreamOk(s.u));
  const first = mine.find((s) => s.baseTools) ?? mine[0] ?? [...state.values()][0];
  const multi = scope ? mine.length !== 1 : state.size > 1;
  const view = () => (scope ? scopeSurface(surface(scope), scope, allowed) : surface());
  // Instructions and server identity come from whichever account loaded the catalog; a client limited to some accounts of an
  // upstream may not be one of them, so it gets only what the operator wrote (instructionsOverride), never upstream-supplied text.
  const limited = (s) => scope?.accountsLimited(s.u);
  const entry = (s) => ({ name: s.u.name, trusted: s.u.instructionsOverride != null, text: s.u.instructionsOverride ?? (limited(s) ? undefined : s.instructions) });
  const instructions = buildInstructions(multi ? mine.map(entry) : [entry(first)], multi);
  const loaded = mine.filter((s) => s.baseTools);
  const capabilities = { tools: { listChanged: true } };
  if (!scope && loaded.some((s) => s.caps.prompts)) capabilities.prompts = {};
  if (!scope && loaded.some((s) => s.caps.resources)) capabilities.resources = {};
  const server = new Server(multi || limited(first) ? { name: "acctmux", version: PKG.version } : first.serverInfo, { capabilities, instructions });
  if (capabilities.prompts) {
    server.setRequestHandler("prompts/list", async () => {
      await ensureLoaded(scope, { wait: false });
      return { prompts: [...promptSurface()].map(([name, { prompt }]) => ({ ...prompt, name })) };
    });
    server.setRequestHandler("prompts/get", async (req) => {
      await ensureLoaded(scope, { wait: false });
      const hit = promptSurface().get(req.params.name);
      if (!hit) throw new Error(`Unknown prompt "${req.params.name}"`);
      const account = pickDefault(hit.s.u, accountNames(hit.s.u));
      if (account === undefined) throw new Error(`Unknown prompt "${req.params.name}"`);
      const on = scrubbing(hit.s);
      const r = await guardErrors(on, () => withChild(hit.s, account, (entry) =>
        entry.client.request({ method: "prompts/get", params: { ...req.params, name: hit.prompt.name } } )));
      return scrubStrict(on, r);
    });
  }
  if (capabilities.resources) {
    server.setRequestHandler("resources/list", async (req) => {
      await ensureLoaded(scope, { wait: false });
      const pending = parseCursor(req.params?.cursor);
      const targets = (pending ?? loaded.filter((x) => x.caps.resources).map((x) => ({ u: x.u.name, c: undefined })))
        .map((t) => ({ ...t, s: state.get(t.u) }))
        .filter((t) => { const a = t.s && pickDefault(t.s.u, accountNames(t.s.u)); return a !== undefined && t.s.baseTools && t.s.caps.resources && allowed(t.s.u, a, "resources/list"); });
      const resources = [];
      const next = [];
      await Promise.all(targets.map(async (t) => {
        const account = pickDefault(t.s.u, accountNames(t.s.u));
        const on = scrubbing(t.s);
        try {
          const r = await withChild(t.s, account, (entry) =>
            entry.client.request({ method: "resources/list", params: t.c ? { cursor: t.c } : {} }));
          for (const x of r.resources) {
            // A URI that carries a secret cannot be shown (the wrapped form is reversible) nor altered (it would stop working): it is left out.
            if (on && (redact(String(x.uri)) !== String(x.uri))) { log("resources/list: left out a resource whose URI holds a secret", t.u); continue; }
            resources.push({ ...scrubStrict(on, x), uri: wrapUri(t.s, account, x.uri) });
          }
          if (r.nextCursor) next.push({ u: t.u, c: r.nextCursor });
        } catch (e) { log("resources/list failed", t.u, e.message); }
      }));
      return { resources, ...(next.length ? { nextCursor: Buffer.from(JSON.stringify(next)).toString("base64url") } : {}) };
    });
    server.setRequestHandler("resources/read", async (req) => {
      await ensureLoaded(scope, { wait: false });
      const w = unwrapUri(req.params.uri);
      const s = w && state.get(w.upstream);
      if (!s?.baseTools || !s.caps.resources) throw new Error(`Unknown resource "${req.params.uri}"`);
      const names = accountNames(s.u);
      if (!names.includes(w.account)) throw new Error(`Unknown account "${w.account}". Available: ${names.join(", ")}`);
      if (!allowed(s.u, w.account, "resources/read")) throw new Error(`Reading resources is not permitted for account "${w.account}"`);
      const on = scrubbing(s);
      const r = await guardErrors(on, () => withChild(s, w.account, (entry) =>
        entry.client.request({ method: "resources/read", params: { uri: w.uri } })));
      const clean = scrubStrict(on, r);
      return { ...clean, contents: clean.contents.map((c) => ({ ...c, uri: wrapUri(s, w.account, c.uri) })) };
    });
  }
  server.setRequestHandler("tools/list", async () => {
    await ensureLoaded(scope, { wait: false });
    if (CONFIG.searchMode) return { tools: searchTools() };
    return { tools: [...view().values()].map((e) => listedTool(e, scope)) };
  });
  server.setRequestHandler("tools/call", async (req, ctx) => {
    const extra = { signal: ctx.mcpReq.signal };
    await ensureLoaded(scope, { wait: false });
    const nm = req.params.name;
    const rec = { args: req.params.arguments, tool: "?", exposed: "?", toolLen: typeof nm === "string" ? nm.length : 0, client: scope?.slug ?? null }, t0 = Date.now();
    // Search mode's meta calls are audited under the meta tool's name (call_tool is then overwritten by the inner tool).
    if (CONFIG.searchMode && META_TOOLS.some((m) => m.name === nm)) { rec.tool = nm; delete rec.toolLen; }
    let result;
    try {
      const out = CONFIG.searchMode
        ? await searchCall(req.params, extra, { surface: view, scopeKey: scope?.slug ?? null, withSelector: (t, st, c) => gateSchema(withSelector(t, st, c, scope), st.u, t), callTool: (n, a, x) => callTool(n, a, x, rec, scope) })
        : await callTool(req.params.name, req.params.arguments, extra, rec, scope);
      // An error the search meta tools made themselves (no upstream chosen yet, so callTool did not scrub it) can echo client input.
      return (result = out?.isError && rec.scrubbed === undefined && CONFIG.redactResults ? redactResult(out) : out);
    }
    catch (e) {
      // With redaction on, an error thrown by the forward or the pool is scrubbed like a result, not passed on raw.
      if (rec.scrubbed ?? CONFIG.redactResults) return (result = errorResult(redact(String(e?.message ?? e))));
      result = errorResult(e.message);
      throw e;
    }
    finally {
      if (audit.enabled) {
        try {
          const e = { ...rec };
          for (const k of ["args", "limited", "denied", "attempts", "refused", "scrubbed"]) delete e[k];
          audit.record({ upstream: null, requested: null, account: null, ...e, outcome: outcomeOf(rec, result), ms: Date.now() - t0, args: rec.args });
        } catch (e) { if (!auditWarned) { auditWarned = true; log("audit: record failed -", e.message, "(the call result is unaffected)"); } }
      }
    }
  });
  return server;
}

