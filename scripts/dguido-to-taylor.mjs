#!/usr/bin/env node
// Copy a google-workspace-mcp (dguido) login into the credential file format of taylorwilsdon's workspace-mcp,
// so the same Google account can be served by both upstreams without a second consent screen.
// usage: dguido-to-taylor.mjs --source <dir with tokens.json + credentials.json> --email <address> --out <dir>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const [source, email, out] = ["source", "email", "out"].map(arg);
if (!source || !email || !out) {
  console.error("usage: dguido-to-taylor.mjs --source <dir> --email <address> --out <dir>");
  process.exit(2);
}

const read = (f) => JSON.parse(fs.readFileSync(path.join(source, f), "utf8"));
const tokens = read("tokens.json");
const client = read("credentials.json").installed ?? read("credentials.json").web;
if (!tokens.refresh_token || !client?.client_id || !client?.client_secret) {
  console.error("source lacks a refresh_token or an OAuth client id/secret");
  process.exit(1);
}

// The address becomes a file name, so it must be one path component: no separators, no "..", nothing a shell or path would treat specially.
if (!/^[A-Za-z0-9][A-Za-z0-9._%+@-]*$/.test(email) || email.includes("..")) {
  console.error("--email must be a plain address (letters, digits and . _ % + @ -), not a path");
  process.exit(2);
}

fs.mkdirSync(out, { recursive: true, mode: 0o700 });
const file = path.join(out, `${email}.json`);
// Written to a private exclusive temp file and renamed over the target: an existing file or symlink at the target is replaced, never followed or truncated in place.
const tmp = path.join(out, `.${email}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
try { fs.writeSync(fd, JSON.stringify({
  token: tokens.access_token ?? null,
  refresh_token: tokens.refresh_token,
  token_uri: client.token_uri ?? "https://oauth2.googleapis.com/token",
  client_id: client.client_id,
  client_secret: client.client_secret,
  scopes: String(tokens.scope ?? "").split(/\s+/).filter(Boolean),
  expiry: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString().replace("Z", "") : null,
})); } finally { fs.closeSync(fd); }
try { fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
console.log(`wrote ${file}`);
