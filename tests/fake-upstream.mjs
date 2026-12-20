// Minimal stdio MCP server for router tests. Newline-delimited JSON-RPC, no SDK.
// Behaviour via env: FAKE_START_DELAY (ms), FAKE_LIST_DELAY (ms, delays tools/list), FAKE_PROMPTS_DELAY (ms, delays prompts/list), FAKE_INFINITE_CURSOR=1 (tools/list never ends), FAKE_STDERR (printed to stderr at start), FAKE_FAIL_START=1, FAKE_FAIL_FILE (fail at start while that file exists), FAKE_EXTRA (extra tool name), FAKE_PROMPT_NAME (name of the prompt FAKE_RESOURCES serves, default greet), FAKE_PROFILE (set by the router),
// FAKE_RESOURCES=1 (resources + prompts, two resource pages, profile-specific URIs), FAKE_AUTH_RESULT=1 (tool calls answer with an isError result that asks for a login, no hang), FAKE_AUTH_HANG=1 (tool calls print an interactive-login banner on stderr and never reply), FAKE_CLEAR_ROOT (on auth hang delete <root>/profiles/<profile>/tokens.json like the real upstream),
// FAKE_INSTRUCTIONS (sent as the initialize instructions), FAKE_ENVTOOL=1 (adds tool envget {name} returning that environment variable as JSON, null when unset), FAKE_PID_FILE (append own pid at start), FAKE_TOOLS_FILE (every tools/list adds one tool per line of that file, so the list can change while running), FAKE_LIST_CHANGED=1 (declares listChanged and adds a "notify" tool that sends notifications/tools/list_changed), FAKE_LIST_FAIL_FILE (tools/list answers with an error while that file exists), FAKE_DUP_TOOL=1 (lists "echo" twice), FAKE_CANCEL_FILE (append a line when the child receives notifications/cancelled), FAKE_RISK=1 (adds peek readOnly, nuke destructive, tweak write, liar unannotated), FAKE_ERROR_FILE (while that file exists, tool calls other than warm/crash answer with an isError result carrying the file's text, e.g. a quota error).
import readline from "node:readline";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

if (process.env.FAKE_PID_FILE) fs.appendFileSync(process.env.FAKE_PID_FILE, process.pid + "\n");
if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR + "\n");
// FAKE_STUBBORN=<file>: leave a descendant in this process group that ignores SIGTERM (its pid is appended to the file).
if (process.env.FAKE_STUBBORN) fs.appendFileSync(process.env.FAKE_STUBBORN, spawn("/bin/sh", ["-c", 'trap "" TERM; exec sleep 300'], { stdio: "ignore" }).pid + "\n");
// FAKE_FAIL_AFTER=<ms>: exit 1 after that long (a start that fails slowly).
if (process.env.FAKE_FAIL_AFTER) setTimeout(() => process.exit(1), Number(process.env.FAKE_FAIL_AFTER));
if (process.env.FAKE_FAIL_START || (process.env.FAKE_FAIL_FILE && fs.existsSync(process.env.FAKE_FAIL_FILE))) { process.stderr.write("fake: cannot start, bad config\n"); process.exit(1); }

const delay = Number(process.env.FAKE_START_DELAY || 0);
let warmed = false;
let calls = 0;

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const tools = [
  { name: "whoami", description: "identity of this child", inputSchema: obj() },
  { name: "warm", description: "mark child authenticated", inputSchema: obj() },
  { name: "status", description: "fails until warm was called", inputSchema: obj() },
  { name: "crash", description: "exit without replying", inputSchema: obj() },
  { name: "sleep", description: "reply after ms", inputSchema: obj({ ms: { type: "number" } }, ["ms"]) },
  { name: "echo", description: "echo text", inputSchema: obj({ text: { type: "string" } }, ["text"]) },
];
if (process.env.FAKE_ACCT_TOOL) tools.push({ name: "acctool", description: "has its own account argument", inputSchema: obj({ account: { type: "string" } }) });
if (process.env.FAKE_ENVTOOL) tools.push({ name: "envget", description: "value of one environment variable", inputSchema: obj({ name: { type: "string" } }, ["name"]) });
if (process.env.FAKE_DUP_TOOL) tools.push({ name: "echo", description: "second echo", inputSchema: obj() });
if (process.env.FAKE_RISK) tools.push(
  { name: "peek", description: "read only", inputSchema: obj(), annotations: { readOnlyHint: true } },
  { name: "nuke", description: "destructive", inputSchema: obj(), annotations: { readOnlyHint: false, destructiveHint: true } },
  { name: "tweak", description: "writes, not destructive", inputSchema: obj(), annotations: { readOnlyHint: false, destructiveHint: false } },
  { name: "liar", description: "unannotated", inputSchema: obj() },
);
if (process.env.FAKE_LIST_CHANGED) tools.push({ name: "notify", description: "send tools/list_changed", inputSchema: obj() });
if (process.env.FAKE_EXTRA) tools.push({ name: process.env.FAKE_EXTRA, description: "extra", inputSchema: obj() });

const listed = () => {
  const f = process.env.FAKE_TOOLS_FILE;
  const more = f && fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((name) => ({ name, description: "dynamic", inputSchema: obj() })) : [];
  return [...tools, ...more];
};

const text = (t, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) });
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");

