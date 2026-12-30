import { beforeEach, describe, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
  request: vi.fn(),
  generation: 1,
  enabled: true,
  deleteBranch: false,
  autoMerge: false,
  branch: "work",
  refresh: vi.fn(),
  forget: vi.fn(),
  wake: vi.fn(),
  contexts: {} as Record<string, { version: number }>, versions: 0,
  doc: undefined as undefined | { status?: string; github?: { prNumber: number | null; prState: string | null; prUrl: string | null } },
}));
vi.mock("../cloud-workspaces", () => ({ cloudAccountRequest: f.request }));
vi.mock("../../features/team/team-store", () => ({
  getOrganizationStoreGeneration: () => f.generation,
}));
vi.mock("../cloud-github-pr-capability", () => ({
  hasCloudGithubPrCapability: () => f.enabled,
  cloudGithubPrAcceptsDeleteBranch: () => f.deleteBranch,
  cloudGithubPrAcceptsAutoMerge: () => f.autoMerge,
  // One catalog lifetime per branch pin, as the capability module publishes them.
  cloudGithubPrCatalogContext: () => (f.enabled ? (f.contexts[f.branch] ??= { version: ++f.versions }) : undefined),
  cloudGithubPrCatalogKeys: () => [],
  onCloudGithubPrContextChange: () => () => {},
}));
vi.mock("../../state/cloud-workspace-catalog", () => ({
  refreshCloudWorkspace: f.refresh,
  cloudWorkspaceDocument: () => f.doc,
}));
vi.mock("../../state/cloud-workspace-wake", () => ({ wakeCloudWorkspace: f.wake, canOpenCloudWorkspace: () => true }));
vi.mock("../../shell/pr/pr-cache-forget", () => ({
  forgetPrCachesForWorkspace: f.forget,
  registerPrWorkspaceCacheForget: vi.fn(),
}));
vi.mock("../../features/code-review/review-cache-forget", () => ({
  forgetReviewCachesForFolders: f.forget,
}));
import { clearCloudGithubPr, cloudGithubPrAuthority, githubAutoMergeReachable, requestCloudGithubPr } from "../cloud-github-pr";
import { cloudWorkspaceKey } from "../bridge/cloud-workspace-key";
import { ghPrMergeDefault } from "../git";
import {
  cloudGithubPrScope,
  subscribeCloudGithubPrScope,
} from "../cloud-github-pr-scope";

const target = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
};
const authority = {
  connectionGeneration: "generation-1",
  repositoryId: "42",
  repository: "example/project",
  branch: "work",
  baseBranch: "main",
  contextRevision: "boot-1:3",
};
const pr = { number: 7, headSha: "a".repeat(40), baseSha: "b".repeat(40) };
beforeEach(() => {
  clearCloudGithubPr();
  vi.resetAllMocks();
  f.generation = 1;
  f.enabled = true;
  f.deleteBranch = false;
  f.branch = "work";
  f.refresh.mockResolvedValue(undefined);
  f.request.mockResolvedValue({ authority, result: pr });
  f.doc = undefined;
});
describe("idle is quiet: a read-only PR sync re-reads the workspace only when the PR it reports differs", () => {
  it("skips the document read for an unchanged PR (or none), and reads it when number, url or state changed", async () => {
    const found = { ...pr, url: "https://github.com/example/project/pull/7", state: "ready" };
    f.doc = { github: { prNumber: 7, prState: "ready", prUrl: found.url } };
    f.request.mockResolvedValue({ authority, result: found });
    await requestCloudGithubPr(target, "gh.prSync", {});
    expect(f.refresh).not.toHaveBeenCalled();
    f.request.mockResolvedValue({ authority, result: { ...found, state: "merged" } });
    await requestCloudGithubPr(target, "gh.prSync", {});
    expect(f.refresh).toHaveBeenCalledTimes(1);
    f.doc = { github: { prNumber: null, prState: null, prUrl: null } };
    f.request.mockResolvedValue({ authority, result: null });
    await requestCloudGithubPr(target, "gh.prSync", {});
    expect(f.refresh).toHaveBeenCalledTimes(1);
    // No document held, or no github block: read it (the safe default).
    f.doc = undefined;
    await requestCloudGithubPr(target, "gh.prSync", {});
    expect(f.refresh).toHaveBeenCalledTimes(2);
    // A write re-reads the workspace even when the PR is unchanged.
    f.doc = { github: { prNumber: 7, prState: "ready", prUrl: found.url } };
    f.request.mockResolvedValue({ authority, result: found });
    await requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7 });
    expect(f.refresh).toHaveBeenCalledTimes(3);
  });
});

