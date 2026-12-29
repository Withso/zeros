import type { DesignCanvasRect } from "./design-canvas-math";

export interface DesignPlacementArea { left: number; top: number; right: number; bottom: number }
interface Size { width: number; height: number }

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

/** `at`, or as near to it as all of it has room in the area. */
const inside = (at: { x: number; y: number }, { width, height }: Size, area: DesignPlacementArea) => ({
  x: Math.round(Math.max(area.left, Math.min(at.x, area.right - width))),
  y: Math.round(Math.max(area.top, Math.min(at.y, area.bottom - height))),
});

const overlap = (a: DesignCanvasRect, b: DesignCanvasRect): boolean => a.width > 0 && b.width > 0 &&
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;


/** The part of a selection the tools may stand on is this many times as large
 * as they are. */
const SMALL_SHARE = 10;

/** Where the tools stand by the selection alone: under or over what is in view
 * of it. Null while nothing is. */
function beside(selection: DesignCanvasRect, target: "frame" | "layer", tools: Size, area: DesignPlacementArea) {
  const left = Math.max(area.left, selection.x), right = Math.min(area.right, selection.x + selection.width);
  if (right < left || selection.y > area.bottom || selection.y + selection.height < area.top) return null;
  const frame = target === "frame", gap = frame ? FRAME_GAP : LAYER_GAP, centered = frame && right - left > tools.width;
  return { left, right, centered, x: centered ? (left + right - tools.width) / 2 : right - tools.width,
    under: selection.y + selection.height + gap, over: Math.floor(selection.y - (frame ? DESIGN_FRAME_NAME_LINE : gap)) - tools.height };
}

/** Where the tools of a selection stand, in the viewport's screen pixels: in
 * the middle under a frame, under the right end of a layer, or else above.
 * They stay clear of `marks`, the names and handles around them; without such
 * a place they move up into the selection, and only a selection too small for
 * them has them over a mark. `chrome` would cover them: it ends the area beside
 * or above itself. `stays` is the side they had before the canvas was moved:
 * they keep it, and rather stand in a large selection than on its other side.
 * Null while nothing of the selection is in view. */
