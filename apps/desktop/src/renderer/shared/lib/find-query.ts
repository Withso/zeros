// What every find bar searches for, so the same words mean the same in a chat
// and in a terminal.

/** Longer text is cut: a pasted file would make a pattern no engine takes. */
export const FIND_QUERY_LIMIT = 1_000;

export interface FindQuery {
  text: string;
  pattern: RegExp;
  /** The query's words. A source without them all needs no closer look. */
  words: RegExp[];
}

const escape = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");

/** An accent can be part of its letter or follow it, as in the file names of
 * some disks. Both look the same, so each finds the other, as it finds itself. */
const literal = (text: string) => text.replace(/[\u1100-\u11ff]+|\P{M}\p{M}*|\p{M}+/gu, (letter) => {
  const spellings = new Set([letter, letter.normalize("NFC"), letter.normalize("NFD")]);
  return spellings.size === 1 ? escape(letter) : `(?:${[...spellings].map(escape).join("|")})`;
});

/** Plain text, any case. A space matches any run of white space, so a phrase
 * is still found where its line wraps in the source. */
export function parseFindQuery(query: string): FindQuery | null {
  const text = query.slice(0, FIND_QUERY_LIMIT).trim();
  if (!text) return null;
  return {
    text,
    pattern: new RegExp(text.split(/\s+/).map(literal).join("\\s+"), "giu"),
    words: (text.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? []).map((word) => new RegExp(literal(word), "iu")),
  };
}
