import { FILE_SEARCH_LIMIT, fileSearchHitMatches, type FileSearchHit, type FileSearchPage } from "@zeros/protocol/file-search";

export interface FileSearchOptions {
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}
export const NO_OPTIONS: FileSearchOptions = { matchCase: false, wholeWord: false, regex: false };

/** What one search looks for. */
export interface FileSearchQuery extends FileSearchOptions {
  text: string;
}
export const sameQuery = (a: FileSearchQuery, b: FileSearchQuery): boolean =>
  a.text === b.text && a.matchCase === b.matchCase && a.wholeWord === b.wholeWord && a.regex === b.regex;

export interface FoundFile {
  path: string;
  hits: readonly FileSearchHit[];
}
/** What a search has found so far. */
export interface FileSearchFound {
  query: FileSearchQuery;
  files: readonly FoundFile[];
  /** It stopped at the limit, and there may be more. */
  limited: boolean;
  /** Of a workspace of several, those looked through so far. Each one's files start with its folder. */
  repositories?: readonly { folder: string; failed: boolean }[];
}

/** Pages come in folder order, and a file can go on in the next one. */
export function addPage(files: readonly FoundFile[], page: FileSearchPage): readonly FoundFile[] {
  const [first, ...others] = page.files, last = files.at(-1);
  if (!first) return files;
  return first.path === last?.path
    ? [...files.slice(0, -1), { path: last.path, hits: [...last.hits, ...first.hits] }, ...others]
    : [...files, ...page.files];
}

/** What one repository's search has found so far. */
export interface FileSearchPart {
  /** Its folder in a workspace of several. */
  folder: string | null;
  files: readonly FoundFile[];
  over: boolean;
  limited: boolean;
  error?: unknown;
}

/** The repositories one after the other, up to the first that still searches, so that a row never moves down.
 * The limit is for all of them together. */
