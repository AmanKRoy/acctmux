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
       ${PKG.name} init [--preset NAME] [--accounts a,b] [--no-auth]   (write a starter config and token; see docs/SETUP-FOR-AGENTS.md)
       ${PKG.name} connect <client> [--uninstall] [--dry-run]   (add or remove acctmux in a client's MCP config)
Config: $ACCTMUX_CONFIG or ~/.config/acctmux/config.json (see config.example.json)
Env: ACCTMUX_{CONFIG,PORT,IDLE_MS,MAX_BODY,SOCKET,TOKEN}`);
  process.exit(0);
}

const { state } = await import("./lib/runtime.mjs");
const { loadAttempt, anyLoaded, closeEntry, signalGroup } = await import("./lib/workers.mjs");
const { serve } = await import("./lib/http.mjs");
const { flushAudit } = await import("./lib/surface.mjs");
const { installReload, retiring, stopReloading } = await import("./lib/reloader.mjs");

const servers = [];
const shutdown = () => {
  stopReloading();
  const kids = [...state.values()].flatMap((s) => [...s.children.values()]).concat([...retiring]);
  const groups = kids.map((e) => e.pid).filter(Boolean);
  // Exit once children and listeners are closed and no child process group is left; otherwise SIGKILL the groups at 3 s.
  Promise.all([...kids.map(closeEntry), ...servers.map((sv) => new Promise((r) => sv.close(r))), flushAudit(1000)])
    .then(() => { if (!groups.some((g) => signalGroup(g, 0))) process.exit(0); });
  setTimeout(() => { for (const g of groups) signalGroup(g, "SIGKILL"); process.exit(0); }, 3000);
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
Promise.all(initial).then(async () => {
  if (anyLoaded()) return;
  log("no upstream available");
  await new Promise((r) => setTimeout(r, 300));
  process.exit(1);
});
