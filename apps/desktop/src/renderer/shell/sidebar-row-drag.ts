// A line in the sidebar's list is a place between two headers (sidebar-reorder-list.tsx). A tinted section is "into
// this one": the sort decides where a row stands inside it, so a row has no line of its own.

import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import { beginDesignPointerGesture } from "../features/design-workspace/design-pointer-gesture";
import { DRAG_THRESHOLD_PX, edgeRoller, holdClicks, liftCopy } from "../shared/ui/pointer-drag";
import { EDGE_PX_PER_MS } from "./sidebar-reorder-list";

/** On the scroller: a press on a row holds the pointer, so the row's own button would choose the cursor. */
export const SIDEBAR_ROW_HELD_CLS = "data-sidebar-row-held:**:cursor-grabbing data-[sidebar-row-held=no]:**:cursor-not-allowed";
const LIFTED_CLS = "border-border2 bg-bg2 text-fg1 border";

/** On a section, `data-sidebar-place`: the one that a drop would go to. */
export const SIDEBAR_ROW_OVER_CLS = "data-sidebar-over:bg-accent-bg/50 data-sidebar-over:outline-accent data-sidebar-over:outline-1 data-sidebar-over:-outline-offset-1";

/** The sections that take a row. */
export function sidebarRowPlaces({ own, pinned, placed, back }: {
  /** The person's own sections on screen, or none for a row that they can't hold. */
  own: readonly string[];
  /** Null where Pin isn't offered. */
  pinned: boolean | null;
  /** The row was put where it is, not only its parent. */
  placed: boolean;
  /** Where it shows once it is taken out: a child goes back under its parent. Null is out of the sidebar. */
  back: string | null;
}): Set<string> {
  const places = new Set(own);
  if (pinned === false) places.add("pinned");
  if (!placed) return places;
  // My workspaces also takes out a teammate's row, which then shows in Following or on Home.
  if (back === null || back === "mine" || back === "following") places.add("mine").add(back ?? "mine");
  return places;
}

/** Dragging a workspace's row onto a section. It redraws nothing: the list may be long. */
export function useSidebarRowDrag({ scrollerRef, active, placesOf, onDrop }: {
  scrollerRef: RefObject<HTMLElement | null>;
  /** The list is on screen. */
  active: boolean;
  /** Asked once, when the row is picked up. */
  placesOf: (workspaceId: string) => ReadonlySet<string>;
  onDrop: (workspaceId: string, place: string) => void;
}): (event: ReactPointerEvent<HTMLElement>) => void {
  const dragRef = useRef<{ follow: () => void; cancel: () => void } | null>(null);
  const latest = useRef({ placesOf, onDrop });
  latest.current = { placesOf, onDrop };

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const scroller = scrollerRef.current, button = event.target instanceof Element ? event.target.closest("button") : null;
    // Only the button that covers the row: its other buttons, and a name being typed, keep their own press.
    const pressed = button?.parentElement;
    if (!scroller || !button || !pressed?.matches("[data-workspace-tab]") || !scroller.contains(pressed) || pressed.querySelector("input")) return;
    // Ctrl-click is a Mac's right-click, and a finger scrolls.
    if (event.button !== 0 || event.ctrlKey || event.pointerType === "touch") return;
    dragRef.current?.cancel();
    const { pointerId } = event, id = pressed.dataset.workspaceId!, start = { x: event.clientX, y: event.clientY };
    let row = pressed, at = start, corner = start, lifted: HTMLElement | null = null, places: ReadonlySet<string> = new Set();
    let over: HTMLElement | null = null;

    const sections = () => [...scroller.querySelectorAll<HTMLElement>("[data-sidebar-place]")];
    const from = () => row.closest<HTMLElement>("[data-sidebar-place]")?.dataset.sidebarPlace;
    /** Whether a drop on `section` would move the row. */
    const takes = ({ dataset: { sidebarPlace: place } }: HTMLElement) => place !== undefined && place !== from() && places.has(place);
    const across = () => {
      const { left, right } = scroller.getBoundingClientRect();
      return at.x >= left && at.x <= right;
    };
    const mark = (section: HTMLElement | null) => {
      if (over !== section) delete over?.dataset.sidebarOver;
      if (section) section.dataset.sidebarOver = "";
      over = section;
    };
    const aim = () => {
      const { top, bottom } = scroller.getBoundingClientRect();
      // The space under a section is still that section's. Archived is no place to put one.
      const under = across() && at.y >= top && at.y <= bottom
        ? [...scroller.querySelectorAll<HTMLElement>("[data-sidebar-place], [data-sidebar-section=archived]")].filter(section => section.getBoundingClientRect().top <= at.y).at(-1)
        : undefined;
      const lands = under && takes(under) ? under : null, place = under?.dataset.sidebarPlace;
      mark(lands);
      scroller.dataset.sidebarRowHeld = lands || !place || place === from() ? "" : "no";
      return lands && place;
    };
    const roller = edgeRoller(scroller, start.y, EDGE_PX_PER_MS, across);
    const end = (drop: boolean) => {
      dragRef.current = null;
      if (!lifted) return;
      const place = drop ? aim() : null;
      roller.stop();
      scroller.removeEventListener("scroll", aim);
      lifted.remove();
      mark(null);
      delete row.dataset.dragging;
      delete scroller.dataset.sidebarRowHeld;
      if (place) latest.current.onDrop(id, place);
    };
    const cancel = beginDesignPointerGesture({
      // The button itself: a click goes to whatever holds the pointer.
      target: button,
      pointerId,
      cursor: "grabbing",
      recapture: true,
      onMove: (pointer) => {
        at = { x: pointer.clientX, y: pointer.clientY };
        if (!lifted) {
          if (Math.hypot(at.x - start.x, at.y - start.y) < DRAG_THRESHOLD_PX) return;
          places = latest.current.placesOf(id);
          if (!sections().some(takes)) return cancel();
          const box = row.getBoundingClientRect();
          corner = { x: start.x - box.left, y: start.y - box.top };
          lifted = liftCopy(row, row.getAttributeNames().filter(name => name.startsWith("data-")), LIFTED_CLS);
          lifted.style.width = `${box.width}px`;
          lifted.dataset.sidebarLifted = "";
          row.dataset.dragging = "";
          holdClicks();
          // A wheel or an edge moves the sections under a pointer that stays where it is.
          scroller.addEventListener("scroll", aim);
        }
        lifted.style.transform = `translate(${at.x - corner.x}px, ${at.y - corner.y}px)`;
        aim();
        roller.at(at.y);
      },
      onFinish: () => end(true),
      onCancel: () => end(false),
    });
    dragRef.current = {
      cancel,
      follow: () => {
        if (!row.isConnected) {
          // An agent that finishes can take the row to another group, where it is drawn anew.
          const moved = [...scroller.querySelectorAll<HTMLElement>("[data-workspace-tab]")].find(entry => entry.dataset.workspaceId === id);
          if (!moved) return cancel();
          row = moved;
          if (lifted) {
            row.dataset.dragging = "";
            row.querySelector("button")?.setPointerCapture(pointerId);
          }
        }
        if (lifted) aim();
      },
    };
  }, [scrollerRef]);

  // The list changes under a held row: agents finish, workspaces come and go.
  useLayoutEffect(() => {
    if (active) dragRef.current?.follow();
    else dragRef.current?.cancel();
  });
  useEffect(() => () => dragRef.current?.cancel(), []);
  return onPointerDown;
}
