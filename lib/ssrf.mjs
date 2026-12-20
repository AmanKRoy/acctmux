// SSRF guard for outbound http(s): validates every address a name resolves to, pins the connection to what was
// validated, and re-validates each redirect hop. Used by the pool usage lookups (lib/pool.mjs); the router makes no other outbound requests. The idea (resolve, check
// every address, re-check redirects) follows unla's guard; the code here is written fresh.
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

export class SsrfError extends Error {
  constructor(message) { super(message); this.name = "SsrfError"; }
}

// Address -> 16 or 4 bytes. Returns null for anything that is not an IP literal.
function bytes(ip) {
  const s = String(ip).trim().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (net.isIPv4(s)) return s.split(".").map(Number);
  if (!net.isIPv6(s)) return null;
  let head = s, tail = "";
  const cut = s.indexOf("::");
  if (cut >= 0) { head = s.slice(0, cut); tail = s.slice(cut + 2); }
  const groups = (part) => {
    const out = [];
    for (const g of part ? part.split(":") : []) {
      if (g.includes(".")) { const v = g.split(".").map(Number); out.push((v[0] << 8) | v[1], (v[2] << 8) | v[3]); }
      else out.push(parseInt(g, 16));
    }
    return out;
  };
  const h = groups(head), t = groups(tail);
  const mid = cut >= 0 ? Array(8 - h.length - t.length).fill(0) : [];
  return [...h, ...mid, ...t].flatMap((g) => [g >> 8, g & 255]);
}

const inNet = (b, prefix, bits) => {
  let n = bits;
  for (let i = 0; n > 0; i++, n -= 8) {
    const mask = n >= 8 ? 255 : (255 << (8 - n)) & 255;
    if ((b[i] & mask) !== (prefix[i] & mask)) return false;
  }
  return true;
};
// Never reachable, even with allowPrivate: cloud metadata, unspecified, multicast, reserved/broadcast.
const V4_NEVER = [[[169, 254, 0, 0], 16], [[100, 100, 100, 200], 32], [[0, 0, 0, 0], 8], [[224, 0, 0, 0], 4], [[240, 0, 0, 0], 4]]; // 100.100.100.200: Alibaba Cloud metadata (inside CGNAT)
const isMetadataV4 = (b) => b[0] === 169 || (b[0] === 100 && b[1] === 100 && b[2] === 100 && b[3] === 200);
const V4_PRIVATE = [[[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[172, 16, 0, 0], 12], [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24], [[192, 88, 99, 0], 24], [[192, 168, 0, 0], 16], [[198, 18, 0, 0], 15], [[198, 51, 100, 0], 24], [[203, 0, 113, 0], 24],
  [[192, 31, 196, 0], 24], [[192, 52, 193, 0], 24], [[192, 175, 48, 0], 24]]; // last three: AS112 and AMT anycast, not for the public internet

// Returns null when the address is public, else a short reason. `never` marks classes allowPrivate cannot unlock.
export function classify(ip) {
  const b = bytes(ip);
  if (!b) return { reason: "not an IP address", never: true };
  if (b.length === 4) {
    if (V4_NEVER.some(([p, n]) => inNet(b, p, n))) return { reason: isMetadataV4(b) ? "link-local or metadata address" : "unspecified, multicast or reserved address", never: true };
    if (V4_PRIVATE.some(([p, n]) => inNet(b, p, n))) return { reason: "private, loopback or shared (CGNAT) address", never: false };
    return null;
  }
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return classify(b.slice(12).join(".")); // ::ffff:a.b.c.d, any spelling
  if (zero(0, 15) && b[15] === 1) return { reason: "IPv6 loopback", never: false };
  if (zero(0, 12)) return { reason: "unspecified or IPv4-compatible IPv6 address", never: true };
  const v4of = (from) => classify(b.slice(from, from + 4).join("."));
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4of(12); // NAT64 64:ff9b::/96
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) {
    // 64:ff9b:1::/48 (RFC 8215): the IPv4 address sits where the operator's prefix length puts it (RFC 6052 layouts for /48, /56, /64, /96).
    // Any layout that reads as a metadata address makes the whole address never-allowed; other readings stay "local-use".
    const layouts = [[6, 7, 9, 10], [7, 9, 10, 11], [9, 10, 11, 12], [12, 13, 14, 15]];
    if (layouts.some((l) => { const v = l.map((i) => b[i]); return classify(v.join("."))?.never && isMetadataV4(v); })) return { reason: "local-use NAT64 address carrying a cloud metadata address", never: true };
    return { reason: "local-use NAT64 address", never: false };
  }
  if (zero(0, 8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0) return v4of(12); // SIIT ::ffff:0:a.b.c.d
  // Embedded IPv4 (6to4 2002::/16: bits 16-47; ISATAP ::5efe:a.b.c.d; Teredo 2001::/32: server v4 in bits 32-63, client v4
  // stored inverted in the last 32). It is combined with the outer address below, never allowed to override it.
  let emb = null;
  if (b[0] === 0x20 && b[1] === 0x02) emb = v4of(2);
  if (!emb && (b[8] === 0x00 || b[8] === 0x02) && b[9] === 0x00 && b[10] === 0x5e && b[11] === 0xfe) emb = v4of(12);
  if (!emb && b[0] === 0x20 && b[1] === 0x01 && b[2] === 0 && b[3] === 0) emb = v4of(4) ?? classify(b.slice(12).map((x) => x ^ 0xff).join("."));
  const out = outer(b);
  // The strongest restriction wins: an unconditional block on either part cannot be lifted by the other being merely private.
  if (emb?.never) return emb;
  if (out?.never) return out;
  return emb ?? out;
}

// Classes of the IPv6 address itself, ignoring any IPv4 address embedded in it.
function outer(b) {
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (b[0] === 0x01 && zero(1, 8)) return { reason: "IPv6 discard-only address", never: false }; // 100::/64
  if (b[0] === 0x20 && b[1] === 0x01 && (b[2] & 0xfe) === 0) return { reason: "IETF protocol assignment address (2001::/23)", never: false };
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && (b[3] & 0xf0) === 0x20) return { reason: "ORCHIDv2 address", never: false };
  if (b[0] === 0x3f && b[1] === 0xff && (b[2] & 0xf0) === 0) return { reason: "documentation address", never: false }; // 3fff::/20
  if (b[0] === 0xff) return { reason: "multicast address", never: true };
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return { reason: "IPv6 link-local address", never: true };
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return { reason: "IPv6 site-local address", never: false };
  if ((b[0] & 0xfe) === 0xfc) {
    const metadata = b[0] === 0xfd && b[1] === 0 && b[2] === 0x0e && b[3] === 0xc2; // fd00:ec2::/32, AWS IPv6 metadata
    return { reason: metadata ? "cloud metadata address" : "IPv6 unique-local address", never: metadata };
  }
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return { reason: "documentation address", never: false };
  return null;
}

