import { useSyncExternalStore } from "react";
import type { WorkspaceStatus } from "../platform/git";
import { getSetting, setSetting } from "../platform/settings";
import { LIFECYCLE_STATUSES } from "../shared/lib/workspace-status";
import { adoptLocalSectionLayout, pruneSectionLayouts } from "./sidebar-section-layout";
import { adoptLocalOwnSections, ownSections, pruneOwnSections } from "./sidebar-sections";

export type SidebarWorkspaceSort = "updated" | "created" | "name";
export type SidebarPlacement = "local" | "cloud";
/** Groupings beyond the persisted Repository / Status / None presentation. */
export type SidebarExtraGrouping = "placement" | "owner" | "recency" | "pr";
export type SidebarThenBy = "repository" | "status" | SidebarExtraGrouping;
/** Group › Status and Filter › Status: Needs you (a question, a plan, a
 * failure or a finished unread turn), Working, Idle. */
export type SidebarAgentStatusFilter = "needs-you" | "working" | "idle";
/** The groupings whose groups the Group menu can reorder and hide. */
export type SidebarGroupingId = "repository" | "status" | SidebarExtraGrouping;
export type SidebarPrFilter = "none" | "draft" | "open" | "conflicts" | "merged" | "closed";
export type SidebarOwnerFilter = "mine" | "following";
export type SidebarSection = "pinned" | "mine" | "following" | "archived";

/** App-wide view options from the sidebar's menu. Every default reads as "not
 * applied", so the menu can mark exactly what the user changed. */
export interface SidebarViewPreferences {
  direction: "desc" | "asc";
  needsYouFirst: boolean;
  grouping: SidebarExtraGrouping | null;
  thenBy: SidebarThenBy | null;
  hideEmptyGroups: boolean;
  statuses: readonly SidebarAgentStatusFilter[];
  prStates: readonly SidebarPrFilter[];
  owners: readonly SidebarOwnerFilter[];
  unreadOnly: boolean;
  draftOnly: boolean;
  showProjectName: boolean;
  compact: boolean;
  expandChildren: boolean;
  showArchived: boolean;
  collapsedSections: readonly SidebarSection[];
  collapsedGroups: readonly string[];
  /** Per grouping, the group keys the user dragged into an order. Keys it
   *  lists come first in that order; new groups follow in their default. */
  groupOrder: Readonly<Partial<Record<SidebarGroupingId, readonly string[]>>>;
  /** Per grouping, the group keys hidden with the Group menu's eye. */
  hiddenGroups: Readonly<Partial<Record<SidebarGroupingId, readonly string[]>>>;
}

export const SIDEBAR_AGENT_STATUS_FILTERS: readonly SidebarAgentStatusFilter[] = ["needs-you", "working", "idle"];
/** Earlier builds stored five statuses; each folds into the group that now holds it. */
const LEGACY_STATUS_FILTERS: Readonly<Record<string, SidebarAgentStatusFilter>> = {
  input: "needs-you", failed: "needs-you", unread: "needs-you", working: "working", idle: "idle",
};
export const SIDEBAR_GROUPING_IDS: readonly SidebarGroupingId[] = ["repository", "status", "placement", "owner", "recency", "pr"];
export const SIDEBAR_PR_FILTERS: readonly SidebarPrFilter[] = ["none", "draft", "open", "conflicts", "merged", "closed"];
export const SIDEBAR_OWNER_FILTERS: readonly SidebarOwnerFilter[] = ["mine", "following"];
const EXTRA_GROUPINGS: readonly SidebarExtraGrouping[] = ["placement", "owner", "recency", "pr"];
const THEN_BY: readonly SidebarThenBy[] = ["repository", "status", ...EXTRA_GROUPINGS];
const SECTIONS: readonly SidebarSection[] = ["pinned", "mine", "following", "archived"];
const MAX_COLLAPSED_GROUPS = 128;
const MAX_GROUP_KEYS = 256;

