import { PKG } from "./util.mjs";
import { redact } from "./redact.mjs";
import { accountNames, accountList } from "./accounts.mjs";

const STARTED = Date.now();
const MAX_MSG = 200;

const MAX_INPUT = 4096;

// Status text is always redacted, whatever settings.logs says. Input is cut to 4 KB first so the work stays bounded,
// then the exact secret values go, then the shared pattern rules from redact.mjs; control characters collapse to a space.
export function redactMessage(text, secrets = []) {
  let t = String(text ?? "").slice(0, MAX_INPUT);
  for (const v of secrets) if (typeof v === "string" && v.length >= 6) t = t.split(v).join("[redacted]");
  t = redact(t).replace(/\p{Cc}+/gu, " ").trim();
  return t.length > MAX_MSG ? t.slice(0, MAX_MSG) + "..." : t;
}

// Raw configured env values (fallback when no resolver is given).
export const secretsOf = (u) => [...Object.values(u.env ?? {}), ...accountList(u).flatMap((a) => Object.values(a.env ?? {}))].map(String);

// Values a child really gets for this upstream (see resolvedEnv in workers.mjs), plus the raw configured ones.
function upstreamSecrets(s, envOf) {
  const out = new Set(secretsOf(s.u));
  if (process.env.ACCTMUX_TOKEN) out.add(process.env.ACCTMUX_TOKEN);
  if (envOf) for (const account of accountNames(s.u)) {
    try { for (const v of Object.values(envOf(s, account))) out.add(String(v)); } catch { /* unresolvable account: raw values still apply */ }
  }
  return [...out].filter((v) => v.length >= 6);
}

const iso = (ms) => new Date(ms).toISOString();

// Never includes env, args, command or token values: only names, booleans, counts, times and redacted messages.
export function buildStatus(state, now = Date.now(), envOf) {
  const upstreams = [...state.values()].map((s) => {
    const secrets = upstreamSecrets(s, envOf);
    const names = accountNames(s.u);
    const accounts = names.map((name) => {
      const f = s.failures.get(name);
      const a = { name, running: s.children.has(name) };
      if (f) a.lastStartFailure = { at: iso(f.at), count: f.n, message: redactMessage(f.err?.message, secrets) };
      if (s.authBroken.has(name)) a.authFailure = redactMessage(s.authBroken.get(name), secrets);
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
