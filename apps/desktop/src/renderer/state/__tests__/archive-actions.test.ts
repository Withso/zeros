import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  archiveWorkspaceWithFeedback,
  deleteWorkspacePermanently,
  restoreWorkspaceWithFeedback,
  unarchiveWorkspaceForFolder,
  undoArchiveInFlight,
  useArchiveWorkspace,
  workspaceOwnsFolder,
} from "../archive-actions";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { cloudWorkspaceLifecycleTask, manageCloudWorkspace } from "../cloud-workspace-catalog";
import { loadProjects } from "../projects-store";
import { selectLiveVisible } from "../live-workspace-selectors";
import {
  beginPendingCreate,
  presentedWorkspace,
  usePendingWorkspacesStore,
} from "../pending-workspaces";
import { selectActiveFolder, useWorkspaceStore } from "../store";
import { commitWorkspaceDeleted, peekArchivedWorkspaces, peekWorkspacesFor, setWorkspaceRowsForTesting } from "../use-projects";
import { pinnedWorkspaceIds, resetPinnedWorkspacesForTests, setLocalWorkspacePinned } from "../pinned-workspaces";
import { createOwnSection, placeInOwnSection, resetOwnSectionsForTests, setOwnSectionView } from "../sidebar-sections";
import type { OwnSectionView } from "../sidebar-section-view";
import { resetSidebarView, setSidebarGroupHidden, setSidebarGroupOrder, setSidebarRepositoryIds, setSidebarView, setSidebarWorkspaceSort } from "../sidebar-list-preferences";
import { resetSectionLayoutForTests, setSectionLayout } from "../sidebar-section-layout";
import { useComposerDraftPresence } from "../composer-draft-presence";
import { isFileViewed, setFileViewed } from "../../shell/workbench/tabs/use-viewed-files";
import { useTerminalStore } from "../../shell/terminal/terminal-store";
import { useTerminalPanelLayoutStore } from "../../shell/terminal/terminal-panel-layout";
import { registerShellTabsActions } from "../../shell/shell-tabs-actions";
import { useSessionsStore } from "../../features/agent/sessions-store";
import { leaveWorkspaceDownloads } from "../../features/browser/tab-downloads";
import {
  workspaceArchive, workspaceArchiveCheck,
  workspaceDelete,
  workspaceGet,
  workspaceLifecycleStatus,
  workspaceRestore,
  workspaceRerunSetup,
  workspaceSetupInfo,
  type ArchiveResult,
  type RestoreResult,
  type WorkspaceLifecycleStatus,
  type Workspace,
} from "../../platform/git";
import { getInAppInteractionVersion } from "../../shared/ui/focus-navigation";
import { toast } from "../../shared/ui/primitives/elements";
import { WorkspaceOpError } from "../../platform/bridge/workspace-bridge";
import {
  codeReviewCache,
  codeReviewCacheKey,
} from "../../features/code-review/review-cache";

vi.mock("../../shared/ui/primitives/elements", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), info: vi.fn(), error: vi.fn(), warning: vi.fn(), dismiss: vi.fn(), isShown: vi.fn(() => false) }),
}));
vi.mock("../../shared/ui/focus-navigation", () => ({ getInAppInteractionVersion: vi.fn(() => 0) }));
vi.mock("../cloud-workspace-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud-workspace-catalog")>()),
  manageCloudWorkspace: vi.fn(),
  cloudWorkspaceLifecycleTask: vi.fn(() => undefined),
}));
vi.mock("../../features/browser/tab-downloads", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../features/browser/tab-downloads")>()),
  leaveWorkspaceDownloads: vi.fn(),
}));
vi.mock("../../platform/observability/analytics/agent-events", () => ({
  trackGitOp: vi.fn(),
}));
vi.mock("../../platform/git", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../platform/git")>()),
  workspaceArchive: vi.fn(), workspaceArchiveCheck: vi.fn(),
  workspaceDelete: vi.fn(),
  workspaceGet: vi.fn(),
  workspaceLifecycleStatus: vi.fn(),
  workspaceRestore: vi.fn(),
  workspaceRerunSetup: vi.fn(),
  workspaceSetupInfo: vi.fn(),
}));
vi.mock("../use-projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../use-projects")>()),
  peekArchivedWorkspaces: vi.fn(() => []),
}));
vi.mock("../projects-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects-store")>()),
  loadProjects: vi.fn(() => [
    {
      id: "archive-fixture",
      name: "Archive fixture",
      repoRoot: "/repo",
      repoSlug: "archive-fixture",
      originUrl: null,
      addedAt: 1,
    },
  ]),
}));

function workspace(id: string, createdAt: number): Workspace {
  return {
    id,
    repoSlug: "archive-fixture",
    repoRoot: "/repo",
    path: `/repo/worktrees/${id}`,
    branch: `zeros/${id}`,
    baseBranch: "main",
    status: "in-progress",
    createdAt,
    archivedAt: null,
    stashRef: null,
    prNumber: null,
    prState: null,
    prUrl: null,
    agentId: null,
    lastActiveAt: null,
    present: true,
  };
}
const left = workspace("left", 3);
const target = workspace("target", 2);
const right = workspace("right", 1);
const dispatch = useWorkspaceStore.getState().dispatch;
const visible = () =>
  selectLiveVisible(
    peekWorkspacesFor(target.repoSlug) ?? [],
    usePendingWorkspacesStore.getState().archiveIntents,
  );
