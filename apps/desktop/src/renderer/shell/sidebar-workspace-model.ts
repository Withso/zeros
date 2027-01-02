// ──────────────────────────────────────────────────────────
// Sidebar workspace list — the pure projection behind AppSidebar
// ──────────────────────────────────────────────────────────
//
// The sidebar lists the same live workspace union the Dashboard and repository
// hub read. This module only decides ORDER and GROUPING, so it stays pure and
// unit-testable:
//
//   Repository every registered Git repository is a header (even with no
//             workspaces, so its + remains reachable), followed by its
//             in-flight creates (newest first) and its workspaces (newest
//             first). A legacy plain folder has no header: its folder row is
//             the repository, so painting both would name it twice. Without
//             workspace history, that row opens the folder's settings.
//   Status    and the other View-menu groupings: the caller's extraGroup
//             (Needs you, Working, Idle; placement, owner, recency, PR state).
//   None      one mixed list with repository icons on its workspace rows.
// A Sub-group splits each group's rows again under their own headers, and the
// user's group order and hidden groups apply to the first level.
// All modes filter by repository and sort by latest update (default) or creation.
// Pending creates lead their group; unopened folders retain settings access.
//
// A collapsed repository keeps its active row visible, so the selection never
// disappears from the navigation while the rest of the group is folded away.

import type { Workspace } from "../platform/git";
import type { MachineWorkspace } from "./sidebar-machine-workspace";
import { orderSidebarGroups, workspaceCreatedAt } from "./sidebar-view-model";
import { isCloudWorkspace } from "../platform/bridge/cloud-workspace-key";
import type { PendingWorkspaceCreate } from "../state/pending-workspaces";
import type { Project } from "../state/projects-store";
import type { SidebarWorkspaceSort } from "../state/sidebar-list-preferences";
import { selectLiveVisible } from "../state/live-workspace-selectors";
import { findProjectForFolder } from "../state/workspace-resolution";
import { projectDisplayName } from "../state/project-identity";
import { arrangeSections, type HideableSectionId, type MovableSectionId } from "../state/sidebar-section-layout";
import type { OwnSectionView } from "../state/sidebar-section-view";
import { isOwnSectionId, type OwnSectionId } from "../state/sidebar-sections";
import { repositoryCollapseKey } from "./sidebar-collapsed-repositories";
import {
  workspaceTabGroups,
  type WorkspaceListFilter,
  type WorkspaceTabActivity,
} from "../state/workspace-list-filter";

/** Keep released preference values; their labels are Repository and None. */
export type SidebarWorkspaceListFilter = "grouped" | "status" | "ungrouped";

export const SIDEBAR_WORKSPACE_LIST_FILTERS: readonly SidebarWorkspaceListFilter[] =
  ["grouped", "status", "ungrouped"];

/** Fold older persisted presentations into the ones the sidebar offers. Active
 * was an activity-ordered mixed list, so it stays mixed; a repository-only
 * filter returns to the default grouping, where that repository is still one
 * of the groups. The store keeps parsing every legacy value. */
export function sidebarWorkspaceListFilter(
  filter: WorkspaceListFilter,
): SidebarWorkspaceListFilter {
  return filter === "status" ? "status" : filter === "ungrouped" || filter === "active"
    ? "ungrouped"
    : "grouped";
}

export type SidebarWorkspaceItem =
  | {
      kind: "workspace";
      key: string;
      project: Project;
      workspace: Workspace;
      /** Child-workspace nesting (`zeros local`): 0 for a top-level row. */
      depth?: number;
      /** Child workspaces listed under this row, shown or not. */
      childCount?: number;
      folded?: readonly Workspace[];
      /** Whether this row's child workspaces are shown. */
      expanded?: boolean;
      /** A child whose parent belongs to the same project: its leading slot
       *  shows a dot instead of repeating the project's logo. */
      sameProjectAsParent?: boolean;
    }
  | {
      kind: "pending";
      key: string;
      project: Project;
      pending: PendingWorkspaceCreate;
    }
  | {
      /** A workspace on another of the person's computers. */
      kind: "machine";
      key: string;
      /** The project here that stands for its repository, or its own name for one that none does. */
      project: Project;
      row: MachineWorkspace;
    };

/** A second-level group under a group or repository (View › Group › Sub-group). */
export interface SidebarSubgroup {
  key: string;
  label: string;
  /** Set for a repository sub-group: its header carries the logo. */
  project?: Project;
  items: SidebarWorkspaceItem[];
}

export interface SidebarSubgroupKey {
  key: string;
  label: string;
  order: number;
  project?: Project;
}

