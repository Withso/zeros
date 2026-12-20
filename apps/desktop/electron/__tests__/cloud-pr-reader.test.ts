import { describe, expect, it, vi } from "vitest";
import { AUTHORITY_TTL_MS, CloudPrReadError, createCloudPrReader, describeCloudPrFailure, explainedCheckRunIds, projectCloudPrStatus,
  type CloudPrReaderCredential } from "../cloud-pr-reader";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const request = { organizationId, workspaceId, prNumber: 56 };
const pinned = { repositoryId: "4242", branch: "feature", baseBranch: "main", headSha: null, prNumber: 56, prState: "ready", prUrl: null };
const workspaceDoc = (overrides: Record<string, unknown> = {}) => ({ workspace: { id: workspaceId, organizationId,
  repository: "withso/zeros-dev-fixture", capabilities: { githubPullRequests: 1 }, github: pinned, ...overrides } });
const connection = (method = "github-app", githubUserId: string | null = "77", health = "connected") => ({
  generation: "a".repeat(64), selectedMethod: method,
  methods: { "github-app": { configured: true, health, login: "contributor", ...(githubUserId ? { githubUserId } : {}) },
    pat: { configured: false, health: "not-connected" } } });
const session = { sub: "user_1", accountId: "acct_1", sessionId: "sess_1" };
/** The control plane as main reads it: the workspace document and the cloud connection status. */
function controlPlaneFake(state: { doc: unknown; status: unknown }) {
  return vi.fn(async (path: string) => path.startsWith("/v1/cloud-v2/github/connection") ? state.status
    : path === `/v1/cloud-v2/workspaces/${workspaceId}` ? state.doc : null);
}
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
  const state = { doc: workspaceDoc() as unknown, status: connection() as unknown, session: session as typeof session | null };
  const controlPlane = controlPlaneFake(state);
  const credential = vi.fn(async (rejected?: string) => {
    if (options.credential === null) return null;
    if (rejected !== undefined || issued === 0) issued++;
    return options.credential ?? { accessToken: `ghu_synthetic_token_${issued}_padding`, githubUserId: "77" };
  });
  const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
  const reader = createCloudPrReader({ credential, githubFetch, now: () => now, session: async () => state.session, controlPlane });
  return { reader, credential, githubFetch, controlPlane, state, advance: (ms: number) => { now += ms; } };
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

  it("carries a plain-text reason only for check runs that failed, were cancelled, timed out or failed to start", async () => {
    const run = (name: string, conclusion: string, title: unknown) => ({ __typename: "CheckRun", id: `CR_${name}`, name, status: "COMPLETED",
      conclusion, detailsUrl: null, startedAt: null, completedAt: null, isRequired: false, checkSuite: null, title });
    const nodes = [
      run("test", "FAILURE", "Tests **failed**"),
      run("lint", "SUCCESS", "Lint passed"),
      run("deploy", "STARTUP_FAILURE", null),
      run("e2e", "CANCELLED", null),
      run("build", "TIMED_OUT", 7),
    ];
    const data = graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: {
      totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } } } }] } });
    expect(explainedCheckRunIds(data)).toEqual(["CR_test", "CR_deploy", "CR_e2e", "CR_build"]);
    const { checks } = projectCloudPrStatus(data, new Set(), new Map([
      ["CR_test", "## Summary\n\n- `3` <b>failing</b> in [run](https://example.test/run)"],
      ["CR_lint", "All good"],
      ["CR_deploy", "The job was not started   because the runner label is unknown."],
    ]));
    expect(Object.fromEntries(checks.checks.map((check) => [check.name, check.reason]))).toEqual({
      test: "Tests failed\nSummary 3 failing in run",
      lint: undefined,
      deploy: "The job was not started because the runner label is unknown.",
      e2e: undefined,
      build: undefined,
    });
    expect(checks.checks.find((check) => check.name === "lint")).not.toHaveProperty("reason");
    expect(projectCloudPrStatus(data).checks.checks[0]!.reason).toBe("Tests failed");
  });

  it("names each check run by its GitHub ID so its annotations can be read", () => {
    const node = { __typename: "CheckRun", id: "CR_x", name: "x", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: null,
      startedAt: null, completedAt: null, isRequired: false, checkSuite: null };
    const data = (nodes: unknown[]) => graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: {
      totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } } } }] } });
    const ids = projectCloudPrStatus(data([{ ...node, databaseId: 9001 }, { ...node, name: "y", databaseId: "9002" }]))
      .checks.checks.map((check) => check.checkRunId);
    expect(ids).toEqual([9001, undefined]);
  });

  it("asks the rollup for titles only and reads summaries just for the runs whose reason shows", async () => {
    const { reader, githubFetch } = harness();
    // A passed run's report summary near GitHub's 64 KiB limit, on every one of a full page of runs, would pass the
    // status read's 1 MiB cap if the rollup asked for it.
    const report = "coverage ".repeat(7_000);
    const passed = Array.from({ length: 99 }, (_, index) => ({ __typename: "CheckRun", id: `CR_pass_${index}`, name: `report ${index}`,
      status: "COMPLETED", conclusion: "SUCCESS", title: "Coverage", detailsUrl: null, startedAt: null, completedAt: null,
      isRequired: false, checkSuite: null }));
    const failed = { __typename: "CheckRun", id: "CR_fail", name: "deploy", status: "COMPLETED", conclusion: "STARTUP_FAILURE",
      title: "Job not started", detailsUrl: null, startedAt: null, completedAt: null, isRequired: false, checkSuite: null };
    const contexts = [...passed, failed];
    githubFetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init!.body)) as { query: string; variables: { ids?: string[] } };
      if (body.query.includes("nodes(ids:$ids)"))
        return Response.json({ data: { repository: { databaseId: 4242 }, nodes: body.variables.ids!.map((id) => ({ id,
          summary: id === "CR_fail" ? "No runner matches the label **gpu**." : report })) } });
      const asksSummary = /\.\.\. on CheckRun\{[^}]*\bsummary\b/.test(body.query);
      return Response.json({ data: graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: contexts.length,
        pageInfo: { hasNextPage: false }, nodes: contexts.map((node) => asksSummary ? { ...node, summary: report } : node) } } } }] } }) });
    });
    const read = await reader.read(request);
    expect(read.checks?.checks.find((check) => check.name === "deploy")?.reason).toBe("Job not started\nNo runner matches the label gpu.");
    expect(read.checks?.checks.filter((check) => check.reason !== undefined)).toHaveLength(1);
    const bodies = githubFetch.mock.calls.map(([, init]) => JSON.parse(String(init!.body)) as { query: string; variables: { ids?: string[] } });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]!.query).toMatch(/\.\.\. on CheckRun\{id databaseId name status conclusion title /);
    expect(bodies[0]!.query).not.toMatch(/\bsummary\b/);
    expect(bodies[1]!.variables.ids).toEqual(["CR_fail"]);
  });

  it("makes no summaries read when no run's reason shows, and keeps the title when that read fails", async () => {
    const { reader, githubFetch } = harness();
    await reader.read(request);
    expect(githubFetch).toHaveBeenCalledTimes(1);
    const failed = { __typename: "CheckRun", id: "CR_fail", name: "deploy", status: "COMPLETED", conclusion: "FAILURE",
      title: "Job failed", detailsUrl: null, startedAt: null, completedAt: null, isRequired: false, checkSuite: null };
    githubFetch.mockReset().mockImplementation(async (_url, init) => String(init!.body).includes("nodes(ids:$ids)")
      ? new Response(null, { status: 502 })
      : Response.json({ data: graph({ commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { totalCount: 1,
        pageInfo: { hasNextPage: false }, nodes: [failed] } } } }] } }) }));
    const read = await reader.read({ ...request, prNumber: 56, parts: ["status"] });
    expect(read.checks?.checks[0]?.reason).toBe("Job failed");
  });

  it("reads with this Mac's App credential, never asks the control plane, and keeps no token of its own", async () => {
    const { reader, credential, githubFetch } = harness();
    await reader.read(request); await reader.read(request);
    expect(credential.mock.calls).toEqual([[undefined], [undefined]]);
    expect(new Headers(githubFetch.mock.calls[0]![1]!.headers).get("authorization")).toBe("Bearer ghu_synthetic_token_1_padding");
    expect(String(githubFetch.mock.calls[0]![0])).toBe("https://api.github.com/graphql");
  });

  it("on a 401 asks for a renewed credential once, then hands the PR to the control plane", async () => {
    const { reader, credential, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await reader.read(request)).pr?.number).toBe(56);
    // It names the refused token, so only that one is renewed.
    expect(credential.mock.calls).toEqual([[undefined], ["ghu_synthetic_token_1_padding"]]);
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
    const credential = vi.fn(async (rejected?: string) => {
      if (rejected !== undefined) { issued++; rotated.notify(); }
      return { accessToken: `ghu_synthetic_token_${issued}_padding`, githubUserId: "77" };
    });
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const reader = createCloudPrReader({ credential, githubFetch, session: async () => session,
      controlPlane: controlPlaneFake({ doc: workspaceDoc(), status: connection() }) });
    rotated.notify = () => reader.credentialChanged();
    expect(await code(reader.read(request))).toBe("ok");
    expect(githubFetch).toHaveBeenCalledTimes(2);
    expect(new Headers(githubFetch.mock.calls[1]![1]!.headers).get("authorization")).toBe("Bearer ghu_synthetic_token_1_padding");
  });

  it("reads the review decision and merge queue entry with the PR, and a refused one as neither", async () => {
    expect(projectCloudPrStatus(graph({ reviewDecision: "REVIEW_REQUIRED", mergeQueueEntry: { position: 3 } })).pr)
      .toMatchObject({ reviewDecision: "review_required", mergeQueue: { position: 3 } });
    expect(projectCloudPrStatus(graph({ reviewDecision: null, mergeQueueEntry: null })).pr)
      .toMatchObject({ reviewDecision: null, mergeQueue: null });
    expect(projectCloudPrStatus(graph({ state: "MERGED", reviewDecision: "APPROVED" })).pr).not.toHaveProperty("reviewDecision");
    const { reader, githubFetch } = harness();
    // A token without merge queue access: GitHub nulls the field and reports an error beside it.
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ reviewDecision: "APPROVED", mergeQueueEntry: null }),
      errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "mergeQueueEntry"] }] }));
    const read = await reader.read(request);
    expect(read.pr).toMatchObject({ reviewDecision: "approved", mergeQueue: null });
    expect(read.declined).toEqual([]);
  });

  it("reads the armed auto-merge and whether it may be turned on or off, and a refused one as off", async () => {
    expect(projectCloudPrStatus(graph({ autoMergeRequest: { mergeMethod: "SQUASH", enabledAt: "2026-12-02T15:00:00Z" },
      viewerCanEnableAutoMerge: false, viewerCanDisableAutoMerge: true })).pr).toMatchObject({
      autoMerge: { method: "squash", enabledAt: Date.parse("2026-12-02T15:00:00Z") }, canEnableAutoMerge: false, canDisableAutoMerge: true,
    });
    expect(projectCloudPrStatus(graph({ autoMergeRequest: null, viewerCanEnableAutoMerge: true })).pr)
      .toMatchObject({ autoMerge: null, canEnableAutoMerge: true });
    // Fields GitHub did not report stay unknown rather than "off".
    expect(projectCloudPrStatus(graph()).pr).not.toHaveProperty("autoMerge");
    expect(projectCloudPrStatus(graph()).pr).not.toHaveProperty("canEnableAutoMerge");
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ autoMergeRequest: null }),
      errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "autoMergeRequest"] }] }));
    const read = await reader.read(request);
    expect(read.pr).toMatchObject({ autoMerge: null });
    expect(String(githubFetch.mock.calls[0]![1]!.body)).toContain("viewerCanEnableAutoMerge");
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
    expect(read.checks?.expected).toBeUndefined();
    expect(read.checks?.total).toBe(2);
  });

  it("adds the head commit's GitHub deployments, and keeps the checks when they cannot be read", async () => {
    const deployed = (oid: string) => ({ headDeployments: { nodes: [{ commit: { oid, deployments: { nodes: [
      { environment: "staging", state: "ACTIVE", description: null,
        latestStatus: { state: "SUCCESS", environmentUrl: "https://staging.example.test", description: "Deployed" } },
      { environment: "Preview", state: "ACTIVE", description: null, latestStatus: { state: "SUCCESS", environmentUrl: "https://example.test/", description: null } },
    ] } } }] } });
    expect(projectCloudPrStatus(graph(deployed(head))).checks.deployments).toEqual([
      { environment: "vercel preview", state: "success", description: null, url: "https://example.test" },
      { environment: "staging", state: "success", description: "Deployed", url: "https://staging.example.test" },
    ]);
    expect(projectCloudPrStatus(graph(deployed("c".repeat(40)))).checks.deployments.map((d) => d.environment)).toEqual(["vercel preview"]);
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(Response.json({ data: graph({ headDeployments: { nodes: [{ commit: { oid: head, deployments: null } }] } }),
      errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequest", "headDeployments", "nodes", 0, "commit", "deployments"] }] }));
    const read = await reader.read(request);
    expect(read.checks?.total).toBe(2);
    expect(read.checks?.deployments.map((d) => d.environment)).toEqual(["vercel preview"]);
    const query = (JSON.parse(String(githubFetch.mock.calls[0]![1]!.body)) as { query: string }).query;
    expect(query).toContain("headDeployments: commits(last:1){nodes{commit{oid deployments(first:20,orderBy:{field:CREATED_AT,direction:DESC})");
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

  it("never puts the token in a result, and refuses requests that name anything but a workspace's PR", async () => {
    const { reader, controlPlane } = harness();
    expect(JSON.stringify(await reader.read(request))).not.toContain("ghu_");
    for (const bad of [{ ...request, folder: ".." }, { ...request, extra: true }, { ...request, workspaceId: "x" },
      { ...request, repository: "withso/other", repositoryId: "9", branch: "main", githubUserId: "77" }])
      expect(await code(reader.read(bad))).toBe("MAC_READ_UNAVAILABLE");
    // The renderer's view of the pin never authorizes a read: one that is not the control plane's is declined.
    controlPlane.mockClear();
    expect(await code(reader.read({ ...request, expected: { repositoryId: "9", branch: "other" } }))).toBe("MAC_READ_UNAVAILABLE");
  });
});

describe("main's own evidence for a cloud PR read", () => {
  it("reads the workspace pin and the connection's App account once, as the signed-in session, then reuses them", async () => {
    const { reader, controlPlane, githubFetch } = harness();
    await reader.read(request); await reader.read(request);
    expect(controlPlane.mock.calls.map(([path]) => path).sort()).toEqual([
      `/v1/cloud-v2/github/connection?organizationId=${organizationId}`, `/v1/cloud-v2/workspaces/${workspaceId}`]);
    expect(JSON.parse(String(githubFetch.mock.calls[0]![1]!.body)).variables).toEqual({ owner: "withso", name: "zeros-dev-fixture", number: 56 });
  });

  it("uses the named repository of a workspace of several, and refuses the bare workspace there", async () => {
    const { reader, state, githubFetch } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: [
      { repository: "withso/api", checkoutPath: "/home/user/project/api", branch: "x", baseBranch: "main" },
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/web", branch: "feature", baseBranch: "main", github: pinned },
    ] });
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(reader.read({ ...request, folder: "web" }))).toBe("ok");
    expect(await code(reader.read({ ...request, folder: "missing" }))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).toHaveBeenCalledOnce();
  });

  it("hands the PR to the control plane for a personal access token, an unhealthy App, or no PR capability", async () => {
    for (const [status, doc] of [[connection("pat"), workspaceDoc()], [connection("github-app", null), workspaceDoc()],
      [connection("github-app", "77", "expired"), workspaceDoc()], [connection(), workspaceDoc({ capabilities: {} })],
      [connection(), workspaceDoc({ github: { ...pinned, branch: null } })], [null, workspaceDoc()], [connection(), null]] as const) {
      const { reader, state, githubFetch } = harness();
      state.status = status; state.doc = doc;
      expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
      expect(githubFetch).not.toHaveBeenCalled();
    }
  });

  it("admits no new read on expired evidence: a remote switch to a token is honored within five minutes", async () => {
    const { reader, state, controlPlane, advance } = harness();
    expect(await code(reader.read(request))).toBe("ok");
    state.status = connection("pat");
    advance(AUTHORITY_TTL_MS + 1);
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    // A failing control plane does not keep the old selection alive either.
    state.status = connection();
    controlPlane.mockClear();
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    controlPlane.mockRejectedValue(new Error("down"));
    advance(AUTHORITY_TTL_MS + 1);
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("re-reads the pin sooner when the renderer reports another one, and still decides by the control plane's", async () => {
    const { reader, state, controlPlane, advance } = harness();
    await reader.read(request);
    state.doc = workspaceDoc({ github: { ...pinned, branch: "next" } });
    controlPlane.mockClear();
    advance(31_000);
    const read = reader.read({ ...request, expected: { repositoryId: "4242", branch: "next" } });
    expect(await code(read)).toBe("MAC_READ_UNAVAILABLE");
    expect(controlPlane.mock.calls.map(([path]) => path)).toEqual([`/v1/cloud-v2/workspaces/${workspaceId}`]);
  });

  it("forgets the evidence on sign-out or an account switch", async () => {
    const { reader, controlPlane } = harness();
    await reader.read(request);
    reader.clear();
    controlPlane.mockClear();
    await reader.read(request);
    expect(controlPlane).toHaveBeenCalledTimes(2);
  });
});

describe("side effects of an earlier HTTP error", () => {
  it("asks for renewal of exactly the refused token, after rechecking once the 401 body is cancelled", async () => {
    const credential = vi.fn(async (rejected?: string) =>
      ({ accessToken: rejected ? "ghu_synthetic_token_renewed_padding" : "ghu_synthetic_token_old_padding", githubUserId: "77" }));
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const reader = createCloudPrReader({ credential, githubFetch, session: async () => session,
      controlPlane: controlPlaneFake({ doc: workspaceDoc(), status: connection() }) });
    expect(await code(reader.read(request))).toBe("ok");
    expect(credential.mock.calls[1]).toEqual(["ghu_synthetic_token_old_padding"]);
  });

  it("does not install an earlier session's backoff for the next session", async () => {
    const signedOut = { now: () => {} };
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
    githubFetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel() { signedOut.now(); } }),
      { status: 429, headers: { "retry-after": "600" } }));
    const created = createCloudPrReader({ credential: async () => ({ accessToken: "ghu_synthetic_token_1_padding", githubUserId: "77" }),
      githubFetch, session: async () => session, controlPlane: controlPlaneFake({ doc: workspaceDoc(), status: connection() }) });
    signedOut.now = () => created.clear();
    expect(await code(created.read(request))).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(created.read(request))).toBe("ok");
  });
});

