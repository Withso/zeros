import { useCallback, useMemo } from "react";
import type { Workspace } from "../../platform/git";
import type { ChatThread } from "../../state/store";
import { cn } from "../../shared/ui/cn";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { AgentActivityIndicator } from "../agent/agent-activity-indicator";
import type { SidebarWorkspaceSignal } from "../../shell/sidebar-view-model";
import {
  sidebarRowStatus,
  sidebarStatusDot,
  sidebarStatusText,
  type SidebarRowStatus,
} from "../../shell/sidebar-workspace-row-meta";
import {
  sidebarChatIdsByWorkspace,
  useSidebarWorkspaceSignals,
  useWorkspaceStatusSignals,
} from "../../shell/use-sidebar-workspace-signals";

const NO_WORKSPACES: readonly Workspace[] = [];
const NO_DRAFT_IDS: ReadonlyMap<string, readonly string[]> = new Map();

/** The sidebar row's status for a workspace's signals, with the same words and
 * ranks, when it draws a mark. Waking and Asleep are words without one; Home's
 * placement mark already names the machine's state. */
export function dashboardAgentStatus(
  signal: SidebarWorkspaceSignal,
): SidebarRowStatus | null {
  const status = sidebarRowStatus({
    archiving: false,
    setupFailed: !!signal.setupFailed,
    cloudStatus: signal.cloudError ? "error" : null,
    awaiting: signal.awaiting,
    working: signal.working,
    unread: signal.unread,
    note: signal.note,
  });
  return status && status.tone !== "muted" ? status : null;
}

/** One list-level read of the listed workspaces' agent status, joined as the
 * sidebar joins it. A hidden Home lists nothing, so it subscribes to no change. */
export function useDashboardAgentStatus(
  workspaces: readonly Workspace[],
  chats: readonly Pick<ChatThread, "id" | "folder" | "archived" | "kind" | "title">[],
  active: boolean,
): (workspace: Workspace) => SidebarRowStatus | null {
  const listed = active ? workspaces : NO_WORKSPACES;
  const chatIds = useMemo(() => sidebarChatIdsByWorkspace(chats, listed), [chats, listed]);
  const activityIds = useMemo(
    () => sidebarChatIdsByWorkspace(chats, listed, { includeClosedSideChats: true }),
    [chats, listed],
  );
  const signalLookup = useSidebarWorkspaceSignals(activityIds, chatIds, NO_DRAFT_IDS, active);
  const signalOf = useWorkspaceStatusSignals(listed, signalLookup);
  return useCallback((workspace: Workspace) => dashboardAgentStatus(signalOf(workspace)), [signalOf]);
}

/** The sidebar's mark in a 16px slot: the agent loader while it works, else
 * the status dot. */
export function DashboardAgentStatusMark({
  status,
  className,
}: {
  status: SidebarRowStatus | null;
  className?: string;
}) {
  if (!status) return null;
  const dot = sidebarStatusDot(status);
  return (
    <Tooltip label={sidebarStatusText(status)}>
      <span
        className={cn("inline-flex size-4 shrink-0 items-center justify-center", className)}
        role="img"
        aria-label={sidebarStatusText(status)}
        data-dashboard-agent-status={status.label}
      >
        {dot ? (
          <span className={cn("size-1.5 rounded-full", dot)} aria-hidden="true" />
        ) : (
          <AgentActivityIndicator activity="running" />
        )}
      </span>
    </Tooltip>
  );
}
