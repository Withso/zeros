import type { Octokit } from "@octokit/rest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ runFile: vi.fn(), remote: "origin" }));
vi.mock("../git-exec", async (original) => ({
  ...await original<typeof import("../git-exec")>(),
  runFile: mocks.runFile,
}));
vi.mock("../worktree", async (original) => ({
  ...await original<typeof import("../worktree")>(),
  getWorkspace: (id: string) => ({
    id, repoRoot: `/fixtures/${id}`, branch: "topic", prNumber: null,
    prState: "ready", prUrl: "https://github.com/fixture/repository/pull/1",
  }),
}));
vi.mock("../state", async (original) => ({
  ...await original<typeof import("../state")>(),
  advanceLifecycle: vi.fn(), updateWorkspace: vi.fn(),
}));
vi.mock("../../settings/repo-git", () => ({ resolveRepoGit: () => ({ remote: mocks.remote }) }));

import {
  getPr, getPrChecks, getPrInlineReview, getPrReviewDiff, getPrReviews, resolveGithubWorkspaceRepository,
  setOctokitFactoryForTesting, setTokenStoreForTesting, syncWorkspacePr,
} from "../github";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function pr(number = 1) {
  return {
    number, html_url: `https://github.com/fixture/repository/pull/${number}`,
    state: "open", title: "Fixture", body: "", user: { login: "fixture" },
    base: { ref: "main" }, head: { ref: "topic", sha: "a".repeat(40), repo: { id: 123 } },
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  };
}
function client() {
  return {
    pulls: {
      get: vi.fn(async ({ pull_number }: { pull_number: number }) => ({ data: pr(pull_number) })),
      list: vi.fn(async () => ({ data: [pr()] })),
      listReviews: vi.fn(async () => ({ data: [] })),
    },
    checks: { listForRef: vi.fn(async () => ({ data: { check_runs: [] } })) },
    repos: {
      get: vi.fn(async () => ({ data: { id: 123, name: "repository", owner: { login: "fixture" } } })),
      listCommitStatusesForRef: vi.fn(async () => ({ data: [] })),
    },
    issues: { listComments: vi.fn(async () => ({ data: [] })) },
  };
}
let token: string | null;
let oct: ReturnType<typeof client>;
beforeEach(() => {
  token = "fixture-a";
  mocks.remote = "origin";
  mocks.runFile.mockReset().mockResolvedValue({ stdout: "https://github.com/fixture/repository.git\n", stderr: "" });
  oct = client();
  setTokenStoreForTesting({ get: async () => token, set: async (value) => { token = value; }, clear: async () => { token = null; } });
  setOctokitFactoryForTesting(() => oct as unknown as Octokit);
});
afterEach(() => { setTokenStoreForTesting(null); setOctokitFactoryForTesting(null); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("Local GitHub observation sharing", () => {
  it("reads a conversation comment's edit time, and none for a review or an unedited comment", async () => {
    const user = { login: "reviewer", avatar_url: null };
    const comment = (id: number, updated: string) => ({ id, user, body: "Note", html_url: null, created_at: "2026-01-01T00:00:00Z", updated_at: updated });
    oct.issues.listComments.mockResolvedValue({ data: [comment(1, "2026-01-01T02:00:00Z"), comment(2, "2026-01-01T00:00:00Z")] } as never);
    oct.pulls.listReviews.mockResolvedValue({ data: [{ id: 3, user, state: "COMMENTED", body: "Done", html_url: null, submitted_at: "2026-01-01T03:00:00Z" }] } as never);
    const items = await getPrReviews({ workspaceId: "edits", prNumber: 4 });
    expect(items.map(({ kind, id, editedAt }) => [kind, id, editedAt])).toEqual([
      ["comment", 1, Date.parse("2026-01-01T02:00:00Z")], ["comment", 2, null], ["review", 3, null]]);
  });
  it("passes an eight-second deadline to the inline review GraphQL POST", async () => {
    setOctokitFactoryForTesting(null);
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const observed: AbortSignal[] = [];
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith("/graphql")) {
        if (init?.signal) observed.push(init.signal);
        return Response.json({ data: { repository: { pullRequest: {
          headRefOid: "a".repeat(40), baseRefOid: "b".repeat(40),
          reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
        } } } });
      }
      return Response.json(pr());
    }));
    try {
      await getPrInlineReview({ workspaceId: "one", prNumber: 1 });
      expect(observed).toHaveLength(1);
      expect(deadline.mock.calls[deadline.mock.results.findIndex(result => result.value === observed[0])]).toEqual([8_000]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("gives the PR diff body a longer deadline with the surrounding reads still bounded to eight seconds", async () => {
    setOctokitFactoryForTesting(null);
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const attempts: Array<{ diff: boolean; signal: AbortSignal | null | undefined }> = [];
    const header = "diff --git a/file b/file\n";
    const patch = header.padEnd(8 * 1024 * 1024, "a");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_url, init) => {
      const diff = new Headers(init?.headers).get("accept")?.includes(".diff") ?? false;
      attempts.push({ diff, signal: init?.signal });
      return diff ? new Response(patch) : Response.json(pr());
    }));
    try {
      const diff = await getPrReviewDiff({ workspaceId: "one", prNumber: 1 });
      expect(diff.patch.startsWith(header)).toBe(true);
      expect(Buffer.byteLength(diff.patch, "utf8")).toBe(8 * 1024 * 1024);
      expect(attempts.map(({ diff, signal }) => ({
        diff,
        budget: deadline.mock.calls[deadline.mock.results.findIndex(result => result.value === signal)]?.[0],
      }))).toEqual([
        { diff: false, budget: 8_000 }, { diff: true, budget: 30_000 }, { diff: false, budget: 8_000 },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("aborts a stalled GitHub read and lets the next observation recover", async () => {
    setOctokitFactoryForTesting(null);
    const deadline = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const request = new AbortController();
      setTimeout(() => request.abort(), 10);
      return request.signal;
    });
    let attempts = 0;
    let aborted = false;
    const responses = vi.fn<typeof fetch>(async (url, init) => {
      // Reading a PR also reads its repository settings in parallel.
      if (!String(url).endsWith("/pulls/1")) return Response.json({ private: true });
      if (++attempts > 1) return Response.json(pr());
      return new Promise((resolve, reject) => {
        const fallback = setTimeout(() => resolve(Response.json(pr())), 60);
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          clearTimeout(fallback);
          reject(init.signal?.reason);
        }, { once: true });
      });
    });
    vi.stubGlobal("fetch", responses);
    try {
      await expect(getPr({ workspaceId: "one", prNumber: 1 },
        { owner: "fixture", repo: "repository" })).resolves.toMatchObject({ number: 1 });
      expect(aborted).toBe(true);
      expect(deadline).toHaveBeenCalledWith(8000);
      expect(attempts).toBe(2);
      expect(token).toBe("fixture-a");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shares one refresh generation without retaining results across explicit refreshes", async () => {
    vi.useFakeTimers();
    oct.pulls.get.mockImplementation(async ({ pull_number }) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { data: pr(pull_number) };
    });
    const gate = deferred();
    mocks.runFile.mockImplementation(async () => { await gate.promise; return { stdout: "https://github.com/fixture/repository.git\n", stderr: "" }; });
    const requests = [getPr({ workspaceId: "one", prNumber: 1 }),
      ...Array.from({ length: 2 }, () => getPrChecks({ workspaceId: "one", prNumber: 1 })),
      ...Array.from({ length: 2 }, () => getPrReviews({ workspaceId: "one", prNumber: 1 })),
      ...Array.from({ length: 2 }, () => syncWorkspacePr("one"))];
    const remoteCalls = mocks.runFile.mock.calls.length;
    gate.resolve();
    await vi.runAllTimersAsync();
    await Promise.all(requests);
    const apiCounts = [oct.pulls.get, oct.pulls.list, oct.pulls.listReviews,
      oct.checks.listForRef, oct.repos.listCommitStatusesForRef, oct.issues.listComments, oct.repos.get]
      .map((method) => method.mock.calls.length);
    console.info("Local PR synthetic refresh", JSON.stringify({ remoteCalls, apiCalls: apiCounts.reduce((a, b) => a + b, 0) }));
    expect(remoteCalls).toBe(1);
    expect(apiCounts).toEqual([1, 1, 1, 1, 1, 1, 1]);
    // Discovery coalesces a second remote read before publishing its result.
    expect(mocks.runFile).toHaveBeenCalledTimes(2);
    const fresh = getPrChecks({ workspaceId: "one", prNumber: 1 });
    await vi.runAllTimersAsync();
    await fresh;
    expect(mocks.runFile).toHaveBeenCalledTimes(3);
    expect(oct.pulls.get).toHaveBeenCalledTimes(2);
    expect(oct.checks.listForRef).toHaveBeenCalledTimes(2);
  });

  it("creates only one client for concurrent reads of the current credential", async () => {
    const gate = deferred();
    const entered = deferred();
    const factory = vi.fn(async () => { entered.resolve(); await gate.promise; return oct as unknown as Octokit; });
    setOctokitFactoryForTesting(factory);
    const requests = Array.from({ length: 4 }, () => getPr({ workspaceId: "one", prNumber: 1 }, { owner: "fixture", repo: "repository" }));
    await entered.promise;
    gate.resolve();
    await Promise.all(requests);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(oct.pulls.get).toHaveBeenCalledTimes(1);
  });

  it("shares canonical repository resolution without caching a transfer across refreshes", async () => {
    const gate = deferred();
    const entered = deferred();
    oct.repos.get.mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      return { data: { id: 123, owner: { login: "new-owner" }, name: "renamed" } };
    });
    const requests = [resolveGithubWorkspaceRepository("one"), resolveGithubWorkspaceRepository("one")];
    // A resolver that skips the API must fail an assertion, not hang waiting
    // for a request it never starts when this regression is replayed.
    await Promise.race([entered.promise, Promise.all(requests)]);
    expect(oct.repos.get).toHaveBeenCalledExactlyOnceWith({ owner: "fixture", repo: "repository" });
    gate.resolve();
    expect(await Promise.all(requests)).toEqual([
      { owner: "new-owner", repo: "renamed", remote: "origin" },
      { owner: "new-owner", repo: "renamed", remote: "origin" },
    ]);
    oct.repos.get.mockResolvedValueOnce({ data: { id: 123, owner: { login: "successor" }, name: "renamed-again" } });
    await expect(resolveGithubWorkspaceRepository("one")).resolves.toEqual({ owner: "successor", repo: "renamed-again", remote: "origin" });
    expect(oct.repos.get).toHaveBeenCalledTimes(2);
  });

  it("separates repositories, remotes, PRs and credential replacements, and rejects sign-out", async () => {
    const gate = deferred();
    const entered = deferred();
    const othersEntered = deferred();
    const replacement = client();
    setOctokitFactoryForTesting((selected) => (selected === "fixture-a" ? oct : replacement) as unknown as Octokit);
    oct.pulls.get.mockImplementation(async ({ pull_number }) => {
      entered.resolve();
      if (oct.pulls.get.mock.calls.length === 3) othersEntered.resolve();
      await gate.promise;
      return { data: pr(pull_number) };
    });
    const first = getPr({ workspaceId: "one", prNumber: 1 });
    await entered.promise;
    const otherPr = getPr({ workspaceId: "one", prNumber: 2 });
    const otherRepository = getPr({ workspaceId: "two", prNumber: 1 }, { owner: "fixture", repo: "other" });
    await othersEntered.promise;
    token = "fixture-b";
    const switched = await getPr({ workspaceId: "one", prNumber: 1 });
    expect(switched.number).toBe(1);
    expect(replacement.pulls.get).toHaveBeenCalledTimes(1);
    token = null;
    await expect(getPr({ workspaceId: "one", prNumber: 1 })).rejects.toMatchObject({ code: "NOT_AUTHENTICATED" });
    gate.resolve(); await Promise.all([first, otherPr, otherRepository]);
    mocks.runFile.mockClear();
    token = "fixture-b";
    const originalRemote = resolveGithubWorkspaceRepository("one");
    mocks.remote = "upstream";
    const nextRemote = resolveGithubWorkspaceRepository("one");
    await Promise.all([originalRemote, nextRemote]);
    expect(mocks.runFile).toHaveBeenCalledTimes(2);
  });

  it("retires failures so the next explicit read can recover", async () => {
    vi.useFakeTimers();
    oct.pulls.get.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      throw Object.assign(new Error("unavailable"), { status: 503 });
    });
    const pending = Promise.allSettled(Array.from({ length: 2 }, () => getPr({ workspaceId: "one", prNumber: 1 })));
    await vi.runAllTimersAsync();
    const results = await pending;
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(oct.pulls.get).toHaveBeenCalledTimes(1);
    await expect(getPr({ workspaceId: "one", prNumber: 1 })).resolves.toMatchObject({ number: 1 });
    expect(oct.pulls.get).toHaveBeenCalledTimes(2);
  });

});
