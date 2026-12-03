import { describe, expect, it } from "vitest";
import { CloudGithubApi } from "../../apps/control-plane/src/cloud/github-api.js";
import { CloudGithubReviewApi } from "../../apps/control-plane/src/cloud/github-review-api.js";
import * as mac from "../../apps/desktop/electron/cloud-pr-reader.js";

// Repository-level, so neither app imports the other's source (the control plane never depends on the desktop).
// One PR as GitHub answers it, both ways: the REST pages and GraphQL the control plane reads, and the single GraphQL
// reply the Mac reads (`apps/desktop/electron/cloud-pr-reader.ts`). Shapes follow replies recorded on 2026-12-03;
// content is synthetic. Where the two APIs differ on GitHub (a bot's `[bot]` login suffix, a user's avatar cache
// key, REST `id` versus GraphQL `databaseId`, check runs newest first versus by suite), this fixture differs too.
const head = "a".repeat(40), base = "b".repeat(40), node = "PR_kwDOparity";
const html = "https://github.com/withso/zeros-dev-fixture";
const repository = { id: 4242, name: "zeros-dev-fixture", owner: { login: "withso" }, default_branch: "main", private: true,
  archived: false, disabled: false, permissions: { pull: true, push: true } };
const pull = { number: 7, node_id: node, html_url: `${html}/pull/7`, state: "open", draft: false, title: "Add todo CLI", body: "",
  user: { login: "contributor", avatar_url: "https://avatars.githubusercontent.com/u/77?v=4" },
  base: { ref: "main", sha: base, repo: repository }, head: { ref: "feature", sha: head, repo: repository },
  created_at: "2026-12-02T14:00:00Z", updated_at: "2026-12-02T16:00:00Z", merged_at: null };
const userRest = (login: string, id: number) => ({ login, avatar_url: `https://avatars.githubusercontent.com/u/${id}?v=4` });
const userGraph = (login: string, id: number) => ({ __typename: "User", login, avatarUrl: `https://avatars.githubusercontent.com/u/${id}?u=5f2c${id}&v=4` });
const botRest = (slug: string, app: number) => ({ login: `${slug}[bot]`, avatar_url: `https://avatars.githubusercontent.com/in/${app}?v=4` });
const botGraph = (slug: string, app: number) => ({ __typename: "Bot", login: slug, avatarUrl: `https://avatars.githubusercontent.com/in/${app}?v=4` });

