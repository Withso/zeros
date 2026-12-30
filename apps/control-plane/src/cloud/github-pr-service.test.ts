import { describe, expect, it, vi } from "vitest";
import { CloudGithubApi } from "./github-api.js";
import {
  CloudGithubPrService,
  assertCloudGithubPrContext,
  type CloudGithubPrContext,
} from "./github-pr-service.js";
import { HttpError } from "../authz.js";

const head = "a".repeat(40),
  base = "b".repeat(40);
const repository = {
  id: 42,
  name: "project",
  owner: { login: "example" },
  default_branch: "main",
  private: true,
  archived: false,
  permissions: { pull: true, push: true },
};
const pull = {
  number: 7,
  node_id: "PR_example",
  html_url: "https://github.com/example/project/pull/7",
  state: "open",
  draft: false,
  title: "Change",
  body: "Description",
  user: { login: "contributor" },
  base: { ref: "main", sha: base, repo: repository },
  head: { ref: "topic", sha: head, repo: repository },
  mergeable: true,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  merged_at: null,
};
const authority = {
  connectionGeneration: "connection-1",
  repositoryId: "42",
  repository: "example/project",
  branch: "topic",
  baseBranch: "main",
  contextRevision: "boot-1:1",
};
const changed = () =>
  Object.assign(new Error("Changed"), { code: "github_authorization_changed" });
function fixture() {
  let context: CloudGithubPrContext = {
    workspaceId: "workspace",
    organizationId: "organization",
    creatorUserId: "creator",
    repository: "example/project",
    repositoryId: "42",
    branch: "topic",
    baseBranch: "main",
    headSha: head,
    revision: "boot-1:1",
  };
  let revoked = false;
  const assertCurrent = vi.fn(async () => {
    if (revoked) throw changed();
  });
  const fetch = vi.fn(
    async (url: string | URL | Request, input?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/repositories/42") return Response.json(repository);
      if (input?.method === "PUT")
        return Response.json({ merged: true, sha: "c".repeat(40) });
      if (String(url).includes("/pulls?"))
        return Response.json([
          pull,
          {
            ...pull,
            number: 6,
            html_url: "https://github.com/example/project/pull/6",
            state: "closed",
          },
        ]);
      return Response.json(pull);
    },
  );
  const api = new CloudGithubApi({
    apiBaseUrl: "https://api.github.com",
    token: "synthetic",
    assertCurrent,
    fetch,
  });
  const deps = {
    context: vi.fn(async () => context),
    access: vi.fn(async () => ({
      api,
      login: "contributor",
      generation: "connection-1",
      assertCurrent,
    })),
    repository: vi.fn(async () => {}),
    recordPr: vi.fn(async () => {}),
    mutate: vi.fn(
      async <T>(_workspace: string, _user: string, action: () => Promise<T>) =>
        action(),
    ),
  };
  return {
    service: new CloudGithubPrService({ ...deps, open: async (workspaceId, userId, options) => {
      const captured = { ...await deps.context() };
      if (options?.forMerge) captured.merge = { revisionChanged: false };
      if (captured.workspaceId !== workspaceId || captured.creatorUserId !== userId)
        throw new HttpError(404, "not_found", "Cloud workspace not found.");
      const access = await deps.access();
      const fence = async () => {
        await access.assertCurrent();
        assertCloudGithubPrContext(captured, await deps.context());
      };
      return { context: captured, access: { ...access, assertCurrent: fence, api: access.api.withFence(fence) } };
    } }),
    deps,
    fetch,
    assertCurrent,
    setContext: (next: Partial<CloudGithubPrContext>) => {
      context = { ...context, ...next };
    },
    revoke: () => {
      revoked = true;
    },
  };
}
const merge = {
  op: "gh.prMerge",
  expected: authority,
  params: { prNumber: 7, headSha: head, baseSha: base, method: "squash" },
};