function result(row = target): ArchiveResult {
  return {
    archivedAt: 100,
    stashRef: null,
    archiveSnapshot: "a".repeat(40),
    workspace: { ...row, archivedAt: 100, present: false },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.stubGlobal("window", globalThis);
  setSidebarRepositoryIds("local", []);
  setSidebarWorkspaceSort("updated");
  vi.clearAllMocks();
  vi.mocked(workspaceSetupInfo).mockResolvedValue({
    hasCommand: false, command: null, state: null, log: "", truncated: false,
  });
  codeReviewCache.clear();
  vi.mocked(loadProjects).mockReturnValue([
    {
      id: "archive-fixture",
      name: "Archive fixture",
      repoRoot: "/repo",
      repoSlug: "archive-fixture",
      originUrl: null,
      addedAt: 1,
    },
  ]);
  usePendingWorkspacesStore.setState(
    usePendingWorkspacesStore.getInitialState(),
    true,
  );
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true);
  useWorkspaceStore.setState({ workspaceListFilter: "ungrouped" });
  setWorkspaceRowsForTesting(target.repoSlug, [left, target, right]);
  dispatch({
    type: "OPEN_WORKSPACE",
    folder: target.path,
    repoRoot: target.repoRoot,
    chatId: null,
  });
});
afterEach(() => {
  setSidebarRepositoryIds("local", []);
  setSidebarWorkspaceSort("updated");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("sidebar archive presentation", () => {
  it("leaves a busy workspace live and schedules the merged archive retry", async () => {
    const onDeferred = vi.fn();
    vi.mocked(workspaceArchive).mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Busy",
      context: { archiveInUse: true },
    }));
    await archiveWorkspaceWithFeedback(target, dispatch, { mergedPullRequest: { number: 1, head: "a".repeat(40) }, onDeferred });
    expect(onDeferred).toHaveBeenCalledOnce();
    expect(visible()).toContainEqual(target);
  });

  it.each([true, false])("confirms the unpublished tip and honors the keep-branch choice (%s)", async (keepBranch) => {
    const unpushedHead = "b".repeat(40);
    vi.mocked(workspaceArchive).mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Unpublished",
      context: { unpushedHead },
    })).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    const actions = vi.mocked(toast.info).mock.lastCall?.[1]?.actions as ReactElement<{
      children: ReactElement<{ children: string; onClick(): void }>[];
    }>;
    expect(actions.props.children.map(button => button.props.children)).toEqual(["Archive and keep branch", "Archive and delete branch"]);
    // The question can come up over another workspace.
    expect(vi.mocked(toast.info).mock.lastCall?.[1]?.description).toContain('"target" has unpushed commits.');
    actions.props.children[keepBranch ? 0 : 1].props.onClick();
    expect(workspaceArchive).toHaveBeenLastCalledWith({
      workspaceId: target.id, stashUncommitted: true, confirmedUnpushedHead: unpushedHead, ...(keepBranch ? { keepBranch: true } : {}),
    });
    await vi.waitFor(() => expect(visible()).not.toContainEqual(target));
  });

  it("keeps the workspace open until checked, then offers Undo before archive finishes", async () => {
    const check = deferred<void>(), pending = deferred<ArchiveResult>();
    vi.mocked(workspaceArchiveCheck).mockReturnValueOnce(check.promise);
    vi.mocked(workspaceArchive).mockReturnValueOnce(pending.promise);
    const done = archiveWorkspaceWithFeedback(target, dispatch);
    const during = visible();
    check.resolve();
    await vi.waitFor(() => expect(workspaceArchive).toHaveBeenCalledOnce());
    const notified = vi.mocked(toast).mock.lastCall;
    pending.resolve(result());
    await done;
    expect(during).toContainEqual(target);
    expect(notified?.[1]?.action?.label).toBe("Undo");
  });

  it("checks the named folders and counts again on yes before closing the tab", async () => {
    const loss = { files: 1, commits: 0, unchecked: 0, unreadable: 0 };
    const refusal = (files: number) => new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.get", code: "VALIDATION_FAILED", message: "Unsaved",
      context: { unsavedSubmodules: ["backend"], archiveLoss: { ...loss, files } },
    });
    vi.mocked(workspaceArchiveCheck).mockRejectedValueOnce(refusal(1)).mockRejectedValueOnce(refusal(2));
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    (vi.mocked(toast.info).mock.lastCall![1]!.actions as ReactElement<{ onClick(): void }>).props.onClick();
    await vi.waitFor(() => expect(toast.info).toHaveBeenCalledTimes(2));
    expect(vi.mocked(toast.info).mock.lastCall![1]?.description).toBe("2 files would be lost.");
    expect(workspaceArchiveCheck).toHaveBeenLastCalledWith(expect.objectContaining({ confirmedLoss: loss, confirmedSubmodules: ["backend"] }));
    expect(workspaceArchive).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    expect(visible()).toContainEqual(target);
  });

  it("retires an unanswered question after a second archive succeeds", async () => {
    vi.mocked(workspaceArchive).mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Unsaved",
      context: { unsavedSubmodules: ["lib"] },
    })).mockResolvedValue(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    const question = vi.mocked(toast.info).mock.lastCall![1]!;
    await archiveWorkspaceWithFeedback(target, dispatch);
    (question.actions as ReactElement<{ onClick(): void }>).props.onClick();
    expect(workspaceArchive).toHaveBeenCalledTimes(2);
    expect(toast.dismiss).toHaveBeenCalledWith(question.id);
  });

  it.each([
    { names: ["backend"], files: 3, commits: 1, title: "Archive with unsaved work in backend?", text: "3 files and 1 commit would be lost." },
    { names: ["backend"], commits: 1, title: "Archive with unsaved work in backend?", text: "1 commit would be lost." },
    { names: ["backend"], unchecked: 1, title: "Archive without checking backend?", text: "Unsaved work in it could be lost." },
    { names: ["report.txt"], unreadable: 1, title: "Archive without report.txt?", text: "Zeros can’t read this file." },
    { names: ["report.txt", "a", "b"], unreadable: 3, title: "Archive without 3 files?", text: "Zeros can’t read these files." },
    { names: ["backend", "lib", "other"], files: 3, title: "Archive with unsaved work in 3 folders?", text: "3 files would be lost." },
    { names: ["backend", "lib", "report.txt"], files: 1, commits: 1, unchecked: 1, unreadable: 1,
      title: "Archive without checking 2 folders?", text: "2 files and 1 commit would be lost." },
  ])("asks one question about $title", async ({ names, title, text, ...loss }) => {
    vi.mocked(workspaceArchive).mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Unsaved",
      context: { unsavedSubmodules: names, archiveLoss: { files: 0, commits: 0, unchecked: 0, unreadable: 0, ...loss } },
    }));
    await archiveWorkspaceWithFeedback(target, dispatch);
    expect(toast.info).toHaveBeenCalledExactlyOnceWith(title, expect.objectContaining({ description: text }));
    expect(visible()).toContainEqual(target);
  });

  it.each([[["lib"], "lib"], [["lib", "vendor/a", "vendor/b"], "3 folders"]])("asks before unsaved work in a submodule is lost (%j)", async (unsavedSubmodules, shown) => {
    vi.mocked(workspaceArchive).mockRejectedValueOnce(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Unsaved", context: { unsavedSubmodules },
    })).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    const [title, options] = vi.mocked(toast.info).mock.lastCall!;
    expect(title).toBe(`Archive with unsaved work in ${shown}?`);
    expect(options?.description).toBeUndefined();
    // Nothing is archived until the person says so.
    expect(visible()).toContainEqual(target);
    expect(workspaceArchive).toHaveBeenCalledOnce();
    const button = options?.actions as ReactElement<{ children: string; onClick(): void }>;
    expect(button.props.children).toBe("Archive anyway");
    button.props.onClick();
    expect(workspaceArchive).toHaveBeenLastCalledWith({ workspaceId: target.id, stashUncommitted: true, confirmedSubmodules: unsavedSubmodules });
    await vi.waitFor(() => expect(visible()).not.toContainEqual(target));
  });

  it.each(["updated", "created"] as const)("repoints using the selected %s order", async sort => {
    setSidebarWorkspaceSort(sort);
    const updatedLeft = { ...left, lastActiveAt: 200 };
    const updatedRight = { ...right, lastActiveAt: 100 };
    setWorkspaceRowsForTesting(target.repoSlug, [updatedLeft, target, updatedRight]);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    // Updated paints left, right, target; Created paints left, target, right.
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(sort === "updated" ? right.path : left.path);
    expect(peekWorkspacesFor(target.repoSlug)).toEqual([updatedLeft, updatedRight]);
  });

  it("warns once with Copy details when an optional archive script fails, and stays quiet when it passes", async () => {
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    expect(toast.warning).not.toHaveBeenCalled();
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, right]);
    vi.mocked(workspaceArchive).mockResolvedValueOnce({ ...result(), archiveScriptError: "cleanup exited with code 1" });
    await archiveWorkspaceWithFeedback(target, dispatch, { label: "Fix login" });
    expect(toast.warning).toHaveBeenCalledExactlyOnceWith('Archive script failed for "Fix login"',
      { action: expect.objectContaining({ label: "Copy details" }) });
  });

  it("repoints to a visible repository when the archived destination is filtered out", async () => {
    const other = { ...right, id: "other", repoRoot: "/other", repoSlug: "other", path: "/other/workspace" };
    vi.mocked(loadProjects).mockReturnValue([...loadProjects(), { id: "other-project", name: "Other", repoRoot: "/other", repoSlug: "other", originUrl: null, addedAt: 2 }]);
    setWorkspaceRowsForTesting("other", [other]);
    setSidebarRepositoryIds("local", ["other-project"]);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(other.path);
      expect(peekWorkspacesFor("other")).toEqual([other]);
    } finally { setWorkspaceRowsForTesting("other", []); }
  });

  // View filters take rows out of the sidebar too. With Draft only, the row
  // nearest the archived one has no draft; removal lands on the next row the
  // sidebar actually lists.
  it("repoints only to a workspace the View filters keep", async () => {
    setSidebarWorkspaceSort("created");
    setSidebarView({ draftOnly: true });
    useWorkspaceStore.setState({
      chats: [{ id: "draft-right", folder: right.path, archived: false, createdAt: 1, title: "Draft" } as never],
    });
    useComposerDraftPresence.setState(new Set(["draft-right"]), true);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      // Created paints left, target, right; only right passes Draft only.
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(right.path);
    } finally {
      resetSidebarView(["draftOnly"]);
      useComposerDraftPresence.setState(new Set(), true);
      useWorkspaceStore.setState({ chats: [] });
    }
  });

  const pinLocally = (...ids: string[]) => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) });
    for (const id of ids) setLocalWorkspacePinned(id, true);
  };

  // Pinned paints above the list, so the row above the first unpinned one is the last pin.
  it("repoints across the Pinned section in the order the sidebar paints", async () => {
    setSidebarWorkspaceSort("created");
    pinLocally(right.id);
    vi.mocked(workspaceArchive).mockResolvedValue(result(left));
    dispatch({ type: "OPEN_WORKSPACE", folder: left.path, repoRoot: left.repoRoot, chatId: null });
    try {
      await archiveWorkspaceWithFeedback(left, dispatch);
      // Created paints Pinned: right; then left, target.
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(right.path);
    } finally { resetPinnedWorkspacesForTests(); }
  });

  it.each([
    ["the last section above", {}, target],
    ["the order they were given", { order: [1, 0] }, right],
    ["the ones that show", { hidden: [1] }, right],
    ["Show sections off", { off: true, order: [1, 0] }, target],
  ])("repoints from My workspaces into own sections by %s", async (_name, layout: { order?: number[]; hidden?: number[]; off?: boolean }, next) => {
    const saved = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) });
    setSidebarWorkspaceSort("created");
    const own = [right, target].map(row => {
      const made = createOwnSection("local", `Section ${row.id}`, row.id);
      if (!made.ok) throw new Error(made.reason);
      return made.value.id;
    });
    setSectionLayout("local", { order: layout.order?.map(at => own[at]!), hidden: layout.hidden?.map(at => own[at]!), off: layout.off });
    vi.mocked(workspaceArchive).mockResolvedValue(result(left));
    dispatch({ type: "OPEN_WORKSPACE", folder: left.path, repoRoot: left.repoRoot, chatId: null });
    try {
      await archiveWorkspaceWithFeedback(left, dispatch);
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(next.path);
    } finally {
      vi.unstubAllGlobals();
      resetOwnSectionsForTests();
      resetSectionLayoutForTests();
    }
  });

  it.each<[string, Partial<OwnSectionView>, Workspace]>([
    ["order", {}, left],
    ["own order", { group: "none", sort: "created", direction: "asc" }, right],
    ["own filter", { statuses: ["needs-you"] }, right],
  ])("repoints inside a section by its %s", async (_name, view, lands) => {
    setSidebarWorkspaceSort("created");
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, { ...right, setupState: "failed" }]);
    pinLocally();
    resetOwnSectionsForTests();
    const made = createOwnSection("local", "This week", left.id);
    if (!made.ok) throw new Error(made.reason);
    for (const row of [target, right]) placeInOwnSection("local", row.id, made.value.id);
    setOwnSectionView("local", made.value.id, view);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(lands.path);
    } finally { resetOwnSectionsForTests(); }
  });

  it("keeps an archived workspace's pin for its restore, and drops a deleted one's", async () => {
    pinLocally(target.id, right.id);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      expect([...pinnedWorkspaceIds()]).toEqual([target.id, right.id]);
      commitWorkspaceDeleted(target);
      expect([...pinnedWorkspaceIds()]).toEqual([right.id]);
    } finally { resetPinnedWorkspacesForTests(); }
  });

  // Every grouping's hidden groups count, not only repositories': under
  // Group › Status with Idle hidden, the only listed survivor needs you.
  it("never repoints into a hidden Status group", async () => {
    const failing = { ...right, setupState: "failed" as const };
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, failing]);
    // Group › Status is the list filter's "status" grouping.
    useWorkspaceStore.setState({ workspaceListFilter: "status" });
    setSidebarGroupHidden("status", "idle", true);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(failing.path);
    } finally {
      setSidebarGroupHidden("status", "idle", false);
    }
  });

  // A repository hidden from the Group menu is out of the sidebar, so removal
  // never lands in it, with or without a visible survivor.
  it.each([true, false])("never repoints into a hidden repository (visible survivor: %s)", async visibleSurvivor => {
    const hiddenRow = { ...right, id: "hidden", repoRoot: "/hidden", repoSlug: "hidden", path: "/hidden/workspace" };
    const shownRow = { ...right, id: "shown", repoRoot: "/shown", repoSlug: "shown", path: "/shown/workspace" };
    vi.mocked(loadProjects).mockReturnValue([
      ...loadProjects(),
      { id: "hidden-project", name: "Hidden", repoRoot: "/hidden", repoSlug: "hidden", originUrl: null, addedAt: 2 },
      { id: "shown-project", name: "Shown", repoRoot: "/shown", repoSlug: "shown", originUrl: null, addedAt: 3 },
    ]);
    useWorkspaceStore.setState({ workspaceListFilter: "grouped" });
    setWorkspaceRowsForTesting(target.repoSlug, [target]);
    setWorkspaceRowsForTesting("hidden", [hiddenRow]);
    setWorkspaceRowsForTesting("shown", visibleSurvivor ? [shownRow] : []);
    setSidebarGroupOrder("repository", ["archive-fixture", "hidden-project", "shown-project"]);
    setSidebarGroupHidden("repository", "hidden-project", true);
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    try {
      await archiveWorkspaceWithFeedback(target, dispatch);
      const active = selectActiveFolder(useWorkspaceStore.getState());
      expect(active).not.toBe(hiddenRow.path);
      if (visibleSurvivor) expect(active).toBe(shownRow.path);
    } finally {
      setWorkspaceRowsForTesting("hidden", []);
      setWorkspaceRowsForTesting("shown", []);
      setSidebarGroupHidden("repository", "hidden-project", false);
      setSidebarGroupOrder("repository", []);
    }
  });
});

