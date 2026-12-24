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
