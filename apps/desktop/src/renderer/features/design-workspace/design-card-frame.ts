import type { RefObject } from "react";

import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { observeDesignCanvasPaint } from "./design-canvas-camera";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import type { DesignCanvasRect, DesignViewport } from "./design-canvas-math";
import { isDesignCanvasGliding } from "./design-canvas-room";
import { designSeveralFrames } from "./design-selected-targets";
import { designBoundsOf, type DesignPlacementArea } from "./design-selection-placement";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import { designWarningsShown } from "./state/design-cards";
import { designWorkspaceView } from "./state/design-workspace-ui";

export const DESIGN_CARD_WIDTH = 240;
/** With less canvas than this left over, what floats at its sides takes turns. */
export const DESIGN_MIN_CANVAS_WIDTH = 120;
const EDGE = 8;

export interface DesignCardSurface {
  workspaceId: string;
  active: boolean;
  zoomActionsRef: RefObject<DesignCanvasZoomActions | null>;
  /** Where a frame is, for one too far away to be drawn. */
  frameBounds(file: string): DesignCanvasRect | undefined;
}

/** No motion for a key, or for people who asked for less of it. */
export const designCardMovesAtOnce = (): boolean => getLastInputModality() === "keyboard" ||
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** The cards stand in the Design surface beside the canvas element, which so
 * never takes their presses, keys or scrolling. A card finds the surface from
 * inside: a ref of it is set only after the first effects of the card. */
export const designSurfaceAround = (element: Element | null): HTMLElement | null =>
  element?.closest<HTMLElement>("[data-design-workspace-surface]") ?? null;

export const designCanvasOf = (surface: Element | null | undefined): HTMLElement | null =>
  surface?.querySelector<HTMLElement>("[data-design-canvas-viewport]") ?? null;

/** What a card measures of the canvas, all in canvas pixels. */
export function designCardCanvas(workspaceId: string, canvas: HTMLElement, frameBounds: DesignCardSurface["frameBounds"]) {
  const inCanvas = (target: Element): DesignCanvasRect => {
    const origin = canvas.getBoundingClientRect(), rect = target.getBoundingClientRect();
    return { x: rect.x - origin.x, y: rect.y - origin.y, width: rect.width, height: rect.height };
  };
  const drawnFrame = (file: string) => canvas.querySelector(`[data-design-frame="${CSS.escape(file)}"]`);
  const frame = (file: string): DesignCanvasRect | undefined => {
    const drawn = drawnFrame(file);
    if (drawn) return inCanvas(drawn);
    const bounds = frameBounds(file), { zoom, panX, panY } = designWorkspaceView(workspaceId);
    return bounds && { x: bounds.x * zoom + panX, y: bounds.y * zoom + panY, width: bounds.width * zoom, height: bounds.height * zoom };
  };
  return {
    inCanvas,
    /** What no fixed chrome covers. The cards themselves are not counted,
     * except the page's Layers, which has its own edge of the canvas. */
    area(): DesignPlacementArea {
      const { left, top, right, bottom } = measureDesignCanvasInsets(canvas);
      return { left: left + EDGE, top: top + EDGE,
        right: canvas.clientWidth - (designWorkspaceView(workspaceId).propertiesOpen || designWarningsShown(workspaceId) ? right : 0) - EDGE,
        bottom: canvas.clientHeight - bottom - EDGE };
    },
    /** Where a person can put a card: also over the chrome at the edges, but
     * not over the full panel or the warnings. */
    whole(): DesignPlacementArea {
      const covered = designWorkspaceView(workspaceId).propertiesOpen || designWarningsShown(workspaceId) ? measureDesignCanvasInsets(canvas).right : 0;
      return { left: EDGE, top: EDGE, right: canvas.clientWidth - covered - EDGE, bottom: canvas.clientHeight - EDGE };
    },
    frame,
    /** The frame of the selection, or the box around all of them when several are selected. */
    frames(file: string): DesignCanvasRect | undefined {
      const { selectedTargets, selectedFrame } = designWorkspaceView(workspaceId);
      return designBoundsOf((designSeveralFrames(selectedTargets) ?? [selectedFrame ?? file]).flatMap((each) => frame(each) ?? [])) ?? undefined;
    },
    /** The box around the selected layers of its frame, or null for the frame itself. */
    selection(file: string): DesignCanvasRect | null {
      const frame = drawnFrame(designWorkspaceView(workspaceId).selectedFrame ?? file);
      return designBoundsOf(designWorkspaceView(workspaceId).selectedNodeIds.flatMap((id) =>
        frame?.querySelector(`[data-design-layout-owner="${CSS.escape(id)}"]`) ?? []).map(inCanvas));
    },
    leftmostFrame: (): DesignCanvasRect | undefined => [...canvas.querySelectorAll("[data-design-frame]")].map(inCanvas)
      .filter(({ x, y, height }) => x >= 0 && y < canvas.clientHeight && y + height > 0)
      .sort((a, b) => a.x - b.x)[0],
  };
}

