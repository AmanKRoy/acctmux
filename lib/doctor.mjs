import { state } from "./runtime.mjs";
import { accountNames } from "./accounts.mjs";
import { spawnChild, closeEntry, signalGroup, resolvedEnv, GROUP_KILL_GRACE_MS } from "./workers.mjs";
import { MAX_TIMER_MS } from "./util.mjs";
import { redactMessage, secretsOf } from "./status.mjs";

export const DOCTOR_CONCURRENCY = 4;
const DEFAULT_TIMEOUT_MS = 15000;

// A positive integer number of milliseconds, else the default (with a warning on stderr).
export function parseTimeout(raw) {
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_MS;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(n) && n > 0 && n <= MAX_TIMER_MS) return n;
  console.error(`warning: ACCTMUX_DOCTOR_TIMEOUT_MS=${JSON.stringify(String(raw).slice(0, 40))} is not a positive integer of at most ${MAX_TIMER_MS}; using ${DEFAULT_TIMEOUT_MS}`);
  return DEFAULT_TIMEOUT_MS;
}
export const DOCTOR_TIMEOUT_MS = parseTimeout(process.env.ACCTMUX_DOCTOR_TIMEOUT_MS);

// Children that are running right now, so a signal can stop them all.
const live = new Set();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(s, account) {
  const entry = spawnChild(s, account, { warmup: false });
  live.add(entry);
  let timer;
  const work = (async () => {
    await entry.ready;
    if (entry.authFailed) throw new Error(entry.authFailed);
    let count = 0;
    let cursor;
    for (let page = 0; page < 100; page++) {
      const r = await entry.client.request({ method: "tools/list", params: cursor ? { cursor } : {} }, { timeout: DOCTOR_TIMEOUT_MS });
      if (!Array.isArray(r.tools)) throw new Error("tools/list returned no tools list");
      count += r.tools.length;
      cursor = r.nextCursor;
      if (!cursor) break;
      if (page === 99) throw new Error("tools/list returned more than 100 pages");
    }
    if (entry.authFailed) throw new Error(entry.authFailed);
    return count;
  })();
  work.catch(() => {});
  try {
    const count = await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`timed out after ${DOCTOR_TIMEOUT_MS / 1000}s`)), DOCTOR_TIMEOUT_MS); })]);
    return { ok: true, note: `${count} tools` };
  } catch (e) {
    const why = entry.authFailed ?? (/setsid: failed to execute [^\n]*/.exec(entry.errTail)?.[0]) ?? e.message;
    return { ok: false, note: redactMessage(why, [...secretsOf(s.u), ...Object.values(resolvedEnv(s, account)).map(String)]) };
  } finally {
    clearTimeout(timer);
    const pgid = entry.pgid; // not entry.pid: a close that came first has cleared that already
    await closeEntry(entry);
    // Make sure no process of the child's group outlives the check: wait out the grace period, then SIGKILL.
    for (let waited = 0; pgid && signalGroup(pgid, 0) && waited < GROUP_KILL_GRACE_MS + 500; waited += 50) await sleep(50);
    if (pgid) signalGroup(pgid, "SIGKILL");
    live.delete(entry);
  }
}

// Returns the exit code: 0 when every account starts and lists tools, 1 otherwise. The config was already checked
// strictly when runtime.mjs loaded it (an invalid config exits 1 there with every error listed).
export async function doctor() {
  const onSignal = async () => {
    const groups = [...live].map((e) => e.pgid).filter(Boolean);
    for (const g of groups) signalGroup(g, "SIGKILL");
    await Promise.race([Promise.all([...live].map(closeEntry)), sleep(2000)]);
    for (const g of groups) signalGroup(g, "SIGKILL");
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const jobs = [...state.values()].flatMap((s) => accountNames(s.u).map((account) => ({ s, account })));
  if (!jobs.length) { console.log("FAIL no accounts found"); return 1; }
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const { s, account } = jobs[next++];
      const r = await check(s, account);
      if (!r.ok) failed++;
      console.log(`${r.ok ? "OK  " : "FAIL"} ${s.u.name}/${account}: ${r.note}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(DOCTOR_CONCURRENCY, jobs.length) }, worker));
  console.log(failed ? `${failed} of ${jobs.length} checks failed` : `all ${jobs.length} checks passed`);
  return failed ? 1 : 0;
}
