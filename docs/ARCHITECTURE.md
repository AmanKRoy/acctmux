# Architecture

## Goal
One shared MCP endpoint for N accounts of the same MCP server and M client sessions, with RAM and tool-definition cost that does
not scale with N x M.

## System overview

![acctmux architecture](../assets/architecture.svg)

![Request lifecycle](../assets/request-lifecycle.svg)

## Constraints discovered
1. `@dguido/google-workspace-mcp` ships one bundled `dist/index.js`, **stdio only**, and resolves its profile once
   at startup (`--profile` / `GOOGLE_WORKSPACE_MCP_PROFILE`). One process = one account. Multi-account in one
   process would require forking the bundle.
2. Stdio wrappers behave differently:
   - `supergateway` 4.2.0 (`--stateful`): **one stdio child per client session** -> no sharing (tested: 3 sessions = 3 children).
   - `mcp-proxy` 6.7.21: one shared child for all sessions (tested: 3 sessions, 6 concurrent calls = 1 child), but
     ~112 MB of wrapper overhead per instance, one instance per account, and it strictly validates
     `structuredContent` (breaks `get_status`, which returns `last_error: null`).
3. Each upstream child is ~155 MB fresh, ~180 MB after serving calls (googleapis is heavy).

## Design

```
tools/list  -> cached upstream list + injected `account` property (enum rebuilt per request)
tools/call  -> {account='default', ...args} -> child(account).request(tools/call, args)
```

### Request path
1. `http.mjs` accepts the request on loopback TCP and/or a Unix socket. `/_healthz` is answered first and needs no token.
   Everything else is routed by path: `/mcp` (full surface), `/mcp/<slug>` (a scoped client) or one of the ops paths
   `/_readyz`, `/_status`, `/metrics` (main token only). Only POST is served on `/mcp*` and only GET on the ops paths.
2. Bearer check (`clients.mjs checkBearer`: SHA-256 digests, constant-time, the same 401 for an unknown slug, a wrong token and a
   missing one). Then the browser checks: any `Origin` header, a non-loopback `Host` (TCP only) or a content type that is not exactly
   `application/json` gives 403. The body is read under the `maxBody` cap and parsed.
3. `workers.mjs loadedOrRetry` waits (at most `loadWaitMs`) for upstreams still on their first load, else answers `503` with `Retry-After: 5`.
4. The endpoint's handler (`createMcpHandler`, built once per endpoint from `makeServer(scope)` in `surface.mjs`) creates a fresh
   low-level `Server` for the request. 2026-07-28 requests (with the `_meta` envelope) are served natively, anything else
   through the SDK's stateless 2025 fallback. There is no session table, so a restart loses nothing.
5. `tools/list` returns the exposed surface (`surface()` from the loaded upstreams, filtered by policy, tool overrides and, for a scoped
   client, `scopeSurface`), or with `searchMode` only the three meta tools (`search.mjs`).
