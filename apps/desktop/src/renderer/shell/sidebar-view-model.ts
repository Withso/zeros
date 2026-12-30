// Pure helpers behind the sidebar's View menu: which workspaces a filter keeps,
// the order they sort in, the extra groupings and a row's pull request marks.
import type { ChatUnread } from "../features/agent/chat-unread";
import type { Workspace } from "../platform/git";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import type {
  SidebarAgentStatusFilter,
  SidebarExtraGrouping,
  SidebarGroupingId,
  SidebarOwnerFilter,
  SidebarPrFilter,
  SidebarViewPreferences,
  SidebarWorkspaceSort,
} from "../state/sidebar-list-preferences";
import { SIDEBAR_AGENT_STATUS_FILTERS, SIDEBAR_PR_FILTERS, SIDEBAR_VIEW_DEFAULTS } from "../state/sidebar-list-preferences";
import { workspacePrTone } from "./workspace-glyph";
import { reconcileSetupFailureAcknowledgements } from "../state/setup-failure-acknowledgements";
import type { StatusNote } from "../state/status-note";

/** What the sidebar knows about a workspace's chats, read once for the list. */
export interface SidebarWorkspaceSignal {
  awaiting: "plan" | "input" | "approval" | null;
  working: boolean;
  unread: ChatUnread;
  draft: boolean;
  /** A queued message is being changed. Only the row says so; it is no status to filter by. */
  editing?: boolean;
  /** "Setup failed" still shows (not yet acknowledged). Absent: read the
   *  workspace's own setupState. */
  setupFailed?: boolean;
  /** The cloud workspace's machine reports an error. */
  cloudError?: boolean;
  /** A chat has a cloud send this Mac still holds (cloudSendInFlight): a stopped machine stays working for it. */
  sending?: boolean;
  /** Its agent's own words. Absent: none, or an engine or worker that doesn't send them. */
  note?: StatusNote;
}

export const NO_SIGNAL: SidebarWorkspaceSignal = Object.freeze({ awaiting: null, working: false, unread: false, draft: false });

/** The parts of a signal that answer a setup failure, as a comparable key. */
export function sidebarSignalKey(signal: SidebarWorkspaceSignal, chatIds: readonly string[] = []): string {
  return [signal.working ? 1 : 0, signal.awaiting ?? "-", signal.unread ? 1 : 0, chatIds.join(",")].join("|");
}

/** Whether a workspace moved on since `previous` (a sidebarSignalKey): an
 *  agent started working, or a question, plan or finished turn arrived. A
 *  change that comes with a different set of chats (chats hydrating after a
 *  relaunch, or a cloud workspace's chats arriving) is not an answer. */
export function sidebarSignalMovedOn(previous: string, signal: SidebarWorkspaceSignal, chatIds: readonly string[] = []): boolean {
  const [working, awaiting, unread, chats = ""] = previous.split("|");
  if (chats !== chatIds.join(",")) return false;
  return (signal.working && working !== "1") ||
    (signal.awaiting !== null && awaiting !== signal.awaiting) ||
    (signal.unread && unread !== "1");
}

/** One sidebar pass over setup failures. Setup leaving "failed" retires an
 *  acknowledgement whether or not the sidebar is shown, since setup can rerun
 *  from the Setup tab while it is collapsed. Chat signals answer a failure only
 *  while the sidebar observes them (`observing`), and only for a change seen
 *  across two passes: `seen` holds the last pass and starts fresh after a
 *  hidden one, so a failure that lands while an agent is busy still shows. */
export function observeSidebarSetupFailures(args: {
  workspaces: readonly { id: string; setupState?: string | null }[];
  seen: Map<string, string>;
  observing: {
    signalOf: (workspaceId: string) => SidebarWorkspaceSignal;
    chatIdsOf: (workspaceId: string) => readonly string[] | undefined;
  } | null;
}): void {
  const { workspaces, seen, observing } = args;
  reconcileSetupFailureAcknowledgements(workspaces, (id) => {
    const previous = seen.get(id);
    return !!observing && previous !== undefined &&
      sidebarSignalMovedOn(previous, observing.signalOf(id), observing.chatIdsOf(id));
  });
  seen.clear();
  if (!observing) return;
  for (const workspace of workspaces) {
    if (workspace.setupState === "failed") {
      seen.set(workspace.id, sidebarSignalKey(observing.signalOf(workspace.id), observing.chatIdsOf(workspace.id)));
    }
  }
}

