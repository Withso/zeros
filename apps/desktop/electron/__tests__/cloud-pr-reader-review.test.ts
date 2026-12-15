import { describe, expect, it, vi } from "vitest";
import { createCloudPrReader, projectCloudPrInlineReview, projectCloudPrRead } from "../cloud-pr-reader";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const request = { organizationId, workspaceId, prNumber: 56 };
const pinned = { repositoryId: "4242", branch: "feature" };
const head = "a".repeat(40), base = "b".repeat(40);
const repo = { databaseId: 4242 };
const user = (login: string, id: number) => ({ __typename: "User", login,
  avatarUrl: `https://avatars.githubusercontent.com/u/${id}?u=0123456789abcdef&v=4` });
const bot = (login: string) => ({ __typename: "Bot", login, avatarUrl: "https://avatars.githubusercontent.com/in/347564?v=4" });
const checkRun = (databaseId: number, name: string, annotations: unknown[], totalCount = annotations.length) => ({
  __typename: "CheckRun", name, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: `https://github.com/withso/zeros-dev-fixture/actions/runs/1/job/${databaseId}`,
  startedAt: null, completedAt: null, isRequired: false, checkSuite: { app: { slug: "github-actions" } },
  databaseId, url: `https://github.com/withso/zeros-dev-fixture/runs/${databaseId}`, annotations: { totalCount, nodes: annotations } });
const annotation = (path: string, line: number, level = "WARNING") =>
  ({ path, location: { start: { line }, end: { line } }, annotationLevel: level, title: "", message: `${path}:${line}` });
const thread = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, path: "src/todo.ts", diffSide: "RIGHT", startLine: null, line: 3, originalStartLine: null, originalLine: 3,
  isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false,
  comments: { pageInfo: { hasNextPage: false }, nodes: [{ id: `${id}-c1`, databaseId: 900, body: "Rename this", url: `https://github.com/withso/zeros-dev-fixture/pull/56#discussion_r900`,
    createdAt: "2026-12-02T15:00:00Z", updatedAt: "2026-12-02T15:10:00Z", lastEditedAt: "2026-12-02T15:10:00Z", diffHunk: "@@ -1,2 +1,3 @@\n a\n+b\n+c",
    author: { login: "coderabbitai", avatarUrl: "https://avatars.githubusercontent.com/in/347564?v=4", __typename: "Bot" },
    originalCommit: { oid: head } }] },
  ...overrides,
});
type Graph = { viewer?: unknown; repository?: unknown; rateLimit?: unknown };
const graph = (overrides: Record<string, unknown> = {}, top: Partial<Graph> = {}): Graph => ({
  rateLimit: { cost: 2, remaining: 4990, resetAt: "2026-12-03T18:00:00Z" },
  viewer: { login: "contributor", databaseId: 77, avatarUrl: "https://avatars.githubusercontent.com/u/77?v=4" },
  repository: {
    databaseId: 4242, isPrivate: true, viewerPermission: "WRITE", squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true,
    pullRequest: {
      number: 56, url: "https://github.com/withso/zeros-dev-fixture/pull/56", title: "Add todo CLI", body: "", state: "OPEN",
      isDraft: false, createdAt: "2026-12-02T14:08:20Z", updatedAt: "2026-12-02T14:08:25Z", mergedAt: null,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", baseRefName: "main", headRefName: "feature", headRefOid: head, baseRefOid: base,
      additions: 10, deletions: 2, changedFiles: 8, baseRepository: repo, headRepository: { ...repo, nameWithOwner: "withso/zeros-dev-fixture" },
      mergeCommit: null, author: { login: "agent", avatarUrl: null }, reviewRequests: { totalCount: 0, nodes: [] }, assignees: { totalCount: 0, nodes: [] },
      labels: { totalCount: 0, nodes: [] }, baseRef: { branchProtectionRule: null, rules: { pageInfo: { hasNextPage: false }, nodes: [] } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 3, pageInfo: { hasNextPage: false }, nodes: [
        checkRun(100, "lint", [annotation("src/a.ts", 4), annotation("src/b.ts", 9, "FAILURE")]),
        checkRun(300, "test", [annotation("src/c.ts", 1, "NOTICE")]),
        checkRun(200, "build", []),
      ] } } } }] },
      allCommits: { totalCount: 2, nodes: [
        { commit: { oid: "1".repeat(40), message: "Add CLI", author: { name: "Agent", email: "agent@example.com", date: "2026-12-02T14:00:00Z",
          user: { login: "contributor", avatarUrl: "https://avatars.githubusercontent.com/u/77?u=abc&v=4" } }, committer: { date: "2026-12-02T14:00:01Z" },
          statusCheckRollup: { state: "SUCCESS" } } },
        { commit: { oid: head, message: "Fix", author: { name: "Someone", email: "someone@example.com", date: "2026-12-02T14:05:00Z", user: null },
          committer: { date: "2026-12-02T14:05:00Z" }, statusCheckRollup: { state: "PENDING" } } },
      ] },
      reviews: { totalCount: 3, nodes: [
        { databaseId: 11, state: "COMMENTED", body: "Looks fine", url: "https://github.com/withso/zeros-dev-fixture/pull/56#pullrequestreview-11",
          submittedAt: "2026-12-02T16:00:00Z", author: bot("coderabbitai") },
        { databaseId: 12, state: "APPROVED", body: "", url: "https://github.com/withso/zeros-dev-fixture/pull/56#pullrequestreview-12",
          submittedAt: "2026-12-02T15:30:00Z", author: user("reviewer", 88) },
        { databaseId: 13, state: "PENDING", body: "draft", url: "https://github.com/withso/zeros-dev-fixture/pull/56#pullrequestreview-13",
          submittedAt: null, author: user("contributor", 77) },
      ] },
      comments: { totalCount: 1, nodes: [{ databaseId: 21, body: "Summary", url: "https://github.com/withso/zeros-dev-fixture/pull/56#issuecomment-21",
        createdAt: "2026-12-02T15:30:00Z", updatedAt: "2026-12-02T15:45:00Z", author: user("reviewer", 88) }] },
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [thread("T1"), thread("T2", { path: "../escape.ts" })] },
      ...overrides,
    },
  },
  ...top,
});
const all = new Set(["status", "commits", "timeline", "inline"] as const);
const pr = (data: Graph) => (data.repository as { pullRequest: Record<string, unknown> }).pullRequest;

