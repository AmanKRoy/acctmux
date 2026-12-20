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
