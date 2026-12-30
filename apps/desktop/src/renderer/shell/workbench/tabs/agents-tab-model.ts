// The Agents tab's rows and groups, kept pure so the grouping, the status a
// row shows and where it says it runs are tested without rendering.
//
// Groups follow the sidebar's Group › Status (sidebar-view-model.ts
// agentStatusOf): Needs you holds a question, a plan, an agent that says it
// waits, a setup failure, a cloud error and an unread finish; then Working, Idle and Archived, in that order.

import type { ChatUnread } from "../../../features/agent/chat-unread";
import { sidebarRowStatus, type SidebarRowStatus } from "../../sidebar-workspace-row-meta";
import type { StatusNote } from "../../../state/status-note";
import type { ChatThread } from "../../../state/store";
import type { ChatAwaitingKind } from "../../../features/agent/sessions-store";

export type AgentsSessionStatus = NonNullable<ChatAwaitingKind> | "running" | "idle";
export type AgentsGroupId = "needs-you" | "working" | "idle" | "archived";

export const AGENTS_GROUPS: ReadonlyArray<{ id: AgentsGroupId; label: string }> = [
  { id: "needs-you", label: "Needs you" },
  { id: "working", label: "Working" },
  { id: "idle", label: "Idle" },
  { id: "archived", label: "Archived" },
];

export interface AgentsRowSignal {
  status: AgentsSessionStatus;
  unread: ChatUnread;
  /** Only for a child in its own workspace: that workspace's state. */
  setupFailed?: boolean;
  cloudStatus?: string | null;
  cloudError?: boolean;
  /** Its own cloud machine is stopping or stopped, not being woken, and this Mac holds no send for the chat: a
   *  running status is stale (agentsChildCloudAsleep). */
  cloudAsleep?: boolean;
  archived?: boolean;
  /** Its agent's own words. */
  note?: StatusNote;
}

/** The status word a row shows, in the sidebar's priority and colours; null
 *  leaves line 2 to the time. */
export function agentsRowStatus(signal: AgentsRowSignal): SidebarRowStatus | null {
  if (signal.archived) return null;
  return sidebarRowStatus({
    archiving: false,
    setupFailed: !!signal.setupFailed,
    cloudStatus: signal.cloudStatus ?? null,
    awaiting: signal.status === "running" || signal.status === "idle" ? null : signal.status,
    working: signal.status === "running" && !signal.cloudAsleep,
    unread: signal.unread,
    note: signal.note,
  });
}

export function agentsGroupOf(signal: AgentsRowSignal): AgentsGroupId {
  if (signal.archived) return "archived";
  if (signal.setupFailed || signal.cloudError || signal.note?.waiting) return "needs-you";
  if (signal.status === "running") {
    // A stopping or stopped machine runs nothing; its stale running chat groups as the row reads (agentsRowStatus).
    if (!signal.cloudAsleep) return "working";
    return signal.unread ? "needs-you" : "idle";
  }
  if (signal.status !== "idle" || signal.unread) return "needs-you";
  return "idle";
}

/** Where a child runs, shown only when it is not this workspace: a laptop or
 *  a cloud for its own workspace, and its project when that differs too. */
export interface AgentsRowPlace {
  separate: boolean;
  cloud: boolean;
  project: string | null;
}

export function agentsRowPlace(
  chat: Pick<ChatThread, "folder">,
  args: {
    folder: string;
    /** The workspace that owns the tab's folder, and the child's. */
    current: { id: string; project?: { id: string; name: string } | null } | null;
    child: { id: string; project?: { id: string; name: string } | null } | null;
    cloud: boolean;
  },
): AgentsRowPlace {
  const separate = args.current && args.child ? args.child.id !== args.current.id : chat.folder !== args.folder;
  if (!separate) return { separate: false, cloud: false, project: null };
  const project = args.child?.project && args.child.project.id !== args.current?.project?.id ? args.child.project.name : null;
  return { separate: true, cloud: args.cloud, project };
}

/** Rows per group in display order; an empty group is left out. */
export function groupAgentsRows<T extends { group: AgentsGroupId }>(rows: readonly T[]) {
  return AGENTS_GROUPS.map((group) => ({ ...group, rows: rows.filter((row) => row.group === group.id) }))
    .filter((group) => group.rows.length > 0);
}

/** Whether a child's own cloud machine reports an error. Read by the child's
 *  folder, as its row's label is, so the label, its group and its parent's
 *  Needs you dot agree even before the live workspace list includes it. */
export function agentsChildCloudError(
  place: AgentsRowPlace,
  folder: string,
  errorFolders: ReadonlySet<string>,
): boolean {
  return place.separate && place.cloud && errorFolders.has(folder);
}

/** Whether a child in its own cloud workspace shows that machine asleep rather than its chat's running status:
 *  the machine is stopping or stopped and not being woken (asleepFolders, by folder as agentsChildCloudError), and
 *  this Mac holds no send for the chat. */
export function agentsChildCloudAsleep(
  place: AgentsRowPlace,
  folder: string,
  asleepFolders: ReadonlySet<string>,
  sending: boolean,
): boolean {
  return place.separate && place.cloud && asleepFolders.has(folder) && !sending;
}

/** One child's row signal, as the tab groups and labels it. A child in its own cloud workspace reads that machine
 *  by its folder: an error (agentsChildCloudError), or asleep (agentsChildCloudAsleep). */
export function agentsRowSignal(
  chat: { id: string; folder: string; archived?: boolean },
  input: {
    place: AgentsRowPlace;
    status: AgentsSessionStatus;
    unread: ChatUnread;
    setupFailed: boolean;
    errorFolders: ReadonlySet<string>;
    asleepFolders: ReadonlySet<string>;
    sending: boolean;
    note?: StatusNote;
  },
): AgentsRowSignal {
  return {
    status: input.status,
    unread: input.unread,
    archived: !!chat.archived,
    setupFailed: input.setupFailed,
    cloudError: agentsChildCloudError(input.place, chat.folder, input.errorFolders),
    cloudAsleep: agentsChildCloudAsleep(input.place, chat.folder, input.asleepFolders, input.sending),
    ...(input.note ? { note: input.note } : {}),
  };
}

/** The parents the tab lists: those with a child session or a native subagent
 *  of their own. A parent with neither has nothing to show here. The input
 *  list is returned as is when every parent qualifies. */
export function agentsParentRoots<T extends { chat: { id: string }; children: readonly unknown[] }>(
  roots: readonly T[],
  withNatives: ReadonlySet<string>,
): readonly T[] {
  const listed = roots.filter((root) => root.children.length > 0 || withNatives.has(root.chat.id));
  return listed.length === roots.length ? roots : listed;
}