export type SidebarWorkspaceEntry =
  | {
      /** Settings access for a plain folder with no projected workspace. */
      kind: "folder";
      key: string;
      project: Project;
    }
  | {
      kind: "repository";
      key: string;
      project: Project;
      /** What the header calls the repository (see projectDisplayName). */
      name: string;
      /** Every row owned by the repository, before collapse is applied. */
      items: SidebarWorkspaceItem[];
      subgroups?: SidebarSubgroup[];
      /** Hidden from the Group menu, kept only for the open workspace. */
      concealed?: boolean;
    }
  | {
      /** A View-menu grouping beyond Repository (status, placement, owner,
       * recency, pull request state). */
      kind: "group";
      key: string;
      groupKey: string;
      label: string;
      items: SidebarWorkspaceItem[];
      subgroups?: SidebarSubgroup[];
      concealed?: boolean;
    }
  | {
      kind: "row";
      key: string;
      item: SidebarWorkspaceItem;
    };

/** The identity a row is selected by: the engine id, or the optimistic
 * create token until that create's real row replaces it. */
export function sidebarItemSelectionKey(item: SidebarWorkspaceItem): string {
  return item.kind === "workspace" ? item.workspace.id : item.kind === "machine" ? item.row.key : item.pending.token;
}

function projectForPending(
  pending: PendingWorkspaceCreate,
  projects: readonly Project[],
): Project | null {
  return (
    projects.find((candidate) => candidate.repoRoot === pending.repoRoot) ??
    (pending.placement === "cloud" ? projects.find(candidate => candidate.repoSlug === pending.repoSlug) : null) ??
    findProjectForFolder(pending.repoRoot, projects)
  );
}

function workspaceItem(
  project: Project,
  workspace: Workspace,
): SidebarWorkspaceItem {
  return {
    kind: "workspace",
    key: `workspace:${workspace.id}`,
    project,
    workspace,
  };
}

function pendingItem(
  project: Project,
  pending: PendingWorkspaceCreate,
): SidebarWorkspaceItem {
  return {
    kind: "pending",
    key: `pending:${pending.token}`,
    project,
    pending,
  };
}

/** Without a project here its display identity stays in the row, never in the project registry. */
function machineItem(project: Project | undefined, row: MachineWorkspace): SidebarWorkspaceItem {
  return { kind: "machine", key: `machine:${row.key}`, row, project: project ?? { id: `machine-repository:${row.repository.key}`, name: row.repository.name,
    repoRoot: row.key, repoSlug: row.key, originUrl: null, addedAt: 0 } };
}

function finiteTimestamp(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}


/** Project the live workspace union and in-flight creates into sidebar
 * entries. Inputs are never mutated; ordering is deterministic. */
/** The sidebar's This Mac / Cloud view filter. Returns the same array when nothing is hidden. */
export function rowsShownForPlacements<T extends { placement?: Workspace["placement"]; path?: string | null; organizationId?: string | null }>(
  rows: readonly T[],
  hidden: readonly ("local" | "cloud")[],
): readonly T[] {
  if (hidden.length === 0) return rows;
  const cloud = (row: T) => row.placement === "cloud" || isCloudWorkspace(row.path ?? undefined);
  return rows.filter((row) => !hidden.includes(cloud(row) ? "cloud" : "local"));
}

/** Move each agent-created workspace under the workspace whose chat created
 * it. Children stay hidden until their parent is in `expanded`; one in
 * `topLevel` keeps its own row. */
export function nestChildWorkspaces(
  items: readonly SidebarWorkspaceItem[],
  expanded: ReadonlySet<string>,
  topLevel?: ReadonlySet<string>,
): SidebarWorkspaceItem[] {
  const ids = new Set(items.flatMap(item => item.kind === "workspace" ? [item.workspace.id] : []));
  const childrenOf = new Map<string, SidebarWorkspaceItem[]>();
  const top: SidebarWorkspaceItem[] = [];
  for (const item of items) {
    const parent = item.kind === "workspace" ? item.workspace.parentWorkspaceId : null;
    if (item.kind === "workspace" && parent && parent !== item.workspace.id && ids.has(parent) && !topLevel?.has(item.workspace.id)) {
      const rows = childrenOf.get(parent);
      if (rows) rows.push(item);
      else childrenOf.set(parent, [item]);
    } else top.push(item);
  }
  if (childrenOf.size === 0) return [...items];
  const out: SidebarWorkspaceItem[] = [];
  const seen = new Set<string>();
  const visit = (item: SidebarWorkspaceItem, depth: number, parentProjectId: string | null, hidden?: Workspace[]) => {
    if (seen.has(item.key)) return;
    seen.add(item.key);
    if (item.kind !== "workspace") { out.push(item); return; }
    const children = childrenOf.get(item.workspace.id) ?? [];
    const open = children.length > 0 && expanded.has(item.workspace.id);
    const folded = hidden ?? (children.length && !open ? [] : undefined);
    if (hidden) hidden.push(item.workspace);
    else out.push(children.length || depth
      ? { ...item, depth, folded, childCount: children.length, expanded: open, ...(depth ? { sameProjectAsParent: item.project.id === parentProjectId } : {}) }
      : item);
    for (const child of children) visit(child, depth + 1, item.project.id, folded);
  };
  for (const item of top) visit(item, 0, null);
  return out;
}

