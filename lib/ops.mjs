import { state } from "./runtime.mjs";
import { anyLoaded } from "./workers.mjs";
import { buildStatus, poolGauges } from "./status.mjs";
import { render } from "./metrics.mjs";

// Operator endpoints. /_healthz is the only one served without the bearer token (it carries no data); the others go
// through the same auth, Host and Origin checks as /mcp in http.mjs before they reach serveOps.
export const OPS_PATHS = new Set(["/_readyz", "/_status", "/metrics"]);

const send = (res, code, type, body) => res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" }).end(body);

export function serveHealthz(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { Allow: "GET, HEAD" }).end(); return; }
  send(res, 200, "text/plain", req.method === "HEAD" ? undefined : "ok\n");
}

export function serveOps(path, res) {
  if (path === "/_readyz") return anyLoaded() ? send(res, 200, "text/plain", "ready\n") : send(res, 503, "text/plain", "not ready\n");
  if (path === "/metrics") return send(res, 200, "text/plain; version=0.0.4", render(poolGauges(state)));
  return send(res, 200, "application/json", JSON.stringify(buildStatus(state)));
}
