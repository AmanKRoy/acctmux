import fs from "node:fs";
import path from "node:path";
import { expand, log, ACCOUNT_NAME } from "./util.mjs";

const skipped = new Set();

export const subst = (v, account) => String(v).replaceAll("{account}", account);

// Last good directory scan per profiles dir, so a transient read error keeps the accounts already known.
const lastScan = new Map();
const scanFailed = new Set();

export function accountList(u) {
  const a = u.accounts;
  if (Array.isArray(a)) return a.map((name) => ({ name, env: {} }));
  if (!a.root) return Object.entries(a).map(([name, v]) => ({ name, env: v?.env ?? {} }));
  const base = expand(a.root);
  const out = [];
  if (fs.existsSync(path.join(base, a.marker))) out.push({ name: u.defaultAccount, env: {} });
  const dir = path.join(base, a.profilesDir);
  if (fs.existsSync(dir)) {
    const key = `${dir}\0${a.marker}`;
    try {
      const found = [];
      for (const d of fs.readdirSync(dir).sort())
        if (fs.existsSync(path.join(dir, d, a.marker))) {
          // The root marker already made the default account; a profile of the same name would list it twice and could not be told apart from it.
          if (out.some((x) => x.name === d)) { if (!skipped.has(`dup\0${d}`)) { skipped.add(`dup\0${d}`); log(`ignoring profile directory ${JSON.stringify(d)}: the root marker already provides the account ${JSON.stringify(d)} (defaultAccount); rename the profile`); } }
          else if (ACCOUNT_NAME.test(d)) found.push({ name: d, env: {} });
          else if (!skipped.has(d)) { skipped.add(d); log(`ignoring account directory ${JSON.stringify(d)}: names must match ${ACCOUNT_NAME}`); }
        }
      lastScan.set(key, found);
      scanFailed.delete(key);
      out.push(...found);
    } catch (e) {
      // The directory vanished, lost its permissions or stopped being a directory between the checks: keep the last scan rather than throw into a poll timer.
      if (!scanFailed.has(key)) { scanFailed.add(key); log(`cannot scan ${dir}: ${e.code ?? e.message}; keeping the accounts found last time`); }
      out.push(...(lastScan.get(key) ?? []).map((x) => ({ ...x })));
    }
  }
  return out;
}

export const accountNames = (u) => accountList(u).map((a) => a.name);
export const pickDefault = (u, names) => (names.includes(u.defaultAccount) ? u.defaultAccount : names[0]);

export function allowed(u, account, tool) {
  const g = u.policy["*"] ?? {}, a = u.policy[account] ?? {};
  if (g.deny?.includes(tool) || a.deny?.includes(tool)) return false;
  const allow = a.allow ?? g.allow;
  return !allow || allow.includes(tool);
}
