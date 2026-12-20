// Annotate regions: the pure geometry of a captured area of the page and of
// what the user draws on it. A region's box is kept in page document CSS px
// (it moves with the page); its marks are in the region's own CSS px, so they
// move with the region and line up with its screenshot at any pixel ratio.

import type { AnnotateRect } from "./annotate-model";

export type AnnotateTool = "pen" | "ellipse" | "rect" | "arrow";

export const ANNOTATE_TOOLS: readonly AnnotateTool[] = ["pen", "ellipse", "rect", "arrow"];

export type AnnotateMark =
  | { kind: "pen"; points: number[] }
  | { kind: "ellipse" | "rect"; x: number; y: number; width: number; height: number }
  | { kind: "arrow"; x1: number; y1: number; x2: number; y2: number };

export interface AnnotatePoint {
  x: number;
  y: number;
}

/** Stroke width of every mark, in region CSS px (A11: one red pen). */
export const ANNOTATE_MARK_WIDTH = 3;
/** Marks one region keeps; older ones stay when a new one would pass it. */
export const ANNOTATE_MARKS_MAX = 100;
/** Points one pen stroke keeps. */
export const ANNOTATE_PEN_POINTS_MAX = 2000;
/** A shape smaller than this on both sides is a slip, not a mark. */
const MARK_MIN = 3;
const ARROW_HEAD = 12;

/** The least-used colour, earliest first, so a region takes a colour no pick
 * or region in its note has while one is free. */
export function nextAnnotateColorIndex(used: readonly number[], count = 8): number {
  const counts = new Array<number>(count).fill(0);
  for (const value of used) {
    if (Number.isInteger(value)) counts[((value % count) + count) % count] += 1;
  }
  let best = 0;
  for (let index = 1; index < count; index += 1) {
    if (counts[index] < counts[best]) best = index;
  }
  return best;
}

export function regionDocumentRect(
  viewportRect: AnnotateRect,
  scroll: AnnotatePoint,
): AnnotateRect {
  return { ...viewportRect, x: viewportRect.x + scroll.x, y: viewportRect.y + scroll.y };
}

export function regionViewportRect(
  documentRect: AnnotateRect,
  scroll: AnnotatePoint,
): AnnotateRect {
  return { ...documentRect, x: documentRect.x - scroll.x, y: documentRect.y - scroll.y };
}

/** A moved region stops at the visible edge of the page. */
export function clampRegionToViewport(
  rect: AnnotateRect,
  viewport: { width: number; height: number },
): AnnotateRect {
  const width = Math.min(rect.width, Math.max(0, viewport.width));
  const height = Math.min(rect.height, Math.max(0, viewport.height));
  return {
    x: Math.min(Math.max(0, rect.x), Math.max(0, viewport.width - width)),
    y: Math.min(Math.max(0, rect.y), Math.max(0, viewport.height - height)),
    width,
    height,
  };
}

/** The part of `rect` inside the viewport, or null when none is. */
export function intersectViewport(
  rect: AnnotateRect,
  viewport: { width: number; height: number },
): AnnotateRect | null {
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  return right - left >= 1 && bottom - top >= 1
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : null;
}

/** Marks are kept inside their region. */
export function clampPoint(point: AnnotatePoint, size: { width: number; height: number }): AnnotatePoint {
  return {
    x: Math.min(Math.max(0, point.x), size.width),
    y: Math.min(Math.max(0, point.y), size.height),
  };
}

const round = (value: number) => Math.round(value * 10) / 10;

/** Add a pen point when it moved far enough to matter, within the bound. */
export function appendPenPoint(points: readonly number[], point: AnnotatePoint): number[] {
  const count = points.length / 2;
  if (count >= ANNOTATE_PEN_POINTS_MAX) return points as number[];
  if (count > 0) {
    const dx = point.x - points[points.length - 2];
    const dy = point.y - points[points.length - 1];
    if (dx * dx + dy * dy < 2.25) return points as number[];
  }
  return [...points, round(point.x), round(point.y)];
}

/** The mark a press-drag-release makes with a tool, or null for a slip.
 * ⇧ keeps an ellipse a circle and a rectangle a square. */
