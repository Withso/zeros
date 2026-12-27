// ============================================
// COMPONENTS: SidebarSectionViewItems, SidebarSectionFilterItems
// PURPOSE: An own section's Group, Sort and Filter, for its ⋯ menu, its
//          right-click menu (inside ContextMenuRows) and its filter mark.
// USED IN: SidebarOwnSectionHeader
// ============================================

import { ArrowUpDown, ListFilter, Mail, Minus, Rows3 } from "lucide-react";

import { changeSectionView } from "../state/sidebar-section-actions";
import { OWN_SECTION_VIEW_DEFAULTS, ownSectionFilterCount, type OwnSectionView } from "../state/sidebar-section-view";
import type { OwnSection } from "../state/sidebar-sections";
import { cn } from "../shared/ui/cn";
import {
  APPLIED_CLS, DirectionItems, ICON_CLS, MenuHeader, PrStateFilterSub, SORTS, StatusFilterSub, stayOpen, SubTrigger, SwitchRow, useMenuParts,
} from "./sidebar-view-menu-rows";
import type { SidebarFilterCounts } from "./sidebar-view-model";

const AS_LISTED = "Same as the list";

interface SectionViewProps {
  owner: string;
  section: OwnSection;
  /** Counted when a filter menu opens. */
  counts: () => SidebarFilterCounts;
}

export function SidebarSectionFilterItems({ owner, section, counts }: SectionViewProps) {
  const { Separator } = useMenuParts();
  const { view = OWN_SECTION_VIEW_DEFAULTS } = section;
  const change = (patch: Partial<OwnSectionView>) => changeSectionView(owner, section, patch);
  const { statuses, prStates } = counts();
  return (
    <>
      <MenuHeader label={`Filter ${section.name}`}
        onReset={ownSectionFilterCount(view) ? () => change({ statuses: [], prStates: [], unreadOnly: false }) : null} />
      <StatusFilterSub statuses={view.statuses} counts={statuses} onChange={value => change({ statuses: value })} />
      <PrStateFilterSub prStates={view.prStates} counts={prStates} onChange={value => change({ prStates: value })} />
      <Separator />
      <SwitchRow icon={Mail} label="Unread only" checked={view.unreadOnly} applied={view.unreadOnly} onChange={unreadOnly => change({ unreadOnly })} />
    </>
  );
}

export function SidebarSectionViewItems(props: SectionViewProps) {
  const { RadioGroup, RadioItem, Separator, Sub, SubContent } = useMenuParts();
  const { owner, section } = props;
  const { view = OWN_SECTION_VIEW_DEFAULTS } = section;
  const change = (patch: Partial<OwnSectionView>) => changeSectionView(owner, section, patch);
  const filters = ownSectionFilterCount(view);
  return (
    <>
      <Sub>
        <SubTrigger icon={Rows3} label="Group" value={view.group ? "None" : AS_LISTED} applied={!!view.group} />
        <SubContent className="w-48">
          <RadioGroup value={view.group ?? "list"} onValueChange={value => change({ group: value === "none" ? "none" : null })} aria-label="Group">
            <RadioItem value="list" onSelect={stayOpen}><Rows3 strokeWidth={1.5} className={ICON_CLS} />{AS_LISTED}</RadioItem>
            <RadioItem value="none" onSelect={stayOpen} className={cn(view.group && APPLIED_CLS)}>
              <Minus strokeWidth={1.5} className={cn(ICON_CLS, view.group && "text-accent-text")} />None
            </RadioItem>
          </RadioGroup>
        </SubContent>
      </Sub>
      <Sub>
        <SubTrigger icon={ArrowUpDown} label="Sort" value={SORTS.find(({ value }) => value === view.sort)?.label ?? AS_LISTED} applied={!!view.sort} />
        <SubContent className="w-48">
          <RadioGroup value={view.sort ?? "list"} onValueChange={value => change({ sort: SORTS.find(sort => sort.value === value)?.value ?? null })} aria-label="Sort by">
            <RadioItem value="list" onSelect={stayOpen}><ArrowUpDown strokeWidth={1.5} className={ICON_CLS} />{AS_LISTED}</RadioItem>
            {SORTS.map(({ value, label, icon: Icon }) => (
              <RadioItem key={value} value={value} onSelect={stayOpen} className={cn(view.sort === value && APPLIED_CLS)}>
                <Icon strokeWidth={1.5} className={cn(ICON_CLS, view.sort === value && "text-accent-text")} />{label}
              </RadioItem>
            ))}
          </RadioGroup>
          {view.sort && (
            <>
              <Separator />
              <DirectionItems sort={view.sort} direction={view.direction} onChange={direction => change({ direction })} />
            </>
          )}
        </SubContent>
      </Sub>
      <Sub>
        <SubTrigger icon={ListFilter} label="Filter" value={filters || undefined} applied={filters > 0} />
        <SubContent className="w-56">
          <SidebarSectionFilterItems {...props} />
        </SubContent>
      </Sub>
    </>
  );
}
