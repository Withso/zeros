import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";

import type { WorkspaceStatus } from "../../platform/git";
import type { LifecycleStatusMeta } from "../../shared/lib/workspace-status";
import { cn } from "../../shared/ui/cn";
import { DRAG_THRESHOLD_PX, edgePull, holdClicks, liftCopy, scrollByPull } from "../../shared/ui/pointer-drag";
import { StatusIcon } from "../../shared/ui/primitives/status-icon";
import { beginDesignPointerGesture } from "../design-workspace/design-pointer-gesture";
import type { DashboardRow } from "./dashboard-model";

// Board columns: a 16px status icon, a 13 medium label and a 12px fg3 count,
// 12px above the first card.
export const COLUMN_HEAD_CLS = "mb-3 flex shrink-0 items-center gap-2";
export const COLUMN_COUNT_CLS = "text-fg3 text-3xxs leading-4 tabular-nums";
export const COLUMN_LIST_CLS =
  "flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/** The board's own inset at both ends, wider than half a gap between columns. */
const COLUMN_REACH_PX = 24;
const EDGE_PX_PER_MS = 1.2;

export interface DashboardBoardColumn {
  status: LifecycleStatusMeta;
  rows: readonly DashboardRow[];
  /** A keyed card for each row, made by the page: a drag then re-renders the board without them. */
  cards: readonly ReactElement[];
  /** Workspaces still being created, above the cards. */
  pending: readonly ReactElement[];
}

type PickUp = (row: DashboardRow, event: ReactPointerEvent<HTMLElement>) => void;
const PickUpContext = createContext<PickUp | null>(null);
/** Starts a drag of a card. Null outside the board: a list has no columns to drop on. */
export const useBoardPickUp = () => useContext(PickUpContext);

/** The column at or next to a point of the board: gaps and the board's own ends belong to the nearest one. */
function columnAt(board: HTMLElement, { x, y }: { x: number; y: number }): HTMLElement | undefined {
  const area = board.getBoundingClientRect();
  if (x < area.left || x > area.right || y < area.top || y > area.bottom) return undefined;
  let nearest: HTMLElement | undefined, reach = COLUMN_REACH_PX;
  for (const column of board.querySelectorAll<HTMLElement>("[data-dashboard-columns] > *")) {
    const { left, right } = column.getBoundingClientRect(), away = Math.max(left - x, x - right, 0);
    if (away <= reach) [nearest, reach] = [column, away];
  }
  return nearest;
}

interface Drag {
  id: string;
  card: HTMLElement;
  height: number;
  over: string | undefined;
}

