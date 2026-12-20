#!/usr/bin/env node
import { PKG, log } from "./lib/util.mjs";

if (process.argv[2] === "init") {
  const { init } = await import("./lib/init.mjs");
  process.exit(init(process.argv.slice(3)));
}
if (process.argv[2] === "doctor") {
  const { doctor } = await import("./lib/doctor.mjs");
  process.exit(await doctor());
}
if (process.argv[2] === "connect") {
  const { connect } = await import("./lib/connect.mjs");
  process.exit(connect(process.argv.slice(3)));
}
if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(PKG.version);
  process.exit(0);
}
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`${PKG.name} ${PKG.version}
Usage: ${PKG.name} [--help] [--version]
       ${PKG.name} doctor   (start every account once, list its tools, print OK or FAIL per account; exit 1 on any failure)
       ${PKG.name} init [--preset NAME[,NAME]] [--accounts a,b] [--no-auth] [--port N] [--config FILE] [--token-file FILE]   (write a starter config and token; see docs/SETUP-FOR-AGENTS.md)
       ${PKG.name} connect <client> [--uninstall] [--dry-run] [--force] [--config FILE]   (add or remove acctmux in a client's MCP config)
Config: $ACCTMUX_CONFIG or ~/.config/acctmux/config.json (see config.example.json). SIGHUP reloads it without a restart.
Env: ACCTMUX_{CONFIG,PORT,IDLE_MS,MAX_BODY,SOCKET,TOKEN}, ACCTMUX_DOCTOR_TIMEOUT_MS (per-account start limit of doctor, default 15000)`);
  process.exit(0);
}

const { state } = await import("./lib/runtime.mjs");
const { loadAttempt, anyLoaded, closeEntry, signalGroup, pendingGroups, settleGroups, beginDrain } = await import("./lib/workers.mjs");
const { serve } = await import("./lib/http.mjs");
const { flushAudit } = await import("./lib/surface.mjs");
const { installReload, retiring, stopReloading } = await import("./lib/reloader.mjs");

const servers = [];
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  stopReloading();
  beginDrain(); // nothing may spawn a worker from here on, so the list below is complete
  const kids = [...state.values()].flatMap((s) => [...s.children.values()]).concat([...retiring]);
  // pgid, not pid: a child that closed before this signal has cleared its pid but its group may still have members.
  const groups = () => [...new Set([...kids.map((e) => e.pgid ?? e.pid).filter(Boolean), ...pendingGroups()])];
  // Exit once children and listeners are closed and no child process group is left; otherwise SIGKILL the groups at 3 s.
  Promise.all([...kids.map(closeEntry), ...servers.map((sv) => new Promise((r) => sv.close(r)))])
    .then(() => settleGroups(groups(), 2500))
    .then(() => flushAudit(500)) // after the listeners closed, so the last requests' records are in it
    .then(() => process.exit(0));
  setTimeout(() => { for (const g of groups()) signalGroup(g, "SIGKILL"); process.exit(0); }, 3000);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// TEST-ONLY: tests set ACCTMUX_EXIT_WITH_PARENT=1 so a router never outlives a dead test runner. Unset in production (systemd).
if (process.env.ACCTMUX_EXIT_WITH_PARENT === "1") {
  const parent = process.ppid;
  setInterval(() => { if (process.ppid !== parent || process.ppid === 1) shutdown(); }, 1000).unref();
}

await serve(servers);
installReload();

const initial = [...state.values()].map(loadAttempt);
// Give up only when nothing is loaded and nothing is still loading: a reload may have replaced the upstreams that failed.
const loading = () => [...state.values()].map((s) => s.loading).filter(Boolean);
Promise.all(initial).then(async () => {
  for (;;) {
    await new Promise((r) => setImmediate(r)); // a reload queues its replacement load a tick after the old one ends
    if (anyLoaded()) return;
    const busy = loading();
    if (busy.length) { await Promise.all(busy); continue; }
    log("no upstream available");
    await new Promise((r) => setTimeout(r, 300));
    if (anyLoaded() || loading().length) continue;
    await settleGroups(); // failed children's groups may still be waiting for their SIGKILL
    process.exit(1);
  }
});
