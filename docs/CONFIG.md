# Configuration

The router reads `$ACCTMUX_CONFIG`, or `~/.config/acctmux/config.json`. With no file it prints an example and exits; there are no built-in upstreams. See `config.example.json` (generic), `config.google.example.json`, `config.multi.example.json` and `config.pool.example.json`. A given key replaces the default; omitted keys keep it. Numeric options (`port`, `idleMs`, `maxBody`, `connectTimeoutMs`, `loadWaitMs`, `failTtlMs`, `accountPollMs`) must be positive numbers (`stateful`, `sessionTtlMs` and `maxSessions` are ignored with a warning). `port` (or `ACCTMUX_PORT`) must be a whole number from 1 to 65535, and the millisecond timers (`idleMs`, `connectTimeoutMs`, `loadWaitMs`, `failTtlMs`, `accountPollMs`, `callTimeoutMs`, `reload.graceMs`, `reload.debounceMs`) whole numbers up to 2147483647.


The config is checked strictly at startup. Every problem is listed at once, then the router exits. A key the router does not know, in any section (top level, an upstream, `accounts`, `authRequired`, `warmup`, `policy`, a pool or its `usage`), is an error with a "did you mean" hint, so a misspelling such as `failoverMach` is not silently ignored. Keys starting with `_`, `//` or `$` are allowed for comments and `$schema` (also inside `policy` maps, where they are dropped on load).

