import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { redact, settings as redactSettings } from "./redact.mjs";

// A failure is cached for failTtlMs, then for twice as long after each further failure in a row, up to this cap.
export const MAX_BACKOFF_MS = 600000;
export const backoffMs = (ttl, n) => Math.min(ttl * 2 ** (Math.max(1, n ?? 1) - 1), Math.max(ttl, MAX_BACKOFF_MS));

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
export let PKG = { name: "acctmux", version: "unknown" };
try { PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")); } catch { /* copied without package.json */ }
export const ownSdk = () => {
  try { createRequire(path.join(ROOT, "package.json")).resolve("@modelcontextprotocol/server"); return true; } catch { return false; }
};

export const envVar = (n) => process.env[`ACCTMUX_${n}`];

// Single-quotes a string for a POSIX shell.
export const shq = (p) => `'${String(p).replace(/'/g, `'\\''`)}'`;

export const expand = (p) => (typeof p === "string" ? p.replace(/^~(?=$|\/)/, os.homedir()) : p);

// Account names end up in file paths and in "{account}" templates (often inside sh -c), so they are restricted.
export const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// True when group or others can read the file (it may hold tokens).
export const readableByOthers = (file) => { try { return (fs.statSync(file).mode & 0o044) !== 0; } catch { return false; } };

// Reads a secret file (token) through one descriptor that is checked and read, so the file cannot change in between.
// O_NONBLOCK so a FIFO cannot hang the open until a writer shows up; the isFile check then rejects it. A symlink is
// followed (the target is what gets checked). Throws an Error whose message names the problem, or whose code is the errno.
// `loose: true` skips the owner and mode refusals (a caller that only warns about loose modes); it still opens without
// blocking and refuses anything but a regular file.
export const MAX_SECRET_FILE = 64 * 1024;
// setTimeout fires at once for a delay above 2^31-1 ms, so a configured duration larger than this would behave as "now".
export const MAX_TIMER_MS = 2 ** 31 - 1;
export function readSecretFile(file, { loose = false } = {}) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    if (!loose && st.mode & 0o077) throw new Error(`${file} is readable by others; run chmod 600 ${file}`);
    if (!loose && typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file} is not owned by the user running the router`);
    if (st.size > MAX_SECRET_FILE) throw new Error(`${file} is larger than ${MAX_SECRET_FILE} bytes`);
    return fs.readFileSync(fd, "utf8").trim();
  } finally { fs.closeSync(fd); }
}

// Log lines are scrubbed of secrets (config "redact", default on). Each argument is capped first, so a huge line
// costs little, and a non-string is rendered with util.inspect so what it holds is scrubbed too.
export const LOG_ARG_CAP = 64 * 1024;
const logArg = (x) => {
  const s = typeof x === "string" ? x : inspect(x, { depth: 4, maxArrayLength: 100, maxStringLength: LOG_ARG_CAP, breakLength: Infinity });
  return redact(s.length > LOG_ARG_CAP ? `${s.slice(0, LOG_ARG_CAP)} [truncated]` : s);
};
export const log = (...a) => console.error(new Date().toISOString(), ...(redactSettings.logs ? a.map(logArg) : a));

export class AuthError extends Error {}
export class ConfigError extends Error {}

const editDistance = (a, b) => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
};

// Reports each key of obj that is not in allowed (keys starting with "_", "//" or "$" are free for comments and
// "$schema"), with a "did you mean" hint when a known key is close. A misspelled key must not be silently ignored.
export function unknownKeys(obj, allowed, at, report) {
  for (const k of Object.keys(obj)) {
    if (allowed.includes(k) || /^(_|\/\/|\$)/.test(k)) continue;
    const near = allowed.map((x) => [x, editDistance(k.toLowerCase(), x.toLowerCase())]).sort((p, q) => p[1] - q[1])[0];
    const hint = near && near[1] <= Math.max(2, Math.floor(near[0].length / 4)) ? ` (did you mean "${near[0]}"?)` : "";
    report(`${at}unknown key ${JSON.stringify(k)}${hint}`);
  }
}

