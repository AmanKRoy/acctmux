// Secret redaction that fails closed: when the input is not a string, is too large to scan, or a rule throws, the
// caller gets a fixed placeholder and never the raw text. Every marker names the rule type only; no character of the
// secret survives. Rules are linear: bounded quantifiers and distinct literal prefixes, no nested repetition.

export const PLACEHOLDER = "[REDACTED:unscannable]";
export const MAX_SCAN = 1024 * 1024;
const MARK = (type) => `[REDACTED:${type}]`;

// Settings read by the router log, set once at startup from the config (see runtime.mjs).
export const settings = { logs: true };
export const setLogRedaction = (on) => { settings.logs = on !== false; };

// Exact secret values the router knows (main and client tokens, secret-named upstream env values). Scrubbed whatever
// they look like, so a 64-hex token or a short unlabelled password cannot slip past the pattern rules into a log or status.
const known = new Set();
const MIN_KNOWN = 8;
const MAX_KNOWN = 512;
export const SECRET_ENV_NAME = /token|secret|passw|pwd|pass$|pass_?phrase|key|credential|auth|cookie|session|private/i;
export const registerSecrets = (values) => {
  for (const v of values) if (typeof v === "string" && v.length >= MIN_KNOWN && known.size < MAX_KNOWN) known.add(v);
};
// Registers the values of env entries whose NAME looks secret (an upstream's PATH or LOG_LEVEL is not a secret).
export const registerEnvSecrets = (env) => registerSecrets(Object.entries(env ?? {}).filter(([k]) => SECRET_ENV_NAME.test(k)).map(([, v]) => v));
export const clearSecrets = () => known.clear();
const scrubKnown = (t) => {
  for (const v of [...known].sort((a, b) => b.length - a.length)) if (t.includes(v)) t = t.split(v).join(MARK("secret"));
  return t;
};

