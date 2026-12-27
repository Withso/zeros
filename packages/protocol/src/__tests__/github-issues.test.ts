import { describe, expect, it } from "vitest";
import { GithubIssueListSchema, GithubIssueSchema, readGithubIssue, readGithubIssueList, type GithubIssueRead } from "../github-issues";

const repository = { path: "/repositories/42", fullName: "Acme/Atlas", hasIssues: true };
const created = "2026-12-20T10:00:00Z";
const row = (number: number, extra: Record<string, unknown> = {}) => ({ number, title: `Issue ${number}`, created_at: created, ...extra });
const whole = (number: number, extra: Record<string, unknown> = {}) => row(number, {
  html_url: `https://github.com/acme/atlas/issues/${number}`, state: "open", user: { login: "mira" }, body: "It fails.", comments: 0, labels: [], ...extra });
const said = (index: number, extra: Record<string, unknown> = {}) => ({ user: { login: "sam" }, created_at: created, body: `Comment ${index}`, ...extra });

/** GitHub as a function from path to answer. `undefined`: it fails. `null`: the answer is too large, or nothing is there. */
function github(answers: Record<string, unknown> | ((path: string) => unknown)) {
  const asked: string[] = [];
  const read: GithubIssueRead = async (path, schema) => {
    asked.push(path);
    const answer = typeof answers === "function" ? answers(path) : answers[path];
    if (answer === undefined) throw new Error("GitHub failed");
    return answer === null ? null : schema.parse(answer);
  };
  return { asked, read };
}
const page = (number: number) => `/repositories/42/issues?state=open&sort=created&direction=desc&per_page=100&page=${number}`;
const comments = (number: number, at: number) => `/repositories/42/issues/${number}/comments?per_page=60&page=${at}`;
/** One page of these rows, as the path asks for it. */
const paged = (path: string, rows: unknown[]) => { const at = new URLSearchParams(path.split("?")[1]), size = Number(at.get("per_page")); return rows.slice((Number(at.get("page")) - 1) * size, Number(at.get("page")) * size); };
/** The same from a server whose answers may hold only so many rows. */
const heavy = (path: string, rows: unknown[], most: number) => { const page = paged(path, rows); return page.length > most ? null : page; };
const searched = (path: string) => new URLSearchParams(path.split("?")[1]).get("q");

describe("a repository's open issues", () => {
  it("leaves pull requests out and says when that is all", async () => {
    const { asked, read } = github({ [page(1)]: [row(9), row(8, { pull_request: { url: "x" } }), row(7)] });
    const list = await readGithubIssueList(read, repository);
    expect(list).toEqual({ issues: [{ number: 9, title: "Issue 9", createdAt: created }, { number: 7, title: "Issue 7", createdAt: created }] });
    expect(GithubIssueListSchema.parse(list)).toEqual(list);
    expect(asked).toEqual([page(1)]);
  });

  it("reads on past pages of pull requests, and stops at fifty issues or three pages", async () => {
    const pulls = Array.from({ length: 98 }, (_, index) => row(1_000 - index, { pull_request: {} }));
    const few = github(path => path === page(4) ? undefined : [...pulls, row(2), row(1)]);
    const list = await readGithubIssueList(few.read, repository);
    expect(few.asked).toEqual([page(1), page(2), page(3)]);
    expect(list).toMatchObject({ more: true, issues: { length: 6 } });
    const many = github({ [page(1)]: Array.from({ length: 100 }, (_, index) => row(200 - index)) });
    const newest = (await readGithubIssueList(many.read, repository))!;
    expect(newest.issues).toHaveLength(50);
    expect(newest).toMatchObject({ more: true, issues: { 0: { number: 200 }, 49: { number: 151 } } });
    expect(many.asked).toEqual([page(1)]);
  });

  it("asks for smaller pages where the text of a large one is too much, and never calls such a list empty", async () => {
    const rows = [...Array.from({ length: 40 }, (_, index) => row(100 - index, { pull_request: {} })), row(5), row(4)];
    const { asked, read } = github(path => heavy(path, rows, 30));
    expect(await readGithubIssueList(read, repository)).toEqual({ issues: [5, 4].map(number => ({ number, title: `Issue ${number}`, createdAt: created })) });
    expect(asked.map(path => path.split("per_page=")[1])).toEqual(["100&page=1", "20&page=1", "20&page=2", "20&page=3"]);
    // The first hundred were fine, the next are not: it goes on where it was.
    const later = Array.from({ length: 130 }, (_, index) => row(500 - index, index < 110 ? { pull_request: {} } : {}));
    const issues = (await readGithubIssueList(github(path => path.includes("per_page=100&page=2") ? null : paged(path, later)).read, repository))!;
    expect([issues.more, issues.issues.map(issue => issue.number)]).toEqual([undefined, later.slice(110).map(issue => issue.number)]);
    expect(await readGithubIssueList(github(() => null).read, repository)).toBeNull();
    expect(await readGithubIssueList(github(() => null).read, repository, "login")).toBeNull();
  });

  it("asks nothing where issues are off", async () => {
    const { asked, read } = github({});
    expect(await readGithubIssueList(read, { ...repository, hasIssues: false }, "login")).toEqual({ issues: [], off: true });
    expect(asked).toEqual([]);
  });

  it("cuts a long title without leaving half a character", async () => {
    const { read } = github({ [page(1)]: [row(9, { title: "x".repeat(999) + "😀" })] });
    expect((await readGithubIssueList(read, repository))!.issues[0]!.title).toBe("x".repeat(999));
  });
});

