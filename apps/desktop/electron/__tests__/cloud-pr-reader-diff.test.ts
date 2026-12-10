import { describe, expect, it, vi } from "vitest";
import { createCloudPrReader } from "../cloud-pr-reader";

const organizationId = "11111111-1111-4111-8111-111111111111", workspaceId = "22222222-2222-4222-8222-222222222222";
const request = { organizationId, workspaceId, prNumber: 56 };
const head = "a".repeat(40), base = "b".repeat(40);
const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
const revision = (overrides: Record<string, unknown> = {}) => ({ data: {
  rateLimit: { cost: 1, remaining: 4990, resetAt: "2026-12-05T18:00:00Z" },
  viewer: { login: "contributor", databaseId: 77 },
  repository: { databaseId: 4242, pullRequest: { number: 56, headRefName: "feature", headRefOid: head, baseRefOid: base,
    baseRepository: { databaseId: 4242 }, headRepository: { databaseId: 4242 }, ...overrides } },
} });

function harness(revisions: Array<Record<string, unknown>> = [{}, {}], diff: () => Response = () => new Response(patch)) {
  const replies = [...revisions];
  const githubFetch = vi.fn<typeof fetch>(async input => String(input).endsWith("/graphql")
    ? Response.json(revision(replies.shift() ?? {})) : diff());
  const controlPlane = vi.fn(async (path: string) => path.startsWith("/v1/cloud-v2/github/connection")
    ? { generation: "c".repeat(64), selectedMethod: "github-app", methods: { "github-app": { health: "connected", githubUserId: "77" } } }
    : { workspace: { id: workspaceId, organizationId, repository: "withso/zeros-dev-fixture", capabilities: { githubPullRequests: 1 },
      github: { repositoryId: "4242", branch: "feature" } } });
  const reader = createCloudPrReader({ credential: async () => ({ accessToken: "ghu_synthetic_token_padding", githubUserId: "77" }),
    githubFetch, session: async () => ({ sub: "user_1" }), controlPlane });
  return { reader, githubFetch };
}

describe("a cloud PR's Review diff read on this Mac", () => {
  it("reads the published diff from GitHub between two checks of the PR's identity and revision", async () => {
    const { reader, githubFetch } = harness();
    await expect(reader.diff(request)).resolves.toEqual({ headSha: head, baseSha: base, patch });
    const urls = githubFetch.mock.calls.map(([input]) => String(input));
    expect(urls).toEqual(["https://api.github.com/graphql", "https://api.github.com/repos/withso/zeros-dev-fixture/pulls/56",
      "https://api.github.com/graphql"]);
    const init = githubFetch.mock.calls[1]![1]!;
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).get("accept")).toBe("application/vnd.github.diff");
  });

  it("hands the read to Zeros when the head or base moved while the diff was read", async () => {
    await expect(harness([{}, { headRefOid: "c".repeat(40) }]).reader.diff(request)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
    await expect(harness([{}, { baseRefOid: "c".repeat(40) }]).reader.diff(request)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
  });

  it("hands the read to Zeros for another branch's or a fork's PR, before reading any diff", async () => {
    for (const other of [{ headRefName: "elsewhere" }, { headRepository: { databaseId: 9 } }]) {
      const { reader, githubFetch } = harness([other, other]);
      await expect(reader.diff(request)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
      expect(githubFetch.mock.calls.map(([input]) => String(input))).toEqual(["https://api.github.com/graphql"]);
    }
  });

  it("hands a diff larger than the control plane's limit to Zeros, which answers it the same way", async () => {
    const { reader } = harness([{}, {}], () => new Response("x".repeat(2 * 1024 * 1024 + 1)));
    await expect(reader.diff(request)).rejects.toMatchObject({ code: "MAC_READ_UNAVAILABLE" });
  });

  it("fails a diff whose body stops mid-read, and keeps an empty diff that was read in full", async () => {
    const broken = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("diff --git")); controller.error(new TypeError("terminated")); },
    }));
    await expect(harness([{}, {}], broken).reader.diff(request))
      .rejects.toMatchObject({ code: "GITHUB_API_ERROR", failure: { cause: "fetch", lookup: "diff" } });
    await expect(harness([{}, {}], () => new Response("")).reader.diff(request))
      .resolves.toEqual({ headSha: head, baseSha: base, patch: "" });
  });

  it("backs off on GitHub's rate limit rather than reading through Zeros", async () => {
    const { reader } = harness([{}, {}], () => new Response("", { status: 429, headers: { "retry-after": "30" } }));
    await expect(reader.diff(request)).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED" });
  });
});
