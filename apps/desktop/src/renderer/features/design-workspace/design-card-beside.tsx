import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useLatestCallback } from "../../shared/lib/use-latest-callback";
import { PopoverOutlet, usePopoverOpenControl } from "../../shared/ui/primitives";
import {
  designCanvasOf, designCardCanvas, designCardMovesAtOnce, designSurfaceAround, hideDesignCard, leaveDesignCard, markDesignCardMoved, observeDesignCardPlace, showDesignCard, standDesignCard, type DesignCardPlace,
} from "./design-card-frame";
import { moveDesignCardByHead } from "./design-card-move";
import type { DesignCanvasRect } from "./design-canvas-math";
import { insideDesignArea, placeDesignBesideCard, placeMovedDesignCard } from "./design-selection-placement";
import { designCardSpot } from "./state/design-cards";
import { designWorkspaceView, useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

const BESIDE = '[data-design-card="beside"]';
/** The style card, the card of marked words or the full panel. */
const PARENT = "[data-design-floating-panel], [data-design-card]";
/** On the button that opened a beside card, while that is open. */
const OPENER = "data-design-card-opener";
/** What does something else than move a card when it is pressed. */
const CONTROLS = "button, input, a, [role='button']";

/** Where the cards that calm rows open are mounted, and whose selection they
 * change; null in today's panel, whose rows open popovers. */
export const DesignBesideCardsContext = createContext<{ outlet: HTMLElement; workspaceId: string } | null>(null);

/** What a row inside opens stands beside the card of that row. It stays in the
 * tree of this inspector, so that its fields have the same keys and hints, and
 * so that it moves, steps aside and goes with it. */
export function DesignBesideCards({ workspaceId, children }: { workspaceId: string | null; children: ReactNode }) {
  const [outlet, setOutlet] = useState<HTMLElement | null>(null);
  const cards = useMemo(() => outlet && workspaceId ? { outlet, workspaceId } : null, [outlet, workspaceId]);
  return (
    <DesignBesideCardsContext.Provider value={cards}>
      {children}
      {workspaceId ? <PopoverOutlet ref={setOutlet} data-design-beside-cards="" className="absolute top-0 left-0" /> : null}
    </DesignBesideCardsContext.Provider>
  );
}

/** The card a beside card was opened from, when that is one too. */
const openedFrom = new WeakMap<Element, Element | null>();

/** The card for a field or a control: the beside card it is in, or else the one around all of them. */
export const designCardAround = (element: Element | null | undefined, whole: HTMLElement | null): HTMLElement | null =>
  element?.closest<HTMLElement>(BESIDE) ?? whole;

const isPartOf = (card: Element, target: Element): boolean => {
  for (let at: Element | null = target.closest(BESIDE); at; at = openedFrom.get(at) ?? null) if (at === card) return true;
  return false;
};

/** Whether a press or the focus outside of a beside card leaves it open: in
 * what was opened from it, while cards or the canvas are only moved, and after a
 * person moved it, who wants to keep it. */
export function designBesideCardStays(card: HTMLElement | null, { target, detail }: CustomEvent<{ originalEvent: Event }>): boolean {
  if (!card || !(target instanceof Element)) return false;
  // Where a value of it comes from is told over the page.
  if (isPartOf(card, target) || target.closest("[data-design-style-card]")) return true;
  const surface = designSurfaceAround(card), canvas = designCanvasOf(surface), { originalEvent } = detail;
  if (!surface?.contains(target)) return false;
  if (designCardSpot(card)) return true;
  if (target.closest("[data-design-panel-resize]")) return true;
  // The press before it decided already.
  if (!(originalEvent instanceof PointerEvent)) return target === canvas || target.matches(BESIDE);
  if (target.closest("[data-design-card-head]") && !target.closest(CONTROLS)) return true;
  return canvas?.contains(target) === true && (originalEvent.button === 1 || canvas.matches(".cursor-grab"));
}

/** Whether a list or a menu hangs at a card, which has to stand still for it.
 * The cards that its rows opened go along with it. */
export const hasDesignListOpen = (card: HTMLElement): boolean =>
  card.querySelector(`[aria-expanded="true"]:not([data-design-card-fold], [${OPENER}])`) !== null;

const selectionOf = (workspaceId: string) =>
  designWorkspaceView(workspaceId).selectedTargets.map(({ frame, nodeId }) => `${frame} ${nodeId ?? ""}`).join();

/** Places the beside card around it. `opener` is what opened it, for one
 * without a trigger. */
export function DesignBesideCardPlace({ opener }: { opener?: () => Element | null }) {
  const cards = useContext(DesignBesideCardsContext), setOpen = usePopoverOpenControl();
  const placeRef = useRef<HTMLSpanElement>(null);
  const openedBy = useLatestCallback((element: HTMLElement) =>
    opener?.() ?? (element.id ? cards?.outlet.closest(PARENT)?.querySelector(`[aria-controls="${CSS.escape(element.id)}"]`) : null) ?? null);
  const close = useLatestCallback(() => setOpen?.(false));

  useLayoutEffect(() => {
    const element = placeRef.current?.closest<HTMLElement>(BESIDE), parent = cards?.outlet.closest<HTMLElement>(PARENT);
    if (!cards || !element || !parent) return;
    const { outlet, workspaceId } = cards, row = openedBy(element), canvas = designCanvasOf(designSurfaceAround(element));
    const button = row?.matches("[aria-expanded]") ? row : row?.querySelector('[aria-expanded="true"]');
    button?.setAttribute(OPENER, "");
    openedFrom.set(element, row?.closest(BESIDE) ?? null);
    const stopPlacing = canvas ? placeBeside({ element, parent, outlet, row, canvas, workspaceId }) : element.removeAttribute("data-aside");
    // It changes what was selected when it opened.
    const selected = selectionOf(workspaceId);
    const stopSelection = useDesignWorkspaceUiStore.subscribe(() => { if (selectionOf(workspaceId) !== selected) close(); });
    return () => {
      stopSelection();
      stopPlacing?.();
      button?.removeAttribute(OPENER);
    };
  }, [cards, close, openedBy]);

  return <span ref={placeRef} hidden />;
}

function placeBeside({ element, parent, outlet, row, canvas, workspaceId }: {
  element: HTMLElement;
  /** The style card, the card of marked words or the full panel. */
  parent: HTMLElement;
  outlet: HTMLElement;
  row: Element | null;
  canvas: HTMLElement;
  workspaceId: string;
}): () => void {
  const measure = designCardCanvas(workspaceId, canvas, () => undefined), inPanel = !parent.hasAttribute("data-design-card");
  const size = () => ({ width: element.offsetWidth, height: element.offsetHeight });
  const parentMoved = () => parent.hasAttribute("data-moved");
  const room = () => designCardSpot(element) || parentMoved() ? measure.whole() : measure.area();
  // The newest is on top, and the card it came from above the others.
  const toFront = (front: Element, all: Iterable<Element>) => {
    for (const other of all) if (other !== front) other.removeAttribute("data-front");
    front.setAttribute("data-front", "");
  };
  const press = () => toFront(element, outlet.querySelectorAll(BESIDE));
  press();
  toFront(parent, parent.parentElement?.children ?? []);

  /** `usual` is where it stands beside its parent, from the corner of that. */
  let around: DesignCanvasRect | null = null, usual: { x: number; y: number } | null = null;
  const find = (at: DesignCanvasRect) => {
    // The parent may still be on its way there.
    const drawn = measure.inCanvas(parent), shift = { x: at.x - drawn.x, y: at.y - drawn.y };
    const placeOf = (part: Element) => { const rect = measure.inCanvas(part); return { ...rect, x: rect.x + shift.x, y: rect.y + shift.y }; };
    const before: DesignCanvasRect[] = [], others: DesignCanvasRect[] = [];
    for (let from = openedFrom.get(element); from; from = openedFrom.get(from)) before.push(placeOf(from));
    for (const other of outlet.querySelectorAll(BESIDE)) if (!isPartOf(other, element) && !isPartOf(element, other)) others.push(placeOf(other));
    const layers = designSurfaceAround(outlet)?.querySelector('[data-design-card="layers"]:not([data-aside])');
    if (layers) others.push(measure.inCanvas(layers));
    const from = before[0] ?? at, selection = measure.selection("") ?? measure.frames("") ?? null;
    const place = placeDesignBesideCard({
      row: row?.isConnected ? placeOf(row) : { ...from, height: 0 }, from, cards: before.length ? [...before.slice(1), at] : [], others, selection,
      // Away from the frame its card stands at, and over the canvas from the full panel.
      side: !inPanel && (!selection || at.x + at.width / 2 > selection.x + selection.width / 2) ? "right" : "left",
      card: size(), area: room(),
    });
    element.toggleAttribute("data-left", place.x < from.x);
    usual = { x: place.x - at.x, y: place.y - at.y };
    return place;
  };
  /** Beside its parent still, or null when that moved to where it has no room. */
  const keep = (at: DesignCanvasRect) => {
    if (!usual) return null;
    const x = at.x + usual.x, place = insideDesignArea({ x, y: at.y + usual.y }, size(), room());
    return Math.abs(place.x - x) <= 1 ? place : null;
  };
  const place = (resized = false) => {
    if (!around) return;
    const spot = designCardSpot(element), area = room();
    const softly = markDesignCardMoved(element, spot !== null) ||
      (spot !== null || resized && !designCardMovesAtOnce()) && !element.hasAttribute("data-dragging");
    element.style.setProperty("--design-card-room", `${Math.max(0, area.bottom - area.top)}px`);
    const kept = spot ? placeMovedDesignCard(spot, size(), area) : keep(around);
    if (kept) return standDesignCard(element, kept, softly, size(), around);
    // It fades in on the other side instead of jumping there.
    if (usual) hideDesignCard(element);
    element.setAttribute("data-entering", "");
    standDesignCard(element, find(around), false, size(), around);
  };

  let looksAgain = false, wasMoved = parentMoved();
  const follow = ({ aside, ...at }: DesignCardPlace) => {
    around = at;
    if (aside) {
      looksAgain = true;
      return hideDesignCard(element);
    }
    // The parent came back somewhere else.
    if (looksAgain || wasMoved && !parentMoved()) usual = null;
    looksAgain = false;
    wasMoved = parentMoved();
    place();
    showDesignCard(element);
  };
  const again = (resized = false) => {
    place(resized);
    if (!looksAgain) showDesignCard(element);
  };
  const followPanel = () => follow({ ...measure.inCanvas(parent), aside: false });
  if (inPanel) followPanel();
  const stopFollowing = inPanel ? undefined : observeDesignCardPlace(parent, follow);
  const stopMoving = moveDesignCardByHead({ element, card: element, canvas, area: measure.whole, place: () => again() });
  element.addEventListener("pointerdown", press);
  const sizes = new ResizeObserver(() => again(true)), rooms = new ResizeObserver(() => { usual = null; again(); }), panel = new ResizeObserver(followPanel);
  sizes.observe(element);
  rooms.observe(canvas);
  if (inPanel) panel.observe(parent);
  return () => {
    stopFollowing?.();
    stopMoving();
    for (const observer of [sizes, rooms, panel]) observer.disconnect();
    element.removeEventListener("pointerdown", press);
    leaveDesignCard(element);
  };
}
