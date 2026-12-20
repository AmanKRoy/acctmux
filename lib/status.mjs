import { PKG } from "./util.mjs";
import { accountNames, accountList } from "./accounts.mjs";

const STARTED = Date.now();
const MAX_MSG = 200;

// Strips anything token-shaped from a message, plus every configured env value that appears in it verbatim.
export function redact(text, secrets = []) {
  let t = String(text ?? "");
  for (const v of secrets) if (typeof v === "string" && v.length >= 6) t = t.split(v).join("[redacted]");
  t = t
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, (m) => m.replace(/\/\/[^@]*@/, "//[redacted]@"))
    .replace(/\b([A-Za-z0-9_-]*(?:token|secret|password|passwd|key|auth|credential)[A-Za-z0-9_-]*)(\s*[=:]\s*)\S+/gi, "$1$2[redacted]")
    .replace(/\b(?:sk|pk|ghp|gho|ghu|ghs|github_pat|xox[a-z]|ya29|AIza|AKIA|ntn|secret)[A-Za-z0-9_.-]{8,}/g, "[redacted]")
    .replace(/[A-Za-z0-9_+/=.-]{24,}/g, "[redacted]")
    .replace(/\p{Cc}+/gu, " ")
    .trim();
  return t.length > MAX_MSG ? t.slice(0, MAX_MSG) + "..." : t;
}

export const secretsOf = (u) => [...Object.values(u.env ?? {}), ...accountList(u).flatMap((a) => Object.values(a.env ?? {}))].map(String);

const iso = (ms) => new Date(ms).toISOString();

// Never includes env, args, command or token values: only names, booleans, counts, times and redacted messages.
export function buildStatus(state, now = Date.now()) {
  const upstreams = [...state.values()].map((s) => {
    const secrets = secretsOf(s.u);
    const names = accountNames(s.u);
    const accounts = names.map((name) => {
      const f = s.failures.get(name);
      const a = { name, running: s.children.has(name) };
      if (f) a.lastStartFailure = { at: iso(f.at), count: f.n, message: redact(f.err?.message, secrets) };
      if (s.authBroken.has(name)) a.authFailure = redact(s.authBroken.get(name), secrets);
      return a;
    });
    const pools = [...(s.pools?.values() ?? [])].map((p) => ({
      name: p.name,
      members: p.members.map((m) => {
        const c = s.cool.get(m);
        return { name: m, cooldownUntil: c && c.until > now ? iso(c.until) : null };
      }),
    }));
    return { name: s.u.name, loaded: !!s.baseTools, toolCount: s.baseTools?.length ?? 0, accounts, pools };
  });
  return { version: PKG.version, uptimeSeconds: Math.floor((now - STARTED) / 1000), upstreams };
}

export function poolGauges(state, now = Date.now()) {
  return [...state.values()].map((s) => ({ name: "acctmux_pool_cooldown_members", labels: { upstream: s.u.name }, value: [...s.cool.values()].filter((c) => c.until > now).length }));
}