describe("review round 4", () => {
  it("never answers a view for another checkout: the caller's pin must be the control plane's", async () => {
    const { reader, state, githubFetch } = harness();
    expect(await code(reader.read({ ...request, expected: { repositoryId: "4242", branch: "feature" } }))).toBe("ok");
    state.doc = workspaceDoc({ github: { ...pinned, branch: "next" } });
    // B's view, inside the re-read window: main still holds A's pin, so it declines rather than answer with A.
    expect(await code(reader.read({ ...request, expected: { repositoryId: "4242", branch: "next" } }))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).toHaveBeenCalledOnce();
  });

  it("does not let a view for another checkout join an outstanding read", async () => {
    const { reader, githubFetch, advance, state } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const a = reader.read({ ...request, expected: { repositoryId: "4242", branch: "feature" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    state.doc = workspaceDoc({ github: { ...pinned, branch: "next" } });
    advance(31_000);
    const b = reader.read({ ...request, expected: { repositoryId: "4242", branch: "next" } });
    githubFetch.mockResolvedValue(Response.json({ data: graph({ headRefName: "next" }) }));
    release(Response.json({ data: graph() }));
    expect(await code(a)).toBe("MAC_READ_UNAVAILABLE");
    expect((await b).pr?.headBranch).toBe("next");
  });

  it("re-reads the connection at once on a new change marker, and drops replies resolved under the old one", async () => {
    const { reader, state, githubFetch, controlPlane } = harness();
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1" } }))).toBe("ok");
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const inFlight = reader.read({ ...request, hint: { connection: "c1", checkout: "1" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledTimes(2));
    // Settings on this Mac selected a token: the renderer's marker changes.
    state.status = connection("pat");
    controlPlane.mockClear();
    expect(await code(reader.read({ ...request, hint: { connection: "c2", checkout: "1" } }))).toBe("MAC_READ_UNAVAILABLE");
    expect(controlPlane.mock.calls.map(([path]) => path)).toContain(`/v1/cloud-v2/github/connection?organizationId=${organizationId}`);
    release(Response.json({ data: graph() }));
    expect(await code(inFlight)).toBe("MAC_READ_UNAVAILABLE");
  });

  it("does not apply an App rate limit to an organization this Mac does not read for", async () => {
    const { reader, state, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "600" } }));
    expect(await code(reader.read(request))).toBe("GITHUB_RATE_LIMITED");
    state.status = connection("pat");
    expect(await code(reader.read({ ...request, organizationId: "33333333-3333-4333-8333-333333333333" }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("leaves a teammate's or read-only workspace to the control plane's PR route", async () => {
    for (const doc of [workspaceDoc({ readOnly: true }), workspaceDoc({ teamSharing: 1 }), null]) {
      const { reader, state, githubFetch } = harness();
      state.doc = doc;
      expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
      expect(githubFetch).not.toHaveBeenCalled();
    }
  });

  it("reads a workspace's document once for all of its repository folders", async () => {
    const { reader, state, controlPlane } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: [
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/web", branch: "feature", baseBranch: "main", github: pinned },
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/api", branch: "feature", baseBranch: "main", github: pinned },
    ] });
    await Promise.all([reader.read({ ...request, folder: "web" }), reader.read({ ...request, folder: "api" })]);
    expect(controlPlane.mock.calls.filter(([path]) => path.startsWith("/v1/cloud-v2/workspaces/"))).toHaveLength(1);
  });
});

describe("review round 5", () => {
  const hint = (connection: string, checkout: string) => ({ connection, checkout });

  it("after a switch, uses only a connection status requested after it, not one already in flight", async () => {
    const { reader, state, controlPlane } = harness();
    let releaseOld!: () => void;
    const original = controlPlane.getMockImplementation()!;
    // The pre-switch reply is fixed when the lookup starts (App), then held in transit.
    controlPlane.mockImplementationOnce(async path => { const reply = await original(path); await new Promise<void>(resolve => { releaseOld = resolve; }); return reply; });
    const before = reader.read({ ...request, hint: hint("c1", "1") });
    await vi.waitFor(() => expect(releaseOld).toBeTypeOf("function"));
    // Settings finished selecting a token while that lookup was in transit.
    const after = reader.read({ ...request, hint: hint("c2", "1") });
    state.status = connection("pat");
    releaseOld();
    expect(await code(after)).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(before)).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(reader.read({ ...request, hint: hint("c2", "1") }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("tracks connection changes per organization and checkout changes per workspace: alternating views re-read nothing", async () => {
    const { reader, state, controlPlane } = harness();
    const other = "44444444-4444-4444-8444-444444444444";
    const base = state.doc as { workspace: Record<string, unknown> };
    controlPlane.mockImplementation(async path => path.startsWith("/v1/cloud-v2/github/connection") ? state.status
      : path === `/v1/cloud-v2/workspaces/${workspaceId}` ? base : path === `/v1/cloud-v2/workspaces/${other}` ? { workspace: { ...base.workspace, id: other } } : null);
    for (let i = 0; i < 3; i++) {
      expect(await code(reader.read({ ...request, hint: hint("c1", "1") }))).toBe("ok");
      expect(await code(reader.read({ ...request, workspaceId: other, hint: hint("c1", "7") }))).toBe("ok");
    }
    expect(controlPlane).toHaveBeenCalledTimes(3);
  });

  it("does not share a read across a push to the same branch", async () => {
    const { reader, githubFetch } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const old = reader.read({ ...request, hint: hint("c1", "1") });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    const pushed = reader.read({ ...request, hint: hint("c1", "2") });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledTimes(2));
    release(Response.json({ data: graph() }));
    // Each view gets the read of its own lifetime (the renderer drops the older one under its newer stamp).
    expect(await code(old)).toBe("ok");
    expect(await code(pushed)).toBe("ok");
  });

  it("scopes GitHub's backoff to the account whose quota ran out", async () => {
    const state = { doc: workspaceDoc() as unknown, status: connection() as unknown };
    let user = "77";
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph({}, { viewer: { login: "u", databaseId: Number(user) } }) }));
    const reader = createCloudPrReader({ credential: async () => ({ accessToken: `ghu_synthetic_token_${user}_padding`, githubUserId: user }),
      githubFetch, session: async () => session, controlPlane: controlPlaneFake(state) });
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "600" } }));
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1" } }))).toBe("GITHUB_RATE_LIMITED");
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1" } }))).toBe("GITHUB_RATE_LIMITED");
    // Reconnected as another GitHub user under the same Zeros account: a new connection marker, no sign-out.
    user = "78"; state.status = connection("github-app", "78");
    expect(await code(reader.read({ ...request, hint: { connection: "c2", checkout: "1" } }))).toBe("ok");
    expect(githubFetch).toHaveBeenCalledTimes(2);
  });

  it("does not use, or charge a backoff to, a Mac credential known to be another account", async () => {
    const githubFetch = vi.fn<typeof fetch>(async () => new Response(null, { status: 429, headers: { "retry-after": "600" } }));
    let user = "78";
    const reader = createCloudPrReader({ credential: async () => ({ accessToken: `ghu_synthetic_token_${user}_padding`, githubUserId: user }),
      githubFetch, session: async () => session, controlPlane: controlPlaneFake({ doc: workspaceDoc(), status: connection() }) });
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).not.toHaveBeenCalled();
    user = "77";
    githubFetch.mockResolvedValue(Response.json({ data: graph() }));
    expect(await code(reader.read(request))).toBe("ok");
  });
});