const norm = (h) => String(h).trim().toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
const defaultResolve = (host) => dns.lookup(host, { all: true });

function judge(host, address, { allowPrivate, allowHosts }) {
  const c = classify(address);
  if (!c) return;
  if (c.never) throw new SsrfError(`${host}: ${c.reason} (${address}) is never allowed`);
  const allowed = new Set((allowHosts ?? []).map(norm));
  if (allowPrivate || allowed.has(norm(host)) || allowed.has(norm(address))) return;
  throw new SsrfError(`${host}: ${c.reason} (${address}) is blocked; allow it with allowHosts or allowPrivate`);
}

// Validates a URL and returns { url, host, addresses }. Throws SsrfError unless the scheme is http(s), there are no
// credentials in the URL, and EVERY address the host resolves to is allowed. `resolve` is injectable for tests.
export async function checkUrl(input, opts = {}) {
  let url;
  try { url = new URL(input); } catch { throw new SsrfError("not a valid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new SsrfError(`scheme ${url.protocol} is not allowed; use http or https`);
  if (url.username || url.password) throw new SsrfError("credentials in the URL are not allowed; use a header");
  const host = norm(url.hostname);
  if (!host) throw new SsrfError("URL has no host");
  const addresses = bytes(host) ? [host] : (await (opts.resolve ?? defaultResolve)(host)).map((r) => (typeof r === "string" ? r : r.address));
  if (!addresses.length) throw new SsrfError(`${host}: no address`);
  for (const a of addresses) judge(host, a, opts);
  return { url, host, addresses };
}

// `lookup` function for http.request / net.connect: the address that is dialled is the address that was checked, so a
// name that changes its answer between the check and the connect (DNS rebinding) cannot slip through.
export function guardedLookup(opts = {}) {
  return (hostname, options, cb) => {
    if (typeof options === "function") { cb = options; options = {}; }
    if (typeof options === "number") options = { family: options };
    let called = false;
    const done = (...args) => { if (!called) { called = true; cb(...args); } };
    const host = norm(hostname);
    const want = { 4: 4, 6: 6, IPv4: 4, IPv6: 6 }[options?.family] ?? 0;
    Promise.resolve(bytes(host) ? [{ address: host, family: net.isIPv6(host) ? 6 : 4 }] : (opts.resolve ?? defaultResolve)(host)).then((list) => {
      let result;
      try {
        if (!list.length) throw new SsrfError(`${host}: no address`);
        for (const r of list) judge(host, r.address, opts); // every address, whatever family was asked for
        const out = list.map((r) => ({ address: r.address, family: r.family ?? (net.isIPv6(r.address) ? 6 : 4) })).filter((r) => !want || r.family === want);
        if (!out.length) throw new SsrfError(`${host}: no IPv${want} address`);
        result = out;
      } catch (e) { done(e); return; }
      if (options?.all) done(null, result); else done(null, result[0].address, result[0].family);
    }, (e) => done(e));
  };
}

// Headers that may follow a redirect to another origin. Everything else (Authorization, Cookie, API keys, custom headers)
// is dropped there. Host, Connection, Transfer-Encoding and Content-Length are never forwarded: the request line decides them.
const CROSS_ORIGIN_KEEP = new Set(["accept", "accept-encoding", "accept-language", "cache-control", "content-type", "pragma", "user-agent"]);
const NEVER_FORWARD = ["host", "connection", "transfer-encoding", "content-length", "keep-alive", "upgrade", "te", "trailer", "proxy-connection"];

// Settles with `p`, or rejects as soon as `signal` aborts (the pending `p` is left to finish on its own, unobserved).
function abortable(p, signal) {
  p.catch(() => {});
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

// Minimal guarded fetch over node:http(s); it never uses a proxy (HTTP_PROXY and friends are ignored), because a proxy would
// do its own DNS and bypass the checks. Every hop goes through checkUrl and a guarded lookup; redirects are followed by hand
// (default 5); the whole call, redirects and body included, stops at `deadlineMs` (default 30 s) or when `init.signal` aborts.
export async function safeFetch(input, init = {}, opts = {}) {
  // A plain timer, not AbortSignal.timeout: that one is unref'd, so a CLI (connect) whose only pending work is a stalled
  // resolver would exit with the call unsettled instead of failing at the deadline (seen on Node 22).
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")), opts.deadlineMs ?? 30000);
  try { return await fetchHops(input, init, opts, AbortSignal.any([deadline.signal, ...(init.signal ? [init.signal] : [])])); }
  finally { clearTimeout(timer); }
}

async function fetchHops(input, init, opts, signal) {
  const max = opts.maxRedirects ?? 5;
  const limit = opts.maxBytes ?? 8 * 1024 * 1024;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  let headers = Object.fromEntries([...new Headers(init.headers ?? {})].filter(([k]) => !NEVER_FORWARD.includes(k)));
  let target = input;
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    const { url } = await abortable(checkUrl(target, opts), signal); // a stalled resolver must not outlive the deadline
    const res = await new Promise((resolve, reject) => {
      const req = (url.protocol === "https:" ? https : http).request(url, {
        method, headers, lookup: guardedLookup(opts), timeout: opts.timeoutMs ?? 15000, agent: false, signal,
      }, resolve);
      req.on("timeout", () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      req.end(body);
    });
    const loc = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc) {
      res.destroy();
      if (hop >= max) throw new SsrfError(`stopped after ${max} redirects`);
      let next;
      try { next = new URL(loc, url); } catch { throw new SsrfError("invalid redirect Location"); }
      // Fetch spec: 303 (any method but HEAD) and 301/302 with POST turn into a body-less GET. Any other redirect keeps the
      // method and body, so it is refused when it would carry the body to another origin.
      const toGet = res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === "POST");
      if (next.origin !== url.origin) {
        if (!toGet && body !== undefined && body !== null) throw new SsrfError(`refusing to resend the request body to another origin (${next.origin})`);
        headers = Object.fromEntries(Object.entries(headers).filter(([k]) => CROSS_ORIGIN_KEEP.has(k)));
      }
      if (toGet) {
        method = method === "HEAD" ? "HEAD" : "GET"; body = undefined;
        delete headers["content-type"];
      }
      target = next.href;
      continue;
    }
    const chunks = [];
    let size = 0;
    for await (const c of res) {
      size += c.length;
      if (size > limit) { res.destroy(); throw new SsrfError(`response larger than ${limit} bytes`); }
      chunks.push(c);
    }
    return { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), url: url.href };
  }
}
