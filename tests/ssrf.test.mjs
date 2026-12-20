import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { classify, checkUrl, guardedLookup, safeFetch, SsrfError } from "../lib/ssrf.mjs";

const stub = (map) => async (h) => (map[h] ?? []).map((a) => ({ address: a, family: a.includes(":") ? 6 : 4 }));
const rejects = (p, re) => assert.rejects(p, (e) => e instanceof SsrfError && (!re || re.test(e.message)));

test("classify blocks every internal range, in every spelling", () => {
  const blocked = [
    "127.0.0.1", "127.255.0.9", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "100.64.0.1", "100.127.255.255",
    "169.254.169.254", "169.254.0.1", "0.0.0.0", "0.1.2.3", "224.0.0.1", "239.255.255.250", "255.255.255.255", "240.0.0.1",
    "198.18.0.1", "192.0.0.8", "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "0:0:0:0:0:ffff:a00:1", "::ffff:169.254.169.254",
    "fc00::1", "fd12:3456::1", "fd00:ec2::254", "fe80::1", "febf::1", "ff02::1", "64:ff9b::7f00:1", "::127.0.0.1", "2001:db8::1", "[::1]",
  ];
  for (const ip of blocked) assert.ok(classify(ip), `${ip} should be blocked`);
  const open = ["8.8.8.8", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "169.253.1.1", "93.184.216.34", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2a00:1450:4001::200e"];
  for (const ip of open) assert.equal(classify(ip), null, `${ip} should be allowed`);
});

test("checkUrl: schemes, credentials, literals and numeric host tricks", async () => {
  await rejects(checkUrl("file:///etc/passwd"), /scheme/);
  await rejects(checkUrl("gopher://example.com/"), /scheme/);
  await rejects(checkUrl("ftp://example.com/"), /scheme/);
  await rejects(checkUrl("not a url"), /valid URL/);
  await rejects(checkUrl("http://user:pw@example.com/", { resolve: stub({ "example.com": ["8.8.8.8"] }) }), /credentials/);
  for (const u of ["http://127.0.0.1/", "http://[::1]:8080/", "http://2130706433/", "http://0x7f.1/", "http://017700000001/", "http://127.1/", "http://[::ffff:7f00:1]/", "http://169.254.169.254/latest/meta-data/", "http://[fd00:ec2::254]/"]) {
    await rejects(checkUrl(u, { resolve: async () => { throw new Error("must not resolve a literal"); } }), undefined);
  }
  const ok = await checkUrl("https://example.com:8443/x", { resolve: stub({ "example.com": ["93.184.216.34"] }) });
  assert.deepEqual(ok.addresses, ["93.184.216.34"]);
});

test("checkUrl: ANY resolved address that is internal rejects the host", async () => {
  const resolve = stub({ "mixed.test": ["8.8.8.8", "10.0.0.5"], "empty.test": [], "v6.test": ["2606:4700::1111", "::ffff:127.0.0.1"], "meta.test": ["169.254.169.254"] });
  await rejects(checkUrl("http://mixed.test/", { resolve }), /private/);
  await rejects(checkUrl("http://v6.test/", { resolve }), /private/);
  await rejects(checkUrl("http://empty.test/", { resolve }), /no address/);
  await rejects(checkUrl("http://meta.test/", { resolve }), /never allowed/);
});

test("allowHosts / allowPrivate unlock private ranges but never metadata", async () => {
  const resolve = stub({ "intranet.test": ["10.0.0.5"], "meta.test": ["169.254.169.254"], "other.test": ["10.0.0.6"] });
  assert.ok(await checkUrl("http://intranet.test/", { resolve, allowHosts: ["Intranet.test"] }));
  await rejects(checkUrl("http://other.test/", { resolve, allowHosts: ["intranet.test"] }), /blocked/);
  assert.ok(await checkUrl("http://other.test/", { resolve, allowPrivate: true }));
  assert.ok(await checkUrl("http://127.0.0.1/", { allowHosts: ["127.0.0.1"] }));
  await rejects(checkUrl("http://meta.test/", { resolve, allowPrivate: true, allowHosts: ["meta.test"] }), /never allowed/);
  await rejects(checkUrl("http://169.254.169.254/", { allowPrivate: true }), /never allowed/);
  await rejects(checkUrl("http://[fd00:ec2::254]/", { allowPrivate: true }), /never allowed/);
});

test("guardedLookup validates at connect time (rebinding: second answer is internal)", async () => {
  let n = 0;
  const lookup = guardedLookup({ resolve: async () => [{ address: n++ ? "127.0.0.1" : "8.8.8.8", family: 4 }] });
  const call = (opts) => new Promise((res) => lookup("rebind.test", opts, (...a) => res(a)));
  const first = await call({ all: true });
  assert.equal(first[0], null);
  assert.deepEqual(first[1], [{ address: "8.8.8.8", family: 4 }]);
  const second = await call({});
  assert.ok(second[0] instanceof SsrfError);
  const single = await new Promise((res) => guardedLookup({ resolve: stub({ "a.test": ["8.8.4.4"] }) })("a.test", {}, (...a) => res(a)));
  assert.deepEqual(single, [null, "8.8.4.4", 4]);
});

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, "127.0.0.1", () => resolve({ s, port: s.address().port }));
  });
}
const closeAll = (...ss) => Promise.all(ss.map((x) => new Promise((r) => { x.closeAllConnections(); x.close(r); })));

