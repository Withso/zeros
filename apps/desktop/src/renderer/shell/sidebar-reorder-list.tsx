// A header takes places only among the movable headers of its own `list`: the last place is right after the last of
// them, so nothing lands below one that can't move and comes after them, such as Archived.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";

import { beginDesignPointerGesture } from "../features/design-workspace/design-pointer-gesture";
import { DRAG_THRESHOLD_PX, edgePull, holdClicks, liftCopy, scrollByPull } from "../shared/ui/pointer-drag";
import { sidebarScrollTopToReveal } from "./sidebar-workspace-model";

/** The list's gap between two rows, which the line fills. */
const GAP_PX = 2;
/** At most 13 headers a second go by at an edge. */
const EDGE_PX_PER_MS = 0.4;

// A held header folds away what is under its kind of header, and the rows that stand in a section without one. Plain
// folders are one row already. A folded arrow points right.
const LIST_CLS =
  "relative flex flex-col gap-0.5 data-sidebar-moving:[overflow-anchor:none] data-sidebar-moving:**:cursor-grabbing data-sidebar-moving:[&_[role=group]_[role=group]]:hidden data-sidebar-moving:[&_[role=group]>:not(:has([data-sidebar-header-arrow]),[data-sidebar-folder])]:hidden data-sidebar-moving:[&_[role=group]_[data-sidebar-header-arrow]>.lucide-chevron-down]:-rotate-90";
// Only the name, at most so wide: a whole header over the gap between two others would hide the line there.
const LIFTED_CLS = "border-border2 bg-bg2 text-fg1 w-fit border pr-2 *:last:hidden";
const LIFTED_SHARE = 0.6;
/** The place that a held header leaves. */
export const SIDEBAR_HELD_CLS = "data-dragging:bg-transparent data-dragging:text-fg2 data-dragging:opacity-40";

export interface SidebarMovable {
  /** The headers that share one order and one stretch of the list. */
  list: string;
  key: string;
  /** What a screen reader hears of it after a move. */
  label: string;
}

/** Where a header went: right before or right after another one of its list. */
export interface SidebarPlace {
  side: "before" | "after";
  key: string;
}

interface Moves {
  pickUp: (movable: SidebarMovable, event: ReactPointerEvent<HTMLElement>) => void;
  step: (movable: SidebarMovable, event: ReactKeyboardEvent<HTMLElement>) => void;
}
const MovesContext = createContext<Moves | null>(null);

/** What a movable header puts on itself and on the button that covers it. */
export function useSidebarMovable(movable: SidebarMovable | undefined): {
  header?: Record<`data-${string}`, string>;
  toggle?: Pick<HTMLAttributes<HTMLElement>, "aria-keyshortcuts" | "onPointerDown" | "onKeyDown">;
} {
  const moves = useContext(MovesContext);
  if (!movable || !moves) return {};
  return {
    header: { "data-sidebar-move-list": movable.list, "data-sidebar-move-key": movable.key },
    toggle: {
      "aria-keyshortcuts": "Alt+ArrowUp Alt+ArrowDown",
      onPointerDown: (event) => moves.pickUp(movable, event),
      onKeyDown: (event) => moves.step(movable, event),
    },
  };
}

