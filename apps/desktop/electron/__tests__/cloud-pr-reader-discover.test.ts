import { describe, expect, it, vi } from "vitest";
import { createCloudPrReader, projectCloudPrDiscovery, type CloudPrReaderCredential } from "../cloud-pr-reader";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const request = { organizationId, workspaceId };
const target = { repository: "withso/zeros-dev-fixture", repositoryId: "4242", branch: "feature", baseBranch: "main" };
const own = { databaseId: 4242 };
const pr = (number: number, state: string, base = "main", updatedAt = `2026-12-03T0${number % 10}:00:00Z`, overrides: Record<string, unknown> = {}) => ({
  number, url: `https://github.com/withso/zeros-dev-fixture/pull/${number}`, state, isDraft: false, updatedAt,
  baseRefName: base, headRefName: "feature", baseRepository: own, headRepository: own, ...overrides });
const reply = (nodes: unknown[], top: Record<string, unknown> = {}) => ({
  rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-12-03T18:00:00Z" }, viewer: { login: "contributor", databaseId: 77 },
  repository: { databaseId: 4242, pullRequests: { totalCount: nodes.length, nodes } }, ...top });

function harness(options: { credential?: CloudPrReaderCredential | null; method?: string } = {}) {
  const githubFetch = vi.fn<typeof fetch>(async () => Response.json({ data: reply([]) }));
  const state = { baseBranch: "main" };
  const controlPlane = vi.fn(async (path: string) => path.startsWith("/v1/cloud-v2/github/connection")
    ? { generation: "a".repeat(64), selectedMethod: options.method ?? "github-app", methods: { "github-app": { health: "connected", githubUserId: "77" } } }
    : { workspace: { id: workspaceId, organizationId, repository: target.repository, capabilities: { githubPullRequests: 1 },
      github: { repositoryId: "4242", branch: "feature", baseBranch: state.baseBranch } } });
  const reader = createCloudPrReader({ githubFetch, controlPlane, session: async () => ({ sub: "user_1" }),
    credential: async () => options.credential === undefined ? { accessToken: "ghu_synthetic_token_padding", githubUserId: "77" } : options.credential });
  return { reader, githubFetch, controlPlane, state };
}
const code = (promise: Promise<unknown>) => promise.then(() => "ok", (error: { code?: string }) => error.code);