function seedReviewCaches(folder: string, workspaceId = target.id) {
  const reviewKey = codeReviewCacheKey(folder, workspaceId);
  const review = {
    workspaceId,
    threads: [],
    partial: true,
    nextCursor: "retained-history",
  };
  codeReviewCache.setData(reviewKey, review);
  return {
    reviewKey,
    review: codeReviewCache.peekSnapshot(reviewKey).data!,
  };
}

function expectReviewCachesRetained(
  entries: ReturnType<typeof seedReviewCaches>[],
) {
  for (const entry of entries) {
    expect(codeReviewCache.peekSnapshot(entry.reviewKey).data).toBe(
      entry.review,
    );
  }
}

describe("confirmed workspace deletion review caches", () => {
  it("retains pending or failed deletion snapshots, then purges owned normalized descendants only", async () => {
    const deleting = {
      ...target,
      repoRoot: "/var/repo",
      path: "/var/repo/worktrees/target",
    };
    const project = { ...loadProjects()[0]!, repoRoot: deleting.repoRoot };
    vi.mocked(loadProjects).mockReturnValue([
      project,
      {
        ...project,
        id: "nested-project",
        repoSlug: "nested-project",
        repoRoot: `${deleting.path}/nested`,
      },
    ]);
    const owned = [
      seedReviewCaches(`${deleting.path}/`),
      seedReviewCaches("/private/var/repo/worktrees/target///"),
      seedReviewCaches("/private/var/repo/worktrees/target/packages/app//"),
    ];
    const preserved = [
      seedReviewCaches(
        "/private/var/repo/worktrees/target/nested/src//",
        "nested-workspace",
      ),
      seedReviewCaches(`${deleting.path}-sibling/src`, "sibling-workspace"),
      seedReviewCaches(right.path, right.id),
    ];
    const failed = deferred<void>();
    vi.mocked(workspaceDelete).mockReturnValueOnce(failed.promise);
    const failure = deleteWorkspacePermanently(deleting, dispatch);
    expectReviewCachesRetained([...owned, ...preserved]);
    failed.reject(new Error("worktree is busy"));
    expect(await failure).toEqual({ error: "worktree is busy" });
    expectReviewCachesRetained([...owned, ...preserved]);

    const confirmed = deferred<void>();
    vi.mocked(workspaceDelete).mockReturnValueOnce(confirmed.promise);
    const deletion = deleteWorkspacePermanently(deleting, dispatch);
    expectReviewCachesRetained([...owned, ...preserved]);
    confirmed.resolve();
    expect(await deletion).toBe("deleted");
    for (const entry of owned) {
      expect(
        codeReviewCache.peekSnapshot(entry.reviewKey).data,
      ).toBeUndefined();
    }
    expectReviewCachesRetained(preserved);
  });

  it("preserves review history on archive for restoration under the same owner", async () => {
    const entries = [
      seedReviewCaches(target.path),
      seedReviewCaches(`${target.path}/packages/app`),
    ];
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    expectReviewCachesRetained(entries);
  });

  it("clears only the archived workspace's terminals after the engine confirms archive", async () => {
    const terminals = useTerminalStore.getState();
    const owned = [
      terminals.createSession(target.path),
      terminals.createSession(`${target.path}/packages/app`),
    ];
    const sibling = terminals.createSession(right.path);
    const layout = useTerminalPanelLayoutStore;
    layout.getState().setHeightPct(61, target.path);
    layout.getState().setHeightPct(28, right.path);
    const confirmed = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(confirmed.promise);
    try {
      const archive = archiveWorkspaceWithFeedback(target, dispatch);
      const ids = () => useTerminalStore.getState().sessions.map(({ id }) => id);
      expect(ids()).toEqual(expect.arrayContaining([...owned.map(({ id }) => id), sibling.id]));
      confirmed.resolve(result());
      await archive;
      for (const { id } of owned) expect(ids()).not.toContain(id);
      expect(ids()).toContain(sibling.id);
      expect(layout.getState().layouts.get(target.path)?.heightPct).toBe(61);
      vi.mocked(workspaceDelete).mockResolvedValueOnce(undefined);
      expect(await deleteWorkspacePermanently(target, dispatch)).toBe("deleted");
      expect(layout.getState().layouts.has(target.path)).toBe(false);
      expect(layout.getState().layouts.get(right.path)?.heightPct).toBe(28);
    } finally {
      useTerminalStore.setState(useTerminalStore.getInitialState(), true);
      layout.setState(layout.getInitialState(), true);
    }
  });
});