const NO_EXPANDED: ReadonlySet<string> = new Set();

export function buildSidebarWorkspaceEntries(args: {
  /** Workspaces whose child workspaces are shown; others start collapsed. */
  expandedWorkspaceIds?: ReadonlySet<string>;
  /** Child workspaces listed on their own, never under their parent. */
  topLevelWorkspaceIds?: ReadonlySet<string>;
  filter: SidebarWorkspaceListFilter;
  sort?: SidebarWorkspaceSort;
  repositoryIds?: readonly string[];
  activity?: WorkspaceTabActivity;
  projects: readonly Project[];
  workspaces: readonly Workspace[];
  pending: readonly PendingWorkspaceCreate[];
  /** Workspaces on the person's other computers, in the same order and groups as the rest. Under Repository, one that
   *  no listed project stands for is left out: the caller shows it apart. */
  machines?: readonly MachineWorkspace[];
  /** unified-workspaces: one group per GitHub repository, holding its local and cloud workspaces. */
  projectGroupOf?: (projectId: string) => readonly Project[] | undefined;
  /** Replaces the sort's order (name, direction, Needs you on top). */
  compare?: (a: Workspace, b: Workspace) => number;
  /** Groups the mixed list by a View-menu grouping instead of `filter`. */
  extraGroup?: (item: SidebarWorkspaceItem) => { key: string; label: string; order: number };
  /** Splits each group's rows again (View › Group › Sub-group). */
  subGroup?: (item: SidebarWorkspaceItem) => SidebarSubgroupKey;
  /** First-level group keys (a repository's project id, or a group's key) in
   *  the user's order; unlisted groups follow in their default order. */
  groupOrder?: readonly string[];
  /** First-level group keys hidden from the Group menu. */
  hiddenGroups?: readonly string[];
  /** The open workspace: it stays listed even when its group is hidden. */
  keepWorkspaceId?: string | null;
  /** Drops repository and group headers that have no rows. */
  hideEmptyGroups?: boolean;
}): SidebarWorkspaceEntry[] {
  let entries = buildEntries(args);
  if (args.groupOrder?.length) entries = orderSidebarEntries(entries, args.groupOrder);
  if (args.hiddenGroups?.length) {
    const hidden = new Set(args.hiddenGroups);
    entries = entries.flatMap((entry): SidebarWorkspaceEntry[] => {
      const key = sidebarEntryGroupKey(entry);
      if (key === null || !hidden.has(key) || (entry.kind !== "repository" && entry.kind !== "group")) return [entry];
      const kept = entry.items.filter(item => item.kind !== "pending" && sidebarItemSelectionKey(item) === args.keepWorkspaceId);
      return kept.length ? [{ ...entry, items: kept, subgroups: undefined, concealed: true }] : [];
    });
  }
  return args.hideEmptyGroups
    ? entries.filter(entry => entry.kind === "row" || entry.kind === "folder" || entry.items.length > 0)
    : entries;
}

/** The projects a repository filter selects; empty means no filter. Selecting
 *  any side of a joined project selects the whole project. */
export function sidebarSelectedProjectIds(
  repositoryIds: readonly string[],
  projectGroupOf?: ((projectId: string) => readonly { id: string }[] | undefined) | null,
): Set<string> {
  return new Set(projectGroupOf
    ? repositoryIds.flatMap(id => projectGroupOf(id)?.map(project => project.id) ?? [id])
    : repositoryIds);
}

/** The key the Group menu orders and hides a first-level entry by. */
export function sidebarEntryGroupKey(entry: SidebarWorkspaceEntry): string | null {
  return entry.kind === "repository" ? entry.project.id : entry.kind === "group" ? entry.groupKey : null;
}

/** An order names no plain folders or rows without a group, so those keep their places among the groups. */
function orderSidebarEntries(entries: SidebarWorkspaceEntry[], order: readonly string[]): SidebarWorkspaceEntry[] {
  const grouped = (entry: SidebarWorkspaceEntry) => sidebarEntryGroupKey(entry) !== null;
  const groups = orderSidebarGroups(entries.filter(grouped), (entry) => sidebarEntryGroupKey(entry)!, order).values();
  return entries.map((entry) => (grouped(entry) ? groups.next().value! : entry));
}

