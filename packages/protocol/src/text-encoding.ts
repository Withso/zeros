import { candidates, decodeStrictly, detectEncoding, hasUnreadableCharacters, looksLikeBrokenUtf8 } from "./text-encoding-detection";

/** Text files are UTF-8. This module reads the ones that aren't and writes them back in their own encoding.
 * `TextDecoder` knows how to read the older encodings; the tables for writing are made from it, so that what
 * was read is what gets written. */

export interface ReadText {
  content: string;
  /** Absent for UTF-8. `utf-8` when a UTF-8 file really holds a �, `unknown` when no encoding can be named:
   * then the content has � for what couldn't be read, and must not be saved. */
  encoding?: string;
}

/** Whether writing the content as UTF-8 gives the bytes of the file. */
export const isUtf8Text = ({ encoding }: { encoding?: string }): boolean => encoding === undefined || encoding === "utf-8";

export type EncodedText = { bytes: Uint8Array } | {
  /** The first character the encoding doesn't have. */
  missing: string;
};

/** How a save of a file in an older encoding is sent. Its text doesn't go by the name `content`: a version that
 * doesn't know encodings then refuses the save instead of writing UTF-8 over the file. */
export interface EncodedSave {
  encodedText: string;
  /** The encoding the file has now. */
  encoding: string;
  /** The text the file holds now. */
  expectedContent: string;
  /** Make the file UTF-8. */
  convert?: true;
}

/** The encoded save in a request, or undefined for any other request. */
export function encodedSave(params: Record<string, unknown>): EncodedSave | undefined {
  const { content, encodedText, encoding, expectedContent, convert } = params;
  if (content !== undefined || typeof encodedText !== "string" || typeof encoding !== "string" || typeof expectedContent !== "string") return undefined;
  if (convert !== undefined && convert !== true) return undefined;
  return { encodedText, encoding, expectedContent, ...(convert ? { convert } : {}) };
}

const NAMES: Record<string, string> = {
  "utf-16le": "UTF-16 LE", "utf-16be": "UTF-16 BE", gbk: "GBK", gb18030: "GB18030", big5: "Big5", shift_jis: "Shift JIS", "euc-jp": "EUC-JP", "euc-kr": "EUC-KR", "koi8-r": "KOI8-R",
  ...Object.fromEntries([1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 874].map(page => [`windows-${page}`, `Windows-${page}`])),
  ...Object.fromEntries([2, 7].map(part => [`iso-8859-${part}`, `ISO 8859-${part}`])),
};

/** The name of an older encoding a file can be saved in. UTF-8 and files that can't be saved have none. */
export function encodingName(encoding: string | undefined): string | undefined {
  return encoding && Object.hasOwn(NAMES, encoding) ? NAMES[encoding] : undefined;
}

const isUtf16 = (encoding: string) => encoding === "utf-16le" || encoding === "utf-16be";
const isControl = (code: number) => code < 0x07 || code > 0x0d && code < 0x1a || code > 0x1b && code < 0x20 || code >= 0x7f && code < 0xa0;
const equal = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);

function decodeUtf8(bytes: Uint8Array): string | undefined {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
}

function decodeUtf16(bytes: Uint8Array): ReadText | undefined {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : undefined;
  const content = encoding && decodeAs(bytes, encoding);
  return content === undefined ? undefined : { content, encoding };
}

/** The text of a file in this encoding, or undefined when the file holds anything else. */
export function decodeAs(bytes: Uint8Array, encoding: string): string | undefined {
  if (!encodingName(encoding)) return undefined;
  if (!isUtf16(encoding)) return decodeStrictly(bytes, encoding);
  if (bytes[0] !== (encoding === "utf-16le" ? 0xff : 0xfe) || bytes[1] !== (encoding === "utf-16le" ? 0xfe : 0xff)) return undefined;
  try {
    const text = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes.subarray(2));
    for (let at = 0; at < text.length; at++) if (isControl(text.charCodeAt(at))) return undefined;
    return text;
  } catch { return undefined; }
}

/** An encoding counts only when it gives back every byte of the file. A file with a second code for the same
 * character doesn't, and stays read only. */
function restores(bytes: Uint8Array, content: string, encoding: string): boolean {
  const written = encodeText(content, encoding);
  return "bytes" in written && equal(written.bytes, bytes);
}

function named(bytes: Uint8Array, encoding: string | undefined): ReadText | undefined {
  if (!encoding) return undefined;
  const content = decodeAs(bytes, encoding);
  if (content === undefined) return undefined;
  // GB18030 is GBK with longer codes for the rest of Unicode. Few files use those.
  const name = encoding === "gb18030" && restores(bytes, content, "gbk") ? "gbk" : encoding;
  return name !== encoding || restores(bytes, content, encoding) ? { content, encoding: name } : undefined;
}

/** Whether another reading of the file is so much likelier that it was saved in another encoding since. */
function outdated(bytes: Uint8Array, shown: string): boolean {
  const all = candidates(bytes), own = all.find(candidate => candidate.encoding === (shown === "gbk" ? "gb18030" : shown));
  return own !== undefined && all[0]!.score - own.score > 20;
}

/** Reads a text file, or returns null for a binary one.
 * @param shown The encoding the file was last read in. A short file can lose the letters that gave its encoding away. */
