import { beforeEach, describe, expect, it, vi } from "vitest";

const changed = vi.hoisted(() => vi.fn());
vi.mock("../../platform/git", () => ({ ghPrSync: vi.fn() }));
vi.mock("../use-projects", () => ({ notifyWorkspacesChanged: changed }));

import { mergedArchiveTarget, reconcileExternalMerges } from "../../features/dashboard/merge-reconciliation";

const local = { id: "local-a", path: "/personal/project", status: "in-review" as const, prNumber: 7, repoSlug: "repo" };
const cloud = { ...local, id: "cloud://org/workspace", path: "cloud://org/workspace" };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("dashboard merge reconciliation", () => {
  beforeEach(() => changed.mockReset());

  it("checks each Local in-review PR once and announces an external merge", async () => {
    const sync = vi.fn().mockResolvedValue({ state: "merged" });
    const synced = new Set<string>();
    reconcileExternalMerges([local, cloud, { ...local, id: "local-b", prNumber: null }], synced, sync);
    reconcileExternalMerges([local], synced, sync);
    await flush();
    expect(sync.mock.calls).toEqual([["local-a"]]);
    expect(changed).toHaveBeenCalledExactlyOnceWith("repo");
  });

  it("retries a transient failure on the next list change", async () => {
    const sync = vi.fn().mockRejectedValueOnce(new Error("GitHub unavailable")).mockResolvedValue(null);
    const synced = new Set<string>();
    reconcileExternalMerges([local], synced, sync); await flush();
    reconcileExternalMerges([local], synced, sync); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a check that failed for a missing GitHub sign-in", async () => {
    const sync = vi.fn().mockRejectedValue(Object.assign(new Error("Sign in to GitHub"), { code: "NOT_AUTHENTICATED" }));
    const synced = new Set<string>();
    for (let index = 0; index < 5; index++) { reconcileExternalMerges([local], synced, sync); await flush(); }
    expect(sync).toHaveBeenCalledOnce();
  });

  it("forgets a removed workspace so it is checked again if it returns", async () => {
    const sync = vi.fn().mockResolvedValue(null);
    const synced = new Set<string>();
    reconcileExternalMerges([local], synced, sync); await flush();
    reconcileExternalMerges([], synced, sync);
    reconcileExternalMerges([local], synced, sync); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("hands a merged PR to the caller with the workspace it read", async () => {
    const merged = { number: 7, state: "merged", headBranch: "feature", headSha: "abc" };
    const sync = vi.fn().mockResolvedValueOnce(merged).mockResolvedValueOnce({ ...merged, state: "ready" });
    const onMerged = vi.fn();
    reconcileExternalMerges([local, { ...local, id: "local-b" }], new Set(), sync, onMerged);
    await flush();
    expect(onMerged).toHaveBeenCalledExactlyOnceWith(local, merged);
  });

  it("archives only this workspace's merged PR at its merged head", () => {
    const workspace = { prNumber: 7, branch: "feature" };
    const pr = { number: 7, state: "merged" as const, headBranch: "feature", headSha: "abc" };
    expect(mergedArchiveTarget(workspace, pr)).toEqual({ number: 7, head: "abc" });
    expect(mergedArchiveTarget(workspace, { ...pr, state: "ready" })).toBeNull();
    expect(mergedArchiveTarget(workspace, { ...pr, number: 8 })).toBeNull();
    expect(mergedArchiveTarget(workspace, { ...pr, headBranch: "other" })).toBeNull();
    expect(mergedArchiveTarget(workspace, { ...pr, headSha: undefined })).toBeNull();
    expect(mergedArchiveTarget(workspace, null)).toBeNull();
  });
});
