import { describe, expect, it, vi } from "vitest";
import { createCloudPrReader, projectCloudPrStatus, type CloudPrReaderCredential } from "../cloud-pr-reader";

const request = { repository: "withso/zeros-dev-fixture", repositoryId: "4242", branch: "feature", prNumber: 56, githubUserId: "77" };
const head = "a".repeat(40);
const repo = { databaseId: 4242 };
type Graph = { viewer?: unknown; repository?: unknown; rateLimit?: unknown };
const graph = (overrides: Record<string, unknown> = {}, top: Partial<Graph> = {}): Graph => ({
  rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-12-02T18:00:00Z" },
  viewer: { login: "contributor", databaseId: 77 },
  repository: {
    databaseId: 4242, isPrivate: true, viewerPermission: "WRITE", squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true,
    pullRequest: {
      number: 56, url: "https://github.com/withso/zeros-dev-fixture/pull/56", title: "Add todo CLI", body: "", state: "OPEN",
      isDraft: false, createdAt: "2026-12-02T14:08:20Z", updatedAt: "2026-12-02T14:08:25Z", mergedAt: null,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", baseRefName: "main", headRefName: "feature", headRefOid: head, baseRefOid: "b".repeat(40),
      additions: 10, deletions: 2, changedFiles: 8, baseRepository: repo, headRepository: { ...repo, nameWithOwner: "withso/zeros-dev-fixture" },
      mergeCommit: null, author: { login: "agent", avatarUrl: null }, reviewRequests: { totalCount: 0, nodes: [] }, assignees: { totalCount: 0, nodes: [] }, labels: { totalCount: 0, nodes: [] },
      baseRef: { branchProtectionRule: { requiredStatusCheckContexts: ["test", "build"] }, rules: { pageInfo: { hasNextPage: false }, nodes: [
        { type: "REQUIRED_STATUS_CHECKS", parameters: { requiredStatusChecks: [{ context: "security" }] } },
        { type: "PULL_REQUEST", parameters: {} },
      ] } },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 3, pageInfo: { hasNextPage: false }, nodes: [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null, startedAt: null,
          completedAt: null, isRequired: true, checkSuite: { app: { slug: "github-actions" } } },
        { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null, detailsUrl: null, startedAt: null,
          completedAt: null, isRequired: false, checkSuite: null },
        { __typename: "StatusContext", context: "vercel preview", state: "SUCCESS", targetUrl: "https://example.test", description: null, isRequired: false },
      ] } } } }] },
      ...overrides,
    },
  },
  ...top,
});

function harness(options: { credential?: CloudPrReaderCredential | null } = {}) {
  let now = 1_000_000, issued = 0;
  const credential = vi.fn(async (force: boolean) => {
    if (options.credential === null) return null;
    if (force || issued === 0) issued++;
    return options.credential ?? { accessToken: `ghu_synthetic_token_${issued}_padding`, githubUserId: "77" };
  });
  const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
  const reader = createCloudPrReader({ credential, githubFetch, now: () => now });
  return { reader, credential, githubFetch, advance: (ms: number) => { now += ms; } };
}
const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);