test("safeFetch: redirect to a blocked target is refused, to another origin drops credentials", async () => {
  const seen = [];
  const b = await listen((req, res) => { seen.push({ port: "b", auth: req.headers.authorization, cookie: req.headers.cookie }); res.end("b"); });
  const a = await listen((req, res) => {
    seen.push({ port: "a", auth: req.headers.authorization });
    if (req.url === "/same") { res.writeHead(302, { Location: "/ok" }).end(); return; }
    if (req.url === "/cross") { res.writeHead(302, { Location: `http://127.0.0.1:${b.port}/` }).end(); return; }
    if (req.url === "/meta") { res.writeHead(302, { Location: "http://169.254.169.254/latest" }).end(); return; }
    if (req.url === "/loop") { res.writeHead(302, { Location: "/loop" }).end(); return; }
    res.end("a");
  });
  try {
    const headers = { Authorization: "Bearer SECRET", Cookie: "s=1" };
    const base = `http://127.0.0.1:${a.port}`;
    // Not allowed at all: the first hop is loopback.
    await rejects(safeFetch(`${base}/ok`, { headers }), /blocked/);
    assert.deepEqual(seen, []);
    // Allowed origin A only: a redirect to B (same IP, other port) is allowed by host, so use allowHosts per address and check headers.
    const opts = { allowHosts: ["127.0.0.1"] };
    const same = await safeFetch(`${base}/same`, { headers }, opts);
    assert.equal(same.status, 200);
    assert.equal(seen.at(-1).auth, "Bearer SECRET");
    seen.length = 0;
    const cross = await safeFetch(`${base}/cross`, { headers }, opts);
    assert.equal(cross.body.toString(), "b");
    assert.equal(seen.find((x) => x.port === "a").auth, "Bearer SECRET");
    assert.equal(seen.find((x) => x.port === "b").auth, undefined);
    assert.equal(seen.find((x) => x.port === "b").cookie, undefined);
    // Redirect to metadata is refused even though loopback is allowed.
    await rejects(safeFetch(`${base}/meta`, { headers }, opts), /never allowed/);
    await rejects(safeFetch(`${base}/loop`, {}, { ...opts, maxRedirects: 3 }), /redirects/);
  } finally { await closeAll(a.s, b.s); }
});

test("safeFetch: a public-looking name that redirects to loopback is refused per hop", async () => {
  const target = await listen((req, res) => res.end("secret"));
  const resolve = stub({ "public.test": ["127.0.0.1"] });
  try {
    // public.test is allowed (allowHosts) and answers by redirecting to the bare loopback IP, which is not allowed.
    const hop = await listen((req, res) => res.writeHead(302, { Location: `http://127.0.0.1:${target.port}/` }).end());
    const url = `http://public.test:${hop.port}/`;
    await rejects(safeFetch(url, {}, { resolve, allowHosts: ["public.test"] }), /blocked/);
    await closeAll(hop.s);
  } finally { await closeAll(target.s); }
});

