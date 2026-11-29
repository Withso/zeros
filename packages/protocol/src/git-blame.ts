export interface GitBlameCommit {
  author: string;
  /** Milliseconds since the epoch. */
  authorTime: number;
  summary: string;
}
export interface GitBlameRange {
  sha: string;
  /** 1-based first line in the working-tree file. */
  start: number;
  count: number;
}
/** Lines with no range are not committed yet. */
export interface GitBlameResult {
  commits: Record<string, GitBlameCommit>;
  ranges: GitBlameRange[];
  /** Lines in the file Git annotated, so a reader can tell it from a later save. */
  lines: number;
}

export const EMPTY_GIT_BLAME: GitBlameResult = { commits: {}, ranges: [], lines: 0 };

/** The incremental format lists line ranges and commit metadata, never file
 *  content. A repository's textconv program is never run to produce it. */
export const GIT_BLAME_ARGS = ["blame", "--no-textconv", "--incremental", "--"] as const;

/** Git's refusals for a file or branch that has no history to annotate. */
export function isGitBlameUnavailable(stderr: string): boolean {
  return /no such path|no such ref|cannot stat path/i.test(stderr);
}

const ENTRY = /^([0-9a-f]{40}|[0-9a-f]{64}) (\d+) (\d+) (\d+)$/;

/** An author's address is left out: the gutter shows a name, date and summary. */
export function parseGitBlame(output: string): GitBlameResult {
  const commits: Record<string, GitBlameCommit> = {};
  const ranges: GitBlameRange[] = [];
  let sha: string | null = null, lines = 0;
  for (const line of output.split("\n")) {
    const entry = ENTRY.exec(line);
    if (entry) {
      const start = Number(entry[3]), count = Number(entry[4]);
      sha = null;
      if (start < 1 || count < 1) continue;
      lines = Math.max(lines, start + count - 1);
      if (/^0+$/.test(entry[1]!)) continue;
      sha = entry[1]!;
      ranges.push({ sha, start, count });
      continue;
    }
    if (!sha) continue;
    const space = line.indexOf(" ");
    const key = space < 0 ? line : line.slice(0, space), value = space < 0 ? "" : line.slice(space + 1);
    if (key === "filename") { sha = null; continue; }
    if (key !== "author" && key !== "author-time" && key !== "summary") continue;
    const commit = (commits[sha] ??= { author: "", authorTime: 0, summary: "" });
    if (key === "author") commit.author = value;
    else if (key === "author-time") commit.authorTime = (Number(value) || 0) * 1000;
    else commit.summary = value;
  }
  return { commits, ranges: ranges.sort((a, b) => a.start - b.start), lines };
}
