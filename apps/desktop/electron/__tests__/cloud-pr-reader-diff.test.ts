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

describe("a Review diff GitHub cannot produce (406)", () => {
  const unacceptable = (body: ConstructorParameters<typeof Response>[0]) => () => new Response(body, { status: 406, headers: { "content-type": "application/json" } });
  const tooLarge = JSON.stringify({ message: "Sorry, the diff exceeded the maximum number of files (300).",
    errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }], status: "406" });
  const diffReads = (githubFetch: ReturnType<typeof harness>["githubFetch"]) =>
    githubFetch.mock.calls.filter(([input]) => String(input).endsWith("/pulls/56")).length;

  it("answers a permanent too_large failure only when GitHub's body says so, with the revision it was read at", async () => {
    await expect(harness([{}, {}], unacceptable(tooLarge)).reader.diff(request))
      .resolves.toEqual({ unavailable: "too_large", headSha: head, baseSha: base });
  });

  it("answers diff_unavailable for any other or no body, reading at most a few KB of it", async () => {
    const padded = JSON.stringify({ padding: "x".repeat(8 * 1024), errors: [{ code: "too_large" }] });
    for (const body of [null, "", "not json", JSON.stringify({ message: "Unacceptable" }),
      JSON.stringify({ errors: [{ resource: "PullRequest", field: "diff", code: "custom" }] }), padded]) {
      await expect(harness([{}, {}], unacceptable(body)).reader.diff(request), String(body).slice(0, 40))
        .resolves.toEqual({ unavailable: "diff_unavailable", headSha: head, baseSha: base });
    }
  });

  it("does not read that diff again for the same revision; a new head or base, or an explicit retry, reads it again", async () => {
    const { reader, githubFetch } = harness(Array.from({ length: 8 }, () => ({})), unacceptable(tooLarge));
    await reader.diff(request);
    await expect(reader.diff(request)).resolves.toEqual({ unavailable: "too_large", headSha: head, baseSha: base });
    expect(diffReads(githubFetch)).toBe(1);
    await expect(reader.diff({ ...request, retry: true })).resolves.toMatchObject({ unavailable: "too_large" });
    expect(diffReads(githubFetch)).toBe(2);

    const newHead = { headRefOid: "c".repeat(40) }, newBase = { baseRefOid: "d".repeat(40) };
    const moved = harness([{}, {}, newHead, newHead, newBase, newBase], unacceptable(tooLarge));
    await moved.reader.diff(request);
    await expect(moved.reader.diff(request)).resolves.toMatchObject({ headSha: "c".repeat(40) });
    await expect(moved.reader.diff(request)).resolves.toMatchObject({ baseSha: "d".repeat(40) });
    expect(diffReads(moved.githubFetch)).toBe(3);
  });

  it("treats a refusal as transient, and keeps nothing, when the head or base moved while the diff was read", async () => {
    for (const moved of [{ headRefOid: "c".repeat(40) }, { baseRefOid: "d".repeat(40) }]) {
      const { reader, githubFetch } = harness([{}, moved, {}, {}], unacceptable(tooLarge));
      await expect(reader.diff(request)).rejects.toMatchObject({ code: "GITHUB_API_ERROR",
        failure: { cause: "status", status: 406, lookup: "diff" } });
      // Back at the first revision, the diff is read again rather than answered from a refusal of another revision.
      await expect(reader.diff(request)).resolves.toEqual({ unavailable: "too_large", headSha: head, baseSha: base });
      expect(diffReads(githubFetch)).toBe(2);
    }
  });

  it("keeps a 5xx and a timeout as transient GitHub errors, read again next time", async () => {
    const failing = harness(Array.from({ length: 4 }, () => ({})), () => new Response("", { status: 502 }));
    await expect(failing.reader.diff(request)).rejects.toMatchObject({ code: "GITHUB_API_ERROR",
      failure: { cause: "status", status: 502, lookup: "diff" } });
    await expect(failing.reader.diff(request)).rejects.toMatchObject({ code: "GITHUB_API_ERROR" });
    expect(diffReads(failing.githubFetch)).toBe(2);
    const slow = harness([{}, {}], () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); });
    await expect(slow.reader.diff(request)).rejects.toMatchObject({ code: "GITHUB_API_ERROR", failure: { cause: "timeout", lookup: "diff" } });
  });
});
