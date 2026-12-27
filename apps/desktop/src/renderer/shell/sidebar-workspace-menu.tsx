import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import {
  ArrowUpDown,
  BookMarked,
  CalendarClock,
  CircleDot,
  Clock,
  Cloud,
  Eye,
  EyeOff,
  FolderGit2,
  GitPullRequest,
  Layers,
  LayoutList,
  ListFilter,
  ListTree,
  Mail,
  MessageCircleQuestion,
  Minus,
  Pencil,
  Plus,
  Rows2,
  Rows3,
  User,
  type LucideIcon,
} from "lucide-react";
import { ArchiveIcon } from "../shared/ui/archive-icon";
import type { Project } from "../state/projects-store";
import {
  SIDEBAR_VIEW_DEFAULTS,
  resetSidebarView,
  setSidebarGroupHidden,
  setSidebarGroupOrder,
  setSidebarView,
  type SidebarExtraGrouping,
  type SidebarGroupingId,
  type SidebarOwnerFilter,
  type SidebarThenBy,
  type SidebarViewPreferences,
  type SidebarWorkspaceSort,
} from "../state/sidebar-list-preferences";
import { cn } from "../shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { Tooltip } from "../shared/ui/primitives/tooltip";
import { SIDEBAR_ROW_ACTION_CLS } from "./sidebar-repository-header";
import type { SidebarWorkspaceListFilter } from "./sidebar-workspace-model";
import type { SidebarFilterCounts } from "./sidebar-view-model";
import { parseRemote } from "./pr/github-url";
import {
  APPLIED_CLS,
  CheckRow,
  DirectionItems,
  ICON_CLS,
  MenuHeader,
  PrStateFilterSub,
  SORTS,
  StatusFilterSub,
  stayOpen,
  SubTrigger,
  SwitchRow,
  toggled,
} from "./sidebar-view-menu-rows";
import { SidebarGroupOrderList, type SidebarGroupOrderItem } from "./sidebar-group-order-list";

type Icon = LucideIcon;
type GroupValue = SidebarWorkspaceListFilter | SidebarExtraGrouping;

const GROUPS: readonly { value: GroupValue; label: string; icon: Icon }[] = [
  { value: "grouped", label: "Repository", icon: BookMarked },
  { value: "status", label: "Status", icon: CircleDot },
  { value: "placement", label: "Placement", icon: Cloud },
  { value: "owner", label: "Owner", icon: User },
  { value: "recency", label: "Recency", icon: CalendarClock },
  { value: "pr", label: "PR state", icon: GitPullRequest },
  { value: "ungrouped", label: "None", icon: Minus },
];
const THEN_BY_VALUE: Record<GroupValue, SidebarThenBy | null> = {
  grouped: "repository", status: "status", placement: "placement", owner: "owner", recency: "recency", pr: "pr", ungrouped: null,
};
const OWNER_LABELS: Record<SidebarOwnerFilter, string> = { mine: "Mine", following: "Following" };
const SORT_KEYS = ["direction", "needsYouFirst"] as const;
const FILTER_KEYS = ["statuses", "prStates", "owners", "unreadOnly", "draftOnly"] as const;
const GROUP_KEYS = ["grouping", "thenBy", "hideEmptyGroups", "groupOrder", "hiddenGroups"] as const;
const VIEW_KEYS = [...SORT_KEYS, ...FILTER_KEYS, ...GROUP_KEYS, "showProjectName", "compact", "expandChildren", "showArchived"] as const;

function differs<K extends keyof SidebarViewPreferences>(view: SidebarViewPreferences, key: K): boolean {
  return JSON.stringify(view[key]) !== JSON.stringify(SIDEBAR_VIEW_DEFAULTS[key]);
}

function FixedRow({ icon: IconCmp, label, disabled }: { icon: Icon; label: string; disabled?: boolean }) {
  return (
    <div className={cn("text-fg1 flex h-7 items-center gap-2 px-2 text-xs", disabled && "text-fg3")} aria-disabled={disabled || undefined}>
      <IconCmp strokeWidth={1.5} className={ICON_CLS} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </div>
  );
}

/** The current grouping's groups for the Group menu, in their painted order. */
export interface SidebarWorkspaceMenuGroups {
  grouping: SidebarGroupingId;
  items: readonly SidebarGroupOrderItem[];
  hidden: readonly string[];
}