export const SIDEBAR_VIEW_DEFAULTS: SidebarViewPreferences = Object.freeze({
  direction: "desc",
  needsYouFirst: false,
  grouping: null,
  thenBy: null,
  hideEmptyGroups: false,
  statuses: Object.freeze([]),
  prStates: Object.freeze([]),
  owners: Object.freeze([]),
  unreadOnly: false,
  draftOnly: false,
  showProjectName: false,
  compact: false,
  expandChildren: false,
  showArchived: false,
  collapsedSections: Object.freeze([]),
  collapsedGroups: Object.freeze([]),
  groupOrder: Object.freeze({}),
  hiddenGroups: Object.freeze({}),
});

/** The known choices in a saved list. */
export function pick<T extends string>(value: unknown, allowed: readonly T[]): readonly T[] {
  return Array.isArray(value) ? allowed.filter((option) => value.includes(option)) : [];
}

function statusFilters(value: unknown): readonly SidebarAgentStatusFilter[] {
  if (!Array.isArray(value)) return [];
  const folded = new Set(value.flatMap((entry) =>
    typeof entry === "string" && Object.hasOwn(LEGACY_STATUS_FILTERS, entry) ? [LEGACY_STATUS_FILTERS[entry]] : []));
  for (const entry of value) if ((SIDEBAR_AGENT_STATUS_FILTERS as readonly unknown[]).includes(entry)) folded.add(entry as SidebarAgentStatusFilter);
  return SIDEBAR_AGENT_STATUS_FILTERS.filter((status) => folded.has(status));
}

function groupKeysByGrouping(value: unknown): Partial<Record<SidebarGroupingId, readonly string[]>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  return Object.fromEntries(SIDEBAR_GROUPING_IDS.flatMap((grouping) => {
    const keys = record[grouping];
    if (!Array.isArray(keys)) return [];
    const valid = [...new Set(keys.filter(validId))].slice(0, MAX_GROUP_KEYS);
    return valid.length ? [[grouping, valid]] : [];
  }));
}

function sidebarView(raw: unknown): SidebarViewPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return SIDEBAR_VIEW_DEFAULTS;
  const value = raw as Record<string, unknown>;
  const flag = (key: keyof SidebarViewPreferences) => value[key] === true;
  return {
    direction: value.direction === "asc" ? "asc" : "desc",
    needsYouFirst: flag("needsYouFirst"),
    grouping: EXTRA_GROUPINGS.find((option) => option === value.grouping) ?? null,
    thenBy: THEN_BY.find((option) => option === value.thenBy) ?? null,
    hideEmptyGroups: flag("hideEmptyGroups"),
    statuses: statusFilters(value.statuses),
    prStates: pick(value.prStates, SIDEBAR_PR_FILTERS),
    owners: pick(value.owners, SIDEBAR_OWNER_FILTERS),
    unreadOnly: flag("unreadOnly"),
    draftOnly: flag("draftOnly"),
    showProjectName: flag("showProjectName"),
    compact: flag("compact"),
    expandChildren: flag("expandChildren"),
    showArchived: flag("showArchived"),
    collapsedSections: pick(value.collapsedSections, SECTIONS),
    collapsedGroups: Array.isArray(value.collapsedGroups)
      ? [...new Set(value.collapsedGroups.filter(validId))].slice(-MAX_COLLAPSED_GROUPS)
      : [],
    groupOrder: groupKeysByGrouping(value.groupOrder),
    hiddenGroups: groupKeysByGrouping(value.hiddenGroups),
  };
}

interface SidebarListPreferences {
  sort: SidebarWorkspaceSort;
  repositoryIdsByOwner: Readonly<Record<string, readonly string[]>>;
  collapsedStatuses: readonly WorkspaceStatus[];
  /** unified-workspaces: a view preference per owner; at most one placement is hidden. */
  hiddenPlacementsByOwner: Readonly<Record<string, readonly SidebarPlacement[]>>;
  view: SidebarViewPreferences;
}