/** Home's board. A card dropped on another column takes that column's status; its place there stays the sort's. */
export function DashboardBoard({
  columns,
  landing,
  archived,
  active,
  onMove,
}: {
  columns: readonly DashboardBoardColumn[];
  /** The place among a column's cards that the sort gives this workspace there. */
  landing: (workspaceId: string, status: WorkspaceStatus) => number;
  archived?: ReactNode;
  active: boolean;
  onMove: (row: DashboardRow, status: WorkspaceStatus) => void;
}) {
  const boardRef = useRef<HTMLDivElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const cancelRef = useRef<(() => void) | null>(null);
  const dropped = useRef(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const latest = useRef({ columns, onMove });
  latest.current = { columns, onMove };

  const pickUp = useCallback<PickUp>((row, event) => {
    const board = boardRef.current, card = event.currentTarget, pressed = event.target as Element;
    // Ctrl-click is a Mac's right-click, a finger scrolls, and React brings here what the card's portalled menus hear.
    if (!board || event.button !== 0 || event.ctrlKey || event.pointerType === "touch" ||
      !card.contains(pressed) || pressed.closest("button, a")) return;
    cancelRef.current?.();
    const { id } = row.workspace, start = { x: event.clientX, y: event.clientY };
    let at = start, lifted: HTMLElement | null = null, corner = start, frame = 0, rolledAt = 0;

    const aim = () => {
      const over = columnAt(board, at)?.dataset.dashboardColumn;
      setDrag((current) => current && current.over !== over ? { ...current, over } : current);
      return over;
    };
    const roll = (now: number) => {
      const ms = rolledAt ? Math.min(32, now - rolledAt) : 16, area = board.getBoundingClientRect();
      // Sideways only: the sort places the card in a column, so its slot is kept in view instead.
      const across = at.y >= area.top && at.y <= area.bottom && scrollByPull(board, "scrollLeft", edgePull(at.x, area.left, area.right), ms, EDGE_PX_PER_MS);
      rolledAt = across ? now : 0;
      frame = rolledAt ? requestAnimationFrame(roll) : 0;
    };
    const end = (drop: boolean) => {
      cancelRef.current = null;
      if (!lifted) return;
      const over = drop ? aim() : undefined;
      cancelAnimationFrame(frame);
      board.removeEventListener("scroll", aim, true);
      lifted.remove();
      delete card.dataset.dragging;
      setDrag(null);
      const from = latest.current.columns.find((column) => column.rows.some((entry) => entry.workspace.id === id));
      const to = latest.current.columns.find((column) => column.status.value === over);
      if (!from || !to || from === to) return;
      dropped.current = true;
      latest.current.onMove(from.rows.find((entry) => entry.workspace.id === id)!, to.status.value);
    };
    cancelRef.current = beginDesignPointerGesture({
      target: card,
      pointerId: event.pointerId,
      cursor: "grabbing",
      onMove: (pointer) => {
        at = { x: pointer.clientX, y: pointer.clientY };
        if (!lifted) {
          if (Math.hypot(at.x - start.x, at.y - start.y) < DRAG_THRESHOLD_PX) return;
          const box = card.getBoundingClientRect();
          corner = { x: start.x - box.left, y: start.y - box.top };
          lifted = liftCopy(card, ["data-dashboard-workspace"]);
          lifted.style.width = `${box.width}px`;
          lifted.dataset.dashboardLifted = "";
          card.dataset.dragging = "";
          holdClicks();
          // A wheel or an edge moves the columns under a pointer that stays where it is.
          board.addEventListener("scroll", aim, true);
          dropped.current = false;
          setDrag({ id, card, height: box.height, over: undefined });
        }
        lifted.style.transform = `translate(${at.x - corner.x}px, ${at.y - corner.y}px)`;
        aim();
        if (!frame) frame = requestAnimationFrame(roll);
      },
      onFinish: () => end(true),
      onCancel: () => end(false),
    });
  }, []);

  useEffect(() => () => cancelRef.current?.(), []);
  // A card that leaves its place meanwhile (archived, filtered away, moved by its pull request) is let go of.
  useEffect(() => {
    if (drag && (!active || !drag.card.isConnected)) cancelRef.current?.();
  });

  const from = drag && columns.find((column) => column.rows.some((row) => row.workspace.id === drag.id));
  const target = from && drag.over !== from.status.value ? drag.over : undefined;
  const height = drag?.height;
  // The sort can put the slot out of view in a long column. Without a drop the column goes back to where it was.
  useLayoutEffect(() => {
    const slot = slotRef.current, list = slot?.parentElement;
    if (!target || !slot || !list) return;
    const before = list.scrollTop, view = list.getBoundingClientRect(), box = slot.getBoundingClientRect();
    if (box.top < view.top || box.height > view.height) list.scrollTop += box.top - view.top;
    else if (box.bottom > view.bottom) list.scrollTop += box.bottom - view.bottom;
    return () => { if (!dropped.current) list.scrollTop = before; };
  }, [target]);

  return (
    <div
      ref={boardRef}
      className={cn(
        "zeros-hscroll min-h-0 flex-1 overflow-x-auto overflow-y-hidden pb-3",
        drag && "cursor-grabbing **:cursor-grabbing",
      )}
      data-dashboard-view="board"
    >
      <PickUpContext.Provider value={pickUp}>
        <div className="flex h-full min-h-0 w-max gap-4 px-6" data-dashboard-columns="">
          {archived}
          {columns.map(({ status, cards, pending }) => {
            const shown = [...pending, ...cards];
            if (drag && target === status.value)
              shown.splice(
                pending.length + landing(drag.id, status.value),
                0,
                <div
                  key="slot"
                  ref={slotRef}
                  className="border-accent bg-accent-bg/50 shrink-0 rounded-xl border border-dashed"
                  style={{ height }}
                  aria-hidden="true"
                  data-dashboard-slot=""
                />,
              );
            return (
              <div
                key={status.value}
                className="flex h-full min-h-0 w-72 shrink-0 flex-col"
                role="group"
                aria-label={`${status.label} workspaces`}
                data-dashboard-column={status.value}
              >
                <div className={COLUMN_HEAD_CLS}>
                  <StatusIcon status={status.value} className="size-4" />
                  <span className="text-fg1 text-xs leading-4.5 font-medium">{status.label}</span>
                  <span className={COLUMN_COUNT_CLS}>{cards.length + pending.length}</span>
                </div>
                <div
                  // The browser would otherwise scroll a long column to make up for the slot.
                  className={cn(COLUMN_LIST_CLS, drag && "[overflow-anchor:none]")}
                  data-dashboard-column-cards=""
                >
                  {shown}
                </div>
              </div>
            );
          })}
        </div>
      </PickUpContext.Provider>
    </div>
  );
}