export function joinParts(query: FileSearchQuery, parts: readonly FileSearchPart[]): FileSearchFound {
  const files: FoundFile[] = [], repositories: { folder: string; failed: boolean }[] = [];
  let left = FILE_SEARCH_LIMIT, limited = false;
  for (const part of parts) {
    if (part.folder !== null) repositories.push({ folder: part.folder, failed: part.error !== undefined });
    for (const file of part.files) {
      const hits: FileSearchHit[] = [];
      for (const hit of file.hits) {
        if (left <= 0) break;
        hits.push(hit.ranges.length > left ? { ...hit, ranges: hit.ranges.slice(0, left) } : hit);
        left -= hit.ranges.length;
      }
      if (hits.length) files.push(hits.length < file.hits.length ? { ...file, hits } : file);
      if (hits.length < file.hits.length || left < 0) limited = true;
      if (limited) break;
    }
    limited ||= part.limited;
    if (limited || !part.over) break;
  }
  return { query, files, limited, ...(repositories.length ? { repositories } : {}) };
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
export const fileMatches = ({ hits }: FoundFile): number => hits.reduce((sum, hit) => sum + fileSearchHitMatches(hit), 0);

/** "25 matches in 5 files" */
export const countLabel = (files: readonly FoundFile[]): string =>
  `${plural(files.reduce((sum, file) => sum + fileMatches(file), 0), "match", "matches")} in ${plural(files.length, "file", "files")}`;

const OPTION_NAMES = { matchCase: "Match case", wholeWord: "Whole word", regex: "Regular expression" } as const;
/** "No matches for “cokie” with Match case on" */
export function noMatchesLabel(query: FileSearchQuery): string {
  const on = (["matchCase", "wholeWord", "regex"] as const).filter((option) => query[option]).map((option) => OPTION_NAMES[option]);
  const names = on.length > 1 ? `${on.slice(0, -1).join(", ")} and ${on.at(-1)}` : on[0];
  return `No matches for “${query.text}”${names ? ` with ${names} on` : ""}`;
}

/** A line of the list. A file whose lines are folded away counts as one of them. */
export type FileSearchRow =
  | { kind: "file"; id: string; file: FoundFile; folded: boolean; position: number; repository?: string }
  | { kind: "line"; id: string; file: FoundFile; hit: FileSearchHit; position: number };
/** Above the files of each repository, where a workspace has several. */
export interface RepositoryRow {
  kind: "repository";
  id: string;
  folder: string;
  files: readonly FoundFile[];
  failed: boolean;
}
export type ListRow = FileSearchRow | RepositoryRow;

export function searchRows({ files, repositories }: Pick<FileSearchFound, "files" | "repositories">, folded: ReadonlySet<string>): ListRow[] {
  const rows = (some: readonly FoundFile[], repository?: string) => some.flatMap((file, index): FileSearchRow[] => {
    const isFolded = folded.has(file.path);
    const name: FileSearchRow = { kind: "file", id: file.path, file, folded: isFolded, position: index + 1, repository };
    return isFolded ? [name] : [name, ...file.hits.map((hit, at): FileSearchRow =>
      ({ kind: "line", id: lineId(file.path, hit), file, hit, position: at + 1 }))];
  });
  if (!repositories) return rows(files);
  return repositories.flatMap(({ folder, failed }): ListRow[] => {
    const own = files.filter(({ path }) => path.startsWith(`${folder}/`));
    return own.length || failed ? [{ kind: "repository", id: `${folder}/`, folder, files: own, failed }, ...rows(own, folder)] : [];
  });
}
export const lineId = (path: string, { line }: FileSearchHit): string => `${path}:${line}`;

/** The arrow keys pass over the name of a repository, and of a file whose lines show. */
export const canSelect = (row: ListRow | undefined): row is FileSearchRow =>
  !!row && row.kind !== "repository" && (row.kind === "line" || row.folded);

/** The selected row's place: the one it was, else the first there is. -1 without rows. */
export function selectedIndex(rows: readonly ListRow[], id: string | null): number {
  const index = rows.findIndex((row) => row.id === id && canSelect(row));
  return index < 0 ? rows.findIndex(canSelect) : index;
}

/** Where ↑ and ↓ go. Stays at either end. */
export function stepRow(rows: readonly ListRow[], from: number, direction: 1 | -1): number {
  for (let at = from + direction; rows[at]; at += direction) if (canSelect(rows[at])) return at;
  return from;
}

/** Where ⌘↑ and ⌘↓ go: to the first row of a file, up to that of its own file first. */
export function stepFile(rows: readonly ListRow[], from: number, direction: 1 | -1): number {
  const starts = rows.flatMap((row, index) => (row.kind === "file" ? [row.folded ? index : index + 1] : []));
  return (direction > 0 ? starts.find((start) => start > from) : starts.filter((start) => start < from).at(-1)) ?? from;
}

/** Room for the match and some of what follows it in a narrow row. */
const LEAD_LENGTH = 62;
const LEAD_KEPT = 22;
const SHOWN_LENGTH = 240;

/** A line as the list shows it: without its indent, and from shortly before its first match when that is far to the right. */
export function shownLine({ text, ranges, cut }: FileSearchHit): { text: string; ranges: [number, number][] } {
  const indent = cut ? 0 : Math.min(text.length - text.trimStart().length, ranges[0]![0]);
  const first = ranges[0]![0];
  let from = first - indent > LEAD_LENGTH ? first - LEAD_KEPT : indent;
  while (from < first && /[\s\uDC00-\uDFFF]/.test(text[from]!)) from += 1;
  const lead = cut || from > indent ? "…" : "", shift = from - lead.length;
  return {
    text: lead + text.slice(from, from + SHOWN_LENGTH),
    ranges: ranges.filter(([start]) => start < from + SHOWN_LENGTH)
      .map(([start, end]) => [start - shift, Math.min(end, from + SHOWN_LENGTH) - shift]),
  };
}