/** Group › Status and Filter › Status, in the row's own priority
 * (sidebarRowStatus): a setup failure, a cloud error, a question or a plan
 * needs you ahead of a working agent; a finished unread turn needs you once
 * nothing is working. */
export function agentStatusOf(workspace: Workspace, signal: SidebarWorkspaceSignal = NO_SIGNAL): SidebarAgentStatusFilter {
  if (signal.setupFailed ?? workspace.setupState === "failed") return "needs-you";
  if (signal.cloudError || signal.awaiting || signal.note?.waiting) return "needs-you";
  if (signal.working) return "working";
  if (signal.unread) return "needs-you";
  return "idle";
}

export type PrMarkTone = Exclude<SidebarPrFilter, "none">;
/** A mark's colour: filters and groups know one Open state, the marks split
 *  off the open pull requests that are ready to merge. */
export type PrMarkDisplayTone = PrMarkTone | "ready";
export const PR_MARK_TONES: readonly PrMarkDisplayTone[] = ["ready", "open", "conflicts", "draft", "merged", "closed"];

export interface SidebarPullRequest {
  number: number;
  url: string | null;
  /** Its title as last read from GitHub; absent until known. */
  title?: string;
  repository: string | null;
  tone: PrMarkTone;
  /** An open pull request the island last saw ready to merge. */
  ready?: true;
}

/** Every pull request a workspace holds: one per repository, the primary one
 * taking the island's live state. */
export function workspacePullRequests(workspace: Workspace, islandKind: string | null = null): SidebarPullRequest[] {
  const repositories = workspace.repositories?.length ? workspace.repositories : null;
  const primary = repositories
    ? repositories.findIndex((repository) => repository.prNumber === workspace.prNumber && repository.prState === workspace.prState)
    : 0;
  const rows = repositories
    ? repositories.map((repository, index) => ({
        prNumber: repository.prNumber, prState: repository.prState, prUrl: repository.prUrl, prTitle: repository.prTitle ?? null,
        repository: repository.repository, island: index === primary ? islandKind : null,
      }))
    : [{ prNumber: workspace.prNumber, prState: workspace.prState, prUrl: workspace.prUrl, prTitle: workspace.prTitle ?? null, repository: null, island: islandKind }];
  return rows.flatMap((row) => {
    if (row.prNumber == null) return [];
    const tone = row.prState === "draft" ? "draft" : workspacePrTone(row, row.island);
    if (!tone) return [];
    return [{
      number: row.prNumber, url: row.prUrl, ...(row.prTitle ? { title: row.prTitle } : {}), repository: row.repository,
      ...(tone === "ready" ? { tone: "open" as const, ready: true as const } : { tone }),
    }];
  });
}

/** A PR mark's tooltip: each pull request's number and title ("#42 · Fix
 * login"), one per line; null while no title is known. */
export function prMarkTooltip(pulls: readonly SidebarPullRequest[]): string | null {
  if (!pulls.some((pull) => pull.title)) return null;
  return pulls
    .map((pull) => {
      const name = pull.repository && pulls.length > 1 ? `${pull.repository} #${pull.number}` : `#${pull.number}`;
      return pull.title ? `${name} · ${pull.title}` : name;
    })
    .join("\n");
}

export interface PrMarkGroup { tone: PrMarkDisplayTone; pulls: SidebarPullRequest[] }

export function prMarkDisplayTone(pull: SidebarPullRequest): PrMarkDisplayTone {
  return pull.ready ? "ready" : pull.tone;
}

export function prMarkGroups(pulls: readonly SidebarPullRequest[]): PrMarkGroup[] {
  return PR_MARK_TONES.flatMap((tone) => {
    const group = pulls.filter((pull) => prMarkDisplayTone(pull) === tone);
    return group.length ? [{ tone, pulls: group }] : [];
  });
}

