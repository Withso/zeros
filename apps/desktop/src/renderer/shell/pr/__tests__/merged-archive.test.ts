import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const toastInfo = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/git", () => ({ ghPrSync: vi.fn() }));
vi.mock("../../../state/use-projects", () => ({ notifyWorkspacesChanged: vi.fn(), useLiveWorkspaces: vi.fn() }));
const unarchiveAndOpen = vi.hoisted(() => vi.fn());
vi.mock("../../../state/archive-actions", () => ({ useArchiveWorkspace: vi.fn(), unarchiveAndOpenWorkspace: unarchiveAndOpen }));
vi.mock("../../../features/settings/use-settings", () => ({ loadResolvedSettings: vi.fn() }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { info: toastInfo } }));

import type { Workspace } from "../../../platform/git";
import { createMergedArchiveCoordinator } from "../merged-archive";

const workspace = {
  id: "local-b", path: "/repo/.zeros/b", repoRoot: "/repo", repoSlug: "repo", status: "in-review",
  prNumber: 7, prState: "ready", branch: "feature", title: "Workspace B",
} as unknown as Workspace;
const merged = { number: 7, state: "merged", headBranch: "feature", headSha: "abc" };
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

function setup(overrides: { sync?: Mock; archiveOnMerge?: Mock } = {}) {
  let clock = 0;
  const timers: Array<() => void> = [];
  const deps = {
    sync: overrides.sync ?? vi.fn().mockResolvedValue(merged),
    archiveOnMerge: overrides.archiveOnMerge ?? vi.fn().mockResolvedValue(true),
    archive: vi.fn().mockResolvedValue(undefined),
    now: () => clock,
    setTimer: (run: () => void) => { timers.push(run); return () => undefined; },
  };
  const coordinator = createMergedArchiveCoordinator(deps);
  return { deps, coordinator, timers, advance: (ms: number) => { clock += ms; } };
}

describe("background archive on merge", () => {
  beforeEach(() => toastInfo.mockReset());

  it("archives a Local workspace whose PR merged without opening it", async () => {
    const { deps, coordinator } = setup();
    coordinator.reconcile([workspace]);
    await flush();
    expect(deps.archive).toHaveBeenCalledOnce();
    const [target, opts] = deps.archive.mock.calls[0]!;
    expect(target).toBe(workspace);
    expect(opts.mergedPullRequest).toEqual({ number: 7, head: "abc" });
    const archived = { ...workspace, archivedAt: 100 } as Workspace;
    opts.onArchived(archived);
    expect(toastInfo).toHaveBeenCalledWith("Archived Workspace B after its PR merged.", expect.objectContaining({
      action: expect.objectContaining({ label: "Unarchive" }),
    }));
    // Unarchive restores the archived row and opens it.
    toastInfo.mock.lastCall![1].action.onClick();
    expect(unarchiveAndOpen).toHaveBeenCalledWith(archived);
  });

  it("leaves the workspace when the repository has Archive on merge off", async () => {
    const { deps, coordinator } = setup({ archiveOnMerge: vi.fn().mockResolvedValue(false) });
    coordinator.reconcile([workspace]);
    await flush();
    expect(deps.sync).toHaveBeenCalledOnce();
    expect(deps.archive).not.toHaveBeenCalled();
  });

  it("does not archive another branch's merged PR", async () => {
    const { deps, coordinator } = setup({ sync: vi.fn().mockResolvedValue({ ...merged, headBranch: "other" }) });
    coordinator.reconcile([workspace]);
    await flush();
    expect(deps.archive).not.toHaveBeenCalled();
  });

  it("never reads a cloud workspace", async () => {
    const { deps, coordinator } = setup();
    coordinator.reconcile([{ ...workspace, id: "cloud://org/b", path: "cloud://org/b" }]);
    await flush();
    expect(deps.sync).not.toHaveBeenCalled();
  });

  it("archives once when the engine's own reader saw the merge first", async () => {
    const sync = vi.fn().mockResolvedValueOnce({ ...merged, state: "ready" }).mockResolvedValue(merged);
    const { deps, coordinator, advance } = setup({ sync });
    coordinator.reconcile([workspace]);
    await flush();
    const recorded = { ...workspace, prState: "merged" } as Workspace;
    coordinator.reconcile([recorded]);
    coordinator.reconcile([recorded]);
    await flush();
    coordinator.reconcile([{ ...recorded, status: "done" } as Workspace]);
    advance(600_000);
    await coordinator.recheck();
    await flush();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(deps.archive).toHaveBeenCalledExactlyOnceWith(recorded, expect.objectContaining({ mergedPullRequest: { number: 7, head: "abc" } }));
  });

  it("leaves a workspace alone that was archived while its setting was read", async () => {
    let answer!: (on: boolean) => void;
    const { deps, coordinator } = setup({ archiveOnMerge: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; })) });
    coordinator.reconcile([workspace]);
    await flush();
    coordinator.reconcile([]);
    answer(true);
    await flush();
    expect(deps.archive).not.toHaveBeenCalled();
  });

  it("retries while an agent is still working, then archives once", async () => {
    const { deps, coordinator, timers } = setup();
    deps.archive.mockImplementationOnce(async (_workspace, opts) => { opts.onDeferred(); });
    coordinator.reconcile([workspace]);
    await flush();
    coordinator.reconcile([workspace]);
    await flush();
    expect(deps.archive).toHaveBeenCalledOnce();
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect(deps.archive).toHaveBeenCalledTimes(2);
    expect(deps.archive.mock.calls[1]![1].mergedPullRequest).toEqual({ number: 7, head: "abc" });
  });

  it("looks again on return to Zeros only for opted-in workspaces after a minute", async () => {
    const sync = vi.fn().mockResolvedValueOnce({ ...merged, state: "ready" }).mockResolvedValue(merged);
    const { deps, coordinator, advance } = setup({ sync });
    coordinator.reconcile([workspace]);
    await flush();
    await coordinator.recheck();
    await flush();
    expect(sync).toHaveBeenCalledOnce();
    advance(60_000);
    await coordinator.recheck();
    await flush();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(deps.archive).toHaveBeenCalledOnce();
  });

  it("does not look again at workspaces in repositories without Archive on merge", async () => {
    const sync = vi.fn().mockResolvedValue({ ...merged, state: "ready" });
    const { coordinator, advance } = setup({ sync, archiveOnMerge: vi.fn().mockResolvedValue(false) });
    coordinator.reconcile([workspace]);
    await flush();
    advance(600_000);
    await coordinator.recheck();
    await flush();
    expect(sync).toHaveBeenCalledOnce();
  });
});
