// What one of the person's own sidebar sections changes for itself: its
// Group, Sort and Filter. Everything starts on "Same as the list", and the
// list's own Filter always comes first: a section can only hide more.

import {
  pick, SIDEBAR_AGENT_STATUS_FILTERS, SIDEBAR_PR_FILTERS,
  type SidebarAgentStatusFilter, type SidebarPrFilter, type SidebarViewPreferences, type SidebarWorkspaceSort,
} from "./sidebar-list-preferences";

export interface OwnSectionView {
  /** Null follows the list; "none" puts the rows straight under the name. */
  group: "none" | null;
  /** Null follows the list, its direction included. */
  sort: SidebarWorkspaceSort | null;
  /** Only with a sort of its own. */
  direction: SidebarViewPreferences["direction"];
  statuses: readonly SidebarAgentStatusFilter[];
  prStates: readonly SidebarPrFilter[];
  unreadOnly: boolean;
}

export const OWN_SECTION_VIEW_DEFAULTS: OwnSectionView = Object.freeze({
  group: null, sort: null, direction: "desc", statuses: Object.freeze([]), prStates: Object.freeze([]), unreadOnly: false,
});

/** Undefined when nothing differs from the list, so such a section stores no view. */
export function readOwnSectionView(value: unknown): OwnSectionView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<keyof OwnSectionView, unknown>;
  const sort = (["updated", "created", "name"] as const).find(option => option === raw.sort) ?? null;
  const view: OwnSectionView = {
    group: raw.group === "none" ? "none" : null,
    sort,
    direction: sort && raw.direction === "asc" ? "asc" : "desc",
    statuses: pick(raw.statuses, SIDEBAR_AGENT_STATUS_FILTERS),
    prStates: pick(raw.prStates, SIDEBAR_PR_FILTERS),
    unreadOnly: raw.unreadOnly === true,
  };
  return view.group || view.sort || ownSectionFilterCount(view) ? view : undefined;
}

export const ownSectionFilterCount = ({ statuses, prStates, unreadOnly }: OwnSectionView): number =>
  Number(statuses.length > 0) + Number(prStates.length > 0) + Number(unreadOnly);