describe("downloads of an archived workspace", () => {
  it("lose their tabs, and those of a repository inside its folder don't", async () => {
    const project = loadProjects()[0]!;
    vi.mocked(loadProjects).mockReturnValue([
      project,
      { ...project, id: "nested-project", repoSlug: "nested-project", repoRoot: `${target.path}/nested` },
    ]);
    const leave = vi.mocked(leaveWorkspaceDownloads).mockClear();
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch);
    expect(leave).toHaveBeenCalledTimes(1);
    const owns = leave.mock.calls[0]![0];
    expect([target.path, `${target.path}/packages/app`, `${target.path}/nested`, right.path].map(owns)).toEqual([true, true, false, false]);
  });

  it("are those of a workspace on another computer too, and of no other there", () => {
    const [key, other] = ["2", "3"].map((nth) => `remote://11111111-1111-4111-8111-111111111111/${nth.repeat(8)}-2222-4222-8222-222222222222`) as [string, string];
    const there = { ...target, placement: "remote" as const, path: key, repoRoot: key, repoSlug: key };
    expect([key, other, target.path].map((folder) => workspaceOwnsFolder(there, folder))).toEqual([true, false, false]);
  });
});

describe("missing workspace deletion", () => {
  it("sends the missing-only intent and retains Viewed state if the checkout returned", async () => {
    const file = "pending.txt";
    setFileViewed(target.id, file, true, "hash");
    vi.mocked(workspaceDelete).mockRejectedValueOnce(new Error("The workspace folder is available again."));
    await expect(deleteWorkspacePermanently({ ...target, present: false }, dispatch, { missingOnly: true }))
      .resolves.toEqual({ error: "The workspace folder is available again." });
    expect(workspaceDelete).toHaveBeenLastCalledWith({ workspaceId: target.id, includeBranch: false, missingOnly: true });
    expect(isFileViewed(target.id, file)).toBe(true);
    expect(peekWorkspacesFor(target.repoSlug)).toContainEqual(target);
    setFileViewed(target.id, file, false, "hash");
  });
});

