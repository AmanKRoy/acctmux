import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";

// Regression: a router / fake upstream must not outlive a parent that was SIGKILLed.
const FAKE = path.join(import.meta.dirname, "fake-upstream.mjs");
const ROUTER = path.join(import.meta.dirname, "..", "router.mjs");
const SDK_ROOT = process.env.TEST_SDK_ROOT || path.join(import.meta.dirname, "..");
const freePort = () => new Promise((res) => { const s = net.createServer().listen(0, "::1", () => { const p = s.address().port; s.close(() => res(p)); }); });
// kill(pid, 0) works everywhere; on Linux also treat a zombie (/proc state Z) as gone. Elsewhere init reaps the orphan, so kill(0) is enough.
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  if (process.platform !== "linux") return true;
  try { return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
};
const until = async (fn, ms) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (fn()) return true; return fn(); };

// Spawns `grandchild` through an intermediate node process, prints its pid, then SIGKILLs the intermediate.
async function orphanTest(cmd, args, mkEnv) {
  const port = await freePort();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acctmux-orphan-"));
  const mid = `const {spawn}=require("node:child_process");const c=spawn(${JSON.stringify(cmd)},${JSON.stringify(args)},{env:${JSON.stringify(mkEnv(tmp, port))},stdio:["pipe","ignore","ignore"]});console.log(c.pid);setInterval(()=>{},1e6);`;
  const m = spawn(process.execPath, ["-e", mid], { stdio: ["ignore", "pipe", "ignore"] });
  let pid;
  try {
    pid = await new Promise((res, rej) => { m.stdout.once("data", (d) => res(Number(String(d).trim()))); m.on("exit", () => rej(new Error("intermediate died"))); });
    await new Promise((r) => setTimeout(r, 1000));
    assert.ok(alive(pid), "grandchild should be running before the kill");
    m.kill("SIGKILL");
    assert.ok(await until(() => !alive(pid), 6000), "grandchild survived its parent");
  } finally {
    m.kill("SIGKILL");
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("fake upstream exits when its parent is SIGKILLed (stdin EOF and ppid poll)", async () => {
  await orphanTest(process.execPath, [FAKE], () => ({ PATH: process.env.PATH }));
});

test("router started with ACCTMUX_EXIT_WITH_PARENT exits when its parent is SIGKILLed", async () => {
  await orphanTest(process.execPath, [ROUTER], (tmp, port) => {
    const cfg = path.join(tmp, "c.json");
    fs.writeFileSync(cfg, JSON.stringify({ port, sdkRoot: SDK_ROOT, upstreams: [{ name: "fk", command: process.execPath, args: [FAKE], envPass: "^(PATH|HOME)$", defaultAccount: "a", accounts: ["a"] }] }), { mode: 0o600 });
    return { PATH: process.env.PATH, HOME: tmp, ACCTMUX_CONFIG: cfg, ACCTMUX_EXIT_WITH_PARENT: "1" };
  });
});