const KEY = "sidebar-list-preferences-v1";
const MAX_OWNERS = 32;
const MAX_REPOSITORIES = 256;
const MAX_ID_LENGTH = 512;
const EMPTY_IDS: readonly string[] = Object.freeze([]);
const NO_PLACEMENTS: readonly SidebarPlacement[] = Object.freeze([]);
const DEFAULTS: SidebarListPreferences = {
  sort: "updated",
  repositoryIdsByOwner: {},
  collapsedStatuses: [],
  hiddenPlacementsByOwner: {},
  view: SIDEBAR_VIEW_DEFAULTS,
};

function hiddenPlacements(value: unknown): readonly SidebarPlacement[] {
  const only = Array.isArray(value) && value.length === 1 ? value[0] : null;
  return only === "local" || only === "cloud" ? [only] : NO_PLACEMENTS;
}
const listeners = new Set<() => void>();
let snapshot: SidebarListPreferences | null = null;

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;
}

function repositoryIds(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter(validId))].slice(-MAX_REPOSITORIES)
    : EMPTY_IDS;
}

/** Layout is app-wide; repository selections belong to the device Local owner
 * or to the exact signed-in account and organization. A cold organization
 * must use its remembered id, never another owner's default. */
export function sidebarRepositoryFilterOwner(
  userId: string | null | undefined,
  organizationId: string | null,
): string {
  return organizationId === null
    ? "local"
    : JSON.stringify([userId ?? "signed-out", organizationId]);
}

export function getSidebarListPreferences(): SidebarListPreferences {
  if (snapshot) return snapshot;
  const raw = getSetting<unknown>(KEY, null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return (snapshot = DEFAULTS);
  }
  const value = raw as Record<string, unknown>;
  const owners = value.repositoryIdsByOwner;
  snapshot = {
    sort: value.sort === "created" || value.sort === "name" ? value.sort : "updated",
    view: sidebarView(value.view),
    repositoryIdsByOwner: Object.fromEntries(
      owners && typeof owners === "object" && !Array.isArray(owners)
        ? Object.entries(owners)
            .filter(([owner]) => validId(owner))
            .slice(-MAX_OWNERS)
            .map(([owner, ids]) => [owner, repositoryIds(ids)])
        : [],
    ),
    hiddenPlacementsByOwner: Object.fromEntries(
      value.hiddenPlacementsByOwner &&
        typeof value.hiddenPlacementsByOwner === "object" &&
        !Array.isArray(value.hiddenPlacementsByOwner)
        ? Object.entries(value.hiddenPlacementsByOwner)
            .filter(([owner, hidden]) => validId(owner) && hiddenPlacements(hidden).length > 0)
            .slice(-MAX_OWNERS)
            .map(([owner, hidden]) => [owner, hiddenPlacements(hidden)])
        : [],
    ),
    collapsedStatuses: LIFECYCLE_STATUSES.filter(
      ({ value: status }) =>
        Array.isArray(value.collapsedStatuses) &&
        value.collapsedStatuses.includes(status),
    ).map(({ value: status }) => status),
  };
  return snapshot;
}

export function sidebarRepositoryIds(owner: string): readonly string[] {
  const owners = getSidebarListPreferences().repositoryIdsByOwner;
  return Object.hasOwn(owners, owner) ? owners[owner] : EMPTY_IDS;
}

function write(next: SidebarListPreferences): void {
  snapshot = next;
  setSetting(KEY, next);
  for (const listener of listeners) listener();
}

export function setSidebarWorkspaceSort(sort: SidebarWorkspaceSort): void {
  const current = getSidebarListPreferences();
  if (current.sort !== sort && (sort === "created" || sort === "updated" || sort === "name")) {
    write({ ...current, sort });
  }
}

export function setSidebarRepositoryIds(
  owner: string,
  ids: readonly string[],
): void {
  if (!validId(owner)) return;
  const current = getSidebarListPreferences();
  const next = repositoryIds(ids);
  const previous = sidebarRepositoryIds(owner);
  if (
    previous.length === next.length &&
    previous.every((id, i) => id === next[i])
  )
    return;
  const entries = Object.entries(current.repositoryIdsByOwner).filter(
    ([key]) => key !== owner,
  );
  if (next.length) entries.push([owner, next]);
  write({
    ...current,
    repositoryIdsByOwner: Object.fromEntries(entries.slice(-MAX_OWNERS)),
  });
}