function buildEntries(args: Parameters<typeof buildSidebarWorkspaceEntries>[0]): SidebarWorkspaceEntry[] {
  const { sort = "updated", activity, projectGroupOf, extraGroup, subGroup } = args;
  // Status is a View-menu grouping now; without its extraGroup it reads as None.
  const filter = extraGroup || args.filter === "status" ? "ungrouped" : args.filter;
  const nest = (items: SidebarWorkspaceItem[]) => nestChildWorkspaces(items, args.expandedWorkspaceIds ?? NO_EXPANDED, args.topLevelWorkspaceIds);
  // Sub-groups split before nesting, so a child nests under its parent only
  // when both land in the same sub-group.
  const finish = (items: SidebarWorkspaceItem[]): { items: SidebarWorkspaceItem[]; subgroups?: SidebarSubgroup[] } => {
    if (!subGroup) return { items: nest(items) };
    const groups = new Map<string, SidebarSubgroupKey & { items: SidebarWorkspaceItem[] }>();
    for (const item of items) {
      const group = subGroup(item);
      const existing = groups.get(group.key);
      if (existing) existing.items.push(item);
      else groups.set(group.key, { ...group, items: [item] });
    }
    const subgroups = [...groups.values()]
      .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label))
      .map(({ key, label, project, items: rows }) => ({ key, label, ...(project ? { project } : {}), items: nest(rows) }));
    return { items: subgroups.flatMap(group => group.items), subgroups };
  };
  const selectedIds = sidebarSelectedProjectIds(args.repositoryIds ?? [], projectGroupOf);
  const projects = selectedIds.size
    ? args.projects.filter(project => selectedIds.has(project.id))
    : args.projects;
  const visibleProjectIds = new Set(projects.map(project => project.id));
  const compare = args.compare ?? ((a: Workspace, b: Workspace) => {
    const timestamp = (workspace: Workspace) => sort === "created"
      ? workspaceCreatedAt(workspace)
      : Math.max(finiteTimestamp(workspace.createdAt), finiteTimestamp(workspace.lastActiveAt),
        finiteTimestamp(activity?.activeAtByWorkspaceId?.get(workspace.id)));
    return timestamp(b) - timestamp(a);
  });
  const machines = args.machines ?? [];
  const listedWorkspace = (item: SidebarWorkspaceItem) => item.kind === "machine" ? item.row.workspace : item.kind === "workspace" ? item.workspace : null;
  /** Workspaces here, in Cloud and on the person's computers, in one order. */
  const inOrder = (items: SidebarWorkspaceItem[]) => items.sort((a, b) => compare(listedWorkspace(a)!, listedWorkspace(b)!));
  const pendingByProject = new Map<string, PendingWorkspaceCreate[]>();
  const unregisteredCloudCreates: SidebarWorkspaceItem[] = [];
  for (const pending of args.pending) {
    const project = projectForPending(pending, args.projects);
    if (selectedIds.size && (!project || !selectedIds.has(project.id))) continue;
    if (!project) {
      // A first cloud create has no confirmed repository yet. Its display
      // identity stays in a non-navigable row, never in the project registry.
      if (pending.placement === "cloud" && pending.organizationId && pending.repository) {
        unregisteredCloudCreates.push(pendingItem({ id: `pending-repository:${pending.token}`,
          name: pending.repository.name, repoRoot: pending.repoRoot, repoSlug: pending.repoSlug,
          originUrl: pending.repository.originUrl, isGitRepository: true, addedAt: pending.startedAt }, pending));
      }
      continue;
    }
    const rows = pendingByProject.get(project.id);
    if (rows) rows.push(pending);
    else pendingByProject.set(project.id, [pending]);
  }
  for (const rows of pendingByProject.values()) {
    rows.sort((a, b) => finiteTimestamp(b.startedAt) - finiteTimestamp(a.startedAt));
  }

  const groups = workspaceTabGroups(
    filter,
    projects,
    selectLiveVisible(args.workspaces),
  );

  if (filter !== "grouped") {
    const pending = [...pendingByProject.entries()]
      .flatMap(([projectId, rows]) => {
        const project = projects.find((row) => row.id === projectId);
        return project ? rows.map((row) => ({ project, row })) : [];
      })
      .sort((a, b) => finiteTimestamp(b.row.startedAt) - finiteTimestamp(a.row.startedAt))
      .map(({ project, row }) => pendingItem(project, row));
    const workspaces: SidebarWorkspaceItem[] = machines.map(row => machineItem(args.projects.find(project => project.id === row.projectId), row));
    for (const workspace of groups[0]?.workspaces ?? []) {
      const project = findProjectForFolder(workspace.repoRoot, projects);
      // Cloud resolution uses the complete catalog. Recheck membership in this
      // projection so a filtered-out cloud repository cannot enter mixed rows.
      if (project && visibleProjectIds.has(project.id)) workspaces.push(workspaceItem(project, workspace));
    }
    inOrder(workspaces);
    const mixed = [...unregisteredCloudCreates, ...pending]
      .sort((a, b) => (b.kind === "pending" ? finiteTimestamp(b.pending.startedAt) : 0) - (a.kind === "pending" ? finiteTimestamp(a.pending.startedAt) : 0))
      .concat(workspaces);
    if (extraGroup) {
      const groups = new Map<string, { key: string; label: string; order: number; items: SidebarWorkspaceItem[] }>();
      for (const item of mixed) {
        const group = extraGroup(item);
        const existing = groups.get(group.key);
        if (existing) existing.items.push(item);
        else groups.set(group.key, { ...group, items: [item] });
      }
      const grouped: SidebarWorkspaceEntry[] = [...groups.values()]
        .sort((a, b) => a.order - b.order)
        .map(group => ({ kind: "group" as const, key: `group:${group.key}`, groupKey: group.key, label: group.label, ...finish(group.items) }));
      const represented = new Set(mixed.map((item) => item.project.id));
      for (const project of projects) {
        if (project.isGitRepository === false && !represented.has(project.id)) {
          grouped.push({ kind: "folder", key: `project:${project.id}`, project });
        }
      }
      return grouped;
    }
    const items = nest(mixed);
    const representedProjects = new Set(items.map((item) => item.project.id));
    const entries: SidebarWorkspaceEntry[] = items.map((item) => ({
      kind: "row" as const,
      key: item.key,
      item,
    }));
    for (const project of projects) {
      if (
        project.isGitRepository === false &&
        !representedProjects.has(project.id)
      ) {
        entries.push({ kind: "folder", key: `project:${project.id}`, project });
      }
    }
    return entries;
  }

  const workspacesByProject = new Map(
    groups.flatMap((group) =>
      group.project ? [[group.project.id, group.workspaces] as const] : [],
    ),
  );
  // A joined project paints once, where its first side is listed, under its
  // default local folder (members come default-first). That folder's header
  // key, and so its persisted collapse state, still applies.
  const painted = new Set<string>();
  const machineItemsOf = (project: Project) => machines.filter(row => row.projectId === project.id).map(row => machineItem(project, row));
  const entries = projects.flatMap((project): SidebarWorkspaceEntry[] => {
    if (painted.has(project.id)) return [];
    const members = (projectGroupOf?.(project.id) ?? [project]).filter(member => visibleProjectIds.has(member.id));
    if (members.length > 1) {
      for (const member of members) painted.add(member.id);
      const head = members[0];
      const memberOf = new Map<string, Project>();
      for (const member of members)
        for (const workspace of workspacesByProject.get(member.id) ?? []) memberOf.set(workspace.id, member);
      const items = [
        ...members.flatMap(member => (pendingByProject.get(member.id) ?? []).map(pending => ({ member, pending })))
          .sort((a, b) => finiteTimestamp(b.pending.startedAt) - finiteTimestamp(a.pending.startedAt))
          .map(({ member, pending }) => pendingItem(member, pending)),
        ...inOrder([...members.flatMap(member => workspacesByProject.get(member.id) ?? [])
          .map(workspace => workspaceItem(memberOf.get(workspace.id)!, workspace)), ...members.flatMap(machineItemsOf)]),
      ];
      return [{ kind: "repository" as const, key: `project:${head.id}`, project: head, name: projectDisplayName(head, projectGroupOf), ...finish(items) }];
    }
    const items = [
      ...(pendingByProject.get(project.id) ?? []).map((pending) =>
        pendingItem(project, pending),
      ),
      ...inOrder([...(workspacesByProject.get(project.id) ?? []).map((workspace) =>
        workspaceItem(project, workspace),
      ), ...machineItemsOf(project)]),
    ];
    if (project.isGitRepository === false) {
      if (items.length === 0) {
        return [{ kind: "folder", key: `project:${project.id}`, project }];
      }
      return items.map((item) => ({
        kind: "row" as const,
        key: item.key,
        item,
      }));
    }
    return [
      {
        kind: "repository" as const,
        key: `project:${project.id}`,
        project,
        name: projectDisplayName(project, projectGroupOf),
        ...finish(items),
      },
    ];
  });
  return [...unregisteredCloudCreates.map(item => ({ kind: "row" as const, key: item.key, item })), ...entries];
}