const commitsRest = [
  { sha: "1".repeat(40), author: userRest("contributor", 77),
    commit: { message: "Add CLI\n\nCo-authored-by: Pair <pair@example.com>", author: { name: "Contributor", date: "2026-12-02T14:01:00Z" },
      committer: { date: "2026-12-02T14:01:30Z" } } },
  { sha: "2".repeat(40), author: null,
    commit: { message: "Fix lint", author: { name: "Unlinked Agent", date: "2026-12-02T15:00:00-08:00" }, committer: { date: "2026-12-02T23:00:00Z" } } },
  { sha: head, author: userRest("reviewer", 88),
    commit: { message: "Address review", author: { name: "Reviewer", date: "2026-12-02T15:40:00Z" }, committer: null } },
];
const commitsGraph = [
  { commit: { oid: "1".repeat(40), message: commitsRest[0]!.commit.message,
    author: { name: "Contributor", email: "contributor@example.com", date: "2026-12-02T14:01:00Z", user: userGraph("contributor", 77) },
    committer: { date: "2026-12-02T14:01:30Z" }, statusCheckRollup: { state: "SUCCESS" } } },
  { commit: { oid: "2".repeat(40), message: "Fix lint",
    author: { name: "Unlinked Agent", email: "agent@sandbox.invalid", date: "2026-12-02T15:00:00-08:00", user: null },
    committer: { date: "2026-12-02T23:00:00Z" }, statusCheckRollup: { state: "FAILURE" } } },
  { commit: { oid: head, message: "Address review",
    author: { name: "Reviewer", email: "reviewer@example.com", date: "2026-12-02T15:40:00Z", user: userGraph("reviewer", 88) },
    committer: { date: "2026-12-02T15:40:00Z" }, statusCheckRollup: { state: "PENDING" } } },
];
const reviewsRest = [
  { id: 6156044513, user: botRest("coderabbitai", 347564), body: "**Actionable comments posted: 1**", state: "COMMENTED",
    html_url: `${html}/pull/7#pullrequestreview-6156044513`, submitted_at: "2026-12-02T15:10:00Z" },
  { id: 6156044600, user: userRest("reviewer", 88), body: "", state: "CHANGES_REQUESTED",
    html_url: `${html}/pull/7#pullrequestreview-6156044600`, submitted_at: "2026-12-02T15:20:00Z" },
  { id: 6156044700, user: userRest("contributor", 77), body: "pending draft", state: "PENDING",
    html_url: `${html}/pull/7#pullrequestreview-6156044700` },
];
const reviewsGraph = [
  { databaseId: 6156044513, author: botGraph("coderabbitai", 347564), body: "**Actionable comments posted: 1**", state: "COMMENTED",
    url: `${html}/pull/7#pullrequestreview-6156044513`, submittedAt: "2026-12-02T15:10:00Z" },
  { databaseId: 6156044600, author: userGraph("reviewer", 88), body: "", state: "CHANGES_REQUESTED",
    url: `${html}/pull/7#pullrequestreview-6156044600`, submittedAt: "2026-12-02T15:20:00Z" },
  { databaseId: 6156044700, author: userGraph("contributor", 77), body: "pending draft", state: "PENDING",
    url: `${html}/pull/7#pullrequestreview-6156044700`, submittedAt: null },
];
const commentsRest = [
  { id: 7353610808, user: botRest("github-actions", 15368), body: "Preview ready", html_url: `${html}/pull/7#issuecomment-7353610808`,
    created_at: "2026-12-02T15:20:00Z" },
  { id: 7353610900, user: userRest("contributor", 77), body: "Thanks!", html_url: `${html}/pull/7#issuecomment-7353610900`,
    created_at: "2026-12-02T15:50:00Z" },
];
const commentsGraph = [
  { databaseId: 7353610808, author: botGraph("github-actions", 15368), body: "Preview ready", url: `${html}/pull/7#issuecomment-7353610808`,
    createdAt: "2026-12-02T15:20:00Z" },
  { databaseId: 7353610900, author: userGraph("contributor", 77), body: "Thanks!", url: `${html}/pull/7#issuecomment-7353610900`,
    createdAt: "2026-12-02T15:50:00Z" },
];
// Review threads are GraphQL on both paths: the same nodes feed both.
const threads = [
  { id: "PRRT_1", path: "src/todo.ts", diffSide: "RIGHT", startLine: 2, line: 3, originalStartLine: 2, originalLine: 3, isResolved: false,
    isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false,
    comments: { pageInfo: { hasNextPage: false, endCursor: "c1" }, nodes: [
      { id: "PRRC_1", databaseId: 900, body: "Rename `x`.", url: `${html}/pull/7#discussion_r900`, createdAt: "2026-12-02T15:10:00Z",
        updatedAt: "2026-12-02T15:11:00Z", diffHunk: "@@ -1,2 +1,4 @@\n const a = 1;\n+const x = 2;\n+const y = 3;\n const b = 4;",
        author: { login: "coderabbitai", avatarUrl: "https://avatars.githubusercontent.com/in/347564?v=4", __typename: "Bot" },
        originalCommit: { oid: "1".repeat(40) } },
      { id: "PRRC_2", databaseId: 901, body: "Done", url: `${html}/pull/7#discussion_r901`, createdAt: "2026-12-02T15:45:00Z",
        updatedAt: "2026-12-02T15:45:00Z", author: { login: "contributor", avatarUrl: "https://avatars.githubusercontent.com/u/77?u=5f2c77&v=4", __typename: "User" },
        originalCommit: { oid: head } },
    ] } },
  { id: "PRRT_2", path: "README.md", diffSide: "LEFT", startLine: null, line: null, originalStartLine: null, originalLine: 9, isResolved: true,
    isOutdated: true, viewerCanResolve: false, viewerCanUnresolve: true,
    comments: { pageInfo: { hasNextPage: true, endCursor: "c2" }, nodes: [
      { id: "PRRC_3", databaseId: null, body: "Old wording", url: `${html}/pull/7#discussion_r902`, createdAt: "2026-12-02T14:30:00Z",
        updatedAt: "2026-12-02T14:30:00Z", diffHunk: "@@ -8,2 +8,2 @@\n-old line\n+new line", author: null, originalCommit: null },
    ] } },
  { id: "PRRT_3", path: "../outside.txt", diffSide: "RIGHT", startLine: null, line: 1, originalStartLine: null, originalLine: 1, isResolved: false,
    isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false, comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
];
const viewer = { login: "contributor", avatarUrl: "https://avatars.githubusercontent.com/u/77?u=5f2c77&v=4" };
const annotationRest = (path: string, line: number, level: string, message: string) =>
  ({ path, start_line: line, end_line: line, annotation_level: level, title: "", message });
const annotationGraph = (path: string, line: number, level: string, message: string) =>
  ({ path, location: { start: { line }, end: { line } }, annotationLevel: level.toUpperCase(), title: "", message });
const runs = [
  { id: 143868481232, name: "cloud v2 worker", annotations: [["apps/cloud-worker/src/a.ts", 12, "warning", "Unused variable"], [".github", 1, "notice", "Node 20 deprecated"]] },
  { id: 143868481109, name: "quality-workload", annotations: [[".github", 519, "failure", "Process completed with exit code 123."], ["src/b.ts", 30, "warning", "Missing dependency"]] },
  { id: 143868481500, name: "build", annotations: [] },
  { id: 143868344487, name: "Extended checks / packaging", annotations: [[".github", 1, "notice", "Skipped on Linux"]] },
] as const;
const runDetails = (id: number) => `${html}/actions/runs/46993934218/job/${id}`;

function serverFetch() {
  return async (url: string | URL | Request, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname === "/repositories/4242") return Response.json(repository);
    if (pathname === "/repositories/4242/pulls/7") return Response.json(pull);
    const page = Number(searchParams.get("page") ?? "1");
    const paged = (rows: unknown[]) => Response.json(page === 1 ? rows : []);
    if (pathname === "/repositories/4242/pulls/7/commits") return paged(commitsRest);
    if (pathname === "/repositories/4242/pulls/7/reviews") return paged(reviewsRest);
    if (pathname === "/repositories/4242/issues/7/comments") return paged(commentsRest);
    if (pathname === `/repositories/4242/commits/${head}/check-runs`) {
      // REST lists the latest check runs newest first.
      const sorted = [...runs].sort((a, b) => b.id - a.id);
      return Response.json({ total_count: sorted.length, check_runs: sorted.map(run => ({ id: run.id, name: run.name,
        details_url: runDetails(run.id), html_url: `${html}/runs/${run.id}`, output: { annotations_count: run.annotations.length } })) });
    }
    const annotations = /^\/repositories\/4242\/check-runs\/([0-9]+)\/annotations$/.exec(pathname);
    if (annotations) {
      const run = runs.find(each => String(each.id) === annotations[1])!;
      return Response.json(page === 1 ? run.annotations.map(([path, line, level, message]) => annotationRest(path, line, level, message)) : []);
    }
    if (pathname === "/graphql") {
      const query = String(JSON.parse(String(init?.body)).query);
      if (query.includes("reviewThreads")) return Response.json({ data: { viewer, node: { id: node, headRefOid: head, baseRefOid: base,
        reviewThreads: { pageInfo: { hasNextPage: false, endCursor: "t1" }, nodes: threads } } } });
      return Response.json({ data: { node: { id: node, commits: { nodes: commitsGraph.map(({ commit }) =>
        ({ commit: { oid: commit.oid, statusCheckRollup: commit.statusCheckRollup } })) } } } });
    }
    throw new Error(`Unexpected GitHub request ${pathname}`);
  };
}
/** The Mac's one GraphQL reply for the same PR: the rollup lists check runs by suite, not newest first. */
const macReply = { viewer: { ...viewer, databaseId: 77 }, repository: { databaseId: 4242, pullRequest: {
  number: 7, headRefOid: head, baseRefOid: base, headRefName: "feature", createdAt: pull.created_at,
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: runs.length + 1, pageInfo: { hasNextPage: false }, nodes: [
    { __typename: "StatusContext", context: "vercel preview", state: "SUCCESS", targetUrl: null, description: null, isRequired: false },
    ...[runs[3], runs[1], runs[0], runs[2]].map(run => ({ __typename: "CheckRun", databaseId: run.id, name: run.name, status: "COMPLETED",
      conclusion: "FAILURE", detailsUrl: runDetails(run.id), url: `${html}/runs/${run.id}`,
      annotations: { totalCount: run.annotations.length, nodes: run.annotations.map(([path, line, level, message]) => annotationGraph(path, line, level, message)) } })),
  ] } } } }] },
  allCommits: { totalCount: commitsGraph.length, nodes: commitsGraph },
  reviews: { totalCount: reviewsGraph.length, nodes: reviewsGraph },
  comments: { totalCount: commentsGraph.length, nodes: commentsGraph },
  reviewThreads: { pageInfo: { hasNextPage: false }, nodes: threads },
} } };

describe("Review's reads on the Mac equal the control plane's", () => {
  it("projects the same commits, timeline and inline review from one PR", async () => {
    const api = new CloudGithubApi({ apiBaseUrl: "https://api.github.com", token: "synthetic-user-token", assertCurrent: async () => {},
      fetch: serverFetch() as typeof fetch });
    const target = { repositoryId: "4242", repository: "withso/zeros-dev-fixture", branch: "feature", baseBranch: "main" };
    const [commits, timeline, inline] = await Promise.all([api.commits(target, 7), api.reviews(target, 7), new CloudGithubReviewApi(api).get(target, 7)]);
    expect(inline.annotations.length).toBeGreaterThan(0);
    expect(timeline.some(item => item.author.endsWith("[bot]"))).toBe(true);
    expect(mac.projectCloudPrCommits(macReply)).toEqual(commits);
    expect(mac.projectCloudPrTimeline(macReply)).toEqual(timeline);
    expect(mac.projectCloudPrInlineReview(macReply)).toEqual(inline);
    expect(mac.projectCloudPrRead(macReply, new Set(["commits", "timeline", "inline"])).declined).toEqual([]);
  });
});
