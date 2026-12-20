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

Only matters if you use `rateLimit`. Each key must name an account of that upstream (or a pool). Fix: correct the key.

### 6. Behaviour changes that are not config errors

- Pools no longer fail over to another member when the chosen member needs a login. The call returns that member's login message, so a logged-out account is noticed. Quota errors still fail over.
- Children start through `setsid` (Linux), so their whole process group is stopped when they close. `setsid` (util-linux) must be installed.
- Router logs and child stderr are scrubbed of secrets by default (`redact: true`). Set `"redact": false` to get the old raw logs.
- Metrics outcomes `rate_limited` and `breaker_open` replace `router_error` for those cases. Audit lines and rate-limit buckets gain a `client` field.
- The `stateful`, `sessionTtlMs` and `maxSessions` keys are accepted but ignored with a warning.
- A `null` or non-string account selector no longer falls back to the default account; it is refused.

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