/** Every workspace/create row, in painted order, regardless of collapse.
 * Folder settings entries must never be treated as workspace destinations. */
export function sidebarWorkspaceItems(
  entries: readonly SidebarWorkspaceEntry[],
): SidebarWorkspaceItem[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "repository" || entry.kind === "group") return entry.items;
    return entry.kind === "row" ? [entry.item] : [];
  });
}

/** Removal follows the painted ordering and filter. A workspace archived from
 * Home may already be outside that filter; then use its first available row.
 * Pathless cloud creates are visible progress, not navigation destinations. */
export function sidebarNeighborAfterRemoval(
  entries: readonly SidebarWorkspaceEntry[],
  leaving: Workspace,
  busyIds: Readonly<Record<string, number>>,
): SidebarWorkspaceItem | null {
  const items = sidebarWorkspaceItems(entries);
  const index = items.findIndex(item => item.kind === "workspace" && item.workspace.id === leaving.id);
  // Archiving here never leads to another computer.
  const candidates = (index < 0 ? items : [...items.slice(0, index).reverse(), ...items.slice(index + 1)])
    .filter(item => item.kind !== "machine");
  for (const allowBusy of [false, true]) {
    const next = candidates.find(item => item.kind === "pending"
      ? !!item.pending.path && item.pending.path !== leaving.path
      : item.workspace.id !== leaving.id && item.workspace.path !== leaving.path &&
        (allowBusy || !(item.workspace.id in busyIds)));
    if (next) return next;
  }
  return null;
}