describe("cloud PR transport", () => {
  it.each(["stopped", "waking", "ready"])("merges a %s workspace without waiting for the VM", async status => {
    f.doc = { status };
    const expected = { ...authority, contextRevision: status === "ready" ? "boot-1:3" : "stopped:3" };
    const result = { sha: "c".repeat(40) };
    f.request.mockResolvedValueOnce({ authority: expected, result: pr }).mockResolvedValueOnce({ authority: expected, result });
    await expect(requestCloudGithubPr(target, "gh.prMerge", {
      prNumber: 7, method: "squash", revision: { headSha: pr.headSha, baseSha: pr.baseSha },
    })).resolves.toEqual(result);
    expect(f.wake).not.toHaveBeenCalled();
    expect(f.request.mock.calls[1]?.[2].body).toEqual({
      op: "gh.prMerge", expected, params: { prNumber: 7, method: "squash", headSha: pr.headSha, baseSha: pr.baseSha },
    });
    expect(f.refresh).toHaveBeenCalledWith(target, "github_pr");
  });

  it("keeps a newer wake snapshot and refreshes after the merge receipt arrives", async () => {
    const stopped = { ...authority, contextRevision: "stopped:2" };
    f.request.mockResolvedValueOnce({ authority: stopped, result: pr });
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    let release!: (value: unknown) => void;
    f.request.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    const pending = requestCloudGithubPr(target, "gh.prMerge", { prNumber: 7, method: "squash" });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    const result = { sha: "c".repeat(40) };
    release({ authority: stopped, result });
    await expect(pending).resolves.toEqual(result);
    expect(cloudGithubPrAuthority(target)).toEqual(authority);
    expect(f.refresh).toHaveBeenCalledWith(target, "github_pr");
  });

  it("says it can tell a partial check list from a whole one", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await requestCloudGithubPr(target, "gh.prChecks", { prNumber: 7 });
    expect(f.request.mock.calls.map((call) => call[3].clientFeatures)).toEqual([undefined, ["partial-checks-v1"]]);
  });

  it("keeps the pull request it read when only the check list is refused, not when the pull request is", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    const denied = Object.assign(new Error("denied"), { code: "github_cloud_access_denied" });
    f.request.mockRejectedValueOnce(denied);
    await expect(requestCloudGithubPr(target, "gh.prChecks", { prNumber: 7 })).rejects.toThrow();
    expect(f.forget).not.toHaveBeenCalled();
    f.request.mockRejectedValueOnce(denied);
    await expect(requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 })).rejects.toThrow();
    expect(f.forget).toHaveBeenCalled();
  });

  it("asks to delete the head branch only of a control plane that accepts it", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await requestCloudGithubPr(target, "gh.prMerge", { prNumber: 7, method: "squash", deleteBranch: true });
    expect(f.request.mock.calls[1]?.[2].body.params).not.toHaveProperty("deleteBranch");
    f.deleteBranch = true;
    await requestCloudGithubPr(target, "gh.prMerge", { prNumber: 7, method: "squash", deleteBranch: true });
    expect(f.request.mock.calls[2]?.[2].body).toMatchObject({ op: "gh.prMerge", params: { deleteBranch: true } });
  });

  it("offers auto-merge for Local, and for cloud only where the control plane accepts it", () => {
    expect(githubAutoMergeReachable("local-workspace")).toBe(true);
    f.autoMerge = false;
    expect(githubAutoMergeReachable(cloudWorkspaceKey(target))).toBe(false);
    f.autoMerge = true;
    expect(githubAutoMergeReachable(cloudWorkspaceKey(target))).toBe(true);
    f.autoMerge = false;
  });

  it("arms auto-merge as a write fenced on the reviewed revision", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockResolvedValueOnce({ authority, result: { autoMerge: { method: "squash", enabledAt: null } } });
    await expect(requestCloudGithubPr(target, "gh.prAutoMerge", { prNumber: 7, enable: true, method: "squash" }))
      .resolves.toEqual({ autoMerge: { method: "squash", enabledAt: null } });
    expect(f.request.mock.calls[1]?.[2].body).toEqual({
      op: "gh.prAutoMerge", expected: authority,
      params: { prNumber: 7, enable: true, method: "squash", headSha: pr.headSha, baseSha: pr.baseSha },
    });
  });

  it("lets GitHub validate the default method when the backend lacks merge settings", async () => {
    f.request.mockResolvedValueOnce({ authority, result: pr });
    // The merge first confirms the shown revision with a fresh read.
    f.request.mockResolvedValueOnce({ authority, result: pr });
    f.request.mockResolvedValueOnce({ authority, result: { sha: "c".repeat(40) } });
    await ghPrMergeDefault({ workspaceId: cloudWorkspaceKey(target), prNumber: 7 });
    expect(f.request.mock.calls[2]?.[2].body).toMatchObject({
      op: "gh.prMerge", params: { method: "squash" },
    });
  });

  it("uses the remembered method with older cloud backends", async () => {
    vi.stubGlobal("window", { localStorage: { getItem: () => "rebase" } });
    try {
      f.request.mockResolvedValueOnce({ authority, result: pr });
      f.request.mockResolvedValueOnce({ authority, result: pr });
      f.request.mockResolvedValueOnce({ authority, result: { sha: "c".repeat(40) } });
      await ghPrMergeDefault({ workspaceId: cloudWorkspaceKey(target), prNumber: 7 });
      expect(f.request.mock.calls[2]?.[2].body).toMatchObject({
        op: "gh.prMerge", params: { method: "rebase" },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("prefers the allowed rebase method over a merge commit when squash is disabled", async () => {
    f.request.mockResolvedValueOnce({ authority, result: { ...pr, canMerge: true, allowedMergeMethods: ["merge", "rebase"] } });
    f.request.mockResolvedValueOnce({ authority, result: pr });
    f.request.mockResolvedValueOnce({ authority, result: { sha: "c".repeat(40) } });
    await ghPrMergeDefault({ workspaceId: cloudWorkspaceKey(target), prNumber: 7 });
    expect(f.request.mock.calls[2]?.[2].body).toMatchObject({
      op: "gh.prMerge",
      expected: authority,
      params: { prNumber: 7, method: "rebase", headSha: pr.headSha, baseSha: pr.baseSha },
    });
  });

  it("does not send a write when the connected account cannot merge", async () => {
    f.request.mockResolvedValueOnce({ authority, result: { ...pr, canMerge: false, allowedMergeMethods: ["merge"] } });
    await expect(ghPrMergeDefault({ workspaceId: cloudWorkspaceKey(target), prNumber: 7 }))
      .rejects.toThrow(/write access/);
    expect(f.request).toHaveBeenCalledOnce();
  });
  it("does not replace the displayed cloud revision during a workbench merge", async () => {
    const displayed = { ...pr, canMerge: true, allowedMergeMethods: ["merge" as const] };
    f.request.mockResolvedValueOnce({ authority, result: displayed });
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockResolvedValueOnce({ authority, result: displayed });
    f.request.mockResolvedValueOnce({ authority, result: { sha: "c".repeat(40) } });
    await ghPrMergeDefault({ workspaceId: cloudWorkspaceKey(target), prNumber: 7 }, displayed);
    // One fresh confirmation of the displayed revision, then the merge with exactly it.
    expect(f.request).toHaveBeenCalledTimes(3);
    expect(f.request.mock.calls[2]?.[2].body.params).toMatchObject({
      method: "merge",
      headSha: displayed.headSha,
    });
  });
  it("reads through the control plane without a connect or wake request", async () => {
    await expect(
      requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 }),
    ).resolves.toEqual(pr);
    expect(f.request).toHaveBeenCalledTimes(1);
    expect(f.request.mock.calls[0]?.[0]).toBe(
      `/v1/cloud-v2/workspaces/${target.workspaceId}/github`,
    );
  });
  it("fails closed for older backends and unknown operations", async () => {
    f.enabled = false;
    await expect(
      requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 }),
    ).rejects.toThrow(/not available/i);
    f.enabled = true;
    await expect(
      requestCloudGithubPr(target, "gh.unknown", {}),
    ).rejects.toThrow(/not available/i);
    expect(f.request).not.toHaveBeenCalled();
  });
  it("uses the workspace binding for PR suggestions instead of accepting a renderer repository override", async () => {
    f.request.mockResolvedValue({ authority, result: [pr] });
    await expect(
      requestCloudGithubPr(target, "gh.prList", {
        workspaceId: "ignored",
        originUrl: "https://github.com/another/repository.git",
        owner: "another",
        repo: "repository",
        state: "open",
      }),
    ).resolves.toEqual([pr]);
    expect(f.request.mock.calls[0]?.[2].body.params).toEqual({ state: "open" });
  });
  it.each(["branch", "capability"])(
    "rejects a late read when the catalog changes its %s",
    async (change) => {
      let release!: (value: unknown) => void;
      f.request.mockReturnValueOnce(
        new Promise((resolve) => {
          release = resolve;
        }),
      );
      const pending = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
      await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
      if (change === "branch") f.branch = "another-branch";
      else f.enabled = false;
      release({ authority, result: pr });
      await expect(pending).rejects.toThrow(/changed/i);
      expect(f.refresh).not.toHaveBeenCalled();
    },
  );
  it("uses the displayed connection, repository, branch and revisions for a write", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockResolvedValue({ authority, result: { sha: "c".repeat(40) } });
    await requestCloudGithubPr(target, "gh.prMerge", {
      prNumber: 7,
      method: "squash",
    });
    expect(f.request.mock.calls[1]?.[2].body).toEqual({
      op: "gh.prMerge",
      expected: authority,
      params: {
        prNumber: 7,
        method: "squash",
        headSha: pr.headSha,
        baseSha: pr.baseSha,
      },
    });
  });
  it("requires a fresh read after changing the connection and ignores late replies from its prior generation", async () => {
    let release!: (value: unknown) => void;
    f.request.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const pending = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
    clearCloudGithubPr(target.organizationId);
    release({ authority, result: pr });
    await expect(pending).rejects.toThrow(/changed/i);
    await expect(
      requestCloudGithubPr(target, "gh.prMerge", {
        prNumber: 7,
        method: "squash",
      }),
    ).rejects.toThrow(/refresh/i);
  });
  it("fences account A → B → A during a held request", async () => {
    let release!: (value: unknown) => void;
    f.request.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const pending = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledOnce());
    f.generation += 2;
    release({ authority, result: pr });
    await expect(pending).rejects.toThrow(/changed/i);
  });
  it("coalesces reads for the same exact key without sharing across workspaces", async () => {
    let release!: (value: unknown) => void;
    f.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const one = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    const two = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(1));
    release({ authority, result: pr });
    await Promise.all([one, two]);
    f.request.mockResolvedValue({ authority, result: pr });
    await requestCloudGithubPr(
      { ...target, workspaceId: "33333333-3333-4333-8333-333333333333" },
      "gh.prGet",
      { prNumber: 7 },
    );
    expect(f.request).toHaveBeenCalledTimes(2);
  });
  it("counts each operation sent through the control plane once, not each caller that joins it", async () => {
    const { cloudRequestCensus } = await import("../cloud-request-census");
    const counted = vi.spyOn(cloudRequestCensus, "github");
    await Promise.all([requestCloudGithubPr(target, "gh.prReviewDiff", { prNumber: 7 }), requestCloudGithubPr(target, "gh.prReviewDiff", { prNumber: 7 })]);
    expect(counted.mock.calls).toEqual([["gh.prReviewDiff"]]);
    counted.mockRestore();
  });
  it("preserves a confirmed mutation when the following catalog refresh fails", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.refresh.mockRejectedValue(new Error("Temporarily offline"));
    await expect(
      requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7 }),
    ).resolves.toEqual(pr);
  });
  it("retires mounted presentation when the connection changes, even without a cached PR", () => {
    const key = `cloud://${target.organizationId}/${target.workspaceId}`;
    const previous = cloudGithubPrScope(key),
      listener = vi.fn();
    const stop = subscribeCloudGithubPrScope(listener);
    clearCloudGithubPr(target.organizationId);
    expect(cloudGithubPrScope(key)).not.toBe(previous);
    expect(listener).toHaveBeenCalled();
    stop();
  });
  it("acknowledges an accepted mutation without publishing stale data after disconnect", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    let release!: (value: unknown) => void;
    f.request.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const pending = requestCloudGithubPr(target, "gh.prMerge", {
      prNumber: 7,
      method: "squash",
    });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(2));
    clearCloudGithubPr(target.organizationId);
    release({
      authority,
      authorityCurrent: false,
      result: { sha: "c".repeat(40) },
    });
    await expect(pending).resolves.toEqual({ sha: "c".repeat(40) });
    expect(f.refresh).not.toHaveBeenCalled();
    await expect(
      requestCloudGithubPr(target, "gh.prMerge", {
        prNumber: 7,
        method: "squash",
      }),
    ).rejects.toThrow(/refresh/i);
  });
});

