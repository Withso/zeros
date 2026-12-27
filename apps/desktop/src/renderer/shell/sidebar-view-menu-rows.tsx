// ============================================
// The rows that View and an own section's menu share: titles with Reset,
// submenus with their value, checks and switches. They draw with the
// dropdown's parts, or with the right-click menu's inside ContextMenuRows.
// USED IN: SidebarWorkspaceMenu, SidebarSectionViewItems
// ============================================

import { createContext, useContext, type ReactNode } from "react";
import { ArrowDown, ArrowUp, CalendarPlus, CaseSensitive, CircleDot, Clock, GitPullRequest, type LucideIcon } from "lucide-react";

import {
  SIDEBAR_AGENT_STATUS_FILTERS,
  SIDEBAR_PR_FILTERS,
  type SidebarAgentStatusFilter,
  type SidebarPrFilter,
  type SidebarViewPreferences,
  type SidebarWorkspaceSort,
} from "../state/sidebar-list-preferences";
import { cn } from "../shared/ui/cn";
import { getLastInputModality } from "../shared/ui/overlay-focus";
import {
  ContextMenuCheckboxItem,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "../shared/ui/primitives/context-menu";
import {
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "../shared/ui/primitives/dropdown-menu";
import { Switch } from "../shared/ui/primitives/switch";
import { AGENT_STATUS_LABELS, PR_FILTER_LABELS } from "./sidebar-view-model";

type Icon = LucideIcon;

const DROPDOWN_PARTS = {
  CheckboxItem: DropdownMenuCheckboxItem,
  Item: DropdownMenuItem,
  Label: DropdownMenuLabel,
  RadioGroup: DropdownMenuRadioGroup,
  RadioItem: DropdownMenuRadioItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubContent: DropdownMenuSubContent,
  SubTrigger: DropdownMenuSubTrigger,
};
const CONTEXT_PARTS: typeof DROPDOWN_PARTS = {
  CheckboxItem: ContextMenuCheckboxItem,
  Item: ContextMenuItem,
  Label: ContextMenuLabel,
  RadioGroup: ContextMenuRadioGroup,
  RadioItem: ContextMenuRadioItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubContent: ContextMenuSubContent,
  SubTrigger: ContextMenuSubTrigger,
};
const MenuPartsContext = createContext(DROPDOWN_PARTS);
export const useMenuParts = () => useContext(MenuPartsContext);

/** A menu's parts belong to its root: these rows are for a right-click menu. */
export function ContextMenuRows({ children }: { children: ReactNode }) {
  return <MenuPartsContext.Provider value={CONTEXT_PARTS}>{children}</MenuPartsContext.Provider>;
}

export const SORTS: readonly { value: SidebarWorkspaceSort; label: string; icon: Icon }[] = [
  { value: "updated", label: "Last updated", icon: Clock },
  { value: "created", label: "Created", icon: CalendarPlus },
  { value: "name", label: "Name", icon: CaseSensitive },
];

export const APPLIED_CLS = "text-accent-text [&>svg]:text-accent-text";
const VALUE_CLS = "text-fg3 ml-3 shrink-0 text-3xxs tabular-nums";
export const ICON_CLS = "text-fg2 size-3.5 shrink-0";

export function toggled<T>(values: readonly T[], value: T, on: boolean): T[] {
  return on ? [...values.filter((entry) => entry !== value), value] : values.filter((entry) => entry !== value);
}

/** Choosing keeps the menu open: people try several views before settling. */
export const stayOpen = (event: Event) => event.preventDefault();

/** Reset goes away once used. Focus moves on first, or it would drop to the menu behind, onto its next row. */
function focusPast(reset: HTMLElement) {
  const menu = reset.closest<HTMLElement>('[role="menu"]');
  const rows = [...menu?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? []];
  (getLastInputModality() === "pointer" ? menu : rows[rows.indexOf(reset) + 1])?.focus();
}

/** A submenu's title with Reset once something in it differs from the default. */
export function MenuHeader({ label, onReset }: { label: string; onReset?: (() => void) | null }) {
  const { Item, Label } = useMenuParts();
  return (
    <div className="flex h-7 items-center justify-between gap-2 pr-1 pl-2">
      <Label className="text-fg3 min-w-0 truncate p-0 text-3xxs font-medium">{label}</Label>
      {onReset && (
        <Item
          className="text-accent-text focus:text-accent-text h-6 w-auto shrink-0 px-1.5 text-3xxs"
          onSelect={(event) => {
            event.preventDefault();
            focusPast(event.currentTarget as HTMLElement);
            onReset();
          }}
        >
          Reset
        </Item>
      )}
    </div>
  );
}

export function SubTrigger({ icon: IconCmp, label, value, applied }: { icon: Icon; label: string; value?: ReactNode; applied: boolean }) {
  const Parts = useMenuParts();
  return (
    <Parts.SubTrigger className={cn(applied && APPLIED_CLS)} data-applied={applied || undefined}>
      <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, applied && "text-accent-text")} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {value != null && <span className={cn(VALUE_CLS, applied && "text-accent-text")}>{value}</span>}
    </Parts.SubTrigger>
  );
}