describe("immediate archive presentation", () => {
  it("hides and navigates before the RPC settles, retaining confirmed data until success", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const before = peekWorkspacesFor(target.repoSlug);
    const onArchived = vi.fn();
    const navigation: (string | null)[] = [];
    const unsubscribe = useWorkspaceStore.subscribe((state) =>
      navigation.push(selectActiveFolder(state)),
    );
    const archive = archiveWorkspaceWithFeedback(target, dispatch, {
      onArchived,
    });

    expect(visible()).toEqual([left, right]);
    expect(navigation).toEqual([left.path]);
    expect(peekWorkspacesFor(target.repoSlug)).toBe(before);
    expect(onArchived).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();

    dispatch({
      type: "OPEN_WORKSPACE",
      folder: right.path,
      repoRoot: right.repoRoot,
      chatId: null,
    });
    flight.resolve(result());
    await archive;
    unsubscribe();
    expect(peekWorkspacesFor(target.repoSlug)).toEqual([left, right]);
    expect(usePendingWorkspacesStore.getState().archiveIntents).toEqual({});
    expect(onArchived).toHaveBeenCalledOnce();
    expect(toast.success).not.toHaveBeenCalled();
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(right.path);
  });

  it("restores visibility after failure without overwriting navigation or newer server rows", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    const updated = { ...target, branch: "zeros/renamed" };
    setWorkspaceRowsForTesting(target.repoSlug, [left, updated, right]);
    expect(visible()).toEqual([left, right]);
    dispatch({
      type: "OPEN_WORKSPACE",
      folder: right.path,
      repoRoot: right.repoRoot,
      chatId: null,
    });
    flight.reject(new Error("checkpoint failed"));
    await archive;
    expect(visible()).toEqual([left, updated, right]);
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(right.path);
    // A readable engine message is shown as written; its raw text is what Copy adds.
    expect(toast.error).toHaveBeenCalledWith("Couldn't archive workspace", expect.objectContaining({
      description: "checkpoint failed",
      details: expect.stringContaining("checkpoint failed"),
    }));
    expect(vi.mocked(toast.error).mock.calls.at(-1)![1]).not.toHaveProperty("action");
  });

  it("coalesces duplicate archive clicks and skips hidden neighbors during a burst", async () => {
    setWorkspaceRowsForTesting(target.repoSlug, [left, target]);
    // Its confirmed row arrived, but create reconciliation has not cleared the
    // placeholder yet. Hiding that row must not resurrect its pending tab.
    beginPendingCreate({
      repoRoot: target.repoRoot,
      repoSlug: target.repoSlug,
      path: target.path,
      branch: target.branch,
    });
    const first = deferred<ArchiveResult>();
    const second = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const archiveTarget = archiveWorkspaceWithFeedback(target, dispatch);
    await archiveWorkspaceWithFeedback(target, dispatch);
    expect(workspaceArchive).toHaveBeenCalledTimes(1);
    const archiveLeft = archiveWorkspaceWithFeedback(left, dispatch);
    expect(visible()).toEqual([]);
    expect(useWorkspaceStore.getState().activePage).toBe("create");
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBeNull();
    second.resolve(result(left));
    first.resolve(result());
    await Promise.all([archiveTarget, archiveLeft]);
    expect(useWorkspaceStore.getState().activePage).toBe("create");
  });

  it.each([
    ["confirmed", false],
    ["timed-out then confirmed", true],
  ] as const)("archives agent-created child workspaces with a %s parent archive", async (_label, timedOut) => {
    const child = { ...workspace("child", 4), parentWorkspaceId: target.id };
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, right, child]);
    vi.useFakeTimers();
    if (timedOut) {
      vi.mocked(workspaceArchive).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
      vi.mocked(workspaceGet).mockResolvedValue(result().workspace!);
      vi.mocked(workspaceLifecycleStatus).mockResolvedValue({ active: false, operation: null, phase: null, startedAt: null });
    } else {
      vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    }
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result(child));
    await archiveWorkspaceWithFeedback(target, dispatch);
    await vi.advanceTimersByTimeAsync(3_000);
    const archived = vi.mocked(workspaceArchive).mock.calls.map(([input]) => input.workspaceId);
    expect(archived).toEqual([target.id, child.id]);
  });

  it("keeps a timed-out archive hidden through stale reads until exact confirmation, without a toast", async () => {
    vi.useFakeTimers();
    vi.mocked(workspaceArchive).mockRejectedValueOnce(
      new Error("Request timeout: WORKSPACE_REQUEST"),
    );
    vi.mocked(workspaceGet).mockResolvedValue(target);
    vi.mocked(workspaceLifecycleStatus).mockResolvedValue({
      active: true,
      operation: "archive",
      phase: null,
      startedAt: 1,
    });
    await archiveWorkspaceWithFeedback(target, dispatch);
    await vi.advanceTimersByTimeAsync(0);
    expect(visible()).toEqual([left, right]);
    expect(toast.info).not.toHaveBeenCalled();
    vi.mocked(workspaceGet).mockResolvedValue(result().workspace!);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(usePendingWorkspacesStore.getState().archiveIntents).toEqual({});
    expect(peekWorkspacesFor(target.repoSlug)).toEqual([left, right]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("reveals a stopped timed-out archive only after closing the row/status race", async () => {
    vi.useFakeTimers();
    vi.mocked(workspaceArchive).mockRejectedValueOnce(
      new Error("Request timeout: engine disconnected"),
    );
    vi.mocked(workspaceGet).mockResolvedValue(target);
    vi.mocked(workspaceLifecycleStatus).mockResolvedValue({
      active: false,
      operation: null,
      phase: null,
      startedAt: null,
    });
    await archiveWorkspaceWithFeedback(target, dispatch);
    await vi.advanceTimersByTimeAsync(0);
    expect(workspaceGet).toHaveBeenCalledTimes(2);
    expect(visible()).toEqual([left, target, right]);
    expect(selectActiveFolder(useWorkspaceStore.getState())).toBe(left.path);
    expect(toast.error).toHaveBeenCalledOnce();
    expect(usePendingWorkspacesStore.getState().archivingIds).toEqual({});
  });
});

describe("an archive the user undoes before it finishes", () => {
  const restored = (row = target): RestoreResult => ({
    restoredAt: 200,
    conflicts: [],
    path: row.path,
    branch: row.branch,
    adaptations: [],
    workspace: { ...row, lastActiveAt: 200 },
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const pending = () => usePendingWorkspacesStore.getState();

  it("offers setup separately for two restores, after conflicts and adaptations", async () => {
    vi.mocked(workspaceRerunSetup).mockResolvedValue({ ok: true, hasCommand: true });
    vi.mocked(workspaceRestore)
      .mockResolvedValueOnce({ ...restored(), conflicts: ["one"], adaptations: ["Branch changed."], setupRestoreId: "one" })
      .mockResolvedValueOnce({ ...restored(left), setupRestoreId: "two" });
    await Promise.all([target, left].map(row => restoreWorkspaceWithFeedback({ ...row, archivedAt: 10 })));
    const sentence = "Files made by the setup script, such as installed packages, weren't kept.";
    const warning = vi.mocked(toast.warning).mock.calls[0]![1]!;
    const success = vi.mocked(toast.success).mock.calls[0]![1]!;
    expect(warning.description).toEqual(expect.stringContaining("Branch changed. " + sentence));
    expect(success.description).toBe(sentence);
    expect(success.action?.label).toBe("Run setup again");
    expect(workspaceRerunSetup).not.toHaveBeenCalled();
    success.action!.onClick();
    warning.action!.onClick();
    warning.action!.onClick();
    await settle();
    expect(vi.mocked(workspaceRerunSetup).mock.calls).toEqual([
      [{ workspaceId: left.id, setupRestoreId: "two" }], [{ workspaceId: target.id, setupRestoreId: "one" }],
    ]);
  });

  it("lists the workspace as archived from the click, before the archive settles", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);

    expect(pending().archivingRows.target?.archivedAt).toEqual(expect.any(Number));
    expect(presentedWorkspace(target).archivedAt).toEqual(expect.any(Number));
    expect(presentedWorkspace(left)).toBe(left);

    flight.resolve(result());
    await archive;
    expect(pending().archivingRows).toEqual({});
  });

  // Local: the engine refuses a restore while it archives, so the renderer
  // shows the row live at once and restores when the archive lands.
  it.each([false, true])("shows a Local row live at once and restores it once the engine has archived it (setup offer %s)", async offer => {
    const flight = deferred<ArchiveResult>();
    const restore = deferred<RestoreResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    vi.mocked(workspaceRestore).mockReturnValueOnce(restore.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    const onRestored = vi.fn();
    const onSettled = vi.fn();

    await restoreWorkspaceWithFeedback(pending().archivingRows.target!, { onRestored, onSettled });

    expect(visible()).toEqual([left, target, right]);
    expect(presentedWorkspace(target)).toBe(target);
    expect(pending().archiveReverts.target).toEqual(expect.any(Number));
    expect(onRestored).toHaveBeenCalledWith(expect.objectContaining({ workspace: target }));
    expect(onSettled).toHaveBeenCalledOnce();
    expect(workspaceRestore).not.toHaveBeenCalled();

    flight.resolve(result());
    await archive;
    await settle();
    expect(workspaceRestore).toHaveBeenCalledWith({ workspaceId: target.id });
    // The live row never left while the restore ran.
    expect(peekWorkspacesFor(target.repoSlug)?.map((row) => row.id)).toEqual(["left", "target", "right"]);

    restore.resolve(offer ? { ...restored(), setupRestoreId: "undo" } : restored());
    await settle();
    expect(pending().archivingIds).toEqual({});
    expect(pending().archiveReverts).toEqual({});
    if (offer) expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("target"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Run setup again" }) }));
    else expect(toast.success).not.toHaveBeenCalled();
    expect(peekWorkspacesFor(target.repoSlug)?.some((row) => row.id === "target" && row.archivedAt == null)).toBe(true);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps one archive when the user archives again before it finished", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    expect(undoArchiveInFlight(target)).toBe(true);
    await archiveWorkspaceWithFeedback(target, dispatch);

    expect(visible()).toEqual([left, right]);
    expect(workspaceArchive).toHaveBeenCalledOnce();
    flight.resolve(result());
    await archive;
    await settle();
    expect(workspaceRestore).not.toHaveBeenCalled();
    expect(peekWorkspacesFor(target.repoSlug)).toEqual([left, right]);
    expect(pending().archivingIds).toEqual({});
  });

  // Every surface archives through useArchiveWorkspace; its own busy guard
  // must not swallow an Archive after an Unarchive the operation has not seen.
  it("archives again through the shared hook after an Unarchive", async () => {
    let archiveFromSurface!: ReturnType<typeof useArchiveWorkspace>;
    renderToStaticMarkup(createElement(() => {
      archiveFromSurface = useArchiveWorkspace();
      return null;
    }));
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveFromSurface(target);
    undoArchiveInFlight(target);
    expect(visible()).toEqual([left, target, right]);
    await archiveFromSurface(target);
    expect(visible()).toEqual([left, right]);
    flight.resolve(result());
    await archive;
    await settle();
    expect(workspaceRestore).not.toHaveBeenCalled();
    expect(peekWorkspacesFor(target.repoSlug)).toEqual([left, right]);
  });

  it("stays live without an error when the undone archive fails", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    undoArchiveInFlight(target);
    flight.reject(new Error("blocked"));
    await archive;

    expect(visible()).toEqual([left, target, right]);
    expect(pending().archivingIds).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
    expect(workspaceRestore).not.toHaveBeenCalled();
  });

  it("publishes the archive and says so when the following restore fails", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("checkout busy"));
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    undoArchiveInFlight(target);
    flight.resolve(result());
    await archive;
    await settle();

    expect(peekWorkspacesFor(target.repoSlug)).toEqual([left, right]);
    expect(pending().archivingIds).toEqual({});
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Couldn't unarchive"), expect.anything());
  });

  // The bridge delivers GitError as a plain object: its remediation is the
  // message, never "[object Object]" or the engine's raw text with ids.
  it("explains a failed restore in plain words with its details behind the toast's Copy icon", async () => {
    vi.mocked(workspaceRestore).mockRejectedValueOnce({
      name: "GitError", code: "RESTORE_FAILED", message: "restore ws_8f3a failed: worktree add exited 128",
      remediation: "Locate the workspace folder, then restore it again.",
    });
    await restoreWorkspaceWithFeedback({ ...target, archivedAt: 100 });
    expect(toast.error).toHaveBeenCalledWith(`Couldn't restore "${target.branch}"`, expect.objectContaining({
      description: "Locate the workspace folder, then restore it again.",
      details: expect.stringContaining("ws_8f3a"),
    }));
    const description = vi.mocked(toast.error).mock.calls.at(-1)![1]!.description as string;
    expect(description).not.toContain("ws_8f3a");
  });

  it("unarchives the archived workspace that owns a chat folder, as the sidebar does", async () => {
    const archived = { ...target, archivedAt: 100, present: false };
    const cloud = { ...workspace("cloud://org/ws", 4), path: "cloud://org/ws", archivedAt: 100 };
    vi.mocked(peekArchivedWorkspaces).mockReturnValue([{ ...left, archivedAt: null }, cloud, archived]);
    vi.mocked(workspaceRestore).mockResolvedValue({ restoredAt: 300, conflicts: [], path: target.path, branch: target.branch,
      adaptations: [], workspace: { ...target, lastActiveAt: 300 } } as RestoreResult);
    expect(unarchiveWorkspaceForFolder(`${left.path}/src`)).toBe(false);
    expect(unarchiveWorkspaceForFolder(`${target.path}/src`)).toBe(true);
    await vi.waitFor(() => expect(workspaceRestore).toHaveBeenCalledExactlyOnceWith({ workspaceId: target.id }));
    expect(unarchiveWorkspaceForFolder("cloud://org/ws")).toBe(true);
    await vi.waitFor(() => expect(workspaceRestore).toHaveBeenLastCalledWith({ workspaceId: "cloud://org/ws" }));
  });

  // A lost restore reply is followed through the engine's exact row, not
  // reported as a failed Unarchive.
  it.each([false, true])("follows a timed-out restore after an undone archive until the row is live (setup offer %s)", async offer => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
    vi.mocked(workspaceGet).mockResolvedValue({ ...target, lastActiveAt: 300 });
    if (offer) vi.mocked(workspaceSetupInfo).mockResolvedValueOnce({
      state: null, log: "", command: "install", hasCommand: true, truncated: false, setupRestoreId: "delayed",
    });
    const onRestored = vi.fn();
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    await restoreWorkspaceWithFeedback(pending().archivingRows.target!, { onRestored });
    flight.resolve(result());
    await archive;
    await vi.waitFor(() => expect(pending().archivingIds).toEqual({}));

    expect(workspaceGet).toHaveBeenCalledWith(target.id);
    expect(toast.error).not.toHaveBeenCalled();
    expect(peekWorkspacesFor(target.repoSlug)?.some((row) => row.id === "target" && row.archivedAt == null)).toBe(true);
    if (offer) expect(toast.success).toHaveBeenCalledWith(expect.stringContaining("target"),
      expect.objectContaining({ action: expect.objectContaining({ label: "Run setup again" }) }));
    else expect(toast.success).not.toHaveBeenCalled();
    // The Unarchive opened it once; the late success does not open it again.
    expect(onRestored).toHaveBeenCalledOnce();
  });

  // Archive chosen again while a timed-out restore is still being followed
  // lands once that restore settles live.
  it("archives again after a timed-out restore when Archive was chosen meanwhile", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise).mockResolvedValueOnce(result());
    vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
    const live = deferred<Workspace>();
    // Only the watch's own read succeeds: the renewed Archive must not hang
    // on a further read after the watch has confirmed the restore.
    vi.mocked(workspaceGet).mockReturnValueOnce(live.promise).mockRejectedValue(new Error("engine unavailable"));
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    undoArchiveInFlight(target);
    flight.resolve(result());
    await archive;
    await settle();
    await archiveWorkspaceWithFeedback(target, dispatch);
    live.resolve({ ...target, lastActiveAt: 300 });
    await vi.waitFor(() => expect(workspaceArchive).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(pending().archivingIds).toEqual({}));
    expect(peekWorkspacesFor(target.repoSlug)?.some((row) => row.id === "target")).toBe(false);
  });

  // The watch can read the row live while the engine still finishes the
  // restore; the renewed Archive waits for that operation, not a busy refusal.
  it("sends a renewed Archive only once the engine has finished the restore", async () => {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise).mockResolvedValueOnce(result());
    vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
    const live = deferred<Workspace>();
    vi.mocked(workspaceGet).mockReturnValueOnce(live.promise).mockRejectedValue(new Error("engine unavailable"));
    const idle = deferred<WorkspaceLifecycleStatus>();
    vi.mocked(workspaceLifecycleStatus).mockReturnValueOnce(idle.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    undoArchiveInFlight(target);
    flight.resolve(result());
    await archive;
    await settle();
    await archiveWorkspaceWithFeedback(target, dispatch);
    live.resolve({ ...target, lastActiveAt: 300 });
    await vi.waitFor(() => expect(workspaceLifecycleStatus).toHaveBeenCalledWith(target.id));
    expect(workspaceArchive).toHaveBeenCalledOnce();
    idle.resolve({ active: false } as WorkspaceLifecycleStatus);
    await vi.waitFor(() => expect(workspaceArchive).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(pending().archivingIds).toEqual({}));
    expect(toast.error).not.toHaveBeenCalled();
  });

  // A timed-out restore that then stops short leaves the archive standing:
  // published like any confirmed archive, child workspaces included.
  it("publishes the archive, children too, when a timed-out restore stops short", async () => {
    const child: Workspace = { ...workspace("child", 0), parentWorkspaceId: target.id };
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, right, child]);
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise).mockResolvedValueOnce(result(child));
    vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
    vi.mocked(workspaceGet).mockResolvedValue({ ...target, archivedAt: 100, present: false });
    vi.mocked(workspaceLifecycleStatus).mockResolvedValue({ active: false, operation: "restore" } as never);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    undoArchiveInFlight(target);
    flight.resolve(result());
    await archive;
    await vi.waitFor(() => expect(peekWorkspacesFor(target.repoSlug)?.some((row) => row.id === "target")).toBe(false));

    expect(workspaceArchive).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "child" }));
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Couldn't finish restoring"), expect.anything());
  });

  // Cloud: starting a workspace while it stops clears its archive mark and
  // leaves the machine stopped, so Unarchive never waits for the archive.
  it("unarchives a cloud workspace while its machine stops, without waking it or an error", async () => {
    const organizationId = "11111111-1111-4111-8111-111111111111";
    const workspaceId = "22222222-2222-4222-8222-222222222222";
    const cloud: Workspace = {
      ...workspace("cloud", 4),
      id: `cloud://${organizationId}/${workspaceId}`,
      path: `cloud://${organizationId}/${workspaceId}`,
      repoRoot: `cloud://${organizationId}/${workspaceId}`,
      placement: "cloud",
    };
    setWorkspaceRowsForTesting(target.repoSlug, [left, target, right, cloud]);
    const flight = deferred<ArchiveResult>();
    const accepted = deferred<never>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    vi.mocked(cloudWorkspaceLifecycleTask).mockReturnValueOnce(accepted.promise);
    vi.mocked(manageCloudWorkspace).mockResolvedValueOnce({} as never);
    const archive = archiveWorkspaceWithFeedback(cloud, dispatch);
    undoArchiveInFlight(cloud);
    await settle();
    // The start never overtakes the archive request it undoes.
    expect(cloudWorkspaceLifecycleTask).toHaveBeenCalledWith(expect.objectContaining({ organizationId, workspaceId }), "archive");
    expect(manageCloudWorkspace).not.toHaveBeenCalled();
    accepted.resolve({} as never);
    await settle();

    expect(manageCloudWorkspace).toHaveBeenCalledWith(expect.objectContaining({ organizationId, workspaceId }), "wake");
    const undone = new Error("unarchived");
    undone.name = "CloudWorkspaceArchiveUndone";
    flight.reject(undone);
    await archive;

    expect(pending().archivingIds).toEqual({});
    expect(toast.error).not.toHaveBeenCalled();
    expect(workspaceRestore).not.toHaveBeenCalled();
  });
});