export type PrMarkLayout = "separate" | "combined" | "single";

const digits = (n: number) => String(n).length;
/** Estimated pixel widths of the three PR mark steps at 11px tabular figures. */
export function prMarkWidth(groups: readonly PrMarkGroup[], layout: PrMarkLayout): number {
  const total = groups.reduce((sum, group) => sum + group.pulls.length, 0);
  if (layout === "single") return 14 + 2 + digits(total) * 7;
  if (layout === "combined") return groups.length * 12 + (groups.length - 1) * 3 + 4 + digits(total) * 7;
  return groups.reduce((sum, group) => sum + 12 + 2 + digits(group.pulls.length) * 7, 0) + (groups.length - 1) * 6;
}

/** Separate marks while they fit, then one combined group, then one blue icon.
 * A single state is never combined. Compact rows combine past two states. */
export function prMarkLayout(groups: readonly PrMarkGroup[], available: number, compact = false): PrMarkLayout {
  if (groups.length <= 1) return "separate";
  if (compact) return groups.length > 2 ? "single" : "separate";
  if (prMarkWidth(groups, "separate") <= available) return "separate";
  if (prMarkWidth(groups, "combined") <= available) return "combined";
  return "single";
}

export function isCloudRow(workspace: Pick<Workspace, "placement" | "path">): boolean {
  return workspace.placement === "cloud" || isCloudWorkspace(workspace.path);
}

type SidebarRowFilters = Pick<SidebarViewPreferences, "statuses" | "prStates" | "owners" | "unreadOnly" | "draftOnly">;

/** Whether the view narrows the list beyond the per-owner repository and
 * placement filters. */
export function sidebarViewFilters(view: SidebarRowFilters): boolean {
  return view.statuses.length > 0 || view.prStates.length > 0 || view.owners.length > 0 || view.unreadOnly || view.draftOnly;
}

export function filterSidebarWorkspaces(
  workspaces: readonly Workspace[],
  view: SidebarRowFilters,
  signalOf: (workspace: Workspace) => SidebarWorkspaceSignal,
  ownerOf?: (workspace: Workspace) => SidebarOwnerFilter | null,
  islandOf?: (workspace: Workspace) => string | null,
): readonly Workspace[] {
  if (!sidebarViewFilters(view)) return workspaces;
  return workspaces.filter((workspace) => {
    const signal = signalOf(workspace);
    if (view.unreadOnly && !signal.unread) return false;
    if (view.draftOnly && !signal.draft) return false;
    if (view.statuses.length && !view.statuses.includes(agentStatusOf(workspace, signal))) return false;
    if (view.prStates.length) {
      const tones = workspacePullRequests(workspace, islandOf?.(workspace) ?? null).map((pull) => pull.tone);
      if (!(tones.length ? tones.some((tone) => view.prStates.includes(tone)) : view.prStates.includes("none"))) return false;
    }
    if (view.owners.length && ownerOf) {
      const owner = ownerOf(workspace);
      if (owner && !view.owners.includes(owner)) return false;
    }
    return true;
  });
}

/** How many workspaces each choice of Filter › Status and Filter › PR state would show. */
export interface SidebarFilterCounts {
  statuses: Record<SidebarAgentStatusFilter, number>;
  prStates: Record<SidebarPrFilter, number>;
}

export function sidebarFilterCounts(
  workspaces: readonly Workspace[],
  signalOf: (workspace: Workspace) => SidebarWorkspaceSignal,
  islandOf: (workspace: Workspace) => string | null,
): SidebarFilterCounts {
  const statuses = Object.fromEntries(SIDEBAR_AGENT_STATUS_FILTERS.map(status => [status, 0])) as Record<SidebarAgentStatusFilter, number>;
  const prStates = Object.fromEntries(SIDEBAR_PR_FILTERS.map(state => [state, 0])) as Record<SidebarPrFilter, number>;
  for (const workspace of workspaces) {
    statuses[agentStatusOf(workspace, signalOf(workspace))] += 1;
    const tones = new Set(workspacePullRequests(workspace, islandOf(workspace)).map(pull => pull.tone));
    if (tones.size === 0) prStates.none += 1;
    for (const tone of tones) prStates[tone] += 1;
  }
  return { statuses, prStates };
}