describe("review round 6", () => {
  it("re-reads the connection when the renderer first confirms a generation another Mac produced", async () => {
    const { reader, state } = harness();
    expect(await code(reader.read({ ...request, hint: { connection: "[1,0,0,null]", checkout: "1" } }))).toBe("ok");
    // Another Mac selected a token; this Mac's Settings then confirmed that generation.
    state.status = connection("pat");
    expect(await code(reader.read({ ...request, hint: { connection: '[1,0,0,"g2"]', checkout: "1" } }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("never serves a GitHub reply from before a switch to a caller after it, even back on the same App", async () => {
    const { reader, state, githubFetch } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const before = reader.read({ ...request, hint: { connection: "c1", checkout: "1" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    state.status = connection("pat");
    expect(await code(reader.read({ ...request, hint: { connection: "c2", checkout: "1" } }))).toBe("MAC_READ_UNAVAILABLE");
    state.status = connection();
    const after = reader.read({ ...request, hint: { connection: "c3", checkout: "1" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledTimes(2));
    release(Response.json({ data: graph() }));
    expect(await code(before)).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(after)).toBe("ok");
  });

  it("keeps a repository's read current when a sibling repository of the workspace opens, with one document read", async () => {
    const { reader, state, githubFetch, controlPlane } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: [
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/web", branch: "feature", baseBranch: "main", github: pinned },
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/api", branch: "feature", baseBranch: "main", github: pinned },
    ] });
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const web = reader.read({ ...request, folder: "web", hint: { connection: "c1", checkout: "1" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    expect(await code(reader.read({ ...request, folder: "api", hint: { connection: "c1", checkout: "5" } }))).toBe("ok");
    release(Response.json({ data: graph() }));
    expect(await code(web)).toBe("ok");
    expect(controlPlane.mock.calls.filter(([path]) => path.startsWith("/v1/cloud-v2/workspaces/"))).toHaveLength(1);
  });
});

describe("review round 7", () => {
  const g1 = "a".repeat(64), g2 = "b".repeat(64);
  it("a read after this Mac confirms another Mac's switch re-reads the connection, however many checkouts were visited", async () => {
    const { reader, state, controlPlane } = harness();
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g1 } }))).toBe("ok");
    // Many checkouts visited since: their markers would once have evicted the organization's.
    for (let i = 0; i < 140; i++) await reader.read({ ...request, folder: `f${i}`, hint: { connection: "c1", checkout: String(i), generation: g1 } }).catch(() => {});
    state.status = { ...connection("pat"), generation: g2 };
    controlPlane.mockClear();
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g2 } }))).toBe("MAC_READ_UNAVAILABLE");
    expect(controlPlane.mock.calls.map(([path]) => path)).toContain(`/v1/cloud-v2/github/connection?organizationId=${organizationId}`);
  });

  it("re-reads once per newly confirmed generation, not on every poll", async () => {
    const { reader, controlPlane } = harness();
    await reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g1 } });
    controlPlane.mockClear();
    // The renderer confirmed a generation the server no longer reports; main asks once, then uses what it learned.
    for (let i = 0; i < 3; i++) await reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g2 } });
    expect(controlPlane.mock.calls.filter(([path]) => path.startsWith("/v1/cloud-v2/github/connection"))).toHaveLength(1);
  });

  it("waits for a sibling repository's document re-read, then delivers an unchanged repository's reply", async () => {
    const { reader, state, githubFetch, controlPlane } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: [
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/web", branch: "feature", baseBranch: "main", github: pinned },
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/api", branch: "feature", baseBranch: "main", github: pinned },
    ] });
    await reader.read({ ...request, folder: "web", hint: { connection: "c1", checkout: "1" } });
    await reader.read({ ...request, folder: "api", hint: { connection: "c1", checkout: "1" } });
    let releaseGithub!: (response: Response) => void, releaseDoc!: () => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { releaseGithub = resolve; }));
    const web = reader.read({ ...request, folder: "web", hint: { connection: "c1", checkout: "1" } });
    await vi.waitFor(() => expect(releaseGithub).toBeTypeOf("function"));
    const original = controlPlane.getMockImplementation()!;
    controlPlane.mockImplementationOnce(async path => { const reply = await original(path); await new Promise<void>(resolve => { releaseDoc = resolve; }); return reply; });
    // A new head in the sibling repository re-reads the shared document.
    const api = reader.read({ ...request, folder: "api", hint: { connection: "c1", checkout: "2" } });
    await vi.waitFor(() => expect(releaseDoc).toBeTypeOf("function"));
    releaseGithub(Response.json({ data: graph() }));
    releaseDoc();
    expect(await code(web)).toBe("ok");
    expect(await code(api)).toBe("ok");
  });

  it("applies the identity and backoff checks to a replacement credential after a 401", async () => {
    const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: graph() }));
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const reader = createCloudPrReader({ githubFetch, session: async () => session,
      credential: async rejected => rejected ? { accessToken: "ghu_synthetic_token_other_padding", githubUserId: "78" }
        : { accessToken: "ghu_synthetic_token_old_padding", githubUserId: "77" },
      controlPlane: controlPlaneFake({ doc: workspaceDoc(), status: connection() }) });
    expect(await code(reader.read(request))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).toHaveBeenCalledOnce();
  });
});

