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
 * them has them over a mark. `chrome` would cover them: it ends the area beside
 * or above itself. Null while nothing of the selection is in view. */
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
  // A card beside the selection leaves room next to itself.
  const before = covering.filter((rect) => rect.x + rect.width <= selection.x), after = covering.filter((rect) => rect.x >= selection.x + selection.width);
  const between = { ...area,
    left: Math.max(area.left, ...before.map((rect) => rect.x + rect.width + MARK_GAP)),
    right: Math.min(area.right, ...after.map((rect) => rect.x - MARK_GAP)) };
  if (before.length + after.length === covering.length && between.right - between.left >= tools.width)
    return placeDesignSelectionTools(selection, target, tools, between, chrome, marks);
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

/** How far the canvas moves so that a frame and the cards beside it are all in
 * view, by the width of the card at each side. Zero when they are already.
 * Where they don't fit, only Layers asks for room: the style card then stands
 * over the edge of the frame. */
export function designRoomForCards(
  frame: DesignCanvasRect,
  selection: DesignCanvasRect,
  cards: { left: number; right: number },
  area: DesignPlacementArea,
): number {
  const left = cards.left && cards.left + CARD_GAP, right = cards.right && cards.right + CARD_GAP;
  if (left + frame.width + right > area.right - area.left)
    return cards.left ? designRoomForLayers(frame, selection, cards.left, area) : 0;
  const start = frame.x - left, end = frame.x + frame.width + right;
  if (start < area.left) return Math.round(area.left - start);
  return end > area.right ? Math.round(area.right - end) : 0;
}

/** How much of what is in view of a frame a card at its right end may cover. */
const COVERED_SHARE = 0.4;

const shared = (a: DesignCanvasRect, b: DesignCanvasRect): number => overlap(a, b)
  ? (Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * (Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  : 0;

const point = ({ x, y }: DesignCanvasRect) => ({ x, y });

/** The style card stands right of its frame, level with the selection. Without
 * that room it goes left of a narrow frame, or else to the right end of the
 * area; and only when it would then cover the selection or Layers, beside,
 * under or over the selection. */
export function placeDesignStyleCard(
  frame: DesignCanvasRect,
  selection: DesignCanvasRect,
  card: { width: number; height: number },
  area: DesignPlacementArea,
  layers: DesignCanvasRect | null = null,
): { x: number; y: number } {
  const lowest = Math.max(area.top, area.bottom - card.height), rightmost = Math.max(area.left, area.right - card.width);
  const at = (x: number, y: number): DesignCanvasRect => ({ ...card, x: Math.round(x), y: Math.round(y) });
  const level = Math.max(area.top, Math.min(selection.y, lowest));
  const beside = frame.x + frame.width + CARD_GAP, before = Math.min(frame.x - CARD_GAP - card.width, rightmost);
  let place = at(Math.max(area.left, Math.min(beside, rightmost)), level);
  if (beside > rightmost && !layers && before >= area.left) {
    const start = Math.max(frame.x, area.left), end = Math.min(frame.x + frame.width, area.right);
    if (end - place.x > COVERED_SHARE * (end - start)) return point(at(before, level));
  }
  if (layers && overlap(place, layers) && layers.x + layers.width + 8 <= rightmost) place = at(layers.x + layers.width + 8, level);
  const covers = (rect: DesignCanvasRect) => shared(rect, selection) + (layers ? shared(rect, layers) * 4 : 0);
  if (!covers(place)) return point(place);
  return point([
    at(selection.x - CARD_GAP - card.width, level),
    at(place.x, selection.y + selection.height + CARD_GAP),
    at(place.x, selection.y - CARD_GAP - card.height),
  ].find((candidate) => candidate.x >= area.left && candidate.y >= area.top && candidate.y <= lowest && !covers(candidate)) ??
    [place, at(place.x, area.top), at(place.x, lowest)].reduce((best, candidate) => covers(candidate) < covers(best) ? candidate : best));
}
