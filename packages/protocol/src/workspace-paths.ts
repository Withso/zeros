/** Shared ranking for filesystem mention search and the renderer's warm results.
 * Paths are workspace-relative POSIX strings; directory wire entries end in /. */
export interface WorkspaceEntry {
  path: string;
  kind: "file" | "folder";
}

export function normalizeWorkspacePathQuery(query: string): string {
  return query.trim().toLowerCase().replace(/^\.\//, "");
}

function isSubsequence(query: string, value: string): boolean {
  let from = 0;
  for (let i = 0; i < query.length; i++) {
    const found = value.indexOf(query[i], from);
    if (found === -1) return false;
    from = found + 1;
  }
  return true;
}

/** Name tiers shared by @-mention paths and the command palette. Lower is better. */
export const NAME_MATCH_TIER = {
  exact: 0,
  prefix: 1,
  wordPrefix: 2,
  substring: 3,
  fuzzy: 4,
} as const;

function wordPrefixIndex(query: string, name: string): number {
  for (let at = name.indexOf(query, 1); at !== -1; at = name.indexOf(query, at + 1)) {
    const before = name[at - 1];
    if (before === " " || before === "-" || before === "_" || before === "/" || before === ".") return at;
  }
  return -1;
}

/** Both arguments must already share one case and normalization form. null means no match. */
export function nameMatchTier(
  query: string,
  name: string,
  fuzzy = true,
): number | null {
  if (name.startsWith(query))
    return name.length === query.length ? NAME_MATCH_TIER.exact : NAME_MATCH_TIER.prefix;
  if (wordPrefixIndex(query, name) !== -1) return NAME_MATCH_TIER.wordPrefix;
  if (name.includes(query)) return NAME_MATCH_TIER.substring;
  return fuzzy && isSubsequence(query, name) ? NAME_MATCH_TIER.fuzzy : null;
}

const BASE_EXACT_SCORE = 0;
const BASE_PREFIX_SCORE = 1;
const BASE_WORD_PREFIX_SCORE = 2;

function baseNameScore(query: string, base: string): number | null {
  switch (nameMatchTier(query, base, false)) {
    case NAME_MATCH_TIER.exact:
      return BASE_EXACT_SCORE;
    case NAME_MATCH_TIER.prefix:
      return BASE_PREFIX_SCORE;
    case NAME_MATCH_TIER.wordPrefix:
      return BASE_WORD_PREFIX_SCORE;
    case NAME_MATCH_TIER.substring:
      return 10 + base.indexOf(query);
    default:
      return null;
  }
}

/** Lower is better; null means no match. */
export function workspacePathScore(
  query: string,
  entry: WorkspaceEntry,
): number | null {
  const full = entry.path.toLowerCase();
  const base = full.slice(full.lastIndexOf("/") + 1);
  return scorePath(query, full, base, entry.kind);
}

function scorePath(
  query: string,
  full: string,
  base: string,
  kind: WorkspaceEntry["kind"],
  fuzzy = true,
): number | null {
  if (!query) return kind === "file" ? 0 : 1;
  // A trailing slash gives the matching folder itself top rank.
  if (
    kind === "folder" &&
    query.endsWith("/") &&
    (query === `${full}/` || query === `${base}/`)
  )
    return 0;
  const baseScore = baseNameScore(query, base);
  if (baseScore !== null) return baseScore;
  const fi = full.indexOf(query);
  if (fi >= 0) return 60 + fi;
  if (!fuzzy) return null;
  if (isSubsequence(query, base)) return 200;
  if (isSubsequence(query, full)) return 400;
  return null;
}

/** Indexes into `entry.path` of the letters that earned its score, following
 * the same tiers as {@link workspacePathScore} so the highlighted letters
 * explain the rank. `[]` means nothing to highlight (empty query, or a path
 * whose lowercase form changes length); null means no match. */
export function workspacePathMatch(
  query: string,
  entry: WorkspaceEntry,
): number[] | null {
  const full = entry.path.toLowerCase();
  const baseStart = full.lastIndexOf("/") + 1;
  const base = full.slice(baseStart);
  if (scorePath(query, full, base, entry.kind) === null) return null;
  if (!query || full.length !== entry.path.length) return [];
  const run = (from: number, length: number) =>
    Array.from({ length }, (_, i) => from + i);
  if (entry.kind === "folder" && query.endsWith("/")) {
    if (query === `${full}/`) return run(0, full.length);
    if (query === `${base}/`) return run(baseStart, base.length);
  }
  const word = base.startsWith(query) ? 0 : wordPrefixIndex(query, base);
  const bi = word !== -1 ? word : base.indexOf(query);
  if (bi >= 0) return run(baseStart + bi, query.length);
  const fi = full.indexOf(query);
  if (fi >= 0) return run(fi, query.length);
  return subsequence(query, base, baseStart) ?? subsequence(query, full, 0) ?? [];
}

function subsequence(query: string, value: string, offset: number): number[] | null {
  const indexes: number[] = [];
  let from = 0;
  for (let i = 0; i < query.length; i++) {
    const found = value.indexOf(query[i], from);
    if (found === -1) return null;
    indexes.push(offset + found);
    from = found + 1;
  }
  return indexes;
}

export interface ScoredWorkspaceEntry {
  entry: WorkspaceEntry;
  score: number;
}

export function compareWorkspaceEntries(
  a: ScoredWorkspaceEntry,
  b: ScoredWorkspaceEntry,
): number {
  if (a.score !== b.score) return a.score - b.score;
  const depth = a.entry.path.split("/").length - b.entry.path.split("/").length;
  if (depth) return depth;
  return comparePathNames(a.entry.path, b.entry.path);
}

function comparePathNames(a: string, b: string): number {
  const length = a.length - b.length;
  if (length) return length;
  return a.localeCompare(b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** Rank project files ahead of saved dependencies before applying a Cloud result limit. */
export function rankCloudFilePaths(paths: readonly string[], rawQuery: string, limit: number): string[] {
  if (limit <= 0) return [];
  const query = normalizeWorkspacePathQuery(rawQuery);
  const fuzzy = query.length >= 2;
  type Match = { path: string; dependency: number; score: number; depth: number };
  const compareRank = (dependency: number, score: number, b: Match) => dependency - b.dependency || score - b.score;
  const compare = (a: Match, b: Match) => compareRank(a.dependency, a.score, b) || a.depth - b.depth || comparePathNames(a.path, b.path);
  // Reuse the candidate and evicted records. The max-heap keeps the worst retained match at its root.
  const best: Match[] = [];
  let candidate: Match = { path: "", dependency: 0, score: 0, depth: 0 };
  for (const path of paths) {
    const full = path.toLowerCase();
    const score = scorePath(query, full, full.slice(full.lastIndexOf("/") + 1), "file", fuzzy);
    if (score === null) continue;
    const dependency = Number(/(?:^|\/)node_modules\//.test(path));
    if (best.length === limit && compareRank(dependency, score, best[0]!) > 0) continue;
    let depth = 0;
    for (let i = path.indexOf("/"); i !== -1; i = path.indexOf("/", i + 1)) depth++;
    candidate.path = path;
    candidate.dependency = dependency;
    candidate.score = score;
    candidate.depth = depth;
    if (best.length < limit) {
      let i = best.length;
      while (i > 0) {
        const parent = (i - 1) >>> 1;
        if (compare(best[parent]!, candidate) >= 0) break;
        best[i] = best[parent]!;
        i = parent;
      }
      best[i] = candidate;
      candidate = { path: "", dependency: 0, score: 0, depth: 0 };
    } else if (compare(candidate, best[0]!) < 0) {
      const evicted = best[0]!;
      let i = 0;
      for (let child = 1; child < best.length; child = i * 2 + 1) {
        if (child + 1 < best.length && compare(best[child]!, best[child + 1]!) < 0) child++;
        if (compare(candidate, best[child]!) >= 0) break;
        best[i] = best[child]!;
        i = child;
      }
      best[i] = candidate;
      candidate = evicted;
    }
  }
  return best.sort(compare).map(({ path }) => path);
}

/** Immutable, reusable name index. Normalize and sort tie-breaks once, then
 * retain only the best window while matching. A keystroke never sorts the
 * repository, allocates a scored object per match, or lowercases every path. */
export class WorkspacePathIndex {
  private readonly entries: Array<{
    entry: WorkspaceEntry;
    full: string;
    base: string;
    depth: number;
  }>;
  private readonly names: string;
  private readonly paths: string;
  private readonly nameOffsets: Uint32Array;
  private readonly pathOffsets: Uint32Array;
  private readonly results = new Map<string, WorkspaceEntry[]>();
  /** Conservative retained string/object estimate for bounded owner caches. */
  readonly weight: number;

  constructor(entries: Iterable<WorkspaceEntry>) {
    this.entries = Array.from(entries, (entry) => {
      const full = entry.path.toLowerCase();
      const base = full.slice(full.lastIndexOf("/") + 1);
      return {
        entry,
        full,
        base,
        depth: full.split("/").length,
      };
    }).sort(
      (a, b) =>
        a.depth - b.depth ||
        a.entry.path.length - b.entry.path.length ||
        a.entry.path.localeCompare(b.entry.path) ||
        (a.entry.path < b.entry.path
          ? -1
          : a.entry.path > b.entry.path
            ? 1
            : 0),
    );
    [this.names, this.nameOffsets] = this.corpus("base");
    [this.paths, this.pathOffsets] = this.corpus("full");
    this.weight =
      this.entries.reduce(
        (sum, { full, base }) => sum + 192 + full.length * 4 + base.length * 2,
        0,
      ) +
      (this.names.length + this.paths.length) * 2 +
      this.nameOffsets.byteLength +
      this.pathOffsets.byteLength;
  }

  private corpus(field: "base" | "full"): [string, Uint32Array] {
    const offsets = new Uint32Array(this.entries.length + 1);
    let position = 1;
    const values = this.entries.map((entry, i) => {
      offsets[i] = position;
      position += entry[field].length + 1;
      return entry[field];
    });
    offsets[this.entries.length] = position;
    values.unshift("");
    values.push("");
    return [values.join("\0"), offsets];
  }

  /** Native substring search skips nonmatching names entirely. Offsets map a
   * match back to its entry without allocating strings or per-query postings. */
  private scan(
    corpus: string,
    offsets: Uint32Array,
    pattern: string,
    boundary: boolean,
    visit: (index: number) => boolean,
  ): boolean {
    let from = 0;
    for (;;) {
      const hit = corpus.indexOf(pattern, from);
      if (hit === -1) return false;
      const position = hit + (boundary ? 1 : 0);
      const index = this.entryAt(offsets, position);
      if (visit(index)) return true;
      from = offsets[index + 1] - 1;
    }
  }

  private entryAt(offsets: Uint32Array, position: number): number {
    let lo = 0;
    let hi = this.entries.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (offsets[mid] <= position) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  private scanFuzzy(
    corpus: string,
    offsets: Uint32Array,
    query: string,
    visit: (index: number) => boolean,
  ): void {
    // Exclude the delimiter and the next required character from each gap so matches stay unambiguous; escape each query unit so it is never regexp syntax.
    if (query.length > 256) {
      for (let i = 0; i < this.entries.length; i++) {
        if (
          isSubsequence(query, corpus.slice(offsets[i], offsets[i + 1] - 1)) &&
          visit(i)
        )
          break;
      }
      return;
    }
    let source = "\\0";
    for (let i = 0; i < query.length; i++) {
      const char = `\\u${query.charCodeAt(i).toString(16).padStart(4, "0")}`;
      source += `[^\\0${char}]*${char}`;
    }
    const pattern = new RegExp(`${source}[^\\0]*\\0`, "g");
    for (
      let match = pattern.exec(corpus);
      match;
      match = pattern.exec(corpus)
    ) {
      if (visit(this.entryAt(offsets, match.index + 1))) break;
      pattern.lastIndex -= 1; // adjoining names share their NUL boundary
    }
  }

  search(query: string, limit = 64): WorkspaceEntry[] {
    const cap = Math.min(20_000, Math.max(0, Math.floor(limit)));
    if (!Number.isFinite(cap) || cap === 0) return [];
    const q = normalizeWorkspacePathQuery(query);
    if (q.includes("\0") || this.entries.length === 0) return [];
    const key = JSON.stringify([q, cap]);
    const cached = this.results.get(key);
    if (cached) return cached;
    const best: number[] = [];
    const scores: number[] = [];
    const selected = new Set<number>();
    const complete = (minimum: number, through = -1) =>
      best.length === cap &&
      (scores[cap - 1] < minimum ||
        (scores[cap - 1] === minimum && best[cap - 1] <= through));
    const add = (index: number, score: number) => {
      if (
        selected.has(index) ||
        (best.length === cap &&
          (score > scores[cap - 1] ||
            (score === scores[cap - 1] && index >= best[cap - 1])))
      )
        return;
      let lo = 0;
      let hi = scores.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (scores[mid] < score || (scores[mid] === score && best[mid] < index))
          lo = mid + 1;
        else hi = mid;
      }
      best.splice(lo, 0, index);
      scores.splice(lo, 0, score);
      selected.add(index);
      if (best.length > cap) {
        selected.delete(best.pop()!);
        scores.pop();
      }
    };
    const finish = () => {
      const result = best.map((index) => this.entries[index].entry);
      // Large legacy listing limits must not multiply retained index memory.
      if (cap <= 64) {
        this.results.set(key, result);
        if (this.results.size > 32)
          this.results.delete(this.results.keys().next().value!);
      }
      return result;
    };
    if (!q) {
      for (let i = 0; i < this.entries.length; i++) {
        add(i, this.entries[i].entry.kind === "file" ? 0 : 1);
        if (complete(0, i)) break;
      }
      return finish();
    }

    const folderQuery = q.endsWith("/") ? q.slice(0, -1) : null;
    const folderMatch = (i: number) =>
      folderQuery !== null &&
      this.entries[i].entry.kind === "folder" &&
      (this.entries[i].full === folderQuery ||
        this.entries[i].base === folderQuery);
    if (folderQuery !== null) {
      const acceptFolder = (i: number) => {
        if (folderMatch(i)) add(i, 0);
        return false;
      };
      this.scan(
        this.names,
        this.nameOffsets,
        `\0${folderQuery}\0`,
        true,
        acceptFolder,
      );
      this.scan(
        this.paths,
        this.pathOffsets,
        `\0${folderQuery}\0`,
        true,
        acceptFolder,
      );
    }
    this.scan(this.names, this.nameOffsets, `\0${q}\0`, true, (i) => {
      add(i, 0);
      return complete(0, i);
    });
    if (complete(1)) return finish();
    this.scan(this.names, this.nameOffsets, `\0${q}`, true, (i) => {
      add(i, this.entries[i].base === q ? 0 : 1);
      return complete(1, i);
    });
    if (complete(BASE_WORD_PREFIX_SCORE)) return finish();
    this.scan(this.names, this.nameOffsets, q, false, (i) => {
      add(i, baseNameScore(q, this.entries[i].base)!);
      return false;
    });
    if (complete(60)) return finish();
    this.scan(this.paths, this.pathOffsets, q, false, (i) => {
      const { full, base } = this.entries[i];
      if (!base.includes(q) && !folderMatch(i)) add(i, 60 + full.indexOf(q));
      return complete(60, i);
    });
    if (complete(200)) return finish();

    // Stop when later entries with the same score cannot improve the bounded result window.
    this.scanFuzzy(this.names, this.nameOffsets, q, (i) => {
      if (complete(200, i)) return true;
      const entry = this.entries[i];
      if (!entry.full.includes(q) && !folderMatch(i)) add(i, 200);
      return false;
    });
    if (complete(400)) return finish();
    this.scanFuzzy(this.paths, this.pathOffsets, q, (i) => {
      if (complete(400, i)) return true;
      const entry = this.entries[i];
      if (
        !entry.full.includes(q) &&
        !isSubsequence(q, entry.base) &&
        !folderMatch(i)
      ) {
        add(i, 400);
      }
      return false;
    });
    return finish();
  }
}

export { isSensitiveWorkspacePath } from "./workspace-sensitive-paths";
