import React, { useRef, type MouseEvent, type ReactNode } from "react";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { BellOff, BellRing, Check, CircleDot, CircleStop, GitBranchPlus, Link, Pencil, Pin, PinOff, RotateCw, Settings, ShieldCheck, SquarePlus, UserRoundCog, Users } from "lucide-react";
import { ArchiveIcon } from "./archive-icon";
import { openReassignDialog } from "../../platform/reassign-dialog-signal";
import { useCloudFolderSharedDocument, useWorkspacePinned } from "../../state/cloud-workspace-creators";
import { setCloudWorkspaceKept, useCloudKeepDocument } from "../../state/cloud-retention";
import { setCloudWorkspaceSharingFlag, setWorkspacePinned } from "../../state/team-sharing-actions";
import { parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { NOT_CONNECTED, useRemoteChange } from "../../state/use-remote-change";
import { setWorkspaceStatus, useMaySetWorkspaceStatus } from "../../state/workspace-status-change";
import { copyLocalLink, useCanCopyLocalLink } from "../../state/local-link-actions";
import { useMarkWorkspaceUnread } from "../../state/mark-workspace-unread";
import {
  copyCloudWorkspaceLink,
  useCanCopyCloudWorkspaceLink,
} from "../../state/cloud-workspace-link-actions";

import type { Workspace } from "@/renderer/platform/git";
import { LIFECYCLE_STATUSES } from "@/renderer/shared/lib/workspace-status";
import { getLastInputModality } from "@/renderer/shared/ui/overlay-focus";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { StatusIcon } from "@/renderer/shared/ui/primitives/status-icon";
import { Tooltip } from "./primitives/tooltip";
import { WorkspaceSectionMenu } from "./workspace-section-menu";
import { useWorkspaceArchiving } from "@/renderer/state/pending-workspaces";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/renderer/shared/ui/primitives/context-menu";

export interface WorkspaceContextMenuProps {
  workspace: Workspace;
  /** Archive handler. Omit to hide the Archive item (e.g. the local-main row). */
  onArchive?: () => void;
  /** Show the Archive item greyed-out and inert for a caller-owned reason. */
  archiveDisabled?: boolean;
  /** Optional placement-owned lifecycle action; Local callers omit it. */
  onRestart?: () => void;
  restartDisabledReason?: string;
  /** Optional placement-owned Stop; only a running cloud row passes it. */
  onStop?: () => void;
  /** Git workspaces: start a fresh branch from the target in this workspace. */
  onContinue?: () => void;
  /** Shown inert while an agent works in the workspace. */
  continueDisabled?: boolean;
  /** Sidebar rows: turn the row's name into a field. Omit when this person
   *  cannot rename the workspace. Runs after the menu has closed, so the field
   *  keeps focus. */
  onRename?: () => void;
  /** Shows the item without its action, and says why. */
  renameDisabledReason?: string | null;
  /** Sidebar rows: "Open in new tab". */
  openInTab?: { label: string; onSelect: () => void };
  /** A workspace on another computer: who else may use it. Omit when this person may not say. */
  onShare?: () => void;
  shareDisabledReason?: string | null;
  /** Opens the owning repository's settings; omit for folders and rows without a repository. */
  onOpenRepositorySettings?: () => void;
  /** The right-click target — wrapped as the menu trigger via `asChild`. */
  children: ReactNode;
  /** Top-bar tabs anchor their context menu to the trigger's bottom-left rather
   *  than the exact pointer, so the menu never covers the compact tab row. */
  placement?: "pointer" | "below-trigger";
}

// A pointer-placed context menu (the Dashboard cards + Repo rows) renders its
// items directly OVER the trigger. Radix selects an item on pointer-up and then
// closes the menu; the browser dispatches the trailing `click` to whatever now
// sits under the pointer — the trigger beneath the just-removed item — which
// fires the trigger's OWN onClick (e.g. "open this workspace"). That phantom
// click is why archiving from the Dashboard also navigated into the workspace.
// Swallow a click that lands in the brief aftermath of a menu close. Comfortably
// longer than the sub-frame gap between the select and the phantom click, short
// enough that a genuine card click (no menu in play) is never in the window.
const PHANTOM_CLICK_WINDOW_MS = 250;

/** The right-click menu shared by sidebar rows and Dashboard cards: a
 *  "Set status →" submenu (five lifecycle states, current one checked) plus an
 *  optional Archive. A manual set writes `status` directly, deliberately
 *  bypassing the auto-transition guards (the user is choosing explicitly). */
export function WorkspaceContextMenu({
  workspace,
  onArchive,
  archiveDisabled = false,
  onRestart,
  restartDisabledReason,
  onStop,
  onContinue,
  continueDisabled = false,
  onRename,
  renameDisabledReason,
  openInTab,
  onShare,
  shareDisabledReason,
  onOpenRepositorySettings,
  children,
  placement = "pointer",
}: WorkspaceContextMenuProps) {
  const archiving = useWorkspaceArchiving(workspace.id);
  const canCopyLink = useCanCopyLocalLink(workspace);
  const canCopyCloudLink = useCanCopyCloudWorkspaceLink(workspace);
  const folderWorkspace = isLocalMainWorkspace(workspace);
  const remote = workspace.placement === "remote";
  const statusChange = useMaySetWorkspaceStatus(workspace), remoteArchive = useRemoteChange(workspace.path, "workspace.archive");
  const archiveInert = archiveDisabled || archiving;
  // Team sharing: a reader cannot set status or restart; only managers archive; anyone follows (but its Creator).
  const shared = useCloudFolderSharedDocument(workspace.path);
  // Retention: Keep, only on a cloud workspace that is not archived, from a server that runs retention.
  const keepDocument = useCloudKeepDocument(workspace.path);
  const sharedTarget = shared ? parseCloudWorkspaceKey(workspace.path) : null;
  const reader = shared?.sharing?.readOnly === true;
  const canArchive = remote ? remoteArchive !== null : !shared || shared.capabilities.canManage;
  const pinned = useWorkspacePinned(workspace);
  const toggleFollowing = (value: boolean, failure: string) => {
    if (sharedTarget) void setCloudWorkspaceSharingFlag(sharedTarget, "following", value).catch(() => toast.error(failure, { description: "Try again." }));
  };
  const togglePinned = (value: boolean) =>
    void setWorkspacePinned(workspace, value)
      .catch(() => toast.error(value ? "Couldn't pin workspace" : "Couldn't unpin workspace", { description: "Try again." }));

  // Timestamp of the most recent menu close, used to eat the phantom click above.
  const menuClosedAtRef = useRef(0);
  // An item that opens a field waits for the menu to close and give up focus.
  const afterClose = useRef<(() => void) | null>(null);
  // Clone the trigger to intercept its click in the CAPTURE phase — this runs
  // before the trigger's own onClick (Dashboard/Repo) and before any inner
  // "open" button's onClick (top-bar tab), so a single stopPropagation cancels
  // the whole open regardless of where the handler lives. Consume-once (reset to
  // 0) so at most one click is ever suppressed per menu close.
  const guardedTrigger = React.isValidElement(children)
    ? React.cloneElement(
        children as React.ReactElement<{
          onClickCapture?: (event: MouseEvent<HTMLElement>) => void;
        }>,
        {
          onClickCapture: (event: MouseEvent<HTMLElement>) => {
            if (
              menuClosedAtRef.current !== 0 &&
              Date.now() - menuClosedAtRef.current < PHANTOM_CLICK_WINDOW_MS
            ) {
              menuClosedAtRef.current = 0;
              event.preventDefault();
              event.stopPropagation();
              return;
            }
            (
              children as React.ReactElement<{
                onClickCapture?: (event: MouseEvent<HTMLElement>) => void;
              }>
            ).props.onClickCapture?.(event);
          },
        },
      )
    : children;

  // Root folders have no engine workspace row to archive or change status.
  if (folderWorkspace && !canCopyLink && !openInTab) return <>{children}</>;

  return (
    <ContextMenu
      onOpenChange={(open) => {
        // Only a POINTER-driven close arms the guard — the phantom click follows
        // a pointer select. A keyboard close (Escape / Enter) produces no stray
        // mouse click, so leaving it unarmed avoids eating a genuine click that a
        // keyboard user makes moments later.
        if (!open && getLastInputModality() === "pointer") {
          menuClosedAtRef.current = Date.now();
        }
      }}
    >
      <ContextMenuTrigger asChild placement={placement}>
        {guardedTrigger}
      </ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          const action = afterClose.current;
          if (!action) return;
          afterClose.current = null;
          event.preventDefault();
          action();
        }}
      >
        {openInTab && (
          <>
            <ContextMenuItem onSelect={openInTab.onSelect}>
              <SquarePlus className="size-3.5" />
              <span>{openInTab.label}</span>
            </ContextMenuItem>
            {(!folderWorkspace || canCopyLink) && <ContextMenuSeparator />}
          </>
        )}
        {!folderWorkspace && (onRename || renameDisabledReason) && (
          <ContextMenuItem disabledReason={renameDisabledReason} onSelect={() => { afterClose.current = onRename ?? null; }}>
            <Pencil />
            <span>Rename…</span>
          </ContextMenuItem>
        )}
        {statusChange === "not-connected" && (
          <ContextMenuItem disabledReason={NOT_CONNECTED}>
            <StatusIcon status={workspace.status} className="size-3.5" />
            <span>Set status</span>
          </ContextMenuItem>
        )}
        {statusChange === "yes" && <ContextMenuSub>
          <ContextMenuSubTrigger>
            <StatusIcon status={workspace.status} className="size-3.5" />
            <span>Set status</span>
          </ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {LIFECYCLE_STATUSES.map((s) => (
              <ContextMenuItem
                key={s.value}
                onSelect={() => setWorkspaceStatus(workspace, s.value)}
              >
                <StatusIcon status={s.value} className="size-3.5" />
                <span>{s.label}</span>
                {workspace.status === s.value && (
                  <Check className="text-fg1 ml-auto size-3.5" />
                )}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>}
        {!archiving && <MarkUnreadItem workspace={workspace} />}

        {!folderWorkspace && !reader && onContinue && (
          <ContextMenuItem onSelect={onContinue} disabled={continueDisabled || archiving}>
            <GitBranchPlus />
            <span>Continue on new branch</span>
          </ContextMenuItem>
        )}

        {(canCopyLink || canCopyCloudLink) && (
          <ContextMenuItem
            onSelect={() =>
              void (canCopyCloudLink
                ? copyCloudWorkspaceLink(workspace)
                : copyLocalLink(workspace))
            }
          >
            <Link />
            <span>Copy link</span>
          </ContextMenuItem>
        )}

        {onShare && (
          <ContextMenuItem disabledReason={shareDisabledReason} onSelect={onShare}>
            <Users />
            <span>Share…</span>
          </ContextMenuItem>
        )}

        {onOpenRepositorySettings && !folderWorkspace && (
          <ContextMenuItem onSelect={onOpenRepositorySettings}>
            <Settings />
            <span>Repository settings</span>
          </ContextMenuItem>
        )}

        {shared?.sharing && shared.sharing.viewerRole !== "creator" && (
          <ContextMenuItem onSelect={() => toggleFollowing(!shared.sharing!.following,
            shared.sharing!.following ? "Couldn't unfollow workspace" : "Couldn't follow workspace")}>
            {shared.sharing.following ? <BellOff /> : <BellRing />}
            <span>{shared.sharing.following ? "Unfollow" : "Follow"}</span>
          </ContextMenuItem>
        )}

        {pinned !== null && (
          <ContextMenuItem onSelect={() => togglePinned(!pinned)}>
            {pinned ? <PinOff /> : <Pin />}
            <span>{pinned ? "Unpin" : "Pin"}</span>
          </ContextMenuItem>
        )}

        <WorkspaceSectionMenu workspace={workspace} afterClose={(action) => { afterClose.current = action; }} />

        {/* 3B: the Creator or an admin, on an activated workspace with team ownership. */}
        {shared?.sharing?.ownership?.canReassign && sharedTarget && (
          <ContextMenuItem onSelect={() => openReassignDialog(sharedTarget)}>
            <UserRoundCog />
            <span>Reassign…</span>
          </ContextMenuItem>
        )}

        {keepDocument && (
          <ContextMenuItem onSelect={() => void setCloudWorkspaceKept({ organizationId: keepDocument.organizationId, workspaceId: keepDocument.id },
            !keepDocument.retention!.keep)}>
            <ShieldCheck />
            <span>Keep</span>
            {keepDocument.retention!.keep && <Check className="text-fg1 ml-auto size-3.5" aria-label="On" />}
          </ContextMenuItem>
        )}

        {!folderWorkspace && !reader && (onRestart || onStop) && (
          <>
            <ContextMenuSeparator />
            {onRestart && (
              <Tooltip label={restartDisabledReason}>
                <div>
                  <ContextMenuItem onSelect={onRestart} disabled={!!restartDisabledReason}>
                    <RotateCw />
                    <span>Restart workspace</span>
                  </ContextMenuItem>
                </div>
              </Tooltip>
            )}
            {onStop && (
              <ContextMenuItem onSelect={onStop}>
                <CircleStop />
                <span>Stop workspace</span>
              </ContextMenuItem>
            )}
          </>
        )}

        {!folderWorkspace && canArchive && onArchive && (
          <>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={onArchive} disabled={archiveInert} disabledReason={remoteArchive === "not-connected" ? NOT_CONNECTED : null}>
              <ArchiveIcon />
              <span>Archive</span>
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function MarkUnreadItem({ workspace }: { workspace: Workspace }) {
  const markUnread = useMarkWorkspaceUnread(workspace);
  return markUnread && (
    <ContextMenuItem onSelect={markUnread}>
      <CircleDot />
      <span>Mark as unread</span>
    </ContextMenuItem>
  );
}
