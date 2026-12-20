// Upstream "instructions" go into the client's prompt, so they are capped and stripped of anything that could pass for
// the router's own framing. Operator text (instructionsOverride) is trusted and left alone.

export const PER_UPSTREAM_BYTES = 4096;
export const TOTAL_BYTES = 16384;
const NOTE = "\n[truncated by acctmux]";

// At most max UTF-8 bytes of str, never ending inside a multi-byte character; a truncated text ends with NOTE.
export function capBytes(str, max, note = NOTE) {
  const buf = Buffer.from(str, "utf8");
  if (buf.length <= max) return str;
  let cut = Math.max(0, max - Buffer.byteLength(note));
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return buf.subarray(0, cut).toString("utf8") + note;
}

// eslint-disable-next-line no-control-regex, no-irregular-whitespace
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f​-‏‪-‮⁦-⁩﻿]/g;
const ROLE_TAG = /<\/?\s*(?:system|assistant|user|human|developer|tool|tool_use|tool_result|instructions?|function_calls?|invoke|antml:[a-z_]+|system-reminder)\b[^>]{0,200}>/gi;
const CHAT_TOKEN = /<\|[^>\n]{0,60}\|>/g;
const FORGED_HEADER = /^([ \t]*)\[([A-Za-z0-9_-]{1,64})\]/gm;

// Defuses markup an upstream could use to pose as the router or the system: control and bidi characters go, role tags
// and chat tokens lose their angle brackets, and a line starting with "[name]" (the router's own header) gets parentheses.
export function neutralise(text) {
  const soft = (s) => s.replace(/</g, "‹").replace(/>/g, "›");
  return text.replace(CONTROL, "").replace(ROLE_TAG, soft).replace(CHAT_TOKEN, soft).replace(FORGED_HEADER, "$1($2)");
}

// entries: [{ name, text, trusted }]. Several upstreams get a "[name] " header each; one upstream is returned as is.
export function buildInstructions(entries, multi) {
  const clean = entries.map((e) => ({ ...e, text: typeof e.text !== "string" ? e.text : e.trusted ? e.text : capBytes(neutralise(e.text), PER_UPSTREAM_BYTES) }));
  if (!multi) return clean[0]?.text;
  const joined = clean.filter((e) => e.text).map((e) => `[${e.name}] ${e.text}`).join("\n\n");
  return joined ? capBytes(joined, TOTAL_BYTES) : undefined;
}