test("classify decodes IPv4 embedded in 6to4, Teredo, ISATAP, SIIT and NAT64, and blocks special-purpose ranges", () => {
  const blocked = [
    "2002:7f00:1::1", "2002:a00:1::", "2002:a9fe:a9fe::1", "2001:0:808:808:0:0:80ff:fffe", "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "2606:4700::5efe:7f00:1", "2606:4700::200:5efe:a00:1", "::ffff:0:7f00:1", "64:ff9b:1::1", "64:ff9b::a9fe:a9fe",
    "100::1", "2001:1::1", "2001:20::1", "2001:2f::1", "3fff::1", "3fff:fff::1", "fc00::5efe:808:808",
    "192.31.196.5", "192.52.193.9", "192.175.48.1",
  ];
  for (const ip of blocked) assert.ok(classify(ip), `${ip} should be blocked`);
  const open = ["2002:808:808::1", "::ffff:0:808:808", "2606:4700::5efe:808:808", "3fff:1000::1", "2001:4860:4860::8888", "192.31.197.1", "192.175.49.1"];
  for (const ip of open) assert.equal(classify(ip), null, `${ip} should be allowed`);
});

test("guardedLookup calls back once, honours family, and still checks every address", async () => {
  const resolve = stub({ "dual.test": ["8.8.8.8", "2606:4700:4700::1111"], "bad.test": ["8.8.8.8", "10.0.0.1"] });
  const call = (host, opts) => new Promise((res) => { let n = 0; const r = []; guardedLookup({ resolve })(host, opts, (...a) => { r.push(a); if (++n === 1) setTimeout(() => res(r), 10); else res(r); }); });
  const v6 = await call("dual.test", { family: 6, all: true });
  assert.equal(v6.length, 1);
  assert.deepEqual(v6[0][1].map((x) => x.address), ["2606:4700:4700::1111"]);
  assert.deepEqual((await call("dual.test", { family: "IPv4" }))[0].slice(1), ["8.8.8.8", 4]);
  const bad = await call("bad.test", { family: 4 });
  assert.equal(bad.length, 1);
  assert.ok(bad[0][0] instanceof SsrfError);
  assert.ok((await call("dual.test", { family: 6, all: false })).length === 1);
});

test("safeFetch: cross-origin redirects keep only safe headers; Host and friends are never forwarded", async () => {
  const seen = {};
  const b = await listen((req, res) => { seen.b = req.headers; res.end("b"); });
  const a = await listen((req, res) => {
    seen.a = req.headers;
    res.writeHead(302, { Location: `http://127.0.0.1:${b.port}/` }).end();
  });
  try {
    const headers = new Headers({ Authorization: "Bearer S", "X-Api-Key": "k", "User-Agent": "ua/1", Accept: "text/plain", Host: "evil.example", "Transfer-Encoding": "chunked", Connection: "upgrade" });
    await safeFetch(`http://127.0.0.1:${a.port}/`, { headers }, { allowHosts: ["127.0.0.1"] });
    assert.equal(seen.a.host, `127.0.0.1:${a.port}`);
    assert.equal(seen.a.authorization, "Bearer S");
    assert.equal(seen.b.host, `127.0.0.1:${b.port}`);
    assert.equal(seen.b["user-agent"], "ua/1");
    assert.equal(seen.b.accept, "text/plain");
    for (const h of ["authorization", "x-api-key", "transfer-encoding"]) assert.equal(seen.b[h], undefined, h);
    assert.notEqual(seen.b.connection, "upgrade");
  } finally { await closeAll(a.s, b.s); }
});

