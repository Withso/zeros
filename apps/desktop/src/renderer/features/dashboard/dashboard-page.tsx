import { useOrganizationProjects } from "../../state/use-organization-projects";
// ──────────────────────────────────────────────────────────
// Dashboard page — shared board and list of owner-scoped workspaces
// ──────────────────────────────────────────────────────────
//
// Full-window page (peer of HistoryPage) reached via activePage === "dashboard".
// Both views share search, repository/archive filters, ordering and metadata.
// The board groups by persisted lifecycle status; archive is an independent
// flag. Rows preserve the workspace's normal open, history and lifecycle actions.

import { useCloudArchiveLine } from "../../state/cloud-retention";
import { useCloudListPending } from "../../state/cloud-list-pending";
import { projectGroupLookup } from "../../state/project-identity";
import { ArchiveLineText } from "./archive-line";
import { DashboardEmptyState } from "./dashboard-empty-state";
import { useRemoteMachines } from "../remote-hosts/remote-workspaces-sync";
import { useMachineWorkspaceList } from "../remote-hosts/machine-workspaces";
import { openRemoteWorkspace } from "../remote-hosts/open-remote-workspace";
import { useRemoteActivity } from "../remote-hosts/remote-activity";
import { NOT_CONNECTED, useRemoteChange } from "../../state/use-remote-change";
import { useRemoteWorkspaceUnread } from "../agent/chat-unread";
import { machineRows } from "../../shell/sidebar-machine-workspace";
import { NO_SIGNAL } from "../../shell/sidebar-view-model";
import { DashboardAgentStatusMark, dashboardAgentStatus, useDashboardAgentStatus } from "./dashboard-agent-status";
import type { SidebarRowStatus } from "../../shell/sidebar-workspace-row-meta";
import { workspaceNumberName } from "../../shared/lib/workspace-name";
import { useOptionalAddProject } from "../../shell/add-project-provider";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useWarmWorkspaceHistory } from "../../state/use-warm-workspace-history";
import {
  Archive as ArchiveIcon,
  ArrowUp,
  Eye,
  EyeOff,
  Ellipsis,
  FolderX,
  Folder,
  GitMerge,
  GitPullRequestArrow,
  Trash2,
  RotateCcw,
} from "lucide-react";

