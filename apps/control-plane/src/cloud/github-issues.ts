// GitHub issues for Create: how they are listed, searched and read, with the
// person's own access. The desktop reads with packages/protocol/src/github-issues.ts,
// the independently deployed control plane with its copy in cloud/github-issues.ts,
// whose test keeps the two the same.
import { z } from "zod";

const LIST_LIMIT = 50;
/** Open pull requests count here too, so a list can need more rows than it shows. */
const LIST_ROWS = 300;
const COMMENT_LIMIT = 100;
/** Hidden comments are left out, and an issue can have thousands of them. */
const COMMENT_ROWS = 300;
const SMALL_PAGE = 20;
/** GitHub refuses a search of more than 256 characters. */
const SEARCH_WORDS_LIMIT = 256;
/** GitHub keeps an issue or a comment under 65,536 characters, so this cuts one only if that grows. */
const TEXT_LIMIT = 140_000;
/** Everything a file keeps of one issue: its text first, then the newest comments that still fit. */
const ISSUE_LIMIT = 250_000;

export const GithubIssueNumberSchema = z.number().int().positive().max(2_147_483_647);
export const GITHUB_ISSUE_SEARCH_LIMIT = 200;
/** What the person typed. */
export const GithubIssueSearchSchema = z.string().max(GITHUB_ISSUE_SEARCH_LIMIT);
const date = z.iso.datetime({ offset: true });
const login = z.string().min(1).max(105);
const title = z.string().max(1_000);

export const GithubIssueListSchema = z.object({
  /** Newest first. */
  issues: z.array(z.object({ number: GithubIssueNumberSchema, title, createdAt: date })).max(LIST_LIMIT),
  /** The repository has issues turned off. */
  off: z.literal(true).optional(),
  /** Older open issues exist, which only a search finds. */
  more: z.literal(true).optional(),
});
export type GithubIssueList = z.infer<typeof GithubIssueListSchema>;
export type GithubIssueRow = GithubIssueList["issues"][number];

export const GithubIssueSchema = z.object({
  number: GithubIssueNumberSchema,
  title,
  url: z.string().max(300).regex(/^https:\/\/\S+$/),
  state: z.enum(["open", "closed"]),
  /** Null for a deleted account. */
  author: login.nullable(),
  createdAt: date,
  labels: z.array(z.string().max(100)).max(100),
  body: z.string().max(TEXT_LIMIT),
  /** The body was longer than what is kept. */
  cut: z.literal(true).optional(),
  /** The newest comments, oldest first. */
  comments: z.array(z.object({ author: login.nullable(), createdAt: date, body: z.string().max(TEXT_LIMIT) })).max(COMMENT_LIMIT),
  /** Earlier comments that were left out. */
  omittedComments: z.number().int().nonnegative(),
});
export type GithubIssue = z.infer<typeof GithubIssueSchema>;

/** One GitHub REST read with the person's own access. Null when the answer is too large to take in, or nothing is there any more. */
export type GithubIssueRead = <T>(path: string, schema: z.ZodType<T>) => Promise<T | null>;
export interface GithubIssueRepository {
  /** `/repositories/<id>` or `/repos/<owner>/<name>`. */
  path: string;
  /** The current `owner/name`; search and links don't follow a rename. */
  fullName: string;
  hasIssues: boolean;
}

const rowSchema = z.object({ number: GithubIssueNumberSchema, title: z.string(), created_at: date, pull_request: z.unknown().optional() });
type Row = z.infer<typeof rowSchema>;
interface Page { items: Row[]; total_count?: number; incomplete_results?: boolean | undefined }
const listSchema = z.array(rowSchema).max(100).transform((items): Page => ({ items }));
const foundSchema = z.object({ items: z.array(rowSchema).max(100), total_count: z.number(), incomplete_results: z.boolean().optional() });
const user = z.object({ login }).nullish();
const issueSchema = rowSchema.extend({
  html_url: z.string(), state: z.enum(["open", "closed"]), user, body: z.string().nullish(), comments: z.number().int().nonnegative(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string().nullish() })])),
});
const commentsSchema = z.array(z.object({ user, created_at: date, body: z.string().nullish(), minimized: z.unknown().optional() })).max(100);

/** Never leaves half of a surrogate pair at the end. */
const cut = (text: string, limit: number) => text.length > limit ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "") : text;
const listed = (row: Row): GithubIssueRow => ({ number: row.number, title: cut(row.title, 1_000), createdAt: row.created_at });
/** GitHub counts a pull request as an issue. */
const isIssue = (row: { pull_request?: unknown }) => row.pull_request === undefined || row.pull_request === null;

/** Rows from the start of a list or a search. They carry their whole text, so where a page is too large,
 *  smaller ones are asked for. Null when those are too large as well. */
