import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { expand, log, unknownKeys } from "./util.mjs";

// Opt-in audit log: one JSON line per tools/call, appended to a file only the router's user can read.
//   "audit": { "file": "~/.local/state/acctmux/audit.jsonl", "maxBytes": 10485760, "keep": 5, "chain": false }
// Arguments are never written, only the SHA-256 of their canonical (sorted-key) JSON. With "chain" every line also
// carries "prev", the SHA-256 of the previous line's text, so a removed or edited line breaks the chain.

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 5;
const MAX_PENDING = 1000;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function checkAudit(a, bad) {
  if (a === undefined || a === null) return;
  if (!isObject(a)) { bad('"audit" must be an object like {"file": "~/.local/state/acctmux/audit.jsonl"}'); return; }
  unknownKeys(a, ["file", "maxBytes", "keep", "chain"], "audit: ", bad);
  if (typeof a.file !== "string" || !a.file) bad('"audit.file" is required (a file path)');
  if (a.maxBytes !== undefined && (!Number.isInteger(a.maxBytes) || a.maxBytes < 1024)) bad(`"audit.maxBytes" must be an integer of at least 1024, got ${JSON.stringify(a.maxBytes)}`);
  if (a.keep !== undefined && (!Number.isInteger(a.keep) || a.keep < 1 || a.keep > 100)) bad(`"audit.keep" must be an integer from 1 to 100, got ${JSON.stringify(a.keep)}`);
  if (a.chain !== undefined && typeof a.chain !== "boolean") bad('"audit.chain" must be true or false');
}

// JSON with object keys sorted at every level, so equal arguments always hash the same.
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === "function" ? "null" : canonicalJson(x))).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined && typeof v[k] !== "function").map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
export const hashArgs = (args) => sha256(canonicalJson(args ?? {}));

// Router-made refusals for policy denials carry this text (see allowed() users in surface.mjs and pool.mjs).
const DENIED = /^Tool ".*" is not permitted for (account|pool) /;

export function outcomeOf(rec, result) {
  if (rec.limited) return "rate_limited";
  if (!result?.isError) return "ok";
  return DENIED.test(result.content?.find((c) => c.type === "text")?.text ?? "") ? "denied" : "error";
}

// Returns { record(entry), flush() }; with no config both are no-ops. Writes are queued and run off the call path.
export function createAudit(cfg, { now = () => new Date() } = {}) {
  if (!cfg) return { enabled: false, record() {}, flush: async () => {} };
  const file = path.resolve(expand(cfg.file));
  const maxBytes = cfg.maxBytes ?? DEFAULT_MAX_BYTES;
  const keep = cfg.keep ?? DEFAULT_KEEP;
  const chain = cfg.chain === true;
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW ?? 0);
  let queue = Promise.resolve();
  let failed = false;
  let size = null;
  let prev = null;
  let pending = 0;

  const fail = (e) => { if (!failed) log("audit: cannot write", file, "-", e.message, "(calls continue; further failures are not logged until a write works)"); failed = true; };

  async function init() {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const fh = await fs.promises.open(file, flags, 0o600);
    try {
      // A pre-existing file may be loose: repair it rather than refuse, since refusing would silently lose the audit trail.
      const st = await fh.stat();
      if (st.mode & 0o077) { await fh.chmod(0o600); log("audit: tightened permissions of", file, "to 0600"); }
      size = st.size;
    } finally { await fh.close(); }
    if (chain) prev = (await lastLineHash()) ?? "0".repeat(64);
  }

  async function lastLineHash() {
    if (!size) return null;
    const fh = await fs.promises.open(file, "r");
    try {
      const len = Math.min(size, 65536), buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n").filter(Boolean);
      return lines.length ? sha256(lines[lines.length - 1]) : null;
    } finally { await fh.close(); }
  }

  async function rotate() {
    await fs.promises.rm(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) await fs.promises.rename(`${file}.${i}`, `${file}.${i + 1}`).catch((e) => { if (e.code !== "ENOENT") throw e; });
    await fs.promises.rename(file, `${file}.1`);
    size = 0;
  }

  async function write(entry) {
    if (size === null) await init();
    const line = JSON.stringify(chain ? { ...entry, prev } : entry);
    const bytes = Buffer.byteLength(line) + 1;
    if (size > 0 && size + bytes > maxBytes) await rotate();
    const fh = await fs.promises.open(file, flags, 0o600);
    try { await fh.write(line + "\n"); } finally { await fh.close(); }
    size += bytes;
    if (chain) prev = sha256(line);
    failed = false;
  }

  return {
    enabled: true,
    // entry: { upstream, tool, exposed, requested, account, outcome, ms, args }; args are hashed here, never stored.
    record({ args, ...e }) {
      if (pending >= MAX_PENDING) return; // a stuck disk must not grow memory without bound
      const entry = { t: now().toISOString(), ...e, argsHash: hashArgs(args) };
      pending++;
      queue = queue.then(() => write(entry)).catch((err) => { size = null; fail(err); }).finally(() => { pending--; });
    },
    flush: () => queue,
  };
}
