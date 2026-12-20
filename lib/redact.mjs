// Secret redaction that fails closed: when the input is not a string, is too large to scan, or a rule throws, the
// caller gets a fixed placeholder and never the raw text. Every marker names the rule type only; no character of the
// secret survives. Rules are linear: bounded quantifiers and distinct literal prefixes, no nested repetition.

export const PLACEHOLDER = "[REDACTED:unscannable]";
export const MAX_SCAN = 8 * 1024 * 1024;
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
  ["jwt", /\beyJ[A-Za-z0-9_-]{5,2000}\.[A-Za-z0-9_-]{5,2000}\.[A-Za-z0-9_-]{5,2000}/g],
];
const URL_CREDS = /\b([A-Za-z][A-Za-z0-9+.-]{1,20}:\/\/)[^\s/@:]{1,100}:[^\s/@]{1,200}@/g;
const BEARER = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,2000})/gi;
const KEY_VALUE = /\b([A-Za-z0-9_.-]{0,40}(?:token|secret|password|passwd|pwd|api[_-]?key|apikey|private[_-]?key|credential|authorization)[A-Za-z0-9_.-]{0,20})(["']?\s*[:=]\s*["']?)([^\s"',;&}\]]{4,500})/gi;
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

// PEM private keys by scanning, not by one lazy regex (which is quadratic on many unterminated headers).
function redactPem(text) {
  const BEGIN = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----/g;
  const CAP = 32768;
  let out = "";
  let at = 0;
  for (let m; (m = BEGIN.exec(text));) {
    const from = m.index;
    if (from < at) continue;
    const endTag = text.indexOf("-----END ", m.index + m[0].length);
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

const skipMarked = (v) => v.startsWith("[REDACTED");

function scan(text) {
  let t = redactPem(text);
  for (const [type, re] of TOKEN_RULES) t = t.replace(re, MARK(type));
  t = t.replace(URL_CREDS, (_, scheme) => `${scheme}${MARK("url-credentials")}@`);
  t = t.replace(BEARER, (all, kind, v) => (v.startsWith("[REDACTED") || !(/[0-9]/.test(v) || v.length >= 24) ? all : `${kind} ${MARK("bearer")}`));
  t = t.replace(KEY_VALUE, (all, key, sep, v) => (skipMarked(v) || PLAIN_VALUES.test(v) ? all : `${key}${sep}${MARK("secret")}`));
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

// Redacts every string in a JSON-like value (tool result: content blocks and structuredContent). Binary payloads
// (image/audio "data") and mimeType are left alone. Fails closed: any problem yields an error result with the placeholder.
const MAX_DEPTH = 40;
function walk(v, depth, binary) {
  if (typeof v === "string") return binary ? v : redact(v);
  if (v === null || typeof v !== "object") return v;
  if (depth > MAX_DEPTH) throw new Error("too deep");
  if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1, false));
  const bin = (v.type === "image" || v.type === "audio");
  const out = {};
  for (const [k, x] of Object.entries(v)) out[k] = walk(x, depth + 1, (bin && k === "data") || k === "mimeType" || k === "type");
  return out;
}
export function redactResult(result) {
  try { return walk(result, 0, false); }
  catch { return { isError: true, content: [{ type: "text", text: PLACEHOLDER }] }; }
}