function harness(generation: string | null = "a".repeat(64)) {
  const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
  const controlPlane = vi.fn(async (path: string) => path.startsWith("/v1/cloud-v2/github/connection")
    ? { ...(generation ? { generation } : {}), selectedMethod: "github-app", methods: { "github-app": { health: "connected", githubUserId: "77" } } }
    : { workspace: { id: workspaceId, organizationId, repository: "withso/zeros-dev-fixture", capabilities: { githubPullRequests: 1 }, github: pinned } });
  const reader = createCloudPrReader({ credential: async () => ({ accessToken: "ghu_synthetic_token_padding", githubUserId: "77" }),
    githubFetch, session: async () => ({ sub: "user_1" }), controlPlane });
  const queries = () => githubFetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).query as string);
  return { reader, githubFetch, queries };
}
const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);

describe("Review's commits, reviews and threads read on the Mac", () => {
  it("answers a Review refresh (details, checks, commits, reviews) with one GitHub query", async () => {
    const { reader, githubFetch, queries } = harness();
    const read = await reader.read({ ...request, parts: ["status", "commits", "timeline"] });
    expect(githubFetch).toHaveBeenCalledOnce();
    expect(queries()[0]).toContain("allCommits: commits(first:100)");
    expect(queries()[0]).toContain("reviews(first:100)");
    expect(queries()[0]).not.toContain("reviewThreads");
    expect(read).toMatchObject({ declined: [], pr: { number: 56 }, checks: { total: 3 } });
    expect(read.commits).toEqual([
      { sha: "1".repeat(40), abbreviatedSha: "1111111", message: "Add CLI", authorName: "Agent", authorLogin: "contributor",
        authorAvatarUrl: "https://avatars.githubusercontent.com/u/77?v=4", date: Date.parse("2026-12-02T14:00:00Z"), coAuthors: [],
        additions: null, deletions: null, changedFiles: null, checks: "passed" },
      { sha: head, abbreviatedSha: "aaaaaaa", message: "Fix", authorName: "Someone", authorLogin: null, authorAvatarUrl: null,
        date: Date.parse("2026-12-02T14:05:00Z"), coAuthors: [], additions: null, deletions: null, changedFiles: null, checks: "pending" },
    ]);
    // The REST forms: a bot's login carries `[bot]`, a user's avatar has no GraphQL cache key; a pending review is not shown;
    // equal times order by id.
    expect(read.timeline!.map(({ kind, id, author, authorAvatarUrl }) => [kind, id, author, authorAvatarUrl])).toEqual([
      ["review", 12, "reviewer", "https://avatars.githubusercontent.com/u/88?v=4"],
      ["comment", 21, "reviewer", "https://avatars.githubusercontent.com/u/88?v=4"],
      ["review", 11, "coderabbitai[bot]", "https://avatars.githubusercontent.com/in/347564?v=4"],
    ]);
    expect(read.timeline![2]).toMatchObject({ state: "commented", body: "Looks fine", createdAt: Date.parse("2026-12-02T16:00:00Z") });
    // As the control plane reads them: a comment's edit time, and none for a review.
    expect(read.timeline!.map(({ id, editedAt }) => [id, editedAt])).toEqual([[12, null], [21, Date.parse("2026-12-02T15:45:00Z")], [11, null]]);
  });

  it("answers the inline review: threads, the newest runs' annotations first, and the replying account", async () => {
    const { reader, queries } = harness();
    const read = await reader.read({ ...request, parts: ["inline"] });
    expect(queries()[0]).toContain("reviewThreads(first:100)");
    expect(queries()[0]).toContain("annotations(first:100)");
    expect(read).not.toHaveProperty("pr");
    const inline = read.inline!;
    expect(inline).toMatchObject({ headSha: head, baseSha: base, threadsTruncated: false, annotationsTruncated: false, annotationError: null,
      viewer: { login: "contributor", avatarUrl: "https://avatars.githubusercontent.com/u/77?v=4" } });
    // An unsafe path is left out, as the control plane leaves it out.
    expect(inline.threads.map(t => t.id)).toEqual(["T1"]);
    expect(inline.threads[0]).toMatchObject({ context: "c", comments: [{ author: { login: "coderabbitai", kind: "bot" }, databaseId: 900,
      editedAt: Date.parse("2026-12-02T15:10:00Z") }] });
    expect(queries()[0]).toContain("lastEditedAt");
    expect(inline.annotations.map(a => [a.id, a.level, a.source])).toEqual([["300:0", "notice", "test"], ["100:0", "warning", "lint"], ["100:1", "failure", "lint"]]);
    expect(inline.annotations[0]).toMatchObject({ commitSha: head, url: "https://github.com/withso/zeros-dev-fixture/actions/runs/1/job/300" });
  });

  it("declines only the part it cannot show exactly, and delivers the others", async () => {
    const cases: Array<[string, Graph, string[]]> = [
      ["more than 100 commits", graph({ allCommits: { totalCount: 101, nodes: [] } }), ["commits"]],
      ["a commit authored by a GitHub App bot", graph({ allCommits: { totalCount: 1, nodes: [{ commit: { oid: head, message: "Bump",
        author: { name: "dependabot[bot]", email: "49699333+dependabot[bot]@users.noreply.github.com", date: "2026-12-02T14:00:00Z", user: null },
        committer: null, statusCheckRollup: null } }] } }), ["commits"]],
      ["more than 100 reviews", graph({ reviews: { totalCount: 101, nodes: [] } }), ["timeline"]],
      ["a deleted account's comment", graph({ comments: { totalCount: 1, nodes: [{ ...(pr(graph()).comments as { nodes: object[] }).nodes[0], author: null }] } }), ["timeline"]],
      ["a mannequin's review", graph({ reviews: { totalCount: 1, nodes: [{ ...(pr(graph()).reviews as { nodes: object[] }).nodes[1],
        author: { __typename: "Mannequin", login: "imported", avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4" } }] } }), ["timeline"]],
      ["more than 100 threads", graph({ reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } }), ["inline"]],
      ["a run with more annotations than one page", graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 1,
        pageInfo: { hasNextPage: false }, nodes: [checkRun(5, "lint", [annotation("a.ts", 1)], 101)] } } } }] } }), ["inline"]],
      ["an incomplete check rollup", graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 101,
        pageInfo: { hasNextPage: true }, nodes: [] } } } }] } }), ["status", "inline"]],
    ];
    for (const [name, reply, declined] of cases) {
      const read = projectCloudPrRead(reply, all);
      expect([name, read.declined]).toEqual([name, declined]);
      for (const part of ["commits", "timeline", "inline"] as const)
        if (!declined.includes(part)) expect([name, part, read[part] !== undefined]).toEqual([name, part, true]);
    }
  });

  it("scopes a GraphQL error to the part whose field it names, and anywhere else declines the whole read", async () => {
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ reviews: null }),
      errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "reviews"] }] }));
    const read = await reader.read({ ...request, parts: ["status", "commits", "timeline"] });
    expect(read.declined).toEqual(["timeline"]);
    expect(read.commits).toHaveLength(2);
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph(), errors: [{ type: "FORBIDDEN", path: ["viewer", "avatarUrl"] }] }));
    expect(await code(reader.read({ ...request, parts: ["status", "inline"] }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("answers MAC_READ_UNAVAILABLE when every asked part is declined, or the reply is another PR", async () => {
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ reviews: { totalCount: 101, nodes: [] } }) }));
    expect(await code(reader.read({ ...request, parts: ["timeline"] }))).toBe("MAC_READ_UNAVAILABLE");
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ headRefName: "other" }) }));
    expect(await code(reader.read({ ...request, parts: ["commits", "timeline", "inline"] }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("lets a view join a read that already asks for its part, and starts another for a part not asked", async () => {
    const { reader, githubFetch } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const review = reader.read({ ...request, parts: ["status", "commits", "timeline"] });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    const status = reader.read(request);
    const commits = reader.read({ ...request, parts: ["commits"] });
    const inline = reader.read({ ...request, parts: ["inline"] });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledTimes(2));
    release(Response.json({ data: graph() }));
    const [shared, onlyStatus, onlyCommits, threads] = await Promise.all([review, status, commits, inline]);
    expect(shared.timeline).toHaveLength(3);
    expect(onlyStatus).toMatchObject({ pr: { number: 56 }, declined: [] });
    expect(onlyStatus).not.toHaveProperty("commits");
    expect(Object.keys(onlyCommits).sort()).toEqual(["commits", "declined", "rateLimit"]);
    expect(threads.inline!.threads).toHaveLength(1);
  });

  it("keeps the server's caps: at most 20 annotated runs are read", () => {
    const runs = Array.from({ length: 21 }, (_, index) => checkRun(1000 + index, `job ${index}`, [annotation("a.ts", 1)]));
    const inline = projectCloudPrInlineReview(graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: {
      totalCount: 21, pageInfo: { hasNextPage: false }, nodes: runs } } } }] } }));
    expect(inline.annotations).toHaveLength(20);
    expect(inline.annotations[0]!.id).toBe("1020:0");
    expect(inline.annotationsTruncated).toBe(true);
  });

  it("names the connection the inline review was read under, and leaves it to Zeros when that is unknown", async () => {
    const { reader } = harness();
    expect((await reader.read({ ...request, parts: ["inline"] })).inline?.connectionGeneration).toBe("a".repeat(64));
    const older = harness(null);
    const read = await older.reader.read({ ...request, parts: ["status", "inline"] });
    expect(read.declined).toEqual(["inline"]);
    expect(read.pr?.number).toBe(56);
  });
});
