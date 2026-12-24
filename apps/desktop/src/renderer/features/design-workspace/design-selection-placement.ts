import type { DesignCanvasRect } from "./design-canvas-math";

export interface DesignPlacementArea { left: number; top: number; right: number; bottom: number }

/** Room between a selection and its tools, and what a frame's name line takes
 * above it, in screen pixels. A layer turns by a zone that reaches 15px out of
 * each corner. */
const FRAME_GAP = 10;
const LAYER_GAP = 16;
export const DESIGN_FRAME_NAME_LINE = 28;
/** Room the tools keep from a mark they move clear of. */
const MARK_GAP = 6;
/** How far an edge can be taken hold of on its inner side. */
const EDGE_GRIP = 8;

/** The smallest box around every rect, or null for none. */
export function designBoundsOf(rects: readonly DesignCanvasRect[]): DesignCanvasRect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((rect) => rect.x)), y = Math.min(...rects.map((rect) => rect.y));
  return { x, y,
    width: Math.max(...rects.map((rect) => rect.x + rect.width)) - x,
    height: Math.max(...rects.map((rect) => rect.y + rect.height)) - y };
}

const overlap = (a: DesignCanvasRect, b: DesignCanvasRect): boolean => a.width > 0 && b.width > 0 &&
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

interface Tools { width: number; height: number }

/** Where the tools of a selection stand, in the viewport's screen pixels: in
 * the middle under a frame, under the right end of a layer, or else above.
 * They stay clear of `marks`, the names and handles around them; without such
 * a place they move up into the selection, and only a selection too small for
 * them has them over a mark. `chrome` would cover them: it ends the area above
 * itself. Null while nothing of the selection is in view. */
export function placeDesignSelectionTools(
  selection: DesignCanvasRect,
  target: "frame" | "layer",
  tools: Tools,
  area: DesignPlacementArea,
  chrome: readonly DesignCanvasRect[] = [],
  marks: readonly DesignCanvasRect[] = [],
): { x: number; y: number } | null {
  const left = Math.max(area.left, selection.x), right = Math.min(area.right, selection.x + selection.width);
  const selectionBottom = selection.y + selection.height;
  if (right < left || selection.y > area.bottom || selectionBottom < area.top) return null;
  const frame = target === "frame", gap = frame ? FRAME_GAP : LAYER_GAP;
  const centered = frame && right - left > tools.width;
  const x = centered ? (left + right - tools.width) / 2 : right - tools.width;
  const at = (y: number, inside = 0): DesignCanvasRect => ({ ...tools,
    x: Math.round(Math.max(area.left, Math.min(x - inside, area.right - tools.width))), y: Math.round(y) });
  const inArea = (place: DesignCanvasRect) => place.y >= area.top && place.y + place.height <= area.bottom;

  const outside = [at(selectionBottom + gap), at(Math.floor(selection.y - (frame ? DESIGN_FRAME_NAME_LINE : gap)) - tools.height)].filter(inArea);
  const place = outside.find((candidate) => !marks.some((mark) => overlap(mark, candidate))) ?? inside() ??
    outside[0] ?? at(area.bottom - tools.height);
  const covering = chrome.filter((rect) => overlap(rect, place));
  if (!covering.length) return { x: place.x, y: place.y };
  return placeDesignSelectionTools(selection, target, tools,
    { ...area, bottom: Math.min(...covering.map((rect) => rect.y)) - FRAME_GAP }, chrome, marks);

  /** The lowest place in the selection that leaves its edges and marks free. */
  function inside(): DesignCanvasRect | null {
    const inset = centered || selection.x + selection.width > area.right ? 0 : EDGE_GRIP;
    let candidate = at(Math.min(area.bottom, selectionBottom - EDGE_GRIP) - tools.height, inset);
    for (;;) {
      if (candidate.y < Math.max(area.top, selection.y + EDGE_GRIP)) return null;
      const hit = marks.filter((mark) => overlap(mark, candidate));
      if (!hit.length) return candidate;
      candidate = at(Math.min(...hit.map((mark) => mark.y)) - MARK_GAP - tools.height, inset);
    }
  }
}

/** `place` moved as little as the area asks for, or null where chrome covers
 * it: tools under the pointer stay there when the room around them changes. */
export function keepDesignSelectionTools(
  place: { x: number; y: number },
  tools: Tools,
  area: DesignPlacementArea,
  chrome: readonly DesignCanvasRect[],
): { x: number; y: number } | null {
  const x = Math.max(area.left, Math.min(place.x, area.right - tools.width));
  if (place.y < area.top || place.y + tools.height > area.bottom || chrome.some((rect) => overlap(rect, { ...tools, x, y: place.y }))) return null;
  return { x, y: place.y };
}
