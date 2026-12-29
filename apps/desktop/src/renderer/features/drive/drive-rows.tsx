import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "../../shared/ui/primitives/context-menu";
import { itemActions, type Actions, type Item } from "./drive-list";

export interface ListItem extends Item {
  key: string;
  depth?: number;
  naming?: boolean;
  command?: () => void;
}

// One context menu for the viewport. Keep a focused row mounted even when
// scrolled away, and move keyboard focus by logical position across windows.
export function DriveRows<T extends ListItem>({
  scroll,
  rows,
  size,
  actions,
  search,
  children,
}: {
  scroll: RefObject<HTMLDivElement>;
  rows: T[];
  size: number;
  actions: Actions;
  search?: boolean;
  children: (row: T, index: number) => ReactNode;
}) {
  const [target, setTarget] = useState<Item>();
  const [focused, setFocused] = useState<string>();
  const pending = useRef<number>();
  const editing = rows.findIndex((r) => r.naming);
  const focusIndex = focused ? rows.findIndex((r) => r.key === focused) : -1;
  // The parent scroll ref attaches after child layout effects on a warm mount.
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  useEffect(() => setViewport(scroll.current), [scroll]);
  const list = useVirtualizer({
    count: rows.length,
    getScrollElement: () => viewport,
    enabled: !!viewport,
    initialOffset: () => viewport?.scrollTop ?? 0,
    estimateSize: () => size,
    getItemKey: (i) => rows[i].key,
    overscan: 4,
    rangeExtractor(range) {
      const visible = defaultRangeExtractor(range);
      for (const i of [editing, focusIndex]) if (i >= 0 && !visible.includes(i)) visible.push(i);
      return visible.sort((a, b) => a - b);
    },
  });
  const focus = (i: number) => {
    const node = scroll.current?.querySelector<HTMLElement>(
      '[data-drive-index="' + i + '"] [tabindex], [data-drive-index="' + i + '"] button',
    );
    if (!node) return false;
    node.focus({ preventScroll: true });
    return true;
  };
  useLayoutEffect(() => {
    if (pending.current !== undefined && focus(pending.current)) pending.current = undefined;
  });
  return (
    <ContextMenu
      modal={false}
      onOpenChange={(open) => {
        if (!open) setTarget(undefined);
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          className="relative w-full"
          style={{ height: list.getTotalSize() }}
          onContextMenu={(event) => {
            const index = (event.target as HTMLElement).closest<HTMLElement>("[data-drive-index]")?.dataset.driveIndex;
            const row = index == null ? null : rows[Number(index)];
            if (search || !row?.path || row.command || row.naming) event.preventDefault();
            else setTarget(row);
          }}
        >
          {list.getVirtualItems().map(({ index, start, key }) => {
            const row = rows[index];
            return (
              <div
                className="absolute top-0 left-0 w-full"
                style={{ transform: "translateY(" + start + "px)" }}
                key={key}
                data-drive-index={index}
                role="presentation"
                onFocus={() => setFocused(row.key)}
                onBlur={() => setFocused(undefined)}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || row.naming) return;
                  let next = index;
                  switch (event.key) {
                    case "Home":
                      next = 0;
                      break;
                    case "End":
                      next = rows.length - 1;
                      break;
                    case "ArrowDown":
                      next++;
                      break;
                    case "ArrowUp":
                      next--;
                      break;
                    case "ArrowRight":
                      if (rows[index + 1]?.depth !== (row.depth ?? 0) + 1) return;
                      next++;
                      break;
                    case "ArrowLeft":
                      if (!row.depth) return;
                      do {
                        next--;
                      } while (next >= 0 && (rows[next].depth ?? 0) >= row.depth);
                      break;
                    default:
                      return;
                  }
                  event.preventDefault();
                  event.stopPropagation();
                  if (!rows[next]) return;
                  list.scrollToIndex(next, { align: "auto" });
                  pending.current = focus(next) ? undefined : next;
                }}
              >
                {children(row, index)}
              </div>
            );
          })}
        </div>
      </ContextMenuTrigger>
      {target && (
        <ContextMenuContent onCloseAutoFocus={(event) => event.preventDefault()}>
          {itemActions(target, actions).map(({ label, run, icon: Icon, destructive }) => (
            <ContextMenuItem key={label} onSelect={run} variant={destructive ? "destructive" : undefined}>
              <Icon />
              {label}
            </ContextMenuItem>
          ))}
        </ContextMenuContent>
      )}
    </ContextMenu>
  );
}