import { cn } from "../../shared/ui/cn";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import { toast } from "../../shared/ui/primitives/elements";
import { StatusIcon } from "../../shared/ui/primitives/status-icon";
import { WorkspaceContextMenu } from "../../shared/ui/workspace-context-menu";
import {
  LIFECYCLE_STATUSES,
  statusMeta,
} from "../../shared/lib/workspace-status";
import { resolveCardActionKind } from "../../shared/lib/workspace-card-action";
import { useActivePage, useChats } from "../../state/store";
import { Button } from "../../shared/ui/primitives/button";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "../../shared/ui/primitives/dropdown-menu";
import {
  Dialog,
  DialogContent,
  DialogBody,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../shared/ui/primitives/dialog";
import { useExperimentalFeature } from "../settings/experimental-features";
import { useShowHiddenWorkspaces } from "../settings/dashboard-settings";
import {
  AUTO_HIDE_ARCHIVE_MS,
  hideExpiredWorkspaces,
  setWorkspaceHidden,
  useWorkspaceVisibility,
  workspaceIsHidden,
} from "./workspace-visibility";
import {
  notifyWorkspacesChanged,
  commitWorkspaceArchived,
  useArchivedWorkspaces,
  useLiveWorkspaces,
} from "../../state/use-projects";
import {
  dedupePendingCreates,
  useLiveVisible,
} from "../../state/live-workspace-selectors";
import {
  usePendingCreatesAll,
  useWorkspaceArchiving,
  type PendingWorkspaceCreate,
} from "../../state/pending-workspaces";
import { useWorkspaceHasChanges } from "../../shell/pr/use-workspace-has-changes";
import { isGithubDotComRemote } from "../../shell/pr/github-url";
import { useRepositoryRemote } from "../repositories/use-repository-remote";
import { useOpenWorkspace } from "../../state/use-open-workspace";
import {
  saveDashboardRepoFilter,
  useDashboardRepoFilter,
  useDashboardPreferences,
  useDashboardByState,
  updateDashboardPreferences,
  type DashboardDisplay,
  type DashboardView,
} from "./preferences";
import {
  dashboardMachineRow,
  dashboardRowBuilder,
  dashboardRowsForArchive,
  dashboardPendingLabel,
  dashboardPendingRepository,
  filterDashboardRows,
  filterDashboardRowsBy,
  filterDashboardPending,
  type DashboardRow as BoardRow,
} from "./dashboard-model";
import { PrPill } from "../../shell/pr/pr-pill";
import { usePrIslandKind } from "../../shell/pr/pr-island-state-store";
import { usePrMergeDenied } from "../../platform/pr-merge-access";
import { mergeFailureToast } from "../../shell/pr/merge-failure-toast";
import { noticeBranchDeletion } from "../../shell/pr/branch-deletion-notice";
import { mergeButtonTooltip, usePrMergeMethods } from "../../platform/pr-merge-method";
import { allChecksHoldReason, getWaitForAllChecks } from "../settings/wait-for-all-checks";
import { workspacePrTone } from "../../shell/workspace-glyph";
import { DashboardToolbar, DashboardViewToggle } from "./dashboard-toolbar";
import { DashboardOrganizationLine } from "./dashboard-organization-line";
import {
  DashboardList,
  DashboardListRow,
  PendingDashboardListRow,
  type DashboardListMeasurement,
} from "./dashboard-list";
import {
  DashboardRepositoryIcon,
  DashboardLineChanges,
  DashboardCost,
  DashboardPlacement,
} from "./dashboard-metadata";
import { useSidebarWorkspaceActivity } from "../../shell/sidebar-workspace-activity";
import { useDocumentActive } from "../../state/use-document-active";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { prefetchWorkspaceSurface } from "../../shell/prefetch-workspace-surface";
import {
  restoreWorkspaceWithFeedback,
  useArchiveWorkspace,
} from "../../state/archive-actions";
import { formatCompactAge } from "../agent/format-age";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import {
  ghPrChecks,
  ghPrMergeDefault,
  workspaceDeleteSnapshot,
  type Workspace,
} from "../../platform/git";
import { CONTROL_PLANE_URL } from "../team/control-plane";
import { getActiveOrganizationIdSnapshot, useActiveOrganizationContext } from "../team/team-store";
import { useAuth } from "../auth/use-auth";
import { isFeatureEnabled } from "../../config/release-channel";
import { isLocalDevelopment } from "../../platform/runtime";
import { useMyUserId, useSharingOrganization } from "../../platform/team-sharing-state";
import { memberName, useOrganizationRoster } from "../../state/organization-roster";
import { useCloudWorkspaceCreators } from "../../state/cloud-workspace-creators";
import {
  archivedWorkspaceListCompleteForOrganization,
  filterRowsForOrganization,
  localWorkShowsEverywhere,
  personalCloudApplicabilityState,
} from "../team/organization-capabilities";
import { isDeviceOrganizationEntry } from "../team/personal-organization";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { useFolderWorkspaces } from "../../state/use-folder-workspaces";
import type { Project } from "../../state/projects-store";
import {
  selectWorkspaceHistory,
  workspaceIsReadOnly,
} from "../../state/workspace-history";
import { pullRequestTarget } from "../../state/workspace-repositories";

/** Stable empty list so non-Backlog columns don't allocate a new array each
 *  render (the pending placeholders only ever appear under Backlog). */
const EMPTY_PENDING_ROWS: PendingWorkspaceCreate[] = [];

// Board columns: a 16px status icon, a 13 medium label and a 12px fg3 count,
// 12px above the first card.
const COLUMN_HEAD_CLS = "mb-3 flex shrink-0 items-center gap-2";
const COLUMN_COUNT_CLS = "text-fg3 text-3xxs leading-4 tabular-nums";
// A workspace card: 12px corners on bg2 with a border1 edge; hover lifts to
// border3 + selected-bg. Content stacks 4 / 8 / 8 under the 20px top row.
const CARD_CLS =
  "border-border1 bg-bg2 hover:border-border3 hover:bg-selected-bg focus-visible:outline-accent flex cursor-pointer flex-col rounded-xl border p-3 text-left transition-colors duration-fast ease-out select-none focus-visible:outline-1 focus-visible:-outline-offset-2";
const CARD_TOP_CLS = "flex h-5 items-center gap-2";
const CARD_BRANCH_CLS = "text-fg2 min-w-0 flex-1 truncate text-xs leading-4.5";
const CARD_NUMBER_CLS = "text-fg3 text-3xxs shrink-0 leading-4.5 tabular-nums";
const CARD_TITLE_CLS = "text-fg1 mt-1 truncate text-xs leading-4.5 font-medium";
const CARD_ACTIONS_CLS = "mt-2 flex min-h-4 items-center gap-2";
const CARD_END_CLS = "text-fg3 ml-auto flex items-center gap-2 text-3xxs leading-4 tabular-nums";

const openElsewhere = (key: string) => void openRemoteWorkspace(key);

export function DashboardPage() {
  const machines = useRemoteMachines();
  const paired = machines.length > 0;
  const remote = useMachineWorkspaceList(undefined, openElsewhere);
  const { projects } = useOrganizationProjects();
  const chats = useChats();
  const { workspaces: liveWorkspaces, loading } = useLiveWorkspaces();
  const cloudListPending = useCloudListPending();
  const listedWorkspaces = useFolderWorkspaces(liveWorkspaces, projects);
  const {
    organization: activeOrganization,
    accountSnapshotConfirmed,
    accountSnapshotStatus,
    accountSnapshotError,
    reloadAccountSnapshot,
  } = useActiveOrganizationContext();
  const { status: authStatus } = useAuth();
  const accessibleLiveWorkspaces = useMemo(
    () => filterRowsForOrganization(listedWorkspaces, activeOrganization),
    [activeOrganization, listedWorkspaces],
  );
  const workspaces = useLiveVisible(accessibleLiveWorkspaces);
  const rawPending = usePendingCreatesAll();
  const allPending = useMemo(
    () => filterRowsForOrganization(rawPending, activeOrganization),
    [activeOrganization, rawPending],
  );
  const {
    workspaces: rawArchivedWorkspaces,
    localComplete: archivesLocalComplete,
    cloudComplete: archivesCloudComplete,
    loading: archivesLoading,
    error: archivesError,
    refresh: refreshArchives,
  } = useArchivedWorkspaces();
  const visibility = useWorkspaceVisibility();
  const showHidden = useShowHiddenWorkspaces();
  const [autoHide] = useExperimentalFeature(
    "hideArchivedWorkspacesAfter15Days",
  );
  const activePage = useActivePage();
  const active = useDocumentActive(activePage === "dashboard");
  const owner = !activeOrganization || isDeviceOrganizationEntry(activeOrganization)
    ? "local"
    : activeOrganization.id;
  const preferences = useDashboardPreferences();
  const includesArchives = preferences.archive !== "active";
  const personalCloudApplicability = personalCloudApplicabilityState({
    unifiedWorkspacesEnabled: isFeatureEnabled("unified-workspaces"),
    cloudWorkspacesEnabled: isFeatureEnabled("cloud-workspaces"),
    controlPlaneAvailable: Boolean(CONTROL_PLANE_URL),
    localDevelopment: isLocalDevelopment(),
    authStatus,
    accountStatus: accountSnapshotStatus,
    accountSnapshotConfirmed,
  });
  const accountSnapshotErrorForArchives = useMemo(
    () => activeOrganization?.isPersonal && personalCloudApplicability === "error"
      ? new Error(accountSnapshotError ?? "Couldn't confirm account workspace ownership")
      : null,
    [activeOrganization?.isPersonal, personalCloudApplicability, accountSnapshotError],
  );
  const archiveError = includesArchives ? archivesError ?? accountSnapshotErrorForArchives : null;
  const retryArchiveSources = () => {
    void refreshArchives();
    if (activeOrganization?.isPersonal && personalCloudApplicability === "error") void reloadAccountSnapshot();
  };
  const archiveCompleteForOwner = archivedWorkspaceListCompleteForOrganization(
    archivesLocalComplete,
    archivesCloudComplete,
    activeOrganization,
    personalCloudApplicability,
  );
  const loadingVisibleWorkspaces =
    (preferences.archive !== "archived" && (loading || cloudListPending)) ||
    (includesArchives && (archivesLoading || !archiveCompleteForOwner));
  const [search, setSearch] = useState({ owner, query: "" });
  const query = search.owner === owner ? search.query : "";
  const setQuery = (value: string) => setSearch({ owner, query: value });
  // Team sharing: By (anyone, me, a person) and the Creator's name, only for an
  // organization the server says shares; a default organization's once others share in it.
  const sharingOrganizationId =
    activeOrganization && !isDeviceOrganizationEntry(activeOrganization) ? activeOrganization.id : null;
  const sharing = useSharingOrganization(sharingOrganizationId);
  const roster = useOrganizationRoster(sharingOrganizationId, sharing && active);
  const me = useMyUserId();
  const creatorOf = useCloudWorkspaceCreators();
  const [byValue, setBy] = useDashboardByState(sharing ? sharingOrganizationId : null);
  const by = sharing ? byValue : "anyone";
  const byControl = useMemo(
    () =>
      sharing && sharingOrganizationId
        ? {
            value: byValue,
            onChange: setBy,
            people: (roster ?? []).filter((member) => member.id !== me),
            // 3B: No Creator is for the organization's owners and admins (their role, not any one row's canReassign).
            noCreator: ["owner", "admin"].includes((roster ?? []).find((member) => member.id === me)?.role ?? ""),
          }
        : undefined,
    [sharing, sharingOrganizationId, byValue, setBy, roster, me],
  );
  const ownerName = (workspace: Workspace) => {
    if (!workspace.organizationId || isDeviceOrganizationEntry(activeOrganization))
      return localWorkShowsEverywhere() ? "You" : "Local";
    const creator = sharing ? creatorOf(workspace) : null;
    if (creator) return creator === me ? "You" : memberName(roster, creator);
    return activeOrganization?.name ?? "Organization";
  };
  const [now, setNow] = useState(Date.now);
  // One deadline for the aggregate; no per-card polling. Re-evaluate on app
  // resume, and detach timers/listeners while the retained page is inactive.
  useEffect(() => {
    if (!autoHide || activePage !== "dashboard") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      const time = Date.now();
      setNow(time);
      hideExpiredWorkspaces(rawArchivedWorkspaces, time);
      const next = rawArchivedWorkspaces.reduce((deadline, workspace) => {
        if (
          workspace.archivedAt == null ||
          visibility.entries[workspace.id]?.archivedAt === workspace.archivedAt
        )
          return deadline;
        const due = workspace.archivedAt + AUTO_HIDE_ARCHIVE_MS;
        return due > time ? Math.min(deadline, due) : deadline;
      }, Infinity);
      if (Number.isFinite(next))
        timer = setTimeout(refresh, Math.min(next - time, 2_147_483_647));
    };
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [autoHide, activePage, rawArchivedWorkspaces, visibility]);
  const archivedWorkspaces = useMemo(
    () => filterRowsForOrganization(rawArchivedWorkspaces, activeOrganization),
    [activeOrganization, rawArchivedWorkspaces],
  );
  const openWorkspace = useOpenWorkspace();
  // Persist the requested repository identity. A removed/stale slug derives to
  // All projects during render, without a post-paint correction effect.
  const requestedRepoFilter = useDashboardRepoFilter();
  const repoFilter =
    requestedRepoFilter &&
    projects.some((project) => project.repoSlug === requestedRepoFilter)
      ? requestedRepoFilter
      : null;
  const setRepoFilter = saveDashboardRepoFilter;
  const showArchived = preferences.archive !== "active";
  const revealArchived = () => updateDashboardPreferences({ archive: "all" });

  const historyWorkspaces = useMemo(
    () => selectWorkspaceHistory(accessibleLiveWorkspaces, archivedWorkspaces),
    [accessibleLiveWorkspaces, archivedWorkspaces],
  );
  const activityWorkspaces = useMemo(
    () => [...workspaces, ...historyWorkspaces],
    [workspaces, historyWorkspaces],
  );
  const activity = useSidebarWorkspaceActivity(
    owner,
    activityWorkspaces,
    chats,
    active,
  );
  const projectBySlug = useMemo(
    () => new Map(projects.map((project) => [project.repoSlug, project])),
    [projects],
  );
  const projectGroupOf = useMemo(
    () => (localWorkShowsEverywhere() ? projectGroupLookup(projects) : undefined),
    [projects],
  );
  const toRow = useMemo(
    () => dashboardRowBuilder(projects, chats, activity, projectGroupOf),
    [projects, chats, activity, projectGroupOf],
  );
  const rows = useMemo(() => workspaces.map(toRow), [workspaces, toRow]);
  // As the sidebar lists them. No row asks its computer for anything.
  const ownerOrganizationId = getActiveOrganizationIdSnapshot();
  const rowsElsewhere = useCallback(
    (list: typeof remote) =>
      machineRows(list, machines, me, ownerOrganizationId, projects).map((row) =>
        dashboardMachineRow(row, toRow, projects, projectGroupOf),
      ),
    [machines, me, ownerOrganizationId, projects, toRow, projectGroupOf],
  );
  const elsewhere = useMemo(() => rowsElsewhere(remote), [remote, rowsElsewhere]);
  // With the ones whose archive is still running.
  const archivedElsewhere = useMemo(
    () => (remote?.archived?.length ? rowsElsewhere({ ...remote, rows: remote.archived }) : []),
    [remote, rowsElsewhere],
  );
  const agentStatusOf = useDashboardAgentStatus(workspaces, chats, active);
  const addProject = useOptionalAddProject();
  // In-flight optimistic creates as board placeholders, deduped against the real
  // union so a placeholder vanishes the instant its real row lands.
  const dedupedPending = useMemo(
    () => dedupePendingCreates(allPending, accessibleLiveWorkspaces),
    [accessibleLiveWorkspaces, allPending],
  );
  const pendingRows = useMemo(
    () =>
      // A pending create is the viewer's own: it hides under By = another person.
      preferences.archive === "archived" || by.startsWith("user:")
        ? EMPTY_PENDING_ROWS
        : filterDashboardPending(
            dedupedPending,
            projectBySlug,
            repoFilter,
            query,
          ),
    [dedupedPending, projectBySlug, repoFilter, query, preferences.archive, by],
  );
  // Confirmed archived and missing rows share this column. Archive intent
  // alone never inserts a row; its confirmed commit removes the live card
  // and publishes history atomically.
  const archivedRows = useMemo(
    () =>
      [...historyWorkspaces.map(toRow), ...archivedElsewhere]
        .map((row) => ({
          ...row,
          hidden: workspaceIsHidden(
            row.workspace,
            visibility,
            autoHide,
            activePage === "dashboard" ? Math.max(now, Date.now()) : now,
          ),
        }))
        .filter((row) => showHidden || !row.hidden),
    [
      historyWorkspaces,
      archivedElsewhere,
      toRow,
      visibility,
      autoHide,
      now,
      showHidden,
      activePage,
    ],
  );

  const allRows = useMemo(
    () => [...rows, ...elsewhere, ...archivedRows],
    [rows, elsewhere, archivedRows],
  );
  const visibleRows = useMemo(
    () =>
      filterDashboardRows(
        filterDashboardRowsBy(
          dashboardRowsForArchive(allRows, preferences.archive),
          by,
          me,
          (row) => (row.machine ? (row.ownerId ?? null) : creatorOf(row.workspace)),
        ),
        repoFilter,
        query,
        preferences.sort,
      ),
    [allRows, preferences.archive, preferences.sort, repoFilter, query, by, me, creatorOf],
  );
  const filteredArchived = useMemo(
    () => visibleRows.filter((row) => row.workspace.archivedAt != null),
    [visibleRows],
  );
  const byStatus = useMemo(() => {
    const map = new Map<string, BoardRow[]>();
    for (const status of LIFECYCLE_STATUSES) map.set(status.value, []);
    for (const row of visibleRows)
      if (row.workspace.archivedAt == null)
        map.get(statusMeta(row.workspace.status).value)?.push(row);
    return map;
  }, [visibleRows]);
  const showRepoChip = preferences.display.repositoryIcon;
  const count = visibleRows.length + pendingRows.length;
  const ownerNameOf = (row: BoardRow) =>
    !row.machine ? ownerName(row.workspace) : !row.ownerId || row.ownerId === me ? "You" : memberName(roster, row.ownerId);
  const renderRow = (
    row: BoardRow,
    rowIndex?: number,
    measurement?: DashboardListMeasurement,
  ) =>
    workspaceIsReadOnly(row.workspace) ? (
      <ArchivedCard
        key={row.workspace.id}
        row={row}
        showRepoChip={showRepoChip}
        active={active}
        view={preferences.view}
        display={preferences.display}
        ownerName={ownerNameOf(row)}
        rowIndex={rowIndex}
        measurement={measurement}
      />
    ) : (
      <DashboardCard
        key={row.workspace.id}
        row={row}
        showRepoChip={showRepoChip}
        active={active}
        view={preferences.view}
        display={preferences.display}
        ownerName={ownerNameOf(row)}
        agentStatus={agentStatusOf(row.workspace)}
        rowIndex={rowIndex}
        measurement={measurement}
        onOpen={() => (row.machine ? openElsewhere(row.workspace.path) : openWorkspace(row.workspace))}
        onArchived={revealArchived}
      />
    );
  return (
    <div className="bg-bg1 flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden">
      <div
        className="flex shrink-0 items-center gap-3 px-6 pt-4 pb-3"
        data-tauri-drag-region
      >
        <h1 className="text-fg1 text-base font-medium">Dashboard</h1>
        {/* The title carries no visible count; filtering still announces it. */}
        {(count > 0 || !loadingVisibleWorkspaces) && (
          <span
            className="sr-only"
            data-dashboard-count={count}
            role="status"
          >
            {`${count} ${count === 1 ? "workspace" : "workspaces"}`}
          </span>
        )}
        <DashboardViewToggle view={preferences.view} />
        <DashboardOrganizationLine organization={activeOrganization} active={active} />
      </div>
      <DashboardToolbar
        key={owner}
        preferences={preferences}
        query={query}
        onQueryChange={setQuery}
        active={active}
        by={byControl}
      />
      <div
        className="flex shrink-0 items-center gap-1 overflow-x-auto px-6 pb-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="group"
        aria-label="Filter by repository"
      >
        <FilterTab
          active={repoFilter === null}
          onClick={() => setRepoFilter(null)}
        >
          All projects
        </FilterTab>
        {projects.map((p) => (
          <FilterTab
            key={p.repoSlug}
            active={repoFilter === p.repoSlug}
            onClick={() => setRepoFilter(p.repoSlug)}
          >
            <DashboardRepositoryIcon project={p} name={p.name} pill />
            <span className="max-w-48 truncate">{p.name}</span>
          </FilterTab>
        ))}
      </div>
      {archiveError && count > 0 && (
        <div
          className="text-fg3 flex shrink-0 items-center gap-3 px-6 pb-3 text-xs"
          role="status"
        >
          <span>Couldn't load archived workspaces</span>
          <Button
            variant="ghost"
            size="compact"
            onClick={retryArchiveSources}
            aria-label="Retry loading archived workspaces"
          >
            Retry
          </Button>
        </div>
      )}
      {count === 0 ? (
        <DashboardEmptyState
          paired={paired}
          archive={preferences.archive}
          includesArchives={preferences.archive !== "active"}
          archivesComplete={archiveCompleteForOwner}
          loadingVisibleWorkspaces={loadingVisibleWorkspaces}
          archiveError={archiveError}
          query={query}
          repoFilter={repoFilter}
          refreshArchives={retryArchiveSources}
          onCreate={addProject ? () => addProject.openDispatcher() : undefined}
          onClearFilters={() => {
            setQuery("");
            setRepoFilter(null);
          }}
        />
      ) : preferences.view === "list" ? (
        <DashboardList
          rows={visibleRows}
          pending={pendingRows}
          display={preferences.display}
          active={active}
          renderRow={renderRow}
          renderPending={(pending, rowIndex) => (
            <PendingDashboardListRow
              key={pending.token}
              label={dashboardPendingLabel(pending)}
              display={preferences.display}
              rowIndex={rowIndex}
            />
          )}
        />
      ) : (
        <div
          className="zeros-hscroll min-h-0 flex-1 overflow-x-auto overflow-y-hidden pb-3"
          data-dashboard-view="board"
        >
          <div className="flex h-full min-h-0 w-max gap-4 px-6">
            {showArchived && (
              <ArchivedColumn
                rows={filteredArchived}
                archivesComplete={archiveCompleteForOwner}
                showRepoChip={showRepoChip}
                active={active}
                display={preferences.display}
                ownerName={ownerNameOf}
              />
            )}
            {preferences.archive !== "archived" &&
              LIFECYCLE_STATUSES.map((status) => {
                const items = byStatus.get(status.value) ?? [];
                const pendingHere =
                  status.value === "backlog" ? pendingRows : EMPTY_PENDING_ROWS;
                return (
                  <div
                    key={status.value}
                    className="flex h-full min-h-0 w-72 shrink-0 flex-col"
                    role="group"
                    aria-label={`${status.label} workspaces`}
                  >
                    <div className={COLUMN_HEAD_CLS}>
                      <StatusIcon status={status.value} className="size-4" />
                      <span className="text-fg1 text-xs leading-4.5 font-medium">
                        {status.label}
                      </span>
                      <span className={COLUMN_COUNT_CLS}>
                        {items.length + pendingHere.length}
                      </span>
                    </div>
                    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                      {pendingHere.map((pending) => (
                        <PendingDashboardCard
                          key={pending.token}
                          label={dashboardPendingLabel(pending)}
                          {...dashboardPendingRepository(pending, projectBySlug, projectGroupOf)}
                          showRepoChip={showRepoChip}
                        />
                      ))}
                      {items.map((row) => renderRow(row))}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}
    </div>
  );
}

function FilterTab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      aria-pressed={active}
      onClick={onClick}
      // A 28px pill; a repository icon pulls the label 4px from the edge. The
      // selected pill is Ghost's pressed fill, with no edge.
      className={cn(
        "h-7 shrink-0 gap-1.5 rounded-full px-3 has-[[data-repository-pill]]:pl-1",
        !active && "text-fg2 hover:bg-bg1-hover hover:text-fg1 font-normal",
      )}
    >
      {children}
    </Button>
  );
}

// The Archived pseudo-column — archived is an orthogonal flag, not a status, so
// it renders first (before Backlog) when the archive filter includes it.
export function ArchivedColumn({
  rows,
  archivesComplete,
  showRepoChip,
  active,
  display,
  ownerName,
}: {
  rows: BoardRow[];
  archivesComplete: boolean;
  showRepoChip: boolean;
  active: boolean;
  display: DashboardDisplay;
  ownerName: (row: BoardRow) => string;
}) {
  return (
    <div className="flex h-full min-h-0 w-72 shrink-0 flex-col">
      <div className={COLUMN_HEAD_CLS}>
        <ArchiveIcon className="text-fg3 size-4" />
        <span className="text-fg1 text-xs leading-4.5 font-medium">Archived</span>
        {archivesComplete && (
          <span className={COLUMN_COUNT_CLS}>{rows.length}</span>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {rows.map((row) => (
          <ArchivedCard
            key={row.workspace.id}
            row={row}
            showRepoChip={showRepoChip}
            active={active}
            view="board"
            display={display}
            ownerName={ownerName(row)}
          />
        ))}
      </div>
    </div>
  );
}

function ArchivedCard({
  row,
  showRepoChip,
  active,
  view,
  display,
  ownerName,
  rowIndex,
  measurement,
}: {
  row: BoardRow;
  showRepoChip: boolean;
  active: boolean;
  view: DashboardView;
  display: DashboardDisplay;
  ownerName: string;
  rowIndex?: number;
  measurement?: DashboardListMeasurement;
}) {
  const warmHistory = useWarmWorkspaceHistory();
  const w = row.workspace;
  const { machine } = row;
  // Cloud retention: why it was archived, what unarchiving restores, and when what goes.
  const archiveLine = useCloudArchiveLine(w.path);
  const [restoring, setRestoring] = useState(false);
  const [snapshotToDelete, setSnapshotToDelete] = useState<{
    archiveSnapshot: string;
    archivedAt: number;
  } | null>(null);
  const [deletingSnapshot, setDeletingSnapshot] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    if (active) return;
    setMenuOpen(false);
    setSnapshotToDelete(null);
  }, [active]);
  const openWorkspace = useOpenWorkspace();
  const deleteSnapshot = async () => {
    if (!snapshotToDelete || deletingSnapshot) return;
    setDeletingSnapshot(true);
    try {
      const workspace = await workspaceDeleteSnapshot({
        workspaceId: w.id,
        ...snapshotToDelete,
      });
      commitWorkspaceArchived(workspace);
      setSnapshotToDelete(null);
      toast.success("Saved snapshot deleted", {
        description:
          "Chats, messages, branch, and workspace history were kept.",
      });
    } catch (error) {
      toast.error("Couldn't delete the saved snapshot", {
        description:
          error instanceof Error
            ? error.message
            : "Refresh the workspace and retry.",
      });
    } finally {
      setDeletingSnapshot(false);
      notifyWorkspacesChanged(w.repoSlug);
    }
  };
  const unarchive = () => {
    if (restoring || deletingSnapshot) return;
    if (machine && !machine.connected) {
      toast.info(NOT_CONNECTED);
      return;
    }
    setRestoring(true);
    // Serialized per-id across surfaces; surfaces restore's path/branch
    // adaptations + conflicts. onSettled clears the spinner in every path.
    void restoreWorkspaceWithFeedback(w, {
      label: row.title,
      onSettled: () => setRestoring(false),
      // Navigate only after the engine confirms the restored worktree and the
      // cache has atomically moved it back to Live.
      onRestored: (result) => (machine ? openElsewhere(w.path) : openWorkspace(result.workspace)),
    });
  };
  // Nothing of one on another computer can be read, so a click brings it back.
  const open = () => (machine ? unarchive() : openWorkspace(w));
  const warm = () => {
    if (active && !machine) warmHistory(w);
  };
  const actions = (
    <>
      {w.archivedAt != null &&
        (view === "list" ? (
          <Tooltip label="Unarchive">
            <IconButton
              size="compact"
              label={`Unarchive ${row.title}`}
              onClick={unarchive}
              disabled={restoring || deletingSnapshot}
            >
              {restoring ? <ZerosSpinner size={12} /> : <RotateCcw />}
            </IconButton>
          </Tooltip>
        ) : (
          <Button
            variant="secondary"
            size="compact"
            onClick={unarchive}
            disabled={restoring || deletingSnapshot}
          >
            {restoring && <ZerosSpinner size={12} />}
            <span>{restoring ? "Restoring…" : "Unarchive"}</span>
          </Button>
        ))}
      {row.hidden && (
        <Tooltip label="Hidden workspace">
          <span
            className="text-fg3 inline-flex"
            role="img"
            aria-label="Hidden workspace"
          >
            <EyeOff className="size-3" aria-hidden="true" />
          </span>
        </Tooltip>
      )}
      {w.archivedAt != null && (
        <DropdownMenu open={active && menuOpen} onOpenChange={setMenuOpen}>
          <DropdownMenuTrigger asChild>
            <IconButton
              size="compact"
              label={`Options for ${row.title}`}
              disabled={restoring || deletingSnapshot}
            >
              <Ellipsis aria-hidden="true" />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => setWorkspaceHidden(w, !row.hidden)}
            >
              {row.hidden ? <Eye /> : <EyeOff />}
              {row.hidden ? "Unhide" : "Hide"}
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              disabled={!w.archiveSnapshot}
              onSelect={() => {
                if (w.archiveSnapshot && w.archivedAt != null)
                  setSnapshotToDelete({
                    archiveSnapshot: w.archiveSnapshot,
                    archivedAt: w.archivedAt,
                  });
              }}
            >
              <Trash2 />
              Delete saved snapshot…
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </>
  );
  return (
    <>
      {view === "list" ? (
        <DashboardListRow
          row={row}
          archiveLine={archiveLine}
          measurement={measurement}
          aria-rowindex={rowIndex}
          display={display}
          ownerName={ownerName}
          active={active}
          onOpen={open}
          onWarm={warm}
          actions={actions}
          busy={restoring || deletingSnapshot}
        />
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={machine ? `${row.title}, archived, ${machine.name}` : `Open ${row.title} history`}
          data-dashboard-workspace={w.id}
          onPointerEnter={warm}
          onFocus={warm}
          onClick={() => {
            if (active) open();
          }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget || !active) return;
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              open();
            }
          }}
          // Archived cards are outlined only: no fill until hover.
          className={cn(CARD_CLS, "bg-transparent")}
        >
          <div className={CARD_TOP_CLS}>
            {showRepoChip && (
              <DashboardRepositoryIcon
                project={row.project}
                name={row.repoName}
              />
            )}
            <span className={CARD_BRANCH_CLS}>{row.branch}</span>
            {machine && <DashboardPlacement workspace={w} machine={machine} active={active} />}
            <StatusIcon status={w.status} className="size-3.5" />
          </div>
          <div className={CARD_TITLE_CLS}>{row.title}</div>
          <div className="text-fg3 mt-1 text-xs leading-4.5">
            {w.archivedAt == null ? "Folder missing" : archiveLine
              ? <ArchiveLineText line={archiveLine} className="whitespace-normal" />
              : "Archived"}
          </div>
          <DashboardCardMetadata
            row={row}
            display={display}
            ownerName={ownerName}
            active={active}
          />
          <div
            className={CARD_ACTIONS_CLS}
            onClick={(event) => event.stopPropagation()}
          >
            {actions}
            {display.lastActive && (
              <span className={CARD_END_CLS}>
                {formatCompactAge(row.lastActiveAt)}
              </span>
            )}
          </div>
        </div>
      )}
      <Dialog
        open={active && snapshotToDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deletingSnapshot) setSnapshotToDelete(null);
        }}
      >
        <DialogContent
          showCloseButton={!deletingSnapshot}
          onClick={(event) => event.stopPropagation()}
        >
          <DialogHeader>
            <DialogTitle>
              Delete the saved snapshot for “{row.title}”?
            </DialogTitle>
          </DialogHeader>
          <DialogBody>
            <DialogDescription>
              Files stored only in this snapshot, including uncommitted files
              and attachments, will no longer be restorable from this archive.
              Chats, messages, the branch, and workspace history will be kept.
              Unarchiving afterward restores committed files only.
            </DialogDescription>
          </DialogBody>
          <DialogFooter>
            <Button
              disabled={deletingSnapshot}
              onClick={() => setSnapshotToDelete(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              disabled={deletingSnapshot}
              onClick={() => void deleteSnapshot()}
            >
              {deletingSnapshot ? "Deleting…" : "Delete saved snapshot"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function DashboardCardMetadata({
  row,
  display,
  ownerName,
  active,
}: {
  row: BoardRow;
  display: DashboardDisplay;
  ownerName: string;
  active: boolean;
}) {
  if (
    !display.repository &&
    !display.lineChanges &&
    !display.cost &&
    !display.owner
  )
    return null;
  return (
    <div className="text-fg3 text-3xxs mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 leading-4.5">
      {display.repository && (
        <span className="max-w-24 truncate" title={row.repoName}>
          {row.repoName}
        </span>
      )}
      {display.lineChanges && (
        <DashboardLineChanges workspace={row.workspace} active={active} />
      )}
      {display.cost && <DashboardCost />}
      {display.owner && (
        <span className="ml-auto max-w-24 truncate" title={ownerName}>
          {ownerName}
        </span>
      )}
    </div>
  );
}

/** A non-clickable Backlog placeholder for an in-flight optimistic create —
 *  shown until the real workspace row lands (then deduped away). NOT a synthetic
 *  Workspace, so it never enters toRow / byStatus / the lazy change probe. */

function PendingDashboardCard({
  label,
  project,
  repoName,
  showRepoChip,
}: {
  label: string;
  project: Project | null;
  repoName: string;
  showRepoChip: boolean;
}) {
  return (
    <div
      className="border-border1 bg-bg2 flex flex-col rounded-xl border p-3 text-left opacity-80 select-none"
      role="status"
      aria-live="polite"
    >
      <div className={CARD_TOP_CLS}>
        {showRepoChip && (
          <DashboardRepositoryIcon project={project} name={repoName} />
        )}
        <span className={CARD_BRANCH_CLS}>{label}</span>
        <ZerosSpinner size={14} />
      </div>
      <div className={CARD_TITLE_CLS}>Setting up workspace…</div>
    </div>
  );
}

function DashboardCard({
  row,
  showRepoChip,
  onOpen,
  onArchived,
  active,
  view,
  display,
  ownerName,
  agentStatus: listedStatus,
  rowIndex,
  measurement,
}: {
  row: BoardRow;
  showRepoChip: boolean;
  onOpen: () => void;
  onArchived: () => void;
  active: boolean;
  view: DashboardView;
  display: DashboardDisplay;
  ownerName: string;
  agentStatus: SidebarRowStatus | null;
  rowIndex?: number;
  measurement?: DashboardListMeasurement;
}) {
  const w = row.workspace;
  const number = workspaceNumberName(w);
  const archiveWorkspace = useArchiveWorkspace();
  const mutating = useWorkspaceArchiving(w.id);
  const prTarget = pullRequestTarget(w);
  const prTone = workspacePrTone(w, usePrIslandKind(prTarget, w.prNumber));
  const mergeDenied = usePrMergeDenied(prTarget, w.prNumber);
  const mergeMethods = usePrMergeMethods(prTarget, w.prNumber);
  const [busy, setBusy] = useState<null | "merge">(null);
  // Lazy, tri-state dirtiness probe (replaces the removed heavy withChanges list
  // column). `undefined` until the first probe resolves → resolveCardActionKind
  // shows NO button rather than a possibly-wrong destructive Merge.
  const localFolder = isLocalMainWorkspace(w);
  const cloud = isCloudWorkspace(w.path);
  const { machine } = row;
  const archiveThere = useRemoteChange(w.path, "workspace.archive");
  const remoteTurn = useRemoteActivity(w.path), remoteUnread = useRemoteWorkspaceUnread(w.path);
  // A computer's chats usually aren't loaded here: its stream says what they do.
  const agentStatus = machine
    ? dashboardAgentStatus({ ...NO_SIGNAL, working: remoteTurn === "working", awaiting: remoteTurn === "working" ? null : remoteTurn, unread: remoteUnread })
    : listedStatus;
  const { remoteUrl } = useRepositoryRemote(w.repoRoot, row.project?.originUrl ?? null, active && view === "board" && !localFolder && !cloud && !machine);
  const probedChanges = useWorkspaceHasChanges(
    localFolder || cloud || machine ? null : w,
    active && view === "board" && !localFolder && !cloud && !machine,
    { probeWithPr: true },
  );
  // Home is passive. A cloud card must never attach to or wake a VM for its PR action.
  const hasChanges = cloud ? undefined : probedChanges;
  // Missing or broken Git metadata keeps the workspace reachable for recovery.
  const missing = w.present === false;

  const merge = async () => {
    if (w.prNumber == null || mergeDenied) return;
    setBusy("merge");
    try {
      if (getWaitForAllChecks()) {
        const hold = allChecksHoldReason(await ghPrChecks({ workspaceId: prTarget, prNumber: w.prNumber }));
        if (hold) throw new Error(hold);
      }
      const merged = await ghPrMergeDefault({
        workspaceId: prTarget,
        prNumber: w.prNumber,
      });
      notifyWorkspacesChanged(w.repoSlug);
      toast.success(`Merged "${row.title}"`);
      noticeBranchDeletion(merged);
    } catch (err) {
      mergeFailureToast("Couldn't merge PR", err, w.prUrl, (error) => error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  const archive = async () => {
    if (mutating) return;
    await archiveWorkspace(w, { label: row.title, onArchived });
  };

  // The card's action mirrors the workspace's OWN state machine — resolved by the
  // pure, unit-tested `resolveCardActionKind` (git + PR reality + disk presence,
  // NOT the kanban column) — then mapped here to a label/icon/handler. Prompt-
  // style actions (create-pr, commit-and-push, ready-for-review) open the
  // workspace, where the agent + PR island run them, so dirty work is never
  // skipped by a direct GitHub API call.
  type CardAction = {
    label: string;
    icon: typeof GitMerge;
    run: () => void;
    busyKey: "archive" | "merge" | null;
  };
  let action: CardAction | null;
  switch (resolveCardActionKind(w, hasChanges, isGithubDotComRemote(remoteUrl))) {
    case "recover":
      action = {
        label: "Recover",
        icon: FolderX,
        run: onOpen,
        busyKey: null,
      };
      break;
    case "archive":
      action = {
        label: "Archive",
        icon: ArchiveIcon,
        run: () => void archive(),
        busyKey: "archive",
      };
      break;
    case "commit-push":
      action = {
        // Mirrors the island's button label (2026-07-19 redesign).
        label: "Commit & Push",
        icon: ArrowUp,
        run: onOpen,
        busyKey: null,
      };
      break;
    case "ready-for-review":
      action = {
        label: "Ready for review",
        icon: GitPullRequestArrow,
        run: onOpen,
        busyKey: null,
      };
      break;
    case "merge":
      action = {
        label: "Merge",
        icon: GitMerge,
        run: () => void merge(),
        busyKey: "merge",
      };
      break;
    case "create-pr":
      action = {
        label: "Create PR",
        icon: GitPullRequestArrow,
        run: onOpen,
        busyKey: null,
      };
      break;
    default:
      action = null; // nothing done → no button (matches the workspace header)
  }
  const spinning =
    action?.busyKey === "archive"
      ? mutating
      : action?.busyKey != null && busy === action.busyKey;
  const ActionIcon = action?.icon;

  const stop = (event: React.MouseEvent) => event.stopPropagation();
  const warm = () => {
    if (active && !cloud && !machine) prefetchWorkspaceSurface(w);
  };
  const prLink =
    w.prNumber != null && w.prUrl ? (
      <PrPill number={w.prNumber} url={w.prUrl} tone={prTone ?? "open"} />
    ) : null;
  const content =
    view === "list" ? (
      <DashboardListRow
        row={row}
        measurement={measurement}
        aria-rowindex={rowIndex}
        display={display}
        ownerName={ownerName}
        agentStatus={agentStatus}
        active={active}
        onOpen={onOpen}
        onWarm={warm}
        busy={mutating}
        actions={
          <>
            {!localFolder && (!machine || archiveThere === "yes") && (
              <Tooltip label="Archive">
                <IconButton
                  size="compact"
                  label={`Archive ${row.title}`}
                  disabled={mutating}
                  onClick={() => void archive()}
                >
                  {mutating ? <ZerosSpinner size={12} /> : <ArchiveIcon />}
                </IconButton>
              </Tooltip>
            )}
          </>
        }
      />
    ) : (
      <div
        role="button"
        tabIndex={0}
        data-dashboard-workspace={w.id}
        aria-label={`Open ${row.title}${agentStatus ? `, ${agentStatus.label}` : ""}`}
        onPointerEnter={warm}
        onFocus={warm}
        onClick={() => {
          if (!mutating && active) onOpen();
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget || !active) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!mutating) onOpen();
          }
        }}
        aria-busy={mutating || undefined}
        className={CARD_CLS}
      >
        <div className={CARD_TOP_CLS}>
          {showRepoChip && (
            <DashboardRepositoryIcon
              project={row.project}
              name={row.repoName}
            />
          )}
          <span className={CARD_BRANCH_CLS}>{row.branch}</span>
          {number && <span className={CARD_NUMBER_CLS}>{number}</span>}
          <DashboardPlacement workspace={w} machine={machine} active={active} />
          <DashboardAgentStatusMark status={agentStatus} />
          {localFolder ? (
            <Folder className="text-fg2 size-3.5" strokeWidth={1.5} />
          ) : missing ? (
            <FolderX
              className="text-red-text size-3.5"
              aria-label="Worktree missing"
            />
          ) : (
            <StatusIcon status={w.status} className="size-3.5" />
          )}
        </div>
        <div className={CARD_TITLE_CLS}>{row.title}</div>
        {missing && (
          <div className="text-red-text mt-1 text-xs leading-4.5">Worktree missing</div>
        )}
        <DashboardCardMetadata
          row={row}
          display={display}
          ownerName={ownerName}
          active={active}
        />
        <div className={CARD_ACTIONS_CLS}>
          {action && ActionIcon && (
            <Tooltip label={action.busyKey === "merge" ? mergeButtonTooltip(mergeMethods) : null}>
              <Button
                variant="secondary"
                size="compact"
                onClick={(event) => {
                  stop(event);
                  action?.run();
                }}
                disabled={busy !== null || mutating || (action.busyKey === "merge" && mergeDenied)}
              >
                {spinning ? <ZerosSpinner size={12} /> : <ActionIcon />}
                <span>
                  {mutating && action.busyKey === "archive"
                    ? "Archiving…"
                    : action.label}
                </span>
              </Button>
            </Tooltip>
          )}
          <div className={CARD_END_CLS}>
            {prLink}
            {display.lastActive && (
              <span>{formatCompactAge(row.lastActiveAt)}</span>
            )}
          </div>
        </div>
      </div>
    );
  // Removing the cheap menu boundary while hidden dismisses its portal and
  // keyboard handlers immediately; no hidden retained context menu survives.
  return active ? (
    <WorkspaceContextMenu
      workspace={w}
      onArchive={archive}
      archiveDisabled={mutating}
    >
      {content}
    </WorkspaceContextMenu>
  ) : (
    content
  );
}
