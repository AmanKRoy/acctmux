// Secret redaction that fails closed: when the input is not a string, is too large to scan, or a rule throws, the
// caller gets a fixed placeholder and never the raw text. Every marker names the rule type only; no character of the
// secret survives. Rules are linear: bounded quantifiers and distinct literal prefixes, no nested repetition.

export const PLACEHOLDER = "[REDACTED:unscannable]";
export const MAX_SCAN = 1024 * 1024;
const MARK = (type) => `[REDACTED:${type}]`;

// Settings read by the router log, set once at startup from the config (see runtime.mjs).
export const settings = { logs: true };
export const setLogRedaction = (on) => { settings.logs = on !== false; };

const TOKEN_RULES = [
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,255}|github_pat_[A-Za-z0-9_]{20,255})/g],
  ["google-token", /\bya29\.[A-Za-z0-9_.-]{20,2000}/g],
  ["google-refresh-token", /(?<![A-Za-z0-9/])1\/\/[A-Za-z0-9_-]{30,500}/g],
  ["google-api-key", /\bAIza[0-9A-Za-z_-]{35}/g],
  ["aws-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["slack-token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,200}/g],
  ["stripe-key", /\b(?:[sr]k|whsec)_(?:live_|test_)?[A-Za-z0-9]{16,200}/g],
  ["api-key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,300}/g],
  ["slack-webhook", /\bhooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,200}/g],
  // Not preceded by a token character, so a run like "-eyJ-eyJ-eyJ" cannot restart the match at every "eyJ".
  ["jwt", /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,2000}\.[A-Za-z0-9_-]{5,2000}\.[A-Za-z0-9_-]{5,2000}/g],
];
// user:password@ up to the LAST "@" in the token, so a password holding "/" or "@" goes whole. A port ("host:8080/x") is not a password.
const URL_CREDS = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/@:]{1,100}:(?!\d{1,5}(?:[/?#]|$))[^\s]{1,300}@/g;
// https://<token>@host. Short names (git@, user@) are left alone.
const URL_USERINFO = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/@:?#[\]]{8,200}@(?=[A-Za-z0-9[])/g;
const AUTH_HEADER = /(\bAuthorization["']?\s*[:=]\s*["']?)(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{1,2000}/gi;
const BEARER = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,2000})/gi;
// The keyword alone starts a match (no scanned prefix), so every word start costs one literal test. pass/auth need a
// non-letter after them ("author", "passenger" are not keys). Value: a quoted string up to its closing quote (escaped
// quotes and \" JSON included), else a bare word.
const KEY_VALUE = new RegExp(
  "((?:token|secret|password|passwd|pwd|api[_-]?key|apikey|private[_-]?key|credential|authorization|passphrase|session[_-]?id|sessionid|cookie" +
  "|(?<![A-Za-z])pass(?![A-Za-z])|(?<![A-Za-z])auth(?![A-Za-z]))[A-Za-z0-9_.-]{0,20})" +
  "((?:\\\\?[\"'])?\\s*[:=]\\s*)" +
  "(?:(\\\\?[\"'])((?:(?!\\3)(?:\\\\[^\\n]|[^\\\\\\n])){0,100000})(\\3)?|((?:\\[REDACTED:[a-z-]{1,30}\\])?[^\\s\"',;&}\\]]{0,100000}))", "gi");
const PWD_KEY = /^(?:password|passwd|pwd)/i;
const AWS_CONTEXT = /aws|secret[_-]?access[_-]?key/i;
const AWS_SECRET = /(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g;
const HIGH_ENTROPY = /[A-Za-z0-9_-]{32,512}/g;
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
  const BEGIN = /-----BEGIN (?:[A-Z ]{0,30}PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/g;
  const CAP = 32768;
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
    if (endTag !== -1 && endTag - from <= CAP) {
      const close = text.indexOf("-----", endTag + 9);
      stop = close === -1 ? text.length : close + 5;
    } else stop = Math.min(text.length, from + CAP);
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

function keyValue(all, key, sep, quote, body, closing, bare) {
  const v = bare ?? body;
  if (v === undefined || skipMarked(v) || PLAIN_VALUES.test(v) || /^(?:Bearer|Basic)$/i.test(v) || v.length < (PWD_KEY.test(key) ? 1 : 4)) return all;
  return `${key}${sep}${quote ?? ""}${MARK("secret")}${closing ?? ""}`;
}

function scan(text) {
  let t = redactPem(text);
  for (const [type, re] of TOKEN_RULES) t = t.replace(re, MARK(type));
  t = t.replace(URL_CREDS, (_, scheme) => `${scheme}${MARK("url-credentials")}@`);
  t = t.replace(URL_USERINFO, (_, scheme) => `${scheme}${MARK("url-credentials")}@`);
  t = t.replace(AUTH_HEADER, (all, pre, kind) => `${pre}${kind} ${MARK("bearer")}`);
  t = t.replace(BEARER, (all, kind, v) => (!(/[0-9]/.test(v) || v.length >= 24) ? all : `${kind} ${MARK("bearer")}`));
  t = t.replace(KEY_VALUE, keyValue);
  t = awsLines(t);
  t = t.replace(HIGH_ENTROPY, (run) => (looksRandom(run) ? MARK("high-entropy") : run));
  return t;
}

export function redact(text) {
  try {
    if (typeof text !== "string" || text.length > MAX_SCAN) return PLACEHOLDER;
    return scan(text);
  } catch {
    return PLACEHOLDER;
  }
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
function walk(v, depth, where = "") {
  if (typeof v === "string") return redact(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > MAX_DEPTH) throw new Error("too deep");
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, where));
  const block = BLOCK_PATHS.has(where) && typeof v.type === "string" && BLOCK_TYPES.has(v.type);
  const binary = block && (v.type === "image" || v.type === "audio");
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const keep = block && (k === "type" || k === "mimeType" || (binary && k === "data")) && typeof x === "string";
    const name = redact(k);
    // defineProperty so a key named "__proto__" stays an own property instead of setting the prototype.
    Object.defineProperty(out, name, { value: keep ? x : walk(x, depth + 1, childWhere(where, k)), enumerable: true, writable: true, configurable: true });
  }
  return out;
}
// Throws on failure; for callers that cannot return an error result in the shape of the original.
export const redactValue = (v) => walk(v, 0);
export function redactResult(result) {
  try { return walk(result, 0); }
  catch { return { isError: true, content: [{ type: "text", text: PLACEHOLDER }] }; }
}
