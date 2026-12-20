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
  "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS",
];
const FORBIDDEN_PREFIX = /^(LD_|DYLD_)/;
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
  scan(u.env, "env");
  if (isObject(u.accounts) && u.accounts.root === undefined) for (const [n, v] of Object.entries(u.accounts)) if (isObject(v)) scan(v.env, `accounts.${n}.env`);
}

// "${NAME}" and "${NAME:-default}" (default used when NAME is unset or empty). "$${" is a literal "${". Anything else
// that starts "${" is an error, so a typo does not slip through as text. Returns the string; problems go to report
// (variable names only, never values).
const REF = /\$\$\{|\$\{([^}]*)\}|\$\{/g;
export function expandVars(str, report, env = process.env) {
  if (typeof str !== "string" || !str.includes("${")) return str;
  return str.replace(REF, (m, inner) => {
    if (m === "$${") return "${";
    if (inner === undefined) { report("has an unterminated ${ (write $${ for a literal ${)"); return m; }
    const mm = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/s.exec(inner);
    if (!mm) { report(`has a malformed reference \${${inner.slice(0, 40)}} (use \${NAME} or \${NAME:-default}; write $\${ for a literal \${)`); return m; }
    const v = env[mm[1]];
    if (v !== undefined && v !== "") return v;
    if (mm[2] !== undefined) return mm[2];
    if (v === "") return "";
    report(`needs environment variable ${mm[1]}, which is not set (use \${${mm[1]}:-default} for a fallback)`);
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
