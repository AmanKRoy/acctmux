# Upgrading from 0.1.2

This release is still 0.1.x, but several checks are now strict. A config that worked before can be refused at start. Nothing is migrated for you: the router prints every problem at once and exits, so the old install keeps running until you fix the file. Run `acctmux doctor` before restarting; it loads and validates the config first and prints every error.

## Breaking changes

### 1. Unknown keys are refused

Any key the router does not know, at the top level or in an upstream, `accounts`, `policy`, `warmup`, `authRequired`, `auth`, `reload` or a pool, now fails with the key path and a "did you mean" hint. Keys starting with `_`, `//` or `$` stay free for comments and `$schema`. A `warmup` must name a tool.

Detect: `acctmux doctor` (or start the router). Fix: correct the spelling or delete the key.

### 2. Dangerous `env` keys are refused

An `env` or `accounts.<name>.env` entry that makes a program load code before it starts is refused: `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONSTARTUP`, `BASH_ENV`, `PERL5OPT`, `RUBYOPT`, `JAVA_TOOL_OPTIONS`, `GIT_SSH_COMMAND`, any `LD_*`, `DYLD_*`, `BASH_FUNC_*`, `npm_config_*` and more (full list in `lib/env.mjs`). `profileEnv` is checked the same way. Preset values and `envPass` are not checked.

Detect: grep your config for those names. Fix: remove the key, or if you really need it, list the exact name in that upstream's `allowUnsafeEnv`:

```json
{ "name": "x", "env": { "NODE_OPTIONS": "--max-old-space-size=512" }, "allowUnsafeEnv": ["NODE_OPTIONS"] }
```

### 3. `${NAME}` is now expanded

In `command`, `args`, `env` values, `accounts.<name>.env` values, `accounts.root`, `socket`, `auth.token` and `auth.tokenFile`, `${NAME}` and `${NAME:-default}` are replaced from the router's environment. An unset variable with no default is a config error. Write `$${` to keep a literal `${`. Other forms such as `${x%%y}` inside `sh -c` scripts are left alone. `ACCTMUX_TOKEN` can never be expanded into a child.

Detect: search the config for the text `${`. Fix: set the variable in the service unit (`Environment=` or `EnvironmentFile=`), give it a `:-default`, or escape it as `$${`.

### 4. Upstream names may not contain `__` or start or end with `_`

Clashing tools are exposed as `<upstream>__<tool>`, so the name must not be ambiguous. Fix: rename the upstream. Tool names clients already use for a renamed upstream will change.

### 5. `rateLimit.accounts` keys must be real accounts

Only matters if you use `rateLimit`. Each key must name an account of that upstream. A pool name is refused with "is a pool name; limits apply per member account": list the member accounts instead (a pool is limited member by member). With `accounts.root` scanning, accounts are only known at runtime, so an unknown key there is a startup warning, not an error. Fix: correct or replace the key.

### 6. Stricter value checks

Each of these is a startup error that names the key. Detect: `acctmux doctor` (it loads and validates the config first). Fix as shown.