const finite = (value: number | null | undefined) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** Since when a workspace exists. Another computer doesn't say; its last activity stands in. */
export function workspaceCreatedAt(workspace: Workspace): number {
  return finite(workspace.createdAt) || finite(workspace.lastActiveAt);
}

export function workspaceUpdatedAt(workspace: Workspace, activeAt?: number): number {
  return Math.max(finite(workspace.createdAt), finite(workspace.lastActiveAt), finite(activeAt));
}

/** A stable comparator for the sort, direction and Needs you on top. */
export function sidebarWorkspaceComparator(args: {
  sort: SidebarWorkspaceSort;
  direction: "desc" | "asc";
  needsYouFirst: boolean;
  label: (workspace: Workspace) => string;
  activeAt: (workspace: Workspace) => number | undefined;
  needsYou: (workspace: Workspace) => boolean;
}): (a: Workspace, b: Workspace) => number {
  const { sort, direction, needsYouFirst, label, activeAt, needsYou } = args;
  const sign = direction === "asc" ? -1 : 1;
  return (a, b) => {
    if (needsYouFirst) {
      const delta = Number(needsYou(b)) - Number(needsYou(a));
      if (delta) return delta;
    }
    // Name reads A→Z by default; the direction flips it.
    if (sort === "name") return sign * label(a).localeCompare(label(b), undefined, { sensitivity: "base", numeric: true });
    const at = (workspace: Workspace) => sort === "created" ? workspaceCreatedAt(workspace) : workspaceUpdatedAt(workspace, activeAt(workspace));
    return sign * (at(b) - at(a));
  };
}

export interface SidebarGroupKey { key: string; label: string }

export function recencyGroup(at: number, now = Date.now()): SidebarGroupKey {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const daysBack = (days: number) => new Date(start.getFullYear(), start.getMonth(), start.getDate() - days).getTime();
  if (at >= daysBack(0)) return { key: "today", label: "Today" };
  if (at >= daysBack(1)) return { key: "yesterday", label: "Yesterday" };
  if (at >= daysBack(6)) return { key: "week", label: "This week" };
  if (at >= daysBack(29)) return { key: "month", label: "This month" };
  return { key: "older", label: "Older" };
}

const RECENCY_ORDER = ["today", "yesterday", "week", "month", "older"] as const;
const RECENCY_LABELS: Record<(typeof RECENCY_ORDER)[number], string> = {
  today: "Today", yesterday: "Yesterday", week: "This week", month: "This month", older: "Older",
};
const PR_LABELS: Record<SidebarPrFilter, string> = { open: "Open", conflicts: "Needs attention", draft: "Draft", merged: "Merged", closed: "Closed", none: "No pull request" };
const PR_ORDER: readonly SidebarPrFilter[] = ["open", "conflicts", "draft", "merged", "closed", "none"];
const STATUS_LABELS: Record<SidebarAgentStatusFilter, string> = { "needs-you": "Needs you", working: "Working", idle: "Idle" };
const STATUS_ORDER: readonly SidebarAgentStatusFilter[] = ["needs-you", "working", "idle"];

export const AGENT_STATUS_LABELS = STATUS_LABELS;
export const PR_FILTER_LABELS = PR_LABELS;

/** Group › Status's last group: archived workspaces, from the archive list. */
export const ARCHIVED_STATUS_GROUP = { key: "archived", label: "Archived" } as const;

/** Every group key a grouping can show, in its default order, with labels.
 * Repository's keys are its projects and come from the caller. */
export function sidebarDefaultGroups(grouping: Exclude<SidebarGroupingId, "repository">): readonly SidebarGroupKey[] {
  switch (grouping) {
    case "status":
      return [...STATUS_ORDER.map((key) => ({ key, label: STATUS_LABELS[key] })), ARCHIVED_STATUS_GROUP];
    case "placement":
      return [{ key: "local", label: "This Mac" }, { key: "cloud", label: "Cloud" }];
    case "owner":
      return [{ key: "mine", label: "Mine" }, { key: "following", label: "Following" }];
    case "recency":
      return RECENCY_ORDER.map((key) => ({ key, label: RECENCY_LABELS[key] }));
    case "pr":
      return PR_ORDER.map((key) => ({ key, label: PR_LABELS[key] }));
  }
}