6. `tools/call` goes through `callTool` (the single path for direct calls and search mode's `call_tool`): resolve the exposed name,
   pick the account (selector argument, else the upstream's default), enforce `requireAccount` / `requireAccountFor` (`risk.mjs`),
   the client's scope and the per-account policy. A pool name goes to `pool.mjs callPool`, which picks a member and fails over.
7. Each attempt reaches the upstream through `guarded` in `surface.mjs`: the rate limiter (`ratelimit.mjs`) first, unless the
   breaker is already refusing that account, then `workers.mjs forward`. `forward` wraps `forwardRaw` in `withBreaker`
   (`breaker.mjs`) and counts one `acctmux_calls_total` sample (`metrics.mjs`) with the outcome (`ok`, `tool_error`, `router_error`,
   `auth`, `breaker_open`, `rate_limited`, `exception`).
8. `forwardRaw` gets the account's child (`child()`, spawning it if needed), bumps `busy`, sends `tools/call` with the upstream's
   `callTimeoutMs` (default 300 s) and the request's abort signal, re-arms the idle timer, and checks the result against
   `authRequired.resultMatch`.
9. The result is scrubbed when `redactResults` is on, and one audit line is queued when `audit` is configured (see below).

### Module-level state
`runtime.mjs` loads the config, the bearer token and the MCP SDK once, and holds `state`: a Map upstream name -> per-upstream record
(`makeState`: `children`, `failures`, `authBroken`, `pools`, `cool`, `usage`, cached `baseTools`, `prompts`, `caps`, `serverInfo`,
`instructions`). Everything else reads from it. `hooks.toolsChanged` is filled in by `http.mjs` and tells listening clients that the
tool list changed.

### Workers
- **Lazy children**: `children: Map<account, entry>`. The first call spawns (`entry.ready` is stored synchronously, so concurrent
  first calls share one spawn). `busy` stops an idle-kill during a call; `arm()` re-arms an unref'd timer (`idleMs`) after each call.
- **Failures**: a failed start is cached per account for `failTtlMs`, doubling after each further failure in a row up to 10 min, so
  retries fail fast. A login problem (`authRequired`) is kept in `authBroken` and reported as such.
- **Process groups (Linux)**: each child starts as `setsid <command> <args>`, so it leads its own process group (setsid
  execs in place, so the SDK's pid is the group id). `closeEntry()` closes the client, then sends SIGTERM to the rest of the
  group and SIGKILL 2 s later. This stops the real server that `npx`, `uvx` or `sh -c` start one level down, which the SDK
  (it signals only the direct pid) would leave orphaned. Without `/usr/bin/setsid` (or off Linux) only the direct child is stopped.
- **Login rule**: a child keeps the `authRequired` match and message it started with, so an in-flight call uses its own worker's rule even after a reload changed the config. A call that waited on a child a reload replaced is re-admitted against the new policy.
- **Environment**: `spawnSpec` (`reload.mjs`) builds what a child gets: `envPass`-matched `process.env`, upstream and per-account `env`
  with `{account}` and `${VAR}` expanded (`env.mjs`), the `profileEnv` variable, minus the router's own secrets. `doctor.mjs` and the
  reload reuse key use the same function, so they cannot drift from the real spawn.
- **No output validation**: results are forwarded with `client.request(..., CallToolResultSchema)` rather than
  `client.callTool`, which would validate `structuredContent` against the child's `outputSchema` (the `get_status` bug).
- **Account discovery** (`accounts.mjs`): a list, an object of per-account env, or a directory scan (`accounts.root`) done per request,
  keeping the last good scan when a read fails. The source of truth is the package's own token layout, so there is nothing to register.

### Tool cache
Right after the port opens the router loads every upstream in the background (`loadAttempt`): it spawns the default account (then
others, within a time budget of three connect timeouts, if it cannot start), pages through `tools/list` (and `prompts/list`), copies
server info and instructions, and keeps the child warm (idle-killed like any other). Failed loads retry with the same back-off as
failed starts. By default the list is read once. With an upstream's `toolsTtlMs` (`toolcache.mjs`, `toolttl.mjs`), the first list or call
after the TTL starts a background refresh through the account the first load used, only while that child is already running (it never
spawns one). Callers are served the old list meanwhile. A `notifications/tools/list_changed` from that child triggers an earlier
refresh, at most once per `max(1 s, TTL / 10)`. A failed refresh keeps the old list and backs off. When the list changed by a stable
fingerprint, `hooks.toolsChanged()` notifies listening clients. Without `toolsTtlMs` the list changes only when a reload replaces the upstream's children, or on a restart.

### Scoped clients
`clients` in the config give each client its own token and URL, `/mcp/<slug>`, and a slice: upstreams, accounts per upstream, and
`allow` / `deny` tool lists (`clients.mjs`). A scope only narrows what policy allows. `http.mjs` builds one handler per endpoint
from `makeScope(client)`, so a request is served only by the handler of the identity that authenticated it. `scopeSurface` filters
every list and `callTool` re-checks every call. A pool is usable only when every member is granted. Name-clash prefixes are
computed among the in-scope upstreams only. Scoped clients get no prompts and resources, only the instructions of upstreams they may
use, and no ops endpoints. Rate-limit buckets and search indexes are per client. With clients set and no main token, `/mcp` is closed.

### Search mode
With `searchMode: true`, `tools/list` shows `search_tools`, `describe_tool` and `call_tool` instead of every tool (`search.mjs`).
The inner tools are the normal `surface()` entries for that endpoint's scope, so a denied or disabled tool is reported like an
unknown name. `search_tools` ranks by name, description and parameter words (the index is cached per scope and rebuilt when a tool
list, exposed name or description changes). `call_tool` runs the same `callTool` as a direct call, so policy, limits, breaker and
redaction apply unchanged. Audit lines name the inner tool for `call_tool`.

### Pools
`pool.mjs`: a pool name is accepted wherever an account is. It picks a member by strategy, skips members in cooldown, and on a
quota-looking result (`failoverMatch`) cools the member down (`cooldownMs`) and tries the next. A login failure is reported rather than
failed over. Optional `usage` lookups read the member's key from `usage.keyFile` (never blocking on a FIFO) and fetch
the configured URL through `ssrf.mjs` (`safeFetch`: every resolved address is checked and pinned, redirects re-checked, response
size capped).

### Hot reload
`reloader.mjs` (SIGHUP, optionally a file watch with `reload.watch`) re-reads the config and applies it without a restart:
- The new file is parsed and validated completely first; any error keeps the running config, including an `auth` section that would fail startup (the running auth stays either way). Reloads never overlap.
- `reload.mjs diff` compares the two configs: upstreams (keep, start, stop, changed) and (upstream, account) pairs. A live child is reused
  only if its reuse key (`childKey`, a hash of the spawn spec plus `authRequired` and `warmup`) is unchanged.
- Everything that can fail is checked before the first change. Upstream settings are then swapped in place on the existing records, so
  in-flight requests keep a consistent view. Pools whose settings did not change keep their live object.
- Replaced or removed children leave the table at once (new calls start fresh ones) and are closed, process group included, when their
  in-flight calls end or after `reload.graceMs` (default 30 s). Until then they sit in `retiring`.
- The file's order is applied: upstream order decides which wins a tool-name collision, account order the implicit default account, and client grants read live upstream names.
- Pool and breaker results carry a generation (`genOf`): a late quota error or verdict from a replaced account or superseded probe is ignored, and a breaker is reset when a reload changes or disables it.
- `resetAccount` forgets what the router learned about a replaced or removed account (failures, login state, breaker, pool cooldown and
  usage), so new credentials do not inherit the old ones' penalties.
- Settings that are read once at startup (listeners, limits, auth, SDK location, audit, redaction, `searchMode`, `clients`) are
  listed in `RESTART_ONLY`; a reload keeps the running values and warns.
- Changed tool lists are re-read through the new children (the old list stays until the new one loads). If what clients see changed
  (computed for the main view and each scoped client), listening clients get `tools/list_changed`.
- On SIGTERM/SIGINT `router.mjs` stops reloading, calls `beginDrain()` (no worker may start from then on), closes every child and
  retiring child and the listeners, waits until no child process group is left (SIGKILL after 3 s at the latest), flushes the audit
  queue (at most 500 ms) and exits.

### Redaction
Redaction fails closed: input that is not a string, is too large to scan or makes a rule throw becomes `[REDACTED:unscannable]`.
`redact.mjs` holds the pattern rules plus the exact secret values the router knows (main and client tokens, secret-named env values).
- **Logs**: every log line and a failed child's stderr are scrubbed (`redact`, default on).
- **/_status**: always scrubbed, whatever `redact` says, and never contains env, args, command or token values (`status.mjs`).
- **Tool results**: `redactResults` (top level, overridable per upstream) scrubs results after the forward and the pool checks (which need the
  raw text). It is decided when the call, prompt read or resource read is admitted, so a reload mid-call cannot change it. Router-generated errors are scrubbed too. Errors thrown by a forward or pool are
  scrubbed like results.
- **Prompts and resources**: `prompts/get`, `resources/list` and `resources/read` keep their shape under `redactResults`; their errors are
  scrubbed, and a listed resource whose URI holds a secret is left out.
- **Upstream instructions** are capped and neutralised (`instructions.mjs`) before they reach a client's prompt; `instructionsOverride` is trusted.
- **Audit** never holds arguments (see below).

### Audit
Opt-in (`audit`, `audit.mjs`). One JSON line per `tools/call` is queued off the call path and appended to a file only the router's user
can read, with size-based rotation (`maxBytes`, `keep`). Arguments are never written, only an HMAC-SHA256 of their canonical JSON under a
random key kept next to the log. With `chain` every line carries the SHA-256 of the previous line. The line holds upstream, requested
and actual account, tool, client slug, outcome (`ok`, `error`, `denied`, `rate_limited`) and duration; names that the config does not know
are recorded as `?` plus a length. Each record is capped to `maxBytes` on its own (strings shortened, `truncated: true`, else a minimal record). The file is opened without blocking and refused if it is not a regular file or is a symlink. The
queue is flushed on shutdown.

### Operator endpoints
`ops.mjs`: `/_healthz` (no token), `/_readyz` (200 once any upstream loaded), `/_status` (JSON, rebuilt at most once a second) and
`/metrics` (Prometheus text from `metrics.mjs`, label sets capped so a hostile tool name cannot grow memory).

### Other commands
`router.mjs` also runs `init` (`init.mjs` and `presets.mjs`: writes a starter config and token with exclusive file creation),
`doctor` (`doctor.mjs`: starts every account once without calling tools, lists its tools, exit 1 on any failure) and
`connect` (`connect.mjs`: adds or removes acctmux in a client's MCP config, atomically, with a backup).

## Rejected alternatives
| Option | Why not |
|---|---|
| Template unit per account + `mcp-proxy` | M x 270 MB always on; M x 54 tool defs; per-account port map/clients |
| `supergateway` | child per session |
| Fork package for in-process multi-account | patching a 479 KB bundle, breaks every upstream update |
| Socket activation per account | fixes idle RAM only; still M x 54 tool defs and M client entries |
| Round-robin across accounts | accounts are not fungible |

## Alternatives to consider before using this
- Natively multi-account servers (e.g. `taylorwilsdon/google_workspace_mcp`, one process, HTTP, per-call account argument) and Google's official remote
  Workspace MCP servers remove the need for a router entirely, at the cost of a different tool surface and (for the former) a Python stack.
  This router keeps one tool surface for any stdio upstream (the default upstream is `@dguido/google-workspace-mcp`).

## Code layout
`router.mjs` handles `--help`/`--version` and the `init`, `doctor` and `connect` commands, then starts the server, installs the signal
handlers and does the graceful shutdown. Modules in `lib/`:

| Module | Holds |
|---|---|
| `util.mjs` | package info, `~` expansion, `log`, error types, `readSecretFile`, timer limit, back-off |
| `config.mjs` | config validation (all errors in one `ConfigInvalid`), defaults, bearer token loading |
| `presets.mjs` | the opt-in presets (Google Workspace, Tavily, Notion, GitHub) |
| `env.mjs` | forbidden child env names, `${VAR}` expansion in the config, router secrets stripped from children |
| `accounts.mjs` | account discovery, default account, per-account tool policy |
| `runtime.mjs` | loads config, token and MCP SDK once; per-upstream state; `hooks` |
| `workers.mjs` | child processes (spawn, idle kill, process groups), upstream loading, `forward` |
| `surface.mjs` | exposed tool/prompt/resource surface, MCP server handlers, `callTool`, limiter and audit wiring |
| `http.mjs` | HTTP and Unix-socket front end, auth and browser checks, per-endpoint SDK handlers, change notifications |
| `clients.mjs` | scoped clients: config check, bearer check, endpoint parsing, scope filters |
| `pool.mjs` | pools: config, member selection, cooldown, usage lookup, failover loop (takes the call path as an argument, so it imports without a server or SDK) |
| `ssrf.mjs` | guarded outbound fetch used by pool usage lookups |
| `risk.mjs` | tool risk classes from annotations, `requireAccountFor` gate |
| `overrides.mjs` | per-upstream tool rename, description and disable |
| `search.mjs` | search mode meta tools and ranking |
| `ratelimit.mjs` | token-bucket limits per upstream, account and tool |
| `breaker.mjs` | circuit breaker per (upstream, account) |
| `toolcache.mjs`, `toolttl.mjs` | optional tool-list refresh (`toolsTtlMs`): background refresh, scheduling helpers, config check |
| `reload.mjs` | pure half of hot reload: spawn spec, reuse key, config diff, restart-only list |
| `reloader.mjs` | applies a reload: SIGHUP, file watch, retiring children, `resetAccount` |
| `redact.mjs` | secret redaction rules and known secrets |
| `audit.mjs` | opt-in audit log |
| `status.mjs`, `metrics.mjs`, `ops.mjs` | `/_status`, Prometheus counters, `/_healthz` `/_readyz` `/_status` `/metrics` |
| `instructions.mjs` | caps and neutralises upstream instructions |
| `init.mjs`, `connect.mjs`, `doctor.mjs` | the `init`, `connect` and `doctor` commands |

## Failure modes
| Event | Behaviour |
|---|---|
| Child crashes | `client.onclose` removes it and the SDK rejects pending calls immediately (`Connection closed`, ~0.5 s measured); next call respawns. With a breaker, a run of such failures pauses the account |
| Child fails to start | 15 s connect timeout (`connectTimeoutMs`), `isError` result; the failure is cached for `failTtlMs` (30 s, doubling per further failure up to 10 min) so retries fail fast; the child's last stderr is logged (redacted by default; also when the failure makes the router exit; it waits 300 ms first) |
| Upstream hangs on `tools/list` at startup | cut off at the connect timeout; the port is already open and upstreams load in parallel in the background. A request waits for upstreams still on their first attempt for at most `loadWaitMs` (default 20 s), then is served from the upstreams that have loaded; with none loaded it gets `503` with `Retry-After: 5`. The fallback over accounts stops once a time budget of three connect timeouts is spent, and one attempt can finish after that |
| Every upstream fails to load | the router logs `no upstream available` and exits 1 once all first attempts have ended (so systemd restarts it). One working upstream keeps it running |
| Expired/revoked token | upstream starts an interactive OAuth flow and would block for up to 5 min. The router spots the login banner on the child's stderr (`authRequired`), kills the child and returns an actionable error (~3 s); the Google preset sets `BROWSER=true` and `XDG_CURRENT_DESKTOP=X-Generic` so `xdg-open` does not launch a browser even on GNOME or KDE. Re-auth with `... auth --profile <name>` |
| Breaker open | calls to that account fail fast with a message naming the retry time, without touching the upstream, until one probe call succeeds |
| Rate limit hit | the call is refused before it reaches the upstream, with the retry delay in the message; a pool moves to its next member |
| Rejected reload | the running config stays in effect; every problem is logged |
| Router crashes | systemd `Restart=on-failure` (5 s); children are stdio pipes and die with it |
| Unknown account | `isError` result listing valid accounts |
| Client disconnects mid-call | `extra.signal` is forwarded to the child request, which cancels it; the call otherwise ends at the upstream's `callTimeoutMs` (default 5 min). An explicit `notifications/cancelled` sent as a separate request is not honoured for 2025-era clients |

## Trust boundaries
- Binds loopback only (`::1`, or `127.0.0.1` with `host`), on TCP and/or a Unix socket (created with mode 600). Auth is optional (`auth.tokenFile`, `auth.token` or `ACCTMUX_TOKEN`): with a token set, every request except `/_healthz` needs `Authorization: Bearer <token>`
  (constant-time compare of SHA-256 digests, 401 before the body is read, startup refuses a token file that others can read, that is not a regular file or not yours, or a token under 16 characters).
  Without a token any local user/process can invoke any account's tools (including send/delete), which is acceptable only on a single-user machine; `init` creates a token by default.
  The main token is all-powerful over the configured upstreams and accounts. To give a caller less, use `clients`: each gets its own token and `/mcp/<slug>` endpoint limited to the upstreams, accounts and tools it is granted, with no ops endpoints, prompts or resources. `policy` applies to every caller. Do not bind wider than loopback.
- Browser threat: a loopback port is reachable from web pages (cross-origin "simple" POSTs, DNS rebinding). The MCP SDK does
  not enforce Host/Origin by default and its content-type check is a substring match, so a `text/plain; x=application/json`
  POST would run tools. The router rejects any request with an `Origin` header, a non-loopback `Host` (TCP only), or a non-exact
  `application/json` content type (CLI MCP clients send no `Origin`). Request bodies are capped (`ACCTMUX_MAX_BODY`).
- The router never reads an upstream's credential store (it only checks that account directories exist). It does read the bearer-token and client-token files, the audit key it created, and, for pools with `usage`, the key files named in `usage.keyFile`, which it sends only to the configured usage URL (cross-origin redirects drop the key headers; see `ssrf.mjs`).
- Children receive a filtered environment (per-upstream `envPass` regex; the google-workspace default is PATH, HOME, USER, LANG/LC_*, TZ, XDG_*, NODE_OPTIONS, GOOGLE_*). Variables that load foreign code (`NODE_OPTIONS`, `LD_*`, `BASH_ENV` and others) are refused in the config's `env` unless the upstream lists them in `allowUnsafeEnv`, and `ACCTMUX_TOKEN` never reaches a child.
- What upstreams send back is untrusted: instructions are neutralised, and results can be scrubbed of secrets (see Redaction).

## Known limits
See also `docs/LIMITATIONS.md`.
- The tool list is read once per upstream unless `toolsTtlMs` is set; without it, upgrading the upstream package needs a restart (a reload re-reads the list only for an upstream whose children it replaces). The refresh only runs while the refresh account's child is already running.
- Upstream `prompts` and `resources` are forwarded to the main token only. `prompts/get` and `resources/list` use the default account; `resources/read` takes any account through the namespaced URI that `resources/list` returns. 2025-era clients are served per request and cannot be pushed `listChanged`; they see new accounts on their next `tools/list`. 2026-07-28 clients that listen are notified.
- Tool names are prefixed `<upstream>__` only when two *loaded* upstreams clash (or the upstream sets `prefix: "always"`), so a name can change if an upstream that was slow or down at start loads later. Listening 2026-07-28 clients get `tools/list_changed` when that happens; other clients see it on their next `tools/list`. A request's `prompts`/`resources` capabilities and instructions come from the upstreams loaded when it arrived.
- Omitting `account` uses the default account, also for destructive tools, unless the upstream sets `requireAccount` (every tool) or `requireAccountFor` (tools at or above a risk level, from their annotations).
- `subscriptions/listen` streams are capped by the SDK (1024); without auth any local process can fill the cap.
- The forward timeout is `callTimeoutMs` per upstream (default 300 s) and there is no progress forwarding, so very long tools can fail unless it is raised.
- Idle default is 2.5 min: a 10 min idle keeps every touched account resident all day; a cold start costs about 2 s (see the benchmark).
- The startup child (first account) is kept warm and idle-killed like any other.
- The cached upstream tool list is read through one account and assumed to be the same for all (true while `GOOGLE_WORKSPACE_SERVICES` is uniform); the `account` enum is rebuilt from disk per list.
- A tool that already has a parameter named like the selector is refused at load; rename the selector (`selector`, globally or per upstream).
- Settings listed as restart-only (listeners, limits, auth, SDK location, `audit`, `redact`, `redactResults`, `searchMode`, `clients`) are not changed by a reload.
- Worst case RAM (all accounts active): RSS ~90 MB + M x ~180 MB; real marginal (PSS) ~30 MB + M x ~100 MB (~530 MB for 5).
- Context: the injected `account` enum costs ~35 tokens x 54 tools (~1.9k tokens). Claude Code already defers MCP tool schemas, so the
  54-vs-5x54 saving matters mainly for clients that load every schema (e.g. OpenCode). `searchMode` replaces the whole list with three tools.
