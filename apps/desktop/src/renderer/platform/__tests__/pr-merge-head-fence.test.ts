import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bridge: { request: vi.fn() },
  bridgeGhPrMerge: vi.fn(async () => ({ sha: "c".repeat(40) })),
  bridgeGhPrAutoMerge: vi.fn(async () => ({ autoMerge: null })),
  deleteBranch: false,
}));

vi.mock("../merge-preferences", () => ({ deleteBranchAfterMerge: { get: () => mocks.deleteBranch } }));

vi.mock("../bridge/active-bridge", () => ({ getActiveBridge: () => mocks.bridge }));
vi.mock("../bridge/workspace-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../bridge/workspace-bridge")>()),
  bridgeGhPrMerge: mocks.bridgeGhPrMerge,
  bridgeGhPrAutoMerge: mocks.bridgeGhPrAutoMerge,
}));
vi.mock("../cloud-github-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud-github-pr")>()),
  requestCloudGithubPrFor: () => null,
}));

import { ghPrAutoMerge, ghPrMerge, ghPrMergeDefault, isPrChangedError } from "../git";

const head = "a".repeat(40);

describe("Local merge head fence", () => {
  beforeEach(() => vi.clearAllMocks());

  it("sends the reviewed head as GitHub's expected head", async () => {
    await ghPrMerge({ workspaceId: "ws", prNumber: 4, method: "squash", revision: { headSha: head, baseSha: "b".repeat(40) } });
    expect(mocks.bridgeGhPrMerge).toHaveBeenCalledWith(mocks.bridge, {
      workspaceId: "ws", prNumber: 4, method: "squash", expectedHeadSha: head,
    });
  });

  it("asks the engine to delete the head branch when Delete branch after merge is on", async () => {
    mocks.deleteBranch = true;
    try {
      await ghPrMerge({ workspaceId: "ws", prNumber: 4, method: "squash" });
      expect(mocks.bridgeGhPrMerge).toHaveBeenCalledWith(mocks.bridge, expect.objectContaining({ deleteBranch: true }));
    } finally {
      mocks.deleteBranch = false;
    }
  });

  it("arms auto-merge for the head the bar shows", async () => {
    await ghPrAutoMerge({ workspaceId: "ws", prNumber: 4, enable: true, method: "squash", revision: { headSha: head, baseSha: "b".repeat(40) } });
    expect(mocks.bridgeGhPrAutoMerge).toHaveBeenCalledWith(mocks.bridge, {
      workspaceId: "ws", prNumber: 4, enable: true, method: "squash", expectedHeadSha: head,
    });
  });

  it("fences one-click Merge on the PR the bar shows", async () => {
    await ghPrMergeDefault({ workspaceId: "ws", prNumber: 4 }, { headSha: head, baseSha: "b".repeat(40), allowedMergeMethods: ["merge"] });
    expect(mocks.bridgeGhPrMerge).toHaveBeenCalledWith(mocks.bridge, expect.objectContaining({ method: "merge", expectedHeadSha: head }));
  });
});

describe("isPrChangedError", () => {
  it.each([
    [{ name: "GitError", code: "PR_CHANGED", message: "The pull request changed on GitHub." }, true],
    [Object.assign(new Error("The pull request changed."), { code: "PR_CHANGED" }), true],
    [Object.assign(new Error("The pull request changed."), { code: "github_pr_changed" }), true],
    [{ name: "GitError", code: "GITHUB_API_ERROR", message: "x" }, false],
    [new Error("offline"), false],
  ])("classifies %j", (err, expected) => {
    expect(isPrChangedError(err)).toBe(expected);
  });
});
