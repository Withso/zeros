import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createCloudPrReader, projectCloudPrStatus } from "../cloud-pr-reader";

const organizationId = "11111111-1111-4111-8111-111111111111";
const request = { organizationId, repository: "withso/zeros-dev-fixture", prNumber: 56 };
const session = { accessToken: "zeros-session", sub: "user_1", accountId: "acct_1", sessionId: "sess_1" };
const head = "a".repeat(40);
const graph = (overrides: Record<string, unknown> = {}) => ({
  rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-12-02T18:00:00Z" },
  repository: {
    isPrivate: true, viewerPermission: "WRITE", squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true,
    pullRequest: {
      number: 56, url: "https://github.com/withso/zeros-dev-fixture/pull/56", title: "Add todo CLI", body: "", state: "OPEN",
      isDraft: false, createdAt: "2026-12-02T14:08:20Z", updatedAt: "2026-12-02T14:08:25Z", mergedAt: null,
      mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", baseRefName: "main", headRefName: "feature", headRefOid: head,
      additions: 10, deletions: 2, changedFiles: 8, headRepository: { nameWithOwner: "withso/zeros-dev-fixture" }, mergeCommit: null,
      author: { login: "agent", avatarUrl: null }, reviewRequests: { nodes: [] }, assignees: { nodes: [] }, labels: { nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
        { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null, startedAt: null,
          completedAt: null, isRequired: true, checkSuite: { app: { slug: "github-actions" } } },
        { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: null, detailsUrl: null, startedAt: null,
          completedAt: null, isRequired: false, checkSuite: null },
        { __typename: "StatusContext", context: "vercel preview", state: "SUCCESS", targetUrl: "https://example.test", description: null, isRequired: false },
      ] } } } }] },
      ...overrides,
    },
  },
});

function harness(options: { expiresInMs?: number | null } = {}) {
  let now = 1_000_000;
  let issued = 0;
  const controlPlaneFetch = vi.fn<typeof fetch>(async () => {
    issued++;
    return Response.json({ accessToken: `ghu_synthetic_token_${issued}_padding`, login: "contributor", generation: "g1",
      expiresAtMs: options.expiresInMs === null ? null : now + (options.expiresInMs ?? 3_600_000) });
  });
  const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
  const reader = createCloudPrReader({ session: async () => session, baseUrl: () => "https://api.example.test", controlPlaneFetch,
    githubFetch, now: () => now });
  return { reader, controlPlaneFetch, githubFetch, advance: (ms: number) => { now += ms; } };
}

describe("cloud PR status read on the Mac", () => {
  it("projects GitHub's reply into the PR and checks the views use", () => {
    const { pr, checks } = projectCloudPrStatus(graph());
    expect(pr).toMatchObject({ number: 56, state: "ready", headSha: head, mergeableState: "clean", isMergeable: true, canMerge: true,
      allowedMergeMethods: ["squash", "rebase"], baseRepositoryPrivate: true });
    expect(checks).toMatchObject({ total: 2, passed: 1, failed: 0, pending: 1 });
    expect(checks.checks[0]).toMatchObject({ name: "test", status: "completed", conclusion: "success", required: true, rerunnable: true });
    expect(checks.deployments).toEqual([{ environment: "vercel preview", state: "success", description: null, url: "https://example.test" }]);
    expect(projectCloudPrStatus(graph({ state: "OPEN", isDraft: true })).pr.state).toBe("draft");
    expect(projectCloudPrStatus(graph({ state: "MERGED" })).pr.state).toBe("merged");
  });

  it("reuses the token until shortly before it expires, then asks the control plane for a new one", async () => {
    const { reader, controlPlaneFetch, githubFetch, advance } = harness({ expiresInMs: 3_600_000 });
    await reader.read(request); await reader.read(request);
    expect(controlPlaneFetch).toHaveBeenCalledOnce();
    expect(new Headers(githubFetch.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer ghu_synthetic_token_1_padding");
    advance(3_600_000 - 30_000);
    await reader.read(request);
    expect(controlPlaneFetch).toHaveBeenCalledTimes(2);
    const body = JSON.parse(String(controlPlaneFetch.mock.calls[0]![1]!.body));
    expect(body).toEqual({ organizationId });
  });

  it("on a 401 reports the failed token by its hash once and retries with the replacement", async () => {
    const { reader, controlPlaneFetch, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const result = await reader.read(request);
    expect(result.pr.number).toBe(56);
    const retry = JSON.parse(String(controlPlaneFetch.mock.calls[1]![1]!.body));
    expect(retry.rejectedTokenHash).toBe(createHash("sha256").update("ghu_synthetic_token_1_padding").digest("hex"));
    githubFetch.mockResolvedValue(new Response(null, { status: 401 }));
    await expect(reader.read(request)).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
  });

  it("never puts the token in a result or an error, and maps refusals to fixed codes", async () => {
    const { reader, githubFetch, controlPlaneFetch } = harness();
    const result = await reader.read(request);
    expect(JSON.stringify(result)).not.toContain("ghu_");
    githubFetch.mockResolvedValueOnce(new Response("ghu_leak upstream text", { status: 403 }));
    const denied = await reader.read(request).then(() => null, (error: unknown) => error as Error & { code: string });
    expect(denied).toMatchObject({ code: "GITHUB_ACCESS_DENIED" });
    expect(denied?.message).not.toContain("ghu_");
    githubFetch.mockResolvedValueOnce(Response.json({ data: { rateLimit: null, repository: { pullRequest: null } } }));
    await expect(reader.read(request)).rejects.toMatchObject({ code: "PR_NOT_FOUND" });
    controlPlaneFetch.mockResolvedValueOnce(new Response(null, { status: 409 }));
    reader.clear();
    await expect(reader.read(request)).rejects.toMatchObject({ code: "GITHUB_UNSUPPORTED" });
  });

  it("refuses a request that names something other than an organization, repository and PR number", async () => {
    const { reader } = harness();
    await expect(reader.read({ ...request, repository: "../etc" })).rejects.toBeDefined();
    await expect(reader.read({ ...request, extra: true })).rejects.toBeDefined();
  });
});