/** How long the canvas stands still before what went along with it settles. */
export const DESIGN_REST_AFTER_CAMERA_MS = 200;
/** The way to a better place, as the stylesheet draws it. */
const GLIDE_MS = 150;

/** Calls `along` in every picture in which the canvas is only moved, not zoomed,
 * with how far. While the canvas makes room for a card, that card leads. */
export function observeDesignPan(canvas: HTMLElement, along: (by: { x: number; y: number }) => void): () => void {
  const world = canvas.querySelector<HTMLDivElement>("[data-design-canvas-world]");
  if (!world) return () => {};
  let last: DesignViewport | null = null;
  return observeDesignCanvasPaint(world, (camera) => {
    const before = last ?? camera;
    last = { ...camera };
    if (before.zoom !== camera.zoom || before.panX === camera.panX && before.panY === camera.panY || isDesignCanvasGliding(world)) return;
    along({ x: camera.panX - before.panX, y: camera.panY - before.panY });
  });
}

export interface DesignCardPlace extends DesignCanvasRect {
  /** It steps aside for a moment, and comes back. */
  aside: boolean;
}

interface Stand { place: DesignCanvasRect | null; listeners: Set<(place: DesignCardPlace) => void>; moving: number; gliding: number }
const stands = new WeakMap<HTMLElement, Stand>();
function standOf(element: HTMLElement): Stand {
  let stand = stands.get(element);
  if (!stand) stands.set(element, stand = { place: null, listeners: new Set(), moving: 0, gliding: 0 });
  return stand;
}
const tell = (element: HTMLElement) => {
  const { place, listeners } = standOf(element);
  if (place) for (const listener of [...listeners]) listener({ ...place, aside: element.hasAttribute("data-aside") });
};

/** Where a card stands or is on its way to, in canvas pixels: now and at every
 * change. Something beside the card listens here instead of measuring it. */
export function observeDesignCardPlace(element: HTMLElement, listener: (place: DesignCardPlace) => void): () => void {
  const { place, listeners } = standOf(element);
  listeners.add(listener);
  if (place) listener({ ...place, aside: element.hasAttribute("data-aside") });
  return () => { listeners.delete(listener); };
}

/** The same once, for a card that was placed by `standDesignCard`. */
export const designCardPlace = (element: HTMLElement): DesignCanvasRect | null => stands.get(element)?.place ?? null;

/** Puts what floats on the canvas at its place, `softly` when it stood
 * somewhere else before the eyes of a person. `within` is the place of the card
 * it is a part of, if there is one. */
export function standDesignCard(element: HTMLElement, { x, y }: { x: number; y: number }, softly = false, size?: { width: number; height: number },
  within: { x: number; y: number } = { x: 0, y: 0 }): void {
  const stand = standOf(element), before = stand.place;
  // Placed again where it is on its way to, it goes on softly.
  if (before?.x !== x || before.y !== y) {
    window.clearTimeout(stand.gliding);
    const glides = softly && before !== null && !element.hasAttribute("data-aside") &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element.toggleAttribute("data-gliding", glides);
    if (glides) stand.gliding = window.setTimeout(() => element.removeAttribute("data-gliding"), GLIDE_MS);
  }
  stand.place = { x, y, width: size?.width ?? before?.width ?? element.offsetWidth, height: size?.height ?? before?.height ?? element.offsetHeight };
  element.style.transform = `translate(${x - within.x}px, ${y - within.y}px)`;
  tell(element);
}