describe("finding a cloud workspace's PR on the Mac", () => {
  it("selects as the control plane's lookup does: open on the base branch, else open, else the newest", () => {
    expect(projectCloudPrDiscovery(reply([pr(9, "MERGED"), pr(8, "OPEN", "release"), pr(7, "OPEN")]), target))
      .toEqual({ number: 7, url: "https://github.com/withso/zeros-dev-fixture/pull/7", state: "ready" });
    expect(projectCloudPrDiscovery(reply([pr(9, "CLOSED"), pr(8, "OPEN", "release")]), target)?.number).toBe(8);
    expect(projectCloudPrDiscovery(reply([pr(9, "MERGED"), pr(8, "CLOSED")]), target)).toMatchObject({ number: 9, state: "merged" });
    expect(projectCloudPrDiscovery(reply([pr(6, "OPEN", "main", undefined, { isDraft: true })]), target)?.state).toBe("draft");
    expect(projectCloudPrDiscovery(reply([]), target)).toBeNull();
  });

  it("never takes a fork's PR or another branch's", () => {
    expect(projectCloudPrDiscovery(reply([pr(5, "OPEN", "main", undefined, { headRepository: { databaseId: 9 } }),
      pr(4, "OPEN", "main", undefined, { headRefName: "feature-2" })]), target)).toBeNull();
  });

  it("finds through one GitHub query for the pinned branch, and shares it with views asking meanwhile", async () => {
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValue(Response.json({ data: reply([pr(7, "OPEN")]) }));
    const [a, b] = await Promise.all([reader.discover(request), reader.discover(request)]);
    expect(a).toEqual(b);
    expect(a?.number).toBe(7);
    expect(githubFetch).toHaveBeenCalledOnce();
    const body = JSON.parse(String(githubFetch.mock.calls[0]![1]!.body));
    expect(body.variables).toEqual({ owner: "withso", name: "zeros-dev-fixture", branch: "feature" });
    expect(body.query).toContain("pullRequests(headRefName:$branch,first:100");
  });

  it("hands the lookup to the control plane when the answer could differ from its own", async () => {
    const cases: Array<[string, unknown]> = [
      ["more than one page", { ...reply([pr(7, "OPEN")]), repository: { databaseId: 4242, pullRequests: { totalCount: 101, nodes: [pr(7, "OPEN")] } } }],
      ["two candidates updated at the same time", reply([pr(7, "OPEN", "main", "2026-12-03T05:00:00Z"), pr(6, "OPEN", "main", "2026-12-03T05:00:00Z")])],
      ["another GitHub account", reply([pr(7, "OPEN")], { viewer: { login: "someone", databaseId: 78 } })],
      ["a renamed repository", { ...reply([pr(7, "OPEN")]), repository: { databaseId: 9, pullRequests: { totalCount: 1, nodes: [pr(7, "OPEN")] } } }],
      ["a URL that is not a GitHub PR", reply([pr(7, "OPEN", "main", undefined, { url: "https://example.test/pull/7" })])],
    ];
    for (const [name, data] of cases) {
      const { reader, githubFetch } = harness();
      githubFetch.mockResolvedValue(Response.json({ data }));
      expect([name, await code(reader.discover(request))]).toEqual([name, "MAC_READ_UNAVAILABLE"]);
    }
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValue(Response.json({ data: reply([]), errors: [{ type: "FORBIDDEN", path: ["repository", "pullRequests"] }] }));
    expect(await code(reader.discover(request))).toBe("MAC_READ_UNAVAILABLE");
  });

  it("hands it to the control plane without an App credential here, or for a token connection", async () => {
    for (const options of [{ credential: null }, { method: "pat" }]) {
      const { reader, githubFetch } = harness(options);
      expect(await code(reader.discover(request))).toBe("MAC_READ_UNAVAILABLE");
      expect(githubFetch).not.toHaveBeenCalled();
    }
  });

  it("honors GitHub's backoff, and drops a reply that arrives after a sign-out", async () => {
    const { reader, githubFetch } = harness();
    githubFetch.mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "60" } }));
    expect(await code(reader.discover(request))).toBe("GITHUB_RATE_LIMITED");
    expect(await code(reader.discover(request))).toBe("GITHUB_RATE_LIMITED");
    expect(githubFetch).toHaveBeenCalledOnce();
    const late = harness();
    let release!: (response: Response) => void;
    late.githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = late.reader.discover(request);
    await vi.waitFor(() => expect(late.githubFetch).toHaveBeenCalledOnce());
    late.reader.clear();
    release(Response.json({ data: reply([pr(7, "OPEN")]) }));
    expect(await code(pending)).toBe("MAC_READ_UNAVAILABLE");
  });

  it("does not deliver a lookup made under an earlier base branch", async () => {
    const { reader, githubFetch, state } = harness();
    let release!: (response: Response) => void;
    githubFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const early = reader.discover({ ...request, hint: { connection: "c1", checkout: "1" } });
    await vi.waitFor(() => expect(githubFetch).toHaveBeenCalledOnce());
    // The preferred base became release (#8's); a newer view re-reads the workspace while #7's lookup is in flight.
    state.baseBranch = "release";
    githubFetch.mockResolvedValue(Response.json({ data: reply([pr(8, "OPEN", "release"), pr(7, "OPEN")]) }));
    await expect(reader.discover({ ...request, hint: { connection: "c1", checkout: "2" } })).resolves.toMatchObject({ number: 8 });
    release(Response.json({ data: reply([pr(7, "OPEN")]) }));
    expect(await code(early)).toBe("MAC_READ_UNAVAILABLE");
  });
});