describe("a repository of a workspace of several", () => {
  const key = `cloud://${target.organizationId}/${target.workspaceId}`;
  const web = { key: `${key}/web`, repository: "withso/web" };
  const webAuthority = { ...authority, repositoryId: "44", repository: "withso/web" };

  it("names its repository on the request and keeps its own authority, apart from the first repository's", async () => {
    f.request.mockResolvedValueOnce({ authority: webAuthority, result: null });
    await requestCloudGithubPr(target, "gh.repoAccess", {}, web);
    expect(f.request.mock.calls[0]![2].body).toMatchObject({ op: "gh.repoAccess", repository: "withso/web" });
    expect(cloudGithubPrAuthority(target, web)).toEqual(webAuthority);
    expect(cloudGithubPrAuthority(target)).toBeUndefined();
    f.request.mockResolvedValueOnce({ authority, result: null });
    await requestCloudGithubPr(target, "gh.repoAccess", {});
    expect(f.request.mock.calls[1]![2].body).not.toHaveProperty("repository");
    expect([cloudGithubPrAuthority(target)?.repository, cloudGithubPrAuthority(target, web)?.repository]).toEqual(["example/project", "withso/web"]);
  });

  it("merges each sleeping repository against its own authority and commits", async () => {
    f.doc = { status: "stopped" };
    const webPr = { ...pr, headSha: "d".repeat(40) };
    f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority: webAuthority, result: webPr });
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 }, web);
    const params = { prNumber: 7, method: "squash" };
    f.request.mockResolvedValueOnce({ authority: webAuthority, result: { sha: "c".repeat(40) } });
    await requestCloudGithubPr(target, "gh.prMerge", params, web);
    await requestCloudGithubPr(target, "gh.prMerge", params);
    expect(f.request.mock.calls[2]![2].body).toMatchObject({ repository: web.repository, expected: webAuthority, params: { headSha: webPr.headSha } });
    expect(f.request.mock.calls[3]![2].body).toMatchObject({ expected: authority, params: { headSha: pr.headSha } });
    expect(f.wake).not.toHaveBeenCalled();
  });

  it("refuses a write until that repository's own status was read, whatever the first repository's", async () => {
    await requestCloudGithubPr(target, "gh.repoAccess", {});
    await expect(requestCloudGithubPr(target, "gh.prCreate", { title: "t", body: "b" }, web)).rejects.toThrow(/Refresh GitHub status/);
  });

  it("compares a pull request sync with that repository's own entry in the document", async () => {
    const found = { ...pr, url: "https://github.com/withso/web/pull/7", state: "ready" };
    f.doc = { github: { prNumber: null, prState: null, prUrl: null },
      repositories: [{ repository: "withso/api" }, { repository: "withso/web", github: { prNumber: 7, prState: "ready", prUrl: found.url } }] } as never;
    f.request.mockResolvedValue({ authority: webAuthority, result: found });
    await requestCloudGithubPr(target, "gh.prSync", {}, web);
    expect(f.refresh).not.toHaveBeenCalled();
  });
});

