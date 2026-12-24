import type { DesignCanvasRect } from "./design-canvas-math";

export interface DesignPlacementArea { left: number; top: number; right: number; bottom: number }

/** Room between a selection and its tools, and what a frame's name line takes
 * above it, in screen pixels. */
const GAP = 10;
const FRAME_NAME_LINE = 28;

/** The smallest box around every rect, or null for none. */
export function designBoundsOf(rects: readonly DesignCanvasRect[]): DesignCanvasRect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((rect) => rect.x)), y = Math.min(...rects.map((rect) => rect.y));
  return { x, y,
    width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y };
}

/** Where the tools of a selection stand, in the viewport's screen pixels: in
 * the middle under a frame, under the right end of a layer, above when there is
 * no room below, and at the bottom of `area` when neither side has any. Chrome
 * that would cover them there ends the area above itself. Null while nothing
 * of the selection is in view. */
export function placeDesignSelectionTools(
  selection: DesignCanvasRect,
  target: "frame" | "layer",
  tools: { width: number; height: number },
  area: DesignPlacementArea,
  chrome: readonly DesignCanvasRect[] = [],
): { x: number; y: number } | null {
  const left = Math.max(area.left, selection.x), right = Math.min(area.right, selection.x + selection.width);
  const selectionBottom = selection.y + selection.height;
  if (right < left || selection.y > area.bottom || selectionBottom < area.top) return null;
  const centered = target === "frame" && right - left > tools.width;
  const x = centered ? (left + right - tools.width) / 2 : right - tools.width;
  let y = selectionBottom + GAP;
  if (y + tools.height > area.bottom) y = selection.y - (target === "frame" ? FRAME_NAME_LINE : GAP) - tools.height;
  if (y < area.top) y = area.bottom - tools.height;
  const place = {
    x: Math.round(Math.max(area.left, Math.min(x, area.right - tools.width))),
    y: Math.round(y),
  };
  const covering = chrome.filter((rect) => rect.width > 0 && rect.x < place.x + tools.width && place.x < rect.x + rect.width &&
    rect.y < place.y + tools.height && place.y < rect.y + rect.height);
  if (!covering.length) return place;
  return placeDesignSelectionTools(selection, target, tools,
    { ...area, bottom: Math.min(...covering.map((rect) => rect.y)) - GAP }, chrome);
}

/** Room between a frame and a card beside it. */
const CARD_GAP = 12;

/** Layers stands left of its frame, level with the frame's top, and stays in
 * `area` when the frame leaves it no room. */
export function placeDesignLayersCard(
  frame: DesignCanvasRect,
  card: { width: number; height: number },
  area: DesignPlacementArea,
): { x: number; y: number } {
  return {
    x: Math.round(Math.max(area.left, Math.min(frame.x - CARD_GAP - card.width, area.right - card.width))),
    y: Math.round(Math.max(area.top, Math.min(frame.y, area.bottom - card.height))),
  };
}

/** How far the canvas moves right so that a card of this width stands left of
 * `frame`, or at least beside the selection. Zero when it has room already, or
 * when more of the selection would leave the view than the card covers. */
export function designRoomForLayers(
  frame: DesignCanvasRect,
  selection: DesignCanvasRect,
  cardWidth: number,
  area: DesignPlacementArea,
): number {
  const free = area.left + cardWidth + CARD_GAP, end = selection.x + selection.width;
  if (frame.x >= free) return 0;
  const covered = Math.min(end, area.left + cardWidth) - Math.max(selection.x, area.left);
  for (const { x } of [frame, selection]) {
    const distance = free - x;
    const lost = Math.max(0, end + distance - area.right) - Math.max(0, end - area.right);
    // An edge that is out of view itself is too far away to bring back.
    if (x >= 0 && distance > 0 && lost <= Math.max(0, covered)) return Math.round(distance);
  }
  return 0;
}
