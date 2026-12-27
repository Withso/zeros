import { useLayoutEffect, useRef } from "react";

import {
  DESIGN_CARD_WIDTH, DESIGN_MIN_CANVAS_WIDTH, designCanvasOf, designCardCanvas, designCardMovesAtOnce, designSurfaceAround, hideDesignCard, isDesignCardMovingAlong, leaveDesignCard,
  markDesignCardMoved, moveDesignCardAlong, observeDesignPan, passDesignCanvasWheel, showDesignCard, standDesignCard, type DesignCardSurface,
} from "./design-card-frame";
import type { DesignCanvasRect } from "./design-canvas-math";
import { moveDesignCardByHead } from "./design-card-move";
import { designAreaBesideCard, designRoomForCards, DesignStyleCardStand, placeDesignLayersCard, placeMovedDesignCard } from "./design-selection-placement";
import { observeDesignSelectionRest } from "./design-selection-rest";
import { closeDesignCard, designCardSpot, useDesignCard, useDesignWarningsShown, useOpenDesignCard, type DesignCardState } from "./state/design-cards";
import { designWorkspaceView } from "./state/design-workspace-ui";

/** How long a value let go is still on its way to the canvas and back. */
const SAVED_MS = 1_500;
/** The inspector still shows the selection of before. */
const BEHIND = "[data-design-selection-settling], [data-design-inspector-behind]";
const LONGEST_WAIT_MS = 250;

/** A list that a press closes is gone after its motion. */
const LIST_CLOSED_MS = 200;

/** Openings the canvas already made room for. */
const settledIn = new WeakSet<DesignCardState>();

/** A menu or a color of the card is open beside it. */
const hasOpenPart = (element: HTMLElement): boolean => element.querySelector('[aria-expanded="true"]:not([data-design-card-fold])') !== null;
const inUse = (element: HTMLElement): boolean =>
  element.matches(":hover") || element.contains(document.activeElement) || hasOpenPart(element);

/** Places the style card, which is the panel of the inspector in its small
 * form (design-floating-panel.tsx), at the right side of its frame. */