describe("review round 8", () => {
  const twoRepos = (webBranch = "feature") => workspaceDoc({ root: "/home/user/project", repositories: [
    { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/web", branch: webBranch, baseBranch: "main", github: { ...pinned, branch: webBranch } },
    { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/api", branch: "feature", baseBranch: "main", github: pinned },
  ] });

  it("re-checks the connection on a reopened window's first read, as Conductor's fresh command does", async () => {
    const { reader, state } = harness();
    expect(await code(reader.read({ ...request, hint: { connection: '["window-1",1,0,0,null]', checkout: "1" } }))).toBe("ok");
    state.status = connection("pat");
    // The window closed before any further read; a new one opens under the same session, without a confirmed generation.
    expect(await code(reader.read({ ...request, hint: { connection: '["window-2",1,0,0,null]', checkout: "1" } }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("compares a pending reply's pin with the latest document, not an older re-read that finished later", async () => {
    const { reader, state, githubFetch, controlPlane } = harness();
    state.doc = twoRepos();
    const hint = (checkout: string) => ({ connection: "c1", checkout, workspace: "1" });
    await reader.read({ ...request, folder: "web", hint: hint("1") });
    await reader.read({ ...request, folder: "api", hint: hint("1") });
    let releaseGithub!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { releaseGithub = resolve; }));
    const web = reader.read({ ...request, folder: "web", hint: hint("1") });
    await vi.waitFor(() => expect(releaseGithub).toBeTypeOf("function"));
    const original = controlPlane.getMockImplementation()!;
    let releaseOlder!: () => void;
    const olderReply = twoRepos();
    controlPlane.mockImplementationOnce(async () => { await new Promise<void>(resolve => { releaseOlder = resolve; }); return olderReply; });
    const api = reader.read({ ...request, folder: "api", hint: hint("2") });
    await vi.waitFor(() => expect(releaseOlder).toBeTypeOf("function"));
    // A newer re-read (web moved to another branch) replaces the entry and completes first.
    state.doc = twoRepos("next");
    controlPlane.mockImplementation(original);
    await reader.read({ ...request, folder: "web", hint: hint("3") }).catch(() => {});
    releaseOlder();
    releaseGithub(Response.json({ data: graph() }));
    expect(await code(web)).toBe("MAC_READ_UNAVAILABLE");
    await api.catch(() => {});
  });

  it("re-reads a workspace document once for a workspace-wide ref notice, whichever repositories ask", async () => {
    const { reader, state, controlPlane } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: Array.from({ length: 10 }, (_, i) => ({
      repository: "withso/zeros-dev-fixture", checkoutPath: `/home/user/project/r${i}`, branch: "feature", baseBranch: "main", github: pinned })) });
    for (let i = 0; i < 10; i++) await reader.read({ ...request, folder: `r${i}`, hint: { connection: "c1", checkout: "1", workspace: "1" } });
    controlPlane.mockClear();
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      reader.read({ ...request, folder: `r${i}`, hint: { connection: "c1", checkout: "1", workspace: "2" } })));
    expect(controlPlane.mock.calls.filter(([path]) => path.startsWith("/v1/cloud-v2/workspaces/"))).toHaveLength(1);
  });
});

describe("review round 9", () => {
  const g1 = "a".repeat(64), g2 = "b".repeat(64);
  const many = (n: number) => Array.from({ length: n }, (_, i) => `${String(i).padStart(8, "0")}-4444-4444-8444-444444444444`);

  it("keeps the confirmed generation with the account evidence, whatever other organizations do", async () => {
    const { reader, state, controlPlane } = harness();
    const base = controlPlane.getMockImplementation()!;
    controlPlane.mockImplementation(async path => path.startsWith("/v1/cloud-v2/workspaces/") && !path.endsWith(workspaceId)
      ? { workspace: { ...workspaceDoc().workspace, id: path.split("/").pop(), organizationId: "55555555-5555-4555-8555-555555555555" } }
      : base(path));
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g1 } }))).toBe("ok");
    // 140 distinct organizations (more than any marker map held before), each with its own workspace.
    for (const other of many(140))
      await reader.read({ organizationId: other, workspaceId: other, prNumber: 56,
        hint: { connection: `o-${other}`, checkout: "1" } }).catch(() => {});
    state.status = { ...connection("pat"), generation: g2 };
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", generation: g2 } }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("does not confuse a repository named `workspace` with the workspace-wide marker", async () => {
    const { reader, state, controlPlane } = harness();
    state.doc = workspaceDoc({ root: "/home/user/project", repositories: [
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/workspace", branch: "feature", baseBranch: "main", github: pinned },
      { repository: "withso/zeros-dev-fixture", checkoutPath: "/home/user/project/api", branch: "feature", baseBranch: "main", github: pinned },
    ] });
    for (let i = 0; i < 6; i++) await reader.read({ ...request, folder: "workspace", hint: { connection: "c1", checkout: "7", workspace: "3" } });
    expect(controlPlane.mock.calls.filter(([path]) => path.startsWith("/v1/cloud-v2/workspaces/"))).toHaveLength(1);
  });

  it("applies a workspace ref notice after many other workspaces were visited: the document keeps what it reflects", async () => {
    const { reader, state, controlPlane } = harness();
    const base = controlPlane.getMockImplementation()!;
    controlPlane.mockImplementation(async path => path.startsWith("/v1/cloud-v2/workspaces/") && !path.endsWith(workspaceId)
      ? { workspace: { ...workspaceDoc().workspace, id: path.split("/").pop() } } : base(path));
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", workspace: "1" } }))).toBe("ok");
    // 70 other two-marker workspaces: 140 markers, beyond the 128 a shared marker map held before.
    for (const other of many(70)) await reader.read({ ...request, workspaceId: other, hint: { connection: "c1", checkout: "1", workspace: "1" } });
    // The branch changed; the worker's ref notice arrives before the catalog.
    state.doc = workspaceDoc({ github: { ...pinned, branch: "next" } });
    controlPlane.mockClear();
    expect(await code(reader.read({ ...request, hint: { connection: "c1", checkout: "1", workspace: "2" } }))).toBe("MAC_READ_UNAVAILABLE");
    expect(controlPlane.mock.calls.filter(([path]) => path.endsWith(workspaceId))).toHaveLength(1);
  });
});