/** Apply the user's order to a grouping's groups: listed keys first, in that
 * order, then the rest in their default order. */
export function orderSidebarGroups<T>(groups: readonly T[], keyOf: (group: T) => string, order: readonly string[] | undefined): T[] {
  if (!order?.length) return [...groups];
  const rank = new Map(order.map((key, index) => [key, index]));
  return groups
    .map((group, index) => ({ group, index, rank: rank.get(keyOf(group)) }))
    .sort((a, b) => (a.rank ?? order.length + a.index) - (b.rank ?? order.length + b.index))
    .map(({ group }) => group);
}

/** The order after moving `key` to `to` (an index in the current order). */
export function moveSidebarGroup(keys: readonly string[], key: string, to: number): string[] {
  const from = keys.indexOf(key);
  if (from < 0) return [...keys];
  const next = keys.filter((entry) => entry !== key);
  const target = Math.max(0, Math.min(next.length, to > from ? to - 1 : to));
  next.splice(target, 0, key);
  return next;
}

/** The group a workspace falls in for a grouping beyond Repository. */
export function extraGroupOf(
  grouping: SidebarExtraGrouping | "status",
  workspace: Workspace,
  context: { signal: SidebarWorkspaceSignal; activeAt?: number; owner?: SidebarOwnerFilter | null; island?: string | null; now?: number },
): SidebarGroupKey & { order: number } {
  switch (grouping) {
    case "placement":
      return isCloudRow(workspace) ? { key: "cloud", label: "Cloud", order: 1 } : { key: "local", label: "This Mac", order: 0 };
    case "owner":
      return context.owner === "following" ? { key: "following", label: "Following", order: 1 } : { key: "mine", label: "Mine", order: 0 };
    case "recency": {
      const group = recencyGroup(workspaceUpdatedAt(workspace, context.activeAt), context.now);
      return { ...group, order: RECENCY_ORDER.indexOf(group.key as (typeof RECENCY_ORDER)[number]) };
    }
    case "pr": {
      const tones = workspacePullRequests(workspace, context.island ?? null).map((pull) => pull.tone);
      const tone = PR_ORDER.find((value) => value !== "none" && tones.includes(value)) ?? "none";
      return { key: tone, label: PR_LABELS[tone], order: PR_ORDER.indexOf(tone) };
    }
    case "status": {
      const status = agentStatusOf(workspace, context.signal);
      return { key: status, label: STATUS_LABELS[status], order: STATUS_ORDER.indexOf(status) };
    }
  }
}

/** The group an in-flight create falls in: it is being worked on, it is new
 * today, it has no pull request and it is the viewer's own. */
export function pendingGroupOf(grouping: SidebarExtraGrouping | "status", cloud: boolean): SidebarGroupKey & { order: number } {
  switch (grouping) {
    case "placement":
      return cloud ? { key: "cloud", label: "Cloud", order: 1 } : { key: "local", label: "This Mac", order: 0 };
    case "recency":
      return { key: "today", label: RECENCY_LABELS.today, order: 0 };
    case "pr":
      return { key: "none", label: PR_LABELS.none, order: PR_ORDER.indexOf("none") };
    case "status":
      return { key: "working", label: STATUS_LABELS.working, order: STATUS_ORDER.indexOf("working") };
    case "owner":
      return { key: "mine", label: "Mine", order: 0 };
  }
}

export type SidebarViewKey = keyof SidebarViewPreferences;
/** Which view options differ from the default, so the menu can mark them. */
export function changedSidebarView(view: SidebarViewPreferences, keys: readonly SidebarViewKey[]): SidebarViewKey[] {
  return keys.filter((key) => JSON.stringify(view[key]) !== JSON.stringify(SIDEBAR_VIEW_DEFAULTS[key]));
}