describe("the Archived toast", () => {
  type ToastAction = { label: string; onClick(): void };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const archivedToast = () => vi.mocked(toast).mock.calls.find(([title]) => String(title).startsWith("Archived "));
  const restored = (): RestoreResult => ({
    path: target.path, branch: target.branch, restoredAt: 200, conflicts: [], adaptations: [],
    workspace: { ...target, lastActiveAt: 200 },
  });
  afterEach(() => registerShellTabsActions(null));

  // Every manual archive says so, with Undo, whether or not it had a tab.
  it("offers Undo after a manual archive, which restores the archived row and reopens the open workspace", async () => {
    const reopenTabs = vi.fn();
    registerShellTabsActions({ closeTabsForWorkspace: () => reopenTabs, showTabNumber: () => false, goBack: () => false, openWorkspace: () => false, keepSettings: () => {}, leaveSettings: () => false });
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    vi.mocked(workspaceRestore).mockResolvedValueOnce(restored());
    await archiveWorkspaceWithFeedback(target, dispatch);

    const [title, options] = archivedToast()!;
    expect(title).toBe('Archived "target"');
    expect(options).toEqual(expect.objectContaining({ id: "archived-target" }));
    (options as { action: ToastAction }).action.onClick();
    await settle();
    // The archived row restores; the live one would only be recovered.
    expect(workspaceRestore).toHaveBeenCalledWith({ workspaceId: target.id });
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: target.id, archivedAt: null }));
  });

  it.each([
    { lostReply: false, offer: false }, { lostReply: false, offer: true },
    { lostReply: true, offer: false }, { lostReply: true, offer: true },
  ])("confirms Undo after a finished archive (lost reply $lostReply, setup offer $offer)", async ({ lostReply, offer }) => {
    const setupRestoreId = offer ? "restore" : undefined;
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    if (lostReply) {
      vi.mocked(workspaceRestore).mockRejectedValueOnce(new Error("Request timeout: WORKSPACE_REQUEST"));
      vi.mocked(workspaceGet).mockResolvedValueOnce(target);
      vi.mocked(workspaceSetupInfo).mockResolvedValueOnce({
        state: null, log: "", command: "install", hasCommand: true, truncated: false, setupRestoreId,
      });
    } else vi.mocked(workspaceRestore).mockResolvedValueOnce({ ...restored(), setupRestoreId });
    await archiveWorkspaceWithFeedback(target, dispatch);
    (archivedToast()![1] as { action: ToastAction }).action.onClick();
    await settle();
    expect(toast.success).toHaveBeenCalledOnce();
    const [title, options] = vi.mocked(toast.success).mock.calls[0]!;
    expect(title).toBe('Restored "target"');
    if (offer) {
      expect(options?.description).toBe("Files made by the setup script, such as installed packages, weren't kept.");
      expect(options?.action?.label).toBe("Run setup again");
    } else expect(options).toBeUndefined();
    expect(workspaceRerunSetup).not.toHaveBeenCalled();
  });

  it("offers Undo without a tab and leaves the view where it is for a workspace that was not open", async () => {
    const openWorkspace = vi.fn(() => true);
    registerShellTabsActions({ closeTabsForWorkspace: () => null, showTabNumber: () => false, goBack: () => false, openWorkspace, keepSettings: () => {}, leaveSettings: () => false });
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result(left));
    vi.mocked(workspaceRestore).mockResolvedValueOnce({ ...restored(), workspace: left });
    await archiveWorkspaceWithFeedback(left, dispatch);

    (archivedToast()![1] as { action: ToastAction }).action.onClick();
    await settle();
    expect(workspaceRestore).toHaveBeenCalledWith({ workspaceId: left.id });
    expect(openWorkspace).not.toHaveBeenCalled();
  });

  it("does not flash success before the archive check asks about unsaved files", async () => {
    const pending = deferred<void>();
    vi.mocked(workspaceArchiveCheck).mockReturnValueOnce(pending.promise);
    const flight = archiveWorkspaceWithFeedback(target, dispatch);
    const before = archivedToast();
    pending.reject(new WorkspaceOpError({
      type: "WORKSPACE_ERROR", op: "workspace.get", code: "VALIDATION_FAILED", message: "Archive deferred",
      context: { unsavedSubmodules: ["backend"], archiveLoss: { files: 1, commits: 0, unreadable: 0, unchecked: 0 } },
    }));
    await flight;
    expect(before).toBeUndefined();
    expect(archivedToast()).toBeUndefined();
    expect(toast.info).toHaveBeenCalledOnce();
  });

  it("does not show success when the workspace stays live", async () => {
    vi.mocked(workspaceArchiveCheck).mockRejectedValueOnce(new Error("blocked"));
    await archiveWorkspaceWithFeedback(target, dispatch);
    expect(archivedToast()).toBeUndefined();
    expect(toast.dismiss).toHaveBeenCalledWith("archived-target");
  });

  it("leaves the automatic archive after a merge to its own notice", async () => {
    vi.mocked(workspaceArchive).mockResolvedValueOnce(result());
    await archiveWorkspaceWithFeedback(target, dispatch, { mergedPullRequest: { number: 1, head: "a".repeat(40) } });
    expect(archivedToast()).toBeUndefined();
  });
});

