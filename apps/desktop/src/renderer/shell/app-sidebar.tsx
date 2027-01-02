import { bootTimeline } from "../platform/observability/boot-timeline";
import { useOrganizationProjects } from "../state/use-organization-projects";
import { projectDisplayName, projectGroupLookup } from "../state/project-identity";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
// ============================================
// COMPONENT: AppSidebar
// PURPOSE: The app's left navigation — window chrome, the icon rail
//          (organization, Home, Customize, Create, Workspaces, Search,
//          Settings, profile) and every workspace, grouped by repository
//          (default), lifecycle status or as one mixed list.
// USED IN: MainShellBody (app-shell.tsx) on every page, inside ShellFrame's
//          sidebar column; the rail and the title-bar segment are portalled
//          into the frame's slots. Settings fills the column with its own
//          section nav, and Home and Customize have none, so the list stays
//          mounted but hidden and inert there.
// ============================================
//
//   ┌────┬──────────────────────────────┐
//   │ ● ● ● [▯]             [cpu][←][→] │  title bar segment (portalled, 38px)
//   │ [A] │ My workspaces           [⋯] │  rail (portalled) │ Group / Filter / Sort by
//   │ ⌂   │ [W] Zeros       [⚙][⋯] [+] │  Repository grouping
//   │ ▦   │     ⎇ atlanta       +12 ✎  │  workspace rows
//   │ +   │                             │
//   │ ➤   │                             │  Workspaces: dock or fold this list
//   │ ⌕   │                             │
//   │ ⚙   │                             │
//   │ (A) │                             │  profile menu
//   └────┴──────────────────────────────┘
//
// It also owns the navigation keepers the former top bar owned: project sync,
// settings prefetch, run-activity sync, idle file warming, and validation of a
// remembered workspace once its exact repository list settles.

import { createPortal } from "react-dom";
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Folder } from "lucide-react";

import { type Workspace } from "../platform/git";
import { trackWorkspaceOpened } from "../platform/observability/analytics/agent-events";
import { openNotifiedChat } from "../platform/notify-user";
import { isElectron, isLocalDevelopment, useNativeRuntime } from "../platform/runtime";
import { anyWorkspaceNeedsYou, dockBadgeCount, useDockBadge } from "./dock-badge";
import { isFeatureEnabled } from "../config/release-channel";
import { useAuth } from "../features/auth";
import { useAgentSessions } from "../features/agent/sessions-hooks";
import { chatFinishedUnread, newestUnreadChatInFolder } from "../features/agent/chat-unread";
import {
  prefetchSettingsForRepo,
  usePrefetchSettings,
} from "../features/settings/use-settings";
import { filterRowsForOrganization, localWorkShowsEverywhere, personalCloudApplicabilityState } from "../features/team/organization-capabilities";
import { isDeviceOrganizationEntry } from "../features/team/personal-organization";
import { OrganizationSwitcher } from "../features/team/organization-switcher";
import { requestAppPalette } from "./palette-requests";
import { ProfileMenu, type ProfileSession } from "./profile-menu";
import { RAIL_ITEM_CLS, SHELL_RAIL_PX, ShellRail, type RailPage } from "./shell-rail";
import { getActiveOrganizationIdSnapshot, getTeamStoreState, useActiveOrganizationContext } from "../features/team/team-store";
import { useMyUserId, useSharingOrganization } from "../platform/team-sharing-state";
import { useSharingOwners, useSidebarSections, workspacePinned } from "../state/cloud-workspace-creators";
import { pullRequestTarget } from "../state/workspace-repositories";
import { sidebarGroupingId, sidebarGroupOrderAfterMove, sidebarProjectionArgs } from "./sidebar-projection";
import { SECTIONS_MOVE_LIST, SidebarReorderList, type SidebarMovable, type SidebarPlace } from "./sidebar-reorder-list";
import { SIDEBAR_ROW_HELD_CLS, SIDEBAR_ROW_OVER_CLS, sidebarRowPlaces, useSidebarRowDrag } from "./sidebar-row-drag";
import { useSidebarStatusAnnouncement } from "./sidebar-status-announcer";
import { foldedStatus, sidebarRowStatus, sidebarStatusText } from "./sidebar-workspace-row-meta";
import { getPrIslandKind, usePrIslandKindsVersion } from "./pr/pr-island-state-store";
import { CONTROL_PLANE_URL } from "../features/team/control-plane";
import { useArchiveWorkspace } from "../state/archive-actions";
import { draftChatIdsByWorkspace } from "../state/composer-draft-presence";
import { createIsBusy, reopenCreateDraft, useCreateDraftPresence, useCreateDraftTarget } from "../state/create-draft-target";
import {
  dedupePendingCreates,
  useLiveVisible,
} from "../state/live-workspace-selectors";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import {
  selectArchivingRows,
  usePendingCreatesAll,
  usePendingWorkspacesStore,
  useWorkspaceProvisioning,
} from "../state/pending-workspaces";
import {
  pruneWorktreePhantomProjects,
  type Project,
} from "../state/projects-store";
import {
  selectActiveFolder,
  selectChatToRestoreForFolder,
  useActiveRepoId,
  useChats,
  useCreateWorkspaceProjectId,
  useWorkspaceDispatch,
  useWorkspaceListFilter,
  useWorkspaceStore,
} from "../state/store";
import { useFolderWorkspaces } from "../state/use-folder-workspaces";
import { useActiveWorkspace } from "../state/use-active-workspace";
import { useOpenWorkspace } from "../state/use-open-workspace";
import { useOrganizationDestination } from "../state/organization-navigation";
import {
  setSidebarHiddenPlacements, setSidebarGroupCollapsed, setSidebarGroupOrder, setSidebarRepositoryIds, setSidebarWorkspaceSort,
  sidebarHiddenPlacements, sidebarRepositoryFilterOwner, sidebarRepositoryIds, useSidebarListPreferences,
} from "../state/sidebar-list-preferences";
import { deleteSection, endNewSection, moveSection, moveToSection, pinWorkspace, placeSection, resetSections, saveNewSection, setSectionHidden, setSectionsOff, setShownSections, startNewSection, takeOutOfSections, useNewSectionDraft, useSectionAnnouncement } from "../state/sidebar-section-actions";
import { arrangeSections, sectionLayoutChanged, useSectionLayout, type MovableSectionId } from "../state/sidebar-section-layout";
import { isOwnSectionId, ownSectionLookup, SECTION_LIMIT, SECTION_LIMIT_REASON, sectionWorkspaceId, useOwnSections, type OwnSection, type OwnSectionId } from "../state/sidebar-sections";
import {
  notifyProjectsChanged,
  peekWorkspacesFor,
  useArchivedWorkspaceRows,
  useLiveWorkspaces,
  useSyncProjectsToEngine,
  useFolderProject,
  useWorkspacesFor,
} from "../state/use-projects";
import { getCloudWorkspaceRows } from "../state/cloud-workspace-catalog";
import { selectWorkspaceHistory, workspaceIsReadOnly } from "../state/workspace-history";
import {
  findProjectForFolder,
  findWorkspaceForFolder,
} from "../state/workspace-resolution";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import { ZerosSpinner } from "../shared/ui/loading";
import { Button } from "../shared/ui/primitives/button";
import { toast } from "../shared/ui/primitives/elements";
import { branchDisplayName } from "../shared/lib/branch-name";
import { useAddProject } from "./add-project-provider";
import { PROJECT_DROP_CLS, useProjectFolderDrop } from "./project-folder-drop";
import { prepareChatView } from "./conversation/chat-intent";
import {
  prefetchWorkspaceSurface,
  type WorkspaceNavigationTarget,
} from "./prefetch-workspace-surface";
import { ResourceMonitor } from "./resource-monitor";
import { useAppSidebarResourceSlot, useAppSidebarWidthCss } from "./app-sidebar-width";
import { sidebarCollapseAnimates, toggleSidebarCollapsed, useSidebarCollapsed } from "./sidebar-collapsed";
import {
  closeSidebarPeek,
  dockSidebarPeek,
  enterPeekIcon,
  leavePeekIcon,
  sidebarPeekShown,
  useSidebarPeekPhase,
} from "./sidebar-peek";
import { useShellSlots } from "./shell-frame";
import { connectShellTabs, openNewShellTab, showLastWorkspaceTab } from "./shell-tabs-store";
import {
  repositoryCollapseKey,
  setRepositoryCollapsed,
  useCollapsedRepositories,
} from "./sidebar-collapsed-repositories";
import { SettingsHistoryButtons, SidebarHistoryButtons } from "./sidebar-history-buttons";
import type { SidebarHistoryScope } from "./sidebar-navigation-history";
import {
  SidebarRepositoryHeader,
} from "./sidebar-repository-header";
import {
  buildSidebarSections,
  SECTION_LABELS,
  sectionHolding,
  sectionRowCount,
  withoutHiddenSections,
  sidebarSelectedProjectIds,
  rowsShownForPlacements,
  type SidebarWorkspaceEntry,
  sidebarEntryGroupKey,
  sidebarItemSelectionKey,
  sidebarScrollTopToReveal,
  sidebarDrawnItems,
  sidebarWorkspaceItems,
  sidebarWorkspaceListFilter,
  visibleRepositoryItems,
  type SidebarWorkspaceItem,
  type SidebarWorkspaceListFilter,
} from "./sidebar-workspace-model";
import { SidebarWorkspaceMenu, type SidebarWorkspaceMenuGroups } from "./sidebar-workspace-menu";
import { SidebarGroupHeader } from "./sidebar-group-header";
import { addWorkspaceRows } from "./sidebar-add-workspaces-model";
import { SidebarOwnSectionHeader, SidebarSectionNameInput } from "./sidebar-own-section-header";
import { REPOSITORY_ICON_CHIP_CLS, RepositoryIcon } from "../features/repositories/repository-icon";
import { sidebarChatIdsByWorkspace, useSidebarWorkspaceSignals, useWorkspaceStatusSignals } from "./use-sidebar-workspace-signals";
import { SidebarArchivedSection } from "./sidebar-archived-section";
import {
  ARCHIVED_STATUS_GROUP,
  agentStatusOf,
  extraGroupOf,
  orderSidebarGroups,
  sidebarDefaultGroups,
  pendingGroupOf,
  filterSidebarWorkspaces,
  sidebarFilterCounts,
  sidebarViewFilters,
  observeSidebarSetupFailures,
  sidebarWorkspaceComparator,
} from "./sidebar-view-model";
import {
  setSidebarSectionCollapsed,
  type SidebarExtraGrouping,
  type SidebarGroupingId,
  type SidebarOwnerFilter,
} from "../state/sidebar-list-preferences";
import { useSidebarWorkspaceActivity } from "./sidebar-workspace-activity";
import { machineShownHere } from "../features/remote-hosts/machine-owner";
import { remoteMachines, useRemoteMachines } from "../features/remote-hosts/remote-workspaces-sync";
import { useMachineSignals } from "./use-machine-signals";
import { isRemoteDestinationValue } from "../state/remote-destination";
import { machineGroups, machineRows, type MachineGroup, type MachineWorkspaceList, type MachineWorkspace } from "./sidebar-machine-workspace";
import {
  PendingSidebarWorkspaceRow,
  SidebarWorkspaceRow,
} from "./sidebar-workspace-row";
import {
  APP_SIDEBAR_ID,
  SidebarToggleButton,
  TRAFFIC_LIGHT_RESERVE_CLS,
} from "./sidebar-toggle";
import { useWorkspaceRunActivitySync } from "./terminal/run-activity-store";
import { setRunFailureNotifier } from "./terminal/run-failure-store";
import { toastRunFailure } from "./run-failure-toast";
import { useWorkspaceNavigationHotkeys } from "./use-workspace-navigation-hotkeys";
import { requestCreateFromSource } from "./dispatcher/create-source-request";
import { connectNextChatNeedingYou } from "./next-chat-needs-you";
import { warmWorkspaceFiles } from "./workspace-files-cache";
import { resolveRepoWorkspaceDestination, workspaceLabel } from "./workspace-tabs";
import { Surface } from "@/renderer/shared/ui/layout/surface";
import { useShellPage } from "./use-shell-page";
import { useBotsAvailable } from "../features/bots/bots-page";

