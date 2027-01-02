// ============================================
// COMPONENT: SidebarWorkspaceRow / PendingSidebarWorkspaceRow
// PURPOSE: One workspace in the app sidebar (step 2): two lines, or one
//          32px line in Compact view, keeping every behaviour of the former
//          tab: the unsent-draft pencil, hover Archive, the right-click status
//          menu and pointer/focus warming.
// USED IN: AppSidebar (app-sidebar.tsx) and the draft-indicator harness
// ============================================
//
// Row anatomy:
//
//   [lead] name ✎………………………………… [loader | •]   line 1
//          [⌂] status word or time · PR marks     line 2 (sidebar-workspace-row-meta)
//          project name                           optional line 3
//
// [lead] The project logo, which stays while an agent works; the logo loader
//        while archiving. Under a repository header, or for a child in its
//        parent's project, the logo would only repeat what is above the row,
//        so the lead carries the loader, the status dot or a faint idle dot.
//        On a parent, the arrow takes its place on hover and toggles the
//        child workspaces. Folders and legacy Design workspaces keep a folder
//        or a pen. (sidebarRowLead)
// ✎      The unsent-draft pencil, right after the name.
// [loader | •] The agent loader, else the status dot (sidebarRowEndMark);
//        Compact puts its PR marks before it and shows the time only when
//        neither speaks for the row.
// The ± line counts are not on the row; the hover card shows them.
//
// The open target is a full-size transparent Button under pointer-transparent
// content, so Archive can sit beside the name without nesting buttons. Hover
// shows Archive over line 1's end only (or a plain folder's settings), so
// hovering never moves anything.
//
// The row's font weight is declared ONCE on the container both variants share
// (SIDEBAR_WORKSPACE_ROW_CLS): the optimistic row has no Button, and a weight
// on the real row's Button would make the label change weight at the swap.

import React, { useState } from "react";
import {
  ChevronRight,
  Folder,
  ImageIcon,
  PenTool,
  Settings,
} from "lucide-react";
import { ArchiveIcon } from "../shared/ui/archive-icon";

