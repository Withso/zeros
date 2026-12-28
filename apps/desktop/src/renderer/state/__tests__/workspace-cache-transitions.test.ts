import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  CreateWorkspaceFromBranchStatus,
  DesignWorkspaceSnapshotWire,
  Workspace,
  WorkspaceLifecycleStatus,
} from "../../platform/git";
import {
  designWorkspaceSnapshotCache,
  resetDesignWorkspaceCacheForTests,
} from "../../features/design-workspace/state/design-workspace-cache";
import { setActiveBridge } from "../../platform/bridge/active-bridge";
import { isFileViewed, setFileViewed } from "../../shell/workbench/tabs/use-viewed-files";
import { peekLastRunAction, recordLastRunAction } from "../../shell/terminal/last-run-action";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import {
  classifyTimedOutBranchWorkspaceCreate,
  classifyTimedOutWorkspaceCreate,
  commitReconnectedRepository,
  commitWorkspaceArchived,
  commitWorkspaceDeleted,
  commitWorkspaceMode,
  commitWorkspaceRestored,
  peekLiveWorkspaceUnion,
  peekWorkspacesFor,
  reloadWorkspacesFor,
  runWorkspaceDiscoveryForTesting,
  setWorkspaceRowsForTesting,
} from "../use-projects";

afterEach(() => {
  setActiveBridge(null);
  resetDesignWorkspaceCacheForTests();
});

function workspace(
  id: string,
  repoSlug: string,
  archivedAt: number | null = null,
): Workspace {
  return {
    id,
    repoSlug,
    repoRoot: `/repos/${repoSlug}`,
    branch: `zeros/${id}`,
    baseBranch: "main",
    path: `/workspaces/${repoSlug}/${id}`,
    status: "in-progress",
    createdAt: 1,
    archivedAt,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    present: archivedAt == null,
  };
}