// Last n UTF-16 units of a string without starting in the middle of a surrogate pair.
// Like tailText, but a cut tail starts after its first whitespace, so it never opens with the rest of a token whose start was cut off.
export const tailWords = (str, n) => {
  if (str.length <= n) return str;
  const t = tailText(str, n);
  const i = t.search(/\s/);
  return i === -1 ? "" : t.slice(i);
};

export const tailText = (str, n) => {
  const t = str.length > n ? str.slice(-n) : str;
  const c = t.charCodeAt(0);
  return c >= 0xdc00 && c <= 0xdfff ? t.slice(1) : t;
};

// How a rejected config value is named in an error: numbers, booleans and null as they are, anything else (a string, array or object that
// may be a credential put in the wrong field) by its type only (a credential field shows nothing but the type, numbers too), so validation errors and reload logs never carry the value.
export const shown = (v, credential = false) => (!credential && (v === null || typeof v === "number" || typeof v === "boolean") ? JSON.stringify(v) : v === undefined ? "nothing" : Array.isArray(v) ? "an array" : typeof v === "object" ? "an object" : `a ${typeof v}`);

export const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const printable = (v) => JSON.stringify(String(v).slice(0, 120));
const toolWarned = new Set();

// One malformed tool must not break tools/list for every upstream. A tool without a usable name or input schema is
// dropped; a bad outputSchema or description is removed and the tool kept. Each problem is logged once per process.
export function sanitizeTools(upstream, tools, warn = log) {
  if (!Array.isArray(tools)) { warn("warning: upstream", upstream, "returned a tools/list without a tools array; offering no tools"); return []; }
  const out = [];
  const seen = new Set();
  for (const t of tools) {
    const name = isObject(t) && typeof t.name === "string" && t.name ? t.name : null;
    const s = isObject(t) ? t.inputSchema : undefined;
    let drop = null;
    if (!name) drop = "has no name";
    else if (/[\s\p{Cc}]/u.test(name)) drop = "has whitespace or control characters in its name";
    else if (seen.has(name)) drop = "is listed twice (the first one is kept)";
    else if (s !== undefined && !(isObject(s) && (s.type === undefined || s.type === "object"))) drop = "has an inputSchema that is not an object schema";
    else if (s?.properties !== undefined && !isObject(s.properties)) drop = "has inputSchema.properties that is not an object";
    else if (s?.required !== undefined && !(Array.isArray(s.required) && s.required.every((k) => typeof k === "string"))) drop = "has inputSchema.required that is not a list of names";
    const fix = [];
    if (!drop && t.outputSchema !== undefined && !isObject(t.outputSchema)) fix.push("outputSchema");
    if (!drop && t.description !== undefined && typeof t.description !== "string") fix.push("description");
    const key = `${upstream}\0${printable(name)}\0${drop ?? fix.join()}`;
    if ((drop || fix.length) && !toolWarned.has(key) && toolWarned.size < 1000) {
      toolWarned.add(key);
      warn("warning: upstream", upstream, "tool", name ? printable(name) : "(unnamed)", drop ? `${drop}; it is not offered` : `has a malformed ${fix.join(" and ")}; offered without it`);
    }
    if (drop) continue;
    seen.add(name);
    if (!fix.length) { out.push(t); continue; }
    const kept = { ...t };
    for (const k of fix) delete kept[k];
    out.push(kept);
  }
  return out;
}

export function stripAlwaysLoad(tool) {
  if (!tool._meta || !("anthropic/alwaysLoad" in tool._meta)) return tool;
  const meta = { ...tool._meta };
  delete meta["anthropic/alwaysLoad"];
  const out = { ...tool };
  if (Object.keys(meta).length) out._meta = meta; else delete out._meta;
  return out;
}
