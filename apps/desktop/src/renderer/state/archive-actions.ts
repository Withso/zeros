// Shared archive / unarchive actions. Archive responds immediately and quietly;
// errors remain actionable and durable state is committed only after success.
// Centralized so the
// sidebar, the PR island, and the Dashboard (cards + Archived column) all behave
// identically — and so the audit's edge cases are handled in ONE place:
//   • Archiving the ACTIVE workspace strands the open chat on a deleted folder
//     (the row leaves the live list, so the active workspace resolves to null —
//     NOT present:false — and the "worktree missing" placeholder never fires).
//     We repoint to the nearest surviving workspace in the painted filter, or
//     the Create page when that filter has no workspace left.
//   • Concurrent restore controls share renderer busy state; the engine also
//     single-flights by id so other windows/devices cannot race `worktree add`.
//   • Restore adapts the path/branch (occupied / checked-out-elsewhere / deleted)
//     and can leave checkpoint conflicts — both are surfaced.

import { forgetSetupFailureAcknowledgement } from "./setup-failure-acknowledgements";
import { projectGroupLookup } from "./project-identity";
import { Button } from "../shared/ui/primitives/button";
import { createElement, Fragment, useCallback, type ReactNode } from "react";
import { unstable_batchedUpdates } from "react-dom";
import { forgetAdoptedWorktree, recordAdoptedWorktree } from "./adopted-worktrees";

