import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { expand, log } from "./util.mjs";
import { accountNames } from "./accounts.mjs";
import { CONFIG, TOKEN_HASH, createMcpHandler, toNodeHandler, POLL_MS, PORT, TCP, SOCKET, MAX_BODY, state, hooks, liveUpstreamNames } from "./runtime.mjs";
import { makeServer } from "./surface.mjs";
import { loadedOrRetry } from "./workers.mjs";
import { OPS_PATHS, serveHealthz, serveOps } from "./ops.mjs";
import { parseEndpoint, checkBearer, makeScope } from "./clients.mjs";

const lastAuthLog = new Map();

async function readBody(req, res) {
  const chunks = [];
  let size = 0;
  try {
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) { res.writeHead(413).end(); req.destroy(); return undefined; }
      chunks.push(c);
    }
  } catch { return undefined; } // the client went away mid-body (ECONNRESET "aborted"): nobody left to answer
  try { return JSON.parse(Buffer.concat(chunks).toString() || "null"); }
  catch { res.writeHead(400).end(); return undefined; }
}

// One server per request: 2026-07-28 traffic is served natively, 2025-era traffic through the SDK's stateless fallback.
// The root endpoint serves the full surface; each scoped client (config "clients") gets its own handler built from its scope,
// so a request can only ever be served by the handler of the identity that authenticated it.
const endpoints = new Map([[null, null], ...CONFIG.clients].map(([slug, c]) => {
  const scope = c && makeScope(c, liveUpstreamNames);
  const h = createMcpHandler(() => makeServer(scope), { onerror: (e) => log("mcp error", e.message) });
  return [slug, { client: c, scope, handler: h, serve: toNodeHandler(h, { onerror: (e) => log("request error", e.message) }) }];
}));
hooks.toolsChanged = () => { for (const e of endpoints.values()) e.handler.notify.toolsChanged(); };

// A rejection must never escape: an unhandled one would end the process, and one client's dropped connection must not take every account down.
const handler = (unix) => (req, res) => handle(req, res, unix).catch((e) => {
  log("request error", e?.message);
  if (!res.headersSent && !res.destroyed) res.writeHead(500).end();
});

async function handle(req, res, unix) {
  const route = req.url?.split("?")[0];
  if (route === "/_healthz") { serveHealthz(req, res); return; }
  // Ops paths (/_readyz, /_status, /metrics) belong to the main token only; scoped clients never see them.
  const ops = OPS_PATHS.has(route);
  const target = ops ? { slug: null } : parseEndpoint(req.url);
  if (!target) { res.writeHead(404).end(); return; }
  if (req.method !== (ops ? "GET" : "POST")) { res.writeHead(405, { Allow: ops ? "GET" : "POST" }).end(); return; }
  // Unknown slug, wrong token and missing token take the same path and give the same 401 (no slug enumeration).
  const endpoint = endpoints.get(target.slug);
  const expected = target.slug === null ? TOKEN_HASH : endpoint?.client.hash;
  // With clients configured but no main token, the root endpoint is closed rather than open to everyone.
  if (target.slug !== null || TOKEN_HASH || endpoints.size > 1) {
    const ok = checkBearer(req.headers.authorization, expected);
    if (!ok) {
      // Logged per endpoint (throttled); only slugs that exist are named, so request input cannot flood or forge log lines.
      const who = ops ? route : target.slug === null ? "/mcp" : endpoint ? `/mcp/${target.slug}` : "an unknown endpoint";
      if (Date.now() - (lastAuthLog.get(who) ?? 0) > 10000) { lastAuthLog.set(who, Date.now()); log(`rejected request to ${who} without a valid bearer token`); }
      res.writeHead(401, { "WWW-Authenticate": 'Bearer realm="acctmux"' }).end();
      return;
    }
  }
  const mime = (req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
  // Host is only checked on TCP: a filesystem socket cannot be reached by DNS rebinding.
  const hostOk = unix || /^(\[::1\]|localhost|127\.0\.0\.1):\d+$/.test(req.headers.host || "");
  if (req.headers.origin !== undefined || !hostOk || (req.method === "POST" && mime !== "application/json")) {
    res.writeHead(403).end();
    return;
  }
  if (ops) { serveOps(route, res); return; }
  const body = await readBody(req, res);
  if (body === undefined) return;
  try {
    if (!(await loadedOrRetry(res, endpoint.scope))) return;
    await endpoint.serve(req, res, body);
  } catch (e) {
    log("request error", e.message);
    if (!res.headersSent) res.writeHead(500).end();
  }
}

function listen(server, ...args) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(...args, () => { server.off("error", reject); resolve(); });
  });
}

async function claimSocket(file) {
  if (fs.existsSync(file)) {
    const before = fs.lstatSync(file);
    if (!before.isSocket()) throw new Error(`${file} exists and is not a socket`);
    const probe = await new Promise((resolve) => {
      const c = net.connect(file);
      c.once("connect", () => { c.destroy(); resolve(null); });
      c.once("error", (e) => resolve(e));
    });
    if (probe === null) throw new Error(`${file} is in use by another process`);
    // Only ECONNREFUSED proves nobody listens. A permission error or a transient failure says nothing about the owner, so the path stays.
    if (probe.code !== "ECONNREFUSED") throw new Error(`${file}: cannot tell whether another process uses it (${probe.code ?? probe.message}); remove it by hand if it is stale`);
    // Unlink only the very socket that was probed, not whatever replaced it meanwhile.
    const now = fs.lstatSync(file);
    if (!now.isSocket() || now.ino !== before.ino || now.dev !== before.dev) throw new Error(`${file} changed while it was checked`);
    fs.unlinkSync(file);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
}

// `servers` is filled as listeners open, so the caller can close them on a signal that arrives mid-startup.
export async function serve(servers) {
  const signature = () => JSON.stringify([...state.values()].map((s) => accountNames(s.u)));
  let known = signature();
  setInterval(() => {
    const now = signature();
    if (now === known) return;
    known = now;
    log("accounts changed, notifying listening clients");
    hooks.toolsChanged();
  }, POLL_MS).unref();
  const summary = ["mode:", "per-request", "auth:", TOKEN_HASH ? "bearer" : "none", "upstreams:", [...state.keys()].join(",")];

  if (!TOKEN_HASH && CONFIG.clients.size) log("root endpoint /mcp closed: clients set, no auth (use /mcp/<slug> with a client token, or set auth.tokenFile)");
  else if (!TOKEN_HASH) log("warning: auth is off, so any local process can call every account on this endpoint; set auth.tokenFile (acctmux init creates one)");

  try {
    if (TCP) {
      const server = http.createServer(handler(false));
      await listen(server, PORT, CONFIG.host);
      servers.push(server);
      log("router listening " + (CONFIG.host.includes(":") ? `[${CONFIG.host}]` : CONFIG.host) + ":" + PORT, ...summary);
    }
    if (SOCKET) {
      const file = path.resolve(expand(SOCKET));
      await claimSocket(file);
      const server = http.createServer(handler(true));
      const old = process.umask(0o177);
      try { await listen(server, file); } finally { process.umask(old); }
      servers.push(server);
      log("router listening unix:" + file, ...summary);
    }
  } catch (e) { log("listen error", e.message); process.exit(1); }

}