describe("confirmed workspace cache transitions", () => {
  it("moves all siblings between slugs without taking another copy or a cloud row", () => {
    const old = { ...workspace("ws_old", "old"), present: false };
    const sibling = { ...workspace("ws_second", "old"), present: false };
    const other = { ...workspace("ws_other", "old"), repoRoot: "/other" };
    const cloud = { ...workspace("ws_cloud", "new"), placement: "cloud" as const };
    const repaired = [old, sibling].map(ws => ({ ...ws, repoRoot: "/new", repoSlug: "new", present: true }));
    setWorkspaceRowsForTesting("old", [old, other, sibling]);
    setWorkspaceRowsForTesting("new", [cloud]);
    commitReconnectedRepository(old, {
      status: "repaired", count: 2, workspaces: repaired,
      project: { id: "new", repoRoot: "/new", repoSlug: "new", addedAt: 1, name: "New", originUrl: null },
    });
    expect(peekWorkspacesFor("old")).toEqual([other]);
    expect(peekWorkspacesFor("new")).toEqual([cloud, ...repaired]);
  });

  it("drops Viewed marks only for confirmed Local deletions", () => {
    const local = workspace("ws_viewed_a", "cache-viewed");
    const retained = workspace("ws_viewed_b", "cache-viewed");
    setWorkspaceRowsForTesting(local.repoSlug, [local, retained]);
    for (const id of [local.id, retained.id]) setFileViewed(id, "file.md", true, "hash");
    commitWorkspaceArchived({ ...local, archivedAt: 1 });
    expect(isFileViewed(local.id, "file.md")).toBe(true);
    commitWorkspaceDeleted(local);
    expect(isFileViewed(local.id, "file.md")).toBe(false);
    expect(isFileViewed(retained.id, "file.md")).toBe(true);
  });
  it("forgets the last run script when a workspace is archived or deleted", () => {
    const archived = workspace("ws_last_run_a", "cache-last-run");
    const deleted = workspace("ws_last_run_b", "cache-last-run");
    const retained = workspace("ws_last_run_c", "cache-last-run");
    setWorkspaceRowsForTesting(archived.repoSlug, [archived, deleted, retained]);
    for (const row of [archived, deleted, retained]) recordLastRunAction(row.id, "test");
    commitWorkspaceArchived({ ...archived, archivedAt: 1 });
    commitWorkspaceDeleted(deleted);
    expect(peekLastRunAction(archived.id)).toBeNull();
    expect(peekLastRunAction(deleted.id)).toBeNull();
    expect(peekLastRunAction(retained.id)).toBe("test");
  });
  it("exposes one synchronous deduplicated union for cross-repository navigation", () => {
    const a = workspace("ws_union_a", "cache-union-a");
    const b = workspace("ws_union_b", "cache-union-b");
    setWorkspaceRowsForTesting(a.repoSlug, [a]);
    setWorkspaceRowsForTesting(b.repoSlug, [b]);

    const union = peekLiveWorkspaceUnion();
    expect(union.filter((row) => row.id === a.id || row.id === b.id)).toEqual([
      a,
      b,
    ]);
  });

  it("does not call a rowless create rolled back while its exact flight is active", () => {
    const active: WorkspaceLifecycleStatus = {
      active: true,
      operation: "create",
      phase: null,
      startedAt: null,
    };
    expect(classifyTimedOutWorkspaceCreate(active, null)).toBe("pending");
    expect(
      classifyTimedOutWorkspaceCreate(
        { ...active, active: false, operation: null },
        null,
      ),
    ).toBe("rolled-back");
    expect(
      classifyTimedOutWorkspaceCreate(
        {
          active: false,
          operation: "create",
          phase: "worktree-created",
          startedAt: 1,
        },
        null,
      ),
    ).toBe("interrupted");
  });

  it("classifies branch-create timeout state from the exact repo+branch probe", () => {
    const active: CreateWorkspaceFromBranchStatus = {
      active: true,
      operation: "create",
      phase: null,
      startedAt: 1,
      workspace: null,
    };
    expect(classifyTimedOutBranchWorkspaceCreate(active)).toBe("pending");
    expect(
      classifyTimedOutBranchWorkspaceCreate({
        ...active,
        active: false,
        operation: "create",
        phase: "worktree-created",
      }),
    ).toBe("interrupted");
    expect(
      classifyTimedOutBranchWorkspaceCreate({
        ...active,
        active: false,
        operation: null,
        workspace: workspace("ws_branch", "branch-timeout"),
      }),
    ).toBe("ready");
    expect(
      classifyTimedOutBranchWorkspaceCreate({
        ...active,
        active: false,
        operation: null,
        workspace: null,
      }),
    ).toBe("rolled-back");
  });

  it("moves only the authoritative repo key and preserves unrelated identity", () => {
    const slugA = "cache-transition-a";
    const slugB = "cache-transition-b";
    const a = workspace("ws_a", slugA);
    const b = workspace("ws_b", slugB);
    setWorkspaceRowsForTesting(slugA, [a]);
    setWorkspaceRowsForTesting(slugB, [b]);
    const untouchedB = peekWorkspacesFor(slugB);

    commitWorkspaceArchived({ ...a, archivedAt: 100, present: false });

    expect(peekWorkspacesFor(slugA)).toEqual([]);
    expect(peekWorkspacesFor(slugB)).toBe(untouchedB);
  });

  it("leaves another computer's workspaces to that computer's own list", () => {
    const [here, there] = ["ws_there_a", "ws_there_b"].map(id => ({ ...workspace(id, "cache-there"), placement: "remote" as const }));
    setWorkspaceRowsForTesting("cache-there", [here!]);
    recordLastRunAction(here!.id, "test");
    commitWorkspaceArchived({ ...here!, archivedAt: 1 });
    commitWorkspaceRestored(there!);
    expect(peekWorkspacesFor("cache-there")).toEqual([here]);
    expect(peekLastRunAction(here!.id)).toBeNull();
  });

  it("restores and deletes by id without duplicating the exact-key row", () => {
    const slug = "cache-transition-roundtrip";
    const original = workspace("ws_roundtrip", slug);
    const restored = { ...original, path: `${original.path}-2` };

    setWorkspaceRowsForTesting(slug, [original]);
    commitWorkspaceRestored(restored);
    expect(peekWorkspacesFor(slug)).toEqual([restored]);

    commitWorkspaceDeleted(restored);
    expect(peekWorkspacesFor(slug)).toEqual([]);
  });

  it("commits only the confirmed mode onto the newest exact-key row", () => {
    const slug = "cache-transition-mode";
    const target = {
      ...workspace("ws_mode", slug),
      kind: "code" as const,
      status: "done" as const,
      lastActiveAt: 42,
    };
    const sibling = workspace("ws_sibling", slug);
    setWorkspaceRowsForTesting(slug, [target, sibling]);

    commitWorkspaceMode({
      workspaceId: target.id,
      repoSlug: slug,
      mode: "design",
    });

    const rows = peekWorkspacesFor(slug);
    expect(rows?.[0]).toEqual({ ...target, kind: "design" });
    expect(rows?.[1]).toBe(sibling);
  });

  it("publishes the mode-switch snapshot receipt before revealing Design", () => {
    const slug = "cache-transition-design-receipt";
    const target = {
      ...workspace("ws_design_receipt", slug),
      kind: "code" as const,
    };
    const receipt: DesignWorkspaceSnapshotWire = {
      protocolCapability: "c".repeat(64),
      frames: [],
      tokens: [],
      tokenSourceVersion: "a".repeat(24),
      assets: [],
      lint: {
        workspacePath: target.path,
        checkedFiles: [],
        violations: [],
        healedOids: 0,
      },
    };
    setWorkspaceRowsForTesting(slug, [target]);

    const commitWithReceipt = commitWorkspaceMode as unknown as (args: {
      workspaceId: string;
      repoSlug: string;
      mode: "design";
      snapshot: DesignWorkspaceSnapshotWire;
    }) => void;
    commitWithReceipt({
      workspaceId: target.id,
      repoSlug: slug,
      mode: "design",
      snapshot: receipt,
    });

    expect(
      designWorkspaceSnapshotCache.peekSnapshot(target.id).data,
    ).toBe(receipt);
    expect(peekWorkspacesFor(slug)?.[0]?.kind).toBe("design");
  });

  it("does not manufacture a partial exact-key list for a cold repository", () => {
    const slug = "cache-transition-cold";
    const archived = workspace("ws_cold", slug, 100);
    expect(peekWorkspacesFor(slug)).toBeUndefined();

    commitWorkspaceArchived(archived);
    commitWorkspaceRestored({ ...archived, archivedAt: null, present: true });
    commitWorkspaceDeleted(archived);

    expect(peekWorkspacesFor(slug)).toBeUndefined();
  });

  it("rejects a stale awaited reload after an authoritative cache transition", async () => {
    const slug = "cache-transition-reload-race";
    const live = workspace("ws_reload_race", slug);
    setWorkspaceRowsForTesting(slug, [live]);

    let resolveStale:
      | ((value: {
          type: "WORKSPACE_RESPONSE";
          result: { workspaces: Workspace[] };
        }) => void)
      | undefined;
    const staleResponse = new Promise<{
      type: "WORKSPACE_RESPONSE";
      result: { workspaces: Workspace[] };
    }>((resolve) => {
      resolveStale = resolve;
    });
    const request = vi
      .fn()
      .mockImplementationOnce(() => staleResponse)
      .mockResolvedValueOnce({
        type: "WORKSPACE_RESPONSE",
        result: { workspaces: [] },
      });
    setActiveBridge({
      status: "connected",
      request,
    } as unknown as RuntimeClient);

    const staleReload = reloadWorkspacesFor(slug);
    // Confirmed archive supersedes the in-flight live-list generation.
    commitWorkspaceArchived({ ...live, archivedAt: 100, present: false });
    const freshReload = reloadWorkspacesFor(slug);

    expect(await freshReload).toBe(true);
    resolveStale?.({
      type: "WORKSPACE_RESPONSE",
      result: { workspaces: [live] },
    });
    expect(await staleReload).toBe(false);
    expect(peekWorkspacesFor(slug)).toEqual([]);
  });

  it("does not let aggregate discovery overwrite a newer exact-key read", async () => {
    const slug = "cache-transition-discovery-race";
    const stale = workspace("ws_discovery_race", slug);
    const exact = { ...stale, lastActiveAt: 200 };
    setWorkspaceRowsForTesting(slug, [stale]);

    let resolveDiscovery:
      | ((value: {
          type: "WORKSPACE_RESPONSE";
          result: { workspaces: Workspace[] };
        }) => void)
      | undefined;
    let resolveExact:
      | ((value: {
          type: "WORKSPACE_RESPONSE";
          result: { workspaces: Workspace[] };
        }) => void)
      | undefined;
    const discoveryResponse = new Promise<{
      type: "WORKSPACE_RESPONSE";
      result: { workspaces: Workspace[] };
    }>((resolve) => {
      resolveDiscovery = resolve;
    });
    const exactResponse = new Promise<{
      type: "WORKSPACE_RESPONSE";
      result: { workspaces: Workspace[] };
    }>((resolve) => {
      resolveExact = resolve;
    });
    const request = vi.fn((message: { params?: Record<string, unknown> }) =>
      message.params?.repoSlug === slug ? exactResponse : discoveryResponse,
    );
    setActiveBridge({
      status: "connected",
      request,
    } as unknown as RuntimeClient);

    const discovery = runWorkspaceDiscoveryForTesting();
    const exactReload = reloadWorkspacesFor(slug);
    resolveExact?.({
      type: "WORKSPACE_RESPONSE",
      result: { workspaces: [exact] },
    });
    expect(await exactReload).toBe(true);
    expect(peekWorkspacesFor(slug)).toEqual([exact]);

    resolveDiscovery?.({
      type: "WORKSPACE_RESPONSE",
      result: { workspaces: [stale] },
    });
    await discovery;
    expect(peekWorkspacesFor(slug)).toEqual([exact]);
  });
});

it("resolves shared managed paths by saved checkout and retains the other owner after deletion", async () => {
  const { findProjectForFolder } = await import("../workspace-resolution");
  const a = { ...workspace("ws_one", "copy"), path: "/home/zeros/workspaces/copy/one" };
  const b = { ...workspace("ws_two", "copy"), repoRoot: "/other/copy", path: "/home/zeros/workspaces/copy/two" };
  const projects = [a,b].map(row => ({ ...row, name: "Copy", originUrl: null, addedAt: 0 }));
  setWorkspaceRowsForTesting("copy", [a,b]);
  expect(findProjectForFolder(b.path + "/src", projects)).toBe(projects[1]);
  commitWorkspaceDeleted(a);
  expect(peekWorkspacesFor("copy")).toEqual([b]);
  expect(findProjectForFolder(b.path, projects)).toBe(projects[1]);
});