import {
  isGitErrorShape,
  isWorkspaceOpStillRunning,
  workspaceArchive, workspaceArchiveCheck,
  workspaceDelete,
  workspaceGet,
  workspaceLifecycleStatus,
  workspaceRestore,
  workspaceRerunSetup,
  workspaceSetupInfo,
  workspaceRecover,
  type RestoreResult,
  type Workspace,
  type WorkspaceLifecycleStatus,
} from "../platform/git";
import { clearChangesFilters } from "../shell/workbench/tabs/changes-filter-store";
import { forgetChangesSnapshots } from "../shell/workbench/tabs/changes-snapshot-cache";
import { forgetFileSearches } from "../shell/file-search/file-search-memory";
import { forgetPrCachesForWorkspace } from "../shell/pr/pr-cache-forget";
import { forgetReviewCachesForFolders } from "../features/code-review/review-cache-forget";
import { leaveWorkspaceDownloads } from "../features/browser/tab-downloads";
import { clearTerminalFolders } from "../shell/terminal/terminal-store";
import { useTerminalPanelLayoutStore } from "../shell/terminal/terminal-panel-layout";
import { useSessionsStore } from "../features/agent/sessions-store";
import { branchDisplayName } from "../shared/lib/branch-name";
import { trackGitOp } from "../platform/observability/analytics/agent-events";
import { plainGitFailure } from "../platform/plain-git-failure";
import { copyToClipboard } from "../shared/lib/clipboard";
import { getInAppInteractionVersion } from "../shared/ui/focus-navigation";
import { toast } from "../shared/ui/primitives/elements";
import { openCreateSection } from "../shell/dispatcher/create-section";
import { closeShellTabsForWorkspace, openShellWorkspace, type ReopenTabs } from "../shell/shell-tabs-actions";
import { clearChatPaneFolders, moveChatPaneFolder } from "./chat-panes-store";
import { forgetDesignWorkspaceView } from "../features/design-workspace/state/design-workspace-ui";
import { forgetDesignLayerDisclosure } from "../features/design-workspace/state/design-layer-disclosure";
import { forgetDesignCards } from "../features/design-workspace/state/design-cards";
import { forgetDesignRuntimeWorkspace } from "../features/design-workspace/state/design-runtime-store";
import { forgetDesignFramePreviews } from "../features/design-workspace/state/use-design-frame-previews";
import { forgetDesignReviewCache } from "./read-caches";
import { forgetDesignWorkspaceBootSnapshot } from "../features/design-workspace/state/design-workspace-boot-cache";
import { isLocalMainWorkspace } from "./local-main-workspace";
import { loadProjects, type Project } from "./projects-store";
import {
  beginWorkspaceArchive,
  clearWorkspaceArchiving,
  isWorkspaceArchiving,
  markWorkspaceArchiving,
  revertWorkspaceArchivePresentation,
  usePendingWorkspacesStore,
} from "./pending-workspaces";
import { parseCloudWorkspaceKey } from "../platform/bridge/cloud-workspace-key";
import { openRemoteWorkspace, readRemoteWorkspace } from "../features/remote-hosts/open-remote-workspace";
import { workingThere } from "../features/remote-hosts/remote-chat-words";
import { ArchiveLossSchema, type ArchiveLoss, type RemoteArchiveQuestion } from "@zeros/protocol/remote-archive";
import { archiveRemoteWorkspace, ownRemoteAgentWorks, RemoteArchiveAsks, RemoteArchiveOpen, RemoteArchiveUnchecked, restoreRemoteWorkspace } from "./remote-archive";
import { isRemoteDestinationValue } from "./remote-destination";
import { openRemoteWorkspaceKeys } from "./remote-workspace-catalog";
import {
  cloudWorkspaceLifecycleTask,
  getCloudWorkspaceDocuments,
  isCloudWorkspaceArchiveUndone,
  manageCloudWorkspace,
} from "./cloud-workspace-catalog";
import {
  commitWorkspaceArchived,
  commitWorkspaceDeleted,
  commitWorkspaceRestored,
  commitReconnectedRepository,
  notifyWorkspacesChanged,
  peekArchivedWorkspaces,
  peekLiveWorkspaceUnion,
  peekWorkspacesFor,
} from "./use-projects";
import {
  selectActiveFolder,
  selectChatToRestoreForFolder,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "./store";
import {
  findProjectForFolder,
  folderIsOwnedByWorkspace,
  folderIsWithinRoot,
} from "./workspace-resolution";
import { getActiveOrganizationSnapshot, getActiveOrganizationIdSnapshot, getTeamStoreState } from "../features/team/team-store";
import { filterRowsForOrganization, filterProjectsForOrganization, localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { buildSidebarSections, rowsShownForPlacements, sidebarNeighborAfterRemoval, sidebarWorkspaceListFilter, withoutHiddenSections } from "../shell/sidebar-workspace-model";
import { sidebarGroupingId, sidebarProjectionArgs } from "../shell/sidebar-projection";
import { filterSidebarWorkspaces, type SidebarWorkspaceSignal } from "../shell/sidebar-view-model";
import { firstStatusNote } from "./status-note";
import { listedStatusNoteOf } from "../features/agent/chat-status-note";
import { agentSignalOfChats, readSidebarWorkspaceSignals, sidebarChatIdsByWorkspace } from "../shell/use-sidebar-workspace-signals";
import { cloudWorkspaceAsleep, cloudWorkspaceIsError } from "../shell/sidebar-cloud-mark";
import { cloudLiveTurnOf } from "../shell/sidebar-cloud-live";
import { getPrIslandKind } from "../shell/pr/pr-island-state-store";
import { pullRequestTarget } from "./workspace-repositories";
import { draftChatIdsByWorkspace } from "./composer-draft-presence";
import { setupFailureAcknowledged, setupFailureShown } from "./setup-failure-acknowledgements";
import { sidebarWorkspaceActivity } from "../shell/sidebar-workspace-activity";
import { myUserId, sharingOrganization } from "../platform/team-sharing-state";
import { sidebarSectionLookup } from "./cloud-workspace-creators";
import { pinnedWorkspaceIds } from "./pinned-workspaces";
import { shownSections } from "./sidebar-section-actions";
import { sectionLayout } from "./sidebar-section-layout";
import { ownSections } from "./sidebar-sections";
import { getSidebarListPreferences, sidebarHiddenPlacements, sidebarRepositoryFilterOwner, sidebarRepositoryIds } from "./sidebar-list-preferences";
import {
  dedupePendingCreates,
  selectLiveVisible,
} from "./live-workspace-selectors";
import { forgetWorkspaceVisibility } from "../features/dashboard/workspace-visibility";

const WORKSPACE_FAILURE_FALLBACK = "Refresh the workspace list, then try again.";

/** In Cloud or on another computer, where advice about this Mac doesn't help. */
const isElsewhere = ({ placement }: Workspace) => placement === "cloud" || placement === "remote";

/** A restore or unarchive failure in plain words: the engine's remediation or
 * a known Git failure's next step, with the raw text (which can name ids and
 * paths) in the log and in what the toast's Copy icon copies. */
function toastWorkspaceFailure(title: string, err: unknown, workspace: Workspace): void {
  const failure = plainGitFailure(err, WORKSPACE_FAILURE_FALLBACK, { cloud: isElsewhere(workspace) });
  console.warn(`[workspaces] ${title}: ${failure.detail}`);
  toast.error(title, {
    description: failure.summary,
    details: failure.detail,
  });
}

export function finishRepositoryRepair(original: Workspace, result: import("../platform/git").ReconnectedRepository): void {
  const from = original.repoRoot;
  const to = result.project.repoRoot;
  unstable_batchedUpdates(() => {
    moveChatPaneFolder(from, to, from);
    useWorkspaceStore.getState().dispatch({
      type: "MOVE_WORKSPACE_UI_STATE", fromFolder: from, toFolder: to, repoRoot: from,
    });
    commitReconnectedRepository(original, result);
  });
  toast.success(result.count === 1 ? "1 workspace works again" : `${result.count} workspaces work again`);
}

type Dispatch = ReturnType<typeof useWorkspaceDispatch>;

/** folderIsOwnedByWorkspace with the saved project list: a separately
 * registered nested repository must not be repointed or scrubbed with the
 * outer worktree. */
export function workspaceOwnsFolder(
  workspace: Workspace,
  folder: string,
  projects: Project[] = loadProjects(),
): boolean {
  return folderIsOwnedByWorkspace(workspace, folder, projects);
}

/** Where should the view land after `leaving` goes away (archive / delete)?
 * Project the cached cross-repository union through the currently persisted
 * sidebar grouping, repository filter and sort, then choose the nearest
 * surviving row before it (or after it). Null means that filter is empty and Create owns the
 * next workspace-route frame. No engine round-trip or later repair effect. */
function pickRepointTarget(leaving: Workspace): {
  folder: string;
  repoRoot: string;
  validationPending: boolean;
} | null {
  const state = useWorkspaceStore.getState();
  const activeOrganization = getActiveOrganizationSnapshot();
  const organizationId = getActiveOrganizationIdSnapshot();
  const projects = filterProjectsForOrganization(loadProjects(), activeOrganization, organizationId);
  const confirmed = filterRowsForOrganization(
    peekLiveWorkspaceUnion(),
    activeOrganization,
  );
  const cached = [...selectLiveVisible(
    confirmed,
    usePendingWorkspacesStore.getState().archiveIntents,
  )];
  const seenIds = new Set(cached.map((workspace) => workspace.id));
  if (!seenIds.has(leaving.id)) cached.push({ ...leaving, archivedAt: null, present: true });
  // Exclude rows whose confirmed mutation is pending — a burst-archive must
  // never repoint onto a workspace that is itself on its way out.
  const archivingIds = usePendingWorkspacesStore.getState().archivingIds;
  // A pending create is already a visible/openable tab with an exact prepared
  // path. Do not jump to Create merely because its engine Workspace row has not
  // landed yet; use the same left-then-right ordering contract as confirmed
  // rows. Deduping against the cache drops a stale optimistic row whose real
  // workspace arrived during the archive continuation.
  const pending = dedupePendingCreates(
    filterRowsForOrganization(
      usePendingWorkspacesStore.getState().creates,
      activeOrganization,
    ),
    confirmed,
  );
  const filterOwner = sidebarRepositoryFilterOwner(getTeamStoreState().me?.user.id, organizationId);
  const hidden = localWorkShowsEverywhere() ? sidebarHiddenPlacements(filterOwner) : [];
  const filter = sidebarWorkspaceListFilter(state.workspaceListFilter);
  const preferences = getSidebarListPreferences();
  const view = preferences.view;
  // Removal lands only where the sidebar lists rows: its View filters, its
  // sections and its grouping's order and hidden groups, from the same
  // projection it renders.
  // The departing row stays as the anchor even when the filters drop it.
  const chatIds = sidebarChatIdsByWorkspace(state.chats, cached);
  const activityIds = sidebarChatIdsByWorkspace(state.chats, cached, { includeClosedSideChats: true });
  const lookup = readSidebarWorkspaceSignals(activityIds, chatIds, draftChatIdsByWorkspace(state.chats, cached));
  const signalOf = (workspace: Workspace): SidebarWorkspaceSignal => {
    const signal = lookup(workspace.id), note = firstStatusNote([signal.note, listedStatusNoteOf(workspace.path)].filter(one => !!one));
    return {
      ...signal,
      setupFailed: setupFailureShown(workspace, setupFailureAcknowledged(workspace.id)),
      cloudError: cloudWorkspaceIsError(workspace.path),
      ...(note ? { note } : {}),
    };
  };
  const islandOf = (workspace: Workspace) => getPrIslandKind(pullRequestTarget(workspace), workspace.prNumber);
  const activeAtByWorkspaceId = sidebarWorkspaceActivity(cached, state.chats, state.workspaceActivityByFolder);
  const { owner: sectionOwner } = shownSections();
  const layout = sectionLayout(sectionOwner), own = layout.off ? [] : ownSections(sectionOwner);
  const shown = filterSidebarWorkspaces(rowsShownForPlacements(cached, hidden), view, signalOf, undefined, islandOf);
  const listed = shown.some((workspace) => workspace.id === leaving.id) ? shown : [...shown, leaving];
  const sections = buildSidebarSections({
    sectionOf: sidebarSectionLookup(getCloudWorkspaceDocuments(), myUserId(), pinnedWorkspaceIds(), own),
    ownSections: own,
    sectionOrder: layout.order,
    sharing: sharingOrganization(organizationId),
    filter,
    sort: preferences.sort,
    ...sidebarProjectionArgs({
      view,
      sort: preferences.sort,
      groupingId: sidebarGroupingId(view, filter),
      projects,
      unifiedPlacements: localWorkShowsEverywhere(),
      signalOf,
      activeAt: (workspace) => activeAtByWorkspaceId.get(workspace.id),
      ownerOf: () => null,
      islandOf,
      keepWorkspaceId: leaving.id,
    }),
    repositoryIds: sidebarRepositoryIds(filterOwner),
    workspaces: listed,
    pending: rowsShownForPlacements(pending, hidden),
    ...(localWorkShowsEverywhere() ? { projectGroupOf: projectGroupLookup(projects) } : {}),
    projects,
    activity: { activeAtByWorkspaceId },
  });
  const next = sidebarNeighborAfterRemoval(withoutHiddenSections(sections, layout.hidden, leaving.id).flatMap(section => section.entries), leaving, archivingIds);
  if (next?.kind === "pending" && next.pending.path) {
    return {
      folder: next.pending.path,
      repoRoot: next.project.repoRoot,
      validationPending: true,
    };
  }
  // A visible permanent-delete row may still own the only surviving surface.
  // Archive intents were excluded above and can never become a destination.
  return next?.kind === "workspace"
    ? {
        folder: next.workspace.path,
        repoRoot: next.workspace.repoRoot,
        validationPending: peekWorkspacesFor(next.workspace.repoSlug) === undefined,
      }
    : null;
}

/** Detach renderer runtime slots once removal is authoritatively confirmed.
 * The engine remains authoritative for stopping processes across windows/devices;
 * this local half prevents stale "ready" agent slots and terminal tabs from
 * surviving a successful archive/delete.
 * Chat metadata, transcript ids, drafts, and pane layouts are retained so a
 * later restore resumes with full fidelity. */
function detachWorkspaceRuntimeState(
  workspace: Workspace,
  dispatch: Dispatch,
): void {
  const projects = loadProjects();
  const state = useWorkspaceStore.getState();
  const sessions = useSessionsStore.getState();
  for (const chat of state.chats) {
    if (!workspaceOwnsFolder(workspace, chat.folder, projects)) continue;
    sessions.detachSession(chat.id);
    if (state.pendingAutoSend[chat.id] !== undefined) {
      dispatch({ type: "CONSUME_AUTO_SEND", chatId: chat.id });
    }
  }
  clearTerminalFolders([workspace.path], (folder) =>
    workspaceOwnsFolder(workspace, folder, projects),
  );
  forgetDesignRuntimeWorkspace(workspace.id);
  // Its frame pictures go from memory and disk; a restore renders them again.
  forgetDesignFramePreviews([workspace.id]);
  forgetDesignReviewCache(workspace.id);
  // Layer disclosure names runtime nodes that just went away with the frames.
  forgetDesignLayerDisclosure(workspace.id);
  forgetDesignCards(workspace.id);
}

/** If we just archived/deleted the workspace whose chat is the active target,
 *  its worktree is going away — repoint the active selection to the neighbor
 *  painted by the sidebar's current grouping, repository filter and sort so the
 *  (possibly
 *  hidden) open chat isn't stranded on a deleted folder. Lands on a REAL chat at the target when one
 *  exists (last-viewed, else most-recent) — a null selection renders a dead
 *  Conversation pane. When the target has no live chat, pin the scope; the tab strip's
 *  selection keeper auto-spawns a default chat.
 *
 *  `preservePage: true` is essential: archiving is also driven from full-window
 *  Home pages (the Dashboard cards + Repo hub rows), where the archived
 *  workspace can still be the active target even though the workspace view isn't
 *  showing. A plain OPEN_WORKSPACE would force `activePage: "workspace"` and yank
 *  the user off the Dashboard; preserving the page fixes the underlying target
 *  while leaving them where they are. From the workspace view (top-bar tab / PR
 *  island) `activePage` is already "workspace", so preserving it is a no-op
 *  there — the repoint still happens. */
function repointViewIfActive(workspace: Workspace, dispatch: Dispatch): void {
  const state = useWorkspaceStore.getState();
  const activeFolder = selectActiveFolder(state);
  if (
    !activeFolder ||
    !workspaceOwnsFolder(workspace, activeFolder, loadProjects())
  )
    return;
  const target = pickRepointTarget(workspace);
  if (!target) {
    if (state.activePage === "workspace") {
      const project = findProjectForFolder(workspace.repoRoot, loadProjects());
      openCreateSection();
      dispatch({
        type: "OPEN_CREATE_PAGE",
        projectId: project?.id ?? null,
        clearWorkspaceTarget: true,
      });
    } else {
      // Dashboard/repository archive actions must not yank the visible Home
      // page. Clear only the now-invalid dormant workspace target.
      dispatch({ type: "CLEAR_WORKSPACE_TARGET" });
    }
    return;
  }
  const restoreId = selectChatToRestoreForFolder(state, target.folder);
  dispatch({
    type: "OPEN_WORKSPACE",
    folder: target.folder,
    repoRoot: target.repoRoot,
    chatId: restoreId,
    preservePage: true,
    validationPending: target.validationPending,
  });
}

/** Apply the renderer half of an already-confirmed deletion. The row and active
 * destination remain intact while the request runs; only this confirmed commit
 * detaches runtime state, publishes the fallback route, and removes membership.
 * Deliberately idempotent because success can arrive through the original
 * response, a timeout observer, or a concurrent WORKSPACE_NOT_FOUND response. */
function commitConfirmedDeletion(
  workspace: Workspace,
  dispatch: Dispatch,
): void {
  const projects = loadProjects();
  unstable_batchedUpdates(() => {
    forgetWorkspaceVisibility(workspace.id);
    repointViewIfActive(workspace, dispatch);
    // Choose from the same activity ordering the user saw before detaching the
    // departing agent sessions (detaching first could silently reorder it).
    detachWorkspaceRuntimeState(workspace, dispatch);
    commitWorkspaceDeleted(workspace);
    forgetAdoptedWorktree(workspace.path);
    clearWorkspaceArchiving(workspace.id);
  });
  clearChangesFilters([workspace.id]);
  forgetChangesSnapshots([workspace.id]);
  // PR-scoped caches (island batches, published kinds, persisted last states,
  // stability masks, Review snapshots, PR-sync probes) are keyed by this id
  // and can never be read again after a permanent deletion — purge them with
  // the Changes snapshots. Archive intentionally does NOT purge: restore
  // reuses the id, and the retained caches repaint the restored PR instantly.
  forgetPrCachesForWorkspace(workspace.id);
  forgetReviewCachesForFolders((folder) =>
    workspaceOwnsFolder(workspace, folder, projects),
  );
  forgetFileSearches((folder) => folder === workspace.path);
  forgetDesignWorkspaceBootSnapshot(workspace.id);
  forgetDesignWorkspaceView(workspace.id);
  const project = findProjectForFolder(workspace.repoRoot, projects);
  useTerminalPanelLayoutStore.getState().clearFolders((folder) =>
    workspaceOwnsFolder(workspace, folder, projects),
  );
  clearChatPaneFolders([workspace.path], project?.id);
  dispatch({
    type: "REMOVE_WORKSPACE_UI_STATE",
    folder: workspace.path,
    repoRoot: workspace.repoRoot,
  });
  notifyWorkspacesChanged(workspace.repoSlug);
}

/** A request timeout is not a deletion outcome. Follow the exact row and the
 * engine-owned lifecycle flight until the row is gone or the operation has
 * definitively stopped; never clear busy state merely because a minute passed. */
function watchTimedOutWorkspaceDeletion(
  workspace: Workspace,
  dispatch: Dispatch,
): void {
  let settled = false;
  let timer: number | null = null;
  const schedule = () => {
    if (settled) return;
    timer = window.setTimeout(() => void check(), 3_000);
  };
  const finishDeleted = () => {
    if (settled) return;
    settled = true;
    if (timer !== null) window.clearTimeout(timer);
    commitConfirmedDeletion(workspace, dispatch);
    toast.success("Workspace deleted");
  };
  const fail = (description: string) => {
    if (settled) return;
    settled = true;
    if (timer !== null) window.clearTimeout(timer);
    clearWorkspaceArchiving(workspace.id);
    notifyWorkspacesChanged(workspace.repoSlug);
    toast.error("Couldn't finish deleting workspace", { description });
  };
  const readExact = async (): Promise<Workspace | null | undefined> => {
    try {
      return await workspaceGet(workspace.id);
    } catch (error) {
      if (isGitErrorShape(error) && error.code === "WORKSPACE_NOT_FOUND") {
        return null;
      }
      return undefined;
    }
  };
  const check = async () => {
    if (settled) return;
    const current = await readExact();
    if (current === null) {
      finishDeleted();
      return;
    }
    if (current === undefined) {
      schedule();
      return;
    }
    let status: WorkspaceLifecycleStatus;
    try {
      status = await workspaceLifecycleStatus(workspace.id);
    } catch {
      schedule();
      return;
    }
    if (status.active) {
      schedule();
      return;
    }
    // Close the read/status race: the row can disappear after the first read but
    // before the flight's finally block clears `active`.
    const latest = await readExact();
    if (latest === null) {
      finishDeleted();
      return;
    }
    if (latest === undefined) {
      schedule();
      return;
    }
    fail(
      status.operation === "delete"
        ? "Deletion stopped in a recoverable phase. Restart Zeros to finish recovery."
        : "The engine stopped before deleting the workspace. It remains unchanged; try again.",
    );
  };
  void check();
}

/** Permanently delete a workspace: drop its engine row + worktree folder (the
 *  branch is kept, `includeBranch:false`), scrub every renderer surface keyed on
 *  it (Changes filters/snapshots, terminals, chat panes, per-workspace UI
 *  state), and — when it was the active view — repoint to the project's Local
 *  main so the open chat isn't stranded. Renderer state is scrubbed only after
 *  an authoritative success or WORKSPACE_NOT_FOUND result. */
export async function deleteWorkspacePermanently(
  workspace: Workspace,
  dispatch: Dispatch,
  options: { missingOnly?: boolean } = {},
): Promise<"deleted" | "pending" | { error: string }> {
  if (isLocalMainWorkspace(workspace)) return { error: "The main workspace cannot be deleted." };
  // Keep the row and active surface in place, visibly busy, until the engine
  // confirms deletion. A concrete failure then has nothing to visually restore.
  markWorkspaceArchiving(workspace.id);
  try {
    await workspaceDelete({ workspaceId: workspace.id, includeBranch: false, ...options });
  } catch (err) {
    // "Already gone" (row deleted concurrently) is the desired end state → fall
    // through and scrub idempotently. Any other concrete engine error keeps the
    // row and renderer state intact.
    if (isWorkspaceOpStillRunning(err)) {
      toast.info("Deletion is taking longer than usual", {
        description: "It's still being deleted safely in the background.",
      });
      watchTimedOutWorkspaceDeletion(workspace, dispatch);
      return "pending";
    }
    if (!(isGitErrorShape(err) && err.code === "WORKSPACE_NOT_FOUND")) {
      clearWorkspaceArchiving(workspace.id);
      notifyWorkspacesChanged(workspace.repoSlug);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }
  // Success (or already-gone): safe to repoint off it + scrub renderer state.
  commitConfirmedDeletion(workspace, dispatch);
  return "deleted";
}

/** Archiving a worktree whose folder is gone from disk is refused (engine
 *  WORKTREE_MISSING; see archiveWorkspace): checkpointing/removing a missing folder
 *  is a no-op and a later restore would fabricate a phantom worktree with the
 *  same name — the "unarchive made a new worktree" bug. Surface that as a
 *  persistent recovery guidance without deleting its durable owner. */
function showCorruptedWorkspaceToast(workspace: Workspace): void {
  // Match the tab's label (strip the branch-name prefix).
  const label = branchDisplayName(workspace.branch);
  toast.error("The workspace folder is missing", {
    description: `${label}: restore the folder to its original path, or open the workspace to recover its saved state. Chats and history are kept.`,
    // Persist until acted on — this is a decision, not a status blip.
    duration: Infinity,
    // One slot per workspace: repeated archive clicks replace rather than
    // stack identical infinite toasts.
    id: `archive-corrupt-${workspace.id}`,
  });
}

interface ArchiveFeedbackOptions {
  keepBranch?: boolean;
  onDeferred?: () => void;
  confirmedUnpushedHead?: string;
  confirmedSubmodules?: string[];
  confirmedLoss?: ArchiveLoss;
  allowUnchecked?: boolean;
  /** What another computer asked, and the person said yes to. */
  confirmed?: string[];
  mergedPullRequest?: { number: number; head: string };
  label?: string;
  /** Runs in the same React batch that moves the confirmed row into Archived. */
  onArchived?: (workspace: Workspace) => void;
}

function commitConfirmedArchive(
  original: Workspace,
  archived: Workspace,
  dispatch: Dispatch,
  opts?: ArchiveFeedbackOptions,
  /** False when the Archive click already moved the view: a workspace open
   *  now was opened again as history, on purpose, and stays open. */
  repoint = true,
): void {
  trackGitOp({ op: "workspace_archive", outcome: "ok" });
  const projects = loadProjects();
  // Cascade an explicit archive. Each child needs its own eligibility check for automatic archive.
  for (const child of peekLiveWorkspaceUnion()) {
    if (!opts?.mergedPullRequest && child.parentWorkspaceId === original.id && !child.archivedAt) {
      void archiveWorkspaceWithFeedback(child, dispatch);
    }
  }
  unstable_batchedUpdates(() => {
    // Resolve the destination while the live cache still contains `original`;
    // commitWorkspaceArchived removes it synchronously. React batching prevents
    // that ordering from producing an intermediate visual frame.
    if (repoint) repointViewIfActive(original, dispatch);
    // Preserve the visible pre-detach activity order for the left-neighbor
    // decision; the whole renderer transition remains one React batch.
    detachWorkspaceRuntimeState(original, dispatch);
    commitWorkspaceArchived(archived);
    leaveWorkspaceDownloads((folder) => workspaceOwnsFolder(original, folder, projects));
    archivedRowsForUndo.set(original.id, archived);
    clearWorkspaceArchiving(original.id);
    opts?.onArchived?.(archived);
  });
  notifyWorkspacesChanged(original.repoSlug);
}

/** Follow a timed-out archive through exact engine state. Keep the local intent
 * hidden while the operation is active or unreachable. A concrete failure
 * reveals the latest confirmed live row without changing the current route. */
function watchTimedOutWorkspaceArchive(
  workspace: Workspace,
  dispatch: Dispatch,
): void {
  let settled = false;
  let timer: number | null = null;
  const schedule = () => {
    if (settled) return;
    timer = window.setTimeout(() => void check(), 3_000);
  };
  const fail = (description: string) => {
    if (settled) return;
    settled = true;
    if (timer !== null) window.clearTimeout(timer);
    settleArchiveLive(workspace, {
      title: "Couldn't finish archiving workspace",
      description,
      error: new Error(description),
    });
  };
  const readExact = async (): Promise<Workspace | null | undefined> => {
    try {
      return await workspaceGet(workspace.id);
    } catch (error) {
      if (isGitErrorShape(error) && error.code === "WORKSPACE_NOT_FOUND") {
        return null;
      }
      return undefined;
    }
  };
  const accept = (current: Workspace): boolean => {
    if (current.archivedAt == null) return false;
    settled = true;
    if (timer !== null) window.clearTimeout(timer);
    settleArchived(workspace, current);
    return true;
  };
  const check = async () => {
    if (settled) return;
    const current = await readExact();
    if (current === null) {
      settled = true;
      archiveFlights.delete(workspace.id);
      commitConfirmedDeletion(workspace, dispatch);
      return;
    }
    if (current === undefined) {
      schedule();
      return;
    }
    if (accept(current)) return;
    let status: WorkspaceLifecycleStatus;
    try {
      status = await workspaceLifecycleStatus(workspace.id);
    } catch {
      schedule();
      return;
    }
    if (status.active) {
      schedule();
      return;
    }
    // Close the row/status race before declaring a stopped operation.
    const latest = await readExact();
    if (latest === null) {
      settled = true;
      archiveFlights.delete(workspace.id);
      commitConfirmedDeletion(workspace, dispatch);
      return;
    }
    if (latest === undefined) {
      schedule();
      return;
    }
    if (accept(latest)) return;
    fail(
      status.operation === "archive"
        ? "Archiving stopped in a recoverable phase. Restart Zeros to finish recovery."
        : "The engine stopped before archiving the workspace. It remains live; try again.",
    );
  };
  void check();
}

/** One archive per workspace and what the user last asked of it. Archive and
 * Unarchive show at once; the operation catches up, and when it settles the
 * other way from `desired` the opposite operation follows. */
interface ArchiveFlight {
  desired: "archived" | "live";
  /** The operation in flight: the archive, or the restore that undoes it. */
  phase: "archive" | "restore";
  dispatch: Dispatch;
  opts?: ArchiveFeedbackOptions;
  restoreOpts?: RestoreFeedbackOptions;
  /** A cloud Unarchive sent while the archive was still stopping the machine. */
  cloudUndone?: boolean;
  /** Puts back what the click closed, for an archive that ends with the
   * workspace live. An Undo puts it back itself, and drops this. */
  putBack?: (workspace: Workspace) => void;
}
const archiveFlights = new Map<string, ArchiveFlight>();

/** The sidebar's Archived and the opened workspace show it archived from the
 * click; the engine checkpoints, removes the worktree and keeps the branch +
 * lifecycle status in the background. A cloud workspace stops and is marked
 * archived. Never called for the synthetic Local main. */
export async function archiveWorkspaceWithFeedback(
  workspace: Workspace,
  dispatch: Dispatch,
  opts?: ArchiveFeedbackOptions,
): Promise<void> {
  if (isLocalMainWorkspace(workspace)) return; // defensive — UI hides it anyway
  const running = archiveFlights.get(workspace.id);
  if (running ? running.desired === "archived" : isWorkspaceArchiving(workspace.id)) return;
  const flight: ArchiveFlight = running ?? { desired: "archived", phase: "archive", dispatch };
  // On another computer an Unarchive says that it is over only at its end.
  if (running && workspace.placement === "remote") running.restoreOpts?.onSettled?.();
  Object.assign(flight, { desired: "archived", dispatch, opts });
  archiveFlights.set(workspace.id, flight);
  const present = opts?.mergedPullRequest ? undefined : () => {
    const wasOpen = workspaceIsOpen(workspace);
    const reopenTabs = closeShellTabsForWorkspace(workspace.path);
    showArchivedToast(workspace, reopenTabs, wasOpen);
    leaveArchiving(workspace, flight, reopenTabs, wasOpen);
  };
  // A running Unarchive already owns the operation.
  if (running) present?.();
  else await runArchive(workspace, dispatch, present);
}

/** The click publishes its complete destination before yielding to I/O. Keep
 * confirmed rows, runtime state, and drafts until the operation finishes. */
function leaveArchiving(workspace: Workspace, flight: ArchiveFlight, reopenTabs: ReopenTabs | null, wasOpen: boolean): void {
  unstable_batchedUpdates(() => {
    beginWorkspaceArchive(workspace.id, workspace);
    repointViewIfActive(workspace, flight.dispatch);
  });
  const landed = viewOnScreen(), input = getInAppInteractionVersion();
  // Opening a workspace hands its composer the keyboard, so never under somebody's hands: any click or key since
  // means that they went on, also in the neighbour itself.
  flight.putBack = (live) => putArchivedBack(live, reopenTabs,
    wasOpen && input === getInAppInteractionVersion() && sameView(landed, viewOnScreen()));
}

/** Reopen the tabs an archive closed, and with `show` the workspace too. */
function putArchivedBack(workspace: Workspace, reopenTabs: ReopenTabs | null, show: boolean): void {
  // The window let go of another computer's when that one said it was gone.
  if (workspace.placement === "remote" && (reopenTabs || show) && !openRemoteWorkspaceKeys().includes(workspace.path)) {
    void readRemoteWorkspace(workspace.path).then((there) => { if (there) putArchivedBack(workspace, reopenTabs, show); });
    return;
  }
  if (reopenTabs) reopenTabs(show ? workspace : undefined);
  else if (show) openShellWorkspace(workspace);
}

function viewOnScreen() {
  const state = useWorkspaceStore.getState();
  return {
    place: JSON.stringify([
      getActiveOrganizationIdSnapshot(), state.activePage, selectActiveFolder(state),
      state.activeRepoId, state.createWorkspaceProjectId,
    ]),
    chatId: state.activeChatId,
  };
}

/** Whether the user stayed where the archive left them. A workspace without a
 * chat gets one by itself; any other chat is one the user opened. */
function sameView(landed: ReturnType<typeof viewOnScreen>, now: ReturnType<typeof viewOnScreen>): boolean {
  return landed.place === now.place && (landed.chatId === null || landed.chatId === now.chatId);
}

/** The newest confirmed archived row per workspace: the Archived toast's Undo
 * restores that row once the archive has landed. */
const archivedRowsForUndo = new Map<string, Workspace>();

const archivedToastId = (workspaceId: string) => `archived-${workspaceId}`;

/** Every manual archive says so, with Undo. Its tabs close at once; Undo puts
 * them back and, when it was the open workspace, opens it again. */
function showArchivedToast(workspace: Workspace, reopenTabs: ReopenTabs | null, wasOpen: boolean): void {
  const label = workspaceDisplayLabel(workspace);
  toast(`Archived "${label}"`, {
    id: archivedToastId(workspace.id),
    action: {
      label: "Undo",
      onClick: () => {
        void restoreWorkspaceWithFeedback(archivedRowsForUndo.get(workspace.id) ?? workspace, {
          label,
          onRestored: (result) => putArchivedBack(result.workspace, reopenTabs, wasOpen),
        });
      },
    },
  });
}

/** What an archive that ended live says takes the Archived toast's place, so
 * the two never lie over each other. */
function shownArchivedToastId(workspaceId: string): string | undefined {
  const id = archivedToastId(workspaceId);
  return toast.isShown(id) ? id : undefined;
}

const questions = new Map<string, (replacing?: boolean) => void>();

/** Ask before archiving again, unless the user has undone the archive. */
function askToArchive(
  workspace: Workspace,
  title: string,
  description: string | undefined,
  actions: (again: (opts: ArchiveFeedbackOptions) => void, cancel: () => void) => ReactNode,
): void {
  const flight = archiveFlights.get(workspace.id);
  const undone = flight?.desired === "live";
  const shared = undone ? undefined : shownArchivedToastId(workspace.id);
  settleArchiveLive(workspace, null, shared);
  if (undone) return;
  const id = shared ?? `archive-question-${workspace.id}`;
  const dismiss = (replacing = false) => {
    if (questions.get(workspace.id) !== dismiss) return;
    questions.delete(workspace.id);
    if (!shared || !replacing) toast.dismiss(id);
  };
  questions.set(workspace.id, dismiss);
  toast.info(title, {
    id, description, duration: Infinity,
    onDismiss: () => { if (questions.get(workspace.id) === dismiss) questions.delete(workspace.id); },
    actions: actions((opts) => {
      if (questions.get(workspace.id) !== dismiss) return;
      dismiss(true);
      void archiveWorkspaceWithFeedback(workspace, flight?.dispatch ?? useWorkspaceStore.getState().dispatch, { ...flight?.opts, ...opts });
    }, () => dismiss()),
  });
}

function askAboutLoss(workspace: Workspace, first: string | undefined, more: number, yes: ArchiveFeedbackOptions, loss?: ArchiveLoss): void {
  const { files = 0, commits = 0, unreadable = 0, unchecked = 0 } = loss ?? {};
  const folders = more + 1 - unreadable;
  const name = folders > 1 ? `${folders} folders` : first;
  const count = (n: number, noun: string) => n ? `${n} ${noun}${n === 1 ? "" : "s"}` : "";
  let title = "Archive without checking for unsaved work?";
  let description;
  if (first && !folders) {
    title = `Archive without ${more ? count(unreadable, "file") : first}?`;
    description = more ? "Zeros can’t read these files." : "Zeros can’t read this file.";
  } else if (first) {
    title = unchecked ? `Archive without checking ${name}?` : `Archive with unsaved work in ${name}?`;
    const what = [count(files + unreadable, "file"), count(commits, "commit")].filter(Boolean).join(" and ");
    if (what) description = `${what} would be lost.`;
    else if (unchecked) description = `Unsaved work in ${more ? "them" : "it"} could be lost.`;
  }
  askToArchive(workspace, title, description,
    (again) => createElement(Button, { variant: "primary", onClick: () => again(yes) }, "Archive anyway"));
}

function askAboutBranch(workspace: Workspace, kept: string, yes: ArchiveFeedbackOptions): void {
  askToArchive(
    workspace,
    "Archive workspace with unpushed commits?",
    `"${workspaceDisplayLabel(workspace)}" has unpushed commits. ${kept}`,
    (again) => createElement(Fragment, null,
      createElement(Button, { variant: "secondary", onClick: () => again({ ...yes, keepBranch: true }) }, "Archive and keep branch"),
      createElement(Button, { variant: "primary", onClick: () => again({ ...yes, keepBranch: false }) }, "Archive and delete branch")),
  );
}

/** A computer takes a yes by the name of its question, and forgets none of them until the workspace is archived. */
function askAsThatComputer(workspace: Workspace, question: RemoteArchiveQuestion, before: readonly string[] = []): void {
  const yes = { confirmed: [...before, question.confirm].slice(-MOST_CONFIRMED) };
  if (question.kind === "submodules") askAboutLoss(workspace, question.names[0]!, question.names.length - 1 + question.more, yes, question.loss);
  else if (question.kind === "unpushed") askAboutBranch(workspace, "The archive keeps a recovery snapshot on that computer.", yes);
  else askToArchive(workspace, `${workingThere(question.people)} Archive anyway?`, `Archiving "${workspaceDisplayLabel(workspace)}" ends that work.`,
    (again, cancel) => createElement(Fragment, null,
      createElement(Button, { variant: "secondary", onClick: cancel }, "Cancel"),
      createElement(Button, { variant: "primary", onClick: () => again(yes) }, "Archive")));
}
const MOST_CONFIRMED = 8;

/** Unarchive a workspace from a notification and open it. */
export function unarchiveAndOpenWorkspace(workspace: Workspace): void {
  void restoreWorkspaceWithFeedback(archivedRowsForUndo.get(workspace.id) ?? workspace, {
    label: workspaceDisplayLabel(workspace),
    onRestored: (result) => workspace.placement === "remote" ? void openRemoteWorkspace(workspace.path) : openShellWorkspace(result.workspace),
  });
}

function workspaceIsOpen(workspace: Workspace): boolean {
  const state = useWorkspaceStore.getState();
  const activeFolder = state.activePage === "workspace" ? selectActiveFolder(state) : null;
  return !!activeFolder && workspaceOwnsFolder(workspace, activeFolder, loadProjects());
}

async function runArchive(workspace: Workspace, dispatch: Dispatch, present?: () => void): Promise<void> {
  const opts = archiveFlights.get(workspace.id)?.opts;
  try {
    questions.get(workspace.id)?.(!!present);
    const args = {
      ...(opts?.keepBranch ? { keepBranch: true } : {}),
      ...(opts?.confirmedUnpushedHead ? { confirmedUnpushedHead: opts.confirmedUnpushedHead } : {}),
      ...(opts?.confirmedLoss && { confirmedLoss: opts.confirmedLoss }),
      ...(opts?.confirmedSubmodules ? { confirmedSubmodules: opts.confirmedSubmodules } : {}),
      ...(opts?.mergedPullRequest ? { mergedPullRequest: { ...opts.mergedPullRequest, branch: workspace.branch } } : {}),
      workspaceId: workspace.id,
      stashUncommitted: true,
    };
    if (workspace.placement !== "remote") {
      const check = present && workspace.placement !== "cloud" && workspaceArchiveCheck(args);
      if (check) await check;
      present?.();
    }
    const result: Awaited<ReturnType<typeof archiveRemoteWorkspace>> = workspace.placement === "remote"
      ? await archiveRemoteWorkspace(workspace, opts, present) : await workspaceArchive(args);
    const archivedWorkspace: Workspace = result.workspace ?? {
      ...workspace,
      archivedAt: result.archivedAt,
      stashRef: result.stashRef,
      archiveSnapshot:
        result.archiveSnapshot ?? workspace.archiveSnapshot ?? null,
      present: false,
    };
    settleArchived(workspace, archivedWorkspace);
    if (result.archiveScriptError) {
      const detail = result.archiveScriptError;
      toast.warning(`Archive script failed for "${opts?.label ?? workspaceDisplayLabel(workspace)}"`, {
        action: { label: "Copy details", onClick: () => copyToClipboard(detail) },
      });
    } else if (result.script) {
      const label = opts?.label ?? workspaceDisplayLabel(workspace);
      toast.warning(result.script === "failed" ? `Archive script failed for "${label}"` : `The archive script didn't run for "${label}"`,
        result.script === "failed" ? undefined : { description: "You can't run scripts in that workspace." });
    }
  } catch (err) {
    if (err instanceof RemoteArchiveUnchecked) {
      askAboutLoss(workspace, undefined, 0, { allowUnchecked: true });
      return;
    }
    if (err instanceof RemoteArchiveAsks) {
      askAsThatComputer(workspace, err.question, opts?.confirmed);
      return;
    }
    if (opts?.mergedPullRequest && !isWorkspaceOpStillRunning(err)) {
      if (isGitErrorShape(err) && err.context?.archiveInUse === true) opts.onDeferred?.();
      settleArchiveLive(workspace, null);
      return;
    }
    const submodules = isGitErrorShape(err) ? err.context?.unsavedSubmodules : null;
    if (Array.isArray(submodules) && submodules.length) {
      const loss = isGitErrorShape(err) ? ArchiveLossSchema.safeParse(err.context?.archiveLoss).data : undefined;
      askAboutLoss(workspace, submodules[0] as string, submodules.length - 1, { confirmedSubmodules: submodules as string[], confirmedLoss: loss }, loss);
      return;
    }
    const head = isGitErrorShape(err) ? err.context?.unpushedHead : null;
    if (typeof head === "string") {
      askAboutBranch(workspace, "The archive keeps a local recovery snapshot.", { confirmedUnpushedHead: head });
      return;
    }
    // A concurrent device permanently deleted the row after this renderer
    // started archiving it. That is already a terminal removed state; scrub the
    // stale cache/UI instead of leaving a ghost row behind.
    if (isGitErrorShape(err) && err.code === "WORKSPACE_NOT_FOUND") {
      archiveFlights.delete(workspace.id);
      commitConfirmedDeletion(workspace, dispatch);
      return;
    }
    // The worktree folder is gone from disk — the engine refuses to archive it
    // (WORKTREE_MISSING) rather than mark it archived and let a later restore
    // fabricate a phantom worktree with the same name. We re-check on the ENGINE
    // (not the renderer's possibly-stale `present`) so the corrupted-workspace
    // recovery — including its irreversible "Delete permanently" — only fires on
    // an authoritative miss, never on a flag that lagged the folder coming back.
    if (isGitErrorShape(err) && err.code === "WORKTREE_MISSING") {
      settleArchiveLive(workspace, null);
      showCorruptedWorkspaceToast(workspace);
      return;
    }
    // A client timeout does not mean the engine transaction failed. Keep the
    // presentation intent while exact-key reads observe its eventual outcome.
    if (isWorkspaceOpStillRunning(err)) {
      watchTimedOutWorkspaceArchive(workspace, dispatch);
      return;
    }
    // Starting the cloud workspace while it stopped cleared its archive mark.
    if (isCloudWorkspaceArchiveUndone(err)) {
      settleArchiveLive(workspace, null);
      return;
    }
    const plain = plainGitFailure(err, WORKSPACE_FAILURE_FALLBACK, { cloud: isElsewhere(workspace) });
    console.warn(`[workspaces] Couldn't archive workspace: ${plain.detail}`);
    settleArchiveLive(workspace, {
      title: "Couldn't archive workspace",
      description: plain.summary,
      detail: plain.detail,
      error: err,
    });
  }
}

/** The archive finished. Unarchived meanwhile, the restore follows and the row
 * stays live; else the row moves into Archived for good. */
function settleArchived(original: Workspace, archived: Workspace): void {
  const flight = archiveFlights.get(original.id);
  if (flight?.desired === "live" && original.placement !== "remote") {
    void restoreUndoneArchive(original, archived, flight);
    return;
  }
  archiveFlights.delete(original.id);
  if (flight) commitConfirmedArchive(original, archived, flight.dispatch, flight.opts, !!flight.opts?.mergedPullRequest);
  else commitConfirmedArchive(original, archived, useWorkspaceStore.getState().dispatch);
  if (flight?.desired === "live") void restoreWorkspaceWithFeedback(archived, flight.restoreOpts);
}

/** The archive ended with the workspace live: it failed, its folder was
 * missing, or a cloud Unarchive cleared it. Reveal the newest confirmed row;
 * a failure the user still wants archived is reported. */
function settleArchiveLive(
  workspace: Workspace,
  failure: { title: string; description: string; detail?: string; error: unknown } | null,
  /** The Archived toast's id, when a question is about to take its place. */
  replacedToastId?: string,
): void {
  const flight = archiveFlights.get(workspace.id);
  archiveFlights.delete(workspace.id);
  // Archived again after this renderer's own cloud Unarchive: archive anew.
  if (!failure && flight?.desired === "archived" && flight.cloudUndone) {
    archiveFlights.set(workspace.id, { ...flight, phase: "archive", cloudUndone: false });
    void runArchive(workspace, flight.dispatch);
    return;
  }
  clearWorkspaceArchiving(workspace.id);
  const reported = failure && flight?.desired !== "live";
  const toastId = reported ? shownArchivedToastId(workspace.id) : replacedToastId;
  // The workspace stayed live, so its Archived toast has nothing to undo.
  if (!toastId) toast.dismiss(archivedToastId(workspace.id));
  notifyWorkspacesChanged(workspace.repoSlug);
  flight?.putBack?.(peekLiveWorkspaceUnion().find((row) => row.id === workspace.id) ?? workspace);
  if (workspace.placement === "remote" && flight?.desired === "live") {
    // Restoring one that isn't archived changes nothing there.
    if (failure?.error instanceof RemoteArchiveOpen) void restoreWorkspaceWithFeedback(workspace, flight.restoreOpts);
    else {
      sayStillLive(workspace, flight.restoreOpts);
      flight.restoreOpts?.onSettled?.();
    }
  }
  if (!failure) return;
  trackGitOp({ op: "workspace_archive", outcome: "error", error: failure.error });
  if (reported) {
    toast.error(failure.title, {
      ...(toastId ? { id: toastId } : {}),
      description: failure.description,
      ...(failure.detail ? { details: failure.detail } : {}),
    });
  }
}

/** Restore a workspace whose archive finished after the user unarchived it.
 * The live row stayed in place throughout, so success changes nothing visible. */
async function restoreUndoneArchive(
  original: Workspace,
  archived: Workspace,
  flight: ArchiveFlight,
): Promise<void> {
  flight.phase = "restore";
  const label = flight.restoreOpts?.label ?? workspaceDisplayLabel(original);
  try {
    const res = await workspaceRestore({ workspaceId: original.id });
    const restored = res.workspace ?? (await workspaceGet(original.id));
    if (restored.archivedAt != null || restored.present === false)
      throw new Error("The workspace is still unavailable.");
    const confirmed: ConfirmedRestoreResult = { ...res, workspace: restored };
    trackGitOp({ op: "workspace_restore", outcome: "ok" });
    if (flight.desired === "archived") {
      // Archived again while the restore ran: archive the restored row.
      commitConfirmedRestore(archived, confirmed);
      flight.phase = "archive";
      await runArchive(restored, flight.dispatch);
      return;
    }
    archiveFlights.delete(original.id);
    unstable_batchedUpdates(() => {
      commitConfirmedRestore(archived, confirmed);
      clearWorkspaceArchiving(original.id);
    });
    showRestoreFeedback(label, confirmed, true);
  } catch (err) {
    // A lost reply is not a failed restore: follow the engine's exact row,
    // as restoreWorkspaceWithFeedback does, until it is live or settled.
    // Its Unarchive already opened the workspace, so a late success must not
    // navigate again; a restore that stops short leaves the archive standing,
    // published (child workspaces too) as if the Unarchive never happened.
    if (isWorkspaceOpStillRunning(err)) {
      watchTimedOutWorkspaceRestore(archived, label, { undoInFlight: true }, (latest) => {
        // The watch hands over the row it settled on, so a renewed Archive
        // never depends on one more read succeeding.
        if (latest && latest.archivedAt != null) {
          archiveFlights.delete(original.id);
          commitConfirmedArchive(original, latest, flight.dispatch, flight.opts, !!flight.opts?.mergedPullRequest);
        } else if (latest && latest.present !== false && flight.desired === "archived") {
          // Archived again while the watch ran: archive the restored row, once
          // the engine's restore flight has let go of it.
          flight.phase = "archive";
          void archiveAfterLifecycleIdle(latest, flight);
        } else {
          archiveFlights.delete(original.id);
          clearWorkspaceArchiving(original.id);
        }
        notifyWorkspacesChanged(original.repoSlug);
      });
      return;
    }
    // The archive stands: publish it, as if the Unarchive never happened.
    archiveFlights.delete(original.id);
    trackGitOp({ op: "workspace_restore", outcome: "error", error: err });
    commitConfirmedArchive(original, archived, flight.dispatch, flight.opts, !!flight.opts?.mergedPullRequest);
    toastWorkspaceFailure(`Couldn't unarchive "${label}"`, err, original);
  }
}

/** The watch reads the row live as soon as the restore commits, while the
 * engine can still hold its lifecycle flight for cleanup and would refuse an
 * archive as busy. Follow the flight to its end, then archive; an Unarchive
 * meanwhile leaves the workspace live. */
async function archiveAfterLifecycleIdle(workspace: Workspace, flight: ArchiveFlight): Promise<void> {
  for (;;) {
    let active = false;
    try {
      active = (await workspaceLifecycleStatus(workspace.id)).active;
    } catch {
      // An unreachable engine cannot hold the flight either; the archive's own
      // timeout handling follows it from here.
    }
    if (archiveFlights.get(workspace.id) !== flight) return;
    if (flight.desired !== "archived") {
      archiveFlights.delete(workspace.id);
      clearWorkspaceArchiving(workspace.id);
      notifyWorkspacesChanged(workspace.repoSlug);
      return;
    }
    if (!active) break;
    await new Promise((resolve) => window.setTimeout(resolve, LIFECYCLE_IDLE_POLL_MS));
  }
  await runArchive(workspace, flight.dispatch);
}
const LIFECYCLE_IDLE_POLL_MS = 1_000;

function workspaceDisplayLabel(workspace: Workspace): string {
  return workspace.title?.trim() || branchDisplayName(workspace.branch);
}

function sayStillLive(live: Workspace, opts?: RestoreFeedbackOptions): void {
  opts?.onRestored?.({
    workspace: live,
    path: live.path,
    branch: live.branch,
    restoredAt: Date.now(),
    conflicts: [],
    adaptations: [],
  });
}

/** Unarchive a workspace whose archive is still running. The row is live again
 * at once, with no busy state; Local restores once the engine has archived it,
 * and cloud clears the mark while the machine stops, without waking it.
 * Another computer's says at any moment that it is gone, so it stays under
 * Archived until it is back.
 * Returns false when no archive is in flight. */
export function undoArchiveInFlight(
  workspace: Pick<Workspace, "id" | "path">,
  opts?: RestoreFeedbackOptions,
): boolean {
  const flight = archiveFlights.get(workspace.id);
  if (!flight) return false;
  if (isRemoteDestinationValue(workspace.path)) {
    if (flight.desired === "live") opts?.onSettled?.();
    else Object.assign(flight, { desired: "live", restoreOpts: { ...opts, undoInFlight: true }, putBack: undefined });
    return true;
  }
  if (flight.desired === "archived") {
    flight.desired = "live";
    flight.restoreOpts = opts;
    delete flight.putBack;
    revertWorkspaceArchivePresentation(workspace.id);
    if (flight.phase === "archive") void undoCloudArchive(workspace, flight);
    const live = peekLiveWorkspaceUnion().find((row) => row.id === workspace.id);
    if (live) sayStillLive(live, opts);
  }
  opts?.onSettled?.();
  return true;
}

async function undoCloudArchive(
  workspace: Pick<Workspace, "id" | "path">,
  flight: ArchiveFlight,
): Promise<void> {
  const target = parseCloudWorkspaceKey(workspace.path);
  if (!target) return;
  // Start only after the control plane accepted the archive, so it cannot
  // overtake it. Starting a stopping workspace clears its archive mark and
  // leaves it stopped; the archive's wait then settles as undone.
  await cloudWorkspaceLifecycleTask(target, "archive")?.catch(() => undefined);
  if (archiveFlights.get(workspace.id) !== flight || flight.desired !== "live" || flight.phase !== "archive") return;
  flight.cloudUndone = true;
  try {
    await manageCloudWorkspace(target, "wake");
  } catch {
    // The archive then finishes as archived, and restoreUndoneArchive follows.
  }
}

/** THE archive entry point for UI surfaces. The engine lifecycle stops running
 * agents/PTYs after proving exact checkout ownership; this hook owns renderer
 * busy-state guarding and delegates the confirmed cache/navigation transition
 * to archiveWorkspaceWithFeedback. */
export function useArchiveWorkspace(): (
  workspace: Workspace,
  opts?: ArchiveFeedbackOptions,
) => Promise<void> {
  const dispatch = useWorkspaceDispatch();
  return useCallback(
    async (workspace, opts) => {
      // archiveWorkspaceWithFeedback owns the busy guard: an Archive after an
      // Unarchive the operation has not caught up with must still land.
      // The engine checks live work across devices inside the lifecycle single-flight.
      // Archive on merge waits for running work instead of asking.
      if (!opts?.mergedPullRequest && workspaceAgentWorking(workspace)) {
        confirmArchiveWhileWorking(workspace, () => void archiveWorkspaceWithFeedback(workspace, dispatch, opts));
        return;
      }
      await archiveWorkspaceWithFeedback(workspace, dispatch, opts);
    },
    [dispatch],
  );
}

/** Whether an agent is mid-turn in this workspace, read as its sidebar row
 * shows it: any of its chats (closed side chats too), or a cloud turn running
 * on another Mac while the machine is awake. */
function workspaceAgentWorking(workspace: Workspace): boolean {
  if (isLocalMainWorkspace(workspace)) return false;
  if (workspace.placement === "remote") return ownRemoteAgentWorks(workspace.path);
  const rows = peekLiveWorkspaceUnion();
  const listed = rows.some((row) => row.id === workspace.id) ? rows : [...rows, workspace];
  const chats = sidebarChatIdsByWorkspace(useWorkspaceStore.getState().chats, listed, { includeClosedSideChats: true })
    .get(workspace.id) ?? [];
  const { working, sending } = agentSignalOfChats(chats, useSessionsStore.getState());
  return (working || cloudLiveTurnOf(workspace.path) === "working") &&
    (!cloudWorkspaceAsleep(workspace.path) || sending);
}

function confirmArchiveWhileWorking(workspace: Workspace, archive: () => void): void {
  const id = `archive-working-${workspace.id}`;
  toast.info("An agent is still working. Stop it and archive?", {
    id,
    description: `Archiving "${workspaceDisplayLabel(workspace)}" ends its current turn.`,
    duration: Infinity,
    actions: createElement(Fragment, null,
      createElement(Button, { variant: "secondary", onClick: () => toast.dismiss(id) }, "Cancel"),
      createElement(Button, { variant: "primary", onClick: () => { toast.dismiss(id); archive(); } }, "Stop and archive")),
  });
}

type ConfirmedRestoreResult = Omit<RestoreResult, "workspace"> & {
  workspace: Workspace;
};

interface RestoreFeedbackOptions {
  undoInFlight?: boolean;
  label?: string;
  onSettled?: () => void;
  onRestored?: (res: ConfirmedRestoreResult) => void;
}

/** Atomically move all renderer state keyed by an adapted path before publishing
 * the confirmed live row and invoking navigation callbacks. */
export function commitConfirmedRestore(
  original: Workspace,
  result: ConfirmedRestoreResult,
  opts?: RestoreFeedbackOptions,
): void {
  const restored = result.workspace;
  unstable_batchedUpdates(() => {
    forgetWorkspaceVisibility(original.id, original.archivedAt);
    if (restored.path !== original.path) {
      forgetAdoptedWorktree(original.path);
      recordAdoptedWorktree(restored.path, restored.repoSlug);
      moveChatPaneFolder(original.path, restored.path, original.repoRoot);
      useWorkspaceStore.getState().dispatch({
        type: "MOVE_WORKSPACE_UI_STATE",
        fromFolder: original.path,
        toFolder: restored.path,
        repoRoot: original.repoRoot,
      });
    }
    commitWorkspaceRestored(restored);
    archivedRowsForUndo.delete(original.id);
    // Design-mode rows are ordinary public navigation destinations.
    opts?.onRestored?.(result);
  });
  notifyWorkspacesChanged(original.repoSlug);
}

/** Recovery feedback must outlive the history surface that the commit closes. */
export function commitConfirmedRestoreWithFeedback(
  original: Workspace,
  result: ConfirmedRestoreResult,
  opts?: RestoreFeedbackOptions,
): void {
  const label = opts?.label ?? original.branch;
  trackGitOp({ op: "workspace_restore", outcome: "ok" });
  commitConfirmedRestore(original, result, opts);
  showRestoreFeedback(label, result, opts?.undoInFlight);
}

function showRestoreFeedback(label: string, result: ConfirmedRestoreResult, undoInFlight = false): void {
  const { conflicts, adaptations, setupRestoreId, workspace } = result;
  const changed = !!(conflicts.length || adaptations.length);
  if (undoInFlight && !changed && !setupRestoreId) return;
  if (setupRestoreId) forgetSetupFailureAcknowledgement(workspace.id);
  const description = [
    conflicts.length && (undoInFlight ? `${conflicts.length} file(s) have conflict markers.`
      : `${conflicts.length} file(s) have conflict markers — resolve them in the worktree.`),
    ...adaptations,
    setupRestoreId && "Files made by the setup script, such as installed packages, weren't kept.",
  ].filter(Boolean).join(" ");
  let used = false;
  const options = {
    description,
    ...(setupRestoreId && {
      id: `restore-setup-${workspace.id}`,
      action: {
        label: "Run setup again",
        onClick: () => {
          if (used || isWorkspaceArchiving(workspace.id)) return;
          used = true;
          void workspaceRerunSetup({ workspaceId: workspace.id, setupRestoreId }).catch(() => {
            // Setup reports the result. An archived or retired workspace has no tab to update.
          });
        },
      },
    }),
  };
  if (undoInFlight && changed) toast.warning(`Unarchived "${label}" with changes`, options);
  else if (conflicts.length) toast.warning(`Restored "${label}" with conflicts`, options);
  else if (description) toast.success(`Restored "${label}"`, options);
  else toast.success(`Restored "${label}"`);
}

function inferredRestoreResult(
  original: Workspace,
  restored: Workspace,
): ConfirmedRestoreResult {
  const adaptations: string[] = [];
  if (restored.path !== original.path) {
    adaptations.push(
      `The original folder was occupied, so the workspace was restored to "${restored.path}".`,
    );
  }
  if (restored.branch !== original.branch) {
    adaptations.push(
      `The original branch was unavailable, so the workspace was restored on "${restored.branch}".`,
    );
  }
  return {
    restoredAt: restored.lastActiveAt ?? Date.now(),
    conflicts: [],
    path: restored.path,
    branch: restored.branch,
    adaptations,
    workspace: restored,
  };
}

/** Follow a timed-out restore until the exact row is live or the engine reports
 * that no operation remains. This keeps archived controls inert for the real
 * operation lifetime, not an arbitrary 60-second approximation. */
function watchTimedOutWorkspaceRestore(
  workspace: Workspace,
  label: string,
  opts: RestoreFeedbackOptions | undefined,
  /** Receives the exact row the watch settled on: live, still archived or
   *  missing, null once deleted, or undefined when no row was read. */
  settle: (latest?: Workspace | null) => void,
): void {
  let settled = false;
  let timer: number | null = null;
  const schedule = () => {
    if (settled) return;
    timer = window.setTimeout(() => void check(), 3_000);
  };
  const finish = (latest?: Workspace | null) => {
    if (settled) return;
    settled = true;
    if (timer !== null) window.clearTimeout(timer);
    settle(latest);
  };
  const fail = (description: string, latest?: Workspace | null) => {
    trackGitOp({
      op: "workspace_restore",
      outcome: "error",
      error: new Error(description),
    });
    toast.error(`Couldn't finish restoring "${label}"`, { description });
    notifyWorkspacesChanged(workspace.repoSlug);
    finish(latest);
  };
  const readExact = async (): Promise<Workspace | null | undefined> => {
    try {
      return await workspaceGet(workspace.id);
    } catch (error) {
      if (isGitErrorShape(error) && error.code === "WORKSPACE_NOT_FOUND") {
        return null;
      }
      return undefined;
    }
  };
  const accept = (current: Workspace): boolean => {
    if (current.archivedAt != null) return false;
    if (workspace.archivedAt == null && current.present === false) return false;
    const result = inferredRestoreResult(workspace, current);
    trackGitOp({ op: "workspace_restore", outcome: "ok" });
    if (current.present === false) {
      // Publish the truthful live-but-missing row, but do not navigate callers
      // into a destination that disappeared after the restore commit.
      commitConfirmedRestore(workspace, result);
      toast.error(`Restored "${label}", but its folder is missing`, {
        description:
          "The workspace metadata is live. Return the original folder or recover its saved snapshot.",
      });
    } else {
      commitConfirmedRestore(workspace, result, opts);
      if (archiveFlights.get(current.id)?.desired === "archived") {
        finish(current);
        return true;
      }
      if (workspace.archivedAt != null && current.placement !== "cloud" && current.setupState == null) {
        void workspaceSetupInfo({ workspaceId: current.id, omitLog: true }).then(info => {
          if (!isWorkspaceArchiving(current.id))
            showRestoreFeedback(label, { ...result, setupRestoreId: info.setupRestoreId }, opts?.undoInFlight);
        }).catch(() => showRestoreFeedback(label, result, opts?.undoInFlight));
      } else showRestoreFeedback(label, result, opts?.undoInFlight);
    }
    finish(current);
    return true;
  };
  const check = async () => {
    if (settled) return;
    const current = await readExact();
    if (current === null) {
      commitWorkspaceDeleted(workspace);
      fail("The workspace was deleted while restore was finishing.", null);
      return;
    }
    if (current === undefined) {
      schedule();
      return;
    }
    if (accept(current)) return;
    let status: WorkspaceLifecycleStatus;
    try {
      status = await workspaceLifecycleStatus(workspace.id);
    } catch {
      schedule();
      return;
    }
    if (status.active) {
      schedule();
      return;
    }
    const latest = await readExact();
    if (latest === null) {
      commitWorkspaceDeleted(workspace);
      fail("The workspace was deleted while restore was finishing.", null);
      return;
    }
    if (latest === undefined) {
      schedule();
      return;
    }
    if (accept(latest)) return;
    fail(
      status.operation === "restore"
        ? "Restore stopped in a recoverable phase. Restart Zeros to finish recovery."
        : "The engine stopped before restoring the workspace. It remains archived; try again.",
      latest,
    );
  };
  void check();
}

// Serialize restore per workspace id across renderer surfaces (Dashboard,
// archived picker, and archive Undo). The engine independently single-flights
// by id, so other windows/devices cannot race the same Git lifecycle either.
const restoringIds = new Set<string>();

/** True while a restore of this workspace is in flight — lets surfaces disable
 *  their Unarchive control and dedupe. */
export function isRestoring(workspaceId: string): boolean {
  return restoringIds.has(workspaceId);
}

/** Restore (unarchive) a workspace with feedback: serialized per id, surfaces
 *  path/branch adaptations + checkpoint conflicts, and treats an exact already-
 *  restored-elsewhere ("not archived") error as an idempotent success. `onRestored`
 *  fires only on a successful restore, with the (possibly path/branch-adapted)
 *  result — the archive Undo uses it to navigate back into the workspace. */
/** The sidebar's Unarchive for the archived workspace that owns `folder`.
 *  False when no confirmed archived row owns it. */
export function unarchiveWorkspaceForFolder(folder: string): boolean {
  let owner: Workspace | null = null;
  for (const candidate of peekArchivedWorkspaces()) {
    if (candidate.archivedAt != null && folderIsWithinRoot(folder, candidate.path) &&
        (!owner || folderIsWithinRoot(candidate.path, owner.path))) owner = candidate;
  }
  if (!owner) return false;
  void restoreWorkspaceWithFeedback(owner);
  return true;
}

export async function restoreWorkspaceWithFeedback(
  workspace: Workspace,
  opts?: RestoreFeedbackOptions,
): Promise<void> {
  // Design-MODE workspaces restore like every other workspace.
  if (undoArchiveInFlight(workspace, opts)) return;
  if (restoringIds.has(workspace.id)) {
    opts?.onSettled?.(); // another restore owns this id — clear the caller's spinner
    return;
  }
  restoringIds.add(workspace.id);
  const label = opts?.label ?? (workspace.placement === "remote" ? workspaceDisplayLabel(workspace) : workspace.branch);
  let settlementDeferred = false;
  try {
    const res = workspace.placement === "remote" ? await restoreRemoteWorkspace(workspace) : await (
      workspace.archivedAt == null ? workspaceRecover : workspaceRestore
    )({ workspaceId: workspace.id });
    const restoredWorkspace: Workspace = res.workspace ?? {
      ...workspace,
      path: res.path,
      branch: res.branch,
      archivedAt: null,
      stashRef: null,
      archivedHead: null,
      archiveSnapshot: null,
      lastActiveAt: res.restoredAt,
      present: true,
    };
    const confirmedResult: ConfirmedRestoreResult = {
      ...res,
      workspace: restoredWorkspace,
    };
    commitConfirmedRestoreWithFeedback(workspace, confirmedResult, opts);
  } catch (err) {
    if (isWorkspaceOpStillRunning(err)) {
      settlementDeferred = true;
      toast.info(`Restoring "${label}" is taking longer than usual`, {
        description:
          "It remains archived until the engine confirms the restored worktree.",
      });
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        restoringIds.delete(workspace.id);
        opts?.onSettled?.();
      };
      watchTimedOutWorkspaceRestore(workspace, label, opts, settle);
      return;
    }
    // Already restored from another surface → the row isn't archived anymore.
    // Confirm that exact condition; other VALIDATION_FAILED errors (an
    // interrupted archive/delete, unsafe path, etc.) must stay visible.
    if (
      isGitErrorShape(err) &&
      err.code === "VALIDATION_FAILED" &&
      /\bnot archived\b/i.test(err.message)
    ) {
      try {
        const restored = await workspaceGet(workspace.id);
        if (restored.archivedAt != null || restored.present === false) {
          throw err;
        }
        const confirmed = inferredRestoreResult(workspace, restored);
        trackGitOp({ op: "workspace_restore", outcome: "ok" });
        commitConfirmedRestore(workspace, confirmed, opts);
        toast.success(`"${label}" is already restored`);
      } catch (confirmError) {
        trackGitOp({
          op: "workspace_restore",
          outcome: "error",
          error: confirmError,
        });
        toastWorkspaceFailure(`Couldn't restore "${label}"`, confirmError, workspace);
      }
    } else {
      trackGitOp({ op: "workspace_restore", outcome: "error", error: err });
      toastWorkspaceFailure(`Couldn't restore "${label}"`, err, workspace);
    }
  } finally {
    if (!settlementDeferred) {
      restoringIds.delete(workspace.id);
      opts?.onSettled?.();
    }
  }
}