describe("writes apply to the revision the clicked view shows", () => {
  const ops = () => f.request.mock.calls.map(call => (call[2] as { body: { op: string } }).body.op);
  const params = (index: number) => (f.request.mock.calls[index]![2] as { body: { params: Record<string, unknown> } }).body.params;
  const b = { ...pr, headSha: "d".repeat(40) };
  const shownA = { headSha: pr.headSha, baseSha: pr.baseSha };

  const wakeRace = Object.assign(new Error("Workspace changed"), { code: "github_authorization_changed" });
  const merge = { prNumber: 7, method: "squash", revision: shownA };

  it("repeats only the Merge read when the VM wakes, then writes once against the fresh authority", async () => {
    const result = { sha: "c".repeat(40) };
    f.request.mockRejectedValueOnce(wakeRace).mockResolvedValueOnce({ authority, result: pr })
      .mockResolvedValueOnce({ authority, result });
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).resolves.toEqual(result);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet", "gh.prMerge"]);
    expect(f.request.mock.calls[2]![2].body).toMatchObject({ expected: authority, params: shownA });
    expect(f.refresh).toHaveBeenCalledWith(target, "github_pr");
    expect(f.forget).not.toHaveBeenCalled();
  });

  it.each(["head", "base", "sign-in"])("still refuses a changed %s after retrying the Merge read", async change => {
    f.request.mockRejectedValueOnce(wakeRace).mockResolvedValueOnce({
      authority: change === "sign-in" ? { ...authority, connectionGeneration: "other" } : authority,
      result: change === "head" ? b : change === "base" ? { ...pr, baseSha: "e".repeat(40) } : pr,
    });
    await expect(requestCloudGithubPr(target, "gh.prMerge", {
      ...merge, revision: { ...shownA, connectionGeneration: authority.connectionGeneration },
    })).rejects.toThrow(/changed/i);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet"]);
  });

  it("keeps the last confirmed sign-in when the Merge view supplies only commits", async () => {
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockClear().mockRejectedValueOnce(wakeRace).mockResolvedValueOnce({
      authority: { ...authority, connectionGeneration: "other" }, result: pr,
    });
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).rejects.toBe(wakeRace);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet"]);
  });

  it("stops after the second refused Merge read and never repeats a write", async () => {
    f.request.mockRejectedValue(wakeRace);
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).rejects.toBe(wakeRace);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet"]);
    f.request.mockClear().mockResolvedValueOnce({ authority, result: pr });
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).rejects.toBe(wakeRace);
    expect(ops()).toEqual(["gh.prGet", "gh.prMerge"]);
  });

  it("never retries another action, lost access or a Merge read from a retired account", async () => {
    f.request.mockRejectedValueOnce(wakeRace)
      .mockRejectedValueOnce(Object.assign(new Error("Denied"), { code: "github_cloud_access_denied" }))
      .mockImplementationOnce(async () => { clearCloudGithubPr(target.organizationId); throw wakeRace; });
    await expect(requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: shownA })).rejects.toBe(wakeRace);
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).rejects.toThrow("Denied");
    await expect(requestCloudGithubPr(target, "gh.prMerge", merge)).rejects.toBe(wakeRace);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet", "gh.prGet"]);
  });

  it("takes one fresh server read after the click and applies with exactly the clicked view's head and base", async () => {
    f.request.mockReset();
    f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority, result: { merged: true } });
    await requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: shownA });
    expect(ops()).toEqual(["gh.prGet", "gh.prMarkReady"]);
    expect(params(1)).toMatchObject({ headSha: pr.headSha, baseSha: pr.baseSha });
    expect(params(1)).not.toHaveProperty("revision");
  });

  it("refuses A's click when B is current, whatever other views or server reads saw", async () => {
    f.request.mockReset();
    f.request.mockResolvedValue({ authority, result: b });
    // Another view's server read of B, before and after the click.
    await requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockClear();
    await expect(requestCloudGithubPr(target, "gh.prMerge", { prNumber: 7, method: "squash", revision: shownA }))
      .rejects.toMatchObject({ code: "PR_CHANGED" });
    expect(ops()).toEqual(["gh.prGet"]);
  });

  it("keeps an action's explicit head (Re-run) and refuses one that differs from the view's", async () => {
    f.request.mockReset();
    f.request.mockResolvedValue({ authority, result: b });
    await expect(requestCloudGithubPr(target, "gh.prRerunFailed", { prNumber: 7, headSha: pr.headSha })).rejects.toMatchObject({ code: "PR_CHANGED" });
    await expect(requestCloudGithubPr(target, "gh.prRerunFailed", { prNumber: 7, headSha: pr.headSha, revision: { headSha: b.headSha } }))
      .rejects.toMatchObject({ code: "PR_CHANGED" });
    expect(ops()).toEqual(["gh.prGet"]);
  });

  it("keeps a line comment's base: compares it with the fresh read and sends it, never the server's newer base", async () => {
    const movedBase = { ...pr, baseSha: "e".repeat(40) };
    f.request.mockReset();
    f.request.mockResolvedValue({ authority, result: movedBase });
    await expect(requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, body: "x", path: "a.ts", line: 3, side: "LEFT",
      commitSha: pr.headSha, baseSha: pr.baseSha })).rejects.toMatchObject({ code: "PR_CHANGED" });
    await expect(requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, body: "x",
      revision: { headSha: pr.headSha, baseSha: movedBase.baseSha }, baseSha: pr.baseSha })).rejects.toMatchObject({ code: "PR_CHANGED" });
    f.request.mockReset();
    f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority, result: { id: 1, url: "https://example.test" } });
    await requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, body: "x", commitSha: pr.headSha, baseSha: pr.baseSha });
    expect(params(1)).toMatchObject({ headSha: pr.headSha, baseSha: pr.baseSha });
  });

  it.each([["reply", { kind: "reply", commentId: 21, body: "Thanks" }], ["resolve", { kind: "resolve", threadId: "PRRT_1", resolved: true }]] as const)(
    "applies a thread %s to the shown inline snapshot's revision, and refuses a stale one before writing", async (_name, input) => {
      f.request.mockReset();
      f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority, result: { id: 1, url: "https://example.test" } });
      await requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, ...input, revision: shownA });
      expect(ops()).toEqual(["gh.prGet", "gh.prComment"]);
      expect(params(1)).toMatchObject({ ...input, headSha: pr.headSha, baseSha: pr.baseSha });
      f.request.mockReset();
      f.request.mockResolvedValue({ authority, result: b });
      await expect(requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, ...input, revision: shownA }))
        .rejects.toMatchObject({ code: "PR_CHANGED" });
      expect(ops()).toEqual(["gh.prGet"]);
    });

  describe("a thread reply or resolve made after the GitHub connection changed elsewhere", () => {
    const bob = { ...authority, connectionGeneration: "generation-bob" };
    const inputs = [["reply", { kind: "reply", commentId: 21, body: "Thanks" }], ["resolve", { kind: "resolve", threadId: "PRRT_1", resolved: true }]] as const;
    const review = { headSha: pr.headSha, baseSha: pr.baseSha, threads: [], annotations: [] };

    it("carries the connection a server-read inline review was read under", async () => {
      f.request.mockReset();
      f.request.mockResolvedValueOnce({ authority, result: review });
      await expect(requestCloudGithubPr(target, "gh.prInlineReview", { prNumber: 7 }))
        .resolves.toMatchObject({ connectionGeneration: authority.connectionGeneration });
    });

    it.each(inputs)("refuses the %s, writing nothing, when the fresh read is under another connection", async (_name, input) => {
      for (const shown of ["server", "mac"] as const) {
        f.request.mockReset();
        let snapshot: Record<string, unknown> = { ...review, connectionGeneration: authority.connectionGeneration };
        if (shown === "server") {
          f.request.mockResolvedValueOnce({ authority, result: review });
          snapshot = await requestCloudGithubPr(target, "gh.prInlineReview", { prNumber: 7 }) as Record<string, unknown>;
        }
        f.forget.mockClear();
        // Another Mac reconnected GitHub as Bob; head and base are unchanged.
        f.request.mockResolvedValue({ authority: bob, result: pr });
        await expect(requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, ...input, revision: {
          headSha: snapshot.headSha, baseSha: snapshot.baseSha, connectionGeneration: snapshot.connectionGeneration } })).rejects.toThrow(/changed/);
        expect([shown, ops().filter(op => op === "gh.prComment")]).toEqual([shown, []]);
        // Review re-reads, so the person sees which account would act.
        expect(f.forget).toHaveBeenCalled();
      }
    });

    it.each(inputs)("writes the %s under the connection it was read under", async (_name, input) => {
      f.request.mockReset();
      f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority, result: { id: 1, url: "https://example.test" } });
      await requestCloudGithubPr(target, "gh.prComment", { prNumber: 7, ...input,
        revision: { ...shownA, connectionGeneration: authority.connectionGeneration } });
      expect(ops()).toEqual(["gh.prGet", "gh.prComment"]);
      expect((f.request.mock.calls[1]![2] as { body: { expected: unknown } }).body.expected).toEqual(authority);
    });
  });

  it("keeps refusing until the clicked view shows the new revision", async () => {
    f.request.mockReset();
    f.request.mockResolvedValue({ authority, result: b });
    await expect(requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: shownA })).rejects.toMatchObject({ code: "PR_CHANGED" });
    await expect(requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: shownA })).rejects.toMatchObject({ code: "PR_CHANGED" });
    f.request.mockResolvedValueOnce({ authority, result: b }).mockResolvedValueOnce({ authority, result: { ok: true } });
    await requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: { headSha: b.headSha, baseSha: b.baseSha } });
    expect(params(3)).toMatchObject({ headSha: b.headSha });
  });

  it("does not join a server read that started before the click", async () => {
    f.request.mockReset();
    let release!: (value: unknown) => void;
    f.request.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const earlier = requestCloudGithubPr(target, "gh.prGet", { prNumber: 7 });
    f.request.mockResolvedValueOnce({ authority, result: pr }).mockResolvedValueOnce({ authority, result: { ok: true } });
    const write = requestCloudGithubPr(target, "gh.prMarkReady", { prNumber: 7, revision: shownA });
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledTimes(3));
    release({ authority, result: pr });
    await Promise.all([earlier, write]);
    expect(ops()).toEqual(["gh.prGet", "gh.prGet", "gh.prMarkReady"]);
  });

  it("stamps a Mac read with the account, connection generation and branch pin lifetime", async () => {
    const { cloudPrDisplayStamp } = await import("../cloud-github-pr");
    const id = cloudWorkspaceKey(target), first = cloudPrDisplayStamp(id, 7);
    clearCloudGithubPr(target.organizationId);
    const second = cloudPrDisplayStamp(id, 7);
    expect(second).not.toBe(first);
    f.branch = "other";
    expect(cloudPrDisplayStamp(id, 7)).not.toBe(second);
    f.branch = "work";
    // Back on the first pin: a new lifetime, as an A → B → A switch would publish.
    f.contexts = {};
    expect(cloudPrDisplayStamp(id, 7)).not.toBe(second);
    expect(cloudPrDisplayStamp("/Users/me/repo", 7)).toBeNull();
  });
});

