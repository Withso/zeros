// ============================================
// COMPONENT: SidebarGroupOrderList
// PURPOSE: The Group menu's list of the current grouping's groups: drag a
//          group by its handle (or Alt+↑ / Alt+↓) to reorder it, choose the
//          row (or its eye) to hide or show it.
// USED IN: SidebarWorkspaceMenu (sidebar-workspace-menu.tsx)
// ============================================
//
// The rows are ordinary menu items, so the menu's keyboard navigation and
// focus keep working; choosing one never closes the menu. A hidden group keeps
// its count, so the user can see what the eye takes out of view. A pinned group
// (Archived, which always paints last) can be hidden but not moved, and a fixed
// one (My workspaces, in View > Sections) neither; the movable ones stay above.

import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { Eye, EyeOff, GripVertical } from "lucide-react";

import { cn } from "../shared/ui/cn";
import { DropdownMenuItem } from "../shared/ui/primitives/dropdown-menu";
import { moveSidebarGroup } from "./sidebar-view-model";

export interface SidebarGroupOrderItem {
  key: string;
  label: string;
  count?: number;
  pinned?: boolean;
  /** Shows the whole label on hover: a person's own name can be cut off. */
  titled?: boolean;
  /** Always last and always shown: neither a grip nor an eye. */
  fixed?: boolean;
}

export function SidebarGroupOrderList({
  label = "Groups",
  items,
  hidden,
  onReorder,
  onToggleHidden,
}: {
  label?: string;
  items: readonly SidebarGroupOrderItem[];
  hidden: readonly string[];
  /** The new order, and the one that moved. */
  onReorder: (keys: string[], moved: string) => void;
  onToggleHidden: (key: string, hidden: boolean) => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const [drag, setDrag] = useState<{ key: string; to: number } | null>(null);
  const keys = items.filter((item) => !item.pinned && !item.fixed).map((item) => item.key);
  const pinnedKeys = items.filter((item) => item.pinned).map((item) => item.key);
  const reorder = (next: string[], moved: string) => onReorder([...next, ...pinnedKeys], moved);

  const dropIndexAt = (clientY: number) => {
    const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-group-order]") ?? [];
    let index = keys.length;
    for (const [position, row] of [...rows].entries()) {
      const rect = row.getBoundingClientRect();
      if (clientY < rect.top + rect.height / 2) {
        index = Math.min(position, keys.length);
        break;
      }
    }
    return index;
  };
  const startDrag = (key: string, event: ReactPointerEvent<HTMLSpanElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ key, to: keys.indexOf(key) });
  };
  const moveDrag = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (!drag) return;
    const to = dropIndexAt(event.clientY);
    if (to !== drag.to) setDrag({ ...drag, to });
  };
  const endDrag = () => {
    if (!drag) return;
    const next = moveSidebarGroup(keys, drag.key, drag.to);
    setDrag(null);
    if (next.some((key, index) => key !== keys[index])) reorder(next, drag.key);
  };

  return (
    <div ref={listRef} role="group" aria-label={label} data-sidebar-group-order-list="">
      {items.map((item, index) => {
        const line = drag && drag.to === index && drag.key !== item.key && (
          <div className="bg-accent mx-2 h-0.5 rounded-full" aria-hidden="true" data-sidebar-group-drop="" />
        );
        if (item.fixed) return (
          <div key={item.key}>
            {line}
            <div className="text-fg1 flex h-7 items-center gap-2 px-2 text-xs">
              <span className="-ml-1 size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {item.count != null && <span className="text-fg3 ml-3 shrink-0 text-3xxs tabular-nums">{item.count}</span>}
              <span className="ml-1 size-3.5 shrink-0" aria-hidden="true" />
            </div>
          </div>
        );
        const isHidden = hidden.includes(item.key);
        return (
          <div key={item.key}>
            {line}
            <DropdownMenuItem
              role="menuitemcheckbox"
              aria-checked={!isHidden}
              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
              className={cn(isHidden && "text-fg3")}
              data-sidebar-group-order={item.key}
              onSelect={(event) => {
                event.preventDefault();
                onToggleHidden(item.key, !isHidden);
              }}
              onKeyDown={(event) => {
                if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                event.stopPropagation();
                if (item.pinned) return;
                const to = event.key === "ArrowUp" ? index - 1 : index + 2;
                if (to < 0 || to > keys.length) return;
                reorder(moveSidebarGroup(keys, item.key, to), item.key);
                // Keep focus on the group that moved, whichever rows React
                // re-inserts, so repeated Alt+↑/↓ keeps moving the same one.
                const moved = item.key;
                requestAnimationFrame(() => {
                  listRef.current
                    ?.querySelector<HTMLElement>(`[data-sidebar-group-order="${CSS.escape(moved)}"]`)
                    ?.focus();
                });
              }}
            >
              {item.pinned ? (
                <span className="-ml-1 size-4 shrink-0" aria-hidden="true" />
              ) : (
              <span
                className="text-fg3 -ml-1 inline-flex size-4 shrink-0 cursor-grab items-center justify-center touch-none active:cursor-grabbing"
                aria-hidden="true"
                data-sidebar-group-grip=""
                onPointerDown={(event) => startDrag(item.key, event)}
                onPointerMove={moveDrag}
                // The grip owns its pointer: the menu item would read a lone
                // pointerup (and the click after it) as choosing the row.
                onPointerUp={(event) => {
                  event.stopPropagation();
                  endDrag();
                }}
                onPointerCancel={() => setDrag(null)}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <GripVertical strokeWidth={1.5} className="size-3.5" />
              </span>
              )}
              <span className="min-w-0 flex-1 truncate" title={item.titled ? item.label : undefined}>{item.label}</span>
              {item.count != null && <span className="text-fg3 ml-3 shrink-0 text-3xxs tabular-nums">{item.count}</span>}
              <span className="text-fg3 ml-1 inline-flex shrink-0" aria-hidden="true">
                {isHidden ? <EyeOff strokeWidth={1.5} className="size-3.5" /> : <Eye strokeWidth={1.5} className="size-3.5" />}
              </span>
            </DropdownMenuItem>
          </div>
        );
      })}
      {drag && drag.to === items.length && (
        <div className="bg-accent mx-2 h-0.5 rounded-full" aria-hidden="true" data-sidebar-group-drop="" />
      )}
    </div>
  );
}