describe("cloud PR status read on the Mac", () => {
  it("projects GitHub's reply into the PR and checks the views use, with unreported required checks as expected", () => {
    const { pr, checks } = projectCloudPrStatus(graph());
    expect(pr).toMatchObject({ number: 56, state: "ready", headSha: head, mergeableState: "clean", isMergeable: true, canMerge: true,
      allowedMergeMethods: ["squash", "rebase"], baseRepositoryPrivate: true });
    expect(checks).toMatchObject({ total: 2, passed: 1, failed: 0, pending: 1, expected: [{ name: "build" }, { name: "security" }] });
    expect(checks.checks[0]).toMatchObject({ name: "test", status: "completed", conclusion: "success", required: true, rerunnable: true });
    expect(checks.deployments).toEqual([{ environment: "vercel preview", state: "success", description: null, url: "https://example.test" }]);
    expect(projectCloudPrStatus(graph({ state: "OPEN", isDraft: true })).pr.state).toBe("draft");
    expect(projectCloudPrStatus(graph({ state: "MERGED" })).pr.state).toBe("merged");
  });

  it("reads with this Mac's App credential, never asks the control plane, and keeps no token of its own", async () => {
    const { reader, credential, githubFetch } = harness();
    await reader.read(request); await reader.read(request);
    expect(credential.mock.calls).toEqual([[false], [false]]);
    expect(new Headers(githubFetch.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer ghu_synthetic_token_1_padding");
    expect(String(githubFetch.mock.calls[0]![0])).toBe("https://api.github.com/graphql");
  });

  it("on a 401 asks for a renewed credential once, then hands the PR to the control plane", async () => {
    const { reader, credential, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await reader.read(request)).pr.number).toBe(56);
    expect(credential.mock.calls).toEqual([[false], [true]]);
    githubFetch.mockResolvedValue(new Response(null, { status: 401 }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("hands the PR to the control plane without an App credential here", async () => {
    const { reader, githubFetch } = harness({ credential: null });
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).not.toHaveBeenCalled();
  });

  it("shows only the pinned repository's PR for the workspace branch, read as the cloud connection's account", async () => {
    const cases: Array<[string, Graph]> = [
      ["renamed: another repository now has this name", graph({}, { repository: { ...graph().repository as object, databaseId: 9 } })],
      ["fork PR", graph({ headRepository: { databaseId: 9, nameWithOwner: "someone/fork" } })],
      ["another branch's PR", graph({ headRefName: "other" })],
      ["another GitHub account", graph({}, { viewer: { login: "someone-else", databaseId: 78 } })],
      ["same login, another user id (a reused login)", graph({}, { viewer: { login: "contributor", databaseId: 78 } })],
    ];
    for (const [name, reply] of cases) {
      const { reader, githubFetch } = harness();
      githubFetch.mockResolvedValue(Response.json({ data: reply }));
      expect([name, await code(reader.read(request))]).toEqual([name, "MAC_READ_UNAVAILABLE"]);
    }
  });

  it("hands the PR to the control plane when this Mac's credential names another account than the cloud's", async () => {
    const { reader } = harness({ credential: { accessToken: "ghu_synthetic_token_x_padding", githubUserId: "78" } });
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("does not show a partial list of requirement rules, labels, reviewers or assignees", async () => {
    const { reader, githubFetch } = harness();
    const base = graph().repository as { pullRequest: { baseRef: { rules: object } } };
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ baseRef: { ...base.pullRequest.baseRef,
      rules: { pageInfo: { hasNextPage: true }, nodes: [] } } }) }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ labels: { totalCount: 101, nodes: [] } }) }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("reads once more when the credential rotates while a read is in flight (the renewal after a 401)", async () => {
    const rotated = { notify: () => {} };
    let issued = 0;
    const credential = vi.fn(async (force: boolean) => {
      if (force) { issued++; rotated.notify(); }
      return { accessToken: `ghu_synthetic_token_${issued}_padding`, githubUserId: "77" };
    });
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const reader = createCloudPrReader({ credential, githubFetch });
    rotated.notify = () => reader.credentialChanged();
    expect(await code(reader.read(request))).toBe("ok");
    expect(githubFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(githubFetch.mock.calls[1]![1]!.headers).get("authorization")).toBe("Bearer ghu_synthetic_token_1_padding");
  });

  it("never shows incomplete checks as complete", async () => {
    const contexts = (value: object) => ({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: value } } }] } });
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph(contexts({ totalCount: 101, pageInfo: { hasNextPage: true }, nodes: [] })) }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    // HTTP 200 with a field error and the checks missing.
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph(contexts(null as never)),
      errors: [{ type: "INTERNAL", path: ["repository", "pullRequest", "commits", "nodes", 0, "commit", "statusCheckRollup", "contexts"] }] }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    // A requirement source failing leaves only the unreported required checks unknown, as on the server.
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ baseRef: { branchProtectionRule: null, rules: null } }),
      errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "baseRef", "branchProtectionRule"] },
        { type: "FORBIDDEN", path: ["repository", "pullRequest", "baseRef", "rules"] }] }));
    const read = await reader.read(request);
    expect(read.checks.expected).toBeUndefined();
    expect(read.checks.total).toBe(2);
  });

  it("honors GitHub's backoff across every view, and treats other refusals as the control plane's to explain", async () => {
    const { reader, githubFetch, advance } = harness();
    githubFetch.mockResolvedValueOnce(new Response("ghu_leak upstream text", { status: 403, headers: { "retry-after": "30", "x-ratelimit-remaining": "12" } }));
    const limited = await reader.read(request).then(() => null, (error: Error & { code: string }) => error);
    expect(limited).toMatchObject({ code: "GITHUB_RATE_LIMITED" });
    expect(limited?.message).not.toContain("ghu_");
    expect(await code(reader.read({ ...request, prNumber: 57 }))).toBe("GITHUB_RATE_LIMITED");
    expect(githubFetch).toHaveBeenCalledOnce();
    advance(31_000);
    expect(await code(reader.read(request))).toBe("ok");
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    // HTTP 200 with a GraphQL rate-limit error: GitHub's reset, not a fixed minute.
    const resetAt = new Date(1_000_000 + 31_000 + 1_800_000).toISOString();
    githubFetch.mockResolvedValueOnce(Response.json({ data: { rateLimit: { cost: 1, remaining: 0, resetAt } }, errors: [{ type: "RATE_LIMITED" }] }));
    expect(await code(reader.read(request))).toBe("GITHUB_RATE_LIMITED");
    advance(61_000);
    expect(await code(reader.read(request))).toBe("GITHUB_RATE_LIMITED");
    advance(1_800_000);
    expect(await code(reader.read(request))).toBe("ok");
  });

  it("shares a read with views asking while it is outstanding", async () => {
    const { reader, githubFetch, credential } = harness();
    const [one, two] = await Promise.all([reader.read(request), reader.read(request)]);
    expect(one).toBe(two);
    expect(githubFetch).toHaveBeenCalledOnce();
    expect(credential).toHaveBeenCalledOnce();
  });

  it("does not deliver a reply to a read started before a sign-out, account switch or GitHub change", async () => {
    const { reader, githubFetch } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = reader.read(request);
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    reader.clear();
    release(Response.json({ data: graph() }));
    expect(await code(pending)).toBe("MAC_READ_UNAVAILABLE");
    // A new read after the change is not joined to the old one.
    expect(await code(reader.read(request))).toBe("ok");
    expect(githubFetch).toHaveBeenCalledTimes(2);
  });

  it("never puts the token in a result, and refuses requests that are not a pinned repository's PR", async () => {
    const { reader } = harness();
    expect(JSON.stringify(await reader.read(request))).not.toContain("ghu_");
    for (const bad of [{ ...request, repository: "../etc" }, { ...request, extra: true }, { ...request, repositoryId: "x" },
      { organizationId: "11111111-1111-4111-8111-111111111111", repository: request.repository, prNumber: 56 }])
      expect(await code(reader.read(bad))).toBe("MAC_READ_UNAVAILABLE");
  });
});
