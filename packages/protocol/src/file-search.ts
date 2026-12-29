import { z } from "zod";

/** Search the text inside a workspace's files, wherever they are.
 *
 * One search answers in pages, because a request has one answer and a person wants the first lines before the last file
 * is read: a request without a cursor starts a search and ends the same searcher's earlier one, and each answer but the
 * last names the cursor of the next. Files that Git ignores, files that hold secrets and binary files are never
 * searched, and lines come in folder order, so a later page only ever adds below. */
export const FILE_SEARCH_OPERATION = "file.search";
/** A search stops at this many matches, counting those that an answer can show. */
export const FILE_SEARCH_LIMIT = 2_000;
/** The error a cursor gets once its search is gone: start over. */
export const FILE_SEARCH_ENDED_CODE = "FILE_SEARCH_ENDED";
/** The error for a pattern the search tool can't read. */
export const FILE_SEARCH_PATTERN_CODE = "FILE_SEARCH_PATTERN";
/** The longest part of a line an answer carries, in UTF-16 units. */
export const FILE_SEARCH_LINE_LENGTH = 400;

export const FileSearchParamsSchema = z.object({
  workspaceId: z.string().min(1),
  query: z.string().min(1).max(1_000).refine((query) => !/[\0\r\n]/.test(query), "A search is one line."),
  matchCase: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  regex: z.boolean().optional(),
  /** Only files below one of these folders, from the workspace's folder: "src/auth". */
  folders: z.array(z.string().min(1).max(4_096)).max(50).optional(),
  /** Only files whose name ends in one of these: ".tsx". */
  endings: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** The window that asks. Its next search ends this one. */
  searcher: z.string().min(1).max(64),
  cursor: z.string().min(1).max(100).optional(),
}).strict();
export type FileSearchParams = z.infer<typeof FileSearchParamsSchema>;

/** Whether a search looks in this file. No folders means all folders, and no endings all files. */
export function fileSearchCovers({ folders, endings }: Pick<FileSearchParams, "folders" | "endings">, path: string): boolean {
  return (!folders?.length || folders.some((folder) => path.startsWith(`${folder}/`)))
    && (!endings?.length || endings.some((ending) => path.endsWith(ending)));
}

const count = z.number().int().nonnegative();
export const FileSearchHitSchema = z.object({
  /** From 1, as an editor counts them. */
  line: count.min(1),
  /** Where the first match starts in the whole line, from 1, in UTF-16 units. */
  column: count.min(1),
  /** The line, or the part around its first match when it is too long. */
  text: z.string().max(FILE_SEARCH_LINE_LENGTH),
  /** What matched in `text`: start and end, in UTF-16 units. */
  ranges: z.array(z.tuple([count, count])).min(1),
  /** How often the line matches, when that is more than `ranges` shows. */
  matches: count.optional(),
  /** `text` leaves out the start of the line. */
  cut: z.literal(true).optional(),
});
export type FileSearchHit = z.infer<typeof FileSearchHitSchema>;

export const FileSearchPageSchema = z.object({
  /** In folder order. A file can go on in the next page. */
  files: z.array(z.object({ path: z.string().min(1), hits: z.array(FileSearchHitSchema).min(1) })),
  /** Asks for what comes next. Absent on the last page. */
  cursor: z.string().max(100).optional(),
  /** On the last page: it stopped at the limit, and there may be more. */
  limited: z.literal(true).optional(),
});
export type FileSearchPage = z.infer<typeof FileSearchPageSchema>;

export const fileSearchHitMatches = (hit: FileSearchHit): number => hit.matches ?? hit.ranges.length;