describe("searching them", () => {
  const search = (items: unknown[], total = items.length) => ({ items, total_count: total });
  it("asks for every typed word in the title, and none of them is read as a qualifier", async () => {
    const { asked, read } = github(() => search([row(3), row(2, { pull_request: {} })]));
    expect(await readGithubIssueList(read, repository, ' login repo:other/secret "is:pr\\ ')).toEqual({ issues: [{ number: 3, title: "Issue 3", createdAt: created }] });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatch(/^\/search\/issues\?/);
    expect(searched(asked[0]!)).toBe('repo:Acme/Atlas is:issue is:open in:title "login" "repo:other/secret" "is:pr"');
  });

  it("keeps to the length GitHub takes, whatever was typed", async () => {
    const { asked, read } = github(() => search([]));
    await readGithubIssueList(read, repository, Array.from({ length: 48 }, () => "abc").join(" "));
    const words = searched(asked[0]!)!.split("in:title ")[1]!;
    expect(words.length).toBeLessThanOrEqual(256);
    expect(words).toMatch(/^("abc" )+"abc"$/);
  });

  it("doesn't call a search without an answer empty", async () => {
    expect(await readGithubIssueList(github(() => ({ ...search([]), incomplete_results: true })).read, repository, "login")).toBeNull();
    expect(await readGithubIssueList(github(() => ({ ...search([row(3)]), incomplete_results: true })).read, repository, "login")).toMatchObject({ issues: [{ number: 3 }] });
  });

  it("finds a typed number also while GitHub takes no more searches", async () => {
    const limited = (issue: unknown) => github(path => path.startsWith("/search") ? undefined : issue);
    expect(await readGithubIssueList(limited(whole(128)).read, repository, "#128")).toEqual({ issues: [{ number: 128, title: "Issue 128", createdAt: created }] });
    await expect(readGithubIssueList(limited(null).read, repository, "#128")).rejects.toThrow("GitHub failed");
  });

  it("says when there are more than it shows", async () => {
    const { read } = github(() => search([row(3)], 80));
    expect(await readGithubIssueList(read, repository, "login")).toMatchObject({ more: true });
  });

  it("lists the newest where only quotes were typed", async () => {
    const { asked, read } = github({ [page(1)]: [] });
    expect(await readGithubIssueList(read, repository, ' "\\" ')).toEqual({ issues: [] });
    expect(asked).toEqual([page(1)]);
  });

  it("puts the issue with the typed number first, once", async () => {
    const answers = (issue: unknown) => github(path => path.startsWith("/search") ? search([row(1_280), row(128)]) : path === "/repositories/42/issues/128" ? issue : undefined);
    const numbers = async (issue: unknown, typed: string) => (await readGithubIssueList(answers(issue).read, repository, typed))!.issues.map(found => found.number);
    expect(await numbers(whole(128), "#128")).toEqual([128, 1_280]);
    expect(await numbers(whole(128), "128")).toEqual([128, 1_280]);
    // Closed since the search last looked.
    expect(await numbers(whole(128, { state: "closed" }), "#128")).toEqual([1_280]);
    // A pull request, moved to another repository, or not there: only what the search has.
    for (const issue of [whole(128, { pull_request: {} }), whole(128, { html_url: "https://github.com/acme/other/issues/7" }), null, undefined])
      expect(await numbers(issue, "#128")).toEqual([1_280, 128]);
  });

  it("asks for no issue by a number GitHub can't have", async () => {
    const { asked, read } = github(() => search([]));
    await readGithubIssueList(read, repository, "9999999999");
    expect(asked).toHaveLength(1);
  });
});