// No upper bound on a token run: a bounded match would replace the prefix and leave the rest of a long secret in the text.
const TOKEN_RULES = [
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ["google-token", /\bya29\.[A-Za-z0-9_.-]{20,}/g],
  ["google-refresh-token", /(?<![A-Za-z0-9/])1\/\/[A-Za-z0-9_-]{30,}/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35,}/g],
  ["aws-key", /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)[A-Z0-9]{16}\b/g],
  // Built-in preset keys (Tavily, Notion) and GitLab tokens are shorter than the 32-char entropy rule. "secret_" needs a
  // plain alphanumeric run, so "secret_access_key" is not one.
  ["tavily-key", /\btvly-[A-Za-z0-9_-]{12,}/g],
  ["notion-key", /\b(?:ntn_|secret_)[A-Za-z0-9]{16,}/g],
  ["gitlab-token", /\bglpat-[A-Za-z0-9_-]{16,}/g],
  ["slack-token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["stripe-key", /\b(?:[sr]k|whsec)_(?:live_|test_)?[A-Za-z0-9]{16,}/g],
  ["api-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g],
  ["slack-webhook", /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,}/g],
  // Not preceded by a token character, so a run like "-eyJ-eyJ-eyJ" cannot restart the match at every "eyJ".
  ["jwt", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g],
];
// user:password@ (any username length; the password part is capped) up to the LAST "@" in the token, so a password holding "/" or "@" goes whole. A port ("host:8080/x") is not a password.
const URL_CREDS = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/@:]+:(?!\d{1,5}(?:[/?#]|$))[^\s]{1,300}@/g;
// https://<token>@host. Short names (git@, user@) are left alone.
const URL_USERINFO = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/@:?#[\]]{8,200}@(?=[A-Za-z0-9[])/g;
// Authorization: <scheme> <credential>. Any scheme word, then a bare credential or comma-separated name=value pairs
// (Digest). Known schemes are redacted at any length; an unknown word needs 8+ credential characters, so prose such as
// "Authorization: failed for ..." loses its first two words (scheme and credential) whole, never just the scheme.
const KNOWN_SCHEME = /^(?:Bearer|Basic|Token|Api-?Key|Digest|Bot|OAuth|Negotiate|NTLM|Hawk|MAC|SSWS|HMAC|AWS4-HMAC-SHA256)$/i;
const AUTH_PART = String.raw`(?:[A-Za-z0-9_-]+=)?(?:"[^"\\\n]*"|[^\s"',;\\]+)`;
const AUTH_HEADER = new RegExp(String.raw`(\bAuthorization["']?\s*[:=]\s*["']?)([A-Za-z][A-Za-z0-9_-]{0,40})[ \t]+(${AUTH_PART}(?:\s*,\s*${AUTH_PART})*)`, "gi");
const BEARER = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
// Words that follow "Bearer"/"Basic" in prose ("Bearer authentication"); any other 8+ character run is a credential, however plain it looks
// (valid Base64 "user:pass" and opaque tokens are often letters only).
const AUTH_PROSE = /^(?:authentication|authorization|credentials?|tokens?|scheme|schemes|header|headers|auth)$/i;
// A whole Cookie / Set-Cookie header: every pair after the first ";" is a credential too, so the line goes. A JSON key ("cookie": ...) has
// a quote before the colon and stays with KEY_VALUE.
const COOKIE_HEADER = /\b((?:Set-)?Cookie[ \t]*:[ \t]*)([^\r\n]*)/gi;
// The keyword alone starts a match (no scanned prefix), so every word start costs one literal test. pass/auth need a
// non-letter after them ("author", "passenger" are not keys). Value: a quoted string up to its closing quote (escaped
// quotes and \" JSON included), else a bare word.
const KEY_VALUE = new RegExp(
  "((?:token|secret|password|passwd|pwd|api[_-]?key|apikey|private[_-]?key|credential|authorization|passphrase|session[_-]?id|sessionid|cookie" +
  "|(?<![A-Za-z])pass(?![A-Za-z])|(?<![A-Za-z])auth(?![A-Za-z]))[A-Za-z0-9_.-]{0,20})" +
  "((?:\\\\?[\"'])?\\s*[:=]\\s*)" +
  "(?:(\\\\?[\"'])((?:(?!\\3)(?:\\\\[\\s\\S]|[^\\\\]))*)(\\3)?|((?:\\[REDACTED:[a-z-]{1,30}\\])?[^\\s\"',;&}\\]]*))", "gi");
// A JSON/object key that names a secret (same words as KEY_VALUE): its string value is redacted as a unit.
const SENSITIVE_KEY = /token|secret|passw|passwd|pwd|api[_-]?key|apikey|private[_-]?key|credential|authorization|passphrase|session[_-]?id|sessionid|cookie|(?<![A-Za-z])pass(?![A-Za-z])|(?<![A-Za-z])auth(?![A-Za-z])/i;
const PWD_KEY = /^(?:password|passwd|pwd|passphrase)/i;
// Structured values: a bare "pass" key is as much a password as "password" (text keeps "pass: ok" as prose).
const PWD_STRUCT = /^(?:password|passwd|pwd|passphrase|pass)$/i;
const AWS_CONTEXT = /aws|secret[_-]?access[_-]?key/i;
const AWS_SECRET = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;
// No upper bound, or the tail of a run past the cap would stay in the text. BASE64 covers runs with + / =, which
// HIGH_ENTROPY cannot match; a run needs a "+" or "=" so plain paths ("/usr/lib/x") are not touched.
const HIGH_ENTROPY = /[A-Za-z0-9_-]{32,}/g;
const BASE64 = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PLAIN_VALUES = /^(?:true|false|null|none|undefined|string|number|required|optional|empty|redacted|\*+|x+)$/i;

export function entropy(s) {
  const n = new Map();
  for (const ch of s) n.set(ch, (n.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of n.values()) h -= (c / s.length) * Math.log2(c / s.length);
  return h;
}

// A long run that looks random: mixes letters and digits, high Shannon entropy, and is not a UUID or a git/sha256 hash.
export function looksRandom(s) {
  if (s.length < 32 || UUID.test(s) || /^[0-9a-f]+$/i.test(s) && (s.length === 40 || s.length === 64)) return false;
  if (!/[0-9]/.test(s) || !/[A-Za-z]/.test(s)) return false;
  return entropy(s) >= 3.6;
}

// PEM and PGP private keys by scanning, not by one lazy regex (which is quadratic on many unterminated headers). The
// position of the next END tag is remembered so many BEGIN tags without an END cost one search, not one each.
function redactPem(text) {
  const BEGIN = /-----BEGIN (?:[A-Z0-9 -]{0,30}PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;
  let out = "";
  let at = 0;
  let endAt = -2; // -2 = unknown, -1 = none after the last search start, else the index found
  let searchedFrom = 0;
  for (let m; (m = BEGIN.exec(text));) {
    const from = m.index;
    if (from < at) continue;
    const start = m.index + m[0].length;
    if (endAt === -2 || (endAt !== -1 && endAt < start) || start < searchedFrom) { endAt = text.indexOf("-----END ", start); searchedFrom = start; }
    const endTag = endAt;
    let stop;
    // No size cap: a block longer than any cap would leave its tail in the text. No END tag: the rest of the text goes.
    if (endTag !== -1) {
      const close = text.indexOf("-----", endTag + 9);
      stop = close === -1 ? text.length : close + 5;
    } else stop = text.length;
    out += text.slice(at, from) + MARK("private-key");
    at = stop;
    BEGIN.lastIndex = stop;
  }
  return at ? out + text.slice(at) : text;
}

// Only an exact router marker counts as already redacted; "[REDACTED:x]tail" still carries a tail that must go.
const skipMarked = (v) => /^\[REDACTED:[a-z-]{1,30}\]$/.test(v);

const awsLines = (t) => (AWS_CONTEXT.test(t)
  ? t.split("\n").map((line) => (AWS_CONTEXT.test(line) ? line.replace(AWS_SECRET, (v) => (/^[0-9a-f]{40}$/i.test(v) || !/[0-9/+]/.test(v) ? v : MARK("aws-secret"))) : line)).join("\n")
  : t);

// Whether a value under a secret-named key is kept as it is: already marked, a placeholder word, a scheme word, or too short.
const keepValue = (key, v, pwd = PWD_KEY.test(key)) => skipMarked(v) || PLAIN_VALUES.test(v) || KNOWN_SCHEME.test(v) || v.length < (pwd ? 1 : 4);

function keyValue(all, key, sep, quote, body, closing, bare) {
  const v = bare ?? body;
  if (v === undefined || keepValue(key, v)) return all;
  return `${key}${sep}${quote ?? ""}${MARK("secret")}${closing ?? ""}`;
}

function scan(text) {
  let t = scrubKnown(redactPem(text));
  for (const [type, re] of TOKEN_RULES) t = t.replace(re, MARK(type));
  t = t.replace(URL_CREDS, (_, scheme) => `${scheme}${MARK("url-credentials")}@`);
  t = t.replace(URL_USERINFO, (_, scheme) => `${scheme}${MARK("url-credentials")}@`);
  t = t.replace(AUTH_HEADER, (all, pre, kind, cred) => (KNOWN_SCHEME.test(kind) || cred.length >= 8 ? `${pre}${kind} ${MARK("bearer")}` : `${pre}${MARK("secret")}`));
  t = t.replace(BEARER, (all, kind, v) => (AUTH_PROSE.test(v) ? all : `${kind} ${MARK("bearer")}`));
  t = t.replace(COOKIE_HEADER, (all, pre, v) => (!v || skipMarked(v.trim()) || PLAIN_VALUES.test(v.trim()) ? all : `${pre}${MARK("secret")}`));
  t = t.replace(KEY_VALUE, keyValue);
  t = awsLines(t);
  t = t.replace(BASE64, (run) => (/[+=]/.test(run) && looksRandom(run) ? MARK("high-entropy") : run));
  t = t.replace(HIGH_ENTROPY, (run) => (looksRandom(run) ? MARK("high-entropy") : run));
  return t;
}

// Throws when the input cannot be scanned (not a string, over the cap, or a rule failed).
function scanStrict(text) {
  if (typeof text !== "string" || text.length > MAX_SCAN) throw new Error("unscannable");
  return scan(text);
}
export function redact(text) {
  try { return scanStrict(text); } catch { return PLACEHOLDER; }
}

// Redacts every string in a JSON-like value (tool result: content blocks and structuredContent), and every object key.
// Only the framing of a known content block is left alone: its "type" and "mimeType", and the base64 "data" of an
// image or audio block. Any other "type" value is data and is redacted. Fails closed: any problem yields an error result.
const MAX_DEPTH = 40;
const BLOCK_TYPES = new Set(["text", "image", "audio", "resource", "resource_link"]);
// Only objects in a content-block position are framing: elements of the result's "content" array (tools/call) or the
// "content" of a prompt message. A lookalike {type:"image",data:...} anywhere else (structuredContent) is plain data.
const BLOCK_PATHS = new Set(["content", "messages.content"]);
const childWhere = (where, k) => (where === "" ? (k === "content" || k === "messages" ? k : "~") : where === "messages" && k === "content" ? "messages.content" : "~");
// sens: the nearest ancestor key that names a secret (false if none), so every string below it goes whole (unless it is a
// placeholder or too short). Under a password-like key even one character counts, and so does a number (a PIN).
function walk(v, depth, where = "", sens = false) {
  const pwd = sens !== false && PWD_STRUCT.test(sens);
  // scanStrict, not redact: an unscannable string must fail the whole result, not leave a successful envelope around a placeholder.
  if (typeof v === "string") return sens !== false && !keepValue(sens, v, pwd) ? MARK("secret") : scanStrict(v);
  if (typeof v === "number" && pwd) return MARK("secret");
  if (v === null || typeof v !== "object") return v;
  if (depth > MAX_DEPTH) throw new Error("too deep");
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, where, sens));
  const block = BLOCK_PATHS.has(where) && typeof v.type === "string" && BLOCK_TYPES.has(v.type);
  const binary = block && (v.type === "image" || v.type === "audio");
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const keep = block && (k === "type" || k === "mimeType" || (binary && k === "data")) && typeof x === "string";
    const name = scanStrict(k);
    // defineProperty so a key named "__proto__" stays an own property instead of setting the prototype.
    Object.defineProperty(out, name, { value: keep ? x : walk(x, depth + 1, childWhere(where, k), SENSITIVE_KEY.test(k) && (PWD_STRUCT.test(k) || !pwd) ? k : sens), enumerable: true, writable: true, configurable: true });
  }
  return out;
}
// Throws on failure; for callers that cannot return an error result in the shape of the original.
export const redactValue = (v) => walk(v, 0);
export function redactResult(result) {
  try { return walk(result, 0); }
  catch { return { isError: true, content: [{ type: "text", text: PLACEHOLDER }] }; }
}
