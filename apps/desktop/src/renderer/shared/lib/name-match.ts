import { NAME_MATCH_TIER, nameMatchTier } from "@zeros/protocol/workspace-paths";

const WORD_BREAKS = new Set([" ", "-", "_", "/", "."]);

/** Indexes into `name` of the letters that earn {@link nameMatchTier}'s tier,
 * so a bold run explains the rank. Both strings share one case and
 * normalization form; null means no match. */
export function nameMatchIndexes(
  query: string,
  name: string,
  fuzzy = true,
): number[] | null {
  if (!query) return [];
  const tier = nameMatchTier(query, name, fuzzy);
  if (tier === null) return null;
  const run = (from: number) =>
    Array.from({ length: query.length }, (_, i) => from + i);
  if (tier <= NAME_MATCH_TIER.prefix) return run(0);
  if (tier === NAME_MATCH_TIER.wordPrefix) {
    for (let at = name.indexOf(query, 1); at !== -1; at = name.indexOf(query, at + 1))
      if (WORD_BREAKS.has(name[at - 1]!)) return run(at);
  }
  const at = name.indexOf(query);
  if (at !== -1) return run(at);
  const indexes: number[] = [];
  let from = 0;
  for (const letter of query) {
    const found = name.indexOf(letter, from);
    if (found === -1) return null;
    indexes.push(found);
    from = found + 1;
  }
  return indexes;
}

const fold = (value: string) => value.normalize("NFC").toLowerCase();
/** "lets talk" finds "Let’s talk". */
export const foldWords = (value: string) => fold(value).replace(/['’]/g, "");

/** The letters of a picker label that a (possibly multi-word) query matched.
 * Empty when nothing matched in the label, or when folding changes its length
 * and indexes would no longer line up with the shown text. `wordsOnly` marks
 * whole words as {@link foldWords} finds them, never scattered letters. */
export function labelMatchIndexes(query: string, label: string, wordsOnly = false): ReadonlySet<number> {
  const folded = fold(label);
  const words = (wordsOnly ? foldWords(query) : fold(query)).split(/\s+/).filter(Boolean);
  if (!words.length || folded.length !== label.length) return new Set();
  const name = wordsOnly ? foldWords(label) : folded;
  const phrase = words.join(" ");
  const result = new Set<number>();
  // A label that starts with the whole phrase ranks by it (paletteMatchRank).
  const wanted = words.length > 1 && name.startsWith(phrase) ? [phrase] : words;
  for (const word of wanted)
    for (const index of nameMatchIndexes(word, name, !wordsOnly) ?? []) result.add(index);
  if (name === folded) return result;
  // Back to the shown letters; an apostrophe inside a match belongs to it.
  const shown = new Set<number>();
  let at = 0;
  for (let i = 0; i < folded.length; i++) {
    const dropped = folded[i] === "'" || folded[i] === "’";
    if (dropped ? result.has(at - 1) && result.has(at) : result.has(at)) shown.add(i);
    if (!dropped) at++;
  }
  return shown;
}
