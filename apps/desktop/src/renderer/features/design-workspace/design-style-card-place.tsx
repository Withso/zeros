import { useLayoutEffect, useRef } from "react";

import {
  DESIGN_CARD_WIDTH, DESIGN_MIN_CANVAS_WIDTH, designCanvasOf, designCardCanvas, designCardMovesAtOnce, hideDesignCard, showDesignCard,
  type DesignCardSurface,
} from "./design-card-frame";
import type { DesignCanvasRect } from "./design-canvas-math";
import { designRoomForCards, placeDesignLayersCard, placeDesignStyleCard } from "./design-selection-placement";
import { observeDesignSelectionRest } from "./design-selection-rest";
import { closeDesignCard, useDesignCard, useOpenDesignCard, type DesignCardState } from "./state/design-cards";
import { designWorkspaceView } from "./state/design-workspace-ui";

/** Openings the canvas already made room for. */
const settledIn = new WeakSet<DesignCardState>();

/** A menu or a color of the card is open beside it. */
const hasOpenPart = (element: HTMLElement): boolean => element.querySelector('[aria-expanded="true"]:not([data-design-card-fold])') !== null;
const inUse = (element: HTMLElement): boolean =>
  element.matches(":hover") || element.contains(document.activeElement) || hasOpenPart(element);

/** Places the style card, which is the panel of the inspector in its small
 * form (design-floating-panel.tsx), at the right side of its frame. */
export function DesignStyleCardPlace({ workspaceId, surfaceRef, active, zoomActionsRef, frameBounds }: DesignCardSurface) {
  const open = useOpenDesignCard(workspaceId, "style");
  const card = useDesignCard(workspaceId, "style");
  const layers = useDesignCard(workspaceId, "layers");
  const frameBoundsRef = useRef(frameBounds);
  frameBoundsRef.current = frameBounds;

  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (wasOpen.current && !open) zoomActionsRef.current?.giveRoomBack?.("style", designCardMovesAtOnce());
    wasOpen.current = open !== null;
  }, [open, zoomActionsRef]);

  useLayoutEffect(() => {
    const surface = surfaceRef.current, canvas = designCanvasOf(surface), frame = card?.frame;
    const element = surface?.querySelector<HTMLElement>('[data-design-card="style"]');
    if (!active || !card || !frame || !element || !surface || !canvas) return;

    const measure = designCardCanvas(workspaceId, canvas, (file) => frameBoundsRef.current(file));
    const beside = layers?.frame ? surface.querySelector<HTMLElement>('[data-design-card="layers"]') : null;
    const selected = () => designWorkspaceView(workspaceId).selectedNodeIds.join();
    /** A press that began in the card holds one of its values. */
    let held = false, stands = { x: 0, y: 0, for: "" };
    const stand = (x: number, y: number) => {
      stands = { x, y, for: selected() };
      element.style.transform = `translate(${x}px, ${y}px)`;
    };
    const place = () => {
      const room = measure.area(), rect = measure.frame(frame);
      if (!rect) return;
      element.style.setProperty("--design-card-room", `${Math.max(0, room.bottom - room.top)}px`);
      const size = { width: element.offsetWidth, height: element.offsetHeight };
      const layersSize = beside && { width: beside.offsetWidth, height: beside.offsetHeight };
      const layersRect: DesignCanvasRect | null = layersSize && { ...placeDesignLayersCard(rect, layersSize, room), ...layersSize };
      const { x, y } = placeDesignStyleCard(rect, measure.selection(frame) ?? rect, size, room, layersRect);
      stand(x, y);
    };
    const crowded = () => {
      const { left, right } = measure.area();
      return layers !== null && right - left - (beside ? DESIGN_CARD_WIDTH : 0) < DESIGN_CARD_WIDTH + DESIGN_MIN_CANVAS_WIDTH;
    };
    const makeRoom = () => {
      if (crowded()) closeDesignCard(workspaceId, "layers");
      const rect = measure.frame(frame);
      if (!rect) return;
      const missing = designRoomForCards(rect, measure.selection(frame) ?? rect,
        { left: beside && !crowded() ? DESIGN_CARD_WIDTH : 0, right: DESIGN_CARD_WIDTH }, measure.area());
      if (missing) zoomActionsRef.current?.makeRoom?.("style", missing, designCardMovesAtOnce());
    };

    const stopRest = observeDesignSelectionRest(surface, (state) => {
      const stays = held || inUse(element);
      if (state !== "rest") {
        // Its own value is changing, or the pointer is on its way to one.
        if (state === "changing" && stays || state === "moving" && hasOpenPart(element)) return;
        if (state === "quiet" && element.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        hideDesignCard(element);
        return;
      }
      held = false;
      if (!settledIn.has(card)) {
        settledIn.add(card);
        element.setAttribute("data-entering", "");
        makeRoom();
      }
      // It stands still under the hand, also where its frame just grew.
      if (!stays || element.hasAttribute("data-aside") || stands.for !== selected()) place();
      showDesignCard(element);
    });
    const press = (event: PointerEvent) => { if (event.button === 0) held = true; };
    const leave = () => { if (!held && !inUse(element)) place(); };
    element.addEventListener("pointerdown", press);
    element.addEventListener("pointerleave", leave);
    const resize = () => {
      if (element.hasAttribute("data-aside")) return;
      if (!held && !inUse(element)) return place();
      const { bottom } = measure.area();
      if (stands.y + element.offsetHeight > bottom) stand(stands.x, Math.max(0, bottom - element.offsetHeight));
    };
    const sizes = new ResizeObserver(resize);
    for (const target of [element, canvas, beside]) if (target) sizes.observe(target);
    return () => {
      stopRest();
      sizes.disconnect();
      element.removeEventListener("pointerdown", press);
      element.removeEventListener("pointerleave", leave);
      element.removeAttribute("data-entering");
      element.removeAttribute("data-instant");
      element.style.transform = "";
      element.style.removeProperty("--design-card-room");
    };
  }, [active, card, layers, surfaceRef, workspaceId, zoomActionsRef]);

  return null;
}