export function sidebarHiddenPlacements(owner: string): readonly SidebarPlacement[] {
  const owners = getSidebarListPreferences().hiddenPlacementsByOwner;
  return Object.hasOwn(owners, owner) ? owners[owner] : NO_PLACEMENTS;
}

/** Hiding both placements would empty the list, so that request shows both. */
export function setSidebarHiddenPlacements(
  owner: string,
  hidden: readonly SidebarPlacement[],
): void {
  if (!validId(owner)) return;
  const next = hidden.length === 1 ? hiddenPlacements(hidden) : NO_PLACEMENTS;
  const previous = sidebarHiddenPlacements(owner);
  if (previous.length === next.length && previous[0] === next[0]) return;
  const current = getSidebarListPreferences();
  const entries = Object.entries(current.hiddenPlacementsByOwner).filter(([key]) => key !== owner);
  if (next.length) entries.push([owner, next]);
  write({ ...current, hiddenPlacementsByOwner: Object.fromEntries(entries.slice(-MAX_OWNERS)) });
}

/** Merge menu changes into the view; unchanged values write nothing. */
export function setSidebarView(patch: Partial<SidebarViewPreferences>): void {
  const current = getSidebarListPreferences();
  const next = sidebarView({ ...current.view, ...patch });
  if (JSON.stringify(next) === JSON.stringify(current.view)) return;
  write({ ...current, view: next });
}

/** Reset keeps what the menu does not own: collapsed sections and groups. */
export function resetSidebarView(keys?: readonly (keyof SidebarViewPreferences)[]): void {
  const reset = keys ?? (Object.keys(SIDEBAR_VIEW_DEFAULTS) as (keyof SidebarViewPreferences)[])
    .filter((key) => key !== "collapsedSections" && key !== "collapsedGroups");
  setSidebarView(Object.fromEntries(reset.map((key) => [key, SIDEBAR_VIEW_DEFAULTS[key]])) as Partial<SidebarViewPreferences>);
}

export function setSidebarSectionCollapsed(section: SidebarSection, collapsed: boolean): void {
  const { view } = getSidebarListPreferences();
  const rest = view.collapsedSections.filter((value) => value !== section);
  setSidebarView({ collapsedSections: collapsed ? [...rest, section] : rest });
}

/** Move or hide one grouping's groups from the Group menu. `order` is the
 *  full painted order; an empty list clears it. */
/** The stored order after the user reordered the groups a (possibly filtered)
 * menu lists: those take their new order in the places they held, and groups
 * the menu left out keep theirs. */
export function mergeSidebarGroupOrder(stored: readonly string[] | undefined, next: readonly string[]): string[] {
  if (!stored?.length) return [...next];
  const listed = new Set(next);
  const known = new Set(stored);
  let index = 0;
  return [...stored, ...next.filter((key) => !known.has(key))].map((key) => (listed.has(key) ? next[index++]! : key));
}

export function setSidebarGroupOrder(grouping: SidebarGroupingId, order: readonly string[]): void {
  const { view } = getSidebarListPreferences();
  setSidebarView({ groupOrder: { ...view.groupOrder, [grouping]: mergeSidebarGroupOrder(view.groupOrder[grouping], order) } });
}

export function setSidebarGroupHidden(grouping: SidebarGroupingId, key: string, hidden: boolean): void {
  if (!validId(key)) return;
  const { view } = getSidebarListPreferences();
  const rest = (view.hiddenGroups[grouping] ?? []).filter((value) => value !== key);
  setSidebarView({ hiddenGroups: { ...view.hiddenGroups, [grouping]: hidden ? [...rest, key] : rest } });
}

export function setSidebarGroupCollapsed(key: string, collapsed: boolean): void {
  if (!validId(key)) return;
  const { view } = getSidebarListPreferences();
  const rest = view.collapsedGroups.filter((value) => value !== key);
  setSidebarView({ collapsedGroups: collapsed ? [...rest, key] : rest });
}

