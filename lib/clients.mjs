import crypto from "node:crypto";
import { expand, ACCOUNT_NAME, unknownKeys, readSecretFile } from "./util.mjs";
import { registerSecrets } from "./redact.mjs";

// Per-client scoped tokens. Config: clients: { "<slug>": { tokenSha256 | tokenFile, upstreams?, accounts?, allow?, deny? } }.
// A client reaches the router on /mcp/<slug> with its own bearer token and sees only the slice it is granted.
// A scope can only narrow what upstream policy already allows, never widen it.

export const SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256 = (s) => crypto.createHash("sha256").update(s).digest();
const strList = (v) => Array.isArray(v) && v.every((x) => typeof x === "string" && x);

// Validates the "clients" section; returns Map slug -> client ({ slug, hash, upstreams, accounts, allow, deny }).
// Problems go to `err` so they are listed with the rest of the config errors. Tokens are never put in messages.
export function loadClients(raw, upstreamNames, err, warn = console.error) {
  const out = new Map();
  if (raw === undefined || raw === null) return out;
  if (!isObject(raw)) { err('"clients" must be an object of slug to client settings'); return out; }
  const seen = new Map();
  for (const [slug, c] of Object.entries(raw)) {
    if (/^(_|\/\/|\$)/.test(slug)) continue;
    const bad = (why) => err(`clients.${slug}: ${why}`);
    if (!SLUG.test(slug)) { bad(`slug must match ${SLUG} (lowercase letters, digits, "_" and "-")`); continue; }
    if (!isObject(c)) { bad("must be an object"); continue; }
    unknownKeys(c, ["tokenSha256", "tokenFile", "upstreams", "accounts", "allow", "deny"], `clients.${slug}: `, err);
    let hash = null;
    if ((c.tokenSha256 === undefined) === (c.tokenFile === undefined)) bad('exactly one of "tokenSha256" (hex SHA-256 of the token) or "tokenFile" (mode 600 file holding the token) is required');
    else if (c.tokenSha256 !== undefined) {
      if (typeof c.tokenSha256 !== "string" || !SHA256_HEX.test(c.tokenSha256)) bad('"tokenSha256" must be 64 hex characters');
      else hash = Buffer.from(c.tokenSha256, "hex");
    } else if (typeof c.tokenFile !== "string" || !c.tokenFile) bad('"tokenFile" must be a file path');
    else {
      const file = expand(c.tokenFile);
      try {
        const token = readSecretFile(file);
        if (token.length < 16) bad("token must be at least 16 characters");
        else {
          if (token.length < 32) warn(`warning: clients.${slug}: token is shorter than 32 characters; generate one with: openssl rand -hex 32`);
          hash = sha256(token);
          registerSecrets([token]);
        }
      } catch (e) { bad(e.code ? `tokenFile: ${e.code}` : `tokenFile ${e.message}`); }
    }
    // An invalid list is reported once and then treated as absent, so the code below never iterates a non-list.
    const lists = {};
    for (const k of ["allow", "deny"]) {
      if (c[k] === undefined) continue;
      if (strList(c[k])) lists[k] = c[k];
      else bad(`"${k}" must be a list of tool names`);
    }
    let upstreams = null;
    // "accounts" without "upstreams" limits the client to the upstreams named in "accounts".
    const upList = c.upstreams ?? (isObject(c.accounts) ? Object.keys(c.accounts) : undefined);
    if (upList !== undefined) {
      if (!strList(upList)) bad('"upstreams" must be a list of upstream names');
      else if (!upList.length) bad(`${c.upstreams !== undefined ? '"upstreams"' : '"accounts"'} must not be empty (a client with no upstream could never be served; omit it to allow all upstreams)`);
      else {
        if (c.upstreams !== undefined) for (const n of upList) if (!upstreamNames.includes(n)) bad(`unknown upstream ${JSON.stringify(n)}`);
        upstreams = new Set(upList);
      }
    }
    let accounts = null;
    if (c.accounts !== undefined) {
      if (!isObject(c.accounts)) bad('"accounts" must be an object of upstream name to account list');
      else {
        accounts = new Map();
        for (const [u, list] of Object.entries(c.accounts)) {
          if (!upstreamNames.includes(u)) bad(`accounts: unknown upstream ${JSON.stringify(u)}`);
          else if (upstreams && !upstreams.has(u)) bad(`accounts: upstream ${JSON.stringify(u)} is not in "upstreams"`);
          if (!strList(list)) bad(`accounts.${u} must be a list of account names`);
          else {
            for (const a of list) if (!ACCOUNT_NAME.test(a)) bad(`accounts.${u}: account name ${JSON.stringify(a)} must match ${ACCOUNT_NAME}`);
            accounts.set(u, new Set(list));
          }
        }
      }
    }
    const inScope = upstreams ? upstreams.size : upstreamNames.length;
    if (inScope > 1) for (const n of lists.allow ?? []) if (typeof n === "string" && !n.includes("__")) warn(`warning: clients.${slug}: allow entry ${JSON.stringify(n)} matches that tool in every upstream in scope; use "<upstream>__<tool>" to name one upstream's tool`);
    if (hash) {
      const key = hash.toString("hex");
      if (seen.has(key)) bad(`uses the same token as clients.${seen.get(key)}`);
      seen.set(key, slug);
    }
    if (hash) out.set(slug, { slug, hash, upstreams, accounts, allow: lists.allow ? new Set(lists.allow) : null, deny: new Set(lists.deny ?? []), upstreamNames: new Set(upstreamNames) });
  }
  return out;
}

