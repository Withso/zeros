import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../state/use-projects", () => ({
  notifyWorkspacesChanged: vi.fn(),
  notifyWorkspacesChangedForIds: vi.fn(),
}));

import {
  notifyWorkspacesChanged,
  notifyWorkspacesChangedForIds,
} from "../../state/use-projects";
import {
  designDirectoryTargetCache,
  ghOwnersCache,
  remoteBranchesCache,
  createBranchCatalogCache,
  createRemoteCatalogCache,
  GIT_READ_MAX_AGE_MS,
} from "../../state/read-caches";
import { loadAgents } from "../../features/agent/agents-cache";
import {
  workingDirectoriesCache,
  workingDirectoriesCacheKey,
} from "../workbench/tabs/working-directories-cache";
import {
  finishedStreamingChatIds,
  refreshGitAfterAgentTurns,
  getGitRefreshKeyForTests,
  refreshCloudWorkspaceGitRefs,
  resetGitRefreshKeysForTests,
  subscribeGitRefreshForTests,
  triggerGitRefresh,
  triggerGitBridgeConnectionForTests,
  triggerGitRefreshForWorkspaceIdsForTests,
  triggerGitSettingsChangeForTests,
} from "../use-git-refresh-key";
import { workspacePrRefVersion, workspacePrTurnVersion } from "../pr/pr-ref-version";

beforeEach(() => {
  vi.clearAllMocks();
  resetGitRefreshKeysForTests();
  designDirectoryTargetCache.clear();
  workingDirectoriesCache.clear();
  createBranchCatalogCache.clear();
  createRemoteCatalogCache.clear();
});

it("invalidates every retained Create catalog on settings changes without a mounted picker", async () => {
  const keys = [
    JSON.stringify(["/repo/a", null]),
    JSON.stringify(["/repo/b", null]),
  ];
  const original = {
    effectiveBase: "main",
  } as import("../../platform/git").RepoBranchCatalog;
  const updated = { ...original, effectiveBase: "develop" };
  for (const cache of [createBranchCatalogCache, createRemoteCatalogCache]) {
    for (const key of keys) cache.setData(key, original);
  }
  let resolveObsolete!: (value: typeof original) => void;
  const obsolete = createRemoteCatalogCache.load(
    keys[0],
    () =>
      new Promise<typeof original>((resolve) => {
        resolveObsolete = resolve;
      }),
    { force: true },
  );
  await Promise.resolve();

  triggerGitSettingsChangeForTests();
  resolveObsolete({ ...original, effectiveBase: "obsolete" });
  await obsolete;
  for (const cache of [createBranchCatalogCache, createRemoteCatalogCache]) {
    for (const key of keys) {
      expect(cache.getSnapshot(key).data).toBe(original);
      const read = vi.fn(async () => updated);
      await cache.load(key, read, { maxAgeMs: GIT_READ_MAX_AGE_MS });
      expect(read).toHaveBeenCalledOnce();
      expect(cache.getSnapshot(key).data).toBe(updated);
    }
  }
  expect(notifyWorkspacesChanged).not.toHaveBeenCalled();
});

describe("finishedStreamingChatIds", () => {
  it("detects completions in inactive chats and ignores continuing streams", () => {
    expect(
      finishedStreamingChatIds(
        ["active-chat", "background-chat"],
        ["active-chat"],
      ),
    ).toEqual(["background-chat"]);
  });

  it("handles several completions atomically", () => {
    expect(
      finishedStreamingChatIds(["one", "two", "three"], ["three", "four"]),
    ).toEqual(["one", "two"]);
  });

  it("does not treat a newly streaming chat as a completion", () => {
    expect(finishedStreamingChatIds([], ["new-chat"])).toEqual([]);
  });
});

