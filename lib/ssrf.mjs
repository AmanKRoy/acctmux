// SSRF guard for outbound http(s): validates every address a name resolves to, pins the connection to what was
// validated, and re-validates each redirect hop. Standalone: nothing in the router calls it yet. The idea (resolve, check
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

const v4 = (b, prefix, bits) => {
  let n = bits;
  for (let i = 0; n > 0; i++, n -= 8) {
    const mask = n >= 8 ? 255 : (255 << (8 - n)) & 255;
    if ((b[i] & mask) !== (prefix[i] & mask)) return false;
  }
  return true;
};
// Never reachable, even with allowPrivate: cloud metadata, unspecified, multicast, reserved/broadcast.
const V4_NEVER = [[[169, 254, 0, 0], 16], [[0, 0, 0, 0], 8], [[224, 0, 0, 0], 4], [[240, 0, 0, 0], 4]];
const V4_PRIVATE = [[[10, 0, 0, 0], 8], [[100, 64, 0, 0], 10], [[127, 0, 0, 0], 8], [[172, 16, 0, 0], 12], [[192, 0, 0, 0], 24],
  [[192, 0, 2, 0], 24], [[192, 88, 99, 0], 24], [[192, 168, 0, 0], 16], [[198, 18, 0, 0], 15], [[198, 51, 100, 0], 24], [[203, 0, 113, 0], 24]];

// Returns null when the address is public, else a short reason. `never` marks classes allowPrivate cannot unlock.
export function classify(ip) {
  const b = bytes(ip);
  if (!b) return { reason: "not an IP address", never: true };
  if (b.length === 4) {
    if (V4_NEVER.some(([p, n]) => v4(b, p, n))) return { reason: b[0] === 169 ? "link-local or metadata address" : "unspecified, multicast or reserved address", never: true };
    if (V4_PRIVATE.some(([p, n]) => v4(b, p, n))) return { reason: "private, loopback or shared (CGNAT) address", never: false };
    return null;
  }
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return classify(b.slice(12).join(".")); // ::ffff:a.b.c.d, any spelling
  if (zero(0, 15) && b[15] === 1) return { reason: "IPv6 loopback", never: false };
  if (zero(0, 12)) return { reason: "unspecified or IPv4-compatible IPv6 address", never: true };
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return classify(b.slice(12).join(".")); // NAT64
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
    const host = norm(hostname);
    Promise.resolve(bytes(host) ? [{ address: host, family: net.isIPv6(host) ? 6 : 4 }] : (opts.resolve ?? defaultResolve)(host))
      .then((list) => {
        if (!list.length) throw new SsrfError(`${host}: no address`);
        for (const r of list) judge(host, r.address, opts);
        const out = list.map((r) => ({ address: r.address, family: r.family ?? (net.isIPv6(r.address) ? 6 : 4) }));
        if (options?.all) cb(null, out); else cb(null, out[0].address, out[0].family);
      })
      .catch((e) => cb(e));
  };
}

const CROSS_ORIGIN_STRIP = ["authorization", "cookie", "proxy-authorization"];

// Minimal guarded fetch: every hop goes through checkUrl and a guarded lookup; redirects are followed by hand (max
// `maxRedirects`, default 5); Authorization, Cookie and Proxy-Authorization are dropped when a redirect leaves the origin.
export async function safeFetch(input, init = {}, opts = {}) {
  const max = opts.maxRedirects ?? 5;
  const limit = opts.maxBytes ?? 8 * 1024 * 1024;
  let method = (init.method ?? "GET").toUpperCase();
  let body = init.body;
  let headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  let target = input;
  for (let hop = 0; ; hop++) {
    const { url } = await checkUrl(target, opts);
    const res = await new Promise((resolve, reject) => {
      const req = (url.protocol === "https:" ? https : http).request(url, {
        method, headers, lookup: guardedLookup(opts), timeout: opts.timeoutMs ?? 15000, agent: false,
      }, resolve);
      req.on("timeout", () => req.destroy(new Error("request timed out")));
      req.on("error", reject);
      req.end(body);
    });
    const loc = res.headers.location;
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && loc) {
      res.resume();
      if (hop >= max) throw new SsrfError(`stopped after ${max} redirects`);
      const next = new URL(loc, url);
      if (next.origin !== url.origin) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !CROSS_ORIGIN_STRIP.includes(k)));
      if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method === "POST")) {
        method = method === "HEAD" ? "HEAD" : "GET"; body = undefined;
        delete headers["content-type"]; delete headers["content-length"];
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