import { type Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import { localWorkShowsEverywhere } from "../features/team/organization-capabilities";
import { useCloudWorkspaceAsleep, useCloudWorkspaceStatus } from "./sidebar-cloud-mark";
import { useCloudWorkspaceRestart, useCloudWorkspaceStop } from "./cloud-workspace-stop";
import { useStopWorkspace } from "./stop-agent-dialog";
import { useCloudLiveTurn } from "./sidebar-cloud-live";
import { useRemoteActivity } from "../features/remote-hosts/remote-activity";
import type { RemoteMachine } from "../features/remote-hosts/remote-workspaces-sync";
import {
  prMarkGroups,
  prMarkLayout,
  workspacePullRequests,
  workspaceUpdatedAt,
} from "./sidebar-view-model";
import {
  SIDEBAR_ROW_META_TEXT_CLS,
  SidebarPlacementIcon,
  SidebarPrMarks,
  SidebarRowAge,
  SidebarWorkspaceRowMeta,
  machineAway,
  sidebarCompactShowsTime,
  sidebarRowEndMark,
  sidebarRowLead,
  type FoldedStatus,
  sidebarRowStatus,
  sidebarStatusText,
  sidebarStatusDot,
} from "./sidebar-workspace-row-meta";
import { AgentActivityIndicator } from "../features/agent/agent-activity-indicator";
import { useAnyChatUnread, useRemoteWorkspaceUnread } from "../features/agent/chat-unread";
import { useStatusNoteOf } from "../features/agent/chat-status-note";
import { useAnyQueuedEdit } from "../features/agent/queued-edits";
import { ComposerDraftIndicator } from "../features/agent/composer-draft-indicator";
import {
  useAnyChatWorkingActivity,
  useAnyChatCloudSendInFlight,
  useAnyChatCompacting,
  useAnyChatAwaitingKind,
} from "../features/agent/sessions-store";
import { DEFAULT_REPO_SETTINGS_VIEW } from "../features/repositories/repo-page";
import { REPOSITORY_ICON_CHIP_CLS, RepositoryIcon } from "../features/repositories/repository-icon";
import { useAnyChatHasDraft } from "../state/composer-draft-presence";
import { setupFailureShown, useSetupFailureAcknowledged } from "../state/setup-failure-acknowledgements";
import { isLocalMainWorkspace } from "../state/local-main-workspace";
import {
  usePendingWorkspaceMode,
  useWorkspaceArchiving,
} from "../state/pending-workspaces";
import type { Project } from "../state/projects-store";
import { useWorkspaceDispatch } from "../state/store";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import { ZerosSpinner } from "../shared/ui/loading";
import { Button } from "../shared/ui/primitives/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../shared/ui/primitives/context-menu";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { RemoteShareDialog } from "../features/remote-hosts/remote-share-dialog";
import { NOT_CONNECTED } from "../features/remote-hosts/remote-chat-words";
import { useRemoteChange } from "../state/use-remote-change";
import { WorkspaceContextMenu } from "../shared/ui/workspace-context-menu";
import { openWorkspaceInNewShellTab } from "./shell-tabs-store";
import { usePrIslandKind } from "./pr/pr-island-state-store";
import { RepositoryIconDialog } from "./repository-icon-dialog";
import { useAnyRunActionRunning } from "./terminal/run-activity-store";
import { useRunFailureShown } from "./terminal/run-failure-store";
import { useWorkspaceChangeLines } from "./use-workspace-change-lines";
import { ActivityScope } from "../shared/ui/loading/activity-scope";
import { workspaceLabel, workspaceTabDescription } from "./workspace-tabs";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { Popover, PopoverAnchor, PopoverContent } from "../shared/ui/primitives/popover";
import { canContinueOnNewBranch } from "./pr/continue-on-new-branch";
import { useContinueOnNewBranch } from "./pr/continue-on-new-branch-dialog";
import { SidebarWorkspaceHoverCard } from "./sidebar-workspace-hover-card";
import { useSidebarWorkspacePreview } from "./use-sidebar-workspace-preview";
import { pullRequestTarget } from "../state/workspace-repositories";
import { readsWorkspaceMachine } from "./workspace-machine-reads";
import { WorkspaceNameInput } from "./conversation/workspace-title";
import { useWorkspaceRename } from "./use-workspace-rename";

// --- CONSTANTS ---

// Full-width row. Hover and the selected row share the sidebar's own hover
// fill (#222 in dark). Rows never shift. --row-fill carries the current fill so
// the Archive fade matches it. Keyboard focus is the 1px accent edge drawn as
// an inset ring, so the row keeps no layout border and its lead lands on the
// 16px icon column. `transition-none` keeps a switch from cross-fading the old
// and new selection.
export const SIDEBAR_WORKSPACE_ROW_CLS =
  "group/workspace relative flex w-full min-w-0 shrink-0 select-none items-center overflow-hidden rounded-md pr-2 text-left text-xs font-normal text-fg2 transition-none [--row-fill:var(--surface-hover)] hover:bg-(--surface-hover) has-focus-visible:bg-(--surface-hover) data-[active=true]:bg-(--surface-hover) data-[active=true]:text-fg1 data-dragging:bg-transparent data-dragging:opacity-40 has-[>button:focus-visible]:inset-ring has-[>button:focus-visible]:inset-ring-accent";
// Compact rows keep the one 32px line; the default row is two lines (name,
// then placement · status · PRs · time) and an optional third for the project.
export const SIDEBAR_WORKSPACE_COMPACT_ROW_CLS = "h-8";
export const SIDEBAR_WORKSPACE_TWO_LINE_ROW_CLS = "items-start py-1.5";
// Archive covers line 1 only, so line 2 never changes on hover.
export const SIDEBAR_WORKSPACE_TWO_LINE_ACTION_CLS = "inset-y-auto top-0 h-[30px]";
// Grouped rows sit under their repository header: the lead starts on the
// header's 40px name column. Ungrouped rows and standalone folder rows align
// with the headers' own 16px icon column.
export const SIDEBAR_WORKSPACE_GROUPED_INSET_CLS = "pl-8";
export const SIDEBAR_WORKSPACE_FLAT_INSET_CLS = "pl-2";
export const SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS =
  "absolute inset-0 size-full rounded-md border-0 bg-transparent p-0 text-inherit shadow-none transition-none hover:bg-transparent hover:text-inherit focus-visible:ring-0";
export const SIDEBAR_WORKSPACE_CONTENT_CLS =
  "pointer-events-none relative flex h-full min-w-0 flex-1 items-center gap-2 whitespace-nowrap text-inherit [&_svg]:shrink-0 [&_svg:not([data-draft-icon])]:size-3.5";
export const SIDEBAR_WORKSPACE_TRAILING_CLS = "flex shrink-0 items-center gap-1.5";
// The loader and the status dot share one 16px slot, so the name's truncation
// point never moves with the state.
const TRAILING_SLOT_CLS =
  "relative inline-flex size-4 shrink-0 items-center justify-center";
// Hover and focus reveal Archive at the row's end over a fade of the same
// hover fill, so the right end's marks slide under it instead of reflowing. The 24px button ends 12px in, like the headers' row actions.
export const SIDEBAR_WORKSPACE_ACTION_OVERLAY_CLS =
  "pointer-events-none absolute inset-y-0 right-0 z-10 flex w-12 items-center justify-end rounded-r-md bg-gradient-to-l from-(--row-fill) from-50% to-transparent pr-1 opacity-0 transition-none group-hover/workspace:opacity-100 focus-within:opacity-100 group-data-dragging/workspace:hidden";
// The lead stays on fg2 in every state; the name is fg1 on every row.
export const GLYPH_BOX_CLS =
  "inline-flex size-4 shrink-0 items-center justify-center text-fg2";
const STATUS_DOT_BASE_CLS = "size-1.5 rounded-full";
// Archive's 24px button ends 4px from the row's edge; trailing content ends
// 8px in. A 20px end slot (plus the 6px gap) keeps the last PR control clear.
export const COMPACT_PR_END_CLS = "inline-flex min-w-5 shrink-0 items-center justify-end";
// Idle under a repository header or a same-project parent: deliberately faint,
// so "nothing to report" never reads as a status.
const IDLE_DOT_CLS = "size-1.5 rounded-full bg-(--sidebar-idle-dot)";
// A parent's lead is a 16px toggle: its mark at rest, the arrow on hover or
// keyboard focus.
const PARENT_TOGGLE_CLS =
  "group/lead pointer-events-auto size-4 rounded-sm hover:bg-selected-bg";

/** React bubbles a portalled menu's or dialog's events through the component
 * tree; only an event whose DOM target sits inside the element is its own. */
export function eventInsideOwnDom(event: { currentTarget: Element; target: EventTarget | null }): boolean {
  return event.target instanceof Node && event.currentTarget.contains(event.target);
}

// --- CHILD COMPONENTS ---

/** The project logo in a row's leading slot. Its own right-click target still
 * exposes repository actions without replacing the surrounding workspace
 * context menu. */
export function WorkspaceProjectIcon({ project }: { project: Project }) {
  const [iconDialogOpen, setIconDialogOpen] = useState(false);
  const dispatch = useWorkspaceDispatch();
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger
          asChild
          onContextMenu={(event) => event.stopPropagation()}
        >
          <span data-sidebar-row-logo="" className="pointer-events-auto inline-flex size-4 shrink-0 items-center justify-center">
            <RepositoryIcon project={project} className={REPOSITORY_ICON_CHIP_CLS} />
          </span>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-52">
          <ContextMenuItem
            onSelect={() => window.setTimeout(() => setIconDialogOpen(true), 0)}
          >
            <ImageIcon />
            <span>Change icon</span>
          </ContextMenuItem>
          <ContextMenuItem
            onSelect={() =>
              dispatch({
                type: "OPEN_REPO_PAGE",
                projectId: project.id,
                view: DEFAULT_REPO_SETTINGS_VIEW,
              })
            }
          >
            <Settings />
            <span>Repository Settings</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <RepositoryIconDialog
        project={project}
        open={iconDialogOpen}
        onOpenChange={setIconDialogOpen}
      />
    </>
  );
}