/** The rows a repository paints under its header. Collapsing keeps only the
 * selected row, so the active workspace is always visible in the sidebar. */
export function visibleRepositoryItems(
  items: readonly SidebarWorkspaceItem[],
  collapsed: boolean,
  activeSelectionKey: string | null,
): readonly SidebarWorkspaceItem[] {
  if (!collapsed) return items;
  if (!activeSelectionKey) return [];
  return items.filter(
    (item) => sidebarItemSelectionKey(item) === activeSelectionKey,
  );
}

export interface SidebarCollapseState {
  collapsedSections: readonly string[];
  collapsedGroups: readonly string[];
  collapsedRepositories: ReadonlySet<string>;
  activeSelectionKey: string | null;
}

/** The rows the sidebar actually draws, in painted order, applying the same
 * collapse rules as AppSidebar: a collapsed section, repository, group or
 * sub-group keeps only the open workspace. Keyboard numbering follows this. */
export function sidebarDrawnItems(
  sections: readonly { id: string | null; entries: readonly SidebarWorkspaceEntry[] }[],
  collapse: SidebarCollapseState,
): SidebarWorkspaceItem[] {
  const { collapsedSections, collapsedGroups, collapsedRepositories, activeSelectionKey } = collapse;
  const groupRows = (collapseKey: string, items: readonly SidebarWorkspaceItem[],
    subgroups: readonly SidebarSubgroup[] | undefined, collapsed: boolean): readonly SidebarWorkspaceItem[] =>
    !subgroups || collapsed
      ? visibleRepositoryItems(items, collapsed, activeSelectionKey)
      : subgroups.flatMap(subgroup => visibleRepositoryItems(
        subgroup.items, collapsedGroups.includes(`${collapseKey}/${subgroup.key}`), activeSelectionKey));
  return sections.flatMap(section => {
    if (collapsedSections.includes(section.id ?? "mine")) {
      return sidebarWorkspaceItems(section.entries).filter(item => sidebarItemSelectionKey(item) === activeSelectionKey);
    }
    return section.entries.flatMap(entry => {
      if (entry.kind === "row") return [entry.item];
      if (entry.kind === "group")
        return groupRows(entry.key, entry.items, entry.subgroups, !!entry.concealed || collapsedGroups.includes(entry.key));
      if (entry.kind === "repository")
        return groupRows(`${section.id ? `${section.id}:` : ""}repository:${entry.project.id}`, entry.items, entry.subgroups,
          !!entry.concealed || collapsedRepositories.has(repositoryCollapseKey(section.id, entry.project.id)));
      return [];
    });
  });
}

/** The list scroll offset that brings an item fully into view while moving as
 * little as possible. All geometry shares one (client) coordinate space. An
 * item taller than the viewport aligns its top edge. */
export function sidebarScrollTopToReveal(args: {
  scrollTop: number;
  viewportTop: number;
  viewportBottom: number;
  itemTop: number;
  itemBottom: number;
}): number {
  const { scrollTop, viewportTop, viewportBottom, itemTop, itemBottom } = args;
  if (itemTop < viewportTop) {
    return Math.max(0, scrollTop - (viewportTop - itemTop));
  }
  if (itemBottom > viewportBottom) {
    const tallerThanViewport =
      itemBottom - itemTop > viewportBottom - viewportTop;
    return (
      scrollTop +
      (tallerThanViewport ? itemTop - viewportTop : itemBottom - viewportBottom)
    );
  }
  return scrollTop;
}

/** Zeros' own sections; the person's stand between Pinned and Following until they are moved. */
type BuiltInSectionId = "pinned" | "following" | "mine";
export type SidebarSectionId = BuiltInSectionId | OwnSectionId;
export interface SidebarSection {
  /** Null for My workspaces outside Team sharing, whose groups keep the keys
   *  (and so the collapse) they have while nothing is pinned. */
  id: SidebarSectionId | null;
  label: string;
  entries: SidebarWorkspaceEntry[];
  /** An own section's workspaces that the list's filters leave, before its own. */
  workspaces?: readonly Workspace[];
  /** An own section's rows that aren't drawn: a filter hides them, the list's or its own, or the section is concealed. */
  hidden?: readonly Workspace[];
  /** Hidden, and here only for the open workspace: it shows that row alone. */
  concealed?: boolean;
}
export const SECTION_LABELS: Record<BuiltInSectionId, string> = { pinned: "Pinned", mine: "My workspaces", following: "Following" };