// --- CONSTANTS ---

// One shared destination-row shape, mirroring the Settings rail's entry
// (settings-page.tsx SIDEBAR_ENTRY_CLS) so both navigations read as the same
// control: 32px, fg2 at rest on the surface hover, fg1 on selected-bg when
// selected. Icons are 14px on fg3 at the 16px icon column (8px list inset +
// 8px padding, no border); selection lifts them to fg2. Rows never shift
// width. `[&_svg]:` beats the primitive's own icon size through twMerge.
const SIDEBAR_ENTRY_CLS =
  "flex h-8 w-full min-w-0 items-center justify-start gap-2 rounded-md border-0 bg-transparent px-2 py-0 text-left text-xs leading-4.5 font-normal text-fg2 transition-colors duration-fast ease-out hover:bg-(--surface-hover) hover:text-fg1 data-[state=active]:bg-selected-bg data-[state=active]:text-fg1 data-[state=active]:hover:bg-selected-bg [&_svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:text-fg3 data-[state=active]:[&>svg]:text-fg2";

const EMPTY_WORKSPACE_CHAT_IDS: readonly string[] = Object.freeze([]);
const NO_MACHINE_WORKSPACES: readonly MachineWorkspace[] = Object.freeze([]);
const ARCHIVED_GROUP_COLLAPSE_KEY = `group:${ARCHIVED_STATUS_GROUP.key}`;

type SidebarWorkspaceEntryWithGroups = Extract<SidebarWorkspaceEntry, { kind: "group" | "repository" }>;

// --- HELPERS ---

/** The project registry stopped backfilling arbitrary chat folders long ago,
 * but this one-shot cleanup still removes phantom worktree rows left by older
 * builds. The navigation owns it because it is mounted for the app's life. */
function usePruneLegacyPhantomProjects(): void {
  // The guard prevents Strict Mode and Fast Refresh remounts from repeating a
  // storage mutation during one mounted component lifetime.
  const ranRef = useRef(false);
  useEffect(() => {
    if (ranRef.current) return;
    ranRef.current = true;
    if (pruneWorktreePhantomProjects() > 0) notifyProjectsChanged();
  }, []);
}

/** Keep the native-runtime failure explanation mounted with the navigation. A
 * missing preload is actionable during development; a real browser session is
 * informational because reload cannot create Electron IPC. */
function useNativeRuntimeNotice(): void {
  const nativeRuntime = useNativeRuntime();
  useEffect(() => {
    if (typeof window === "undefined") return;
    const target = window as Window & {
      __zerosNativeRuntimeToastId__?: string | number;
    };
    const dismissExisting = () => {
      if (target.__zerosNativeRuntimeToastId__ === undefined) return;
      toast.dismiss(target.__zerosNativeRuntimeToastId__);
      target.__zerosNativeRuntimeToastId__ = undefined;
    };
    if (nativeRuntime.status === "ready") {
      dismissExisting();
      return;
    }
    if (window.parent !== window) return;
    if (target.__zerosNativeRuntimeToastId__ !== undefined) return;
    if (nativeRuntime.status === "preload-missing") {
      if (!import.meta.env.DEV) return;
      target.__zerosNativeRuntimeToastId__ = toast.error(
        "Native bridge missing",
        {
          description:
            "The Electron preload didn't inject. This usually means a dev rebuild is in flight or the preload has a build error. Reload the window to retry.",
          duration: Infinity,
          action: {
            label: "Reload",
            onClick: () => window.location.reload(),
          },
        },
      );
      return;
    }
    target.__zerosNativeRuntimeToastId__ = toast.error(
      "Native runtime not detected.",
      {
        description:
          "Run pnpm electron:dev to use git workspaces. (Viewing in a browser tab? Switch to the Electron window.)",
        duration: Infinity,
      },
    );
  }, [nativeRuntime.status]);
}


// --- ROOT COMPONENT ---

const NO_OWN_SECTIONS: readonly OwnSection[] = [];
/** Stands in for a section being named, to find its place. */
const NEW_SECTION_ID = "own-new";
const NO_HIDDEN_PLACEMENTS: readonly ("local" | "cloud")[] = [];

// A child workspace indents 16px per level under its parent; the parent's
// own leading slot toggles its children (sidebar-workspace-row.tsx).
const CHILD_INDENT_CLS = ["", "ml-4", "ml-8", "ml-12"] as const;

function nestedWorkspaceRow(
  item: Extract<SidebarWorkspaceItem, { kind: "workspace" }>,
  row: React.ReactElement,
): React.ReactElement {
  const depth = item.depth ?? 0;
  if (!depth) return row;
  return (
    <div key={item.key} className={cn("min-w-0", CHILD_INDENT_CLS[Math.min(depth, CHILD_INDENT_CLS.length - 1)])}>{row}</div>
  );
}