// --- TYPES ---

export interface SidebarWorkspaceRowProps {
  /** The real, engine-managed worktree (or projected folder) this row opens. */
  workspace: Workspace;
  /** Whether the workspace currently owns the app content. */
  active: boolean;
  /** Whether the retained sidebar is visible and may issue Git reads. */
  surfaceActive?: boolean;
  /** Retire hover intent when the signed-in owner changes, even for a reused row. */
  previewOwner?: string;
  activeAt?: number;
  /** Unarchived chat ids for unread state and the hover card. */
  chatIds: readonly string[];
  /** Includes closed side chats whose execution or input still needs attention. */
  activityChatIds?: readonly string[];
  /** Includes closed chats whose unsent drafts are still recoverable. */
  draftChatIds?: readonly string[];
  /** Owner repository; its logo leads the row. */
  project: Project | null;
  /** Indents the row under its repository header (Grouped, Git repositories). */
  grouped: boolean;
  /** Opens the workspace; only code destinations restore or create chat. */
  onSelect: (workspace: Workspace) => void;
  /** Warms the exact chat/tree/file destination on pointer or keyboard intent. */
  onPrefetch: (workspace: Workspace) => void;
  /** Archives the worktree without selecting it first. Omit where this person can't. */
  onArchive?: (workspace: Workspace) => void;
  /** Registers the row so a programmatic selection can be revealed. */
  rowRef?: (node: HTMLDivElement | null) => void;
  /** A legacy plain folder has no repository header, so its own row carries
   *  the folder's settings action in the slot Archive uses elsewhere. */
  onOpenSettings?: () => void;
  /** One-line rows: the loader, the status dot or the time at the end. */
  compact?: boolean;
  /** Adds the project name as a third line (never in Compact). */
  showProjectName?: boolean;
  /** A cloud row's repository, as its sidebar header names it. */
  repositoryName?: string;
  /** Child-workspace nesting depth (0 for a top-level row). */
  depth?: number;
  /** A child of a workspace in the same project: its lead carries the loader or a dot. */
  sameProjectAsParent?: boolean;
  /** Listed under its repository's header: its lead carries the loader or a
   *  dot instead of repeating the header's logo. */
  repositoryLead?: boolean;
  /** Child workspaces under this row; with `onToggleChildren` the lead toggles them. */
  childCount?: number;
  folded?: FoldedStatus;
  childrenExpanded?: boolean;
  onToggleChildren?: () => void;
  /** The other computer this workspace is on. What a computer can't do yet, its row doesn't show. */
  machine?: RemoteMachine;
  /** This person may share that workspace. */
  mayShare?: boolean;
}