| Key | Meaning |
|---|---|
| `connectTimeoutMs`, `failTtlMs` | Child start timeout (default 15000 ms; one shared deadline bounds the first `tools/list` and `prompts/list`, 100 pages at most; warm-up has its own timeout) and how long a start failure is cached (default 30000 ms; each further failure in a row doubles the time, up to 10 minutes, and a success resets it). |
| `loadWaitMs` | The router opens its port first and loads upstreams in the background. A request waits at most this long (default 20000 ms) for upstreams that have not finished their first load, then is served from those that have; if none has loaded it gets `503` with `Retry-After`. |
| `host` | Loopback address to bind: `::1` (default) or `127.0.0.1` for hosts without IPv6. Other values are refused. |
| `port`, `idleMs`, `maxBody` | Listener port, idle-kill timeout, request body cap. Env vars `ACCTMUX_PORT`, `ACCTMUX_IDLE_MS`, `ACCTMUX_MAX_BODY` set the defaults. |
| `accountPollMs` | The router checks the account lists every `accountPollMs` (default 5000) and publishes `tools/list_changed` to clients that opened a `subscriptions/listen` stream (protocol revision 2026-07-28) when an account appears or disappears, and when a late upstream finishes loading. 2025-era clients are served per request and see the change on their next `tools/list`. The former `stateful`, `sessionTtlMs` and `maxSessions` options are gone (the SDK v2 front end has no protocol sessions); setting them logs a warning and is otherwise ignored. |
| `socket`, `tcp` | `socket` (or env `ACCTMUX_SOCKET`) adds a Unix-socket listener created with mode 600; `tcp` must be `true` or `false`; `tcp: false` turns the loopback TCP listener off. A stale socket file (the connect test fails with `ECONNREFUSED`) is replaced, after checking it is still the same socket; a socket held by a live process or a regular file at that path is refused, and so is any other test error such as `EACCES` ("cannot tell whether another process uses it": remove the file by hand if it is stale). The `Host` check is skipped on the socket (no DNS rebinding over a filesystem socket); `Origin`, content type, size cap and bearer auth still apply. Try it: `curl --unix-socket PATH -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d '{...}' http://localhost/mcp`. Many MCP clients cannot speak HTTP over a Unix socket yet, so check yours before switching TCP off. |
| `auth` | `{tokenFile}` or `{token}`: require `Authorization: Bearer <token>` on every request. Env `ACCTMUX_TOKEN` overrides. Token files must be regular files owned by you with mode 600 and at most 64 KiB (a FIFO or directory is refused); tokens need 16+ characters. An `auth` section with no token or tokenFile (or an empty one) is an error, not "auth off": omit `auth` to run without it. Default: no auth. See Scoped clients for per-client tokens. |
| `selector` | Name of the added tool argument (default `account`); must be an identifier (letters, digits, `_`, not starting with a digit) and not `prototype` or a built-in object property name such as `__proto__`, `constructor` or `toString`. Also settable per upstream; an upstream whose tools already have an argument with that name is refused at load, with a message telling you to rename the selector. |
| `sdkRoot` | Directory whose `node_modules` provides `@modelcontextprotocol/server`, `/client` and `/node` (SDK v2). Default: acctmux's own dependency. Needed only for a copy of `router.mjs` and `lib/` that has no `node_modules` next to it; the router refuses to start if it finds no SDK. |
| `upstreams` | List of upstream MCP servers. Each is an object and needs a unique `name` matching `[A-Za-z0-9_-]+` without `__` and without a leading or trailing `_` (clashing tools are exposed as `<upstream>__<tool>`), a `command` and `accounts`, or `"preset": "google-workspace"` to start from the Google values (any key you set replaces the preset's; `env` is replaced as a whole, not merged, so keep `BROWSER` and `XDG_CURRENT_DESKTOP` if you override it). |

## Presets
`{"preset": "<name>"}` starts an upstream from built-in values; any key you set replaces the preset's. The upstream is named after the preset unless you set `name`. `acctmux init --preset <name> [--accounts a,b]` writes such a config (`--accounts` is required for every preset except `google-workspace`).

| Preset | Runs | Accounts | Credential |
|---|---|---|---|
| `google-workspace` | `google-workspace-mcp` on the `PATH` | discovered from `~/.config/google-workspace-mcp` | the upstream's own OAuth login |
| `tavily` | `tavily-mcp@0.2.22` through `npx` | you list them in `accounts` | `~/.config/acctmux/creds/tavily-{account}.key` |
| `notion` | `@notionhq/notion-mcp-server@2.5.2` through `npx` | you list them in `accounts` | `~/.config/acctmux/creds/notion-{account}.token` |
| `github` | `github-mcp-server stdio` on the `PATH` | you list them in `accounts` | `~/.config/acctmux/creds/github-{account}.token` |

The `github` preset also denies `delete_file` and `merge_pull_request`; set `policy` to change that. Credential files are plain text, one per account, mode 600. The versions are pinned on purpose; override `args` to move.

## Upstream keys
- `command`, `args`, `env`: how to launch the stdio server. `env` is added to the child's environment. `~` at the start of an `env` value or an `args` entry is expanded to the home directory. `${VAR}` is expanded too, see "Environment hardening and `${VAR}`" below; `env` keys that load foreign code (`NODE_OPTIONS`, `LD_PRELOAD`, ...) are refused unless listed in `allowUnsafeEnv`.
- `envPass`: regex of parent environment variables passed through. The MCP SDK always adds `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`; everything else is dropped. `ACCTMUX_TOKEN` is never passed, whatever this regex matches.
- `requireAccount`: `true` makes the selector a required argument with no default, so a call without it is refused instead of using `defaultAccount`. Recommended for upstreams where acting on the wrong account is costly (mail, calendar). Prompts and resources still use `defaultAccount`.
- `callTimeoutMs`: how long one tool call may run before the router gives up on it and returns a timeout error (default `300000`, positive number). The child keeps running; only the call is abandoned.
- `profileEnv`: environment variable the upstream reads to pick a credential set. Set to the account name for every account except `defaultAccount`, where it is unset.
- `accounts`, one of three forms:
  - array of names: `["work", "home"]`
  - object with per-account env: `{"ai": {"env": {"USER_GOOGLE_EMAIL": "..."}}}` (must not be empty; each entry is an object, `{}` for no extra env)
  - scan: `{root, marker, profilesDir}`. Lists `defaultAccount` if `root/marker` exists, plus each `root/profilesDir/<name>/` that contains `marker`.
- `{account}` inside `env` values and `args` is replaced with the account name. Use it for per-account credential directories. Account names (and `defaultAccount`) must match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`, because they end up in file paths and often inside `sh -c` templates. A configured name outside that set stops the router at load; a scanned profile directory outside it is ignored and logged.
- The router warns on stderr when the config file, or a pool `usage.keyFile`, is readable by other users (`chmod 600`). The token file is stricter: a group- or world-readable `auth.tokenFile`, or one that is not a regular file owned by you or is over 64 KiB (a FIFO, say), is refused. `acctmux connect` and client `tokenFile`s apply the same rules.
- `defaultAccount`: account used when the caller omits the selector, and the one that runs without `profileEnv` (default `"default"`). Falls back to the first account.
- `profileEnv`: optional. Omit it for upstreams that select the account through `env` instead.
- `selectorDescription`: description text on the added argument.
- `instructionsOverride`: optional string. Replaces the upstream's own server `instructions` in the router's `initialize` reply (prefixed with `[name]` when several upstreams run). Use it to shorten a long upstream prompt or to tell the model how to pick an account.
- `warmup`: `{tool, arguments?}` (`arguments` an object). Called once after a child starts and before the first forwarded call. Use a cheap tool that forces the upstream to authenticate.
  Needed for google-workspace-mcp, whose `get_status` reports a false error on a cold child. Failure is logged and ignored.
- `authRequired`: `{match?, resultMatch?, message}`. `match` and `resultMatch` must be non-empty regex strings, `message` a string. `resultMatch` is a regex tested against the text of an `isError` tool result, for upstreams that report a missing login in the result
  instead of blocking (taylorwilsdon's `workspace-mcp` answers `ACTION REQUIRED: Google Authentication Needed`). A hit is handled like a stderr hit: child killed (it would keep a login callback port open), failure cached 30 s, `message` returned.
  The rest of this item describes `match`: Some upstreams answer an expired login by opening a browser and blocking the call for minutes. When the child's stderr matches the
  `match` regex, the router kills the child and returns `message` (`{account}` is substituted) at once; repeats are answered from cache for 30 s.
  If the upstream also deletes the account's token (google-workspace-mcp does), the account drops out of the scan, and the router keeps returning the same message instead of "Unknown account" until the account is back.
  The `google-workspace` preset sets this and sets `BROWSER=true` and `XDG_CURRENT_DESKTOP=X-Generic`. The first is read by the `open` package the upstream uses; the second makes `xdg-open` ignore GNOME, KDE and XFCE specific openers (`gio`, `kde-open`, `exo-open`) that do not look at `$BROWSER`. Note that `envPass` includes `XDG_.*`, which would pass the real desktop name through, so the preset's `env` value is what overrides it. If you write your own Google upstream, set both, or a login window can still open on those desktops.
- `policy`: `{ "<account>" | "*": { allow?: [tools], deny?: [tools] } }`. `deny` lists add up (a `*` deny can never be lifted for one account); an account's `allow` replaces the `*` allow. Denied calls return an error and never reach the upstream. A tool denied for every account is hidden from `tools/list`.
- `prefix`: `"conditional"` (default) or `"always"`. How tool and prompt names are exposed when several upstreams run; see "Several upstreams".
- `pools`: optional account pools, see below.

## Account pools

Pools are meant for failover between credentials you are entitled to use (for example several keys of your own plan or team). Check the provider's terms before rotating keys to get around a free-tier limit.
For upstreams whose accounts are interchangeable (several API keys for the same search service, each with its own monthly quota), an upstream can define
pools. A pool name is a selector value like an account name: it is listed in the selector `enum` after the accounts and described in the selector
description, and it can be the upstream's `defaultAccount`. A call with `account=<pool>` picks a member, and when that member's quota is exhausted it
moves on to the next one. Google accounts are not interchangeable (each has its own mailbox and Drive), so do not pool them.

```json
"pools": {
  "auto": {
    "members": ["sunny", "product", "ai"],
    "strategy": "round-robin",
    "failoverMatch": "<regex for the upstream's quota error text>",
    "cooldownMs": 3600000,
    "tools": ["tavily_search", "tavily_extract"]
  }
}
```

| Key | Meaning |
|---|---|
| `members` | Required. Distinct account names of the same upstream, tried in this order. Pools cannot contain pools. |
| `strategy` | `round-robin` (default): each call starts at the next member (one counter per pool). `sticky`: calls stay on one member until it is exhausted, then stay on the member that took over. `most-remaining`: always tries the member with the most credits left first (needs `usage`). |
| `failoverMatch` | Required. Regex tested against the text items of an `isError` tool result. A match marks the member as exhausted. |
| `cooldownMs` | How long an exhausted member is skipped, in milliseconds (default 3600000, 1 h; at most 2147483647). |
| `tools` | Required, non-empty. Upstream tool names (not the `<upstream>__` prefixed names) that may be **retried** on the next member after a quota error. There is deliberately no default and no wildcard: a retry runs the call a second time on another account, which is only safe for read-only, idempotent tools. |
| `usage` | Optional. Looks up each member's quota so the pool can avoid nearly-exhausted members before they fail. Keys: `url` (http/https GET endpoint with a host), `keyFile` (file holding the member's key, `{account}` is replaced, `~` expanded), `used` and `limit` (dot paths into the JSON response, e.g. `account.plan_usage`; or `remaining` and `limit` for services that report credits left, `remaining` replaces `used`), `minRemaining` (default 0; with `remaining`, a member with fewer credits left than this is skipped), `headers` (default `{"Authorization": "Bearer {key}"}`, `{key}` is replaced), `ttlMs` (default 1800000), `skipAbovePct` (default 95), `cost` (default 1). |

**Usage lookups** are lazy and shared by all callers. Nothing runs while the pool is idle: the first pool call (and any later call that finds a member's data older than `ttlMs`) fetches the stale members in parallel and the other calls wait on that one refresh. Between refreshes each successful call adds `cost` to the member's count locally, so a busy pool does not keep using a member that is close to its limit. A quota error that matches `failoverMatch` marks that member's data stale. Members at or above `skipAbovePct` are skipped like a cooling member; explicit calls such as `account: "roy"` are never blocked by usage. A failed lookup (network, HTTP error, bad JSON) is logged without the key, never blocks a call, and is retried no sooner than 60 s later. A reading older than twice `ttlMs` is ignored, so an outage of the usage service cannot keep a member blocked on its last high reading. A reading only counts for the lookup that produced it (`url`, `keyFile`, paths, `headers`): pools that share a member with different `usage` blocks do not read each other's numbers, and a reload that changes the block drops the old one. Lookups use the SSRF-guarded client (`lib/ssrf.mjs`): the host of the configured `url` is allowed even when it is loopback or private (a local usage proxy works without extra settings), but a redirect to any other private or link-local address is refused, a redirect to another origin drops the key headers, the response is capped at 1 MiB and the whole lookup at 5 s. The `cost` is an estimate: services that bill different tools differently (Tavily research calls cost more than searches) are corrected at the next refresh.

Tavily example (`GET https://api.tavily.com/usage` is free and returns `account.plan_usage` / `account.plan_limit`):
`"usage": {"url": "https://api.tavily.com/usage", "keyFile": "~/.config/acctmux/creds/tavily-{account}.key", "used": "account.plan_usage", "limit": "account.plan_limit"}`

Behaviour:
- **Failover**: a result matching `failoverMatch` cools the member for `cooldownMs`. If the tool is in `tools`, the same call is sent to the next available member, until one succeeds or no member is left; otherwise the quota error is returned as it is (the member still cools, so the next call goes elsewhere).
- **Moved on without a retry list**: a member that cannot start (for a reason other than a login) never ran the call, so the same call goes to the next member whatever `tools` says. A member whose start failure is still cached (30 s, doubling per failure in a row) is skipped when choosing a member.
- **Login failures are reported, not moved on**: when the picked member needs a login (`authRequired` at start or mid-call), the call returns that member's login message with a note naming the pool and member, whatever `tools` says. A pool exists to spread quota, and silently serving a call from another account would hide that one account is logged out. The failure is cached like a start failure, so the next calls skip that member until its backoff ends, then try it again.
- **Never retried**: errors that do not match `failoverMatch`, timeouts, crashes, and cancellations. These are returned to the caller exactly as for a plain account.
- **`failoverMatch` should match quota text only.** The router warns at load when it also matches common login errors such as `401 Unauthorized` or `invalid_grant`, because a logged-out member would then be cooled down as if it were out of quota. It is a warning, not an error, since some providers report quota as `403`.
- **All members exhausted**: the call fails with `All members of pool "auto" (sunny, product, ai) are cooling down after quota errors. The earliest, "sunny", recovers at <ISO time> (in N s).`, followed by the last upstream error. Further calls fail at once without reaching any upstream until a cooldown expires.
- **Recovery (half-open)**: once a member's cooldown has expired, the next call that reaches it is a single probe; concurrent calls skip that member until the probe finishes. Success puts it back into rotation, a new quota error cools it again. A probe that has not finished after the upstream's `callTimeoutMs` plus 60 s is treated as lost, and the member can be probed again.
- **Concurrency**: cooling members are never called, so concurrent calls do not pile onto an exhausted account. Calls already in flight when the first quota error arrives can still reach it.
- **Policy**: the pool name is checked like an account entry (its `deny` adds to `*`, its `allow` replaces the `*` allow), then each member's own policy; members that deny the tool are skipped.
- **State**: cooldowns and counters live in memory, are shared by all requests and are cleared by a restart. Cooldowns are per account, so an account in two pools cools in both.
- **Logging** (stderr): which member served each pool call, quota hits with their cooldown end, `rotating`/`not retried`, probes and recoveries. No arguments, results or keys of the router are logged. The last stderr of a child that fails to start is logged after the same secret scrubbing as every log line (config `redact`, on by default); with `redact` off it is logged as the child printed it.
- Pool names must match `[A-Za-z0-9_-]+` and must not equal an account name; this is checked at startup (with a directory scan, against the accounts present then; a later account with a pool's name is shadowed by the pool). Unknown members stop startup, except with a directory scan, where they are skipped until they appear.
- With `profileEnv`, the account named `defaultAccount` is the one started without it. If `defaultAccount` is a pool, every member gets `profileEnv` set. Prompts and resources keep using the first account.

### Example: several Tavily API keys
`config.pool.example.json` runs `tavily-mcp` once per key, reading each key from its own file so no key appears in the config, the process list or the router's
environment (`sh -c` sets `TAVILY_API_KEY` for the child only). Put one key per file in `~/.config/acctmux/creds/tavily-<account>.key` with mode 600, and pin a
`tavily-mcp` version instead of using the latest. Keep account names to letters, digits, `-` and `_`, since they are substituted into the shell command.

**Quota error text** (from Tavily's API reference, not yet observed on a live exhausted key): a key over its plan limit gets HTTP 432 `This request exceeds your plan's set usage limit. Please upgrade your plan or contact support@tavily.com`; a pay-as-you-go cap gets 433 `This request exceeds the pay-as-you-go limit. You can increase your limit on the Tavily dashboard.`. `tavily-mcp` 0.2.22 turns an HTTP error into an `isError` result with the text `Tavily API error: {"error":"<message>"}` (checked in its source), so the example's `failoverMatch` is `This request exceeds (your plan's set usage limit|the pay-as-you-go limit)`. It deliberately does not match 429 (`Your request has been blocked due to excessive requests`, a short-lived rate limit that should not cool a key for an hour) or 401 (`Unauthorized: missing or invalid API key`, a config error). The retryable tools are the read-only ones that spend credits (`tavily_search`, `tavily_extract`, `tavily_map`, `tavily_crawl`); `tavily_research` is left out because it is long-running.

## Prompts and resources
If an upstream advertises them, the router advertises and forwards MCP prompts and resources (nothing is advertised otherwise).
- **Prompts** are account-independent templates: listed from each upstream's default account, or the account that loaded the tool list if the default could not start (cached at startup), `prompts/get` always runs on the default account, so it fails while that account cannot start. Name collisions get the `<upstream>__` prefix like tools.
- **Resources** belong to an account (google-workspace-mcp lists Drive files), so URIs are namespaced as `acctmux://<upstream>/<account>/<url-encoded original uri>`.
  `resources/list` shows each upstream's **default account** only (one page per upstream per request, with a combined cursor). `resources/read` works for any account: build the URI with that account's name.
  Resource templates and subscriptions are not forwarded.
- **Policy** covers them through pseudo-tool names: `prompts/get`, `resources/list`, `resources/read`. With an `allow` list these must be listed explicitly, otherwise they are blocked; with `deny` they can be denied by name. Without this a tool allow-list could be bypassed by reading files as resources.

## Using taylorwilsdon's workspace-mcp as an upstream
Tested against real accounts. Working example: `config.multi.example.json`.
- Run it per account with `uvx --python 3.12 workspace-mcp --single-user --tools gmail drive calendar` and a per-account `WORKSPACE_MCP_CREDENTIALS_DIR` plus `USER_GOOGLE_EMAIL` (set through the `accounts` object form). With `USER_GOOGLE_EMAIL` set, its tools no longer require `user_google_email`.
- It stores a login as `<creds dir>/<email>.json` (google-auth `authorized_user` shape). To reuse an existing google-workspace-mcp login without a second consent screen:
  `node scripts/dguido-to-taylor.mjs --source ~/.config/google-workspace-mcp/profiles/<name> --email <address> --out <creds dir>`
- Both servers can then share one refresh token. Checked: with an expired access token taylor refreshed it from the refresh token and wrote the file back, and google-workspace-mcp kept working on the same account afterwards (Google does not rotate installed-app refresh tokens on use). Revoking the grant breaks both.
- Set `authRequired.resultMatch` to `ACTION REQUIRED: Google Authentication Needed` so a missing login fails in about a second with your own message instead of leaving a login listener on port 8000.
- First start downloads the package (about 20 s); later starts take about 1.3 s.

## Several upstreams
Each upstream keeps its own accounts, children, idle timers and policy. The router merges their tool lists. A tool name offered by more than one upstream is exposed as
`<upstream>__<tool>` for every upstream that offers it; unique names stay unchanged. Each tool's selector enum lists only the accounts of the upstream that serves it.
Clashes are counted among the upstreams that have loaded, because tool lists are only known after a child starts. So with the default `"prefix": "conditional"` a name can change while the router runs: `search` becomes `a__search` once a second upstream with a `search` tool finishes loading, and a client that allow-listed `search` stops matching. Set `"prefix": "always"` on an upstream to expose all of its tools and prompts as `<upstream>__<name>` from the start, so its names never change. Upstreams with `"always"` do not count towards clashes of the others.
If an upstream fails to start, the others keep working and the router retries it on a later request.
`config.multi.example.json` shows google-workspace-mcp plus taylorwilsdon's `workspace-mcp` side by side.

## Secret redaction and instruction caps

Two top-level keys control secret scrubbing; both must be `true` or `false`.

- `redact` (default `true`): router log lines and each child's stderr tail are scrubbed before they are logged or put in a start error.
- `redactResults` (default `false`; also accepted per upstream, which overrides the top level): tool results returned to the client are scrubbed, both text content blocks and `structuredContent`, and so are `prompts/get` and `resources/read` results and any error a tool, prompt or resource call raises, and the router's own errors (unknown account or tool, gate, missing argument, search-mode meta-tool errors). `resources/list` leaves out a resource whose URI contains a secret and scrubs its other fields. Object keys are scrubbed too, and in structured data every string under a secret-named key (`token`, `secret`, `password`, `api_key`, `authorization`, `cookie`, ...) is replaced even when it looks harmless, nested values included (placeholders such as `bearer` or `true` and strings under 4 characters are kept, except under password-like keys: `password`, `passwd`, `pwd`, `passphrase` and `pass` redact short and numeric values too). Whether a call is scrubbed is decided once when it starts, and it keeps that setting across a reload. Only the `type` and `mimeType` of a known content block (text, image, audio, resource, resource_link) and the `data` of an image or audio block are left alone. It is off by default because the entropy rule can mangle legitimate payloads such as base64 file contents or long ids; turn it on when you would rather lose data than leak a token. The raw result is still what `authRequired.resultMatch` and pool `failoverMatch` see; scrubbing happens after them.

Recognised: GitHub, Google (`ya29.`, `1//`, `AIza`), AWS, GitLab (`glpat-`), Tavily (`tvly-`), Notion (`ntn_`, `secret_`), Slack, Stripe, `sk-` (OpenAI/Anthropic) keys, JWTs, `Bearer`/`Basic` credentials (any 8+ character run after the word, except prose such as "Bearer authentication"), `Cookie:` and `Set-Cookie:` headers (the whole line after the colon), PEM and PGP private keys, Slack webhook URLs, AWS secret keys (40 characters on a line that mentions aws or a secret access key), `scheme://user:pass@` URLs (the password may hold `/` or `@`) and `scheme://<token>@host` (8+ character userinfo), `Authorization:` values of any scheme (Bearer, Basic, Token, Api-Key, Digest, Bot, OAuth, ...; a scheme word the router does not know and a short credential lose both words), `key=value` and `"key": "value"` (also JSON-escaped) where the key names a token, secret, password, pass, passphrase, auth, cookie, session id or API key (a quoted value is redacted up to its closing quote, may span lines, and runs to the end of the text when the quote is never closed; PEM blocks without an END line likewise), and long random-looking strings (32+ characters of letters and digits with high entropy, no upper length; base64 runs with `+` or `=` too; UUIDs and git/sha256 hashes are exempt). Log lines are cut to 64 KiB per argument before scrubbing, and a child's stderr tail starts after its first whitespace once it has been cut, so it never opens inside a token. Token, Bearer/Basic, PEM and `key=value` matches have no size cap. Beyond the patterns, the router scrubs the exact values it knows from logs, child stderr, errors and `/_status`: the main token (from `ACCTMUX_TOKEN`, `auth.token` or `auth.tokenFile`), client token-file tokens, and values of child env variables whose names look secret (8+ characters, registered when the child is spawned), up to 512 values. A client's `tokenSha256` cannot be scrubbed, since its plaintext is unknown. Known limits: a password inside a URL is only matched up to 300 characters, and command arguments are not removed from diagnostics. A match becomes `[REDACTED:<rule>]` and keeps no character of the secret. It fails closed: input that is not a string, is over 1 MiB, or makes a rule throw becomes `[REDACTED:unscannable]`. A result holding any string over 1 MiB becomes a whole error result with that text; `prompts/get` and `resources/read` throw.

Upstream `instructions` are capped at 4096 bytes per upstream and 16384 bytes in total, cut on a UTF-8 character boundary with a `[truncated by acctmux]` note. Untrusted text is cut to 64 KiB and NFKC-normalised first. Control, format (zero-width, bidi, tag), variation-selector and private-use characters are removed (Unicode line breaks become newlines), every `<` that starts a tag, comment or chat token (`<system>`, `</instructions>`, `<|im_start|>`, `<<SYS>>`) is replaced by `‹`, `[INST]` and `### System:`-style headings are broken, and a line starting with `[name]` is changed to `(name)` so an upstream cannot imitate the router's own headers. `instructionsOverride` is yours and is not altered. These limits are fixed.

## Environment hardening and `${VAR}`
Children never see `ACCTMUX_TOKEN`: it is removed from the child's environment after `envPass` and `env` are applied.

Keys in the config's `env` (top level and `accounts.<name>.env`) that make a program load or run code before it starts are refused with a config error: `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `IFS`, `GCONV_PATH`, `PYTHONSTARTUP`, `PYTHONPATH`, `PYTHONHOME`, `PERL5OPT`, `PERL5LIB`, `RUBYOPT`, `RUBYLIB`, `JAVA_TOOL_OPTIONS`, `JDK_JAVA_OPTIONS`, `_JAVA_OPTIONS`, `SHELLOPTS`, `BASHOPTS`, `PS4`, `PERL5DB`, `PYTHONUSERBASE`, `DOTNET_STARTUP_HOOKS`, `GIT_SSH_COMMAND`, `GIT_EXEC_PATH`, `GIT_CONFIG_GLOBAL`, `GEM_PATH`, `GEM_HOME`, `GIT_PAGER`, `GIT_ASKPASS`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_SSH`, `GIT_PROXY_COMMAND`, `GIT_EXTERNAL_DIFF`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_TEMPLATE_DIR`, `SSH_ASKPASS`, `SUDO_ASKPASS`, `LESSOPEN`, `LESSCLOSE`, `PYTHONBREAKPOINT`, `SSLKEYLOGFILE`, `OPENSSL_CONF`, `OPENSSL_MODULES`, and anything starting with `LD_`, `DYLD_`, `BASH_FUNC_`, `GIT_CONFIG_KEY_`, `GIT_CONFIG_VALUE_`, `npm_config_` or `RUBYGEMS_` (case-insensitive). `profileEnv` may not name one of them either. To use one on purpose, list it per upstream: `"allowUnsafeEnv": ["NODE_OPTIONS"]`. Presets and `envPass` are not checked (the google-workspace preset passes `NODE_OPTIONS` through `envPass` on purpose); a preset's own `env` is not checked either, only what you write.

String values may use `${VAR}` or `${VAR:-default}` (default used when unset or empty), read from the router's environment when the config loads. Expanded: `command`, `args`, `env` values, `accounts.<name>.env` values, `accounts.root`, `socket`, `auth.token`, `auth.tokenFile`. Not expanded: names, `policy`, `selector`, `envPass`, `warmup`. An unset variable without a default is a config error naming the key and the variable; all errors are listed together. Other `${...}` forms, such as shell parameter expansion (`${x%%y}`) in an `sh -c` script, are left untouched. `${ACCTMUX_TOKEN}` is refused: the router's own token is never passed to a child under another name. Write `$${VAR}` for a literal `${VAR}` (for example in an `sh -c` script). `{account}` is replaced afterwards, and a plain `$HOME` is left alone. Expanded values are never logged. Upgrading: a config that already contains a plain `${NAME}` in those fields (for example inside an `sh -c` script) now gets it expanded from the router's environment; write `$${NAME}` to keep it for the shell.

## Risk gating
Every tool is classified from its MCP annotations: `read` (`readOnlyHint: true`), `write` (`readOnlyHint` not true and `destructiveHint: false`) or `destructive`. Following the MCP spec, `destructiveHint` defaults to true unless the tool is read-only, so a tool with no annotations counts as `destructive` (fail safe). `readOnlyHint: true` together with `destructiveHint: true` is also `destructive`.

- `requireAccountFor`: `"none"` (default, nothing changes), `"write"` or `"destructive"`. For tools at that level or above, the selector becomes a required argument: `tools/list` marks it required with no default, and a call that omits it is refused with an error that names the selector and the accounts, instead of using `defaultAccount`. Read-only tools keep using the default. A pool name counts as choosing an account. This is finer than `requireAccount`, which makes the selector required for every tool.
- `risk`: overrides for upstreams whose annotations are missing or wrong: `{"readOnly": ["list_items"], "destructive": ["export_all"]}`. A tool in both lists is `destructive`. Use the upstream's own tool names, not the exposed `<upstream>__<tool>` form.

```json
{"name": "mail", "preset": "google-workspace", "requireAccountFor": "destructive", "risk": {"readOnly": ["search_emails"]}}
```

The upstream's own annotations are passed to the client unchanged. Annotations come from the upstream, so only enable this for upstreams you trust to report them honestly, and use `risk` to correct the rest.

## Audit log

Opt-in. Add a top-level `audit` section and the router appends one JSON line per `tools/call`:

```json
{ "audit": { "file": "~/.local/state/acctmux/audit.jsonl", "maxBytes": 10485760, "keep": 5, "chain": false } }
```

| Key | Default | Meaning |
|---|---|---|
| `file` | required | Log path (`~` expands). Parent directories are created with mode 0700. |
| `maxBytes` | 10485760 | Rotate when the next line would pass this size (minimum 1024). |
| `keep` | 5 | Rotated files kept: `audit.jsonl.1` (newest) to `.N`; older ones are deleted. |
| `chain` | false | Add `prev`, the SHA-256 of the previous line's text, so a removed or edited line is detectable. The chain continues across restarts and rotation (from `audit.jsonl.1` when the live file is empty or missing). Needs a single writer, see below. |

A line holds `t` (ISO time), `upstream`, `tool` (upstream's name), `exposed` (name the client saw), `requested` (account or pool the call asked for, after the default is applied), `account` (the account whose upstream the call reached, so for a pool the member that answered, even when a later member would have run next; `null` if the call never reached an upstream: rate limited, breaker open, or the child failed to start), `client` (slug of the scoped client that made the call, `null` for the main token), `outcome` (`ok`, `error`, `denied`, `rate_limited`), `ms` and `argsHash`. In search mode, `search_tools` and `describe_tool` are logged with their own name as `tool`; `call_tool` is logged as the inner tool it ran. `argsHash` is an HMAC-SHA256 of the arguments as JSON with keys sorted at every level (nesting beyond 64 levels hashes as a fixed marker), without the account selector. The key is 32 random bytes in `<file>.key` (mode 0600, created once, never overwritten, never through a symlink; a key that is loose or the wrong size is replaced, which makes older hashes incomparable). Without the key, small or guessable arguments cannot be recovered from the log; with it you can check whether a call used given arguments. The arguments themselves are never written.

Only names the config knows are recorded. An unknown tool or account is written as `"?"` with its length in `toolLen` or `requestedLen`, and every string field is cut at 128 characters, so text a client pastes into a call never reaches the log. Each record is also kept within `maxBytes` on its own: strings are shortened further and `"truncated": true` is added, and as a last resort only a minimal record (time, outcome, `argsHash`) is written.

The file is created with mode 0600 and opened append-only without following symlinks. An existing file with looser permissions is repaired to 0600 (and that is logged) instead of refused, because refusing would silently drop the trail. Writes run off the call path; if one fails the router logs one line to stderr, the call is unaffected, and logging resumes when writes work again. `denied` is set by the router where it refuses a call itself (account or pool policy, no pool member allowed to run the tool, the `requireAccountFor` gate), never from message text, so an upstream cannot fake it. `rate_limited` means every attempt of the call was refused by the limiter. Unknown tools and accounts count as `error`. A non-regular file at `audit.file` (a FIFO, say) is refused instead of hanging the router.

If more lines arrive than the disk takes (1000 waiting), the extra ones are dropped, one line is logged, and `{"t":...,"dropped":N}` is written when logging resumes. On SIGTERM/SIGINT the router waits up to 0.5 s for queued lines.

**Several routers, one file.** stdio setups run one router per client. Each write checks the file's real size, so rotation and the size limit hold, and a router skips a rotation another one just did. Two routers rotating at the very same instant can still lose one rotated file. `chain: true` assumes a single writer: a router that finds the file changed by someone else re-reads the last line before writing, but two simultaneous writes can still fork the chain. Give each router its own `audit.file` when you need an intact chain.

## Rate limits

Opt-in, per upstream. A token bucket refills at `perMinute` and holds `burst` calls (default `perMinute`, at least 1):

```json
{ "name": "notion", "rateLimit": { "perMinute": 60, "burst": 10,
    "accounts": { "work": { "perMinute": 120 } },
    "tools": { "send_email": { "perMinute": 5, "burst": 2 } } } }
```

- `perMinute`/`burst` at the top apply to each account separately. `accounts.<name>` replaces them for that account.
- `tools.<name>` adds a bucket per (account, tool); the call needs room in both.
- A refused call returns an MCP error result (`isError`) with `Retry after N seconds` and is never sent to the upstream. It is recorded as `rate_limited` in the audit log.
- Pools are limited per member, not per pool: the call is limited by the member the pool picked. A member with an empty bucket is skipped and the pool tries the next member; when all are empty the call fails with the rate limit text.
- `accounts` keys must be account names of that upstream; a pool name is refused (limit its member accounts instead). With `accounts.root` the accounts are scanned at runtime, so an unknown key is only warned about. A `tools` key that starts with `<upstream>__` is warned about: use the upstream's own tool name.
- A token is spent before the call starts; a call that then fails to start (for example a login problem) does not get it back.
- Buckets are keyed on the scoped client (the main token counts as its own client), upstream, account (or pool member) and tool name, never on anything the client sends, so each scoped client has its own bucket and cannot use up the main token's. A limit change on reload applies to the next call: a bucket whose limit is unchanged keeps its tokens, a changed one starts full. A call refused by an open circuit breaker spends no token. At most 2048 buckets are kept; idle ones, then the least recently used, are dropped first. Refill uses a monotonic clock, so wall-clock changes do not matter. Limits are held in memory and reset when the router restarts.

## Health, status and metrics endpoints

The listener serves four read-only `GET` paths next to `/mcp`:

| Path | Auth | Answer |
|---|---|---|
| `/_healthz` | none | `200 ok`. Liveness only: no data, no upstream contact. Unauthenticated on purpose so a supervisor can probe it. |
| `/_readyz` | bearer | `200 ready` once at least one upstream has loaded its tools, else `503`. |
| `/_status` | bearer | JSON: version, uptime, and per upstream the accounts (child running or not, last start failure with time, count and a redacted message, cached login failure), tool count and pool member cooldowns with the ISO time they recover. |
| `/metrics` | bearer | Prometheus text: `acctmux_calls_total{upstream,tool,outcome}` (outcomes `ok`, `tool_error`, `router_error`, `rate_limited`, `breaker_open`, `auth`, `exception`), `acctmux_child_starts_total`, `acctmux_child_failures_total`, `acctmux_pool_cooldown_members`. |

Everything except `/_healthz` goes through the same checks as `/mcp`: the bearer token (when `auth` is configured), the Host check on TCP and the refusal of requests that carry an `Origin` header. Output never contains env values, command arguments or tokens; failure messages are always redacted (the same rules as `redact`, whatever `redact` is set to), have the values of each account's resolved child environment removed (only variables whose names look secret, length 6 or more), are read from at most 4 KB and are cut to 200 characters. `/_status` is rebuilt at most once a second; a request in between gets the same body. Metric series are capped at 1000 label sets per metric. For `acctmux_calls_total` further tools fold into `tool="other"` (upstream and outcome stay); the child start and failure counters are keyed by upstream only and never fold; any other metric folds into one `overflow="true"` series. Label values are cut to 100 characters (by code point).

## acctmux doctor

`acctmux doctor` loads the config (an invalid config prints every error and exits 1), then for every account of every upstream starts the child the same way the router does, runs `initialize` and `tools/list`, and prints one line each: `OK   upstream/account: N tools` or `FAIL upstream/account: reason` (redacted). Four checks run at a time, each limited to 15 seconds (`ACCTMUX_DOCTOR_TIMEOUT_MS` changes that; it must be a positive integer of milliseconds, otherwise a warning is printed and 15000 is used). Every child's process group is stopped before the command ends. The exit code is 0 when all checks pass and 1 otherwise. Doctor starts the children, which can trigger an upstream's login flow (for upstreams without `authRequired`, the process may wait for an interactive login until the timeout), but makes no tool calls: the `warmup` call is skipped. An upstream configured with `authRequired` that asks for a login fails the check. Ctrl-C (SIGINT) or SIGTERM kills every child's process group and exits 130. Stop the running router first if it holds an exclusive lock on the same profiles.

## Tool overrides
`toolOverrides` (per upstream) renames, re-describes or disables tools without touching the upstream:
```json
"toolOverrides": {
  "search": { "name": "notion_search", "description": "Search the Notion workspace" },
  "delete_page": { "enabled": false }
}
```
Keys are the tool's ORIGINAL names; every field is optional. Rules:
- `policy` (`allow`/`deny`) and pool `tools` always use the original name (never the new one), so `deny: ["delete_page"]` still works after a rename and an `allow` list naming only the new name matches nothing. Renaming never widens access. At load the router warns when an override key names no tool (a typo'd `enabled: false` would leave the tool exposed) and when a policy or pool entry uses a new name instead of the original.
- A renamed tool is reachable only under its new name. Calling the original name returns `Unknown tool`, exactly like a name that never existed. A disabled tool (`"enabled": false`) is hidden from `tools/list` and answers `Unknown tool` too.
- `name` must match `[A-Za-z0-9][A-Za-z0-9_.-]{0,63}` and must not contain `__` (reserved for upstream prefixes) and cannot be `search_tools`, `describe_tool` or `call_tool`. Two tools of one upstream cannot share a new name: the config is refused at startup. Because tool lists are only known at runtime, a rename that lands on another tool's current name is also refused at that point: the renamed tool is dropped, the other tool keeps its name, and the router logs the clash.
- Prefixing (`prefix`, "Several upstreams") works on the new names, so renaming one of two clashing tools removes the clash. Prompts and resources are not affected. A rename whose new name equals a disabled tool's original name is not exposed (one warning).

## Search mode
`"searchMode": true` (top level, default `false`) replaces the tool list with three meta tools, for setups where dozens of tools cost too much context:
- `search_tools` `{query, limit?}`: keyword search over tool names, descriptions, parameter names and upstream names. Returns `name: one-line description`, best match first (name hits count most; at most 50 results, default 10).
- `describe_tool` `{name}`: the tool's full description and input schema, including the account selector.
- `call_tool` `{name, arguments?}`: runs the tool through the same code path as a normal call, so policy, account selection, `requireAccount`, pools and overrides all apply.
Names are the ones a normal client would see (overrides and clash prefixes applied). A tool that policy denies for every account, a disabled tool, and a renamed tool's original name behave exactly like an unknown name in all three meta tools. In search mode the inner tools cannot be called directly; only the meta tools are listed. The index follows tool list refreshes and name changes. The query is cut to 256 characters and 16 distinct words. Prompts and resources are not affected by search mode: `prompts/*` and `resources/*` work as usual.

## Scoped clients (`clients`)
`auth` gives one token and full access. `clients` adds one token per agent, each with its own endpoint `/mcp/<slug>` and a slice of the router. `/mcp` and the `auth` token work unchanged and stay full-access.
```json
"clients": {
  "reader": {
    "tokenSha256": "<hex sha-256 of the token>",
    "upstreams": ["notion"],
    "accounts": { "notion": ["personal"] },
    "allow": ["search", "fetch"],
    "deny": ["delete_page"]
  },
  "ci": { "tokenFile": "~/.config/acctmux/ci.token" }
}
```
- **Token**: exactly one of `tokenSha256` (64 hex characters; make a token with `openssl rand -hex 32` and hash it with `printf %s "$TOKEN" | sha256sum`) or `tokenFile` (a regular file owned by you, mode 600, 16+ characters, opened once and checked on the same descriptor; the router warns under 32 characters, so prefer `openssl rand -hex 32`). Plaintext tokens are not accepted in the config, and two clients cannot share a token. A client token equal to the main `auth` token is refused at startup. Slugs are `[a-z0-9][a-z0-9_-]{0,31}`.
- **Scope** (all optional; omitted means no extra limit, but an empty `upstreams: []` or `accounts: {}` is refused): `upstreams` limits which upstreams are visible; `accounts` maps an upstream to the accounts the client may use (an upstream not listed keeps all its accounts); when `upstreams` is omitted, it defaults to the keys of `accounts`, so `accounts` alone also limits which upstreams the client sees; `allow` and `deny` are tool names, matched against the upstream's own name or `<upstream>__<tool>`; `deny` wins. A bare name matches that tool in every upstream in scope, and the router warns at load when a client with several upstreams uses one; prefer `<upstream>__<tool>`. An entry that starts with the name of a configured upstream and `__` is always read that way (it never matches another upstream's tool that is literally called so; write `<upstream>__<upstream>__x` for upstream `<upstream>`'s own tool `<upstream>__x`). A scope only narrows `policy`, it never widens it: a tool the upstream policy denies stays denied even if the client allows it.
- **Enforcement**: `tools/list` shows only allowed tools and the account `enum` shows only allowed accounts, and `tools/call` re-checks the scope on the server, so a hidden tool, a disallowed account or another upstream's tool is refused even if the client guesses it. A pool is usable only if every member account is allowed for the client.
- **Name leaks**: a scoped client's tool names, prefixes and selector descriptions are computed over its own upstreams and pools only.
- **Revocation**: clients are read at startup. To revoke or rotate a token, edit the config and restart the router; `clients` is not reloaded (a reload logs `restart required for clients`). A client without an `upstreams` list sees upstreams that a reload adds. Each client has its own rate-limit buckets, and its slug is recorded as `client` in the audit log.
- **Prompts and resources** are not offered to scoped clients (their capabilities are left out); the instructions text only includes upstreams the client may use, and for an upstream whose accounts the client is limited to, only the operator's `instructionsOverride` (upstream-supplied instructions and server identity may come from an account outside the grant); such a client, and one that sees several upstreams, gets the generic `acctmux` server identity. A scoped endpoint waits only for its own upstreams to load, and no request waits `loadWaitMs` twice.
- **Authentication**: a token works only on its own slug. A token for one client on another slug, on `/mcp`, or the main token on a client slug, gets 401. An unknown slug, a known slug with a wrong token and a missing token return the identical 401 (same status, headers, empty body; hashes are compared in constant time). Failures are logged per endpoint, throttled, without the token, and only existing slugs are named, so slugs cannot be enumerated. The `Host`, `Origin` and content-type checks apply to every endpoint.
- **Sessions**: the router keeps no protocol sessions, every request is authenticated and served by the handler of the identity that presented the token, so a session id never carries access from one client to another.
- With `clients` set but no `auth`, `/mcp` is closed (401) instead of open; use a client endpoint, or add `auth`.

## Reloading the config
Send `SIGHUP` to the router (`kill -HUP <pid>`, or `systemctl --user kill -s HUP acctmux`) to re-read the config file without a restart. Set `"reload": {"watch": true}` to also reload when the file changes (watched by directory, so editors that replace the file work; identical rewrites are ignored). `reload` keys: `watch` (default `false`), `debounceMs` (default `300`), `graceMs` (default `30000`, see below).
- The new file is parsed and validated completely first. On any error (bad JSON, unknown key, invalid upstream) the router logs every problem, keeps the running config and keeps serving; it never exits on a reload. That includes an `auth` section that would fail a restart (token under 16 characters, no token, unreadable token file, a client token equal to the main token), although the running auth stays in force either way.
- The file's order counts: reordering `upstreams` changes which one keeps a clashing tool name, and reordering object-form `accounts` changes the implicit default account. A client `allow`/`deny` entry such as `b__echo` follows the live upstream names.
- Each (upstream, account) child is kept when its reuse key is unchanged: command, args, the resolved environment (`envPass` filtering, `env`, per-account `env`, `{account}` and `profileEnv`), `warmup` and `authRequired`. Kept children keep their pid and any state they hold. Only a hash of the key is compared, never logged.
- A child whose key changed, or whose account or upstream was removed, is taken out of service at once (new calls start a fresh child) and closed, process group included, after its in-flight calls finish or after `graceMs`, whichever comes first.
- Settings that do not change a child (`callTimeoutMs`, `policy`, `prefix`, `selector`, `selectorDescription`, `instructionsOverride`, `defaultAccount` when no child key moves, `pools`) apply to the next call. Pool cooldown, usage count and failure state are kept for members that still exist and dropped for removed ones; a member whose account was replaced (changed env or credentials) starts clean, and other members keep theirs. The child of a scanned account whose profile directory disappeared is stopped by the reload. A pool call in flight when its pool changes or its upstream is removed returns a retry error instead of trying another member; an attempt already sent still returns its own result (it ran, so replacing it with an error would invite repeating its side effects). Late results from an account a reload replaced do not change the replacement's cooldown or usage. A failed account-directory scan logs one line and keeps the previous accounts.
- If a changed upstream's tool list may differ, it is re-read through the new child in the background. The old list stays until the new one loads, so a failing upstream is never removed from `tools/list`. Clients that listen get `tools/list_changed` when the exposed tools or account choices change, including a change that only affects what a scoped client sees (a policy edit, say); the broadcast still goes to every listening client.
- Restart required: `port`, `host`, `tcp`, `socket`, `sdkRoot`, `auth` (and the token), `idleMs`, `maxBody`, `connectTimeoutMs`, `loadWaitMs`, `failTtlMs`, `accountPollMs`, `audit`, `redact`, `redactResults`, `searchMode`, `clients`. If one of these differs in the file, the reload logs `restart required for ...` and the running values stay; the upstream changes in the same file still apply.

## Circuit breaker

Per upstream, opt-in: `"breaker": true` (defaults) or `"breaker": {"failures": 5, "cooldownMs": 30000}`. Absent or `false` means off.

The breaker is kept per (upstream, account) and counts consecutive failures. After `failures` in a row it opens: calls to that account fail at once with a clear error and the upstream is not touched. After `cooldownMs` it is half-open and lets exactly one call (the probe) through; a successful probe closes it, a failure opens it for another cooldown. A success of a call that was already running when the breaker opened does not close it. A probe is replaced only when it has run past the upstream's `callTimeoutMs` plus a 60 s grace, not after the cooldown. Any answer while closed resets the count.

- Counted: a call that failed with a transport error: it timed out (`callTimeoutMs`), or the child crashed, closed its pipe or could not be written to. A slow tool that hits `callTimeoutMs` therefore counts like any timeout; one success in between resets the run. Router bugs and other errors without a transport code are never counted.
- Not counted: errors the router makes itself (policy denials, unknown tool or account, validation), quota errors (the pool cooldown handles those), login problems (`authRequired`), error answers the upstream gives (it is alive: `isError` results and JSON-RPC errors never trip the breaker, by design), calls the caller aborted, and start failures (the `failTtlMs` back-off already covers a child that cannot start, so it is not penalised twice).
- Pools: a member whose breaker is open is skipped like a cooling member. When it is half-open the probe is taken by whichever call reaches it first; other calls skip it until the probe ends. This is separate from the pool's quota cooldown.

## Tool list refresh

`"toolsTtlMs": 600000` on an upstream makes the router re-read its tool list (and prompt list) after that many milliseconds. Absent means the lists are read once, as before.

The first `tools/list`, prompt or tool call after the TTL starts a refresh in the background. Callers never wait for it and are served the old list meanwhile.

- The refresh goes only through the account the first load used, and only while that account's child is already running. It never starts a process (so `idleMs` still frees idle children) and never records a start failure. With no running child the list stays stale until the next call finds one.
- A failed refresh keeps the old list and backs off (one TTL, then two, four, ...). One log line says when the list is more than ten TTLs old.
- If that account's child sends `notifications/tools/list_changed` (or `prompts/list_changed`) the list is refreshed after a short pause, at most once per `max(1 s, toolsTtlMs / 10)`. Notifications from other accounts are ignored.
- When the tool list changed (a different order or key order is not a change), clients that listen get `tools/list_changed`, and the warning about policy entries naming unknown tools is repeated.
- The refreshed list goes through the same cleaning as the first load (duplicate and unusable tools are dropped), and a tool with an argument named like the selector keeps the old list. A changed prompt list is served from the next `prompts/list`; there is no change notification for prompts.

## Connecting clients
`acctmux connect <client> [--uninstall] [--dry-run] [--force] [--config FILE]` adds an `acctmux` entry (endpoint URL plus `Authorization: Bearer` header) to a client's MCP config. The port and token come from your acctmux config (`ACCTMUX_TOKEN`, `auth.token` or `auth.tokenFile`; a token file readable by others is refused, as the router does). The token is written in plain text into the client file, so a file that was group or world readable is changed to mode 600 (the command says so). The command's own output shows the token as `***`. A client file whose entry is already current but whose mode is loose is still tightened to 600 (`--dry-run` says "would tighten"). Backups (`<file>.acctmux.bak`, then timestamped `<file>.acctmux.<ISO-timestamp>.bak`) are mode 600, and only generated names are pruned. The port comes from the config `port`; `ACCTMUX_PORT` is only the default. A client file created by someone else while the command runs is refused. Updating an existing file still has a small gap between the changed-file check and the rename (no lock).

| Client | File (Linux; macOS and Windows use the usual app-data folders) | Key |
|---|---|---|
| `claude-code` | not edited: prints `claude mcp add ...` / `claude mcp remove acctmux` | |
| `claude-desktop` | `~/.config/Claude/claude_desktop_config.json` (stdio via the pinned `mcp-remote` bridge, needs `npx`) | `mcpServers` |
| `cursor` | `~/.cursor/mcp.json` | `mcpServers` |
| `vscode` | `~/.config/Code/User/mcp.json` | `servers` |
| `windsurf` | `~/.codeium/windsurf/mcp_config.json` | `mcpServers` |

Safety rules:
- The file must be a plain JSON object of at most 1 MiB. Files with comments or trailing commas (JSONC), duplicate keys, a number that would not read back identically (an integer beyond 2^53, a long decimal, `-0`: "cannot be rewritten without changing its value"), a dangling symlink or a non-regular file are refused without a write. Output over 1 MiB pretty-printed is written compact, and refused if still too large. A `<file>.acctmux.bak` that is a FIFO, symlink or other non-regular file fails the command. A leading BOM is accepted. A symlinked config is edited through the link.
- Only the `acctmux` entry is added, updated or removed. An update keeps fields you added (`disabled`, `autoApprove`, `timeout`, extra headers or env); ours win on conflict, and an existing `Authorization` header of any casing is replaced rather than duplicated.
- With `clients` set but no main token, `connect` exits 1 without writing: `/mcp` is closed (401), so use `/mcp/<slug>` and that client's token by hand.
- `--uninstall` removes the entry only if it points at the endpoint this command would write (or is exactly `npx -y mcp-remote[@version] <url>` for it). Any other `acctmux` entry is left alone with an error unless you add `--force`.
- The first change copies the file to `<file>.acctmux.bak` (never overwritten). Later changes to a file that differs from that copy first make `<file>.acctmux.<timestamp>.bak`; the three newest of those are kept.
- Writes go to a temp file in the same directory and are renamed into place; the write is abandoned if the file changed in the meantime. The mode is kept (600 for new files) except for the tightening above.
- Running it twice reports "already up to date". `--dry-run` shows the result without writing.

To support another client, add a row to `CLIENTS` in `lib/connect.mjs`.

## SSRF guard
`lib/ssrf.mjs` is a guard for outbound http(s) requests to user-supplied URLs. The only caller in the router is the pool usage lookup (see "Usage lookups"), which passes the configured usage URL's own host as `allowHosts`; acctmux has no remote upstreams. `checkUrl(url, { allowPrivate, allowHosts, resolve })` allows only `http:`/`https:` without credentials in the URL, resolves the host and rejects it if ANY address is loopback, private, CGNAT, link-local, multicast, unspecified, reserved, a special-purpose range (documentation, discard, 2001::/23, ORCHIDv2, AS112/AMT anycast), IPv6 unique-local or site-local, or an IPv4 address of those kinds carried inside IPv4-mapped, SIIT, NAT64, 6to4, Teredo (both IPv4 fields) or ISATAP IPv6 forms. Cloud metadata (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::/32`), link-local, multicast and unspecified addresses, including an IPv4 address embedded in those IPv6 ranges, are refused even with `allowPrivate` or `allowHosts`. `allowHosts` names hosts or IPs whose private addresses are accepted (the name is still resolved). `guardedLookup(opts)` is a `lookup` function for `http.request` that validates every address at connect time, so a DNS answer that changes after the check (rebinding) is refused. `safeFetch(url, init, opts)` combines both over `node:http(s)`: it uses no proxy (proxy environment variables are ignored, since a proxy resolves names itself), follows redirects by hand (default 5), re-validates every hop, never forwards `Host`, `Connection` or `Transfer-Encoding`, and on a redirect to another origin forwards only `Accept*`, `Cache-Control`, `Content-Type`, `Pragma` and `User-Agent` (so `Authorization`, `Cookie` and API-key headers are dropped) and refuses to resend a request body to another origin (a 307/308 redirect, or a 301/302 on a PUT, DELETE or PATCH that has one). The whole call, body read and DNS included, is bounded by `deadlineMs` (default 30 s) and `init.signal`.

## Tests
`npm install && npm test` runs `node --test tests/` against a fake stdio upstream; no Google account is needed.
Set `TEST_SDK_ROOT` to a directory holding `node_modules/@modelcontextprotocol/server` (plus `client` and `node`; defaults to the repo itself). Tests run with a throwaway `HOME`.
`tests/e2e.py` is a separate live check against a running router and real accounts.