describe("an archive that ends with the workspace live", () => {
  const refusal = (context: ConstructorParameters<typeof WorkspaceOpError>[0]["context"]) => new WorkspaceOpError({
    type: "WORKSPACE_ERROR", op: "workspace.archive", code: "VALIDATION_FAILED", message: "Refused", context,
  });
  const submodules = () => refusal({ unsavedSubmodules: ["lib"] });
  const unpushed = () => refusal({ unpushedHead: "b".repeat(40) });
  const reopenTabs = vi.fn();
  const openWorkspace = vi.fn(() => true);
  const shown = () => selectActiveFolder(useWorkspaceStore.getState());
  const open = (row: Workspace) => dispatch({ type: "OPEN_WORKSPACE", folder: row.path, repoRoot: row.repoRoot, chatId: null });
  /** Archive the target; the engine refuses after `meanwhile`. */
  async function refused(error: unknown, meanwhile: () => void = () => {}) {
    const flight = deferred<ArchiveResult>();
    vi.mocked(workspaceArchive).mockReturnValueOnce(flight.promise);
    const archive = archiveWorkspaceWithFeedback(target, dispatch);
    expect(shown()).toBe(left.path);
    expect(reopenTabs).not.toHaveBeenCalled();
    meanwhile();
    flight.reject(error);
    await archive;
  }
  beforeEach(() => {
    vi.mocked(toast.isShown).mockReturnValue(true);
    registerShellTabsActions({ closeTabsForWorkspace: () => reopenTabs, showTabNumber: () => false, goBack: () => false, openWorkspace, keepSettings: () => {}, leaveSettings: () => false });
  });
  afterEach(() => {
    vi.mocked(toast.isShown).mockReturnValue(false);
    registerShellTabsActions(null);
  });

  it.each([
    ["unsaved work in a submodule is asked about", submodules, "info"],
    ["unpushed commits are asked about", unpushed, "info"],
    ["the archive fails", () => new Error("blocked"), "error"],
  ] as const)("puts its tabs back in front when %s", async (_case, error, kind) => {
    await refused(error());
    expect(visible()).toEqual([left, target, right]);
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(target);
    // The message takes the Archived toast's place instead of lying over it.
    expect(toast[kind]).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ id: "archived-target" }));
    expect(toast.dismiss).not.toHaveBeenCalled();
  });

  it.each([
    ["another workspace", () => open(right)],
    ["Home", () => dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" })],
  ])("puts only its tabs back when the user opened %s meanwhile", async (_case, meanwhile) => {
    await refused(submodules(), meanwhile);
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("counts a chat the app starts in the neighbour as the same view, and one the user picks as another", async () => {
    const chat = (id: string) => ({ id, folder: left.path, title: "Chat" });
    const pick = (chatId: string) => dispatch({ type: "OPEN_WORKSPACE", folder: left.path, repoRoot: left.repoRoot, chatId });
    await refused(submodules(), () => {
      useWorkspaceStore.setState({ chats: [chat("one"), chat("two")] as never });
      pick("one");
    });
    expect(reopenTabs).toHaveBeenLastCalledWith(target);
    reopenTabs.mockClear();
    open(target);
    await refused(submodules(), () => pick("two"));
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(undefined);
  });

  it("leaves the view alone once somebody clicked or typed, also in the neighbour itself", async () => {
    await refused(submodules(), () => { vi.mocked(getInAppInteractionVersion).mockReturnValue(1); });
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(undefined);
    // What came before the archive doesn't count.
    reopenTabs.mockClear();
    open(target);
    await refused(submodules());
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("opens a workspace that had no tab again", async () => {
    registerShellTabsActions({ closeTabsForWorkspace: () => null, showTabNumber: () => false, goBack: () => false, openWorkspace, keepSettings: () => {}, leaveSettings: () => false });
    await refused(submodules());
    expect(openWorkspace).toHaveBeenCalledExactlyOnceWith(target);
  });

  it("asks under its own toast once the Archived toast has left", async () => {
    vi.mocked(toast.isShown).mockReturnValue(false);
    await refused(submodules());
    expect(toast.info).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ id: "archive-question-target" }));
  });

  it("closes its tabs when archived again after an Unarchive while checking", async () => {
    const undo = () => undoArchiveInFlight(target);
    await refused(submodules(), () => {
      undo();
      // The Undo's own open, which this fixture's tabs don't carry out.
      open(target);
      reopenTabs.mockClear();
      void archiveWorkspaceWithFeedback(target, dispatch);
      expect(shown()).toBe(left.path);
      expect(toast).toHaveBeenLastCalledWith('Archived "target"', expect.anything());
      expect(workspaceArchive).toHaveBeenCalledOnce();
    });
    expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(target);
    expect(toast.info).toHaveBeenCalledOnce();
  });

  it("neither asks nor moves the view again after an Undo", async () => {
    await refused(submodules(), () => {
      expect(undoArchiveInFlight(target, { onRestored: res => reopenTabs(res.workspace) })).toBe(true);
      expect(reopenTabs).toHaveBeenCalledExactlyOnceWith(target);
    });
    expect(reopenTabs).toHaveBeenCalledOnce();
    expect(toast.info).not.toHaveBeenCalled();
    expect(visible()).toEqual([left, target, right]);
  });
});