/** View > Sections: every section in painted order, My workspaces last. */
export interface SidebarWorkspaceMenuSections {
  items: readonly SidebarGroupOrderItem[];
  hidden: readonly string[];
  /** How many of them the person made. */
  own: number;
  off: boolean;
  /** The order, an eye or Show sections differs from the start. */
  applied: boolean;
  /** Why no other section can be made, once the limit is reached. */
  full: string | null;
  onReorder: (keys: string[], moved: string) => void;
  onToggleHidden: (key: string, hidden: boolean) => void;
  onOffChange: (off: boolean) => void;
  onCreate: () => void;
  onReset: () => void;
}

/** The sidebar's view menu: Sort, Filter, Group, Sections and Show, plus the row
 * switches. Defaults read neutral; only what the user changed turns blue. The
 * trigger carries no indicator. It opens beside the sidebar, so the list stays
 * in view while it changes, and choosing never closes it: a click outside,
 * Escape or the trigger does. */
export function SidebarWorkspaceMenu({
  active,
  projects,
  grouping,
  sort,
  view,
  repositoryIds,
  sharing,
  counts,
  groups: groupList,
  sections,
  onGroupingChange,
  onSortChange,
  onRepositoryIdsChange,
  hiddenPlacements,
  onHiddenPlacementsChange,
}: {
  active: boolean;
  projects: readonly Project[];
  grouping: SidebarWorkspaceListFilter;
  sort: SidebarWorkspaceSort;
  view: SidebarViewPreferences;
  repositoryIds: readonly string[];
  /** Team sharing: the Owner filter and grouping only mean something there. */
  sharing: boolean;
  counts?: SidebarFilterCounts;
  /** The current grouping's groups to reorder and hide; null for None. */
  groups?: SidebarWorkspaceMenuGroups | null;
  sections: SidebarWorkspaceMenuSections;
  onGroupingChange: (value: SidebarWorkspaceListFilter) => void;
  onSortChange: (value: SidebarWorkspaceSort) => void;
  onRepositoryIdsChange: (value: readonly string[]) => void;
  /** unified-workspaces: This Mac / Cloud, a view preference that starts with both shown. */
  hiddenPlacements?: readonly ("local" | "cloud")[];
  onHiddenPlacementsChange?: (value: readonly ("local" | "cloud")[]) => void;
}) {
  const [open, setOpen] = useState(false);
  // New section waits for the menu to close and give up focus to the name field.
  const creating = useRef(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  // Beside the sidebar, not over it: 8px past its right edge, top-aligned
  // with the trigger. Measured on open; Radix flips it if the window is narrow.
  const [sideOffset, setSideOffset] = useState(8);
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const sidebar = trigger?.closest("[data-app-sidebar]");
    if (!trigger || !sidebar) return;
    setSideOffset(Math.max(4, Math.round(sidebar.getBoundingClientRect().right - trigger.getBoundingClientRect().right) + 8));
  }, [open]);
  const repositories = useMemo(
    () =>
      projects.map((project) => {
        const remote = parseRemote(project.originUrl);
        return { project, label: remote ? `${remote.owner}/${remote.repo}` : project.name };
      }),
    [projects],
  );
  const selected = new Set(repositoryIds);
  const placementFiltered = (hiddenPlacements?.length ?? 0) > 0;
  const groupValue: GroupValue = view.grouping ?? grouping;
  const groups = GROUPS.filter((entry) =>
    (entry.value !== "owner" || sharing) && (entry.value !== "placement" || hiddenPlacements !== undefined));

  const sortApplied = sort !== "updated" || SORT_KEYS.some((key) => differs(view, key));
  const filterCount =
    (repositoryIds.length > 0 ? 1 : 0) + (placementFiltered ? 1 : 0) +
    (view.statuses.length > 0 ? 1 : 0) + (view.prStates.length > 0 ? 1 : 0) + (view.owners.length > 0 ? 1 : 0) +
    (view.unreadOnly ? 1 : 0) + (view.draftOnly ? 1 : 0);
  const groupOrderApplied = !!groupList && ((view.groupOrder[groupList.grouping]?.length ?? 0) > 0 || groupList.hidden.length > 0);
  const groupApplied = groupValue !== "grouped" || differs(view, "thenBy") || differs(view, "hideEmptyGroups") || groupOrderApplied;
  const showApplied = view.showProjectName && !view.compact;
  const anyApplied = sortApplied || filterCount > 0 || groupApplied || sections.applied || showApplied ||
    view.compact || view.expandChildren || view.showArchived;

  const resetSort = () => {
    onSortChange("updated");
    resetSidebarView(SORT_KEYS);
  };
  const resetFilters = () => {
    onRepositoryIdsChange([]);
    onHiddenPlacementsChange?.([]);
    resetSidebarView(FILTER_KEYS);
  };
  const resetGroups = () => {
    onGroupingChange("grouped");
    resetSidebarView(GROUP_KEYS);
  };
  const resetAll = () => {
    onSortChange("updated");
    onGroupingChange("grouped");
    onRepositoryIdsChange([]);
    onHiddenPlacementsChange?.([]);
    if (sections.applied) sections.onReset();
    resetSidebarView(VIEW_KEYS);
  };
  const setGroup = (value: GroupValue) => {
    if (value === "grouped" || value === "status" || value === "ungrouped") {
      onGroupingChange(value);
      setSidebarView({ grouping: null, ...(view.thenBy === THEN_BY_VALUE[value] ? { thenBy: null } : {}) });
    } else {
      setSidebarView({ grouping: value, ...(view.thenBy === value ? { thenBy: null } : {}) });
    }
  };
  const sortLabel = SORTS.find((entry) => entry.value === sort)?.label ?? "Last updated";
  const groupLabel = GROUPS.find((entry) => entry.value === groupValue)?.label ?? "Repository";

  return (
    <DropdownMenu open={active && open} onOpenChange={setOpen}>
      <Tooltip label="Filter workspaces" side="bottom" disabled={open}>
        <DropdownMenuTrigger asChild>
          <IconButton
            ref={triggerRef}
            type="button"
            size="compact"
            className={cn(SIDEBAR_ROW_ACTION_CLS, "relative")}
            label="Filter workspaces"
            aria-description={anyApplied ? "View changed from defaults" : undefined}
            data-filtered={anyApplied || undefined}
          >
            <ListFilter strokeWidth={1.5} />
          </IconButton>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent side="right" align="start" sideOffset={sideOffset} className="w-60" aria-label="Workspace display options"
        onCloseAutoFocus={(event) => {
          if (!creating.current) return;
          creating.current = false;
          event.preventDefault();
          sections.onCreate();
        }}
      >
        <MenuHeader label="View" onReset={anyApplied ? resetAll : null} />
        <DropdownMenuSub>
          <SubTrigger icon={ArrowUpDown} label="Sort" value={sortLabel} applied={sortApplied} />
          <DropdownMenuSubContent className="w-56" aria-label="Sort workspaces">
            <MenuHeader label="Sort" onReset={sortApplied ? resetSort : null} />
            <DropdownMenuRadioGroup value={sort} onValueChange={(value) => onSortChange(value as SidebarWorkspaceSort)} aria-label="Sort by">
              {SORTS.map(({ value, label, icon: IconCmp }) => (
                <DropdownMenuRadioItem key={value} value={value} onSelect={stayOpen} className={cn(value !== "updated" && sort === value && APPLIED_CLS)}>
                  <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, value !== "updated" && sort === value && "text-accent-text")} />
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DirectionItems sort={sort} direction={view.direction} onChange={(direction) => setSidebarView({ direction })} />
            <DropdownMenuSeparator />
            <SwitchRow icon={MessageCircleQuestion} label="Needs you on top" checked={view.needsYouFirst} applied={view.needsYouFirst}
              onChange={(needsYouFirst) => setSidebarView({ needsYouFirst })} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <SubTrigger icon={ListFilter} label="Filter" value={filterCount > 0 ? filterCount : undefined} applied={filterCount > 0} />
          <DropdownMenuSubContent className="w-56" aria-label="Workspace filters">
            <MenuHeader label="Filter" onReset={filterCount > 0 ? resetFilters : null} />
            <StatusFilterSub statuses={view.statuses} counts={counts?.statuses} onChange={(statuses) => setSidebarView({ statuses })} />
            {hiddenPlacements && onHiddenPlacementsChange && (
              <DropdownMenuSub>
                <SubTrigger icon={Cloud} label="Placement" value={placementFiltered ? 1 : undefined} applied={placementFiltered} />
                <DropdownMenuSubContent className="w-44" aria-label="Filter by placement">
                  <MenuHeader label="Placement" onReset={placementFiltered ? () => onHiddenPlacementsChange([]) : null} />
                  {(["local", "cloud"] as const).map((placement) => {
                    const shown = !hiddenPlacements.includes(placement);
                    const other = placement === "local" ? "cloud" : "local";
                    return (
                      <DropdownMenuCheckboxItem
                        key={placement}
                        checked={shown}
                        className={cn(placementFiltered && shown && APPLIED_CLS)}
                        // The last shown placement stays: hiding both would empty the list.
                        disabled={shown && hiddenPlacements.includes(other)}
                        onSelect={(event) => event.preventDefault()}
                        onCheckedChange={(checked) => onHiddenPlacementsChange(checked ? [] : [placement])}
                      >
                        {placement === "local" ? "This Mac" : "Cloud"}
                      </DropdownMenuCheckboxItem>
                    );
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuSub>
              <SubTrigger icon={BookMarked} label="Repository" value={repositoryIds.length || undefined} applied={repositoryIds.length > 0} />
              <DropdownMenuSubContent className="max-h-80 w-60 overflow-y-auto" aria-label="Filter by repository">
                <MenuHeader label="Repository" onReset={repositoryIds.length > 0 ? () => onRepositoryIdsChange([]) : null} />
                {repositories.map(({ project, label }) => (
                  <DropdownMenuCheckboxItem
                    key={project.id}
                    checked={selected.has(project.id)}
                    className={cn(selected.has(project.id) && APPLIED_CLS)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) =>
                      onRepositoryIdsChange(checked ? [...repositoryIds, project.id] : repositoryIds.filter((id) => id !== project.id))
                    }
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{label}</span>
                      {repositories.some((other) => other.project.id !== project.id && other.label === label) && (
                        <span className="text-fg3 text-3xxs block truncate">{project.repoRoot}</span>
                      )}
                    </span>
                  </DropdownMenuCheckboxItem>
                ))}
                {repositories.length === 0 && (
                  <div className="text-fg3 flex h-7 items-center px-2 text-xs" role="status">No repositories</div>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <PrStateFilterSub prStates={view.prStates} counts={counts?.prStates} onChange={(prStates) => setSidebarView({ prStates })} />
            {sharing && (
              <DropdownMenuSub>
                <SubTrigger icon={User} label="Owner" value={view.owners.length || undefined} applied={view.owners.length > 0} />
                <DropdownMenuSubContent className="w-44" aria-label="Filter by owner">
                  <MenuHeader label="Owner" onReset={view.owners.length > 0 ? () => resetSidebarView(["owners"]) : null} />
                  {(["mine", "following"] as const).map((owner) => (
                    <CheckRow key={owner} label={OWNER_LABELS[owner]} checked={view.owners.includes(owner)}
                      onChange={(checked) => setSidebarView({ owners: toggled(view.owners, owner, checked) })} />
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuSeparator />
            <SwitchRow icon={Mail} label="Unread only" checked={view.unreadOnly} applied={view.unreadOnly}
              onChange={(unreadOnly) => setSidebarView({ unreadOnly })} />
            <SwitchRow icon={Pencil} label="Has unsent draft" checked={view.draftOnly} applied={view.draftOnly}
              onChange={(draftOnly) => setSidebarView({ draftOnly })} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <SubTrigger icon={Rows3} label="Group" value={groupLabel} applied={groupApplied} />
          <DropdownMenuSubContent className="w-64" aria-label="Group workspaces">
            <MenuHeader label="Group" onReset={groupApplied ? resetGroups : null} />
            <DropdownMenuSub>
              <SubTrigger icon={Rows3} label="Group by" value={groupLabel} applied={groupValue !== "grouped"} />
              <DropdownMenuSubContent className="w-48" aria-label="Group by">
                <DropdownMenuRadioGroup value={groupValue} onValueChange={(value) => setGroup(value as GroupValue)} aria-label="Group by">
                  {groups.map(({ value, label, icon: IconCmp }) => (
                    <DropdownMenuRadioItem key={value} value={value} onSelect={stayOpen} className={cn(value !== "grouped" && groupValue === value && APPLIED_CLS)}>
                      <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, value !== "grouped" && groupValue === value && "text-accent-text")} />
                      {label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuSeparator />
            {groupList && groupList.items.length > 0 ? (
              <SidebarGroupOrderList
                items={groupList.items}
                hidden={groupList.hidden}
                onReorder={(keys) => setSidebarGroupOrder(groupList.grouping, keys)}
                onToggleHidden={(key, hidden) => setSidebarGroupHidden(groupList.grouping, key, hidden)}
              />
            ) : (
              <div className="text-fg3 flex h-7 items-center px-2 text-xs" role="status">One list: no groups to order</div>
            )}
            <DropdownMenuSeparator />
            {groupValue !== "ungrouped" && (
              <DropdownMenuSub>
                <SubTrigger icon={Layers} label="Sub-group"
                  value={view.thenBy ? GROUPS.find((entry) => THEN_BY_VALUE[entry.value] === view.thenBy)?.label : "None"}
                  applied={view.thenBy !== null} />
                <DropdownMenuSubContent className="w-48" aria-label="Sub-group">
                  <MenuHeader label="Sub-group" onReset={view.thenBy ? () => resetSidebarView(["thenBy"]) : null} />
                  <DropdownMenuRadioGroup value={view.thenBy ?? "none"}
                    onValueChange={(value) => setSidebarView({ thenBy: value === "none" ? null : (value as SidebarThenBy) })} aria-label="Sub-group">
                    <DropdownMenuRadioItem value="none" onSelect={stayOpen}>
                      <Minus strokeWidth={1.5} className={ICON_CLS} />
                      None
                    </DropdownMenuRadioItem>
                    {groups.flatMap(({ value, label, icon: IconCmp }) => {
                      const then = THEN_BY_VALUE[value];
                      if (!then || value === groupValue) return [];
                      return [(
                        <DropdownMenuRadioItem key={value} value={then} onSelect={stayOpen} className={cn(view.thenBy === then && APPLIED_CLS)}>
                          <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, view.thenBy === then && "text-accent-text")} />
                          {label}
                        </DropdownMenuRadioItem>
                      )];
                    })}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <SwitchRow icon={EyeOff} label="Hide empty groups" checked={view.hideEmptyGroups} applied={view.hideEmptyGroups}
              onChange={(hideEmptyGroups) => setSidebarView({ hideEmptyGroups })} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <SubTrigger icon={LayoutList} label="Sections" value={sections.off ? "Off" : sections.own || undefined} applied={sections.applied} />
          <DropdownMenuSubContent className="w-60 overflow-y-auto" aria-label="Sections">
            <MenuHeader label="Sections" onReset={sections.applied ? sections.onReset : null} />
            <SidebarGroupOrderList
              label="Sections"
              items={sections.items}
              hidden={sections.hidden}
              onReorder={sections.onReorder}
              onToggleHidden={sections.onToggleHidden}
            />
            <DropdownMenuSeparator />
            <DropdownMenuItem disabledReason={sections.full} onSelect={() => { creating.current = true; }}>
              <Plus strokeWidth={1.5} className={ICON_CLS} />
              <span className="min-w-0 flex-1 truncate">New section…</span>
            </DropdownMenuItem>
            {sections.own > 0 && (
              <SwitchRow icon={LayoutList} label="Show sections" checked={!sections.off} applied={sections.off}
                onChange={(on) => sections.onOffChange(!on)} />
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        <DropdownMenuSub>
          <SubTrigger icon={Eye} label="Show" value={showApplied ? 1 : undefined} applied={showApplied} />
          <DropdownMenuSubContent className="w-56" aria-label="Row properties">
            <MenuHeader label="Always shown" onReset={showApplied ? () => resetSidebarView(["showProjectName"]) : null} />
            <FixedRow icon={CircleDot} label="Status" />
            <FixedRow icon={GitPullRequest} label="Pull requests" />
            <FixedRow icon={Clock} label="Last updated" />
            <DropdownMenuSeparator />
            {view.compact ? (
              <>
                <MenuHeader label="Unavailable in Compact view" />
                <SwitchRow icon={FolderGit2} label="Project name" checked={false} disabled onChange={() => undefined} />
              </>
            ) : (
              <SwitchRow icon={FolderGit2} label="Project name" checked={view.showProjectName} applied={view.showProjectName}
                onChange={(showProjectName) => setSidebarView({ showProjectName })} />
            )}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <SwitchRow icon={Rows2} label="Compact view" checked={view.compact} applied={view.compact}
          onChange={(compact) => setSidebarView({ compact })} />
        <SwitchRow icon={ListTree} label="Expand child workspaces" checked={view.expandChildren} applied={view.expandChildren}
          onChange={(expandChildren) => setSidebarView({ expandChildren })} />
        <SwitchRow icon={ArchiveIcon} label="Show archived" checked={view.showArchived} applied={view.showArchived}
          disabled={groupValue === "status"}
          onChange={(showArchived) => setSidebarView({ showArchived })} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
