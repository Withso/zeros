// ============================================
// COMPONENT: SidebarGroupHeader
// PURPOSE: The one header row for the sidebar's sections (My workspaces,
//          Following, Archived), groups and sub-groups.
// USED IN: AppSidebar, SidebarArchivedSection
// ============================================
//
//   [icon] Label  count ………………………… [actions] [⌄]
//
// Every level is 28px with 12px medium text and its count after the label.
// Hover fills the whole row; the buttons inside keep their own hover on top.
// The arrow always sits at the right end, after any buttons, and turns right
// when collapsed. Sections read a step dimmer (fg3) than groups (fg2) so the
// top level stays the quietest; a sub-group indents 12px. Clicking anywhere
// else on the row collapses or expands it; a movable one can also be dragged
// from there (sidebar-reorder-list.tsx).

import type { ReactNode } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";

import { cn } from "../shared/ui/cn";
import { Button } from "../shared/ui/primitives/button";
import { SIDEBAR_HELD_CLS, useSidebarMovable, type SidebarMovable } from "./sidebar-reorder-list";

export type SidebarGroupHeaderLevel = "section" | "group" | "subgroup";

export const SIDEBAR_GROUP_HEADER_CLS =
  "group/header relative flex h-7 w-full min-w-0 shrink-0 select-none items-center gap-1.5 rounded-md pr-0.5 text-3xxs leading-4 font-medium transition-none hover:bg-(--surface-hover) hover:text-fg1 has-[>button:focus-visible]:inset-ring has-[>button:focus-visible]:inset-ring-accent";
const LEVEL_CLS: Record<SidebarGroupHeaderLevel, string> = {
  section: "pl-2 text-fg3",
  group: "pl-2 text-fg2",
  subgroup: "pl-5 text-fg2",
};
const TOGGLE_CLS =
  "absolute inset-0 size-full rounded-md border-0 bg-transparent p-0 shadow-none transition-none hover:bg-transparent focus-visible:ring-0";

export function SidebarGroupHeader({
  level,
  label,
  count,
  total,
  icon,
  expanded,
  controls,
  onToggle,
  actions,
  movable,
  editor,
  titled = false,
  className,
  ...data
}: {
  level: SidebarGroupHeaderLevel;
  label: string;
  count?: number;
  /** How many there are when a filter hides some: "1 of 2". */
  total?: number;
  icon?: ReactNode;
  expanded: boolean;
  /** Id of the element holding this header's rows. */
  controls: string;
  onToggle: () => void;
  /** Buttons before the arrow (the filter menu, a repository's actions). */
  actions?: ReactNode;
  movable?: SidebarMovable;
  /** A name field in place of the label. The row doesn't fold while it is open. */
  editor?: ReactNode;
  /** Shows the whole label on hover: a person's own name can be cut off. */
  titled?: boolean;
  className?: string;
} & Record<`data-${string}`, string | undefined>) {
  const move = useSidebarMovable(movable);
  const counted = count != null && total != null ? `${count} of ${total}` : count;
  return (
    <div className={cn(SIDEBAR_GROUP_HEADER_CLS, LEVEL_CLS[level], movable && SIDEBAR_HELD_CLS, className)} {...data} {...move.header}>
      {!editor && (
        <Button
          type="button"
          variant="ghost"
          className={cn(TOGGLE_CLS, movable && "cursor-grab")}
          {...move.toggle}
          aria-expanded={expanded}
          aria-controls={controls}
          aria-label={counted == null ? label : `${label}, ${counted}`}
          title={titled ? label : undefined}
          onClick={onToggle}
        />
      )}
      <span className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-1.5">
        {icon && (
          <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
            {icon}
          </span>
        )}
        {editor ? <span className="pointer-events-auto flex min-w-0 flex-1">{editor}</span> : <span className="min-w-0 truncate">{label}</span>}
        {!editor && counted != null && <span className="text-fg3 shrink-0 font-normal tabular-nums">{counted}</span>}
      </span>
      {/* Pointer-transparent over the full-row toggle, so a click on the arrow
          (or the gaps) toggles; only the actions take their own clicks. */}
      <span className="pointer-events-none relative flex shrink-0 items-center gap-0.5">
        {actions && <span className="pointer-events-auto contents">{actions}</span>}
        <span className="text-fg3 pointer-events-none inline-flex size-6 items-center justify-center" aria-hidden="true" data-sidebar-header-arrow>
          {expanded ? <ChevronDown className="size-3.5" strokeWidth={1.5} /> : <ChevronRight className="size-3.5" strokeWidth={1.5} />}
        </span>
      </span>
    </div>
  );
}
