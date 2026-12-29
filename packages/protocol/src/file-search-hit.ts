import { FILE_SEARCH_LINE_LENGTH, type FileSearchHit } from "./file-search";

/** How much of a long line stays in front of its first match. */
const TEXT_BEFORE_MATCH = 80;

/** A line as search tools report it: in bytes, which need not be valid UTF-8. */
interface MatchedLine {
  line: number;
  bytes: Uint8Array;
  /** Where it matches, in order. */
  matches: { start: number; end: number }[];
}

const decoder = new TextDecoder("utf-8", { ignoreBOM: true }), encoder = new TextEncoder();

/** Null for a line that only matches in between its letters, as `a*` does. */
export function fileSearchHit({ line: number, bytes, matches }: MatchedLine): FileSearchHit | null {
  const found = matches.filter(({ start, end }) => end > start);
  if (!found.length) return null;
  const line = decoder.decode(bytes).replace(/\r?\n?$/, "");
  // Matches come in order, so each byte is decoded once.
  let byte = 0, unit = 0;
  const unitAt = (offset: number) => {
    unit += decoder.decode(bytes.subarray(byte, offset)).length;
    byte = offset;
    return unit;
  };
  const splitsPair = (at: number) => /[\uDC00-\uDFFF]/.test(line.charAt(at));

  const first = unitAt(found[0]!.start);
  let from = 0, to = line.length;
  if (line.length > FILE_SEARCH_LINE_LENGTH) {
    from = Math.max(0, first - TEXT_BEFORE_MATCH);
    if (splitsPair(from)) from += 1;
    to = Math.min(line.length, from + FILE_SEARCH_LINE_LENGTH);
    if (splitsPair(to)) to -= 1;
  }
  const ranges: FileSearchHit["ranges"] = [];
  for (const { start, end } of found) {
    const at = unitAt(start);
    if (at >= to) break;
    ranges.push([at - from, Math.min(unitAt(end), to) - from]);
  }
  // `(?-u)` can match the last byte of a character, which has no place of its own.
  if (!ranges.length) return null;
  return {
    line: number,
    column: first + 1,
    // Through bytes: a slice would keep the whole line in memory.
    text: decoder.decode(encoder.encode(line.slice(from, to))),
    ranges,
    ...(ranges.length < found.length ? { matches: found.length } : {}),
    ...(from > 0 ? { cut: true } : {}),
  };
}
