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
    const synced = new Map();
    reconcileExternalMerges([local, cloud, { ...local, id: "local-b", prNumber: null }], synced, sync);
    reconcileExternalMerges([local], synced, sync);
    await flush();
    expect(sync.mock.calls).toEqual([["local-a"]]);
    expect(changed).toHaveBeenCalledExactlyOnceWith("repo");
  });

  it("retries a transient failure on the next list change", async () => {
    const sync = vi.fn().mockRejectedValueOnce(new Error("GitHub unavailable")).mockResolvedValue(null);
    const synced = new Map();
    reconcileExternalMerges([local], synced, sync); await flush();
    reconcileExternalMerges([local], synced, sync); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a check that failed for a missing GitHub sign-in", async () => {
    const sync = vi.fn().mockRejectedValue(Object.assign(new Error("Sign in to GitHub"), { code: "NOT_AUTHENTICATED" }));
    const synced = new Map();
    for (let index = 0; index < 5; index++) { reconcileExternalMerges([local], synced, sync); await flush(); }
    expect(sync).toHaveBeenCalledOnce();
  });

  it("forgets a removed workspace so it is checked again if it returns", async () => {
    const sync = vi.fn().mockResolvedValue(null);
    const synced = new Map();
    reconcileExternalMerges([local], synced, sync); await flush();
    reconcileExternalMerges([], synced, sync);
    reconcileExternalMerges([local], synced, sync); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("checks once more when a row in review turns merged, and not when the person puts a merged one back", async () => {
    const sync = vi.fn().mockResolvedValue({ state: "ready" });
    const synced = new Map();
    const open = { ...local, prState: "ready" as const }, merged = { ...local, prState: "merged" as const };
    reconcileExternalMerges([open], synced, sync); await flush();
    sync.mockResolvedValue({ state: "merged" });
    for (let index = 0; index < 3; index++) { reconcileExternalMerges([merged], synced, sync); await flush(); }
    expect(sync).toHaveBeenCalledTimes(2);
    reconcileExternalMerges([{ ...merged, status: "done" }], synced, sync);
    reconcileExternalMerges([merged], synced, sync); await flush();
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it("leaves a workspace to the person who puts it back in review after its merge was found here", async () => {
    const sync = vi.fn().mockResolvedValue({ state: "merged" });
    const synced = new Map();
    reconcileExternalMerges([{ ...local, prState: "ready" }], synced, sync); await flush();
    reconcileExternalMerges([{ ...local, status: "done", prState: "merged" }], synced, sync);
    reconcileExternalMerges([{ ...local, prState: "merged" }], synced, sync); await flush();
    expect(sync).toHaveBeenCalledOnce();
  });

  it("hands a merged PR to the caller with the workspace it read", async () => {
    const merged = { number: 7, state: "merged", headBranch: "feature", headSha: "abc" };
    const sync = vi.fn().mockResolvedValueOnce(merged).mockResolvedValueOnce({ ...merged, state: "ready" });
    const onMerged = vi.fn();
    reconcileExternalMerges([local, { ...local, id: "local-b" }], new Map(), sync, onMerged);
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
