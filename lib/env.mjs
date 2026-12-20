// Environment hardening for upstream children and "${VAR}" expansion in the config file.
// Ideas only from the reference gateways (reserved env names, validate-then-expand); no code copied.

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// Variables that make a program load or run foreign code before main(). They are refused in the "env" of the user's
// config (top level and per account) unless the upstream lists them in "allowUnsafeEnv". Preset values and envPass
// are not checked: the google-workspace preset passes NODE_OPTIONS on purpose. PATH is not listed (setting it is common
// and does not by itself run code); neither are proxy or CA variables.
export const FORBIDDEN_ENV = [
  "NODE_OPTIONS", "NODE_PATH", "BASH_ENV", "ENV", "PROMPT_COMMAND", "IFS", "GCONV_PATH",
  "PYTHONSTARTUP", "PYTHONPATH", "PYTHONHOME", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB",
  "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS", "SHELLOPTS", "BASHOPTS", "PS4", "PERL5DB",
  "PYTHONUSERBASE", "DOTNET_STARTUP_HOOKS", "GIT_SSH_COMMAND", "GIT_EXEC_PATH", "GIT_CONFIG_GLOBAL", "GEM_PATH", "GEM_HOME",
  // Run a program (pager, askpass helper, proxy command, external diff, python breakpoint hook, OpenSSL config module) or write TLS secrets to disk.
  "GIT_PAGER", "GIT_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_SSH", "GIT_PROXY_COMMAND", "GIT_EXTERNAL_DIFF", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT", "GIT_TEMPLATE_DIR",
  "SSH_ASKPASS", "SUDO_ASKPASS", "LESSOPEN", "LESSCLOSE", "PYTHONBREAKPOINT", "SSLKEYLOGFILE", "OPENSSL_CONF", "OPENSSL_MODULES",
];
// Exported bash functions (BASH_FUNC_name%%) and npm settings (npm_config_node_options, npm_config_script_shell) run code too.
// GIT_CONFIG_KEY_<n> / GIT_CONFIG_VALUE_<n> inject git settings such as core.pager.
const FORBIDDEN_PREFIX = /^(LD_|DYLD_|BASH_FUNC_|NPM_CONFIG_|RUBYGEMS_|GIT_CONFIG_(KEY|VALUE)_)/;
export const isForbiddenEnv = (k) => FORBIDDEN_ENV.includes(k.toUpperCase()) || FORBIDDEN_PREFIX.test(k.toUpperCase());

// The router's own bearer token must never reach a child, whatever envPass or the config says.
export const ROUTER_SECRETS = ["ACCTMUX_TOKEN"];
export function stripRouterSecrets(env) {
  for (const k of Object.keys(env)) if (ROUTER_SECRETS.includes(k.toUpperCase())) delete env[k];
  return env;
}

// Checks the raw (pre-preset) upstream entry: allowUnsafeEnv shape, then forbidden keys in env and accounts.<n>.env.
export function checkUpstreamEnv(u, bad) {
  if (!isObject(u)) return;
  let allow = [];
  if (u.allowUnsafeEnv !== undefined) {
    if (!Array.isArray(u.allowUnsafeEnv) || u.allowUnsafeEnv.some((x) => typeof x !== "string")) bad('"allowUnsafeEnv" must be a list of variable names');
    else allow = u.allowUnsafeEnv.map((x) => x.toUpperCase());
  }
  const scan = (env, at) => {
    if (!isObject(env)) return;
    for (const k of Object.keys(env)) {
      if (isForbiddenEnv(k) && !allow.includes(k.toUpperCase())) bad(`${at}.${k}: ${k} can make the child run foreign code and is refused; if you really need it, add ${JSON.stringify(k)} to this upstream's "allowUnsafeEnv"`);
    }
  };
  if (typeof u.profileEnv === "string" && isForbiddenEnv(u.profileEnv) && !allow.includes(u.profileEnv.toUpperCase())) bad(`profileEnv: ${u.profileEnv} can make the child run foreign code and is refused; pick another variable name`);
  scan(u.env, "env");
  if (isObject(u.accounts) && u.accounts.root === undefined) for (const [n, v] of Object.entries(u.accounts)) if (isObject(v)) scan(v.env, `accounts.${n}.env`);
}

// "${NAME}" and "${NAME:-default}" (default used when NAME is unset or empty). "$${" is a literal "${". Other "${...}"
// forms (shell parameter expansion such as "${x%%y}" in an "sh -c" script) are left as they are, so existing configs keep
// working. Problems go to report with variable names only, never values. The router's own secrets cannot be expanded
// into a child under another name.
const REF = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
export function expandVars(str, report, env = process.env) {
  if (typeof str !== "string" || !str.includes("${")) return str;
  return str.replace(REF, (m, name, dflt) => {
    if (m === "$${") return "${";
    if (ROUTER_SECRETS.includes(name.toUpperCase())) { report(`refers to ${name}, the router's own secret, which is never passed to a child`); return ""; }
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (dflt !== undefined) return dflt;
    if (v === "") return "";
    report(`needs environment variable ${name}, which is not set (use \${${name}:-default} for a fallback, or $\${ for a literal \${)`);
    return m;
  });
}

// Returns a copy of the config with "${VAR}" expanded in: upstreams[].command, args, env values, accounts.<n>.env values,
// accounts.root, plus socket, auth.token and auth.tokenFile. Not in names, policy, selector, envPass or warmup.
export function expandConfig(user, err, env = process.env) {
  const out = structuredClone(user);
  const at = (path) => (m) => err(`${path} ${m}`);
  const str = (o, k, path) => { if (typeof o[k] === "string") o[k] = expandVars(o[k], at(path), env); };
  const map = (o, path) => { if (isObject(o)) for (const k of Object.keys(o)) str(o, k, `${path}.${k}`); };
  str(out, "socket", "socket");
  if (isObject(out.auth)) { str(out.auth, "token", "auth.token"); str(out.auth, "tokenFile", "auth.tokenFile"); }
  if (Array.isArray(out.upstreams)) out.upstreams.forEach((u, i) => {
    if (!isObject(u)) return;
    const p = `upstreams[${i}]${typeof u.name === "string" ? ` (${u.name})` : ""}:`;
    str(u, "command", `${p} command`);
    if (Array.isArray(u.args)) u.args.forEach((_, j) => str(u.args, j, `${p} args[${j}]`));
    map(u.env, `${p} env`);
    if (isObject(u.accounts)) {
      str(u.accounts, "root", `${p} accounts.root`);
      if (u.accounts.root === undefined) for (const [n, v] of Object.entries(u.accounts)) if (isObject(v)) map(v.env, `${p} accounts.${n}.env`);
    }
  });
  return out;
}
