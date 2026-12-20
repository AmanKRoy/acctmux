import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { expand, log, unknownKeys, shown } from "./util.mjs";

// Opt-in audit log: one JSON line per tools/call, appended to a file only the router's user can read.
//   "audit": { "file": "~/.local/state/acctmux/audit.jsonl", "maxBytes": 10485760, "keep": 5, "chain": false }
// Arguments are never written, only the HMAC-SHA256 of their canonical (sorted-key) JSON under a random key kept next
// to the log (<file>.key, mode 0600), so low-entropy arguments cannot be guessed from the log alone. With "chain" every
// line also carries "prev", the SHA-256 of the previous line's text, so a removed or edited line breaks the chain.
// "chain" needs a single writer: several routers appending to one file each see the others' lines, which is detected
// (the file changed under us) and re-read, but two writes at the same instant can still fork the chain.

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_KEEP = 5;
const MAX_PENDING = 1000;
const MAX_STRING = 128;
const MAX_DEPTH = 64;
const TAIL_BYTES = 65536;
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

export function checkAudit(a, bad) {
  if (a === undefined || a === null) return;
  if (!isObject(a)) { bad('"audit" must be an object like {"file": "~/.local/state/acctmux/audit.jsonl"}'); return; }
  unknownKeys(a, ["file", "maxBytes", "keep", "chain"], "audit: ", bad);
  if (typeof a.file !== "string" || !a.file) bad('"audit.file" is required (a file path)');
  if (a.maxBytes !== undefined && (!Number.isInteger(a.maxBytes) || a.maxBytes < 1024)) bad(`"audit.maxBytes" must be an integer of at least 1024, got ${shown(a.maxBytes)}`);
  if (a.keep !== undefined && (!Number.isInteger(a.keep) || a.keep < 1 || a.keep > 100)) bad(`"audit.keep" must be an integer from 1 to 100, got ${shown(a.keep)}`);
  if (a.chain !== undefined && typeof a.chain !== "boolean") bad('"audit.chain" must be true or false');
}

// JSON with object keys sorted at every level, so equal arguments always hash the same. Values nested deeper than
// MAX_DEPTH collapse to a fixed marker, so a hostile argument cannot overflow the stack.
export const TOO_DEEP = '"[too deep]"';
export function canonicalJson(v, depth = 0) {
  if (depth > MAX_DEPTH && v && typeof v === "object") return TOO_DEEP;
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === "function" ? "null" : canonicalJson(x, depth + 1))).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined && typeof v[k] !== "function").map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k], depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}
export const UNHASHABLE = "unhashable";
// Never throws: arguments that cannot be serialised hash as a fixed marker.
export function hashArgs(args, key) {
  let text;
  try { text = canonicalJson(args ?? {}); } catch { text = UNHASHABLE; }
  return crypto.createHmac("sha256", key).update(text).digest("hex");
}

// `rec` is filled in by the router at the places it makes a decision (rec.denied, rec.limited), never from message text,
// which an upstream could imitate.
export function outcomeOf(rec, result) {
  if (rec.limited) return "rate_limited";
  if (rec.denied) return "denied";
  return result?.isError ? "error" : "ok";
}

// O_NONBLOCK on every open of a file that could be swapped for a FIFO: such an open would otherwise wait for a writer
// or reader that never comes. The isFile checks then reject it.
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

const cap = (v) => (typeof v === "string" && v.length > MAX_STRING ? v.slice(0, MAX_STRING) : v);

// The hash key: 32 random bytes, created once with O_EXCL (never overwriting, never following a symlink) and reused
// while it is a private regular file of the right size. If it cannot be stored, a per-process key is used (hashes then
// differ between restarts) and one line is logged.
function loadKey(keyFile) {
  const own = () => crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const read = () => {
      let fd;
      try { fd = fs.openSync(keyFile, fs.constants.O_RDONLY | NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0)); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size !== 32 || (st.mode & 0o077)) return false;
        const b = Buffer.alloc(32);
        fs.readSync(fd, b, 0, 32, 0);
        return b;
      } finally { fs.closeSync(fd); }
    };
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
    // Written under a private temp name and published with link(), which never overwrites: concurrent routers cannot see a half-written key.
    const publish = (replace) => {
      const key = own(), tmp = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const fd = fs.openSync(tmp, flags, 0o600);
      try { fs.writeSync(fd, key); } finally { fs.closeSync(fd); }
      try {
        if (replace) fs.renameSync(tmp, keyFile);
        else fs.linkSync(tmp, keyFile);
      } finally { fs.rmSync(tmp, { force: true }); }
      return key;
    };
    let k = read();
    if (k) return k;
    if (k === false) { log("audit: replacing", keyFile, "(wrong size or readable by others); earlier argsHash values cannot be compared with new ones"); return publish(true); }
    try { return publish(false); }
    catch (e) { if (e.code !== "EEXIST") throw e; }
    k = read();
    return k || publish(true);
  } catch (e) {
    log("audit: cannot store the argument hash key", keyFile, "-", e.message, "(using a key for this run only)");
    return own();
  }
}

// Returns { record(entry), flush(), hash(args) }; with no config all are no-ops. Writes are queued and run off the call path.
const PREV_BYTES = Buffer.byteLength(`,"prev":"${"0".repeat(64)}"`);