async function readRows(read: GithubIssueRead, path: string, schema: z.ZodType<Page>, pageSize: number, enough: (rows: Row[]) => boolean) {
  const rows: Row[] = [];
  for (let size = pageSize; ;) {
    const page = await read(`${path}&per_page=${size}&page=${rows.length / size + 1}`, schema);
    if (page) {
      rows.push(...page.items);
      const ended = page.items.length < size;
      if (ended || enough(rows)) return { rows, ended, found: page.total_count ?? 0, unfinished: page.incomplete_results };
    } else if (size > SMALL_PAGE) size = SMALL_PAGE;
    else return null;
  }
}

/** The repository's newest open issues, or the open ones whose title has every typed word or whose number was typed.
 *  Null when GitHub's answer can't be used. */
export async function readGithubIssueList(read: GithubIssueRead, repository: GithubIssueRepository, typed = ""): Promise<GithubIssueList | null> {
  if (!repository.hasIssues) return { issues: [], off: true };
  // Each word is quoted, so GitHub never reads one as a qualifier such as repo: or author:.
  let words = "";
  for (const word of typed.replace(/["\\]/g, " ").split(/\s+/).filter(Boolean)) if (words.length + word.length + 3 <= SEARCH_WORDS_LIMIT) words += ` "${word}"`;
  if (words) {
    const query = new URLSearchParams({ q: `repo:${repository.fullName} is:issue is:open in:title${words}`, sort: "created", order: "desc" });
    const number = GithubIssueNumberSchema.safeParse(Number(/^#?([0-9]{1,10})$/.exec(typed.trim())?.[1])).data;
    // Most numbers belong to a pull request or to nothing.
    const exact = number ? readIssue(read, repository, number).catch(() => null) : Promise.resolve(null);
    const search = await readRows(read, `/search/issues?${query}`, foundSchema, LIST_LIMIT, rows => rows.length >= LIST_LIMIT)
      .catch(async (error: unknown) => { if ((await exact)?.state === "open") return null; throw error; });
    const its = await exact, first = its?.state === "open" ? its : null;
    if (!first && (!search || (search.unfinished && search.rows.length === 0))) return null;
    const rows = [...first ? [first] : [], ...(search?.rows ?? []).filter(row => isIssue(row) && row.number !== its?.number)];
    return { issues: rows.slice(0, LIST_LIMIT).map(listed), ...(search && search.found > LIST_LIMIT ? { more: true } : {}) };
  }
  const list = await readRows(read, `${repository.path}/issues?state=open&sort=created&direction=desc`, listSchema, 100,
    rows => rows.length >= LIST_ROWS || rows.filter(isIssue).length > LIST_LIMIT);
  if (!list) return null;
  const issues = list.rows.filter(isIssue);
  return { issues: issues.slice(0, LIST_LIMIT).map(listed), ...(!list.ended || issues.length > LIST_LIMIT ? { more: true } : {}) };
}

async function readIssue(read: GithubIssueRead, repository: GithubIssueRepository, number: number) {
  const row = await read(`${repository.path}/issues/${number}`, issueSchema);
  // An issue moved to another repository answers from there.
  return row && isIssue(row) && row.html_url.toLowerCase() === `https://github.com/${repository.fullName}/issues/${number}`.toLowerCase() ? row : null;
}

/** One issue with its newest comments. Null when this repository has no such issue, or not any more. */
export async function readGithubIssue(read: GithubIssueRead, repository: GithubIssueRepository, number: number): Promise<GithubIssue | null> {
  const row = await readIssue(read, repository, number);
  if (!row) return null;
  const body = cut(row.body ?? "", TEXT_LIMIT), comments: GithubIssue["comments"] = [];
  let room = ISSUE_LIMIT - body.length, seen = 0;
  // GitHub lists comments oldest first, so the newest are on the last pages. `left`: those before the pages that were read.
  pages: for (let size = 60, left = row.comments; left > 0 && row.comments - left < COMMENT_ROWS;) {
    const page = Math.ceil(left / size), rows = await read(`${repository.path}/issues/${number}/comments?per_page=${size}&page=${page}`, commentsSchema);
    if (!rows) {
      if (size === SMALL_PAGE) break;
      size = SMALL_PAGE;
      continue;
    }
    left = (page - 1) * size;
    for (const comment of rows.reverse()) {
      const text = cut(comment.body ?? "", TEXT_LIMIT);
      if (comments.length === COMMENT_LIMIT || text.length > room) break pages;
      seen++;
      // Hidden on GitHub as spam, abuse, outdated or resolved.
      if (comment.minimized) continue;
      room -= text.length;
      comments.unshift({ author: comment.user?.login ?? null, createdAt: comment.created_at, body: text });
    }
  }
  return {
    number, title: cut(row.title, 1_000), url: row.html_url, state: row.state, author: row.user?.login ?? null, createdAt: row.created_at,
    labels: row.labels.flatMap(label => (typeof label === "string" ? label : label.name) || []).slice(0, 100).map(label => cut(label, 100)),
    body, ...((row.body ?? "").length > TEXT_LIMIT ? { cut: true } : {}), comments, omittedComments: Math.max(0, row.comments - seen),
  };
}
