import path from "node:path";
import { createRequire } from "node:module";
import { expand, log } from "./util.mjs";
import { loadConfig, loadToken, ConfigInvalid } from "./config.mjs";
import { accountNames } from "./accounts.mjs";
import { setLogRedaction } from "./redact.mjs";

function loadConfigOrExit() {
  try { return loadConfig(); }
  catch (e) {
    if (!(e instanceof ConfigInvalid)) throw e;
    for (const m of e.errors) console.error(m);
    process.exit(1);
  }
}

export const CONFIG = loadConfigOrExit();
export const TOKEN_HASH = loadToken(CONFIG);
setLogRedaction(CONFIG.redact);
// A client token equal to the main token would give that client the full /mcp surface through its own slug's credentials; refuse it.
for (const c of CONFIG.clients.values()) if (TOKEN_HASH && c.hash.equals(TOKEN_HASH)) { console.error(`clients.${c.slug}: its token is the same as the main auth token; give every client its own token`); process.exit(1); }
const require = createRequire(path.join(expand(CONFIG.sdkRoot), "package.json"));
const sdk = (p) => import(require.resolve(p));
export const { Server, createMcpHandler } = await sdk("@modelcontextprotocol/server");
export const { Client } = await sdk("@modelcontextprotocol/client");
export const { StdioClientTransport } = await sdk("@modelcontextprotocol/client/stdio");
export const { toNodeHandler } = await sdk("@modelcontextprotocol/node");

export const { accountPollMs: POLL_MS, port: PORT, tcp: TCP, socket: SOCKET, idleMs: IDLE_MS, maxBody: MAX_BODY, connectTimeoutMs: CONNECT_TIMEOUT_MS, loadWaitMs: LOAD_WAIT_MS, failTtlMs: FAIL_TTL_MS } = CONFIG;

export const makeState = (u, pools) => ({ u, children: new Map(), failures: new Map(), authBroken: new Map(), pools, cool: new Map(), usage: new Map(), usageTry: new Map(), baseTools: null, prompts: [], caps: {}, loadFail: 0, serverInfo: { name: u.name, version: "router" }, instructions: undefined });
export const state = new Map(CONFIG.upstreams.map((u) => [u.name, makeState(u, CONFIG.pools.get(u.name))]));

for (const s of state.values()) {
  const known = new Set(["*", ...accountNames(s.u), ...s.pools.keys()]);
  for (const k of Object.keys(s.u.policy)) if (!known.has(k)) log("warning: policy entry", JSON.stringify(k), "of upstream", s.u.name, "matches no account or pool at startup");
}

// The upstream names as configured right now (a reload can change them); scopes read this so a grant is qualified against today's names.
export const liveUpstreamNames = () => new Set(CONFIG.upstreams.map((u) => u.name));

// Set by the HTTP front end: tell clients that listen for changes that the tool list changed.
export const hooks = { toolsChanged: () => {} };