test("safeFetch: 307/308 with a body is not resent to another origin; plain-object headers work; abort and deadline stop it", async () => {
  const b = await listen((req, res) => res.end("b"));
  const a = await listen((req, res) => {
    if (req.url === "/slow") return; // never answers
    res.writeHead(req.url === "/r308" ? 308 : 307, { Location: `http://127.0.0.1:${b.port}/` }).end();
  });
  const opts = { allowHosts: ["127.0.0.1"] };
  try {
    await rejects(safeFetch(`http://127.0.0.1:${a.port}/r307`, { method: "POST", body: "payload", headers: { "Content-Type": "text/plain" } }, opts), /another origin/);
    await rejects(safeFetch(`http://127.0.0.1:${a.port}/r308`, { method: "PUT", body: "payload" }, opts), /another origin/);
    assert.equal((await safeFetch(`http://127.0.0.1:${a.port}/r307`, { method: "GET" }, opts)).body.toString(), "b");
    await assert.rejects(safeFetch(`http://127.0.0.1:${a.port}/slow`, {}, { ...opts, deadlineMs: 150 }));
    const ac = new AbortController();
    const p = safeFetch(`http://127.0.0.1:${a.port}/slow`, { signal: ac.signal }, opts);
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(p);
  } finally { await closeAll(a.s, b.s); }
});

test("safeFetch: 301/302 follow the fetch spec: POST becomes a body-less GET, other methods with a body are not forwarded cross-origin", async () => {
  const seen = [];
  const b = await listen((req, res) => { let d = ""; req.on("data", (c) => { d += c; }); req.on("end", () => { seen.push({ method: req.method, body: d }); res.end("b"); }); });
  const a = await listen((req, res) => { res.writeHead(req.url === "/r301" ? 301 : 302, { Location: `http://127.0.0.1:${b.port}/` }).end(); });
  const opts = { allowHosts: ["127.0.0.1"] };
  try {
    for (const path of ["/r301", "/r302"]) {
      for (const method of ["PUT", "PATCH", "DELETE"]) await rejects(safeFetch(`http://127.0.0.1:${a.port}${path}`, { method, body: "payload" }, opts), /another origin/);
    }
    assert.deepEqual(seen, []);
    await safeFetch(`http://127.0.0.1:${a.port}/r302`, { method: "POST", body: "payload" }, opts);
    assert.deepEqual(seen, [{ method: "GET", body: "" }]);
  } finally { await closeAll(a.s, b.s); }
});

test("classify: an embedded IPv4 never weakens an outer IPv6 prohibition", () => {
  // Outer multicast, link-local and metadata ranges stay never-allowed whatever private IPv4 sits inside them.
  for (const ip of ["ff02::5efe:10.0.0.1", "fe80::5efe:10.0.0.1", "fd00:ec2::5efe:10.0.0.1"]) {
    assert.equal(classify(ip)?.never, true, `${ip} must stay blocked even with allowPrivate`);
  }
  // Embedded never-class still wins over a merely private outer class (Teredo sits in 2001::/23).
  assert.equal(classify("2001:0:a9fe:a9fe::1")?.never, true);
  // Private embedded in a public outer stays overridable.
  assert.equal(classify("2002:0a00:0001::1")?.never, false);
});

test("checkUrl and safeFetch: allowPrivate and allowHosts do not unlock an embedded-prefix multicast address", async () => {
  await rejects(checkUrl("http://[ff02::5efe:10.0.0.1]/", { allowPrivate: true, allowHosts: ["ff02::5efe:a00:1"] }), /never allowed/);
});

test("safeFetch: the deadline and an abort bound a resolver that never settles", async () => {
  const never = () => new Promise(() => {});
  const t0 = Date.now();
  await assert.rejects(safeFetch("http://stalled.test/", {}, { resolve: never, deadlineMs: 100 }));
  assert.ok(Date.now() - t0 < 2000, "settled by the deadline, not by the resolver");
  const ac = new AbortController();
  const p = safeFetch("http://stalled.test/", { signal: ac.signal }, { resolve: never });
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(p);
  // A resolver that answers after the deadline cannot revive the call.
  let late;
  const slow = () => new Promise((r) => { late = () => r([{ address: "93.184.216.34", family: 4 }]); });
  const q = safeFetch("http://slow.test/", {}, { resolve: slow, deadlineMs: 50 });
  await assert.rejects(q);
  late();
});