// --- ROOT COMPONENTS ---

export function SidebarWorkspaceRow({
  workspace,
  active,
  surfaceActive = true,
  previewOwner,
  activeAt,
  chatIds,
  activityChatIds = chatIds,
  draftChatIds = chatIds,
  project,
  grouped,
  onSelect,
  onPrefetch,
  onArchive,
  rowRef,
  onOpenSettings,
  compact = false,
  showProjectName = false,
  repositoryName,
  depth = 0,
  sameProjectAsParent = false,
  repositoryLead = false,
  childCount = 0,
  folded,
  childrenExpanded = false,
  onToggleChildren,
  machine,
  mayShare = false,
}: SidebarWorkspaceRowProps) {
  const twoLine = !compact;
  const requestedMode = usePendingWorkspaceMode(workspace.id);
  const modeSwitching = requestedMode !== null;
  const designWorkspace = workspace.kind === "design";
  // A chat whose turn waits on the user rests (see parkedOnUser); the square
  // keeps moving only while some chat's agent actually works.
  // Another Mac's turn reaches this one only through the account stream: its chats may be unknown here.
  const liveTurn = useCloudLiveTurn(workspace.path);
  const remoteTurn = useRemoteActivity(workspace.path);
  const cloudRow = isCloudWorkspace(workspace.path);
  const cloudStatus = useCloudWorkspaceStatus(cloudRow ? workspace.path : null);
  const cloudAsleep = useCloudWorkspaceAsleep(cloudRow ? workspace.path : null);
  const cloudSending = useAnyChatCloudSendInFlight(activityChatIds);
  // Compact now runs outside a turn too: a compacting chat works either way.
  const compacting = useAnyChatCompacting(activityChatIds);
  const activity = useAnyChatWorkingActivity(activityChatIds) ?? (liveTurn === "working" || remoteTurn === "working" || compacting ? "running" : null);
  // A stopping or stopped machine runs nothing: the row follows the lifecycle, not a chat still saying working
  // (a silent-worker stop). A wake this Mac started, or a send it still holds, is work starting.
  const ownWorking = activity !== null && (!cloudAsleep || cloudSending);
  const working = ownWorking || folded?.tone === "working";
  const displayedActivity = activity ?? (folded?.tone === "working" ? "running" : null);
  const continueOnNewBranch = useContinueOnNewBranch(workspace);
  const canContinue = !machine && !workspace.archivedAt && project?.isGitRepository !== false && canContinueOnNewBranch(workspace);
  const awaitingKind = useAnyChatAwaitingKind(activityChatIds) ?? (liveTurn === "waiting" ? "input" : remoteTurn === "working" ? null : remoteTurn);
  const islandKind = usePrIslandKind(pullRequestTarget(workspace), workspace.prNumber);
  const runActionRunning = useAnyRunActionRunning(workspace.path);
  const localFolder = isLocalMainWorkspace(workspace);
  const dispatch = useWorkspaceDispatch();
  const label = workspaceLabel(workspace);
  const hasDraft = useAnyChatHasDraft(draftChatIds);
  const showDraft = hasDraft && !active;
  const archiving = useWorkspaceArchiving(workspace.id);
  const preview = useSidebarWorkspacePreview(
    JSON.stringify([previewOwner, workspace.organizationId, workspace.id, workspace.path]),
    surfaceActive && !archiving && !modeSwitching,
  );
  const changeLines = useWorkspaceChangeLines(
    localFolder ? null : workspace,
    // Another computer is asked while its row's details are open.
    machine ? preview.open && machine.connected : surfaceActive && readsWorkspaceMachine(workspace.path, active ? workspace.path : null),
  );
  // An agent finished while its chat wasn't on screen (chat-unread.ts).
  const unread = useAnyChatUnread(chatIds);
  const editing = useAnyQueuedEdit(chatIds);
  const note = useStatusNoteOf(chatIds, workspace.path);
  // Its chats usually aren't loaded here, so no chat id says it.
  const remoteUnread = useRemoteWorkspaceUnread(workspace.path);
  const setupAcknowledged = useSetupFailureAcknowledged(workspace.id);
  const runFailed = useRunFailureShown(workspace.path);
  const stopCloud = useStopWorkspace({ folder: workspace.path, name: label, stop: useCloudWorkspaceStop(cloudRow ? workspace.path : null) });
  const restartCloud = useCloudWorkspaceRestart(cloudRow ? workspace.path : null);
  const rename = useWorkspaceRename(workspace);
  const renameOffline = useRemoteChange(workspace.path, "workspace.rename") === "not-connected";
  const archiveThere = useRemoteChange(workspace.path, "workspace.archive");
  const [renaming, setRenaming] = useState(false);
  const [sharing, setSharing] = useState(false);
  const editingName = renaming && !!rename && !archiving;
  // Losing the right to rename, or archiving, ends the edit for good.
  if (renaming && !editingName) setRenaming(false);
  const rowStatus = sidebarRowStatus({
    folded,
    archiving,
    setupFailed: setupFailureShown(workspace, setupAcknowledged),
    runFailed,
    cloudStatus,
    awaiting: archiving ? null : awaitingKind,
    working: ownWorking,
    compacting,
    editing,
    unread: remoteUnread || unread,
    note,
  });
  const pulls = workspacePullRequests(workspace, islandKind);
  const updatedAt = workspaceUpdatedAt(workspace, activeAt);
  const statusDot = archiving ? null : sidebarStatusDot(rowStatus);
  // The lead carries the loader and dot when the logo would only repeat what
  // is above the row: its repository header, or its parent in the same project.
  const dotLead = repositoryLead || (depth > 0 && sameProjectAsParent);
  const lead = sidebarRowLead({ archiving, working, dotLead, statusDot: !!statusDot, folder: localFolder, design: designWorkspace });
  const endMark = sidebarRowEndMark({ archiving, working, dotLead, statusDot: !!statusDot, folder: localFolder, design: designWorkspace });
  const statusDotLabel = rowStatus && statusDot ? sidebarStatusText(rowStatus) : undefined;
  const leadMark =
    lead === "archiving" ? <ZerosSpinner size={16} label="Archiving workspace" />
    : lead === "working" ? <AgentActivityIndicator activity={displayedActivity} />
    : lead === "status-dot" ? <span className={cn(STATUS_DOT_BASE_CLS, statusDot)} role="img" aria-label={statusDotLabel} data-sidebar-lead-dot="status" />
    : lead === "idle-dot" ? <span className={IDLE_DOT_CLS} data-sidebar-lead-dot="idle" />
    : lead === "design" ? <PenTool className="size-3.5" strokeWidth={1.25} />
    : lead === "folder" || !project ? <Folder className="size-3.5" strokeWidth={1.25} />
    : <WorkspaceProjectIcon project={project} />;
  const parentToggle = childCount > 0 && onToggleChildren && !archiving;
  // A parent's lead sits inside its child toggle; AppSidebar's list-level
  // status region announces its changes (sidebar-status-announcer.ts).
  const projectName = showProjectName && twoLine ? (workspace.project?.name ?? repositoryName ?? project?.name ?? null) : null;
  const away = machineAway(machine);
  // unified-workspaces lists Local and cloud rows together. Compact rows carry
  // the placement beside the name; two-line rows on line 2.
  const placementMark = compact && (!!machine || localWorkShowsEverywhere());
  // One hover/focus action per row: Archive for a managed worktree, folder
  // settings for a legacy plain folder, nothing for a primary checkout.
  const action =
    archiving || modeSwitching || editingName || (!localFolder && !onArchive) || (machine && archiveThere !== "yes")
      ? null
      : !localFolder
        ? {
            tooltip: "Archive workspace",
            label: `Archive workspace ${label}`,
            icon: <ArchiveIcon className="size-3.5" strokeWidth={1.25} />,
            run: () => onArchive?.(workspace),
          }
        : onOpenSettings
          ? {
              tooltip: "Folder settings",
              label: `${project?.name ?? label} settings`,
              icon: <Settings className="size-3.5" strokeWidth={1.25} />,
              run: onOpenSettings,
            }
          : null;
  const rowAction = action && (
    <span className={cn(SIDEBAR_WORKSPACE_ACTION_OVERLAY_CLS, twoLine && SIDEBAR_WORKSPACE_TWO_LINE_ACTION_CLS)}>
      <Tooltip label={action.tooltip} side="right">
        <IconButton
          type="button"
          size="compact"
          className="pointer-events-auto shrink-0"
          label={action.label}
          onClick={(event) => {
            event.stopPropagation();
            preview.close();
            action.run();
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {action.icon}
        </IconButton>
      </Tooltip>
    </span>
  );

  const row = (
    <div
      ref={rowRef}
      className={cn(
        SIDEBAR_WORKSPACE_ROW_CLS,
        compact ? SIDEBAR_WORKSPACE_COMPACT_ROW_CLS : SIDEBAR_WORKSPACE_TWO_LINE_ROW_CLS,
        grouped
          ? SIDEBAR_WORKSPACE_GROUPED_INSET_CLS
          : SIDEBAR_WORKSPACE_FLAT_INSET_CLS,
      )}
      data-active={active}
      data-compact={compact}
      data-workspace-tab="true"
      data-workspace-id={workspace.id}
      data-streaming={working || undefined}
      aria-busy={archiving || modeSwitching || undefined}
      onPointerEnter={(event) => {
        if (!surfaceActive || !eventInsideOwnDom(event)) return;
        if (editingName) return;
        onPrefetch(workspace);
        preview.scheduleOpen();
      }}
      onPointerLeave={preview.scheduleClose}
      // A press opens the row or drags it (sidebar-row-drag.ts): its details would be in the way.
      onPointerDown={(event) => { if (eventInsideOwnDom(event)) preview.close(); }}
      onFocus={(event) => {
        if (!surfaceActive || !eventInsideOwnDom(event)) return;
        if (editingName) return;
        onPrefetch(workspace);
        // A press focuses the row as well, to open or to drag it.
        if (getLastInputModality() !== "pointer") preview.scheduleOpen();
      }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget) || preview.contentRef.current?.contains(event.relatedTarget)) return;
        preview.scheduleClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" || !preview.open) return;
        event.preventDefault();
        preview.contentRef.current?.querySelector<HTMLElement>("button:not(:disabled), a[href]")?.focus();
      }}
      onContextMenu={preview.close}
      onClick={(event) => {
        if (!eventInsideOwnDom(event)) return;
        if (!surfaceActive || archiving || editingName) return;
        preview.close();
        // ⌘-click opens it in a new tab.
        if (event.metaKey && !machine) openWorkspaceInNewShellTab(workspace.path);
        else onSelect(workspace);
      }}
    >
      <Button
        ref={preview.triggerRef}
        type="button"
        variant="ghost"
        className={SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS}
        aria-current={active ? "page" : undefined}
        aria-haspopup="dialog"
        aria-expanded={preview.open}
        aria-label={workspaceTabDescription({
          label,
          runActionRunning,
          machine: machine?.name,
          changeLines,
          hasDraft,
          unread: remoteUnread || unread,
        })}
        disabled={archiving}
      />
      <ActivityScope.Provider value={true}>
      <span
        className={cn(SIDEBAR_WORKSPACE_CONTENT_CLS, twoLine && "h-auto items-start", archiving && "opacity-50")}
      >
          {parentToggle ? (
            <IconButton
              type="button"
              size="inline"
              className={PARENT_TOGGLE_CLS}
              label={`${childrenExpanded ? "Hide" : "Show"} ${childCount === 1 ? "1 child workspace" : `${childCount} child workspaces`}`}
              aria-expanded={childrenExpanded}
              data-child-workspaces-toggle={workspace.id}
              onClick={(event) => { event.stopPropagation(); onToggleChildren(); }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <span className={cn(GLYPH_BOX_CLS, "group-hover/lead:hidden group-focus-visible/lead:hidden")} aria-hidden="true">{leadMark}</span>
              <ChevronRight className={cn("hidden size-3.5 text-fg2 group-hover/lead:block group-focus-visible/lead:block", childrenExpanded && "rotate-90")} strokeWidth={1.5} aria-hidden="true" />
            </IconButton>
          ) : (
            // The logo, a status dot and a loader speak (Compact has no status
            // word to say Working); the idle dot and folder/Design marks are decoration.
            <span className={GLYPH_BOX_CLS} aria-hidden={(lead === "idle-dot" || lead === "folder" || lead === "design") || undefined} data-sidebar-lead={lead}>
              {leadMark}
            </span>
          )}
        <span className={twoLine ? "flex min-w-0 flex-1 flex-col gap-0.5" : "contents"}>
        <span className={twoLine ? "flex h-4.5 min-w-0 items-center gap-2" : "contents"}>
        {/* Only the name truncates; everything after it is shrink-0. Rename
            turns it into the details card's field, its text kept in place. */}
        {editingName && (
          <WorkspaceNameInput
            title={label}
            onRename={rename}
            onDone={() => setRenaming(false)}
            className="text-fg1 pointer-events-auto -ml-1.5 h-4.5 flex-1 text-xs"
            onFocus={(event) => event.currentTarget.select()}
            onContextMenu={(event) => event.stopPropagation()}
          />
        )}
        <span className={cn("text-fg1 min-w-0 truncate", editingName && "hidden")}>{label}</span>
        {showDraft && (
          <span className="text-fg2 inline-flex shrink-0" data-sidebar-draft-mark>
            <ComposerDraftIndicator />
          </span>
        )}
        {placementMark && (
          <span className="text-fg3 inline-flex shrink-0">
            <SidebarPlacementIcon cloud={cloudRow} cloudStatus={cloudStatus} machine={!!machine} />
          </span>
        )}
        {/* The right end: Compact's PR marks, then the agent loader, else the
            status dot, else (Compact) the time. Hover covers it with Archive. */}
        <span className={cn(SIDEBAR_WORKSPACE_TRAILING_CLS, "ml-auto")}>
          {compact && pulls.length > 0 && (
            <span className="text-3xxs inline-flex shrink-0 items-center">
              <SidebarPrMarks groups={prMarkGroups(pulls)} layout={prMarkLayout(prMarkGroups(pulls), 0, true)} />
            </span>
          )}
          {/* Behind Compact's PR controls the end keeps at least the slot
              hover's Archive covers, so Archive never lands on a PR control. */}
          <span className={compact && pulls.length > 0 ? COMPACT_PR_END_CLS : "contents"}>
            {endMark === "loader" ? (
              <span className={TRAILING_SLOT_CLS} data-sidebar-end-mark="loader">
                <AgentActivityIndicator activity={displayedActivity} />
              </span>
            ) : endMark === "dot" ? (
              <span className={TRAILING_SLOT_CLS} role="img" aria-label={statusDotLabel} data-sidebar-end-mark="dot">
                <span className={cn(STATUS_DOT_BASE_CLS, statusDot)} />
              </span>
            ) : compact && away ? (
              <span className={cn(SIDEBAR_ROW_META_TEXT_CLS, "text-3xxs shrink-0")} data-sidebar-row-time>{away}</span>
            ) : compact && sidebarCompactShowsTime({ working, statusDot: !!statusDot }) ? (
              <SidebarRowAge updatedAt={updatedAt} active={surfaceActive} className={cn(SIDEBAR_ROW_META_TEXT_CLS, "text-3xxs shrink-0 tabular-nums")} />
            ) : null}
          </span>
        </span>
        </span>
        {twoLine && (
          <SidebarWorkspaceRowMeta
            workspace={workspace}
            machine={machine}
            pulls={pulls}
            status={rowStatus}
            cloud={cloudRow}
            cloudStatus={cloudStatus}
            updatedAt={updatedAt}
            active={surfaceActive}
          />
        )}
        {projectName && (
          <span className={cn(SIDEBAR_ROW_META_TEXT_CLS, "truncate text-3xxs leading-4")} data-sidebar-project-name>{projectName}</span>
        )}
        </span>
      </span>
      </ActivityScope.Provider>
      {rowAction}
    </div>
  );

  return (
    <Popover open={preview.open} onOpenChange={(open) => { if (!open) preview.close(); }}>
      <WorkspaceContextMenu
        workspace={workspace}
        onArchive={onArchive && (() => onArchive(workspace))}
        archiveDisabled={archiving || modeSwitching}
        onRestart={archiving ? undefined : restartCloud?.onRestart}
        restartDisabledReason={restartCloud?.disabledReason}
        onStop={archiving ? undefined : stopCloud.request}
        onContinue={canContinue ? continueOnNewBranch.request : undefined}
        // A stopped cloud machine runs no Git until it is opened.
        continueDisabled={ownWorking || modeSwitching || cloudAsleep}
        onRename={rename && !archiving && !modeSwitching ? () => { preview.close(); setRenaming(true); } : undefined}
        renameDisabledReason={renameOffline ? NOT_CONNECTED : null}
        openInTab={machine ? undefined : {
          label: "Open in new tab",
          onSelect: () => openWorkspaceInNewShellTab(workspace.path),
        }}
        // Opened after the menu closes so its focus restore does not dismiss it.
        onShare={mayShare ? () => window.setTimeout(() => setSharing(true), 0) : undefined}
        shareDisabledReason={machine && !machine.connected ? NOT_CONNECTED : null}
        onOpenRepositorySettings={project && !localFolder && !machine
          ? () => dispatch({ type: "OPEN_REPO_PAGE", projectId: project.id, view: DEFAULT_REPO_SETTINGS_VIEW })
          : undefined}
      >
        <PopoverAnchor asChild>{row}</PopoverAnchor>
      </WorkspaceContextMenu>
      {continueOnNewBranch.dialog}
      {stopCloud.dialog}
      {sharing && machine && (
        <RemoteShareDialog workspaceKey={workspace.path} name={label} machine={machine.name} onClose={() => setSharing(false)} />
      )}
      {preview.open && (
        <PopoverContent
          ref={preview.contentRef}
          side="right"
          align="start"
          // The row ends 8px before the 1px seam: 13 floats the card the
          // recipe's 4px beyond it instead of looking attached.
          sideOffset={13}
          collisionPadding={8}
          aria-label={`Workspace details for ${label}`}
          size="md"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={() => {
            if (preview.contentRef.current?.contains(document.activeElement)) preview.triggerRef.current?.focus();
            preview.close();
          }}
          onPointerEnter={preview.cancel}
          onPointerLeave={preview.scheduleClose}
          onFocusCapture={preview.cancel}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) preview.scheduleClose();
          }}
        >
          <SidebarWorkspaceHoverCard
            workspace={workspace}
            project={project}
            repositoryName={repositoryName}
            chatIds={chatIds}
            changeLines={changeLines}
            activeAt={activeAt}
            machine={machine}
            onSelect={() => { preview.close(); onSelect(workspace); }}
            onArchive={() => { preview.close(); onArchive?.(workspace); }}
            onMenuOpenChange={preview.setMenuOpen}
          />
        </PopoverContent>
      )}
    </Popover>
  );
}