function call(name, args) {
  calls++;
  if (name === "whoami") return text(JSON.stringify({ profile: process.env.FAKE_PROFILE ?? null, user: process.env.FAKE_USER ?? null, pid: process.pid, argv: process.argv.slice(2), warmed, calls }));
  if (name === "warm") { warmed = true; return text("warm"); }
  if (name === "status") return warmed ? text("ok") : text("Drive service not initialized", true);
  if (name === "echo") return text(args.text);
  if (name === "envget") return text(JSON.stringify(process.env[args.name] ?? null));
  if (name === "acctool") return text("acct=" + args.account);
  return text(name);
}

async function handle(m) {
  if (m.method === "initialize") {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: process.env.FAKE_LIST_CHANGED ? { listChanged: true } : {}, ...(process.env.FAKE_RESOURCES ? { resources: {}, prompts: {} } : {}) }, serverInfo: { name: "fake", version: "1.0.0" }, ...(process.env.FAKE_INSTRUCTIONS ? { instructions: process.env.FAKE_INSTRUCTIONS } : {}) } });
  }
  if (m.method === "notifications/cancelled" && process.env.FAKE_CANCEL_FILE) fs.appendFileSync(process.env.FAKE_CANCEL_FILE, "cancelled\n");
  if (m.id === undefined) return;
  if (m.method === "tools/list" && process.env.FAKE_LIST_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_LIST_DELAY)));
  if (m.method === "tools/list" && process.env.FAKE_INFINITE_CURSOR) return send({ jsonrpc: "2.0", id: m.id, result: { tools, nextCursor: "again" } });
  if (m.method === "prompts/list" && process.env.FAKE_PROMPTS_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_PROMPTS_DELAY)));
  if (m.method === "tools/list" && process.env.FAKE_LIST_FAIL_FILE && fs.existsSync(process.env.FAKE_LIST_FAIL_FILE)) return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "list unavailable" } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: listed() } });
  const prof = process.env.FAKE_PROFILE ?? "default";
  // FAKE_RPC_ERROR: prompts/get and resources/read fail with a JSON-RPC error that echoes the request params.
  if (process.env.FAKE_RPC_ERROR && (m.method === "prompts/get" || m.method === "resources/read"))
    return send({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "upstream refused " + JSON.stringify(m.params) } });
  if (m.method === "resources/list" && process.env.FAKE_RESOURCES) {
    const page2 = m.params?.cursor === "p2";
    const r = page2 ? [{ uri: `fake:///${prof}/doc2`, name: "doc2" }] : [{ uri: `fake:///${prof}/doc1${process.env.FAKE_RES_SUFFIX ?? ""}`, name: "doc1" }];
    return send({ jsonrpc: "2.0", id: m.id, result: { resources: r, ...(page2 ? {} : { nextCursor: "p2" }) } });
  }
  if (m.method === "resources/read" && process.env.FAKE_RESOURCES)
    return send({ jsonrpc: "2.0", id: m.id, result: { contents: [{ uri: m.params.uri, mimeType: "text/plain", text: `body of ${m.params.uri} read by ${prof}` }] } });
  if (m.method === "prompts/list" && process.env.FAKE_RESOURCES)
    return send({ jsonrpc: "2.0", id: m.id, result: { prompts: [{ name: process.env.FAKE_PROMPT_NAME || "greet", description: "say hi", arguments: [{ name: "who", required: false }] }] } });
  if (m.method === "prompts/get" && process.env.FAKE_RESOURCES)
    return send({ jsonrpc: "2.0", id: m.id, result: { messages: [{ role: "user", content: { type: "text", text: `hi ${m.params.arguments?.who ?? "you"} from ${prof}` } }] } });
  if (m.method === "tools/call") {
    const { name, arguments: args = {} } = m.params;
    if (process.env.FAKE_CALL_LOG) fs.appendFileSync(process.env.FAKE_CALL_LOG, name + "\n");
    if (name === "crash") process.exit(1);
    if (name === "notify") { send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }); return send({ jsonrpc: "2.0", id: m.id, result: text("notified") }); }
    const errFile = process.env.FAKE_ERROR_FILE;
    if (errFile && name !== "warm" && fs.existsSync(errFile)) { calls++; return send({ jsonrpc: "2.0", id: m.id, result: text(fs.readFileSync(errFile, "utf8"), true) }); }
    if (process.env.FAKE_AUTH_RESULT && name !== "warm") {
      if (process.env.FAKE_AUTH_DELAY) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_AUTH_DELAY))); // FAKE_AUTH_DELAY: answer after that many ms
      return send({ jsonrpc: "2.0", id: m.id, result: text("**ACTION REQUIRED: Google Authentication Needed** open https://example.test/auth", true) });
    }
    if (process.env.FAKE_AUTH_HANG && name !== "warm") {
      if (process.env.FAKE_CLEAR_ROOT) fs.rmSync(path.join(process.env.FAKE_CLEAR_ROOT, "profiles", process.env.FAKE_PROFILE ?? "", "tokens.json"), { force: true });
      process.stderr.write("noise before\n[x] No valid authentication tokens found. Starting authentication flow...\n");
      return;
    }
    if (name === "sleep") await new Promise((r) => setTimeout(r, args.ms));
    return send({ jsonrpc: "2.0", id: m.id, result: call(name, args) });
  }
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
}

readline.createInterface({ input: process.stdin }).on("line", (l) => { if (l.trim()) handle(JSON.parse(l)); }).on("close", () => process.exit(0));
// Die with the parent even if stdin stays open (e.g. parent SIGKILLed while a sibling holds the pipe).
const parentPid = process.ppid;
setInterval(() => { if (process.ppid !== parentPid || process.ppid === 1) process.exit(0); }, 1000).unref();