/** A menu row that toggles one boolean, drawn with the shared Switch. */
export function SwitchRow({
  icon: IconCmp,
  label,
  checked,
  disabled,
  applied,
  onChange,
}: {
  icon: Icon;
  label: string;
  checked: boolean;
  disabled?: boolean;
  applied?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { Item } = useMenuParts();
  return (
    <Item
      role="menuitemcheckbox"
      aria-checked={checked}
      disabled={disabled}
      className={cn(applied && APPLIED_CLS)}
      data-applied={applied || undefined}
      onSelect={(event) => {
        event.preventDefault();
        onChange(!checked);
      }}
    >
      <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, applied && "text-accent-text")} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      <Switch checked={checked} disabled={disabled} tabIndex={-1} aria-hidden="true" className="pointer-events-none ml-3 scale-90" />
    </Item>
  );
}

export function CheckRow({ label, checked, count, onChange, icon: IconCmp }: { label: string; checked: boolean; count?: number; onChange: (checked: boolean) => void; icon?: Icon }) {
  const { CheckboxItem } = useMenuParts();
  return (
    <CheckboxItem
      checked={checked}
      className={cn(checked && APPLIED_CLS)}
      onSelect={(event) => event.preventDefault()}
      onCheckedChange={onChange}
    >
      {IconCmp && <IconCmp strokeWidth={1.5} className={cn(ICON_CLS, checked && "text-accent-text")} />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count != null && <span className={cn(VALUE_CLS, checked && "text-accent-text")}>{count}</span>}
    </CheckboxItem>
  );
}

export function DirectionItems({ sort, direction, onChange }: {
  sort: SidebarWorkspaceSort;
  direction: SidebarViewPreferences["direction"];
  onChange: (direction: SidebarViewPreferences["direction"]) => void;
}) {
  const { RadioGroup, RadioItem } = useMenuParts();
  return (
    <RadioGroup value={direction} onValueChange={(value) => onChange(value === "asc" ? "asc" : "desc")} aria-label="Direction">
      <RadioItem value="desc" onSelect={stayOpen}>
        <ArrowDown strokeWidth={1.5} className={ICON_CLS} />
        {sort === "name" ? "A to Z" : "Newest first"}
      </RadioItem>
      <RadioItem value="asc" onSelect={stayOpen} className={cn(direction === "asc" && APPLIED_CLS)}>
        <ArrowUp strokeWidth={1.5} className={cn(ICON_CLS, direction === "asc" && "text-accent-text")} />
        {sort === "name" ? "Z to A" : "Oldest first"}
      </RadioItem>
    </RadioGroup>
  );
}

function ChecksSub<T extends string>({ icon, label, options, labels, values, counts, onChange }: {
  icon: Icon;
  label: string;
  options: readonly T[];
  labels: Readonly<Record<T, string>>;
  values: readonly T[];
  counts?: Readonly<Record<T, number>>;
  onChange: (values: readonly T[]) => void;
}) {
  const { Sub, SubContent } = useMenuParts();
  return (
    <Sub>
      <SubTrigger icon={icon} label={label} value={values.length || undefined} applied={values.length > 0} />
      <SubContent className="w-52">
        <MenuHeader label={label} onReset={values.length > 0 ? () => onChange([]) : null} />
        {options.map((option) => (
          <CheckRow key={option} label={labels[option]} checked={values.includes(option)} count={counts?.[option]}
            onChange={(checked) => onChange(toggled(values, option, checked))} />
        ))}
      </SubContent>
    </Sub>
  );
}

export const StatusFilterSub = ({ statuses, counts, onChange }: {
  statuses: readonly SidebarAgentStatusFilter[];
  counts?: Readonly<Record<SidebarAgentStatusFilter, number>>;
  onChange: (statuses: readonly SidebarAgentStatusFilter[]) => void;
}) => (
  <ChecksSub icon={CircleDot} label="Status" options={SIDEBAR_AGENT_STATUS_FILTERS} labels={AGENT_STATUS_LABELS}
    values={statuses} counts={counts} onChange={onChange} />
);

export const PrStateFilterSub = ({ prStates, counts, onChange }: {
  prStates: readonly SidebarPrFilter[];
  counts?: Readonly<Record<SidebarPrFilter, number>>;
  onChange: (prStates: readonly SidebarPrFilter[]) => void;
}) => (
  <ChecksSub icon={GitPullRequest} label="PR state" options={SIDEBAR_PR_FILTERS} labels={PR_FILTER_LABELS}
    values={prStates} counts={counts} onChange={onChange} />
);
