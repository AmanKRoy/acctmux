import { state } from "./runtime.mjs";
import { accountNames } from "./accounts.mjs";
import { spawnChild, closeEntry, signalGroup, GROUP_KILL_GRACE_MS } from "./workers.mjs";
import { redact, secretsOf } from "./status.mjs";

export const DOCTOR_CONCURRENCY = 4;
export const DOCTOR_TIMEOUT_MS = Number(process.env.ACCTMUX_DOCTOR_TIMEOUT_MS) || 15000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function check(s, account) {
  const entry = spawnChild(s, account);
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
    return { ok: false, note: redact(why, secretsOf(s.u)) };
  } finally {
    clearTimeout(timer);
    const pgid = entry.pid;
    await closeEntry(entry);
    // Make sure no process of the child's group outlives the check: wait out the grace period, then SIGKILL.
    for (let waited = 0; pgid && signalGroup(pgid, 0) && waited < GROUP_KILL_GRACE_MS + 500; waited += 50) await sleep(50);
    if (pgid) signalGroup(pgid, "SIGKILL");
  }
}

// Returns the exit code: 0 when every account starts and lists tools, 1 otherwise. The config was already checked
// strictly when runtime.mjs loaded it (an invalid config exits 1 there with every error listed).
export async function doctor() {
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