describe("cloud PR service authority", () => {
  it("refuses a malformed repository name before reading anything, and lets open bind a well-formed one to the workspace", async () => {
    const { deps } = fixture();
    const open = vi.fn(async () => { throw new HttpError(404, "not_found", "This repository is not part of this workspace."); });
    const service = new CloudGithubPrService({ ...deps, open });
    for (const repository of ["withso/w\u0435b", "withso/web\u200b", "\uff57ithso/web", "a/b/c", "other", "", 42, null])
      await expect(service.execute("workspace", "creator", { op: "gh.authStatus", params: {}, repository }), String(repository))
        .rejects.toMatchObject({ status: 422 });
    expect(open).not.toHaveBeenCalled();
    await expect(service.execute("workspace", "creator", { op: "gh.authStatus", params: {}, repository: "acme/other" })).rejects.toMatchObject({ status: 404 });
    expect(open).toHaveBeenCalledExactlyOnceWith("workspace", "creator", { checkout: true }, "acme/other");
  });

  it("reports the selected GitHub identity after verifying repository access", async () => {
    const { service, deps } = fixture();
    await expect(
      service.execute("workspace", "creator", {
        op: "gh.authStatus",
        params: {},
      }),
    ).resolves.toMatchObject({
      result: { authenticated: true, login: "contributor" },
    });
    expect(deps.mutate).not.toHaveBeenCalled();
  });
  it("reports the selected account's photo with its login", async () => {
    const { service, deps } = fixture();
    deps.access.mockResolvedValueOnce({
      ...(await deps.access()),
      avatarUrl: "https://avatars.githubusercontent.com/u/5",
    } as never);
    await expect(
      service.execute("workspace", "creator", { op: "gh.authStatus", params: {} }),
    ).resolves.toMatchObject({
      result: {
        authenticated: true,
        login: "contributor",
        avatarUrl: "https://avatars.githubusercontent.com/u/5",
      },
    });
  });
  /** GitHub refuses the diff (406); `pulls` answers each JSON read of the PR in turn, `refused` runs as the refusal arrives. */
  const refusingDiff = (f: ReturnType<typeof fixture>, pulls: Array<typeof pull> = [pull], refused?: () => void) => {
    const replies = [...pulls];
    f.fetch.mockImplementation(async (url: string | URL | Request, input?: RequestInit) => {
      const path = new URL(String(url)).pathname;
      if (path === "/repositories/42") return Response.json(repository);
      if (new Headers(input?.headers).get("accept") === "application/vnd.github.diff") {
        refused?.();
        return new Response(JSON.stringify({ errors: [{ resource: "PullRequest", field: "diff", code: "too_large" }] }), { status: 406 });
      }
      return Response.json(replies.length > 1 ? replies.shift() : replies[0]);
    });
  };
  it("answers a Review diff GitHub cannot produce as 422 github_diff_unavailable with its revision, after the same checks", async () => {
    const f = fixture(), { service, fetch, deps } = f;
    refusingDiff(f);
    await expect(service.execute("workspace", "creator", { op: "gh.prReviewDiff", params: { prNumber: 7 } }))
      .rejects.toMatchObject({ status: 422, code: "github_diff_unavailable", details: { reason: "too_large", headSha: head, baseSha: base } });
    expect(deps.mutate).not.toHaveBeenCalled();
    fetch.mockClear();
    await expect(service.execute("workspace", "other", { op: "gh.prReviewDiff", params: { prNumber: 7 } }))
      .rejects.toMatchObject({ status: 404 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([["head", { head: { ...pull.head, sha: "c".repeat(40) } }], ["base", { base: { ...pull.base, sha: "d".repeat(40) } }]])(
    "answers GitHub's temporary error, naming no revision, when the %s moved while the diff was read", async (_moved, change) => {
      const f = fixture();
      refusingDiff(f, [pull, { ...pull, ...change }]);
      const error = await f.service.execute("workspace", "creator", { op: "gh.prReviewDiff", params: { prNumber: 7 } })
        .catch((caught: unknown) => caught as HttpError);
      expect(error).toMatchObject({ status: 503, code: "github_unavailable" });
      expect(error.details).toBeUndefined();
    });
  it("answers no refusal, and no revision, once authority is revoked during the exchange", async () => {
    const f = fixture();
    refusingDiff(f, [pull], f.revoke);
    const error = await f.service.execute("workspace", "creator", { op: "gh.prReviewDiff", params: { prNumber: 7 } })
      .catch((caught: unknown) => caught as HttpError);
    expect(error).toMatchObject({ code: "github_authorization_changed" });
    expect((error as HttpError).details).toBeUndefined();
  });
  it("reads a stopped workspace entirely through GitHub without a lifecycle mutation", async () => {
    const { service, deps } = fixture();
    await expect(
      service.execute("workspace", "creator", {
        op: "gh.prGet",
        params: { prNumber: 7 },
      }),
    ).resolves.toMatchObject({ authority, result: { number: 7 } });
    expect(deps.mutate).not.toHaveBeenCalled();
  });
  it.each(["organization", "checkout", "repository", "missing repository", "connection"] as const)(
    "rejects a %s change when an expired read is admitted again", async change => {
      const f = fixture(), access = await f.deps.access();
      f.deps.access.mockClear();
      if (change === "connection") f.deps.access.mockResolvedValueOnce(access)
        .mockResolvedValueOnce({ ...access, generation: "connection-2" });
      f.assertCurrent.mockImplementationOnce(async () => {
        if (change === "organization") f.setContext({ organizationId: "other" });
        if (change === "checkout") f.setContext({ branch: "other", revision: "boot-1:2" });
        if (change === "repository") f.setContext({ repositoryId: "99" });
        if (change === "missing repository") f.setContext({ repositoryId: null });
        throw new HttpError(503, "github_verification_expired", "Expired");
      });
      await expect(f.service.execute("workspace", "creator", { op: "gh.prGet", params: { prNumber: 7 } }))
        .rejects.toMatchObject({ code: "github_authorization_changed" });
      expect(f.deps.access).toHaveBeenCalledTimes(2);
      expect(f.fetch).not.toHaveBeenCalled();
      expect(f.deps.recordPr).not.toHaveBeenCalled();
    },
  );
  it("propagates a second expiry without admitting a third read", async () => {
    const f = fixture(), expired = new HttpError(503, "github_verification_expired", "Expired");
    f.assertCurrent.mockRejectedValue(expired);
    await expect(f.service.execute("workspace", "creator", { op: "gh.prGet", params: { prNumber: 7 } })).rejects.toBe(expired);
    expect(f.deps.access).toHaveBeenCalledTimes(2);
    expect(f.fetch).not.toHaveBeenCalled();
    expect(f.deps.recordPr).not.toHaveBeenCalled();
  });
  it.each([
    [503, "github_unavailable"], [429, "github_rate_limited"], [403, "github_cloud_access_denied"],
    [409, "github_authorization_changed"], [409, "github_verification_expired"],
  ] as const)("does not restart a read for %s %s", async (status, code) => {
    const f = fixture(), error = new HttpError(status, code, "Refused");
    f.assertCurrent.mockRejectedValue(error);
    await expect(f.service.execute("workspace", "creator", { op: "gh.prGet", params: { prNumber: 7 } })).rejects.toBe(error);
    expect(f.deps.access).toHaveBeenCalledOnce();
    expect(f.fetch).not.toHaveBeenCalled();
  });
  it("does not restart an untyped expiry or a write", async () => {
    for (const write of [false, true]) {
      const f = fixture(), error = write ? new HttpError(503, "github_verification_expired", "Expired")
        : Object.assign(new Error("Expired"), { code: "github_verification_expired", status: 503 });
      f.assertCurrent.mockRejectedValue(error);
      await expect(f.service.execute("workspace", "creator", write ? merge : { op: "gh.prGet", params: { prNumber: 7 } }))
        .rejects.toBe(error);
      expect(f.deps.access).toHaveBeenCalledOnce();
      expect(f.fetch).not.toHaveBeenCalled();
    }
  });
  it("preserves a confirmed write receipt when the source admission expires afterwards", async () => {
    const f = fixture(), original = f.fetch.getMockImplementation()!;
    let writes = 0;
    f.fetch.mockImplementation(async (url, input) => {
      const response = await original(url, input);
      if (input?.method === "PUT") writes++;
      return response;
    });
    f.assertCurrent.mockImplementation(async () => {
      if (writes) throw new HttpError(503, "github_verification_expired", "Expired");
    });
    await expect(f.service.execute("workspace", "creator", merge)).resolves.toMatchObject({
      authorityCurrent: false, result: { sha: "c".repeat(40) },
    });
    expect(writes).toBe(1);
    expect(f.deps.access).toHaveBeenCalledOnce();
  });
  it("passes a merge's request to delete its head branch to the merge", async () => {
    const f = fixture();
    await expect(f.service.execute("workspace", "creator", { ...merge, params: { ...merge.params, deleteBranch: true } }))
      .resolves.toMatchObject({ authority, result: { sha: "c".repeat(40), branchDeletion: { branch: "topic" } } });
  });
  it("accepts turning auto-merge on as a fenced write", async () => {
    const f = fixture();
    const original = f.fetch.getMockImplementation()!;
    f.fetch.mockImplementation(async (url, input) => new URL(String(url)).pathname === "/graphql"
      ? Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: { id: pull.node_id, autoMergeRequest: { mergeMethod: "SQUASH" } } } } })
      : original(url, input));
    await expect(f.service.execute("workspace", "creator", {
      op: "gh.prAutoMerge", expected: authority, params: { prNumber: 7, headSha: head, baseSha: base, enable: true, method: "squash" },
    })).resolves.toMatchObject({ authority, result: { autoMerge: { method: "squash" } } });
    expect(f.deps.mutate).toHaveBeenCalled();
  });
  it("reads a failed check run's annotations for the workspace branch's PR without a lifecycle mutation", async () => {
    const f = fixture();
    f.fetch.mockImplementation(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path === "/repositories/42") return Response.json(repository);
      if (path === "/repositories/42/check-runs/9001/annotations")
        return Response.json([{ annotation_level: "failure", title: null, message: "Process completed with exit code 1." }]);
      return Response.json(pull);
    });
    await expect(f.service.execute("workspace", "creator", { op: "gh.prCheckAnnotations", params: { prNumber: 7, checkRunId: 9001 } }))
      .resolves.toMatchObject({ authority, result: { reason: "Process completed with exit code 1." } });
    expect(f.deps.mutate).not.toHaveBeenCalled();
    expect(f.deps.recordPr).not.toHaveBeenCalled();
  });
  it("reads a GitHub Actions job's log for the workspace branch's PR, from its storage without the token", async () => {
    const f = fixture();
    f.fetch.mockImplementation(async (url: string | URL | Request) => {
      const parsed = new URL(String(url));
      if (parsed.hostname === "logs.example.test") return new Response("##[error]Process completed with exit code 1.\n");
      if (parsed.pathname === "/repositories/42") return Response.json(repository);
      if (parsed.pathname === "/repositories/42/actions/jobs/9001/logs")
        return new Response(null, { status: 302, headers: { location: "https://logs.example.test/job/9001?sig=synthetic" } });
      return Response.json(pull);
    });
    await expect(f.service.execute("workspace", "creator", { op: "gh.prCheckLog", params: { prNumber: 7, checkRunId: 9001 } }))
      .resolves.toMatchObject({ authority, result: { log: "##[error]Process completed with exit code 1.\n", truncated: false } });
    const storage = f.fetch.mock.calls.find(([url]) => String(url).startsWith("https://logs.example.test/"))!;
    expect(new Headers((storage[1] as RequestInit).headers).has("authorization")).toBe(false);
    expect(f.deps.mutate).not.toHaveBeenCalled();
  });
  it("rejects another creator before requesting a credential or GitHub data", async () => {
    const { service, deps, fetch } = fixture();
    await expect(
      service.execute("workspace", "other", {
        op: "gh.prGet",
        params: { prNumber: 7 },
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(deps.access).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
  it("keeps a normal receipt when the checkout revision stays current", async () => {
    const { service } = fixture();
    await expect(service.execute("workspace", "creator", merge)).resolves.toEqual({
      authority, result: { sha: "c".repeat(40) },
    });
  });
  it("marks the echoed merge authority stale for older apps when a workspace woke before the request", async () => {
    const { service, fetch, setContext } = fixture();
    setContext({ revision: "stopped:1" });
    const read = await service.execute("workspace", "creator", { op: "gh.prGet", params: { prNumber: 7 } });
    setContext({ revision: "boot-2:2" });
    const reply = await service.execute("workspace", "creator", { ...merge, expected: read.authority });
    expect(reply).toEqual({ authority: read.authority, authorityCurrent: false, result: { sha: "c".repeat(40) } });
    expect(fetch.mock.calls.filter(([, input]) => input?.method === "PUT")).toHaveLength(1);
  });
  it("keeps the checkout revision check for auto-merge", async () => {
    const { service } = fixture();
    await expect(service.execute("workspace", "creator", {
      op: "gh.prAutoMerge", expected: { ...authority, contextRevision: "stopped:1" },
      params: { ...merge.params, enable: true },
    })).rejects.toMatchObject({ code: "github_authorization_changed" });
  });
  it("rejects stale connection, repository and branch authority before merging", async () => {
    const { service, fetch } = fixture();
    for (const expected of [
      { ...authority, connectionGeneration: "old" },
      { ...authority, repositoryId: "43" },
      { ...authority, branch: "another" },
      { ...authority, baseBranch: "release" },
    ])
      await expect(
        service.execute("workspace", "creator", { ...merge, expected }),
      ).rejects.toMatchObject({ code: "github_authorization_changed" });
    expect(fetch.mock.calls.some(([, input]) => input?.method === "PUT")).toBe(
      false,
    );
  });
  it("marks a merge receipt stale when the checkout restarts during GitHub preflight", async () => {
    const { service, deps, setContext } = fixture();
    deps.repository.mockImplementationOnce(async () => setContext({ revision: "boot-2:2" }));
    const reply = await service.execute("workspace", "creator", merge);
    expect(reply).toEqual({ authority, authorityCurrent: false, result: { sha: "c".repeat(40) } });
  });
  it.each(["branch", "baseBranch", "access"])("fences %s changes that race a GitHub preflight", async change => {
    const { service, fetch, setContext, revoke } = fixture();
    const original = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, input) => {
      const response = await original(url, input);
      if (String(url).endsWith("/pulls/7") && input?.method === "GET") {
        if (change === "access") revoke();
        else setContext({ [change]: "another", revision: "boot-1:2" });
      }
      return response;
    });
    await expect(
      service.execute("workspace", "creator", merge),
    ).rejects.toMatchObject({ code: "github_authorization_changed" });
    expect(fetch.mock.calls.some(([, input]) => input?.method === "PUT")).toBe(
      false,
    );
  });
  it("refuses a new head before merging", async () => {
    const { service, fetch } = fixture();
    await expect(service.execute("workspace", "creator", {
      ...merge, params: { ...merge.params, headSha: "d".repeat(40) },
    })).rejects.toMatchObject({ code: "github_pr_changed" });
    expect(fetch.mock.calls.some(([, input]) => input?.method === "PUT")).toBe(false);
  });
  it("rejects stale base revisions and foreign adoption URLs", async () => {
    const { service, fetch } = fixture();
    await expect(
      service.execute("workspace", "creator", {
        ...merge,
        params: { ...merge.params, baseSha: "d".repeat(40) },
      }),
    ).rejects.toMatchObject({ code: "github_pr_changed" });
    // An older client's URL is accepted and never selects: the control plane's own lookup does (#7, the open PR on
    // this head), even when the URL names the closed #6 on the same head or another repository's PR.
    for (const url of ["https://github.com/example/project/pull/6", "https://github.com/another/project/pull/7"])
      await expect(service.execute("workspace", "creator", { op: "gh.prSync", params: { url } }))
        .resolves.toMatchObject({ result: { number: 7 } });
    expect(fetch.mock.calls.some(([, input]) => input?.method === "PUT")).toBe(
      false,
    );
  });
  it("returns the complete matching PR list for the requested state", async () => {
    const { service } = fixture();
    const result = await service.execute("workspace", "creator", {
      op: "gh.prList",
      params: { state: "all" },
    });
    expect(result.result).toMatchObject([{ number: 7 }, { number: 6 }]);
  });
  it("preserves a confirmed mutation if authorization changes after GitHub accepts it", async () => {
    const { service, fetch, revoke, deps } = fixture();
    const original = fetch.getMockImplementation()!;
    fetch.mockImplementation(async (url, input) => {
      const response = await original(url, input);
      if (input?.method === "PUT") revoke();
      return response;
    });
    await expect(
      service.execute("workspace", "creator", merge),
    ).resolves.toMatchObject({
      authorityCurrent: false,
      result: { sha: "c".repeat(40) },
    });
    expect(
      fetch.mock.calls.filter(([, input]) => input?.method === "PUT"),
    ).toHaveLength(1);
    expect(deps.recordPr).not.toHaveBeenCalled();
  });
  it("does not turn a catalog persistence failure into a failed public write", async () => {
    const { service, deps } = fixture();
    deps.recordPr.mockRejectedValue(
      new Error("Database temporarily unavailable"),
    );
    await expect(
      service.execute("workspace", "creator", {
        op: "gh.prUpdate",
        expected: authority,
        params: {
          prNumber: 7,
          headSha: head,
          baseSha: base,
          title: "New title",
        },
      }),
    ).resolves.toMatchObject({ result: { number: 7 } });
  });
});