export function createAudit(cfg, { now = () => new Date() } = {}) {
  if (!cfg) return { enabled: false, record() {}, flush: async () => {}, hash: () => "" };
  const file = path.resolve(expand(cfg.file));
  const maxBytes = cfg.maxBytes ?? DEFAULT_MAX_BYTES;
  const keep = cfg.keep ?? DEFAULT_KEEP;
  const chain = cfg.chain === true;
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0);
  const key = loadKey(`${file}.key`);
  let queue = Promise.resolve();
  let failed = false;
  let ready = false;
  let mine = null; // { ino, size } of the file as this process last left it; anything else means another writer or a rotation
  let prev = null;
  let pending = 0;
  let dropped = 0;
  let dropLogged = false;

  const fail = (e) => { if (!failed) log("audit: cannot write", file, "-", e.message, "(calls continue; further failures are not logged until a write works)"); failed = true; };

  async function lastLineHash(f) {
    let fh;
    try { fh = await fs.promises.open(f, fs.constants.O_RDONLY | NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0)); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new Error(`${f} is not a regular file`);
      const { size } = st;
      if (!size) return null;
      const len = Math.min(size, TAIL_BYTES), buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      const lines = buf.toString("utf8").split("\n").filter(Boolean);
      return lines.length ? sha256(lines[lines.length - 1]) : null;
    } finally { await fh.close(); }
  }
  // The chain continues from the live file, else from the newest rotated one, else starts at zeros.
  const chainHead = async () => (await lastLineHash(file)) ?? (await lastLineHash(`${file}.1`)) ?? "0".repeat(64);

  async function open() {
    if (!ready) await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const fh = await fs.promises.open(file, flags, 0o600);
    try {
      // Checked on every open, not just the first: a rotation or another process can put a different (loose, or non-regular) file at the path.
      const st = await fh.stat();
      if (!st.isFile()) throw new Error(`${file} is not a regular file`);
      // A pre-existing file may be loose: repair it rather than refuse, since refusing would silently lose the audit trail.
      if (st.mode & 0o077) { await fh.chmod(0o600); log("audit: tightened permissions of", file, "to 0600"); }
    } catch (e) { await fh.close(); throw e; }
    ready = true;
    return fh;
  }

  // Rotates only the file this call looked at: when the path already holds a different file, another router rotated first.
  async function rotate(ino) {
    const now = await fs.promises.stat(file).catch(() => null);
    if (!now || now.ino !== ino) return;
    await fs.promises.rm(`${file}.${keep}`, { force: true });
    for (let i = keep - 1; i >= 1; i--) await fs.promises.rename(`${file}.${i}`, `${file}.${i + 1}`).catch((e) => { if (e.code !== "ENOENT") throw e; });
    await fs.promises.rename(file, `${file}.1`).catch((e) => { if (e.code !== "ENOENT") throw e; }); // ENOENT: another router rotated meanwhile
  }

  // The line for an entry, shortened until it fits maxBytes on its own (with the newline and the chain field): 128 characters of
  // multibyte text are far more than 128 bytes, and a record bigger than the limit would otherwise be written whole into an empty file.
  const bytes = (len) => len + 1 + (chain ? PREV_BYTES : 0); // the chain field is added after this check
  function fit(entry) {
    let line = JSON.stringify(entry);
    if (bytes(Buffer.byteLength(line)) <= maxBytes) return line;
    for (const n of [32, 8, 0]) {
      const cut = Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, typeof v === "string" && k !== "t" ? Array.from(v).slice(0, n).join("") : v]));
      line = JSON.stringify({ ...cut, truncated: true });
      if (bytes(Buffer.byteLength(line)) <= maxBytes) return line;
    }
    return JSON.stringify({ t: entry.t, truncated: true, outcome: entry.outcome, argsHash: entry.argsHash });
  }

  async function write(entry) {
    let fh = await open();
    try {
      let st = await fh.stat(); // the real size, which other routers appending to the same file also move
      let line = fit(entry);
      if (st.size > 0 && st.size + bytes(Buffer.byteLength(line)) > maxBytes) {
        await fh.close(); fh = null;
        await rotate(st.ino);
        fh = await open();
        st = await fh.stat();
        mine = null;
      }
      if (chain) {
        if (!mine || mine.ino !== st.ino || mine.size !== st.size) prev = await chainHead();
        line = JSON.stringify({ ...JSON.parse(line), prev });
      }
      await fh.write(line + "\n");
      if (chain) prev = sha256(line);
      mine = { ino: st.ino, size: st.size + Buffer.byteLength(line) + 1 };
    } finally { if (fh) await fh.close(); }
    failed = false;
  }

  function enqueue(entry) {
    pending++;
    queue = queue.then(() => write(entry)).catch((err) => { ready = false; mine = null; fail(err); }).finally(() => { pending--; });
  }

  const hash = (args) => hashArgs(args, key);
  return {
    enabled: true,
    hash,
    // entry: { upstream, tool, exposed, requested, account, outcome, ms, args }; args are hashed here, never stored.
    // Strings are cut at 128 characters, so nothing a client sends can bloat a line.
    record({ args, ...e }) {
      if (pending >= MAX_PENDING) { // a stuck disk must not grow memory without bound
        dropped++;
        if (!dropLogged) { dropLogged = true; log("audit: write queue is full, dropping lines (a count is written when logging resumes)"); }
        return;
      }
      if (dropped) { enqueue({ t: now().toISOString(), dropped }); dropped = 0; dropLogged = false; }
      const entry = { t: now().toISOString() };
      for (const [k, v] of Object.entries(e)) entry[k] = cap(v);
      entry.argsHash = hash(args);
      enqueue(entry);
    },
    // Also writes a dropped-record count nobody has had a later record() to report, so a burst that ends full is still visible.
    async flush() {
      await queue;
      if (dropped) { enqueue({ t: now().toISOString(), dropped }); dropped = 0; dropLogged = false; }
      await queue;
    },
  };
}