// Constant-work bearer check. Unknown slug, known slug with a wrong token and a missing token all take the same path and
// return the same answer, so slugs cannot be enumerated. `endpoint` is a client (from the slug) or null for the root endpoint.
const DECOY = crypto.randomBytes(32);
export function checkBearer(header, expected) {
  const m = /^Bearer\s+(\S+)$/i.exec(header || "");
  const presented = sha256(m ? m[1] : "");
  const ok = crypto.timingSafeEqual(presented, expected ?? DECOY);
  return Boolean(m && expected && ok);
}

// Splits "/mcp" and "/mcp/<slug>" (query string ignored). Returns null for any other path; slug is null for "/mcp".
export function parseEndpoint(url) {
  const p = (url ?? "").split("?")[0];
  if (p === "/mcp") return { slug: null };
  const m = /^\/mcp\/([^/]*)$/.exec(p);
  return m ? { slug: m[1] } : null;
}

// Scope helpers over a client. All are pure; the router calls them on every list AND every call.
// `liveNames` (optional) returns the current upstream names, so a hot reload that adds an upstream changes how a grant such as
// "b__echo" reads (qualified from then on); without it the names from load time are used.
export function makeScope(client, liveNames = null) {
  const upstreamOk = (u) => !client.upstreams || client.upstreams.has(u.name);
  const accountOk = (u, a) => upstreamOk(u) && (!client.accounts?.has(u.name) || client.accounts.get(u.name).has(a));
  // An entry "<upstream>__<tool>" (upstream names never contain "__") names that one upstream's tool. It never also matches
  // another upstream's tool whose own name happens to read the same; reach a tool literally called "fk__x" of upstream fk as "fk__fk__x".
  // Any other entry is a bare tool name and matches it in every upstream in scope.
  const listed = (set, u, name, known) => {
    const qualified = (e) => { const i = e.indexOf("__"); return i > 0 && known.has(e.slice(0, i)); };
    for (const e of set) if (e === `${u.name}__${name}` || (e === name && !qualified(e))) return true;
    return false;
  };
  const toolOk = (u, name) => {
    const known = liveNames?.() ?? client.upstreamNames ?? new Set();
    return !listed(client.deny, u, name, known) && (!client.allow || listed(client.allow, u, name, known));
  };
  return {
    slug: client.slug,
    upstreamOk,
    accountsLimited: (u) => Boolean(client.accounts?.has(u.name)),
    toolOk,
    // A plain account must be granted. A pool is usable only if EVERY member is granted, so a pool cannot be a way to reach an account the client lacks.
    accountOk(s, name) {
      const pool = s.pools.get(name);
      return pool ? pool.members.every((m) => accountOk(s.u, m)) : accountOk(s.u, name);
    },
  };
}

// Narrows surface() entries to the scope: subset of upstreams, accounts (pools by the all-members rule) and tools.
export function scopeSurface(full, scope, allowedByPolicy) {
  const out = new Map();
  for (const [exposed, e] of full) {
    if (!scope.upstreamOk(e.s.u) || !scope.toolOk(e.s.u, e.tool.name)) continue;
    const names = e.names.filter((n) => scope.accountOk(e.s, n));
    if (!names.some((n) => allowedByPolicy(e.s.u, n, e.tool.name))) continue;
    const choices = e.choices.filter((c) => scope.accountOk(e.s, c));
    out.set(exposed, { ...e, names, choices });
  }
  return out;
}