type SidebarEntriesArgs = Parameters<typeof buildSidebarWorkspaceEntries>[0];
/** What an own section's Group, Sort and Filter change inside it. */
export interface OwnSectionProjection {
  args: Partial<Pick<SidebarEntriesArgs, "filter" | "extraGroup" | "subGroup" | "compare">>;
  /** The rows its own filter leaves. */
  shown: (workspaces: readonly Workspace[]) => readonly Workspace[];
}

/** Child workspaces nobody placed that the parent's section lists under a
 * placed parent, by the grouping used inside that section: they go there with
 * it instead of surfacing as rows of their own. */
function childrenOfPlaced(
  placed: ReadonlyMap<string, SidebarSectionId>,
  { workspaces, projects, projectGroupOf }: SidebarEntriesArgs,
  groupingIn: (section: SidebarSectionId) => Pick<SidebarEntriesArgs, "filter" | "extraGroup" | "subGroup">,
): Map<string, SidebarSectionId> {
  const byId = new Map(workspaces.map(workspace => [workspace.id, workspace]));
  const groupOf = (workspace: Workspace, { filter, extraGroup, subGroup }: ReturnType<typeof groupingIn>) => {
    const project = findProjectForFolder(workspace.repoRoot, projects);
    if (!project) return null;
    const item = workspaceItem(project, workspace);
    const group = extraGroup ? extraGroup(item).key : filter === "grouped" ? (projectGroupOf?.(project.id)?.[0] ?? project).id : null;
    return JSON.stringify([group, subGroup?.(item).key ?? null]);
  };
  const found = new Map<string, SidebarSectionId>();
  for (const workspace of workspaces) {
    const line = new Set<Workspace>();
    let row: Workspace | undefined = workspace;
    while (row && !placed.has(row.id) && !line.has(row)) {
      line.add(row);
      row = row.parentWorkspaceId ? byId.get(row.parentWorkspaceId) : undefined;
    }
    const parent = row, section = parent && placed.get(parent.id);
    if (!section || line.size === 0) continue;
    const grouping = groupingIn(section), group = groupOf(parent, grouping);
    if ([...line].every(child => groupOf(child, grouping) === group)) for (const { id } of line) found.set(id, section);
  }
  return found;
}

/** Whatever the list is grouped by: Pinned, the person's own sections and (Team
 * sharing) followed teammates' workspaces in `sectionOrder`, and always My
 * workspaces last. A workspace sits in one section (`sectionOf` says which),
 * and a teammate's workspace that is in none stays on Home. Pending creates are
 * the viewer's own, in the section Create was given or in My workspaces. Only
 * My workspaces keeps empty repositories and plain folders; Pinned and
 * Following show only when they have rows, an own section always. A place the
 * person gave outranks a group hidden from the Group menu, and a placed child
 * keeps its own row even under a placed parent. A row that an own section's
 * filter hides stays in that section. Keys are prefixed per section so React
 * and the DOM see each entry once. */