describe("git refresh scope generations", () => {
  it("hints at a new PR on Cloud turn completion before the exact workspace refresh", () => {
    const root = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const other = "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333";
    const before = workspacePrTurnVersion(root);
    const beforeRefs = workspacePrRefVersion(root);
    const beforeOther = workspacePrTurnVersion(other);
    const beforeLocal = workspacePrTurnVersion("local-workspace");
    const observed = vi.fn(() => expect(workspacePrTurnVersion(root)).toBeGreaterThan(before));
    const off = subscribeGitRefreshForTests(root, observed);
    try {
      refreshGitAfterAgentTurns([root, "/local/repo"]);
      expect(observed).toHaveBeenCalledOnce();
      expect(workspacePrRefVersion(root)).toBe(beforeRefs);
      expect(workspacePrTurnVersion(other)).toBe(beforeOther);
      expect(workspacePrTurnVersion("local-workspace")).toBe(beforeLocal);
    } finally { off(); }
  });
  it("publishes an exact PR ref revision before the normal refresh signal", () => {
    const a = "ref-workspace-a", b = "ref-workspace-b";
    const beforeA = workspacePrRefVersion(a), beforeB = workspacePrRefVersion(b);
    triggerGitRefreshForWorkspaceIdsForTests([a]);
    expect(workspacePrRefVersion(a)).toBe(beforeA);
    triggerGitRefreshForWorkspaceIdsForTests([a], { gitRefsChanged: true });
    expect(workspacePrRefVersion(a)).toBeGreaterThan(beforeA);
    expect(workspacePrRefVersion(b)).toBe(beforeB);
  });
  // #1742: the same refresh a relay peer's gitRefsChanged gives, for a cloud workspace with no peer.
  it("refreshes one cloud workspace's PR refs and Git generation from its pull_request hint", () => {
    const root = "cloud://11111111-1111-4111-8111-111111111111/44444444-4444-4444-8444-444444444444";
    const other = "cloud://11111111-1111-4111-8111-111111111111/55555555-5555-4555-8555-555555555555";
    const beforeRefs = workspacePrRefVersion(root), beforeOther = workspacePrRefVersion(other);
    const observed = vi.fn(), unrelated = vi.fn();
    // A cloud workspace's id and path are both its key (cloud-workspace-catalog), as its Git consumers subscribe.
    const off = subscribeGitRefreshForTests(root, observed, root), offOther = subscribeGitRefreshForTests(other, unrelated, other);
    try {
      refreshCloudWorkspaceGitRefs(root);
      expect(workspacePrRefVersion(root)).toBeGreaterThan(beforeRefs);
      expect(observed).toHaveBeenCalledOnce();
      expect(workspacePrRefVersion(other)).toBe(beforeOther);
      expect(unrelated).not.toHaveBeenCalled();
    } finally { off(); offOther(); }
  });
  it("advances only the changed cwd and normalizes trailing separators", () => {
    const beforeA = getGitRefreshKeyForTests("/repo/a");
    const beforeB = getGitRefreshKeyForTests("/repo/b");

    triggerGitRefresh("/repo/a///");

    expect(getGitRefreshKeyForTests("/repo/a")).toBeGreaterThan(beforeA);
    expect(getGitRefreshKeyForTests("/repo/b")).toBe(beforeB);
  });

  it("invalidates only the changed worktree's cached Working folders", () => {
    const keyA = workingDirectoriesCacheKey("/repo/a", "workspace-a");
    const keyB = workingDirectoriesCacheKey("/repo/b", "workspace-b");
    const value = {
      all: ["src"],
      locked: [],
      included: ["src"],
      sparse: false,
      supported: true,
    };
    workingDirectoriesCache.setData(keyA, value);
    workingDirectoriesCache.setData(keyB, value);
    const beforeA = workingDirectoriesCache.getSnapshot(keyA);
    const beforeB = workingDirectoriesCache.getSnapshot(keyB);

    triggerGitRefresh("/repo/a/");

    expect(workingDirectoriesCache.getSnapshot(keyA)).toMatchObject({
      data: value,
      invalidationVersion: beforeA.invalidationVersion + 1,
    });
    expect(workingDirectoriesCache.getSnapshot(keyB)).toBe(beforeB);
  });

  it("notifies exact and unscoped listeners without waking another cwd", () => {
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const listenerAll = vi.fn();
    const unsubscribe = [
      subscribeGitRefreshForTests("/repo/a", listenerA),
      subscribeGitRefreshForTests("/repo/b", listenerB),
      subscribeGitRefreshForTests(undefined, listenerAll),
    ];

    triggerGitRefresh("/repo/a/");

    expect(listenerA).toHaveBeenCalledOnce();
    expect(listenerB).not.toHaveBeenCalled();
    expect(listenerAll).toHaveBeenCalledOnce();
    for (const release of unsubscribe) release();
  });

  it("routes an opaque workspace event only to its matching cwd subscriber", () => {
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubscribe = [
      subscribeGitRefreshForTests("/repo/a", listenerA, "workspace-a"),
      subscribeGitRefreshForTests("/repo/b", listenerB, "workspace-b"),
    ];
    const beforeA = getGitRefreshKeyForTests("/repo/a", "workspace-a");
    const beforeB = getGitRefreshKeyForTests("/repo/b", "workspace-b");

    triggerGitRefreshForWorkspaceIdsForTests(["workspace-b"]);

    expect(getGitRefreshKeyForTests("/repo/a", "workspace-a")).toBe(beforeA);
    expect(getGitRefreshKeyForTests("/repo/b", "workspace-b")).toBeGreaterThan(
      beforeB,
    );
    expect(listenerA).not.toHaveBeenCalled();
    expect(listenerB).toHaveBeenCalledOnce();
    // A named-id event now scopes the workspace-list refresh to the mapped
    // repo(s) instead of the blanket "*" invalidate-storm.
    expect(notifyWorkspacesChangedForIds).toHaveBeenCalledOnce();
    expect(notifyWorkspacesChangedForIds).toHaveBeenCalledWith(["workspace-b"]);
    expect(notifyWorkspacesChanged).not.toHaveBeenCalled();
    for (const release of unsubscribe) release();
  });

  it("batches several opaque workspace ids without waking unrelated scopes", () => {
    const listeners = [vi.fn(), vi.fn(), vi.fn()];
    const unsubscribe = [
      subscribeGitRefreshForTests("/repo/a", listeners[0], "workspace-a"),
      subscribeGitRefreshForTests("/repo/b", listeners[1], "workspace-b"),
      subscribeGitRefreshForTests("/repo/c", listeners[2], "workspace-c"),
    ];

    triggerGitRefreshForWorkspaceIdsForTests([
      "workspace-a",
      "workspace-b",
      "workspace-a",
    ]);

    expect(listeners[0]).toHaveBeenCalledOnce();
    expect(listeners[1]).toHaveBeenCalledOnce();
    expect(listeners[2]).not.toHaveBeenCalled();
    for (const release of unsubscribe) release();
  });

  it("invalidates Design targets when marker recognition changes", () => {
    const target = { directory: "Odocs - Design", exists: false };
    designDirectoryTargetCache.setData("ws:workspace-a", target);
    designDirectoryTargetCache.setData("repo:/repo/a", target);
    const workspaceBefore =
      designDirectoryTargetCache.getSnapshot("ws:workspace-a");
    const repoBefore = designDirectoryTargetCache.getSnapshot("repo:/repo/a");

    triggerGitRefreshForWorkspaceIdsForTests(["workspace-a"], {
      designRecognitionChanged: true,
    });

    expect(designDirectoryTargetCache.getSnapshot("ws:workspace-a")).not.toBe(
      workspaceBefore,
    );
    expect(designDirectoryTargetCache.getSnapshot("repo:/repo/a")).not.toBe(
      repoBefore,
    );
  });

  it("uses an explicit coarse publication when the changed cwd is unknown", () => {
    const beforeA = getGitRefreshKeyForTests("/repo/a");
    const beforeB = getGitRefreshKeyForTests("/repo/b");

    triggerGitRefresh();

    expect(getGitRefreshKeyForTests("/repo/a")).toBeGreaterThan(beforeA);
    expect(getGitRefreshKeyForTests("/repo/b")).toBeGreaterThan(beforeB);
  });

  it("refreshes every exact scope after a cold connect or reconnect only", () => {
    const beforeA = getGitRefreshKeyForTests("/repo/a", "workspace-a");
    const beforeB = getGitRefreshKeyForTests("/repo/b", "workspace-b");

    triggerGitBridgeConnectionForTests(true);
    expect(getGitRefreshKeyForTests("/repo/a", "workspace-a")).toBe(beforeA);
    expect(getGitRefreshKeyForTests("/repo/b", "workspace-b")).toBe(beforeB);

    triggerGitBridgeConnectionForTests(false);
    expect(getGitRefreshKeyForTests("/repo/a", "workspace-a")).toBeGreaterThan(
      beforeA,
    );
    expect(getGitRefreshKeyForTests("/repo/b", "workspace-b")).toBeGreaterThan(
      beforeB,
    );
  });
});

