import { useLayoutEffect, useRef } from "react";

import {
  DESIGN_CARD_WIDTH, DESIGN_MIN_CANVAS_WIDTH, designCanvasOf, designCardCanvas, designCardMovesAtOnce, followDesignCardFrame, designSurfaceAround, hideDesignCard, showDesignCard,
  type DesignCardSurface,
} from "./design-card-frame";
import type { DesignCanvasRect } from "./design-canvas-math";
import { designRoomForCards, placeDesignLayersCard, placeDesignStyleCard } from "./design-selection-placement";
import { observeDesignSelectionRest } from "./design-selection-rest";
import { closeDesignCard, useDesignCard, useDesignWarningsShown, useOpenDesignCard, type DesignCardState } from "./state/design-cards";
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
    const beside = layers?.frame ? surface.querySelector<HTMLElement>('[data-design-card="layers"]') : null;
    const selected = () => designWorkspaceView(workspaceId).selectedTargets.map(({ frame, nodeId }) => `${frame} ${nodeId ?? ""}`).join();
    /** A press in the card holds one of its values, and for a moment after the
     * hand is up, while the canvas shows what was saved. */
    let heldUntil = 0, stands = { x: 0, y: 0, for: "" };
    const held = () => performance.now() < heldUntil;
    const stand = (x: number, y: number) => {
      stands = { x, y, for: selected() };
      element.style.transform = `translate(${x}px, ${y}px)`;
    };
    const place = () => {
      const room = measure.area(), rect = measure.frames(frame);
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
      const rect = measure.frames(frame);
      if (!rect) return;
      const missing = designRoomForCards(rect, measure.selection(frame) ?? rect,
        { left: beside && !crowded() ? DESIGN_CARD_WIDTH : 0, right: DESIGN_CARD_WIDTH }, measure.area());
      if (missing) zoomActionsRef.current?.makeRoom?.("style", missing, designCardMovesAtOnce());
    };

    const leftWithFrame = followDesignCardFrame(card, settledIn.has(card), canvas, () => measure.frames(frame));
    const settle = () => {
      const stays = held() || inUse(element);
      if (leftWithFrame()) {
        if (element.contains(document.activeElement)) canvas.focus({ preventScroll: true });
        hideDesignCard(element);
        return;
      }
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
    const leave = () => { if (!held() && !inUse(element)) place(); };
    window.addEventListener("pointerdown", press, true);
    element.addEventListener("pointerleave", leave);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    const resize = () => {
      if (waiting || element.hasAttribute("data-aside")) return;
      if (!held() && !inUse(element)) return place();
      const { bottom } = measure.area();
      if (stands.y + element.offsetHeight > bottom) stand(stands.x, Math.max(0, bottom - element.offsetHeight));
    };
    const sizes = new ResizeObserver(resize);
    for (const target of [element, canvas, beside]) if (target) sizes.observe(target);
    return () => {
      stopRest();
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
      element.style.transform = "";
      element.style.removeProperty("--design-card-room");
    };
  }, [active, card, layers, warnings, workspaceId, zoomActionsRef]);

  return <span ref={placeRef} hidden />;
}