describe("change markers main keys Mac reads by", () => {
  it("change with the first confirmed connection generation and with an acknowledged ref, not only the catalog", async () => {
    const { cloudPrChangeMarkers, noteCloudGithubConnectionGeneration } = await import("../cloud-github-pr");
    const { invalidateWorkspacePrRefs } = await import("../../shell/pr/pr-ref-version");
    const id = cloudWorkspaceKey(target), first = cloudPrChangeMarkers(id, 7)!;
    noteCloudGithubConnectionGeneration(target.organizationId, "b".repeat(64));
    const confirmed = cloudPrChangeMarkers(id, 7)!;
    expect(confirmed.connection).not.toBe(first.connection);
    expect(confirmed.checkout).toBe(first.checkout);
    invalidateWorkspacePrRefs([id]);
    expect(cloudPrChangeMarkers(id, 7)!.workspace).not.toBe(first.workspace);
  });

  it("keeps an organization's confirmed generation however many other organizations Settings reads", async () => {
    const { cloudPrChangeMarkers, noteCloudGithubConnectionGeneration } = await import("../cloud-github-pr");
    const id = cloudWorkspaceKey(target);
    noteCloudGithubConnectionGeneration(target.organizationId, "c".repeat(64));
    for (let i = 0; i < 70; i++) noteCloudGithubConnectionGeneration(`${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`, "d".repeat(64));
    expect(cloudPrChangeMarkers(id, 7)!.generation).toBe("c".repeat(64));
  });
});
