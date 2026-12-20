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

// Every control, format (zero-width, bidi, tag, variation selector) and private-use character goes, except \n and \t.
// Unicode line breaks become \n first, so a "[name]" after one is still caught as a line start.
const LINE_BREAK = /\r\n?|[\u2028\u2029\u0085]/g;
// eslint-disable-next-line no-misleading-character-class
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Co}\u{E0000}-\u{E007F}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u2028\u2029\u0085]/gu;
const UNTRUSTED_CAP = 65536;
const TAG_OPEN = /<(?=[A-Za-z/!?|<])/g;
const INST_TAG = /\[(\/?)INST\]/gi;
const HEADING = /^([ \t]*)(#{1,6})([ \t]*(?:system|assistant|user|human|developer)\b)/gim;
const FORGED_HEADER = /^([ \t]*)\[([A-Za-z0-9_.-]{1,200})\]/gm;

// Defuses markup an upstream could use to pose as the router or the system: the text is capped, NFKC-normalised (so
// fullwidth look-alikes become plain), invisible characters go, any "<" that opens a tag, comment, chat token or
// "<<SYS>>" is softened, "[INST]" and "### System:" headings are broken, and a line starting with "[name]" (the
// router's own header) gets parentheses.
export function neutralise(text) {
  let t = capBytes(text, UNTRUSTED_CAP, "").replace(LINE_BREAK, "\n").replace(INVISIBLE, (c) => (c === "\n" || c === "\t" ? c : ""));
  t = t.normalize("NFKC").replace(LINE_BREAK, "\n").replace(INVISIBLE, (c) => (c === "\n" || c === "\t" ? c : ""));
  return t.replace(TAG_OPEN, "‹").replace(INST_TAG, "($1INST)")
    .replace(HEADING, (_, ws, hashes, rest) => ws + "＃".repeat(hashes.length) + rest)
    .replace(FORGED_HEADER, "$1($2)");
}

// entries: [{ name, text, trusted }]. Several upstreams get a "[name] " header each; one upstream is returned as is.
export function buildInstructions(entries, multi) {
  const clean = entries.map((e) => ({ ...e, text: typeof e.text !== "string" ? e.text : e.trusted ? e.text : capBytes(neutralise(e.text), PER_UPSTREAM_BYTES) }));
  if (!multi) return clean[0]?.text;
  const joined = clean.filter((e) => e.text).map((e) => `[${e.name}] ${e.text}`).join("\n\n");
  return joined ? capBytes(joined, TOTAL_BYTES) : undefined;
}