| Rule | Fix |
|---|---|
| An `auth` section needs a non-empty string `token` or `tokenFile` (or `ACCTMUX_TOKEN` set). `"auth": {}` used to leave auth silently off. | Add the token, or delete `auth` to run without auth on purpose. |
| `auth.tokenFile` must be a regular file, owned by the user running the router, mode 600, at most 64 KiB. A FIFO or directory is rejected. `acctmux connect` and client `tokenFile`s use the same reader. | `chmod 600 FILE`, `chown` it to the router user, point at a real file. |
| `env` and `accounts.<name>.env` keys must match `[A-Za-z_][A-Za-z0-9_]*`; values must be a string, number or `true`/`false`. | Rename the key; quote other values as strings. |
| `envPass` must be a non-empty regular expression string (an empty one would pass every variable). | Write the pattern you meant, or remove the key. |
| `profileEnv` must be `null` or a valid variable name. | Fix the name or use `null`. |
| `defaultAccount` must be a valid account name (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`), and `accounts.root` a non-empty string. | Correct the value. |
| `port` and `ACCTMUX_PORT` must be whole numbers from 1 to 65535. | Fix the port or unset the variable. |
| `idleMs`, `connectTimeoutMs`, `loadWaitMs`, `failTtlMs`, `accountPollMs`, `callTimeoutMs`, `reload.graceMs` and `reload.debounceMs` must be whole numbers of milliseconds, at most 2147483647 (`graceMs` and `debounceMs` may be 0). | Round the value or lower it. |
| A malformed client `allow` or `deny` (not a list of strings) is listed with the other errors. | Make it a list of tool names. |

| `tcp` must be `true` or `false`. | Use a boolean. |
| A `selector` (top level or per upstream) may not be `prototype` or a name `Object.prototype` has (`constructor`, `toString`, `__proto__`, `hasOwnProperty`, `valueOf`, ...). | Pick another name, such as `account`. |
| A pool `cooldownMs` must be at most 2147483647. | Lower it. |
| A pool `usage.url` must be an http(s) URL with a host (`https://` alone is refused). | Write the full URL. |
| `accounts` must not be empty, and in object form each entry must be an object (`{}` for no extra env; `null` or a string is refused). | Fix the entries. |
| `authRequired.match` and `resultMatch` must be non-empty strings and `message` a string; `warmup.arguments` must be an object; `selectorDescription` must be a string. | Fix the type, or delete the key. An empty `resultMatch` used to turn login detection off silently. |
| A client with `upstreams: []` or `accounts: {}` is refused. | List what it may use, or omit the key for no limit. |
| More env keys need `allowUnsafeEnv`: `GIT_PAGER`, `GIT_ASKPASS`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`, `GIT_SSH`, `GIT_PROXY_COMMAND`, `GIT_EXTERNAL_DIFF`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_TEMPLATE_DIR`, `SSH_ASKPASS`, `SUDO_ASKPASS`, `LESSOPEN`, `LESSCLOSE`, `PYTHONBREAKPOINT`, `SSLKEYLOGFILE`, `OPENSSL_CONF`, `OPENSSL_MODULES`. | List the exact name in that upstream's `allowUnsafeEnv`, or remove it (see 2). |

`audit.file` must be a regular file or absent (a FIFO or directory is refused), and an existing file with loose permissions is set back to 0600 on every open.

### 7. A Unix socket that cannot be tested stops startup

At startup the router connects to an existing socket file to see whether another process owns it. Only `ECONNREFUSED` counts as stale (the file is then removed and replaced). Any other error, such as `EACCES`, now stops the router with "cannot tell whether another process uses it" instead of deleting the file and taking over. Detect: that message at start. Fix: check the owner and permissions of the socket and its directory, and remove the file by hand if you know it is stale.

### 8. Client `allow`/`deny` entries with an upstream prefix

For a client in `clients`, an `allow` or `deny` entry that starts with `<configured upstream>__` now matches only that upstream's tool. Before, `fk__x` also matched a tool literally named `fk__x` of upstream `fk`. Detect: grep your client lists for `__`. Fix: write that tool as `fk__fk__x`. A bare name still matches the tool in every upstream the client can see; prefer `<upstream>__<tool>`. If two upstreams expose the same final tool name, the one earlier in `upstreams` keeps it and the router logs "name collision" once per pair.

### 9. Behaviour changes that are not config errors

- Pools no longer fail over to another member when the chosen member needs a login. The call returns that member's login message, so a logged-out account is noticed. Quota errors still fail over.
- Children start through `setsid` (Linux), so their whole process group is stopped when they close. `setsid` (util-linux) must be installed.
- Router logs and child stderr are scrubbed of secrets by default (`redact: true`). Set `"redact": false` to get the old raw logs.
- Metrics outcomes `rate_limited` and `breaker_open` replace `router_error` for those cases. Audit lines and rate-limit buckets gain a `client` field.
- Audit `account` is `null` when a call never reached an upstream (rate-limited, breaker open, failed start). Pool usage readings older than twice `ttlMs` are ignored, and a breaker or pool probe is replaced only after `callTimeoutMs` plus 60 s.
- A client limited to some accounts of an upstream sees only that upstream's `instructionsOverride`, and the server identity `acctmux`.
- `acctmux connect` reads the port from the config, not from `ACCTMUX_PORT`.
- The `stateful`, `sessionTtlMs` and `maxSessions` keys are accepted but ignored with a warning.
- Reload order matters now: reordering `upstreams` changes which one keeps a clashing tool name, and reordering object-form `accounts` changes the implicit default account. A client grant like `b__echo` follows live upstream names, so it matches only that upstream's tool.
- A pool call that waited on a child a reload replaced is re-checked against the new policy, and a call keeps the redaction setting it started with.
- A non-string account selector (a number, an object) is refused instead of using the default account. `null` counts as not given: it uses the default account only when the upstream sets neither `requireAccount` nor `requireAccountFor`, otherwise the call is refused as if the selector were missing.

### 10. Reload refuses an invalid `auth` section

Auth is restart-only, but a reload now also validates it: a token under 16 characters, `auth` without a token, an unreadable token file or a client token equal to the main token is rejected and the router logs "keeping the current config". Before, such a file reloaded fine and then failed at the next restart. Detect: that log line after `SIGHUP`, or `acctmux doctor`. Fix: correct the auth section.

### 11. `acctmux connect` is stricter

- It refuses a client file with a number that would not read back identically (an integer beyond 2^53, a long decimal, `-0`), and a `<file>.acctmux.bak` that is not a regular file. Fix: write the number as a string or shorter value in that file, or remove the odd backup.
- `connect --uninstall` removes an `npx` `acctmux` entry only if it is exactly `npx -y mcp-remote[@version] <url>`. Anything else exits 1; check the entry, then add `--force` to remove it anyway.
- It exits 1 and writes nothing when `clients` is configured without a main token, because `/mcp` is closed and the entry would only get 401. Fix: add `auth` for the root endpoint, or configure the client by hand with `/mcp/<slug>` and its own token.

## New opt-in settings worth turning on

All are off by default; none change an unmodified config.

- `reload`: `{"watch": true}` re-reads the config on file change; `systemctl --user kill -s HUP acctmux` does it on demand. Unchanged children keep running and an invalid file is refused while the old one keeps serving. Use this so config edits need no restart.
- `audit`: one JSON line per tool call (who, which tool, outcome, an HMAC of the arguments, never the arguments). Mode 0600, rotated by size.
- `requireAccountFor` and `risk` per upstream: refuse write or destructive calls that do not name an account.
- `rateLimit` per upstream: token buckets per account and per tool to protect quotas.
- `breaker` per upstream: fail fast after repeated timeouts or crashes, then probe for recovery.
- `toolsTtlMs` per upstream: refresh tool lists in the background so new upstream tools appear without a restart.
- `prefix: "always"` per upstream: stable `<upstream>__<tool>` names regardless of load order.
- `clients`: separate tokens and `/mcp/<slug>` endpoints limited to chosen upstreams, accounts and tools.
- `redactResults`: also scrub tool results. Off by default because it can mangle long ids.
- `toolOverrides` and `searchMode`: rename or hide tools, or expose only `search_tools`, `describe_tool` and `call_tool` to save context.

New commands and endpoints: `acctmux doctor`, `acctmux connect <client>`, `/_healthz` (open), `/_readyz`, `/_status` and `/metrics` (bearer token). See `docs/CONFIG.md` for each setting.