describe("bridge reconnection cache boundary", () => {
  it("invalidates engine-derived read caches on reconnect, not on cold connect", () => {
    // Seed two representative caches (workspace-keyed git read + single-key
    // GitHub read) with authoritative data, then observe invalidationVersion —
    // the KeyedAsyncCache signal mounted consumers key their silent
    // revalidation to.
    remoteBranchesCache.setData("workspace-a", []);
    ghOwnersCache.setData("owners", []);
    const directoriesKey = workingDirectoriesCacheKey("/repo/a", "workspace-a");
    workingDirectoriesCache.setData(directoriesKey, {
      all: ["src"],
      locked: [],
      included: ["src"],
      sparse: false,
      supported: true,
    });
    const branchesBefore =
      remoteBranchesCache.getSnapshot("workspace-a").invalidationVersion;
    const ownersBefore =
      ghOwnersCache.getSnapshot("owners").invalidationVersion;
    const directoriesBefore =
      workingDirectoriesCache.getSnapshot(directoriesKey).invalidationVersion;

    // Initial connection: only a mount — cached engine reads stay fresh.
    triggerGitBridgeConnectionForTests(true);
    expect(
      remoteBranchesCache.getSnapshot("workspace-a").invalidationVersion,
    ).toBe(branchesBefore);
    expect(ghOwnersCache.getSnapshot("owners").invalidationVersion).toBe(
      ownersBefore,
    );
    expect(
      workingDirectoriesCache.getSnapshot(directoriesKey).invalidationVersion,
    ).toBe(directoriesBefore);

    // Reconnect: the engine may have restarted — every retained key goes
    // stale so pre-restart snapshots can't shadow the fresh engine.
    triggerGitBridgeConnectionForTests(false);
    expect(
      remoteBranchesCache.getSnapshot("workspace-a").invalidationVersion,
    ).toBe(branchesBefore + 1);
    expect(ghOwnersCache.getSnapshot("owners").invalidationVersion).toBe(
      ownersBefore + 1,
    );
    expect(
      workingDirectoriesCache.getSnapshot(directoriesKey).invalidationVersion,
    ).toBe(directoriesBefore + 1);
  });

  it("forces the agent registry to reload after a reconnect", async () => {
    const loadFn = vi.fn(async () => []);
    // First load populates; a second call inside the freshness window is
    // served from the snapshot.
    await loadAgents(loadFn, 60_000);
    await loadAgents(loadFn, 60_000);
    expect(loadFn).toHaveBeenCalledTimes(1);

    // Reconnect invalidates (without refetching), so the NEXT consumer load
    // actually hits the engine again.
    triggerGitBridgeConnectionForTests(false);
    await loadAgents(loadFn, 60_000);
    expect(loadFn).toHaveBeenCalledTimes(2);
  });
});
