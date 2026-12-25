import type { RefObject } from "react";

import { getLastInputModality } from "../../shared/ui/overlay-focus";
import { measureDesignCanvasInsets } from "./design-canvas-insets";
import type { DesignCanvasRect } from "./design-canvas-math";
import { designSeveralFrames } from "./design-selected-targets";
import { designBoundsOf, type DesignPlacementArea } from "./design-selection-placement";
import type { DesignCanvasZoomActions } from "./design-workspace-types";
import { designWarningsShown, setDesignCardOutOfView, type DesignCardState } from "./state/design-cards";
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

/** Says whether the card left the view with its frame. A card opened for a
 * frame out of view stands at the edge; once the frame was in view, it goes
 * with it. */
export function followDesignCardFrame(card: DesignCardState, settled: boolean, canvas: HTMLElement,
  frame: () => DesignCanvasRect | undefined): () => boolean {
  let seen = settled;
  return () => {
    const rect = frame();
    const inView = !rect || rect.x < canvas.clientWidth && rect.x + rect.width > 0 && rect.y < canvas.clientHeight && rect.y + rect.height > 0;
    if (inView) seen = true;
    setDesignCardOutOfView(card, seen && !inView);
    return seen && !inView;
  };
}

/** Bubbles from a card that is shown again, for what it now covers. */
export const DESIGN_CARD_SHOWN = "zeros:design-card-shown";

/** Shows a card after it stepped aside; from a key at once. */
export function showDesignCard(element: HTMLElement): void {
  if (!element.hasAttribute("data-aside")) return;
  element.toggleAttribute("data-instant", designCardMovesAtOnce());
  element.removeAttribute("data-aside");
  element.dispatchEvent(new CustomEvent(DESIGN_CARD_SHOWN, { bubbles: true }));
}

export function hideDesignCard(element: HTMLElement): void {
  element.removeAttribute("data-entering");
  element.setAttribute("data-aside", "");
}