export function DesignStyleCardPlace({ workspaceId, active, zoomActionsRef, frameBounds }: DesignCardSurface) {
  const open = useOpenDesignCard(workspaceId, "style");
  const card = useDesignCard(workspaceId, "style");
  const layers = useDesignCard(workspaceId, "layers");
  // They take room at the right without moving the canvas.
  const warnings = useDesignWarningsShown(workspaceId);
  const frameBoundsRef = useRef(frameBounds);
  frameBoundsRef.current = frameBounds;

  const placeRef = useRef<HTMLSpanElement>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) zoomActionsRef.current?.giveRoomBack?.("style", designCardMovesAtOnce());
    wasOpen.current = open !== null;
  }, [open, zoomActionsRef]);

  useLayoutEffect(() => {
    const surface = designSurfaceAround(placeRef.current), canvas = designCanvasOf(surface), frame = card?.frame;
    const element = surface?.querySelector<HTMLElement>('[data-design-card="style"]');
    if (!active || !card || !frame || !element || !surface || !canvas) return;

    const measure = designCardCanvas(workspaceId, canvas, (file) => frameBoundsRef.current(file));
    const layersCard = layers ? surface.querySelector<HTMLElement>('[data-design-card="layers"]') : null;
    // The page's Layers has its own edge of the canvas, unless a person moved it.
    const beside = () => layers?.frame || designCardSpot(layers) ? layersCard : null;
    const selected = () => designWorkspaceView(workspaceId).selectedTargets.map(({ frame, nodeId }) => `${frame} ${nodeId ?? ""}`).join();
    /** A press in the card holds one of its values, and for a moment after the
     * hand is up, while the canvas shows what was saved. */
    let heldUntil = 0, stands = { x: 0, y: 0, for: "" };
    const held = () => performance.now() < heldUntil;
    const stand = ({ x, y }: { x: number; y: number }, softly = false, size?: { width: number; height: number }) => {
      stands = { x, y, for: selected() };
      standDesignCard(element, { x, y }, softly, size);
    };
    const atFrame = new DesignStyleCardStand();
    let along = false;
    const place = (softly = false) => {
      const spot = designCardSpot(card), layersSpot = designCardSpot(layers), rect = measure.frames(frame);
      const glides = markDesignCardMoved(element, spot !== null) || softly || along;
      along = false;
      if (!spot && !rect) return;
      const room = spot ? measure.whole() : measure.area();
      element.style.setProperty("--design-card-room", `${Math.max(0, room.bottom - room.top)}px`);
      const size = { width: element.offsetWidth, height: element.offsetHeight };
      if (spot) return stand(placeMovedDesignCard(spot, size, room), !element.hasAttribute("data-dragging"), size);
      if (!rect) return;
      const other = beside(), layersSize = other && { width: other.offsetWidth, height: other.offsetHeight };
      const layersRect: DesignCanvasRect | null = layersSize && { ...layersSize,
        ...(layersSpot ? placeMovedDesignCard(layersSpot, layersSize, measure.whole()) : placeDesignLayersCard(rect, layersSize, designAreaBesideCard(room, "right", size.width))) };
      const free = layersSize && !layersSpot ? designAreaBesideCard(room, "left", layersSize.width) : room;
      stand(atFrame.place(rect, measure.selection(frame) ?? rect, size, free, layersRect), glides, size);
    };
    const stopPan = observeDesignPan(canvas, (by) => {
      const to = atFrame.move(by);
      // What opened out of the card hangs at it, and doesn't go along.
      if (!to || designCardSpot(card) || element.hasAttribute("data-aside") || hasOpenPart(element)) return;
      along = true;
      stands = { ...stands, ...to };
      moveDesignCardAlong(element, to);
    });
    const crowded = () => {
      const { left, right } = measure.area();
      return layers !== null && !designCardSpot(layers) && right - left - (layers.frame ? DESIGN_CARD_WIDTH : 0) < DESIGN_CARD_WIDTH + DESIGN_MIN_CANVAS_WIDTH;
    };
    const makeRoom = () => {
      if (crowded()) closeDesignCard(workspaceId, "layers");
      const rect = measure.frames(frame);
      if (!rect) return;
      const missing = designRoomForCards(rect, measure.selection(frame) ?? rect,
        { left: layers?.frame && !designCardSpot(layers) && !crowded() ? DESIGN_CARD_WIDTH : 0, right: DESIGN_CARD_WIDTH }, measure.area());
      if (missing) zoomActionsRef.current?.makeRoom?.("style", missing, designCardMovesAtOnce());
    };

    const settle = () => {
      const stays = !designCardSpot(card) && (held() || inUse(element));
      if (!settledIn.has(card)) {
        settledIn.add(card);
        element.setAttribute("data-entering", "");
        makeRoom();
      }
      // It stands still under the hand, also where its frame just grew.
      if (!stays || element.hasAttribute("data-aside") || stands.for !== selected()) place();
      showDesignCard(element);
    };
    // The inspector follows a new selection a moment later. Until then the card
    // stays as it is, so that its place and its rows change in one picture.
    let waiting = 0;
    const behind = () => element.querySelector(BEHIND) !== null;
    const stopWaiting = () => { window.clearTimeout(waiting); waiting = 0; };
    const caughtUp = new MutationObserver(() => {
      if (!waiting || behind()) return;
      stopWaiting();
      settle();
    });
    caughtUp.observe(element, { subtree: true, attributeFilter: ["data-design-selection-settling", "data-design-inspector-behind"] });
    const stopRest = observeDesignSelectionRest(surface, (state) => {
      // Mostly one of its own, and it holds the row in the hand.
      if (state === "value") return;
      if (state !== "rest") {
        // Where a person put it, it is in nobody's way.
        if (designCardSpot(card) && !element.hasAttribute("data-aside")) return;
        const stays = held() || inUse(element);
        stopWaiting();
        // Its own value is changing, or the pointer is on its way to one.
        if (state === "changing" && stays || state === "moving" && hasOpenPart(element)) return;
        if (state === "quiet" && element.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        hideDesignCard(element);
      } else if (!behind()) settle();
      else waiting ||= window.setTimeout(() => { waiting = 0; settle(); }, LONGEST_WAIT_MS);
    });
    const press = (event: PointerEvent) => {
      const target = event.target as Node;
      // A choice in one of the card's menus, outside its tree, is a press too.
      heldUntil = event.button === 0 && (element.contains(target) || hasOpenPart(element) && !canvas.contains(target)) ? Infinity : 0;
    };
    let keys = 0;
    const release = () => {
      if (!heldUntil) return;
      heldUntil = performance.now() + SAVED_MS;
      // Lists and names leave the keyboard nowhere, where no key would be heard.
      window.clearTimeout(keys);
      keys = window.setTimeout(() => {
        if (document.activeElement === document.body && !hasOpenPart(element)) canvas.focus({ preventScroll: true });
      }, LIST_CLOSED_MS);
    };
    const leave = () => { if (!held() && !inUse(element) && !isDesignCardMovingAlong(element)) place(true); };
    window.addEventListener("pointerdown", press, true);
    element.addEventListener("pointerleave", leave);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    const resize = () => {
      if (waiting || element.hasAttribute("data-aside")) return;
      if (designCardSpot(card) || !held() && !inUse(element)) return place();
      const { bottom } = measure.area(), size = { width: element.offsetWidth, height: element.offsetHeight };
      atFrame.resize(size);
      stand({ x: stands.x, y: stands.y + size.height > bottom ? Math.max(0, bottom - size.height) : stands.y }, false, size);
    };
    const stopMoving = moveDesignCardByHead({ element, card, canvas, area: measure.whole, place });
    const stopWheel = passDesignCanvasWheel(element, canvas);
    const sizes = new ResizeObserver(resize);
    for (const target of [element, canvas, layersCard]) if (target) sizes.observe(target);
    return () => {
      stopRest();
      stopPan();
      stopWheel();
      stopMoving();
      stopWaiting();
      window.clearTimeout(keys);
      caughtUp.disconnect();
      sizes.disconnect();
      window.removeEventListener("pointerdown", press, true);
      element.removeEventListener("pointerleave", leave);
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      element.removeAttribute("data-entering");
      element.removeAttribute("data-instant");
      leaveDesignCard(element);
      element.style.removeProperty("--design-card-room");
    };
  }, [active, card, layers, warnings, workspaceId, zoomActionsRef]);

  return <span ref={placeRef} hidden />;
}