export function placeDesignSelectionTools(
  selection: DesignCanvasRect,
  target: "frame" | "layer",
  tools: Size,
  area: DesignPlacementArea,
  chrome: readonly DesignCanvasRect[] = [],
  marks: readonly DesignCanvasRect[] = [],
  stays?: "under" | "over",
): { x: number; y: number } | null {
  const free = beside(selection, target, tools, area);
  if (!free) return null;
  const { left, right, centered, x } = free, selectionBottom = selection.y + selection.height;
  const at = (y: number, inside = 0): DesignCanvasRect => ({ ...tools,
    x: Math.round(Math.max(area.left, Math.min(x - inside, area.right - tools.width))), y: Math.round(y) });
  const inArea = (place: DesignCanvasRect) => place.y >= area.top && place.y + place.height <= area.bottom;

  const under = at(free.under), over = at(free.over), clear = (candidate: DesignCanvasRect) => inArea(candidate) && !marks.some((mark) => overlap(mark, candidate));
  const outside = (stays === "over" ? [over, under] : [under, over]).filter(inArea);
  const large = (right - left) * (Math.min(area.bottom, selectionBottom) - Math.max(area.top, selection.y)) >= tools.width * tools.height * SMALL_SHARE;
  const place = (stays === "under" && large && !clear(under) ? within() : null) ?? outside.find(clear) ?? within() ??
    outside[0] ?? at(area.bottom - tools.height);
  const covering = chrome.filter((rect) => overlap(rect, place));
  if (!covering.length) return { x: place.x, y: place.y };
  // A card beside the selection leaves room next to itself.
  const before = covering.filter((rect) => rect.x + rect.width <= selection.x), after = covering.filter((rect) => rect.x >= selection.x + selection.width);
  const between = { ...area,
    left: Math.max(area.left, ...before.map((rect) => rect.x + rect.width + MARK_GAP)),
    right: Math.min(area.right, ...after.map((rect) => rect.x - MARK_GAP)) };
  if (before.length + after.length === covering.length && between.right - between.left >= tools.width)
    return placeDesignSelectionTools(selection, target, tools, between, chrome, marks, stays);
  return placeDesignSelectionTools(selection, target, tools,
    { ...area, bottom: Math.min(...covering.map((rect) => rect.y)) - FRAME_GAP }, chrome, marks, stays);

  /** The lowest place in the selection that leaves its edges and marks free. */
  function within(): DesignCanvasRect | null {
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

/** Which side of the selection the tools are at. */
export const designToolsSide = (place: { y: number }, selection: DesignCanvasRect): "under" | "over" =>
  place.y < selection.y ? "over" : "under";

/** Where the tools go while the canvas is only moved from `before` to `now`:
 * along with the selection, up to the edges of the area. Null when it leaves
 * the view. */
export function moveDesignSelectionTools(
  place: { x: number; y: number },
  before: DesignCanvasRect,
  now: DesignCanvasRect,
  target: "frame" | "layer",
  tools: Size,
  area: DesignPlacementArea,
): { x: number; y: number } | null {
  const side = designToolsSide(place, before), from = beside(before, target, tools, area), to = beside(now, target, tools, area);
  if (!from || !to) return null;
  const start = inside({ x: from.x, y: from[side] }, tools, area), end = inside({ x: to.x, y: to[side] }, tools, area);
  return inside({ x: end.x + place.x - start.x, y: end.y + place.y - start.y }, tools, area);
}

/** `place` moved as little as the area asks for, or null where chrome covers
 * it: tools under the pointer stay there when the room around them changes. */
export function keepDesignSelectionTools(
  place: { x: number; y: number },
  tools: Size,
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
  card: Size,
  area: DesignPlacementArea,
): { x: number; y: number } {
  return inside({ x: frame.x - CARD_GAP - card.width, y: frame.y }, card, area);
}

/** Where a person put a card, from the side of the canvas it is nearer to: it
 * stays at that side when the canvas gets wider or narrower. */
export interface DesignCardSpot { readonly side: "left" | "right"; readonly x: number; readonly y: number }

export function designCardSpotAt(at: { x: number; y: number }, card: Size, area: DesignPlacementArea): DesignCardSpot {
  const { x, y } = inside(at, card, area), left = x - area.left, right = area.right - card.width - x;
  return right < left ? { side: "right", x: right, y: y - area.top } : { side: "left", x: left, y: y - area.top };
}

/** Back at its spot, or as near to it as the whole card has room. */
export const placeMovedDesignCard = (spot: DesignCardSpot, card: Size, area: DesignPlacementArea): { x: number; y: number } =>
  inside({ x: spot.side === "left" ? area.left + spot.x : area.right - card.width - spot.x, y: area.top + spot.y }, card, area);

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

type Point = { x: number; y: number };
const point = ({ x, y }: Point): Point => ({ x, y });

/** Room between Layers and the style card where they stand side by side. */
const BETWEEN_CARDS = 8;

/** What each of the two cards has of the area while both stand at a frame:
 * Layers keeps to the left of the style card, also where the frame is out of
 * view and both wait at one edge of the window. */
export function designAreaBesideCard(area: DesignPlacementArea, side: "left" | "right", width: number): DesignPlacementArea {
  const taken = Math.min(width + BETWEEN_CARDS, Math.max(0, area.right - area.left - width));
  return side === "left" ? { ...area, left: area.left + taken } : { ...area, right: area.right - taken };
}

/** `free` is where a card would be without the edges of the window, `makeshift`
 * says that it stands neither right nor left of what it belongs to. */
type StyleCardPlace = DesignCanvasRect & { free: Point; makeshift?: boolean };

/** Every place of a style card: at `home` it is right of its frame and level
 * with the selection. `others` are beside, under and over the selection, as far
 * as they fit, `last` the top and the bottom of the area. */
function styleCardPlaces(frame: DesignCanvasRect, selection: DesignCanvasRect, card: Size, area: DesignPlacementArea) {
  const at = (x: number, y: number, makeshift = false): StyleCardPlace => ({ ...card, ...inside({ x, y }, card, area), free: { x, y }, makeshift });
  const x = frame.x + frame.width + CARD_GAP, lowest = Math.max(area.top, area.bottom - card.height);
  const left = selection.x - CARD_GAP - card.width, under = selection.y + selection.height + CARD_GAP;
  const over = selection.y - (sameRect(frame, selection) ? DESIGN_FRAME_NAME_LINE : CARD_GAP) - card.height;
  return {
    at,
    home: at(x, selection.y),
    others: [...left >= area.left ? [at(left, selection.y)] : [], ...[under, over].filter((y) => y >= area.top && y <= lowest).map((y) => at(x, y, true))],
    last: [at(x, area.top, true), at(x, lowest, true)],
  };
}

/** How much a style card covers of what has to be seen. */
const covered = (card: DesignCanvasRect, selection: DesignCanvasRect, layers: DesignCanvasRect | null): number =>
  shared(card, selection) + (layers ? shared(card, layers) * 4 : 0);

/** The style card stands right of its frame, level with the selection. Without
 * that room it goes left of a narrow frame, or else to the right end of the
 * area; and only when it would then cover the selection or Layers, beside,
 * under or over the selection. */
function firstStyleCardPlace(frame: DesignCanvasRect, selection: DesignCanvasRect, card: Size, area: DesignPlacementArea, layers: DesignCanvasRect | null): StyleCardPlace {
  const { at, home, others, last } = styleCardPlaces(frame, selection, card, area), rightmost = Math.max(area.left, area.right - card.width);
  const before = Math.min(frame.x - CARD_GAP - card.width, rightmost);
  if (home.free.x > rightmost && !layers && before >= area.left) {
    const start = Math.max(frame.x, area.left), end = Math.min(frame.x + frame.width, area.right);
    if (end - home.x > COVERED_SHARE * (end - start)) return at(before, selection.y);
  }
  const afterLayers = layers ? layers.x + layers.width + BETWEEN_CARDS : 0;
  const place = layers && overlap(home, layers) && afterLayers <= rightmost ? at(afterLayers, selection.y) : home;
  const covers = (rect: DesignCanvasRect) => covered(rect, selection, layers);
  return [place, ...others].find((each) => !covers(each)) ?? [place, ...last].reduce((best, each) => covers(each) < covers(best) ? each : best);
}

export const placeDesignStyleCard = (frame: DesignCanvasRect, selection: DesignCanvasRect, card: Size, area: DesignPlacementArea,
  layers: DesignCanvasRect | null = null): Point => point(firstStyleCardPlace(frame, selection, card, area, layers));

const movedBy = (rect: DesignCanvasRect, by: Point): DesignCanvasRect => ({ ...rect, x: rect.x + by.x, y: rect.y + by.y });
const sameRect = (a: DesignCanvasRect, b: DesignCanvasRect): boolean =>
  (["x", "y", "width", "height"] as const).every((side) => Math.abs(a[side] - b[side]) < 1);

/** One style card at its frame. While the canvas is only moved it goes along,
 * up to the edges of the window. Afterwards it stays there, and gives way by
 * the shortest way only where it would cover what is selected. */
export class DesignStyleCardStand {
  private last: { frame: DesignCanvasRect; selection: DesignCanvasRect; free: Point; makeshift?: boolean; card: Size; area: DesignPlacementArea } | null = null;
  private moved = false;

  place(frame: DesignCanvasRect, selection: DesignCanvasRect, card: Size, area: DesignPlacementArea, layers: DesignCanvasRect | null = null): Point {
    const after = this.afterMove(frame, selection, card, area, layers);
    this.moved = after !== null;
    const { free, makeshift, ...place } = after ?? firstStyleCardPlace(frame, selection, card, area, layers);
    this.last = { frame, selection, free, makeshift, card, area };
    return point(place);
  }

  /** It got taller or shorter where it stands. */
  resize(card: Size): void { if (this.last) this.last = { ...this.last, card }; }

  /** Where it goes with the canvas, or null before it had a place. */
  move(by: Point): Point | null {
    const { last } = this;
    if (!last) return null;
    this.moved = true;
    const free = { x: last.free.x + by.x, y: last.free.y + by.y };
    this.last = { ...last, frame: movedBy(last.frame, by), selection: movedBy(last.selection, by), free };
    return inside(free, last.card, last.area);
  }

  /** Null when more than the canvas moved. */
  private afterMove(frame: DesignCanvasRect, selection: DesignCanvasRect, card: Size, area: DesignPlacementArea, layers: DesignCanvasRect | null): StyleCardPlace | null {
    const { last } = this;
    if (!last || !this.moved) return null;
    const by = { x: frame.x - last.frame.x, y: frame.y - last.frame.y }, free = { x: last.free.x + by.x, y: last.free.y + by.y };
    if (!sameRect(movedBy(last.frame, by), frame) || !sameRect(movedBy(last.selection, by), selection)) return null;
    const kept: StyleCardPlace = { ...card, ...inside(free, card, area), free, makeshift: last.makeshift };
    const start = Math.max(frame.x, area.left), end = Math.min(frame.x + frame.width, area.right);
    // Of a whole frame it may cover an edge.
    const clear = (rect: DesignCanvasRect) => !covered(rect, selection, layers) || sameRect(frame, selection) && !(layers && overlap(rect, layers)) &&
      Math.min(end, rect.x + rect.width) - Math.max(start, rect.x) <= COVERED_SHARE * (end - start);
    const { home, others } = styleCardPlaces(frame, selection, card, area);
    if (kept.makeshift && clear(home)) return home;
    if (clear(kept)) return kept;
    const way = (to: Point) => Math.hypot(to.x - kept.x, to.y - kept.y);
    return [home, ...others].filter(clear).sort((a, b) => way(a) - way(b))[0] ?? kept;
  }
}

/** Room between a card and the one that a row of it opens. */
const BESIDE_GAP = 8;
/** From the top of a card to the middle of its head. */
const HEAD_MIDDLE = 20;
/** How much of the selection a card level with its row may cover. */
const COVERED_BESIDE = 0.25;
/** How far up or down from its row it goes to cover nothing of it. */
const NEAR_ROW = 120;

/** The card that a row opens stands beside the card of that row, its head level
 * with the row: at `side`, or else at the other one, or under or over that card.
 * It covers none of the cards it came from while there is another place, and
 * leaves the selection free, which shows what is changed: all of it where a
 * little higher or lower is room for that, or else most of it. */
export function placeDesignBesideCard({ row, from, cards = [], others = [], selection, side, card, area }: {
  row: DesignCanvasRect;
  from: DesignCanvasRect;
  /** The cards that `from` itself came from. */
  cards?: readonly DesignCanvasRect[];
  /** What else stands around, such as Layers. */
  others?: readonly DesignCanvasRect[];
  selection: DesignCanvasRect | null;
  side: "left" | "right";
  card: { width: number; height: number };
  area: DesignPlacementArea;
}): { x: number; y: number } {
  const columnsOf = (rect: DesignCanvasRect) => {
    const left = rect.x - BESIDE_GAP - card.width, right = rect.x + rect.width + BESIDE_GAP;
    return side === "left" ? [left, right] : [right, left];
  };
  const level = row.y + row.height / 2 - HEAD_MIDDLE, near = columnsOf(from), far = columnsOf(designBoundsOf([from, ...cards]) ?? from);
  const free = selection ? [selection.y + selection.height + CARD_GAP, selection.y - CARD_GAP - card.height] : [];
  const places = [
    ...near.map((x) => ({ x, y: level })),
    { x: from.x, y: from.y + from.height + BESIDE_GAP },
    { x: from.x, y: from.y - BESIDE_GAP - card.height },
    ...far.map((x) => ({ x, y: level })),
    ...free.flatMap((y) => [...near, ...far].map((x) => ({ x, y }))),
  ].map((at) => ({ ...card, ...inside(at, card, area) }));
  const seen = selection && shared(selection, { x: area.left, y: area.top, width: area.right - area.left, height: area.bottom - area.top });
  const covers = (place: DesignCanvasRect) => {
    const share = selection && seen ? shared(place, selection) / seen : 0;
    const own = [from, ...cards].reduce((sum, rect) => sum + shared(place, rect), 0), other = others.reduce((sum, rect) => sum + shared(place, rect), 0);
    return (own * 8 + other) / (card.width * card.height) + (share > COVERED_BESIDE ? share : 0);
  };
  const best = places.reduce((one, place) => covers(place) < covers(one) ? place : one);
  if (!selection || !shared(best, selection)) return point(best);
  const away = (place: DesignCanvasRect) => Math.abs(place.y - best.y);
  const clear = free.map((y) => ({ ...card, ...inside({ x: best.x, y }, card, area) }))
    .filter((place) => away(place) <= NEAR_ROW && !shared(place, selection) && !covers(place));
  return point(clear.sort((a, b) => away(a) - away(b))[0] ?? best);
}

/** A place moved as little as the area asks for. */
export { inside as insideDesignArea };