describe("archiving while an agent works", () => {
  type Actions = ReactElement<{ children: ReactElement<{ children: string; onClick(): void }>[] }>;
  let archiveFromSurface!: ReturnType<typeof useArchiveWorkspace>;
  beforeEach(() => {
    renderToStaticMarkup(createElement(() => {
      archiveFromSurface = useArchiveWorkspace();
      return null;
    }));
    useWorkspaceStore.setState({ chats: [{ id: "chat-target", folder: target.path, title: "Chat" }] as never });
    useSessionsStore.setState({ pendingLocalTurns: { "chat-target": "turn-1" } });
  });
  afterEach(() => useSessionsStore.setState({ pendingLocalTurns: {} }));

  it("asks first, and archives only after Stop and archive", async () => {
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    await archiveFromSurface(target);
    expect(workspaceArchive).not.toHaveBeenCalled();
    expect(visible()).toEqual([left, target, right]);
    const [title, options] = vi.mocked(toast.info).mock.lastCall!;
    expect(title).toBe("An agent is still working. Stop it and archive?");
    const buttons = (options as { actions: Actions }).actions.props.children;
    expect(buttons.map((button) => button.props.children)).toEqual(["Cancel", "Stop and archive"]);

    buttons[0]!.props.onClick();
    expect(workspaceArchive).not.toHaveBeenCalled();
    buttons[1]!.props.onClick();
    await vi.waitFor(() => expect(visible()).toEqual([left, right]));
    expect(workspaceArchive).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: target.id }));
  });

  it("archives an idle workspace at once", async () => {
    vi.mocked(workspaceArchive).mockResolvedValue(result(left));
    await archiveFromSurface(left);
    expect(workspaceArchive).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: left.id }));
    expect(toast.info).not.toHaveBeenCalled();
  });

  it("does not ask for the automatic archive after a merge, which waits instead", async () => {
    vi.mocked(workspaceArchive).mockResolvedValue(result());
    await archiveFromSurface(target, { mergedPullRequest: { number: 1, head: "a".repeat(40) } });
    expect(workspaceArchive).toHaveBeenCalledOnce();
    expect(toast.info).not.toHaveBeenCalled();
  });
});