describe("one issue", () => {
  it("is read with its comments, oldest first", async () => {
    const { read } = github({ "/repositories/42/issues/128": whole(128, { comments: 2, labels: ["bug", { name: "auth" }, { name: null }] }),
      [comments(128, 1)]: [said(1), said(2, { user: null })] });
    const issue = await readGithubIssue(read, repository, 128);
    expect(issue).toEqual({ number: 128, title: "Issue 128", url: "https://github.com/acme/atlas/issues/128", state: "open", author: "mira", createdAt: created,
      labels: ["bug", "auth"], body: "It fails.", omittedComments: 0,
      comments: [{ author: "sam", createdAt: created, body: "Comment 1" }, { author: null, createdAt: created, body: "Comment 2" }] });
    expect(GithubIssueSchema.parse(issue)).toEqual(issue);
  });

  it("keeps the newest hundred comments and counts the others", async () => {
    const { asked, read } = github(path => path.includes("/comments") ? paged(path, Array.from({ length: 207 }, (_, index) => said(index + 1))) : whole(128, { comments: 207 }));
    const issue = (await readGithubIssue(read, repository, 128))!;
    expect(asked.slice(1)).toEqual([comments(128, 4), comments(128, 3), comments(128, 2)]);
    expect(issue.comments).toHaveLength(100);
    expect([issue.comments[0]!.body, issue.comments.at(-1)!.body, issue.omittedComments]).toEqual(["Comment 108", "Comment 207", 107]);
  });

  it("stops where the text would grow past its limit", async () => {
    const { read } = github({ "/repositories/42/issues/128": whole(128, { comments: 3, body: "b".repeat(60_000) }),
      [comments(128, 1)]: [said(1, { body: "short" }), said(2, { body: "c".repeat(130_000) }), said(3, { body: "d".repeat(65_000) })] });
    const issue = (await readGithubIssue(read, repository, 128))!;
    expect(issue.comments.map(comment => comment.body[0])).toEqual(["d"]);
    expect(issue.omittedComments).toBe(2);
  });

  it("leaves hidden comments out without calling them left out", async () => {
    const { read } = github({ "/repositories/42/issues/128": whole(128, { comments: 2 }), [comments(128, 1)]: [said(1, { minimized: { reason: "spam" } }), said(2, { minimized: null })] });
    expect(await readGithubIssue(read, repository, 128)).toMatchObject({ comments: [{ body: "Comment 2" }], omittedComments: 0 });
  });

  it("gives up after a few pages of hidden comments", async () => {
    const { asked, read } = github(path => path.includes("/comments") ? paged(path, Array.from({ length: 2_500 }, (_, index) => said(index, { minimized: { reason: "spam" } }))) : whole(128, { comments: 2_500 }));
    expect(await readGithubIssue(read, repository, 128)).toMatchObject({ comments: [], omittedComments: 2_160 });
    expect(asked).toHaveLength(7);
  });

  it("still answers when its comments are too much to take in, or its text is", async () => {
    const all = Array.from({ length: 70 }, (_, index) => said(index + 1));
    const smaller = github(path => path.includes("/comments") ? heavy(path, all, 9) : whole(128, { comments: 70 }));
    expect(await readGithubIssue(smaller.read, repository, 128)).toMatchObject({ comments: [], omittedComments: 70 });
    const some = (await readGithubIssue(github(path => path.includes("/comments") ? heavy(path, all, 20) : whole(128, { comments: 70 })).read, repository, 128))!;
    expect([some.comments.map(comment => comment.body), some.omittedComments]).toEqual([all.map(comment => comment.body), 0]);
    const long = github({ "/repositories/42/issues/128": whole(128, { body: "b".repeat(140_001) }) });
    const cut = (await readGithubIssue(long.read, repository, 128))!;
    expect([cut.cut, cut.body.length]).toEqual([true, 140_000]);
  });

  it("is none for a pull request or an issue that moved away, and reads no comments of it", async () => {
    for (const extra of [{ pull_request: {} }, { html_url: "https://github.com/acme/other/issues/7" }]) {
      const { asked, read } = github({ "/repositories/42/issues/128": whole(128, { comments: 1, ...extra }) });
      expect(await readGithubIssue(read, repository, 128)).toBeNull();
      expect(asked).toEqual(["/repositories/42/issues/128"]);
    }
  });
});
