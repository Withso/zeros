// Windows refuses a command line longer than 32,767 characters, so Git reads
// that name a variable number of paths are split by length, not count. The
// budget leaves room for the Git executable, its options and `-C <root>`.
// Writes take their pathspecs on stdin instead, so they stay one command.
export const PATHSPEC_ARGUMENT_BUDGET = 24_000;

/** `specs` in order, in batches whose arguments total at most `budget` characters (one longer spec goes alone). */
export function pathspecBatches(specs: readonly string[], budget = PATHSPEC_ARGUMENT_BUDGET): string[][] {
  const batches: string[][] = [];
  let current: string[] = [], length = 0;
  for (const spec of specs) {
    // Each argument also costs a separating space and, quoted, two quotes.
    const cost = spec.length + 3;
    if (current.length && length + cost > budget) {
      batches.push(current);
      current = [];
      length = 0;
    }
    current.push(spec);
    length += cost;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** The arguments and stdin that pass `specs` to a Git write that accepts `--pathspec-from-file`. */
export function pathspecsOnStdin(specs: readonly string[]): { args: string[]; input: string } {
  return { args: ["--pathspec-from-file=-", "--pathspec-file-nul"], input: specs.map(spec => spec + "\0").join("") };
}