describe("why main hands a read to the control plane", () => {
  const reason = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string; reason?: string }) =>
    `${error.code}:${error.reason}`);

  it("names a closed reason for each decline, so the census can tell a missing credential from a token connection", async () => {
    expect(await reason(harness({ credential: null }).reader.read(request))).toBe("MAC_READ_UNAVAILABLE:no_credential");
    expect(await reason(harness({ credential: { accessToken: "ghu_synthetic_token_x_padding", githubUserId: "78" } }).reader.read(request)))
      .toBe("MAC_READ_UNAVAILABLE:other_account");
    const token = harness(); token.state.status = connection("pat");
    expect(await reason(token.reader.read(request))).toBe("MAC_READ_UNAVAILABLE:not_app_connection");
    const teammate = harness(); teammate.state.doc = workspaceDoc({ teamSharing: 1 });
    expect(await reason(teammate.reader.read(request))).toBe("MAC_READ_UNAVAILABLE:no_pin");
    const other = harness();
    expect(await reason(other.reader.read({ ...request, expected: { repositoryId: "4242", branch: "elsewhere" } })))
      .toBe("MAC_READ_UNAVAILABLE:other_pin");
    const signedOut = harness(); signedOut.state.session = null;
    expect(await reason(signedOut.reader.read(request))).toBe("MAC_READ_UNAVAILABLE:no_session");
    const refused = harness(); refused.githubFetch.mockResolvedValue(new Response(null, { status: 401 }));
    expect(await reason(refused.reader.read(request))).toBe("MAC_READ_UNAVAILABLE:unauthorized");
    const fork = harness();
    fork.githubFetch.mockResolvedValue(Response.json({ data: graph({ headRepository: { databaseId: 9, nameWithOwner: "someone/fork" } }) }));
    expect(await reason(fork.reader.read(request))).toBe("MAC_READ_UNAVAILABLE:inexact");
    expect(await reason(harness().reader.read({ ...request, prNumber: -1 }))).toBe("MAC_READ_UNAVAILABLE:invalid_request");
  });
});