export function shapeMark(
  tool: Exclude<AnnotateTool, "pen">,
  start: AnnotatePoint,
  end: AnnotatePoint,
  square: boolean,
): AnnotateMark | null {
  if (tool === "arrow") {
    const dx = end.x - start.x;
    const dy = end.y - start.y;
    if (Math.hypot(dx, dy) < MARK_MIN * 2) return null;
    return { kind: "arrow", x1: round(start.x), y1: round(start.y), x2: round(end.x), y2: round(end.y) };
  }
  let width = end.x - start.x;
  let height = end.y - start.y;
  if (square) {
    const side = Math.max(Math.abs(width), Math.abs(height));
    width = Math.sign(width || 1) * side;
    height = Math.sign(height || 1) * side;
  }
  const x = Math.min(start.x, start.x + width);
  const y = Math.min(start.y, start.y + height);
  if (Math.abs(width) < MARK_MIN && Math.abs(height) < MARK_MIN) return null;
  return {
    kind: tool,
    x: round(x),
    y: round(y),
    width: round(Math.abs(width)),
    height: round(Math.abs(height)),
  };
}

export function penMark(points: readonly number[]): AnnotateMark | null {
  if (points.length < 4) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i]);
    maxX = Math.max(maxX, points[i]);
    minY = Math.min(minY, points[i + 1]);
    maxY = Math.max(maxY, points[i + 1]);
  }
  if (maxX - minX < MARK_MIN && maxY - minY < MARK_MIN) return null;
  return { kind: "pen", points: [...points] };
}

/** SVG path data for a mark, shared by the page overlay, the thumbnails and
 * the composited image (Path2D), so all three draw the same lines. */
export function markPath(mark: AnnotateMark): string {
  switch (mark.kind) {
    case "pen": {
      const parts: string[] = [];
      for (let i = 0; i + 1 < mark.points.length; i += 2) {
        parts.push(`${i === 0 ? "M" : "L"}${mark.points[i]} ${mark.points[i + 1]}`);
      }
      return parts.join(" ");
    }
    case "rect":
      return `M${mark.x} ${mark.y} H${mark.x + mark.width} V${mark.y + mark.height} H${mark.x} Z`;
    case "ellipse": {
      const rx = mark.width / 2;
      const ry = mark.height / 2;
      const cy = mark.y + ry;
      return (
        `M${mark.x} ${cy} A${rx} ${ry} 0 1 0 ${mark.x + mark.width} ${cy} ` +
        `A${rx} ${ry} 0 1 0 ${mark.x} ${cy} Z`
      );
    }
    case "arrow": {
      const angle = Math.atan2(mark.y2 - mark.y1, mark.x2 - mark.x1);
      const spread = Math.PI / 7;
      const ax = round(mark.x2 - ARROW_HEAD * Math.cos(angle - spread));
      const ay = round(mark.y2 - ARROW_HEAD * Math.sin(angle - spread));
      const bx = round(mark.x2 - ARROW_HEAD * Math.cos(angle + spread));
      const by = round(mark.y2 - ARROW_HEAD * Math.sin(angle + spread));
      return `M${mark.x1} ${mark.y1} L${mark.x2} ${mark.y2} M${ax} ${ay} L${mark.x2} ${mark.y2} L${bx} ${by}`;
    }
  }
}

/** Where region CSS px land on a screenshot of `box` (the part of the region
 * that was on screen, in region px) that is `image` device px wide and high. */
export function snapshotTransform(
  box: AnnotateRect,
  image: { width: number; height: number },
): { scaleX: number; scaleY: number; offsetX: number; offsetY: number } | null {
  if (!(box.width > 0) || !(box.height > 0) || !(image.width > 0) || !(image.height > 0)) {
    return null;
  }
  const scaleX = image.width / box.width;
  const scaleY = image.height / box.height;
  return { scaleX, scaleY, offsetX: -box.x * scaleX, offsetY: -box.y * scaleY };
}

/** A value that changes many times a second (page scroll, a drag's box),
 * read with useSyncExternalStore by the one layer that draws it, so the
 * Browser tab around it does not re-render each frame. */
export interface AnnotateValueStore<T> {
  get: () => T;
  set: (value: T) => void;
  subscribe: (listener: () => void) => () => void;
}

export function createAnnotateValueStore<T>(initial: T): AnnotateValueStore<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (next) => {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