export function buildSidebarSections(args: SidebarEntriesArgs & {
  sectionOf: (workspace: Workspace) => SidebarSectionId | null;
  ownSections?: readonly { id: OwnSectionId; name: string; view?: OwnSectionView }[];
  projectOwnSection?: (view: OwnSectionView) => OwnSectionProjection;
  /** The order the person gave the sections. My workspaces is last in any. */
  sectionOrder?: readonly MovableSectionId[];
  /** `workspaces` before the list's filters, for the rows that own sections hide. */
  allWorkspaces?: readonly Workspace[];
  /** The owner shares: My workspaces is one section of several, not the whole list. */
  sharing: boolean;
}): SidebarSection[] {
  const { sectionOf, sharing, ownSections = [], sectionOrder = [], projectOwnSection, allWorkspaces = args.workspaces, ...base } = args;
  const projections = new Map<SidebarSectionId, OwnSectionProjection>(projectOwnSection
    ? ownSections.flatMap(({ id, view }) => view ? [[id, projectOwnSection(view)] as const] : []) : []);
  const placedByHand = (section: SidebarSectionId | null): section is SidebarSectionId => section === "pinned" || isOwnSectionId(section);
  const placeAll = (workspaces: readonly Workspace[]) => {
    const sectionById = new Map(workspaces.map(workspace => {
      const section = sectionOf(workspace);
      return [workspace.id, sharing || placedByHand(section) ? section : "mine"];
    }));
    const placed = new Map([...sectionById].flatMap(([id, section]) => placedByHand(section) ? [[id, section] as const] : []));
    // Only listed rows: a teammate's workspace nobody here follows stays on Home even under a placed parent.
    const listed = workspaces.filter(workspace => sectionById.get(workspace.id));
    if (placed.size) for (const [id, section] of childrenOfPlaced(placed, { ...base, workspaces: listed }, section => ({ ...base, ...projections.get(section)?.args })))
      sectionById.set(id, section);
    return { sectionById, placed };
  };
  const { sectionById, placed } = placeAll(base.workspaces);

  const projectIds = new Set(base.projects.map(project => project.id));
  const selectedIds = sidebarSelectedProjectIds(base.repositoryIds ?? [], base.projectGroupOf);
  const projectIdOf = (workspace: Workspace) => findProjectForFolder(workspace.repoRoot, base.projects)?.id ?? "";
  const listedIds = new Set(ownSections.length
    ? base.workspaces.flatMap(workspace => (selectedIds.size ? selectedIds : projectIds).has(projectIdOf(workspace)) ? [workspace.id] : []) : []);
  const unfiltered = ownSections.length && allWorkspaces.length !== base.workspaces.length ? placeAll(allWorkspaces) : { sectionById, placed };
  const topLevelWorkspaceIds = new Set(unfiltered.placed.keys());

  const ownIds = new Set<string>(ownSections.map(section => section.id));
  const pendingIn = (id: SidebarSectionId) => base.pending.filter(({ sectionId }) => (sectionId && ownIds.has(sectionId) ? sectionId : "mine") === id);
  const names = new Map(ownSections.map(({ id, name }) => [id, name]));
  return [...arrangeSections(ownSections, sectionOrder), "mine" as const].flatMap((id): SidebarSection[] => {
    const label = isOwnSectionId(id) ? names.get(id)! : SECTION_LABELS[id];
    const workspaces = base.workspaces.filter(workspace => sectionById.get(workspace.id) === id);
    if (id === "mine") {
      const entries = buildSidebarWorkspaceEntries({ ...base, workspaces, pending: pendingIn(id) });
      return [sharing ? { id, label, entries: withSection(id, entries) } : { id: null, label, entries }];
    }
    const build = (rows: readonly Workspace[], pending: SidebarEntriesArgs["pending"] = [], repositoryIds = base.repositoryIds) => withSection(id, buildSidebarWorkspaceEntries({ ...base, workspaces: rows, repositoryIds, pending, machines: [],
      ...(placedByHand(id) ? { topLevelWorkspaceIds, hiddenGroups: [] } : {}), ...projections.get(id)?.args })
      .filter(entry => entry.kind !== "folder" && (entry.kind === "row" || entry.items.length > 0)));
    if (!isOwnSectionId(id)) {
      const entries = build(workspaces);
      return entries.length ? [{ id, label, entries }] : [];
    }
    const own = workspaces.filter(workspace => listedIds.has(workspace.id));
    const shown = projections.get(id)?.shown(own) ?? own;
    const all = allWorkspaces.filter(workspace => unfiltered.sectionById.get(workspace.id) === id);
    // Not the rows shown here, or for now in another section. A child folded under its parent is no row at all.
    const drawnIds = new Set([...shown.map(workspace => workspace.id), ...[...listedIds].filter(row => sectionById.get(row) !== id)]);
    const hidden = all.length === shown.length ? [] : sidebarWorkspaceItems(build(all, [], []))
      .flatMap(item => item.kind === "workspace" && !drawnIds.has(item.workspace.id) ? [item.workspace] : []);
    return [{ id, label, entries: build(shown, pendingIn(id)), workspaces: own, hidden }];
  });
}

/** The section a workspace belongs to, also while a filter hides its row there. */
export function sectionHolding(sections: readonly SidebarSection[], workspaceId: string): SidebarSection | undefined {
  return sections.find(section => section.hidden?.some(workspace => workspace.id === workspaceId) ||
    sidebarWorkspaceItems(section.entries).some(item => item.kind === "workspace" && item.workspace.id === workspaceId));
}

/** The rows the list's own filters leave a section, those that its filter hides included. */
export function sectionRowCount({ entries, workspaces, hidden }: SidebarSection): number {
  const left = new Set(workspaces?.map(workspace => workspace.id));
  return sidebarWorkspaceItems(entries).length + (hidden?.filter(workspace => left.has(workspace.id)).length ?? 0);
}

/** Hidden sections leave the list with their rows, except the open workspace. */
export function withoutHiddenSections(sections: SidebarSection[], hidden: readonly HideableSectionId[], keepWorkspaceId: string | null): SidebarSection[] {
  if (hidden.length === 0) return sections;
  const hiddenIds = new Set<string | null>(hidden);
  return sections.flatMap(section => {
    if (!hiddenIds.has(section.id)) return [section];
    const items = sidebarWorkspaceItems(section.entries), kept = items.find(item => item.kind !== "pending" && sidebarItemSelectionKey(item) === keepWorkspaceId);
    const rest = items.flatMap(item => item.kind === "workspace" && item !== kept ? [item.workspace] : []);
    return kept ? [{ ...section, entries: [{ kind: "row", key: `${section.id}:kept`, item: kept }], concealed: true, hidden: [...rest, ...section.hidden ?? []] }] : [];
  });
}

const withSection = (id: SidebarSectionId, entries: SidebarWorkspaceEntry[]) => entries.map(entry => ({ ...entry, key: `${id}:${entry.key}` }));