export function setSidebarStatusCollapsed(
  status: WorkspaceStatus,
  collapsed: boolean,
): void {
  if (!LIFECYCLE_STATUSES.some(({ value }) => value === status)) return;
  const current = getSidebarListPreferences();
  if (current.collapsedStatuses.includes(status) === collapsed) return;
  const next = current.collapsedStatuses.filter((value) => value !== status);
  if (collapsed) next.push(status);
  write({ ...current, collapsedStatuses: next });
}

/** Explicit repository deletion, not a cold or owner-filtered catalog. Cloud
 * repositories can share an id across accounts, so their caller supplies the
 * exact account/organization owner. A Local registration is device-wide. */
export function forgetSidebarRepositoryFilter(
  projectId: string,
  owner?: string,
): void {
  const current = getSidebarListPreferences();
  const entries = Object.entries(current.repositoryIdsByOwner);
  if (
    !entries.some(
      ([key, ids]) =>
        (owner === undefined || key === owner) && ids.includes(projectId),
    )
  )
    return;
  write({
    ...current,
    repositoryIdsByOwner: Object.fromEntries(
      entries
        .map(
          ([key, ids]) =>
            [
              key,
              owner === undefined || key === owner
                ? ids.filter((id) => id !== projectId)
                : ids,
            ] as const,
        )
        .filter(([, ids]) => ids.length > 0),
    ),
  });
}

/** The device owner's repository filter, placements, own sections and their layout become
 * `owner`'s, each unless it has its own. */
export function adoptLocalSidebarOwnerPreferences(owner: string): void {
  if (owner === "local" || !validId(owner)) return;
  // Local's layout is for Local's sections: it would hide or move the ones the owner already has.
  if (ownSections(owner).length === 0) {
    adoptLocalOwnSections(owner);
    adoptLocalSectionLayout(owner);
  }
  const current = getSidebarListPreferences();
  const adopt = <T,>(byOwner: Record<string, T>): Record<string, T> =>
    Object.hasOwn(byOwner, "local") && !Object.hasOwn(byOwner, owner)
      ? Object.fromEntries([...Object.entries(byOwner), [owner, byOwner.local]].slice(-MAX_OWNERS))
      : byOwner;
  const repositoryIdsByOwner = adopt(current.repositoryIdsByOwner);
  const hiddenPlacementsByOwner = adopt(current.hiddenPlacementsByOwner);
  if (repositoryIdsByOwner === current.repositoryIdsByOwner && hiddenPlacementsByOwner === current.hiddenPlacementsByOwner) return;
  write({ ...current, repositoryIdsByOwner, hiddenPlacementsByOwner });
}

/** Membership confirmation can prune this account's removed organizations;
 * other accounts and device Local preferences are independent. */
export function pruneSidebarOwnerPreferences(
  userId: string,
  organizationIds: readonly string[],
): void {
  const current = getSidebarListPreferences();
  const keepOwner = (owner: string) => {
    try {
      const value: unknown = JSON.parse(owner);
      return (
        !Array.isArray(value) ||
        value[0] !== userId ||
        organizationIds.includes(value[1])
      );
    } catch {
      return true;
    }
  };
  const keep = ([owner]: [string, unknown]) => keepOwner(owner);
  pruneOwnSections(keepOwner);
  pruneSectionLayouts(keepOwner);
  const entries = Object.entries(current.repositoryIdsByOwner);
  const retained = entries.filter(keep);
  const placements = Object.entries(current.hiddenPlacementsByOwner);
  const retainedPlacements = placements.filter(keep);
  if (retained.length !== entries.length || retainedPlacements.length !== placements.length) {
    write({
      ...current,
      repositoryIdsByOwner: Object.fromEntries(retained),
      hiddenPlacementsByOwner: Object.fromEntries(retainedPlacements),
    });
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSidebarListPreferences(): SidebarListPreferences {
  return useSyncExternalStore(
    subscribe,
    getSidebarListPreferences,
    () => DEFAULTS,
  );
}

export function resetSidebarListPreferencesForTests(): void {
  snapshot = null;
  listeners.clear();
}