export function readText(bytes: Uint8Array, shown?: string): ReadText | null {
  const binary = bytes.subarray(0, 8192).includes(0);
  if (!binary) {
    const content = decodeUtf8(bytes);
    if (content !== undefined) {
      if (shown && encodingName(shown) && !isUtf16(shown) && content.length === bytes.length && restores(bytes, content, shown)) return { content, encoding: shown };
      return content.includes("\ufffd") ? { content, encoding: "utf-8" } : { content };
    }
  }
  const utf16 = decodeUtf16(bytes);
  if (utf16) return utf16;
  if (binary) return null;
  const known = shown && encodingName(shown) && !looksLikeBrokenUtf8(bytes) && !outdated(bytes, shown) ? named(bytes, shown) : undefined;
  return known ?? named(bytes, detectEncoding(bytes)) ?? { content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes), encoding: "unknown" };
}

/** The code of every character of the Basic Multilingual Plane, 0 for those the encoding doesn't have. */
const tables = new Map<string, Uint32Array>();

/** Six characters stand twice in Big5. Its files use the second code. */
const BIG5_SECOND = "═╞╡╪十卅";

function codes(encoding: string): number[] {
  const list: number[] = [];
  const pairs = (from: number, to: number, first = 0x40, before = 0) => {
    for (let lead = from; lead <= to; lead++) for (let trail = first; trail < 0xff; trail++) if (trail !== 0x7f) list.push(before * 65536 + lead * 256 + trail);
  };
  if (encoding === "gbk" || encoding === "gb18030") pairs(0x81, 0xfe);
  else if (encoding === "euc-kr") pairs(0x81, 0xfe);
  else if (encoding === "big5") pairs(0xa1, 0xfe);
  else if (encoding === "euc-jp") { pairs(0x8e, 0x8e, 0xa1); pairs(0xa1, 0xfe, 0xa1); pairs(0xa1, 0xfe, 0xa1, 0x8f); }
  else if (encoding === "shift_jis") {
    for (let code = 0xa1; code <= 0xdf; code++) list.push(code);
    // The rows ED and EE repeat characters of the rows FA to FC.
    pairs(0x81, 0x9f); pairs(0xe0, 0xec); pairs(0xef, 0xfc);
  } else for (let code = 0x80; code <= 0xff; code++) list.push(code);
  if (encoding === "gb18030") {
    for (let linear = 0; linear < 39_420; linear++)
      list.push(0x81308130 + Math.floor(linear / 12_600) * 0x1000000 + Math.floor(linear / 1260) % 10 * 0x10000 + Math.floor(linear / 10) % 126 * 0x100 + linear % 10);
  }
  return list;
}

function table(encoding: string): Uint32Array {
  const known = tables.get(encoding);
  if (known) return known;
  const list = codes(encoding), result = new Uint32Array(65_536);
  // One call for all of them: each code on a line of its own.
  const lines = new Uint8Array(list.length * 5);
  let size = 0;
  for (const code of list) { size = put(lines, size, code); lines[size++] = 10; }
  const characters = new TextDecoder(encoding, { ignoreBOM: true }).decode(lines.subarray(0, size)).split("\n");
  if (characters.length !== list.length + 1) throw new Error(`Cannot write ${encoding}.`);
  list.forEach((code, index) => {
    const character = characters[index]!, unit = character.charCodeAt(0);
    if (character.length !== 1 || unit < 0x80 || hasUnreadableCharacters(character)) return;
    if (!result[unit] || encoding === "big5" && BIG5_SECOND.includes(character)) result[unit] = code;
  });
  tables.set(encoding, result);
  return result;
}

function put(bytes: Uint8Array, at: number, code: number): number {
  if (code > 0xffffff) bytes[at++] = code >>> 24;
  if (code > 0xffff) bytes[at++] = code >>> 16 & 0xff;
  if (code > 0xff) bytes[at++] = code >>> 8 & 0xff;
  bytes[at++] = code & 0xff;
  return at;
}

/** The bytes of a text in an older encoding, or the first character that it doesn't have. */
export function encodeText(text: string, encoding: string): EncodedText {
  if (!encodingName(encoding)) throw new Error("Cannot write this encoding.");
  const wide = isUtf16(encoding), little = encoding === "utf-16le", four = encoding === "gb18030", own = wide ? undefined : table(encoding);
  const bytes = new Uint8Array(wide ? text.length * 2 + 2 : text.length * (four ? 4 : encoding === "euc-jp" ? 3 : 2));
  let size = 0;
  const unit = (code: number) => { bytes[size++] = little ? code & 0xff : code >> 8; bytes[size++] = little ? code >> 8 : code & 0xff; };
  if (wide) unit(0xfeff);
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (isControl(code)) return { missing: text[at]! };
    if (code < 0x80 && !wide) { bytes[size++] = code; continue; }
    const point = text.codePointAt(at)!;
    if (code >= 0xd800 && code < 0xe000 && point === code) return { missing: text[at]! };
    if (wide) { unit(code); if (point > 0xffff) unit(text.charCodeAt(++at)); continue; }
    if (point > 0xffff && four && point < 0xf0000) {
      const linear = point - 0x10000;
      size = put(bytes, size, 0x90308130 + Math.floor(linear / 12_600) * 0x1000000 + Math.floor(linear / 1260) % 10 * 0x10000 + Math.floor(linear / 10) % 126 * 0x100 + linear % 10);
      at++; continue;
    }
    const found = point > 0xffff ? 0 : own![code]!;
    if (!found) return { missing: String.fromCodePoint(point) };
    size = put(bytes, size, found);
  }
  return { bytes: bytes.subarray(0, size) };
}