export function AppSidebar({ hidden = false, remote }: { hidden?: boolean; remote?: MachineWorkspaceList }) {
  // Launch milestone (platform/observability/boot-timeline.ts).
  useLayoutEffect(() => {
    if (!hidden) bootTimeline.markPainted("sidebar");
  }, [hidden]);
  const activeResolution = useActiveWorkspace();
  const chats = useChats();
  const { activePage, driveAvailable } = useShellPage();
  const activeRepoId = useActiveRepoId();
  const createWorkspaceProjectId = useCreateWorkspaceProjectId();
  const {
    organization: activeOrganization,
    accountSnapshotConfirmed,
    accountSnapshotStatus,
  } = useActiveOrganizationContext();
  const restoreOrganizationDestination = useOrganizationDestination(activeOrganization);
  const activeFolder = useWorkspaceStore(selectActiveFolder);
  // True while the active folder is a freshly-announced worktree whose create
  // is still landing — the list-validation effect below must not bounce it.
  const activeFolderProvisioning = useWorkspaceProvisioning(activeFolder);
  const dispatch = useWorkspaceDispatch();
  const sessions = useAgentSessions();
  const { projects } = useOrganizationProjects();
  const projectRepoRoots = useMemo(
    () => projects.map((project) => project.repoRoot),
    [projects],
  );
  const { openDispatcher, pendingProject, openingRoot } = useAddProject();
  const folderDrop = useProjectFolderDrop();
  const openWorkspace = useOpenWorkspace();
  const archiveWorkspace = useArchiveWorkspace();
  const { status: authStatus, session, email, userId, signOut, startBrowserSignIn } = useAuth();
  const personalCloudApplicability = personalCloudApplicabilityState({
    unifiedWorkspacesEnabled: isFeatureEnabled("unified-workspaces"),
    cloudWorkspacesEnabled: isFeatureEnabled("cloud-workspaces"),
    controlPlaneAvailable: Boolean(CONTROL_PLANE_URL),
    localDevelopment: isLocalDevelopment(),
    authStatus,
    accountStatus: accountSnapshotStatus,
    accountSnapshotConfirmed,
  });
  const ownerOrganizationId = getActiveOrganizationIdSnapshot();
  const filterOwner = sidebarRepositoryFilterOwner(userId ?? getTeamStoreState().me?.user.id, ownerOrganizationId);
  const account = userId ?? getTeamStoreState().me?.user.id ?? null;
  const draftTarget = useCreateDraftTarget(account, projects);
  const preferences = useSidebarListPreferences();
  const repositoryIds = sidebarRepositoryIds(filterOwner);
  const unifiedPlacements = localWorkShowsEverywhere();
  const hiddenPlacements = unifiedPlacements ? sidebarHiddenPlacements(filterOwner) : NO_HIDDEN_PLACEMENTS;

  usePruneLegacyPhantomProjects();
  useSyncProjectsToEngine();
  usePrefetchSettings(projectRepoRoots);
  useNativeRuntimeNotice();

  const activeProject = useFolderProject(activeFolder, projects);

  // Older builds persisted Active and repository-only presentations. Paint the
  // folded value immediately and persist it once, so the stored filter always
  // names one of the presentations this navigation offers.
  const requestedFilter = useWorkspaceListFilter();
  const listFilter = sidebarWorkspaceListFilter(requestedFilter);
  useEffect(() => {
    if (listFilter !== requestedFilter) {
      dispatch({ type: "SET_WORKSPACE_LIST_FILTER", filter: listFilter });
    }
  }, [dispatch, listFilter, requestedFilter]);
  const groupedList = listFilter === "grouped";

  const routedRepoProject = useMemo(
    () =>
      activePage === "repo"
        ? (projects.find((project) => project.id === activeRepoId) ?? null)
        : null,
    [activePage, activeRepoId, projects],
  );
  const routedCreateProject = useMemo(
    () =>
      activePage === "create" && createWorkspaceProjectId
        ? (projects.find(
            (project) => project.id === createWorkspaceProjectId,
          ) ?? null)
        : null,
    [activePage, createWorkspaceProjectId, projects],
  );
  const contextProject =
    routedRepoProject ??
    routedCreateProject ??
    activeProject ??
    projects[0] ??
    null;

  // The list projects one shared exact-key union. Keep a separate subscription
  // to the active owner for route validation: only that settled key may reject
  // a remembered destination.
  const { workspaces: liveWorkspaces, loading: liveLoading } =
    useLiveWorkspaces();
  const {
    workspaces: activeProjectWorkspaces,
    loading: activeProjectLoading,
    refreshing: activeProjectRefreshing,
  } = useWorkspacesFor(activeProject?.repoSlug ?? null);

  const listedWorkspaces = useFolderWorkspaces(liveWorkspaces, projects);
  const accessibleWorkspaces = useMemo(
    () => filterRowsForOrganization(listedWorkspaces, activeOrganization),
    [activeOrganization, listedWorkspaces],
  );
  const activeProjectAccessibleWorkspaces = useMemo(
    () =>
      filterRowsForOrganization(activeProjectWorkspaces, activeOrganization),
    [activeOrganization, activeProjectWorkspaces],
  );

  const mainWorkspace =
    activeResolution.workspace &&
    isLocalMainWorkspace(activeResolution.workspace)
      ? activeResolution.workspace
      : null;
  // Team sharing: the sidebar lists Pinned, the person's own sections, Following
  // and the viewer's own; other teammates' workspaces stay on Home (and keep no
  // sidebar effects).
  // Any organization, a default one included: the server says whether it shares.
  const sharingOrganizationId =
    activeOrganization && !isDeviceOrganizationEntry(activeOrganization) ? activeOrganization.id : null;
  const sharing = useSharingOrganization(sharingOrganizationId);
  const me = useMyUserId();
  const personSections = useOwnSections(filterOwner);
  const sectionLayout = useSectionLayout(filterOwner);
  const listedOwnSections = sectionLayout.off ? NO_OWN_SECTIONS : personSections;
  const sectionOf = useSidebarSections(me, listedOwnSections);
  const keptSectionOf = useSidebarSections(me, personSections);
  const sharingOwnerOf = useSharingOwners(me);
  const liveVisibleWorkspaces = useLiveVisible(accessibleWorkspaces);
  const realWorkspaces = useMemo(
    () => sharing ? liveVisibleWorkspaces.filter(workspace => sectionOf(workspace) !== null) : liveVisibleWorkspaces,
    [liveVisibleWorkspaces, sectionOf, sharing],
  );
  const activeAtByWorkspaceId = useSidebarWorkspaceActivity(filterOwner, realWorkspaces, chats, !hidden);
  useWorkspaceRunActivitySync(realWorkspaces, activeFolder);

  // File indexes are the most visible cold-workspace waterfall. Warm a bounded
  // window only after the repository list settles and the browser is idle;
  // pointer/focus intent still handles the exact file/diff/chat destination.
  useEffect(() => {
    if (liveLoading || realWorkspaces.length === 0) return;
    const targets = realWorkspaces.slice(0, 8);
    const warm = () => {
      for (const workspace of targets) warmWorkspaceFiles(workspace.path);
    };
    if (typeof window.requestIdleCallback === "function") {
      const id = window.requestIdleCallback(warm, { timeout: 1_000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = window.setTimeout(warm, 0);
    return () => window.clearTimeout(id);
  }, [liveLoading, realWorkspaces]);
  // In-flight creates across all repos — used both to render pending rows and
  // to protect a slow-create's announced path from the bounce-to-main effect.
  const rawPendingCreates = usePendingCreatesAll();
  const allPendingCreates = useMemo(
    () => filterRowsForOrganization(rawPendingCreates, activeOrganization),
    [activeOrganization, rawPendingCreates],
  );
  const dedupedPendingCreates = useMemo(
    () => dedupePendingCreates(allPendingCreates, accessibleWorkspaces),
    [allPendingCreates, accessibleWorkspaces],
  );

  const chatIdsByWorkspace = useMemo(() => sidebarChatIdsByWorkspace(chats, realWorkspaces), [chats, realWorkspaces]);
  const activityIdsByWorkspace = useMemo(() =>
    sidebarChatIdsByWorkspace(chats, realWorkspaces, { includeClosedSideChats: true }), [chats, realWorkspaces]);
  const draftIdsByWorkspace = useMemo(
    () => draftChatIdsByWorkspace(chats, realWorkspaces),
    [chats, realWorkspaces],
  );

  // Parents the user toggled away from the "Expand child workspaces" default.
  const [toggledParentIds, setExpandedWorkspaceIds] = useState<ReadonlySet<string>>(() => new Set());
  const expandChildren = preferences.view.expandChildren;
  useEffect(() => setExpandedWorkspaceIds(new Set()), [expandChildren]);
  const expandedWorkspaceIds = useMemo<ReadonlySet<string>>(
    () => expandChildren
      ? new Set(realWorkspaces.flatMap(workspace => toggledParentIds.has(workspace.id) ? [] : [workspace.id]))
      : toggledParentIds,
    [expandChildren, realWorkspaces, toggledParentIds],
  );
  const toggleChildWorkspaces = useCallback((id: string) => setExpandedWorkspaceIds((prev) => {
    const next = new Set(prev);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);
  const view = preferences.view;
  // The Dock badge and the rail's Workspaces badge read these signals while
  // the list is not on screen too.
  const dockBadge = isElectron();
  const signalLookup = useSidebarWorkspaceSignals(activityIdsByWorkspace, chatIdsByWorkspace, draftIdsByWorkspace, true);
  const machines = useRemoteMachines();
  const shown = (hostId: string) => machines.some(machine =>
    machine.hostId === hostId && (machine.organizationId === undefined || machineShownHere(machine.organizationId)));
  const hasDraftTarget = !!draftTarget && (draftTarget.placement !== "remote" || shown(draftTarget.hostId));
  const anyDraft = useCreateDraftPresence(account, unifiedPlacements, shown);
  const showCreateDraft = activePage !== "create" && anyDraft;
  const createProject = useCallback(() => {
    if (!hasDraftTarget) return contextProject?.id ?? null;
    reopenCreateDraft();
    return null;
  }, [hasDraftTarget, contextProject?.id]);
  const pairedRows = useMemo(() => remote && machines.length ? machineRows(remote, machines, userId, ownerOrganizationId, projects) : NO_MACHINE_WORKSPACES,
    [remote, machines, userId, ownerOrganizationId, projects]);
  const machineSignals = useMachineSignals(pairedRows);
  // The row's own status inputs, so Group and Filter › Status agree with it.
  const signalOfListed = useWorkspaceStatusSignals(realWorkspaces, signalLookup);
  const signalOfWorkspace = useCallback((workspace: Workspace) => machineSignals.get(workspace.id) ?? signalOfListed(workspace), [machineSignals, signalOfListed]);
  // Every workspace of this owner that can wait on the person, on this Mac, in Cloud or on another computer.
  const countedWorkspaces = useMemo(
    () => [...rowsShownForPlacements(realWorkspaces, hiddenPlacements), ...pairedRows.map(row => row.workspace)],
    [hiddenPlacements, pairedRows, realWorkspaces],
  );
  const dockBadgeTotal = useMemo(
    () => dockBadge ? dockBadgeCount(countedWorkspaces, signalOfWorkspace) : 0,
    [countedWorkspaces, dockBadge, signalOfWorkspace],
  );
  useDockBadge(dockBadgeTotal);
  const workspacesAttention = useMemo(
    () => hidden && anyWorkspaceNeedsYou(countedWorkspaces, signalOfWorkspace),
    [countedWorkspaces, hidden, signalOfWorkspace],
  );
  // "Setup failed" reports one event: once an agent starts working on the
  // workspace or another status takes its place, it has been answered. Only a
  // change seen after the failure counts, so a failure that lands while an
  // agent is already busy still shows.
  const seenSignalsRef = useRef(new Map<string, string>());
  useEffect(() => {
    observeSidebarSetupFailures({
      workspaces: realWorkspaces,
      seen: seenSignalsRef.current,
      observing: hidden ? null : {
        // A chat marked unread by hand answers no failure.
        signalOf: (id) => ({ ...signalLookup(id), unread: !!chatIdsByWorkspace.get(id)?.some(chatFinishedUnread) }),
        chatIdsOf: (id) => chatIdsByWorkspace.get(id),
      },
    });
  }, [chatIdsByWorkspace, hidden, realWorkspaces, signalLookup]);
  const ownerOf = useCallback(
    (workspace: Workspace): SidebarOwnerFilter | null => {
      if (!sharing) return "mine";
      return sharingOwnerOf(workspace);
    },
    [sharingOwnerOf, sharing],
  );
  const prIslandVersion = usePrIslandKindsVersion();
  const islandOf = useMemo(() => {
    void prIslandVersion;
    return (workspace: Workspace) => getPrIslandKind(pullRequestTarget(workspace), workspace.prNumber);
  }, [prIslandVersion]);
  // What the list is grouped by: Repository (the persisted default), Status
  // and the other View-menu groupings, or None.
  const groupingId: SidebarGroupingId | null = sidebarGroupingId(view, listFilter);
  const keepWorkspaceId = useMemo(
    () => activePage === "workspace" && activeFolder
      ? (findWorkspaceForFolder(activeFolder, realWorkspaces)?.id ?? (isRemoteDestinationValue(activeFolder) ? activeFolder : null)) : null,
    [activeFolder, activePage, realWorkspaces],
  );
  // A run that fails in a workspace that is not on screen says so once; its
  // row keeps "Run failed" until the Run tab is seen.
  useEffect(() => {
    if (hidden) return;
    setRunFailureNotifier((folder) => toastRunFailure({
      folder, workspaces: realWorkspaces, onScreenWorkspaceId: keepWorkspaceId, open: openWorkspace,
    }));
    return () => setRunFailureNotifier(null);
  }, [hidden, keepWorkspaceId, openWorkspace, realWorkspaces]);
  const viewArgs = useMemo(() => sidebarProjectionArgs({
    view,
    sort: preferences.sort,
    groupingId,
    projects,
    unifiedPlacements,
    signalOf: signalOfWorkspace,
    activeAt: (workspace) => activeAtByWorkspaceId.get(workspace.id),
    ownerOf,
    islandOf,
    keepWorkspaceId,
  }), [activeAtByWorkspaceId, groupingId, islandOf, keepWorkspaceId, ownerOf, preferences.sort, projects, signalOfWorkspace, unifiedPlacements, view]);
  const { compare: compareWorkspaces, placesMachines } = viewArgs;
  const remoteRows = useMemo(() => {
    // Nobody says of a workspace there whether it has a pull request or a draft.
    if (view.prStates.length || view.draftOnly) return NO_MACHINE_WORKSPACES;
    const shown = new Set(filterSidebarWorkspaces(pairedRows.map(row => row.workspace), view, signalOfWorkspace, sharing ? () => "mine" : undefined));
    return pairedRows
      .filter(row => shown.has(row.workspace) && (!repositoryIds.length || (row.projectId !== null && repositoryIds.includes(row.projectId))))
      .sort((a, b) => compareWorkspaces(a.workspace, b.workspace));
  }, [compareWorkspaces, pairedRows, repositoryIds, sharing, signalOfWorkspace, view]);
  const menuCounts = useMemo(() => {
    const counts = sidebarFilterCounts(rowsShownForPlacements(realWorkspaces, hiddenPlacements), signalOfWorkspace, islandOf);
    for (const { workspace } of pairedRows) counts.statuses[agentStatusOf(workspace, signalOfWorkspace(workspace))] += 1;
    return counts;
  }, [hiddenPlacements, islandOf, pairedRows, realWorkspaces, signalOfWorkspace]);
  // The Group menu's list: the current grouping's groups, in painted order,
  // counted over the workspaces the filters leave.
  const menuGroups = useMemo((): SidebarWorkspaceMenuGroups | null => {
    if (!groupingId) return null;
    const hiddenKeys = view.hiddenGroups[groupingId] ?? [];
    const order = view.groupOrder[groupingId];
    // Count only what the list can show: the repository filter's scope too.
    const selected = sidebarSelectedProjectIds(repositoryIds, unifiedPlacements ? projectGroupLookup(projects) : null);
    const inScope = (workspace: Workspace) => {
      if (selected.size === 0) return true;
      const project = findProjectForFolder(workspace.repoRoot, projects);
      return !!project && selected.has(project.id);
    };
    const shown = filterSidebarWorkspaces(rowsShownForPlacements(realWorkspaces, hiddenPlacements).filter(inScope), view, signalOfWorkspace, sharing ? ownerOf : undefined, islandOf);
    const counts = new Map<string, number>();
    const count = (key: string) => counts.set(key, (counts.get(key) ?? 0) + 1);
    if (groupingId === "repository") {
      const groupOf = unifiedPlacements ? projectGroupLookup(projects) : null;
      const members = (project: Project) => groupOf?.(project.id) ?? [project];
      const heads = projects.filter(project => project.isGitRepository !== false &&
        (members(project)[0]?.id ?? project.id) === project.id &&
        (repositoryIds.length === 0 || members(project).some(member => repositoryIds.includes(member.id))));
      for (const workspace of shown) {
        const project = findProjectForFolder(workspace.repoRoot, projects);
        if (project) count(groupOf?.(project.id)?.[0]?.id ?? project.id);
      }
      for (const { projectId } of remoteRows) if (projectId) count(groupOf?.(projectId)?.[0]?.id ?? projectId);
      return {
        grouping: groupingId,
        items: orderSidebarGroups(heads.map(project => ({ key: project.id, label: projectDisplayName(project, groupOf), count: counts.get(project.id) ?? 0 })), item => item.key, order),
        hidden: hiddenKeys,
      };
    }
    for (const workspace of placesMachines ? [...shown, ...remoteRows.map(row => row.workspace)] : shown) {
      count(extraGroupOf(groupingId, workspace, {
        signal: signalOfWorkspace(workspace),
        activeAt: activeAtByWorkspaceId.get(workspace.id),
        owner: ownerOf(workspace),
        island: islandOf(workspace),
      }).key);
    }
    // Archived always paints after the live groups: it can be hidden, not moved.
    const groups = sidebarDefaultGroups(groupingId);
    const live = groups.filter(group => group.key !== ARCHIVED_STATUS_GROUP.key)
      .map(group => ({ key: group.key, label: group.label, count: counts.get(group.key) ?? 0 }));
    const pinned = groups.filter(group => group.key === ARCHIVED_STATUS_GROUP.key)
      .map(group => ({ key: group.key, label: group.label, pinned: true }));
    return { grouping: groupingId, items: [...orderSidebarGroups(live, item => item.key, order), ...pinned], hidden: hiddenKeys };
  }, [activeAtByWorkspaceId, groupingId, hiddenPlacements, islandOf, ownerOf, placesMachines, projects, realWorkspaces, remoteRows, repositoryIds, sharing, signalOfWorkspace, unifiedPlacements, view]);
  const buildSections = useCallback((expanded: ReadonlySet<string>, instead: Partial<Parameters<typeof buildSidebarSections>[0]> = {}) => {
    const placeOf = instead.sectionOf ?? sectionOf;
    const rows = sharing ? liveVisibleWorkspaces.filter(workspace => placeOf(workspace) !== null) : liveVisibleWorkspaces;
    return buildSidebarSections({
      expandedWorkspaceIds: expanded,
      filter: listFilter,
      sort: preferences.sort,
      repositoryIds,
      activity: { activeAtByWorkspaceId },
      projects,
      workspaces: filterSidebarWorkspaces(rowsShownForPlacements(rows, hiddenPlacements), view, signalOfWorkspace, sharing ? ownerOf : undefined, islandOf),
      pending: rowsShownForPlacements(dedupedPendingCreates, hiddenPlacements),
      machines: placesMachines ? remoteRows : [],
      ...(unifiedPlacements ? { projectGroupOf: projectGroupLookup(projects) } : {}),
      ...viewArgs,
      sectionOf,
      ownSections: listedOwnSections,
      sectionOrder: sectionLayout.order,
      allWorkspaces: rows,
      sharing,
      ...instead,
    });
  }, [dedupedPendingCreates, listFilter, preferences.sort, repositoryIds, hiddenPlacements, activeAtByWorkspaceId, placesMachines, projects, liveVisibleWorkspaces, remoteRows, sharing, sectionOf, listedOwnSections, sectionLayout.order, unifiedPlacements, view, signalOfWorkspace, ownerOf, islandOf, viewArgs]);
  const builtSections = useMemo(() => buildSections(expandedWorkspaceIds), [buildSections, expandedWorkspaceIds]);
  const sections = useMemo(() => withoutHiddenSections(builtSections, sectionLayout.hidden, keepWorkspaceId), [builtSections, keepWorkspaceId, sectionLayout.hidden]);
  /** What "Add workspaces…" offers for a section. */
  const workspacesToAdd = useCallback((target: OwnSectionId) => {
    const groupOf = unifiedPlacements ? projectGroupLookup(projects) : null;
    return addWorkspaceRows({ target, workspaces: realWorkspaces, ownSections: personSections,
      build: instead => buildSections(expandedWorkspaceIds, instead), repositoryName: project => projectDisplayName(project, groupOf) });
  }, [buildSections, expandedWorkspaceIds, personSections, projects, realWorkspaces, unifiedPlacements]);
  const remoteArchived = useMemo(() => remote?.archived?.length ? machineRows({ ...remote, rows: remote.archived }, machines, userId, ownerOrganizationId, projects) : NO_MACHINE_WORKSPACES,
    [remote, machines, userId, ownerOrganizationId, projects]);
  const entries = useMemo(() => sections.flatMap(section => section.entries), [sections]);
  const listedItems = useMemo(() => sidebarWorkspaceItems(entries), [entries]);
  /** Those that the list has no place for: under no project shown here, or grouped by what nobody says of them. A
   *  group that the person hid keeps its rows to itself. */
  const unplacedRows = useMemo(() => {
    if (!placesMachines) return remoteRows;
    if (groupingId !== "repository") return NO_MACHINE_WORKSPACES;
    const placed = new Set(listedItems.flatMap(item => item.kind === "machine" ? [item.row.key] : []));
    const hiddenProjects = new Set(view.hiddenGroups.repository), groupOf = unifiedPlacements ? projectGroupLookup(projects) : null;
    return remoteRows.filter(row => !placed.has(row.key) && !(row.projectId && hiddenProjects.has(groupOf?.(row.projectId)?.[0]?.id ?? row.projectId)));
  }, [groupingId, listedItems, placesMachines, projects, remoteRows, unifiedPlacements, view.hiddenGroups]);
  // View > Sections: each with the workspaces listed there, hidden or not. With
  // Show sections off, the person's say how many they would list.
  const menuSections = useMemo(() => {
    const kept = sectionLayout.off ? buildSections(expandedWorkspaceIds, { ownSections: personSections, sectionOf: keptSectionOf }) : builtSections;
    const count = (id: string) => {
      const section = (isOwnSectionId(id) ? kept : builtSections).find(section => (section.id ?? "mine") === id);
      return section ? sectionRowCount(section) : 0;
    };
    return [
      ...arrangeSections(personSections, sectionLayout.order).filter(id => id !== "following" || sharing).map(id => {
        const own = personSections.find(section => section.id === id);
        return { key: id, label: own?.name ?? SECTION_LABELS[id as keyof typeof SECTION_LABELS], count: count(id), titled: !!own };
      }),
      { key: "mine", label: SECTION_LABELS.mine, count: count("mine") + unplacedRows.length, fixed: true },
    ];
  }, [buildSections, builtSections, expandedWorkspaceIds, keptSectionOf, personSections, sectionLayout, sharing, unplacedRows]);
  const navigableWorkspaces = useMemo(
    () => listedItems.flatMap(item => item.kind === "workspace" ? [item.workspace] : []),
    [listedItems],
  );
  // Parent rows carry their loader or dot inside the child toggle; one
  // list-level region speaks their status changes (sidebar-status-announcer).
  const parentIds = useMemo(
    () => new Set(realWorkspaces.flatMap(workspace => workspace.parentWorkspaceId ? [workspace.parentWorkspaceId] : [])),
    [realWorkspaces],
  );
  const announcedRows = useMemo(() => hidden ? null : listedItems.flatMap(item => {
    if (item.kind !== "workspace") return [];
    const { workspace } = item;
    if (!parentIds.has(workspace.id)) return [];
    const signal = signalOfWorkspace(workspace);
    const status = sidebarRowStatus({
      archiving: false,
      folded: foldedStatus(item, signalOfWorkspace),
      setupFailed: !!signal.setupFailed,
      cloudStatus: signal.cloudError ? "error" : null,
      awaiting: signal.awaiting,
      working: signal.working,
      editing: signal.editing,
      unread: signal.unread,
      note: signal.note,
    });
    return [{ id: workspace.id, label: workspaceLabel(workspace), status: status && sidebarStatusText(status) }];
  }), [hidden, listedItems, parentIds, signalOfWorkspace]);
  const statusAnnouncement = useSidebarStatusAnnouncement(announcedRows);
  // Repository filtering also bounds Back/Forward destinations; collapse does
  // not remove a destination from history.
  // Child workspaces under a collapsed parent stay history destinations,
  // bounded by the same repository, placement and list filters.
  const historyWorkspaces = useMemo(() => {
    if (!realWorkspaces.some(workspace => workspace.parentWorkspaceId)) return navigableWorkspaces;
    const allExpanded = new Set(realWorkspaces.map(workspace => workspace.id));
    return sidebarWorkspaceItems(withoutHiddenSections(buildSections(allExpanded), sectionLayout.hidden, keepWorkspaceId).flatMap(section => section.entries))
      .flatMap(item => item.kind === "workspace" ? [item.workspace] : []);
  }, [buildSections, keepWorkspaceId, navigableWorkspaces, realWorkspaces, sectionLayout.hidden]);
  const historyScope = useMemo<SidebarHistoryScope>(() => ({
    projects,
    workspaces: historyWorkspaces,
    pendingCreates: listedItems.flatMap(item => item.kind === "pending" ? [item.pending] : []),
  }), [listedItems, historyWorkspaces, projects]);
  // Workspace tabs open destinations the way this sidebar does, but a tab
  // outlives the sidebar's filters: it resolves against every workspace the
  // organization lists, and only a loaded list may close it.
  const tabScope = useMemo<SidebarHistoryScope>(() => ({
    projects,
    workspaces: liveVisibleWorkspaces,
    pendingCreates: historyScope.pendingCreates,
  }), [historyScope.pendingCreates, liveVisibleWorkspaces, projects]);
  const { workspaces: archivedWorkspaces, localComplete: archivesComplete } = useArchivedWorkspaceRows();
  const archivingRows = usePendingWorkspacesStore((state) => state.archivingRows);
  const tabHistory = useMemo(() => ({
    workspaces: filterRowsForOrganization([
      ...selectArchivingRows({ archivingRows }).filter((row) => row.placement !== "remote"),
      ...selectWorkspaceHistory(listedWorkspaces, archivedWorkspaces),
    ], activeOrganization),
    loading: !archivesComplete,
  }), [activeOrganization, archivedWorkspaces, archivesComplete, archivingRows, listedWorkspaces]);
  useEffect(() => {
    connectShellTabs({ scope: tabScope, workspaces: liveVisibleWorkspaces, history: tabHistory, loading: liveLoading, navigator: { dispatch, openWorkspace } });
  }, [tabScope, liveVisibleWorkspaces, tabHistory, liveLoading, dispatch, openWorkspace]);

  // A cold repository switch is allowed to publish its remembered folder
  // before the workspace list settles. Only a completed exact-key snapshot may
  // invalidate that identity; when it proves the worktree was deleted, open
  // another worktree or its repository page (never an initial-cache guess).
  useEffect(() => {
    if (
      activePage !== "workspace" ||
      !activeFolder ||
      !activeProject ||
      activeProjectLoading ||
      activeProjectRefreshing ||
      activeResolution.loading ||
      peekWorkspacesFor(activeProject.repoSlug) === undefined
    ) {
      return;
    }
    if (
      workspaceIsReadOnly(activeResolution.workspace) ||
      (mainWorkspace &&
        findWorkspaceForFolder(activeFolder, [mainWorkspace])) ||
      findWorkspaceForFolder(activeFolder, activeProjectAccessibleWorkspaces)
    ) {
      if (
        useWorkspaceStore.getState().pendingWorkspaceValidationFolder ===
        activeFolder
      ) {
        dispatch({ type: "CONFIRM_WORKSPACE_TARGET", folder: activeFolder });
      }
      return;
    }
    // Optimistic create in flight: the active folder is an announced worktree
    // whose row hasn't landed in the list yet — bouncing to main here would
    // yank the user off the "Setting up workspace" surface they just opened.
    // The exact create intent clears on authoritative publication/rollback, so
    // this guard cannot be held by Workbench's separate presentation settling.
    if (activeFolderProvisioning) return;
    // A slow create (past the ~60s settling cap) whose real row hasn't landed
    // yet must not be bounced to main — its placeholder create is still in
    // flight, so the announced path is legitimate even though it isn't listed.
    if (allPendingCreates.some((c) => c.path === activeFolder)) return;
    // A Cloud workspace the catalog still has isn't deleted. It can have moved to another project, whose list
    // doesn't hold it yet.
    if (findWorkspaceForFolder(activeFolder, filterRowsForOrganization(getCloudWorkspaceRows(), activeOrganization))) return;
    const destination = resolveRepoWorkspaceDestination({
      project: activeProject,
      rememberedFolder: activeFolder,
      cachedWorkspaces: activeProjectAccessibleWorkspaces,
    });
    if (destination) openWorkspace(destination);
    else
      dispatch({
        type: "OPEN_REPO_PAGE",
        projectId: activeProject.id,
        view: "workspaces",
      });
  }, [
    activeFolder,
    activeFolderProvisioning,
    activeOrganization,
    activeResolution.loading,
    activeResolution.workspace,
    activePage,
    activeProject,
    activeProjectAccessibleWorkspaces,
    allPendingCreates,
    dispatch,
    activeProjectLoading,
    activeProjectRefreshing,
    mainWorkspace,
    openWorkspace,
  ]);

  const activeWorkspaceId = useMemo(() => {
    if (activePage !== "workspace" || !activeFolder) return null;
    const visible = listedItems.flatMap((item) =>
      item.kind === "workspace" ? [item.workspace] : [],
    );
    const engineWorkspace = findWorkspaceForFolder(activeFolder, visible);
    if (engineWorkspace) return engineWorkspace.id;
    // Reuse the normalized folder resolver for `/private/var` ↔ `/var` and
    // chats rooted in a subdirectory of main. A raw prefix check would leave
    // the main row inactive for those otherwise-valid paths.
    const insideMainCheckout = mainWorkspace
      ? !!findWorkspaceForFolder(activeFolder, [mainWorkspace])
      : false;
    return mainWorkspace && insideMainCheckout ? mainWorkspace.id : null;
  }, [activeFolder, activePage, listedItems, mainWorkspace]);
  const activePendingCreate = useMemo(() => {
    if (activePage !== "workspace") return null;
    return (
      dedupedPendingCreates.find(
        (pending) => !!pending.path && pending.path === activeFolder,
      ) ?? null
    );
  }, [activeFolder, activePage, dedupedPendingCreates]);
  // A create publishes its destination before the engine-managed Workspace row
  // exists. Use the optimistic token until that row replaces it so the selected
  // row is revealable for the entire transition.
  const activeSelectionKey =
    activeWorkspaceId ?? activePendingCreate?.token ??
    (activePage === "workspace" && isRemoteDestinationValue(remote?.activeKey) ? remote?.activeKey ?? null : null);

  const collapsedRepositories = useCollapsedRepositories();

  // Dashboard cards, deep links and new creates can select a workspace the
  // sidebar did not click. Reveal its row before paint — scrolling only the
  // list, never an overflow-hidden ancestor as scrollIntoView would. Each
  // selection (per presentation) is revealed ONCE, retrying until its row
  // exists; unrelated rows arriving later never pull a list the user scrolled
  // back to the selection.
  const listRef = useRef<HTMLDivElement | null>(null);
  const revealedSelectionRef = useRef<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const registerRow = useCallback(
    (key: string, node: HTMLDivElement | null) => {
      if (node) rowRefs.current.set(key, node);
      else rowRefs.current.delete(key);
    },
    [],
  );
  const listIdentity = useMemo(
    () => listedItems.map((item) => item.key).join(","),
    [listedItems],
  );
  useLayoutEffect(() => {
    if (!activeSelectionKey) {
      revealedSelectionRef.current = null;
      return;
    }
    if (hidden) return;
    const revealKey = `${listFilter}:${activeSelectionKey}`;
    if (revealedSelectionRef.current === revealKey) return;
    const list = listRef.current;
    const row = rowRefs.current.get(activeSelectionKey);
    // Rows have no place while a header is held.
    if (!list || !row || list.querySelector("[data-sidebar-moving]")) return;
    revealedSelectionRef.current = revealKey;
    const listRect = list.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const next = sidebarScrollTopToReveal({
      scrollTop: list.scrollTop,
      viewportTop: listRect.top,
      viewportBottom: listRect.bottom,
      itemTop: rowRect.top,
      itemBottom: rowRect.bottom,
    });
    if (next !== list.scrollTop) list.scrollTop = next;
  }, [activeSelectionKey, hidden, listFilter, listIdentity]);

  const handleSelectFilter = useCallback(
    (filter: SidebarWorkspaceListFilter) =>
      dispatch({ type: "SET_WORKSPACE_LIST_FILTER", filter }),
    [dispatch],
  );

  const openMachineWorkspace = useCallback((key: string) => {
    const row = pairedRows.find(row => row.key === key);
    if (row && remoteMachines().includes(row.machine) && remote?.organizationId === getActiveOrganizationIdSnapshot()) remote.onOpen(key);
  }, [pairedRows, remote]);
  const handleSelectWorkspace = useCallback(
    (workspace: Workspace) => {
      if (isRemoteDestinationValue(workspace.path)) return openMachineWorkspace(workspace.path);
      trackWorkspaceOpened({
        isWorktree: !isLocalMainWorkspace(workspace),
        status: workspace.status,
      });
      openWorkspace(workspace);
    },
    [openMachineWorkspace, openWorkspace],
  );

  const handleCreateWorkspace = useCallback(
    () => { if (!createIsBusy()) openDispatcher(createProject() ?? undefined); },
    [createProject, openDispatcher],
  );
  const handleCreateInSection = useCallback((sectionId: OwnSectionId) => {
    // A workspace on another computer can't be in a section, so an unsent message there stays where it is.
    if (!createIsBusy()) openDispatcher((draftTarget?.placement === "remote" ? contextProject?.id : createProject()) ?? undefined, sectionId);
  }, [contextProject?.id, createProject, draftTarget?.placement, openDispatcher]);
  const collapsedSections = useMemo<readonly string[]>(
    () => [...preferences.view.collapsedSections, ...personSections.flatMap(section => section.collapsed ? [section.id] : [])],
    [personSections, preferences.view.collapsedSections],
  );
  // ⌥⌘↑/↓ follow the rows on screen: a collapsed section, repository or group
  // hides its other workspaces from them, as from view.
  const drawnWorkspaces = useMemo(
    () => sidebarDrawnItems(sections, {
      collapsedSections,
      collapsedGroups: view.collapsedGroups,
      collapsedRepositories,
      activeSelectionKey,
    }).flatMap(item => item.kind === "workspace" ? [item.workspace] : item.kind === "machine" ? [item.row.workspace] : []),
    [sections, collapsedSections, view.collapsedGroups, collapsedRepositories, activeSelectionKey],
  );
  // ⇧⌘U and its palette row reach the workspaces that the badges count: the
  // selected owner's in every shown placement, past repository and status
  // filters, grouping and collapsed sections. A chat on another computer opens
  // as a click on its notification does.
  useEffect(() => {
    connectNextChatNeedingYou({
      organizationId: ownerOrganizationId,
      workspaces: countedWorkspaces,
      open: (workspace, chatId) => isRemoteDestinationValue(chatId) ? void openNotifiedChat({ chatId }) : openWorkspace(workspace, { chatId }),
    });
    return () => connectNextChatNeedingYou(null);
  }, [countedWorkspaces, openWorkspace, ownerOrganizationId]);
  const handleNewTab = useCallback(
    () => { if (!createIsBusy()) openNewShellTab(createProject()); },
    [createProject],
  );
  // ⇧⌘N does the same with its branch and pull request picker open.
  const handleNewTabFromSource = useCallback(() => {
    requestCreateFromSource(contextProject?.id ?? null);
    openNewShellTab(contextProject?.id ?? null);
  }, [contextProject?.id]);
  useWorkspaceNavigationHotkeys({
    workspaces: drawnWorkspaces,
    onSelect: handleSelectWorkspace,
    onCreate: handleNewTab,
    onCreateFromSource: handleNewTabFromSource,
  });

  const handlePrefetchWorkspace = useCallback(
    (workspace: WorkspaceNavigationTarget) => {
      // Warm the workbench and the existing conversation together.
      prefetchWorkspaceSurface(workspace);
      const state = useWorkspaceStore.getState();
      const chatId =
        newestUnreadChatInFolder(state.chats, workspace.path) ??
        selectChatToRestoreForFolder(state, workspace.path);
      if (chatId) {
        void sessions.hydrateChat(chatId);
        prepareChatView(chatId);
      }
    },
    [sessions],
  );

  const handleArchiveWorkspace = useCallback(
    (workspace: Workspace) => void archiveWorkspace(workspace),
    [archiveWorkspace],
  );

  const pendingOnly =
    pendingProject &&
    !projects.some((project) => project.repoRoot === pendingProject.root)
      ? pendingProject
      : null;
  // The repository page validates its target like MainShellBody does: a
  // removed repository reads as the Dashboard it falls back to.
  const effectiveActivePage =
    activePage === "repo" &&
    !projects.some((project) => project.id === activeRepoId)
      ? "dashboard"
      : activePage;

  const { live: resourceSummary, cached: cachedResourceSlot } = useAppSidebarResourceSlot();
  const collapsed = useSidebarCollapsed();
  const { windowControls, rail, sidebarAvailable } = useShellSlots();
  const docked = sidebarAvailable && !collapsed;
  // Like the column (shell-frame.tsx), the title bar segment eases only when
  // the sidebar folds, never when the page changes in or out of one.
  const availableBefore = useRef(sidebarAvailable);
  const segmentAnimates = sidebarCollapseAnimates() && availableBefore.current === sidebarAvailable;
  useEffect(() => {
    availableBefore.current = sidebarAvailable;
  }, [sidebarAvailable]);
  const peeking = sidebarPeekShown(useSidebarPeekPhase());
  // The list can peek wherever it is not on screen, except over Settings'
  // own section nav.
  // Bots fills the column with its own list, as Settings does with its nav.
  const canPeek = activePage !== "settings" && activePage !== "bots" && activePage !== "drive" && !docked;
  const botsAvailable = useBotsAvailable();
  const railPage: RailPage =
    effectiveActivePage === "dashboard" || effectiveActivePage === "customize" || effectiveActivePage === "bots" || effectiveActivePage === "drive" || effectiveActivePage === "settings"
      ? effectiveActivePage
      : effectiveActivePage === "create" ? null : "workspaces";
  const profileSession: ProfileSession | null = isLocalDevelopment()
    ? null
    : authStatus === "authenticated"
      ? { action: "log-out", run: () => void signOut() }
      : authStatus === "unauthenticated"
        ? { action: "sign-in", run: () => void startBrowserSignIn() }
        : null;
  const sidebarWidthCss = useAppSidebarWidthCss();
  const displayName = session?.user.name ?? null;

  const newSection = useNewSectionDraft();
  const sectionAnnouncement = useSectionAnnouncement();
  const listOnPage = sidebarAvailable && activePage !== "settings" && activePage !== "bots" && activePage !== "drive";
  useLayoutEffect(
    () => setShownSections({ owner: filterOwner, onPage: listOnPage, onScreen: !hidden }),
    [filterOwner, hidden, listOnPage],
  );

  const archivedStatusGroup = groupingId === "status" &&
    !(view.hiddenGroups.status ?? []).includes(ARCHIVED_STATUS_GROUP.key);
  const listFiltered = repositoryIds.length > 0 || hiddenPlacements.length > 0 || sidebarViewFilters(preferences.view);
  // A new section is named where it will stand.
  const places = arrangeSections([...personSections, { id: NEW_SECTION_ID }], sectionLayout.order), above = new Set<string | null>(places.slice(0, places.indexOf(NEW_SECTION_ID)));
  const newSectionIndex = sections.findIndex(({ id }) => !above.has(id));
  // All but My workspaces, which is always last.
  const sectionPlaces = sections.slice(0, -1).map(({ id, label }) => ({ id: id!, label }));
  // The filter menu sits on the first header, whichever that is now. Its own
  // element moves between them, so filtering a section away, or bringing one
  // back above it, doesn't close the menu that did it.
  const [menuElement] = useState(() => {
    const element = typeof document === "undefined" ? null : document.createElement("span");
    if (element) element.className = "contents";
    return element;
  });
  const menuSlot = useCallback((slot: HTMLElement | null) => { if (menuElement) slot?.append(menuElement); }, [menuElement]);
  const workspaceMenu = hidden ? null : (
    <SidebarWorkspaceMenu
      key={filterOwner}
      active={!hidden}
      projects={projects}
      grouping={listFilter}
      sort={preferences.sort}
      view={preferences.view}
      repositoryIds={repositoryIds}
      sharing={sharing}
      counts={menuCounts}
      groups={menuGroups}
      sections={{
        items: menuSections,
        hidden: sectionLayout.hidden,
        own: personSections.length,
        off: sectionLayout.off,
        applied: sectionLayoutChanged(personSections, sectionLayout),
        full: personSections.length >= SECTION_LIMIT ? SECTION_LIMIT_REASON : null,
        onReorder: (keys, moved) => moveSection(filterOwner, menuSections.slice(0, -1).map(({ key, label }) => ({ id: key, label })), moved, keys.indexOf(moved)),
        onToggleHidden: (key, hidden) => setSectionHidden(filterOwner, key as MovableSectionId, menuSections.find(item => item.key === key)?.label ?? "", hidden),
        onOffChange: off => setSectionsOff(filterOwner, off),
        onCreate: () => startNewSection(filterOwner),
        onReset: () => resetSections(filterOwner),
      }}
      onGroupingChange={handleSelectFilter}
      onSortChange={setSidebarWorkspaceSort}
      onRepositoryIdsChange={ids => setSidebarRepositoryIds(filterOwner, ids)}
      {...(unifiedPlacements ? {
        hiddenPlacements,
        onHiddenPlacementsChange: (hidden: readonly ("local" | "cloud")[]) => setSidebarHiddenPlacements(filterOwner, hidden),
      } : {})}
    />
  );

  // A group's rows, or its sub-groups' headers and rows. A collapsed group or
  // sub-group keeps the open workspace visible.
  const renderGroupRows = (
    groupId: string,
    collapseKey: string,
    items: readonly SidebarWorkspaceItem[],
    subgroups: SidebarWorkspaceEntryWithGroups["subgroups"],
    collapsed: boolean,
    underRepository: boolean,
  ) => {
    if (!subgroups || collapsed) {
      return visibleRepositoryItems(items, collapsed, activeSelectionKey).map(item => renderItem(item, true, underRepository));
    }
    return subgroups.map(subgroup => {
      const subKey = `${collapseKey}/${subgroup.key}`;
      const subCollapsed = view.collapsedGroups.includes(subKey);
      const subId = `${groupId}-${subgroup.key.replace(/[^a-z0-9-]/gi, "-")}`;
      return (
        <React.Fragment key={subKey}>
          <SidebarGroupHeader
            level="subgroup"
            label={subgroup.label}
            count={subgroup.items.length}
            icon={subgroup.project ? <RepositoryIcon project={subgroup.project} className={REPOSITORY_ICON_CHIP_CLS} /> : undefined}
            expanded={!subCollapsed}
            controls={subId}
            onToggle={() => setSidebarGroupCollapsed(subKey, !subCollapsed)}
            data-sidebar-subgroup={subKey}
          />
          <div id={subId} role="group" aria-label={`${subgroup.label} workspaces`} className="flex flex-col gap-0.5 empty:hidden">
            {visibleRepositoryItems(subgroup.items, subCollapsed, activeSelectionKey)
              .map(item => renderItem(item, true, underRepository || !!subgroup.project))}
          </div>
        </React.Fragment>
      );
    });
  };

  const renderMachine = (row: MachineWorkspace, grouped: boolean) => (
    <SidebarWorkspaceRow key={row.key} workspace={row.workspace} machine={row.machine} mayShare={row.mayShare}
      active={remote?.activeKey === row.key} grouped={grouped} surfaceActive={!hidden}
      compact={preferences.view.compact} chatIds={EMPTY_WORKSPACE_CHAT_IDS} repositoryLead
      project={projects.find(project => project.id === row.projectId) ?? null} repositoryName={row.repository.name} onArchive={handleArchiveWorkspace} onPrefetch={() => {}} rowRef={(node) => registerRow(row.key, node)}
      onSelect={() => openMachineWorkspace(row.key)} />
  );

  const renderMachineGroup = ({ key, label, rows }: MachineGroup) => {
    const collapsed = view.collapsedGroups.includes(key), groupId = `sidebar-${key.replace(/[^a-z0-9-]/gi, "-")}`;
    return (
      <React.Fragment key={key}>
        <SidebarGroupHeader level="group" label={label} count={rows.length} expanded={!collapsed} controls={groupId}
          onToggle={() => setSidebarGroupCollapsed(key, !collapsed)} data-sidebar-group={key} />
        <div id={groupId} role="group" aria-label={`${label} workspaces`} className="flex flex-col gap-0.5 empty:hidden">
          {rows.filter(row => !collapsed || row.key === remote?.activeKey).map(row => renderMachine(row, true))}
        </div>
      </React.Fragment>
    );
  };

  /** A section that goes away takes the keyboard's focus with it: the header that comes in its place gets it. */
  const focusHeaderAt = (index: number) => {
    if (getLastInputModality() !== "keyboard") return;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-place] > :first-child [aria-controls]")[index]?.focus();
    });
  };

  // Each section shows its own groups, in the one order that all of them share.
  const moveHeader = (group: SidebarMovable, place: SidebarPlace) => {
    if (group.list === SECTIONS_MOVE_LIST) placeSection(filterOwner, group.key, place);
    else if (groupingId) setSidebarGroupOrder(groupingId, sidebarGroupOrderAfterMove({ groupingId, view, projects, unifiedPlacements }, group.key, place));
  };

  const onRowPress = useSidebarRowDrag({
    scrollerRef: listRef,
    active: !hidden && (docked || peeking),
    placesOf: workspaceId => {
      const workspace = realWorkspaces.find(row => row.id === workspaceId);
      if (!workspace) return new Set();
      const pinned = workspacePinned(workspace), placed = pinned === true || ownSectionLookup(listedOwnSections)(workspace) !== null;
      // The list as it would be with this row put nowhere, every child in sight.
      const without = placed ? buildSections(new Set(realWorkspaces.map(row => row.id)),
        { sectionOf: row => row.id === workspaceId ? sharing ? sharingOwnerOf(row) : "mine" : sectionOf(row) }) : [];
      const back = sectionHolding(without, workspaceId);
      return sidebarRowPlaces({ own: sectionWorkspaceId(workspace) === null ? [] : listedOwnSections.map(({ id }) => id), pinned, placed, back: back ? back.id ?? "mine" : null });
    },
    onDrop: (workspaceId, place) => {
      const workspace = realWorkspaces.find(row => row.id === workspaceId), own = listedOwnSections.find(({ id }) => id === place);
      if (!workspace) return;
      if (own) moveToSection(filterOwner, workspace, own);
      else if (place === "pinned") void pinWorkspace(workspace, true);
      else takeOutOfSections(filterOwner, workspace);
    },
  });

  const renderEntry = (entry: SidebarWorkspaceEntry, section: string | null, several: boolean) => {
    const movableAs = (label: string): SidebarMovable | undefined => {
      const key = several ? sidebarEntryGroupKey(entry) : null;
      return key === null ? undefined : { list: `groups:${section ?? "mine"}`, key, label };
    };
    if (entry.kind === "row") {
      return renderItem(entry.item, false);
    }
    if (entry.kind === "group") {
      const collapsed = entry.concealed || view.collapsedGroups.includes(entry.key);
      const groupId = `sidebar-${section ? `${section}-` : ""}${entry.key.replace(/[^a-z0-9-]/gi, "-")}`;
      return (
        <React.Fragment key={entry.key}>
          <SidebarGroupHeader
            level="group"
            label={entry.label}
            count={entry.items.length}
            expanded={!collapsed}
            controls={groupId}
            onToggle={() => setSidebarGroupCollapsed(entry.key, !collapsed)}
            movable={movableAs(entry.label)}
            data-sidebar-group={entry.key}
          />
          <div id={groupId} role="group" aria-label={`${entry.label} workspaces`}
            className="flex flex-col gap-0.5 empty:hidden">
            {renderGroupRows(groupId, entry.key, entry.items, entry.subgroups, collapsed, false)}
          </div>
        </React.Fragment>
      );
    }
    if (entry.kind === "folder") {
      const selected =
        effectiveActivePage === "repo" &&
        activeRepoId === entry.project.id;
      const prefetch = () =>
        prefetchSettingsForRepo(entry.project.repoRoot);
      return (
        <Button
          key={entry.key}
          type="button"
          variant="ghost"
          className={SIDEBAR_ENTRY_CLS}
          data-sidebar-folder={entry.project.id}
          data-state={selected ? "active" : "inactive"}
          aria-current={selected ? "page" : undefined}
          onPointerEnter={prefetch}
          onFocus={prefetch}
          onClick={() =>
            dispatch({
              type: "OPEN_REPO_PAGE",
              projectId: entry.project.id,
            })
          }
        >
          {/* The 16px box puts the name on the rows' 40px column. */}
          <span className={cn("inline-flex size-4 shrink-0 items-center justify-center", selected ? "text-fg2" : "text-fg3")} aria-hidden="true">
            <Folder strokeWidth={1.5} />
          </span>
          <span className="truncate">{entry.project.name}</span>
        </Button>
      );
    }
    const groupId = `sidebar-${section ? `${section}-` : ""}repository-${entry.project.id}`;
    const collapseKey = repositoryCollapseKey(section, entry.project.id);
    const collapsed = entry.concealed || collapsedRepositories.has(collapseKey);
    const paired = !entry.concealed && (!section || section === "mine")
      ? unplacedRows.filter(row => row.projectId === entry.project.id) : [];
    return (
      <React.Fragment key={entry.key}>
        <SidebarRepositoryHeader
          project={entry.project}
          name={entry.name}
          count={entry.items.length + paired.length}
          collapsed={collapsed}
          active={
            effectiveActivePage === "repo" &&
            activeRepoId === entry.project.id
          }
          opening={openingRoot === entry.project.repoRoot}
          groupId={groupId}
          movable={movableAs(entry.name)}
          sectionId={isOwnSectionId(section) ? section : null}
          onToggle={() => setRepositoryCollapsed(collapseKey, !collapsedRepositories.has(collapseKey))}
        />
        <div
          id={groupId}
          role="group"
          aria-label={`${entry.name} workspaces`}
          className="flex flex-col gap-0.5 empty:hidden"
        >
          {/* Section-scoped, like group keys: collapsing a sub-group in one section leaves the others. */}
          {renderGroupRows(groupId, `${section ? `${section}:` : ""}repository:${entry.project.id}`, entry.items, entry.subgroups, collapsed, true)}
          {paired.filter(row => !collapsed || row.key === remote?.activeKey).map(row => renderMachine(row, true))}
        </div>
      </React.Fragment>
    );
  };

  // Under a repository header the logo would only repeat the header, so the
  // row's lead carries its loader or dot instead; a child from another
  // repository than its parent keeps its logo to say where it lives.
  const repositoryOf = (project: Project) => project.repoSlug ?? project.id;
  const childOfAnotherRepository = (item: Extract<SidebarWorkspaceItem, { kind: "workspace" }>) => {
    const parentId = item.workspace.parentWorkspaceId;
    if (!parentId) return false;
    const parent = realWorkspaces.find((workspace) => workspace.id === parentId);
    const parentProject = parent ? findProjectForFolder(parent.repoRoot, projects) : null;
    return !!parentProject && repositoryOf(parentProject) !== repositoryOf(item.project);
  };

  const renderItem = (item: SidebarWorkspaceItem, grouped: boolean, underRepository = false) => {
    const selectionKey = sidebarItemSelectionKey(item);
    const active = activeSelectionKey === selectionKey;
    if (item.kind === "machine") return renderMachine(item.row, grouped);
    return item.kind === "workspace" ? nestedWorkspaceRow(item, (
      <SidebarWorkspaceRow
        key={item.key}
        workspace={item.workspace}
        project={item.project}
        repositoryName={isCloudWorkspace(item.project.repoRoot)
          ? projectDisplayName(item.project, unifiedPlacements ? projectGroupLookup(projects) : null) : undefined}
        grouped={grouped}
        active={active}
        surfaceActive={!hidden}
        previewOwner={filterOwner}
        activeAt={activeAtByWorkspaceId.get(item.workspace.id)}
        chatIds={
          chatIdsByWorkspace.get(item.workspace.id) ?? EMPTY_WORKSPACE_CHAT_IDS
        }
        activityChatIds={
          activityIdsByWorkspace.get(item.workspace.id) ?? EMPTY_WORKSPACE_CHAT_IDS
        }
        draftChatIds={
          draftIdsByWorkspace.get(item.workspace.id) ?? EMPTY_WORKSPACE_CHAT_IDS
        }
        compact={preferences.view.compact}
        showProjectName={preferences.view.showProjectName && !preferences.view.compact}
        depth={item.depth}
        sameProjectAsParent={item.sameProjectAsParent}
        repositoryLead={underRepository && !childOfAnotherRepository(item)}
        folded={foldedStatus(item, signalOfWorkspace)}
        childCount={item.childCount}
        childrenExpanded={item.expanded}
        onToggleChildren={item.childCount ? () => toggleChildWorkspaces(item.workspace.id) : undefined}
        onSelect={handleSelectWorkspace}
        onPrefetch={handlePrefetchWorkspace}
        onArchive={handleArchiveWorkspace}
        rowRef={(node) => registerRow(selectionKey, node)}
        onOpenSettings={
          item.project.isGitRepository === false
            ? () =>
                dispatch({ type: "OPEN_REPO_PAGE", projectId: item.project.id })
            : undefined
        }
      />
    )) : (
      <PendingSidebarWorkspaceRow
        key={item.key}
        kind={item.pending.kind}
        project={item.project}
        projectInteractive={item.pending.placement !== "cloud"}
        cloud={item.pending.placement === "cloud"}
        grouped={grouped}
        label={
          item.pending.label ?? (item.pending.branch
            ? branchDisplayName(item.pending.branch)
            : "New workspace")
        }
        active={active}
        compact={preferences.view.compact}
        rowRef={(node) => registerRow(selectionKey, node)}
      />
    );
  };

  return (
    <div
      id={APP_SIDEBAR_ID}
      {...(hidden ? { inert: "" } : {})}
      aria-hidden={hidden || undefined}
      className={cn(
        "relative flex min-w-0 flex-1",
        // Out of flow and invisible rather than display:none, which would
        // reset the workspace list's scroll offset while Settings is open.
        hidden && "pointer-events-none invisible absolute inset-0",
      )}
      data-app-sidebar=""
    >
      {/* The title bar's leading segment (shell-frame.tsx): the macOS traffic
          lights sit in its first 80px (trafficLightPosition in
          electron/main.ts), the panel-left toggle right after them. Open, it
          spans the sidebar so resources, Back and Forward end at its edge;
          collapsed, they follow the toggle. Reserve the native resource slot
          while Electron is attaching the bridge. */}
      {windowControls && createPortal(
        <div
          data-tauri-drag-region
          data-window-controls=""
          className={cn("flex h-full shrink-0 items-center gap-0.5 pr-1.5", segmentAnimates && "duration-slow ease-move transition-[min-width] motion-reduce:transition-none")}
          style={{ minWidth: docked ? `calc(${SHELL_RAIL_PX}px + ${sidebarWidthCss})` : 0 }}
        >
          <div className={TRAFFIC_LIGHT_RESERVE_CLS} aria-hidden="true" />
          <SidebarToggleButton collapsed={!docked} unavailable={!sidebarAvailable} />
          <div className="ml-auto flex h-full shrink-0 items-center gap-0.5">
            {/* A peek leaves the title bar exactly as it was. */}
            {!hidden && !peeking && (
              <ResourceMonitor displayOnly={cachedResourceSlot && !resourceSummary} />
            )}
            {/* Settings is never a sidebar history entry; there the buttons
                step through the Settings pages instead. */}
            {activePage === "settings" ? (
              <SettingsHistoryButtons />
            ) : (
              <SidebarHistoryButtons
                scope={historyScope}
                onPrefetchWorkspace={handlePrefetchWorkspace}
              />
            )}
          </div>
        </div>,
        windowControls,
      )}
      {rail && createPortal(
        <ShellRail
          page={railPage}
          organization={
            <OrganizationSwitcher
              variant="rail"
              triggerClassName={RAIL_ITEM_CLS}
              onOrganizationChanged={restoreOrganizationDestination}
            />
          }
          profile={
            <ProfileMenu
              className={cn(RAIL_ITEM_CLS, "rounded-full")}
              name={displayName}
              email={email}
              session={profileSession}
            />
          }
          createDraft={showCreateDraft}
          workspacesAttention={workspacesAttention}
          onHome={() => dispatch({ type: "SET_ACTIVE_PAGE", page: "dashboard" })}
          onCustomize={() => dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" })}
          onDrive={driveAvailable ? () => dispatch({ type: "SET_ACTIVE_PAGE", page: "drive" }) : undefined}
          onBots={botsAvailable ? () => dispatch({ type: "SET_ACTIVE_PAGE", page: "bots" }) : undefined}
          onCreate={handleCreateWorkspace}
          workspacesOpen={peeking}
          workspacesTooltip={!peeking}
          onWorkspacesPointerEnter={() => {
            if (canPeek) enterPeekIcon();
          }}
          onWorkspacesPointerLeave={leavePeekIcon}
          onWorkspaces={() => {
            // The sidebar belongs to Workspaces: dock or fold it where the
            // page has it, else go back to the workspace tab last on screen.
            if (listOnPage && dockSidebarPeek()) return;
            closeSidebarPeek({ instant: true });
            if (listOnPage) toggleSidebarCollapsed();
            else showLastWorkspaceTab();
          }}
          onSearch={() => requestAppPalette("commands")}
          onSettings={() => dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" })}
        />,
        rail,
      )}
      <Surface
        as="nav"
        kind="sidebar"
        className={cn(
          "flex min-w-0 flex-1 flex-col overflow-hidden",
          // Peeking over the island, rows hover on the raised surface.
          peeking && "bg-transparent [--surface-hover:var(--bg1-raised-hover)]",
        )}
        aria-label="Workspace navigation"
      >
        <div className="sr-only" role="status" aria-live="polite" data-sidebar-status-announcer="">
          {statusAnnouncement}
        </div>
        <div className="sr-only" role="status" aria-live="polite" data-sidebar-section-announcer="">
          {sectionAnnouncement}
        </div>
        <div
          ref={listRef}
          {...folderDrop.handlers}
          onPointerDown={onRowPress}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2",
            SIDEBAR_ROW_HELD_CLS,
            folderDrop.over && cn(PROJECT_DROP_CLS, "rounded-md"),
          )}
          aria-label={
            groupedList ? "Workspaces grouped by repository"
              : listFilter === "status" ? "Workspaces grouped by status" : "Workspaces"
          }
          aria-busy={liveLoading || undefined}
          role="region"
        >
          {/* An empty group (no workspaces, or collapsed without the
              selection) drops out of the flex flow so it cannot double the
              list's 2px gap. */}
          <SidebarReorderList scrollerRef={listRef} active={!hidden && (docked || peeking)} onMove={moveHeader}>
            {sections.flatMap((section, index) => {
              const id = section.id ?? "mine";
              const collapsed = !section.concealed && collapsedSections.includes(id);
              const items = sidebarWorkspaceItems(section.entries);
              const sectionId = `sidebar-section-${id}`;
              const paired = id === "mine" ? unplacedRows : [];
              const several = section.entries.filter(entry => sidebarEntryGroupKey(entry) !== null).length > 1;
              // One that no project shown here stands for has no header to go under.
              const apart = groupingId === "repository" ? machineGroups(paired.filter(row =>
                !section.entries.some(entry => entry.kind === "repository" && !entry.concealed && entry.project.id === row.projectId))) : [];
              const personSection = personSections.find(entry => entry.id === id);
              const naming = index === newSectionIndex && newSection?.owner === filterOwner ? newSection : null;
              const first = index === 0 && !naming;
              const headerProps = {
                movable: id !== "mine" && sectionPlaces.length > 1 ? { list: SECTIONS_MOVE_LIST, key: id, label: section.label } : undefined,
                count: items.length + paired.length,
                controls: sectionId,
                actions: first ? <span ref={menuSlot} className="contents" /> : undefined,
              };
              return [
                naming && (
                  <SidebarGroupHeader
                    key={`new-${naming.id}`}
                    level="section"
                    label="New section"
                    expanded
                    controls="sidebar-section-new"
                    onToggle={() => {}}
                    actions={index === 0 ? <span ref={menuSlot} className="contents" /> : undefined}
                    className={index === 0 ? undefined : "mt-1"}
                    editor={(
                      <SidebarSectionNameInput
                        name=""
                        failure="Couldn't create section"
                        onSave={name => saveNewSection(naming, name)}
                        onDone={endNewSection}
                      />
                    )}
                    data-sidebar-section="new"
                  />
                ),
                <div
                  key={id}
                  className={cn("flex flex-col gap-0.5 rounded-md", !first && "mt-1", SIDEBAR_ROW_OVER_CLS)}
                  data-sidebar-place={id}
                >
                  {personSection ? (
                    <SidebarOwnSectionHeader
                      {...headerProps}
                      owner={filterOwner}
                      section={personSection}
                      total={!section.concealed && section.hidden?.length ? items.length + section.hidden.length : undefined}
                      filterCounts={() => sidebarFilterCounts(section.workspaces ?? [], signalOfWorkspace, islandOf)}
                      addable={() => workspacesToAdd(personSection.id)}
                      onCreate={() => handleCreateInSection(personSection.id)}
                      concealed={section.concealed}
                      onMoveUp={index > 0 ? () => moveSection(filterOwner, sectionPlaces, id, index - 1) : null}
                      onMoveDown={index < sectionPlaces.length - 1 ? () => moveSection(filterOwner, sectionPlaces, id, index + 1) : null}
                      onHide={hidden => {
                        setSectionHidden(filterOwner, personSection.id, personSection.name, hidden);
                        focusHeaderAt(index);
                      }}
                      onDelete={() => {
                        focusHeaderAt(index);
                        deleteSection(filterOwner, personSection, [...items.flatMap(item => item.kind === "workspace" ? [item.workspace] : []), ...section.hidden ?? []]
                          .map(workspace => sharing ? sharingOwnerOf(workspace) : "mine"));
                      }}
                    />
                  ) : (
                    <SidebarGroupHeader
                      {...headerProps}
                      level="section"
                      label={section.label}
                      expanded={!collapsed && !section.concealed}
                      onToggle={() => {
                        if (isOwnSectionId(id)) return;
                        if (section.concealed && id !== "mine") setSectionHidden(filterOwner, id, section.label, false);
                        setSidebarSectionCollapsed(id, !section.concealed && !collapsed);
                      }}
                      data-sidebar-section={id}
                    />
                  )}
                  <div id={sectionId} role="group" aria-label={section.label} className="flex flex-col gap-0.5 empty:hidden">
                    {personSection && !collapsed && !section.concealed && items.length === 0 && !realWorkspaces.some(workspace => sectionOf(workspace) === id) && (
                      <p className="text-fg3 truncate px-2 text-3xxs leading-7">Drag workspaces here</p>
                    )}
                    {collapsed
                      ? items.filter(item => sidebarItemSelectionKey(item) === activeSelectionKey).map(item => renderItem(item, false))
                      : section.entries.map((entry) => renderEntry(entry, section.id, several))}
                    {(collapsed || groupingId !== "repository") && paired
                      .filter(row => !collapsed || row.key === remote?.activeKey).map(row => renderMachine(row, false))}
                    {!collapsed && apart.map(renderMachineGroup)}
                    {/* Group › Status ends My workspaces with an Archived
                        group, shown until the Group menu hides it. */}
                    {id === "mine" && !collapsed && !hidden && archivedStatusGroup && (
                      <SidebarArchivedSection
                        variant="group"
                        organization={activeOrganization}
                        personalCloudApplicability={personalCloudApplicability}
                        elsewhere={remoteArchived}
                        collapsed={view.collapsedGroups.includes(ARCHIVED_GROUP_COLLAPSE_KEY)}
                        compact={preferences.view.compact}
                        showProjectName={preferences.view.showProjectName && !preferences.view.compact}
                        onToggle={(collapsed) => setSidebarGroupCollapsed(ARCHIVED_GROUP_COLLAPSE_KEY, collapsed)}
                      />
                    )}
                  </div>
                </div>,
              ];
            })}
            {preferences.view.showArchived && !hidden && groupingId !== "status" && (
              <SidebarArchivedSection
                variant="section"
                organization={activeOrganization}
                personalCloudApplicability={personalCloudApplicability}
                elsewhere={remoteArchived}
                collapsed={preferences.view.collapsedSections.includes("archived")}
                compact={preferences.view.compact}
                showProjectName={preferences.view.showProjectName && !preferences.view.compact}
                onToggle={(collapsed) => setSidebarSectionCollapsed("archived", collapsed)}
              />
            )}
            {pendingOnly && (
              <div
                className="text-fg2 flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-xs"
                role="status"
                aria-live="polite"
              >
                <span className="inline-flex size-4 shrink-0 items-center justify-center">
                  <ZerosSpinner size={14} label={`Opening ${pendingOnly.name}`} />
                </span>
                <span className="min-w-0 truncate">{pendingOnly.name}</span>
              </div>
            )}
            {(listFiltered || sections.some(section => section.hidden?.length)) && listedItems.length === 0 && remoteRows.length === 0 && !liveLoading && (
              <div className="px-2 py-2 text-xs text-fg3" role="status">
                No workspaces match these filters
              </div>
            )}
          </SidebarReorderList>
        </div>

      </Surface>
      {menuElement && workspaceMenu && createPortal(workspaceMenu, menuElement)}
    </div>
  );
}
