import type { GithubIssue, GithubIssueList } from "@zeros/protocol/github-issues";

const ISSUES: [number: number, title: string][] = [
  [128, "Login fails in Safari after the session expires"],
  [126, "Keep the sort order when a filter changes"],
  [121, "Export leaves out rows that were added today"],
  [117, "Notifications arrive twice on a second device"],
  [104, "Add a shortcut for closing the side panel"],
];
const createdAt = "2026-12-20T10:00:00Z";

/** The open issues of the previews' repository, as GitHub answers for them. */
export const issueList = (search: string): GithubIssueList => ({
  issues: ISSUES.filter(([number, title]) => `#${number} ${title}`.toLowerCase().includes(search.toLowerCase())).map(([number, title]) => ({ number, title, createdAt })),
});
export const issueFixture = (number: number): GithubIssue => ({
  number, title: ISSUES.find(row => row[0] === number)![1], url: `https://github.com/example/project/issues/${number}`, state: "open", author: "mira", createdAt, labels: ["bug"],
  body: "After about an hour the page asks for the password again and then stays empty.\n\n1. Sign in\n2. Wait until the session expires\n3. Reload the page",
  comments: [{ author: "jon", createdAt: "2026-12-21T08:30:00Z", body: "Same here, only in Safari." }], omittedComments: 0,
});