/** Notes whether the card stands where a person put it. True when it just came
 * back from there: then it goes to its usual place softly. */
export function markDesignCardMoved(element: HTMLElement, moved: boolean): boolean {
  const before = element.hasAttribute("data-moved");
  element.toggleAttribute("data-moved", moved);
  return before && !moved;
}

/** The card is somebody else's to place again. */
export function leaveDesignCard(element: HTMLElement): void {
  const stand = standOf(element);
  window.clearTimeout(stand.gliding);
  stand.place = null;
  element.removeAttribute("data-gliding");
  element.style.transform = "";
}

/** What goes along with the canvas now. */
const movingAlong = new Set<HTMLElement>();
/** The pointer went somewhere by itself while the canvas still moved, as when
 * two fingers let go and it runs out: then a press means what is under it. */
let pointerFree = false;
const freePointer = (event: PointerEvent) => {
  if (event.buttons || !event.movementX && !event.movementY) return;
  pointerFree = true;
  for (const element of movingAlong) element.removeAttribute("data-moving-along");
};

/** The canvas is on the move under a pointer that may lie over the card by now:
 * until it rests or the pointer moves, the canvas has the pointer. */
export function moveDesignCardAlong(element: HTMLElement, at: { x: number; y: number }): void {
  const stand = standOf(element);
  window.clearTimeout(stand.moving);
  stand.moving = window.setTimeout(() => {
    movingAlong.delete(element);
    if (!movingAlong.size) {
      pointerFree = false;
      window.removeEventListener("pointermove", freePointer, true);
    }
    element.removeAttribute("data-moving-along");
    element.dispatchEvent(new CustomEvent(DESIGN_CARD_SHOWN, { bubbles: true }));
  }, DESIGN_REST_AFTER_CAMERA_MS);
  if (!movingAlong.size) window.addEventListener("pointermove", freePointer, { capture: true, passive: true });
  movingAlong.add(element);
  if (!pointerFree && !element.hasAttribute("data-moving-along")) element.setAttribute("data-moving-along", "");
  standDesignCard(element, at);
}

/** Whether it goes along with the canvas now. */
export const isDesignCardMovingAlong = (element: HTMLElement): boolean => movingAlong.has(element);

/** Two fingers that go on moving the canvas while a card came to lie under the
 * still pointer mean the canvas. Once the pointer moved, the card scrolls. */
export function passDesignCanvasWheel(element: HTMLElement, canvas: HTMLElement): () => void {
  let last: { x: number; y: number } | null = null;
  const onCanvas = ({ clientX, clientY }: WheelEvent) => { last = { x: clientX, y: clientY }; };
  const onCard = (event: WheelEvent) => {
    if (!last || event.clientX !== last.x || event.clientY !== last.y) { last = null; return; }
    event.preventDefault();
    event.stopPropagation();
    canvas.dispatchEvent(new WheelEvent(event.type, event));
  };
  canvas.addEventListener("wheel", onCanvas, { capture: true, passive: true });
  element.addEventListener("wheel", onCard, { capture: true, passive: false });
  return () => {
    canvas.removeEventListener("wheel", onCanvas, true);
    element.removeEventListener("wheel", onCard, true);
  };
}

/** Bubbles from a card that is shown again, for what it now covers. */
export const DESIGN_CARD_SHOWN = "zeros:design-card-shown";

/** Shows a card after it stepped aside; from a key at once. */
export function showDesignCard(element: HTMLElement): void {
  if (!element.hasAttribute("data-aside")) return;
  element.toggleAttribute("data-instant", designCardMovesAtOnce());
  element.removeAttribute("data-aside");
  tell(element);
  element.dispatchEvent(new CustomEvent(DESIGN_CARD_SHOWN, { bubbles: true }));
}

export function hideDesignCard(element: HTMLElement): void {
  element.removeAttribute("data-entering");
  if (element.hasAttribute("data-aside")) return;
  element.setAttribute("data-aside", "");
  tell(element);
}