// B10: a cloud create's "Create from source" read GitHub with the Local engine's token and said "Not signed in to
// GitHub" while the cloud's GitHub App was connected. It reads as the organization's cloud connection account instead.
describe("cloud create sources read on the Mac", () => {
  const sources = (kind: "branches" | "prs") => ({ organizationId, repository: "withso/zeros-dev-fixture", kind });
  const repository = (extra: Record<string, unknown>) => ({ data: {
    viewer: { login: "contributor", databaseId: 77 },
    repository: { nameWithOwner: "Withso/zeros-dev-fixture", defaultBranchRef: { name: "main" }, ...extra },
  } });
  it("lists branches and open pull requests as the cloud connection's GitHub account, from one fixed query each", async () => {
    const { reader, githubFetch, controlPlane } = harness();
    githubFetch.mockResolvedValueOnce(Response.json(repository({ refs: { nodes: [{ name: "feature" }, { name: "main" }] } })));
    await expect(reader.sources(sources("branches"))).resolves.toEqual([
      { name: "feature", isDefault: false }, { name: "main", isDefault: true }]);
    githubFetch.mockResolvedValueOnce(Response.json(repository({ pullRequests: { nodes: [{ number: 7, title: "Fix", isDraft: false,
      url: "https://github.com/withso/zeros-dev-fixture/pull/7", headRefName: "fix", baseRefName: "main",
      headRepository: { nameWithOwner: "withso/zeros-dev-fixture" } }] } })));
    await expect(reader.sources(sources("prs"))).resolves.toEqual([{ number: 7, title: "Fix", isDraft: false,
      url: "https://github.com/withso/zeros-dev-fixture/pull/7", headBranch: "fix", baseBranch: "main", headRepository: "withso/zeros-dev-fixture" }]);
    const body = (call: number) => JSON.parse(String(githubFetch.mock.calls[call]![1]!.body)) as { query: string; variables: unknown };
    expect(body(0).variables).toEqual({ owner: "withso", name: "zeros-dev-fixture" });
    expect(body(0).query).toContain("refs(refPrefix:");
    expect(body(1).query).toContain("pullRequests(states:[OPEN]");
    // Only the organization's connection is asked, once for both reads; no workspace is involved.
    expect(controlPlane.mock.calls.map(([path]) => path)).toEqual([`/v1/cloud-v2/github/connection?organizationId=${organizationId}`]);
  });
  it("declines without the cloud's GitHub App account, this Mac's credential for it, or a reply for exactly that account and repository", async () => {
    const noApp = harness(); noApp.state.status = connection("pat");
    expect(await code(noApp.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    expect(noApp.githubFetch).not.toHaveBeenCalled();
    const noCredential = harness({ credential: null });
    expect(await code(noCredential.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    const otherAccount = harness({ credential: { accessToken: "ghu_other_synthetic_padding", githubUserId: "78" } });
    expect(await code(otherAccount.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    expect(otherAccount.githubFetch).not.toHaveBeenCalled();
    const otherViewer = harness();
    otherViewer.githubFetch.mockResolvedValueOnce(Response.json({ data: { viewer: { databaseId: 78 },
      repository: { nameWithOwner: "withso/zeros-dev-fixture", refs: { nodes: [] } } } }));
    expect(await code(otherViewer.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    const otherRepository = harness();
    otherRepository.githubFetch.mockResolvedValueOnce(Response.json(repository({ nameWithOwner: "withso/other", refs: { nodes: [] } })));
    expect(await code(otherRepository.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    const missing = harness();
    missing.githubFetch.mockResolvedValueOnce(Response.json({ data: { viewer: { databaseId: 77 }, repository: null },
      errors: [{ type: "NOT_FOUND", path: ["repository"] }] }));
    expect(await code(missing.reader.sources(sources("branches")))).toBe("MAC_READ_UNAVAILABLE");
    for (const bad of [{ ...sources("branches"), repository: "../x" }, { ...sources("branches"), kind: "tags" }, { ...sources("prs"), extra: 1 }])
      expect(await code(harness().reader.sources(bad))).toBe("MAC_READ_UNAVAILABLE");
  });
});

// R11-2: every failed GitHub read reached the renderer as one code with no cause. The error keeps a closed cause class
// for main's log; the code and copy the renderer sees are unchanged.
describe("why a GitHub read on this Mac failed", () => {
  const failure = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string; failure?: unknown }) =>
    ({ code: error.code, failure: error.failure }));

  it("names the cause of a GITHUB_API_ERROR: a timeout, a failed fetch, GitHub's status, or an unreadable reply", async () => {
    const timedOut = harness();
    timedOut.githubFetch.mockRejectedValue(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(await failure(timedOut.reader.read(request))).toEqual({ code: "GITHUB_API_ERROR", failure: { cause: "timeout", lookup: "status" } });
    const offline = harness();
    offline.githubFetch.mockRejectedValue(new TypeError("fetch failed"));
    expect(await failure(offline.reader.read(request))).toEqual({ code: "GITHUB_API_ERROR", failure: { cause: "fetch", lookup: "status" } });
    const upstream = harness();
    upstream.githubFetch.mockResolvedValue(new Response("ghu_leak upstream text", { status: 502 }));
    expect(await failure(upstream.reader.read(request))).toEqual({ code: "GITHUB_API_ERROR",
      failure: { cause: "status", status: 502, lookup: "status" } });
    const garbled = harness();
    garbled.githubFetch.mockResolvedValue(new Response("<html>", { status: 200 }));
    expect(await failure(garbled.reader.read(request))).toEqual({ code: "GITHUB_API_ERROR", failure: { cause: "unreadable", lookup: "status" } });
  });

  it("names a control-plane document read that failed apart from a document that pins nothing", async () => {
    const down = harness();
    down.controlPlane.mockImplementation(async (path: string) => {
      if (path.startsWith("/v1/cloud-v2/github/connection")) return connection();
      throw new Error("Control plane unavailable");
    });
    const read = await down.reader.read(request).then(() => "ok", (error: { code?: string; reason?: string }) => `${error.code}:${error.reason}`);
    expect(read).toBe("MAC_READ_UNAVAILABLE:no_document");
  });

  it("describes a failure for main's log with closed names only: the gh read, its parts, step and cause", () => {
    const error = new CloudPrReadError("GITHUB_API_ERROR", "GitHub could not be reached. Try again.", undefined,
      { cause: "status", status: 502, lookup: "status" });
    expect(describeCloudPrFailure("cloud_pr_status", { ...request, parts: ["status", "inline"] }, error))
      .toBe("github_failed command=cloud_pr_status reads=gh.prGet,gh.prChecks,gh.prInlineReview step=status cause=status status=502");
    expect(describeCloudPrFailure("cloud_pr_review_diff", request, new CloudPrReadError("GITHUB_API_ERROR", "x", undefined,
      { cause: "timeout", lookup: "diff" }))).toBe("github_failed command=cloud_pr_review_diff reads=gh.prReviewDiff step=diff cause=timeout");
    // Anything else (no cause recorded, an unexpected error) is `other`; nothing from the error or request text is copied.
    expect(describeCloudPrFailure("cloud_pr_status", { ...request, parts: ["ghu_x"] }, new Error("ghu_leak https://x.test/?token=1")))
      .toBe("github_failed command=cloud_pr_status reads=gh.prGet,gh.prChecks cause=other");
  });
});

// R11-3: the ~14 s between a push and the new commit in Review was not attributable to any hop.
describe("hop timings for the census", () => {
  it("times the control-plane document read and the GitHub query of a PR read, failed or not", async () => {
    let now = 1_000_000;
    const timing = vi.fn();
    const githubFetch = vi.fn<typeof fetch>(async () => { now += 1_500; return Response.json({ data: graph() }); });
    const controlPlane = vi.fn(async (path: string) => {
      if (path.startsWith("/v1/cloud-v2/github/connection")) return connection();
      now += 400;
      return workspaceDoc();
    });
    const reader = createCloudPrReader({ credential: async () => ({ accessToken: "ghu_synthetic_token_t_padding", githubUserId: "77" }),
      githubFetch, session: async () => session, controlPlane, now: () => now, timing });
    await reader.read(request);
    expect(timing.mock.calls).toEqual([["document", 400], ["github", 1_500]]);
    githubFetch.mockImplementationOnce(async () => { now += 15_000; throw new DOMException("timeout", "TimeoutError"); });
    await expect(reader.read({ ...request, prNumber: 57 })).rejects.toMatchObject({ code: "GITHUB_API_ERROR" });
    expect(timing.mock.calls.slice(2)).toEqual([["github", 15_000]]);
  });
});

describe("a cloud PR's check annotations read on the Mac", () => {
  const ask = { ...request, checkRunId: 9001 };
  const annotations = [
    { annotation_level: "warning", title: "", message: "Node.js 16 actions are deprecated.", path: ".github" },
    { annotation_level: "failure", title: "", message: "The job was not started because recent account payments have failed." },
  ];
  function annotated(reply: () => Response = () => Response.json(annotations)) {
    const h = harness();
    h.githubFetch.mockImplementation(async (url) => String(url).includes("/check-runs/") ? reply() : Response.json({ data: graph() }));
    return h;
  }

  it("checks the PR is the pinned branch's own, then reads the run's first page as one reason", async () => {
    const { reader, githubFetch } = annotated();
    await expect(reader.annotations(ask)).resolves.toEqual({
      reason: "The job was not started because recent account payments have failed.\nNode.js 16 actions are deprecated.",
    });
    const urls = githubFetch.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual(["https://api.github.com/graphql",
      "https://api.github.com/repos/withso/zeros-dev-fixture/check-runs/9001/annotations?per_page=50", "https://api.github.com/graphql"]);
    const init = githubFetch.mock.calls[1]![1]!;
    expect(init).toMatchObject({ method: "GET", redirect: "error" });
    expect((init.headers as Record<string, string>).accept).toBe("application/vnd.github+json");
  });

  it("leaves the read to the control plane when the PR moved while its annotations were read", async () => {
    const { reader, githubFetch } = annotated();
    let revisions = 0;
    githubFetch.mockImplementation(async (url) => String(url).includes("/check-runs/") ? Response.json(annotations)
      : Response.json({ data: graph(++revisions > 1 ? { headRefOid: "c".repeat(40) } : {}) }));
    expect(await code(reader.annotations(ask))).toBe("MAC_READ_UNAVAILABLE");
    expect(githubFetch).toHaveBeenCalledTimes(3);
  });

  it("answers no reason for a run without annotations", async () => {
    const { reader } = annotated(() => Response.json([]));
    await expect(reader.annotations(ask)).resolves.toEqual({ reason: null });
  });

  it("leaves another branch's PR, another account's token and an odd reply to the control plane", async () => {
    const other = harness();
    other.githubFetch.mockImplementation(async () => Response.json({ data: graph({ headRefName: "other" }) }));
    expect(await code(other.reader.annotations(ask))).toBe("MAC_READ_UNAVAILABLE");
    expect(other.githubFetch).toHaveBeenCalledTimes(1);
    expect(await code(annotated(() => Response.json({ message: "x" })).reader.annotations(ask))).toBe("MAC_READ_UNAVAILABLE");
    expect(await code(harness({ credential: { accessToken: "ghu_synthetic_other_padding", githubUserId: "78" } }).reader.annotations(ask)))
      .toBe("MAC_READ_UNAVAILABLE");
    expect(await code(harness().reader.annotations({ ...ask, checkRunId: 0 }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("names GitHub's failure and rate limit by their fixed codes", async () => {
    const failed = annotated(() => new Response(null, { status: 404 }));
    const error = await failed.reader.annotations(ask).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "GITHUB_API_ERROR", failure: { lookup: "annotations", cause: "status", status: 404 } });
    expect(describeCloudPrFailure("cloud_pr_check_annotations", ask, error))
      .toBe("github_failed command=cloud_pr_check_annotations reads=gh.prCheckAnnotations step=annotations cause=status status=404");
    const limited = annotated(() => new Response(null, { status: 429, headers: { "retry-after": "30" } }));
    expect(await code(limited.reader.annotations(ask))).toBe("GITHUB_RATE_LIMITED");
  });
});

describe("a cloud PR's job log read on the Mac", () => {
  const ask = { ...request, checkRunId: 9001 };
  const storage = "https://logs.example.test/job/9001?sig=synthetic";
  function logged(reply: () => Response = () => new Response("line one\nline two\n"), location = storage) {
    const h = harness();
    h.githubFetch.mockImplementation(async (url) => String(url).startsWith("https://logs.example.test/") ? reply()
      : String(url).includes("/actions/jobs/") ? new Response(null, { status: 302, headers: { location } })
      : Response.json({ data: graph() }));
    return h;
  }

  it("checks the PR is the pinned branch's own, then reads the log from its storage without the token", async () => {
    const { reader, githubFetch } = logged();
    await expect(reader.log(ask)).resolves.toEqual({ log: "line one\nline two\n", truncated: false });
    const urls = githubFetch.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual(["https://api.github.com/graphql", "https://api.github.com/repos/withso/zeros-dev-fixture/actions/jobs/9001/logs",
      storage, "https://api.github.com/graphql"]);
    expect(githubFetch.mock.calls[1]![1]).toMatchObject({ method: "GET", redirect: "manual" });
    const stored = githubFetch.mock.calls[2]![1]!;
    expect(stored).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(stored.headers).has("authorization")).toBe(false);
  });

  it("leaves the read to the control plane for another branch's PR, a moved PR or an odd storage address", async () => {
    const other = harness();
    other.githubFetch.mockImplementation(async () => Response.json({ data: graph({ headRefName: "other" }) }));
    expect(await code(other.reader.log(ask))).toBe("MAC_READ_UNAVAILABLE");
    expect(other.githubFetch).toHaveBeenCalledTimes(1);
    const moved = logged();
    let revisions = 0;
    moved.githubFetch.mockImplementation(async (url) => String(url).startsWith("https://logs.example.test/") ? new Response("x\n")
      : String(url).includes("/actions/jobs/") ? new Response(null, { status: 302, headers: { location: storage } })
      : Response.json({ data: graph(++revisions > 1 ? { headRefOid: "c".repeat(40) } : {}) }));
    expect(await code(moved.reader.log(ask))).toBe("MAC_READ_UNAVAILABLE");
    const plain = logged(undefined, "http://logs.example.test/job/9001");
    expect(await code(plain.reader.log(ask))).toBe("GITHUB_API_ERROR");
    expect(plain.githubFetch.mock.calls.map(([url]) => String(url))).not.toContain("http://logs.example.test/job/9001");
    expect(await code(harness().reader.log({ ...ask, checkRunId: 0 }))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("names a failed log read by its fixed codes", async () => {
    const h = harness();
    h.githubFetch.mockImplementation(async (url) => String(url).includes("/actions/jobs/") ? new Response(null, { status: 410 })
      : Response.json({ data: graph() }));
    const error = await h.reader.log(ask).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "GITHUB_API_ERROR", failure: { lookup: "log", cause: "status", status: 410 } });
    expect(describeCloudPrFailure("cloud_pr_check_log", ask, error))
      .toBe("github_failed command=cloud_pr_check_log reads=gh.prCheckLog step=log cause=status status=410");
  });
});