export function SidebarReorderList({
  scrollerRef,
  active,
  onMove,
  children,
}: {
  scrollerRef: RefObject<HTMLElement | null>;
  /** The list is on screen. */
  active: boolean;
  onMove: (movable: SidebarMovable, place: SidebarPlace) => void;
  children: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ header: HTMLElement; follow: () => void; cancel: () => void } | null>(null);
  const [line, setLine] = useState<number | null>(null);
  const [moved, setMoved] = useState("");
  const latest = useRef(onMove);
  latest.current = onMove;

  const headersOf = useCallback(({ list }: SidebarMovable) =>
    [...(listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-move-list]") ?? [])]
      .filter(header => header.dataset.sidebarMoveList === list), []);

  /** `to` is a gap between the headers: 0 above the first, their number below the last. */
  const move = useCallback((movable: SidebarMovable, headers: readonly HTMLElement[], from: number, to: number) => {
    const place: SidebarPlace = to > from
      ? { side: "after", key: headers[to - 1]!.dataset.sidebarMoveKey! }
      : { side: "before", key: headers[to]!.dataset.sidebarMoveKey! };
    flushSync(() => latest.current(movable, place));
    const now = headersOf(movable), at = now.findIndex(header => header.dataset.sidebarMoveKey === movable.key);
    const header = now[at], scroller = scrollerRef.current;
    if (!header || !scroller) return;
    const view = scroller.getBoundingClientRect(), box = header.getBoundingClientRect();
    scroller.scrollTop = sidebarScrollTopToReveal({
      scrollTop: scroller.scrollTop, viewportTop: view.top, viewportBottom: view.bottom, itemTop: box.top, itemBottom: box.bottom,
    });
    setMoved(`${movable.label}, ${at + 1} of ${now.length}`);
  }, [headersOf, scrollerRef]);

  const pickUp = useCallback<Moves["pickUp"]>((movable, event) => {
    const list = listRef.current, scroller = scrollerRef.current;
    const toggle = event.currentTarget, header = toggle.closest<HTMLElement>("[data-sidebar-move-key]");
    // Ctrl-click is a Mac's right-click, and a finger scrolls.
    if (!list || !scroller || !header || event.button !== 0 || event.ctrlKey || event.pointerType === "touch") return;
    dragRef.current?.cancel();
    const start = { x: event.clientX, y: event.clientY };
    let at = start, corner = start, lifted: HTMLElement | null = null, height = 0, heldAt = 0, scrollTop = 0;
    let frame = 0, rolledAt = 0, mayRoll = false;

    /** The gap that the held header is over. The two around its own place change nothing. */
    const aim = () => {
      const headers = headersOf(movable), from = headers.indexOf(header);
      const boxes = headers.map(entry => entry.getBoundingClientRect()), middle = at.y - corner.y + height / 2;
      heldAt = boxes[from]?.top ?? heldAt;
      const below = boxes.findIndex(box => middle < box.top + box.height / 2), to = below < 0 ? boxes.length : below;
      const lands = from >= 0 && to !== from && to !== from + 1;
      setLine(lands ? (to < boxes.length ? boxes[to]!.top - GAP_PX : boxes[to - 1]!.bottom) - list.getBoundingClientRect().top : null);
      return lands ? { headers, from, to } : null;
    };
    /** Puts the held header at `y`, however the list folds or changes around it. Where the list is too short to scroll
     * there, room above or below makes up for it. */
    const keepAt = (y: number) => {
      const view = scroller.clientHeight;
      list.style.paddingTop = "";
      // Without this, a list shorter than the view would measure as tall as the view.
      list.style.paddingBottom = `${view}px`;
      const top = scroller.scrollTop + header.getBoundingClientRect().top - y, content = scroller.scrollHeight - view;
      list.style.paddingTop = `${Math.max(0, -top)}px`;
      list.style.paddingBottom = `${Math.max(0, top - content + view)}px`;
      scroller.scrollTop = top;
    };
    const roll = (now: number) => {
      const ms = rolledAt ? Math.min(32, now - rolledAt) : 16, area = scroller.getBoundingClientRect(), headers = headersOf(movable);
      const pull = edgePull(at.y, area.top, area.bottom), first = headers[0], last = headers.at(-1);
      // Only while the first or last place, line included, is out of view.
      const more = first && last && (pull < 0
        ? first.getBoundingClientRect().top - GAP_PX < area.top
        : last.getBoundingClientRect().bottom + GAP_PX > area.bottom);
      // One picked up at an edge stays there until the pointer goes towards that edge, or comes back to it.
      mayRoll ||= pull === 0 || (at.y - start.y) * Math.sign(pull) >= DRAG_THRESHOLD_PX;
      rolledAt = more && mayRoll && scrollByPull(scroller, "scrollTop", pull, ms, EDGE_PX_PER_MS) ? now : 0;
      frame = rolledAt ? requestAnimationFrame(roll) : 0;
    };
    const lift = () => {
      const box = header.getBoundingClientRect();
      ({ height } = box);
      ({ scrollTop } = scroller);
      lifted = liftCopy(header, header.getAttributeNames().filter(name => name.startsWith("data-")), LIFTED_CLS);
      lifted.style.maxWidth = `${box.width * LIFTED_SHARE}px`;
      lifted.dataset.sidebarLifted = "";
      // Held where it was pressed, or at its end when that part of the header isn't in the copy.
      corner = { x: Math.min(start.x - box.left, lifted.offsetWidth - height / 2), y: start.y - box.top };
      header.dataset.dragging = "";
      list.dataset.sidebarMoving = "";
      keepAt(box.top);
      holdClicks();
      // A wheel or an edge moves the headers under a pointer that stays where it is.
      scroller.addEventListener("scroll", aim);
    };
    const end = (drop: boolean) => {
      dragRef.current = null;
      if (!lifted) return;
      const place = drop ? aim() : null;
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", aim);
      lifted.remove();
      delete header.dataset.dragging;
      delete list.dataset.sidebarMoving;
      list.style.paddingTop = list.style.paddingBottom = "";
      scroller.scrollTop = scrollTop;
      setLine(null);
      if (place) move(movable, place.headers, place.from, place.to);
    };
    const cancel = beginDesignPointerGesture({
      // The button itself: a click goes to whatever holds the pointer.
      target: toggle,
      pointerId: event.pointerId,
      cursor: "grabbing",
      onMove: (pointer) => {
        at = { x: pointer.clientX, y: pointer.clientY };
        if (!lifted) {
          if (Math.hypot(at.x - start.x, at.y - start.y) < DRAG_THRESHOLD_PX || headersOf(movable).length < 2) return;
          lift();
        }
        lifted!.style.transform = `translate(${at.x - corner.x}px, ${at.y - corner.y}px)`;
        aim();
        if (!frame) frame = requestAnimationFrame(roll);
      },
      onFinish: () => end(true),
      onCancel: () => end(false),
    });
    dragRef.current = {
      header, cancel,
      follow: () => {
        if (!lifted) return;
        if (Math.abs(header.getBoundingClientRect().top - heldAt) >= 1) keepAt(heldAt);
        aim();
      },
    };
  }, [headersOf, move, scrollerRef]);

  const step = useCallback<Moves["step"]>((movable, event) => {
    if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    // Also at an end: a Mac would scroll the list by a page.
    event.preventDefault();
    event.stopPropagation();
    if (dragRef.current) return;
    const toggle = event.currentTarget, headers = headersOf(movable);
    const from = headers.findIndex(header => header.contains(toggle)), to = event.key === "ArrowUp" ? from - 1 : from + 2;
    if (from < 0 || to < 0 || to > headers.length) return;
    move(movable, headers, from, to);
  }, [headersOf, move]);

  // The list changes under a held header: agents finish, workspaces come and go.
  useLayoutEffect(() => {
    const drag = dragRef.current;
    if (drag && (!active || !drag.header.isConnected)) drag.cancel();
    else drag?.follow();
  });
  useEffect(() => () => dragRef.current?.cancel(), []);

  const moves = useMemo<Moves>(() => ({ pickUp, step }), [pickUp, step]);
  return (
    <div ref={listRef} className={LIST_CLS}>
      <MovesContext.Provider value={moves}>{children}</MovesContext.Provider>
      {line !== null && (
        <div
          className="bg-accent pointer-events-none absolute inset-x-2 h-0.5 rounded-full"
          style={{ top: line }}
          aria-hidden="true"
          data-sidebar-drop-line=""
        />
      )}
      <div className="sr-only" role="status" aria-live="polite" data-sidebar-move-announcer="">{moved}</div>
    </div>
  );
}