/** Placeholder row for a workspace whose create RPC is still in flight. The
 *  branch name is reserved at prepare time, so the row shows the project logo
 *  and the real workspace name from the first frame, with Creating… on line 2,
 *  and the SidebarWorkspaceRow that replaces it keeps both (no shimmer, no
 *  reflow). It inherits its label weight from SIDEBAR_WORKSPACE_ROW_CLS, the
 *  container the real row uses, so keep this component free of any `font-*`
 *  utility. A brand-new workspace has no diff and no run, so it has no
 *  trailing indicators to account for. Non-interactive: there is nothing to
 *  open yet. */
export function PendingSidebarWorkspaceRow({
  label,
  kind = "code",
  project,
  projectInteractive = true,
  cloud = false,
  grouped = false,
  active = false,
  compact = false,
  rowRef,
}: {
  label: string;
  /** Matches the confirmed row's height so the swap never reflows. */
  compact?: boolean;
  kind?: "code" | "design";
  project?: Project | null;
  projectInteractive?: boolean;
  /** Placement of the workspace being created (line 2's icon). */
  cloud?: boolean;
  grouped?: boolean;
  active?: boolean;
  /** Registers the optimistic row with the same reveal machinery. */
  rowRef?: (node: HTMLDivElement | null) => void;
}) {
  return (
    <div
      ref={rowRef}
      className={cn(
        SIDEBAR_WORKSPACE_ROW_CLS,
        compact ? SIDEBAR_WORKSPACE_COMPACT_ROW_CLS : SIDEBAR_WORKSPACE_TWO_LINE_ROW_CLS,
        grouped
          ? SIDEBAR_WORKSPACE_GROUPED_INSET_CLS
          : SIDEBAR_WORKSPACE_FLAT_INSET_CLS,
      )}
      data-workspace-tab="true"
      data-compact={compact}
      data-active={active}
      role="status"
      aria-live="polite"
    >
      <span className={cn(SIDEBAR_WORKSPACE_CONTENT_CLS, !compact && "h-auto items-start")}>
        <span className={GLYPH_BOX_CLS} aria-hidden={kind === "design" || !project || undefined} data-sidebar-lead={kind === "design" ? "design" : "logo"}>
          {kind === "design" ? (
            <PenTool className="size-3.5" strokeWidth={1.25} />
          ) : project ? (
            projectInteractive ? <WorkspaceProjectIcon project={project} /> : <RepositoryIcon project={project} className={REPOSITORY_ICON_CHIP_CLS} />
          ) : (
            <Folder className="size-3.5" strokeWidth={1.25} />
          )}
        </span>
        <span className={compact ? "contents" : "flex min-w-0 flex-1 flex-col gap-0.5"}>
          <span className={cn("text-fg1", compact ? "min-w-0 flex-1 truncate" : "h-4.5 min-w-0 truncate")}>{label}</span>
          {compact ? (
            <span className="text-fg3 text-3xxs ml-auto shrink-0">Creating…</span>
          ) : (
            <span className="text-fg3 flex h-4 items-center gap-1.5 text-3xxs leading-4">
              <span className="inline-flex size-3 shrink-0 items-center justify-center">
                <SidebarPlacementIcon cloud={cloud} cloudStatus={null} />
              </span>
              Creating…
            </span>
          )}
        </span>
      </span>
    </div>
  );
}
