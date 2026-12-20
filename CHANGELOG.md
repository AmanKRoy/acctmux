# Changelog

All notable changes to this project are documented here. Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning: [SemVer](https://semver.org/).

## [0.2.0] - 2026-12-20

### Changed
- Audit lines carry `client` (the scoped client's slug, `null` for the main token), and rate-limit buckets are per client. Metrics report `rate_limited` and `breaker_open` instead of `router_error`, and a call the breaker refuses spends no rate-limit token. A reload now applies `rateLimit` changes and breaker setting changes; changes to `audit`, `redact`, `redactResults`, `searchMode` and `clients` log "restart required".
- Client `allow`/`deny` entries that start with `<configured upstream>__` now match only that upstream's tool. **Upgrade note:** a literal tool `fk__x` of an upstream `fk` must be written `fk__fk__x`. When two upstreams end up with the same exposed tool name, the earlier one in the config keeps it and the router logs "name collision" once per pair.
- Pools no longer move a call to another member when the picked member needs a login (at start or mid-call, for any tool). The call returns that member's login message, so a logged-out account is noticed instead of being quietly replaced. The member's failure stays cached, so later calls skip it until its backoff ends.
- Audit `account` is `null` when the call never reached an upstream (rate-limited, breaker open, failed start); for a pool it is the member that answered. An unknown inner `call_tool` name is audited as tool `?` plus its length. Clients limited by `accounts` on an upstream get only that upstream's `instructionsOverride` and the generic `acctmux` server identity, never text or identity from an account outside their grant. A scoped endpoint waits only for its own upstreams, and no request waits `loadWaitMs` twice.
- Pool usage readings older than twice `ttlMs` are ignored (a usage-service outage no longer blocks a member), and a reading is tied to the pool's usage settings, so a reload that changes them drops it. A circuit-breaker or pool recovery probe is replaced only after the upstream's `callTimeoutMs` plus 60 s, not after `cooldownMs`; late verdicts from retired children or replaced probes are ignored.
- `acctmux connect` takes the port from the config `port` (`ACCTMUX_PORT` is only the default), like the router.
- More startup checks. **Upgrade note:** each of these can stop an existing config from starting; the message names the setting. `tcp` must be `true` or `false`. A `selector` (top level or per upstream) may not be a name `Object.prototype` owns (`constructor`, `toString`, `__proto__`, ...) or `prototype`. A pool `cooldownMs` above 2147483647 and a pool `usage.url` that is not an http(s) URL with a host (`https://`, say) are refused. `accounts` must be a non-empty object whose entries are objects (`{}` is fine). `authRequired.match` and `resultMatch` must be non-empty strings and `message` a string, `warmup.arguments` an object, `selectorDescription` a string, and a client `upstreams: []` or `accounts: {}` is refused. These env keys now need `allowUnsafeEnv`: `GIT_PAGER`, `GIT_ASKPASS`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_SSH`, `GIT_PROXY_COMMAND`, `GIT_EXTERNAL_DIFF`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_TEMPLATE_DIR`, `SSH_ASKPASS`, `SUDO_ASKPASS`, `LESSOPEN`, `LESSCLOSE`, `PYTHONBREAKPOINT`, `SSLKEYLOGFILE`, `OPENSSL_CONF` and `OPENSSL_MODULES`.
- A reload applies more of the file: reordering `upstreams` changes which one keeps a clashing tool name, reordering object-form `accounts` changes the implicit default account, and a client grant such as `b__echo` follows the live upstream names, so it names only that upstream's tool once `b` is added. A reload is refused (logged "keeping the current config") when its auth section would fail a restart: a token under 16 characters, `auth` without a token, an unreadable token file or a client token equal to the main token. Adding, removing or renaming an upstream no longer logs "restart required for clients". A scanned upstream left with no accounts offers no prompts or resources and starts no worker, and a scanned profile directory named like `defaultAccount` is ignored when the root marker already provides that account.
- A call that waited on a child a reload replaced is checked against the new policy and returns "Tool X is not permitted for account Y" if it is now denied. A call uses the login-detection rule and message of the worker it runs on, not the reloaded config's. A failed tool-list load no longer kills a worker that is already serving calls, an account that fails during the first catalog load shows as failed in `/_status` and backs off like any failure, and a reload while a worker starts no longer wipes the new worker's failure backoff or login state. Audit `account` is empty for a call cancelled before it reached a worker.
- Pool and breaker verdicts carry a generation: a quota error from a replaced account or a superseded probe is ignored ("late quota error ignored"), a pool call whose last attempt succeeds after the pool changed returns that result, a reload that disables or changes the breaker resets it, and an upstream's JSON-RPC error answer resets its consecutive-failure count. Removing and restoring a rate limit gives a full bucket. A failing usage lookup for one pool no longer blocks or evicts another pool's lookup of the same member, and credentials containing `$&` or `$1` are sent verbatim in usage headers. Pool configuration errors are listed with the other upstream errors.
- A call, prompt read or resource read keeps the redaction setting it started with across a reload. Router-generated errors (unknown account or tool, gate, missing argument, and search-mode meta-tool errors) are redacted when redaction is on. Config and reload errors name a rejected non-numeric value by type only ("got an array"); numbers, booleans and `null` are still shown, and `auth.token` and `auth.tokenFile` never show a value. An audit record is capped to `maxBytes` on its own (strings are shortened and `truncated: true` is set, else a minimal record is written), and `flush()` writes the final dropped count. `/_status` no longer scrubs non-secret env values such as `HOME`, `USER` and `PATH`.
- Smaller config rules: a rename whose new name equals a disabled tool's original name is not exposed (warning once); `_comment`, `//` and `$...` keys are accepted in `policy` maps and dropped from the loaded config; an earlier upstream keeps a clashing prompt name (logged once); `resources/list` rejects non-canonical base64url cursors, extra fields and unknown upstreams with "Invalid cursor"; an empty `Origin` header gets 403; a JSON syntax error in the config shows only line and column.

- Stricter numeric settings: `breaker.cooldownMs` and `toolsTtlMs` must be whole milliseconds up to 2147483647, `breaker.failures` at most 1,000,000, `rateLimit` `perMinute` between 1e-6 and 1e9 and `burst` between 1 and 1e9. `ACCTMUX_DOCTOR_TIMEOUT_MS` above 2147483647 warns and uses the default. **Upgrade note:** a config with an out-of-range or fractional value here now fails to start; the message names the setting.
- A pool usage `keyFile` that is not a regular file (a FIFO, for example) fails the lookup instead of blocking the router. A loose mode still only warns.
- `acctmux --help` lists every command option, SIGHUP reload and `ACCTMUX_DOCTOR_TIMEOUT_MS`. The npm package now ships `docs/LIMITATIONS.md` and `docs/UPGRADING.md`, and `docs/ARCHITECTURE.md` describes the current code.

### Added
- Strict config check: an unknown key in any section is refused with a "did you mean" hint (keys starting with `_`, `//` or `$` stay free for comments), `warmup` must name a tool, and every problem in the config, pools included, is listed at once instead of only the first. **Upgrade note:** a config that holds a misspelled or unsupported key now fails to start; the message names the key.
- Stricter value checks, all listed with the other config errors. **Upgrade note:** each of these can stop an existing config from starting: an `auth` section with no token or `tokenFile` (or an empty or non-string one) is an error unless `ACCTMUX_TOKEN` is set, where it used to leave auth off; the main `auth.tokenFile` (and `connect` and client token files, which share the reader) must be a regular file owned by the router user, mode 600, at most 64 KiB; `env` and `accounts.<name>.env` keys must be valid variable names with string, number or boolean values; `envPass` must be a non-empty regular expression; `profileEnv` must be `null` or a variable name; `defaultAccount` must be a valid account name and `accounts.root` non-empty; `port` and `ACCTMUX_PORT` must be whole numbers from 1 to 65535; `idleMs`, `connectTimeoutMs`, `loadWaitMs`, `failTtlMs`, `accountPollMs`, `callTimeoutMs`, `reload.graceMs` and `reload.debounceMs` must be whole numbers up to 2147483647; a malformed client `allow`/`deny` list is reported with the other errors instead of crashing; and a Unix socket whose connect test fails with anything but `ECONNREFUSED` (for example `EACCES`) now stops startup with "cannot tell whether another process uses it" instead of being deleted and taken over.
- Upstream names may no longer contain `__` or start or end with `_`, since they are joined as `<upstream>__<tool>`. **Upgrade note:** rename such an upstream.
- Upstream setting `prefix`: `"always"` exposes every tool and prompt as `<upstream>__<name>` from the start, so names stay stable when another upstream loads later. The default `"conditional"` keeps today's names and is documented to change when a clashing upstream finishes loading.
- A warning at load when a pool's `failoverMatch` also matches common login errors (`401`, `invalid_grant`, ...), which would cool a logged-out member as if it were out of quota.

- Secret redaction that fails closed: router log lines and child stderr are scrubbed by default (`redact`), and tool results, prompt and resource reads and tool-call errors can be scrubbed too (`redactResults`, off by default because the entropy rule can mangle long ids). Tokens, keys, JWTs, PEM and PGP blocks, URL credentials and `key=value` secrets become `[REDACTED:<rule>]`; text the scanner cannot handle becomes `[REDACTED:unscannable]`. Token, Bearer/Basic, PEM and `key=value` matches are replaced in full with no size cap (an unterminated PEM block or quoted secret redacts to the end of the text, and a quoted secret may span lines), `Authorization:` covers any scheme, and in structured results every string under a secret-named key (`token`, `password`, `cookie`, ...) is redacted, nested values included. The router also scrubs the exact values it knows (the main token, client token-file tokens, child env values whose names look secret and are 8+ characters; at most 512) from logs, child stderr, errors and `/_status`. A `tokenSha256` cannot be scrubbed because its plaintext is unknown.
- Upstream `instructions` are capped (4096 bytes per upstream, 16384 in total, cut on a UTF-8 boundary); invisible and format characters are stripped, tag-like `<` is softened and forged `[name]` headers are neutralised.
- `${VAR}` and `${VAR:-default}` in `command`, `args`, `env` values, `accounts.root`, `socket` and `auth.token`/`tokenFile`; `$${` is a literal. Other shell forms such as `${x%%y}` are left alone. An unset variable is a config error.
- Risk gating: tools are classified read/write/destructive from MCP annotations (unannotated counts as destructive). `requireAccountFor` refuses risky calls that do not name an account; `risk` corrects wrong annotations.
- Opt-in audit log (`audit`): one JSON line per tool call with upstream, tool, requested and serving account, outcome, duration and an HMAC of the arguments (never the arguments). Mode 0600, size rotation, optional hash chain.
- Opt-in per-upstream rate limits (`rateLimit`): token buckets per account and per tool; refused calls never reach the upstream, and pools skip a limited member.
- `/_healthz` (open), `/_readyz`, `/_status` and `/metrics` (main token, Host and Origin checked). Status output is redacted and never holds env, args or tokens; metrics have bounded label sets.
- `acctmux doctor`: starts each account once (no tool calls, no warm-up), lists its tools, prints OK or FAIL with a redacted reason and exits 1 on any failure.
- `toolOverrides` per upstream: rename, re-describe or disable tools. Policy and pools keep using the original names, and a renamed or disabled tool's original name answers like an unknown tool.
- Opt-in `searchMode`: `tools/list` exposes only `search_tools`, `describe_tool` and `call_tool`, and calls take the normal policy, account and audit path.
- Scoped clients (`clients`): each client gets its own token (stored as a SHA-256 or a mode 600 file) and `/mcp/<slug>` endpoint, limited to chosen upstreams, accounts and tools. Scopes only narrow upstream policy and are checked on every call; unknown slugs and wrong tokens get an identical 401.
- Config hot reload on `SIGHUP`, or on file change with `reload.watch`. Unchanged children keep running, replaced ones finish their calls and close, and an invalid config is refused while the old one keeps serving. Listener, auth and limit settings still need a restart and are logged as such.
- Opt-in per-account circuit breaker (`breaker`): after repeated timeouts or crashes calls fail fast, and one probe tests recovery. Pools skip members with an open breaker.
- Opt-in `toolsTtlMs`: tool and prompt lists are refreshed in the background through a running child (never by starting one), follow `list_changed` from the child, and clients are notified when the tools change.
- `acctmux connect <client> [--uninstall] [--dry-run] [--force]` adds or removes the acctmux entry in Cursor, VS Code, Windsurf and Claude Desktop configs (prints the command for Claude Code), with backups, an atomic write and a masked token.
- `connect` refuses to write what it cannot reproduce. A client file holding a number that would not round-trip exactly (an integer beyond 2^53, a long decimal, `-0`) is refused with "number X cannot be rewritten without changing its value". Output over 1 MiB is written compact, and refused before any write if still too large. A changed credential replaces an existing `Authorization` header of any casing instead of adding a second one, and a `<file>.acctmux.bak` that is a FIFO, symlink or other non-regular file fails clearly. **Upgrade note:** `connect --uninstall` removes an `npx` `acctmux` entry only if it is exactly `npx -y mcp-remote[@version] <url>`; otherwise it exits 1 and points to `--force`. `connect` also exits 1 and writes nothing when scoped clients are configured without a main token (the root `/mcp` endpoint is closed, so the entry would only get 401): use `/mcp/<slug>` and that client's token by hand.
- `lib/ssrf.mjs`: an SSRF guard for outbound http(s) (every resolved address checked at connect time, redirects re-validated, credentials dropped across origins). Pool usage lookups go through it: the usage URL's own host is allowed even when loopback or private, a redirect to another private address is refused, a redirect to another origin drops the key headers, and the response is capped at 1 MiB and the lookup at 5 s.

### Security
- Children never receive `ACCTMUX_TOKEN`, and `${ACCTMUX_TOKEN}` cannot be expanded into a child's config. Config `env` keys that load code before a program starts (`NODE_OPTIONS`, `LD_*`, `DYLD_*`, `PYTHONPATH`, `BASH_FUNC_*`, `npm_config_*` and others) are refused unless the upstream lists them in `allowUnsafeEnv`. **Upgrade note:** a config that sets one of them now fails to start until the key is added to `allowUnsafeEnv`; a plain `${NAME}` in the expanded fields is now expanded (write `$${NAME}` to keep it for a shell).
- A non-string account selector (a number, an object) is an error and no longer falls back to the default account. `null` counts as not given, as MCP clients often send it for optional fields: it never bypasses `requireAccount` or `requireAccountFor`, and uses the default account only when neither is set.

### Fixed
- A tool listed twice by one upstream is offered once. Before, the duplicate counted as a name clash, so even a single upstream's tool was exposed as `<upstream>__<name>`. Tools are now checked one by one when an upstream loads: a tool without a usable name or input schema is dropped with one warning, a bad `outputSchema` or `description` is removed. (The MCP SDK already refuses a `tools/list` reply whose shape is invalid; that makes the one upstream unavailable, not the others.)
- `acctmux init` writes the config and token through a flushed temp file that is hard-linked into place, so a crash never leaves a half-written file, and a symlink at either path (a dangling one included) is never followed or replaced. The token is written before the config, and a kept token file that other users can read is called out.
- On Linux, closing a child (idle-kill, failed start, login failure, shutdown) also stops its grandchildren. Each child now starts through `setsid` as its own process group, and the rest of the group gets SIGTERM, then SIGKILL after 2 s. Before, upstreams started through `npx`, `uvx` or `sh -c` could leave the real server running as an orphan. Checked under a systemd user unit.
- A JSON syntax error in the config no longer echoes a slice of the file (which could be part of a token) to stderr; only the position is kept.
- `env` and per-account `env` must be objects, `sdkRoot` and `socket` must be paths, and `policy: null` is refused instead of crashing at the first call. `auth: null` means no auth.
- A tool name with whitespace or control characters is not offered, so an upstream cannot forge router log lines through it.
- A child's stderr is decoded as one UTF-8 stream, so a multi-byte character split across two chunks is no longer garbled in logs and login detection, and the kept tail never starts with half a surrogate pair.
- A half-open probe that never settles no longer keeps its member out of rotation for good: it is treated as lost after the upstream's `callTimeoutMs` plus 60 s.
- A quota error from a call that was already running no longer drops another call's half-open probe on the same member.
- With `redactResults`, a `resources/read` result no longer carries the upstream's unredacted URI back to the client, and an object in `structuredContent` that merely looks like a content block (`type: "image"`, a `mimeType`) is scrubbed like any other data. Redaction also covers quoted and bare `key=value` secrets longer than 500 characters and values that only start with a `[REDACTED...]` marker.
- `lib/ssrf.mjs`: a 301/302 redirect of a POST becomes a body-less GET, and any other method with a body is refused instead of forwarded to another origin (as 307/308 already were). `safeFetch` honours its deadline and abort signal during DNS, and an IPv4 address embedded in a multicast, link-local or metadata IPv6 range is never allowed, even with `allowPrivate` or `allowHosts`.
- A FIFO or directory given as `auth.tokenFile` or a client `tokenFile` is rejected at config load instead of hanging startup, and a non-regular file at `audit.file` is refused. The audit file is tightened to 0600 on every open.
- Reload and shutdown: replacing a pool member's account (changed env or credentials) clears that account's cooldown, usage count and failure state while other members keep theirs; the child of a scanned account whose profile directory vanished is stopped; a reload that changes only what a scoped client sees (a policy change, say) sends `tools/list_changed`; a pool call in flight when its pool changes or its upstream is removed returns a retry error instead of using stale membership; enabling `toolsTtlMs` by reload works on kept children without a respawn; the config watcher follows symlinks and picks up edits made while it was down; a failed account-directory scan keeps the previous accounts. SIGTERM/SIGINT drain (no new workers), wait up to about 2.5 s for process groups, including those of already closed children, then SIGKILL; repeated signals are ignored and the audit log is flushed last. If every upstream fails at startup the router waits for pending group kills before exiting 1, and does not exit when a reload replaced the failed upstream. `acctmux_child_failures_total` counts every failed start.
- Hardening of the HTTP layer: an aborted request body no longer crashes the router; an invalid `resources/list` cursor (bad shape, duplicates, over 8192 characters) answers "Invalid cursor" and a malformed percent-encoded resource URI "Unknown resource". With `redactResults`, `resources/list` omits resources whose URI contains a secret and scrubs the other fields, and prompt and resource errors are scrubbed.
- `acctmux connect` repairs a loose-permission client file even when the entry is already current (`--dry-run` says "would tighten"), always writes backups with mode 600, prunes only backups with generated `<file>.acctmux.<ISO-timestamp>.bak` names, and refuses a client file that someone else created while it was working. A small gap between its changed-file check and the rename remains when an existing file is updated; there is no lock.
- `acctmux init` snippets quote the token path. `scripts/dguido-to-taylor.mjs` exits 2 for an email that is not a plain filename and writes atomically.
- A hot reload now logs `restart required for clients` when `clients` changed in the file (the comparison never saw the client map before).
- Circuit breaker: a probe replaced after a cooldown can no longer close, reopen or free the probe that replaced it, and turning `breaker` off then on again starts from a clean count.
- With `toolsTtlMs`, removing the account that refreshes the lists no longer stops refreshes for good; a refresh that finishes after a reload retired its child is discarded; a `list_changed` that arrives while a refresh runs is no longer lost. A reload that reads lists through a kept child no longer lets idle-kill close it.
- A reload that only changes a tool description, `requireAccount`, `requireAccountFor` or a risk gate now notifies listening clients that the tool list changed.
- `acctmux doctor` fails (instead of reporting a truncated count) when an upstream's `tools/list` has more than 100 pages, and still kills the child's process group when the child died before the check ended.
- `acctmux connect` expands `${VAR}` in `auth.token` and `auth.tokenFile` like the router, and removes a stale `Authorization` header (or `ACCTMUX_AUTH`) when auth was turned off.
- Audit rotation counts the `prev` hash field, so a chained log file never grows past `maxBytes`.

## [0.1.2] - 2026-11-22

### Changed
- Releases are now published from GitHub Actions with npm trusted publishing (OIDC) and provenance.

## [0.1.1] - 2026-11-22

### Changed
- Package metadata: clearer description and more keywords for npm search, `mcpName` for the official MCP Registry, `server.json`.
- README: "Who needs this" section; docs: optional, user-initiated star mention in the agent setup guide.

## [0.1.0] - 2026-10-26

First tagged version. Earlier work was done under the working name `gw-mcp-router`.

### Added
- HTTP (Streamable) front end with lazy per-account stdio workers, idle kill, and one shared tool list with an optional `account` argument.
- JSON config file: several upstreams per router, account discovery, `{account}` templating, per-account tool policy (`allow`/`deny`), warmup call, prompts/resources forwarding.
- Security options: loopback-only binding, bearer token, Unix socket (mode 600), Origin/Host checks, body cap.
- Opt-in account pools: round-robin, sticky and usage-aware `most-remaining` strategies, quota failover with an explicit retry tool allowlist, per-account cooldown.
- `acctmux init`: writes a starter config from presets, a 600-mode bearer token file (opt out with `--no-auth`), refuses to overwrite a config, prints Claude Code, OpenCode and Codex snippets.
- Presets for Tavily, Notion and GitHub (versions pinned) next to the Google one; `docs/SETUP-FOR-AGENTS.md`.
- A startup warning when bearer auth is off.
- Exponential backoff for accounts and upstreams that fail to start: `failTtlMs`, then doubling per failure up to 10 minutes, reset on success.
- Per-upstream `callTimeoutMs` (default 300000) for the forward timeout.
- Benchmark harness (`scripts/bench.mjs`, `bench-startup.mjs`, `bench-parity.mjs`) and reports in `docs/benchmarks/` (2026-10-23 with real accounts, 2026-10-25 re-run after the SDK v2 migration, credential-free).
- 155 tests against a fake upstream, ESLint, CI on Node 22 and 24, against the newest published MCP SDK, and on macOS.
- `acctmux` executable (`--help`, `--version`), Apache-2.0 licence, launchd and Docker examples (untested).

### Changed
- Renamed to `acctmux`. `ACCTMUX_*` environment variables and `~/.config/acctmux/config.json` are preferred.
- The MCP SDK is now a runtime dependency and is resolved from the package itself when present.

### Fixed (independent review 02)
- Per-account `deny` lists no longer replace the `*` deny list (they add to it).
- A default account that cannot start no longer takes the router down while another account loads in time: other accounts are tried to load the tool list, within a time budget of three connect timeouts.
- Children started by `prompts/get` and `resources/list` are idle-killed.
- A tool that already has an argument named like the selector is refused with a clear message; the selector name can be set per upstream.
- A failed upstream is retried in the background instead of delaying calls to working ones.
- A pool moves on to the next member when one cannot start.
- New `host` option (`::1` or `127.0.0.1`).

### Fixed (independent review 03)
- A pool re-ran a call on another member after a login failure that surfaced mid-call, even for tools outside the retry list. It now moves on only when the call never ran.
- A selector clash no longer retries other accounts, and startup bounds the fallback by time.
- `~` is expanded in `env` values and `args`; `selector` is validated; policy entries that match no account or pool are logged as warnings.
- Docs: bind address, credential-reading claim, pool retry rules, cancellation caveat. The package no longer ships the raw benchmark JSON; the Tavily example pins `tavily-mcp`.

### Fixed (independent review 04)
- Fallback over accounts at startup is bounded by time, not by a count of three (this replaced the review 03 count cap); `tools/list` and `prompts/list` use the connect timeout (an upstream that connects and hangs no longer holds startup for 60 s).
- The shipped examples keep `authRequired` and `BROWSER` for the Google upstream (fast login failure, no browser).
- A child that fails to start has its last stderr logged.
- A login failure surfacing mid-call moves a pool call to the next member for tools in the pool's `tools` list.
- Policy shape is validated; policy tool names that the upstream does not have are logged as warnings; `upstreams` must be a non-empty list.

### Fixed (independent review 05)
- A single upstream that fails to start now logs the child's stderr before the router exits.
- The Google defaults and examples set `XDG_CURRENT_DESKTOP=X-Generic`, so `xdg-open` no longer launches a browser on GNOME, KDE and similar desktops.
- `tools/list` and `prompts/list` share one deadline and are capped at 100 pages; an upstream that never ends the list no longer hangs startup.
- An upstream is marked loaded only after its tools and prompts both loaded.
- Upstream entries are validated (object, `command`, `accounts`, `args`, regular expressions) with a clear message.

### Changed (listen-first startup)
- The router opens its port before upstreams load and loads them in the background. A request waits for upstreams on their first load for at most `loadWaitMs` (default 20 s), then is served from the loaded ones, or gets `503` with `Retry-After` when none has loaded. Listening clients receive `tools/list_changed` when a late upstream finishes loading. The router still exits 1 when every upstream has failed.

### Changed (MCP SDK v2, protocol 2026-07-28)
- The front end moved from `@modelcontextprotocol/sdk` 1.x to the v2 packages (`server`, `client`, `node`). `createMcpHandler` serves spec revision 2026-07-28 natively (no handshake, no session) and 2025-era clients through the SDK's stateless fallback, from one endpoint. 2025-era answers are now one SSE event instead of a JSON body.
- `tools/list_changed` reaches 2026-07-28 clients that open `subscriptions/listen`, when an account appears or a late upstream loads.
- **Removed:** `stateful`, `sessionTtlMs` and `maxSessions` (no protocol sessions in v2). Setting them logs a warning and is ignored. Only POST is served on `/mcp`.
- `sdkRoot` must now provide `@modelcontextprotocol/server`, `/client` and `/node`.

### Changed (modules)
- `router.mjs` is now a thin entry point; the code lives in `lib/` (`util`, `config`, `accounts`, `pool`, `runtime`, `workers`, `surface`, `http`) with no behaviour change. A copy of `router.mjs` needs its `lib/` directory beside it. `lib/pool.mjs` and `lib/accounts.mjs` can be imported without starting a server and have direct unit tests (`tests/pool.test.mjs`).

### Fixed (modules)
- `noMemberMessage` built every reason text eagerly, so a pool member in the "already tried" state (no recovery time) made it throw `RangeError: Invalid time value` instead of returning the "No member of pool can take this call" message.

### Added (security audit, live hardening)
- The shipped examples now carry a policy that denies the irreversible or exposing tools: the Google example denies deletes, `create_filter` (a mail filter can forward mail), `remove_permission`, `share_file` and `batch_share`; the new `config.github.example.json` denies `delete_file` and `merge_pull_request`. The README's Security section already shows how to enable the bearer token.

### Fixed (security audit, workflow)
- GitHub Actions are pinned to commit SHAs (`actions/checkout` v7.0.1, `actions/setup-node` v7.1.0, which also removes the Node 20 deprecation warning), the workflow token is read-only, and Dependabot proposes weekly updates to the pins.

### Fixed (security audit, low findings)
- Account names must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`: they are used in file paths and `{account}` command templates, so a name such as `x;rm` or `../y` is refused at load, and a scanned profile directory with such a name is ignored and logged.
- The router warns when the config file or a pool `usage.keyFile` is readable by other users.

### Added (untested paths)
- The Docker image was built and run on a real daemon: it starts as the non-root `node` user, serves requests over a Unix socket (mode 600) and exits 0 with the socket removed on `SIGTERM`. CI now does the same in a `docker` job. The Dockerfile comment and README say so.
- The macOS CI job runs `plutil -lint` on the launchd plist. Loading it under launchd is still untested.
- A test sends Tavily's documented plan-limit error, wrapped as `tavily-mcp` wraps it, through the pool settings of `config.pool.example.json` and checks the call moves to the next member.
- Verified against the live router: GitHub, Notion and Tavily calls from a 2026-07-28 client (`versionNegotiation: auto`), a legacy SDK client, Claude Code and OpenCode 2.1.2.

### Added (contributing)
- Issue templates (bug report, feature request) and `CONTRIBUTING.md`.

### Added (packaging checks)
- Tests check the launchd plist (well-formed, documented keys only) and the Dockerfile (existing `COPY` sources, non-root user, exec-form entrypoint). Neither has been run under launchd or `docker build` (the Docker daemon was down); both stay labelled untested. The plist gained an `EnvironmentVariables` `PATH`, and `.dockerignore` keeps `node_modules` out of the build context.

### Added (pre-release polish)
- `requireAccount` (per upstream): the selector becomes a required argument and a call without it is refused instead of using the default account.
- `"preset": "google-workspace"` replaces the built-in Google default. With no config file the router now prints an example config and exits.
- Numeric options, `accounts` shape, `authRequired` and `resultMatch` are validated at load; the child's stderr is logged when `tools/list` or `prompts/list` fails.

### Removed
- Built-in Google upstream (use the preset), the `GW_ROUTER_*` variables and the `~/.config/gw-mcp-router/` path, `main` in `package.json`, and `docs/reviews/` from the npm package.
- Upgrade note: an existing config that sets its own `env` for the Google upstream replaces the preset's, so add `BROWSER=true` and `XDG_CURRENT_DESKTOP=X-Generic` by hand (otherwise GNOME and KDE can open a login browser).

### Known gaps
- The startup time budget for the account fallback is checked before each attempt, not during one.
- A child's stderr tail is logged verbatim on a failed start and may contain secrets the upstream prints.
- Prompts and resources come from the default account only, and `sh -c "... npx ..."` upstreams may leave a grandchild process behind on shutdown (untested).
- Explicit `notifications/cancelled` is not honoured for 2025-era clients (client disconnects and 2026-07-28 stream closes are); no progress forwarding.
- Tool names can change at runtime when an upstream that was slow or down at start loads later; a session's `prompts`/`resources` capabilities and instructions reflect only the upstreams loaded when it was created.
- Omitting `account` uses the default account, also for destructive tools, unless the upstream sets `requireAccount`.
- Without auth, any local process can fill the SDK's cap on open `subscriptions/listen` streams.
- Only Google (two servers), Tavily, Notion and GitHub have been run through it.
- The real Tavily quota-exhausted error has not been observed; the failover regex comes from Tavily's API docs.
- Redaction catches more: `Authorization:` with an unknown scheme is redacted whole, runs over 512 characters that look random and base64 runs containing `+` or `=` are redacted as high entropy, and Basic and Bearer credentials of 8 or more characters are always redacted (letters-only included; prose such as "Bearer authentication" is kept). New token rules: `tvly-`, `ntn_`, `secret_`, `glpat-` and more AWS key ID prefixes. `Cookie:` and `Set-Cookie:` lines are redacted whole. Structured results redact short and numeric values under `password`, `passwd`, `pwd`, `passphrase` and `pass` keys, SSH2 and other digit-bearing PEM labels are recognised, `PASSPHRASE` and `PASS_PHRASE` env values count as known secrets, and URL credentials are redacted whatever the user name length.
- With `redactResults`, a result holding any string over 1 MiB becomes a whole `isError` result `[REDACTED:unscannable]` instead of a success carrying the marker; `prompts/get` and `resources/read` throw.
- SSRF guard: `100.100.100.200` and NAT64 local-use metadata addresses are never allowed, and a malformed redirect `Location` raises an `SsrfError`.
