import { designResizeCursor } from "./design-canvas-cursors";
import { clampDesignZoom } from "./state/design-workspace-ui";
import { DESIGN_PREVIEW_LEVELS } from "./state/design-frame-previews";

export interface DesignViewport {
  zoom: number;
  panX: number;
  panY: number;
}

export interface DesignViewportSize {
  width: number;
  height: number;
}

export interface DesignCanvasRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Check the unsnapped pointer geometry before a snap or Fixed sizing converts
 * a return to the starting box into a source edit. Ignore arithmetic residue. */
export function designGestureRectUnchanged(
  start: Readonly<DesignCanvasRect>,
  latest: Readonly<DesignCanvasRect>,
): boolean {
  return (
    Math.abs(latest.x - start.x) < 0.000001 &&
    Math.abs(latest.y - start.y) < 0.000001 &&
    Math.abs(latest.width - start.width) < 0.000001 &&
    Math.abs(latest.height - start.height) < 0.000001
  );
}

/** Viewport edges covered by floating chrome — the directory toolbar, the
 * Layers + Inspector panel and the bottom tools. Fitting, revealing and centring aim for the part of
 * the canvas a person can actually see; pointer-to-world conversion and
 * authored geometry keep using the full viewport. */
export interface DesignViewportInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export const DESIGN_VIEWPORT_NO_INSETS: Readonly<DesignViewportInsets> =
  Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

/** A covered axis narrower than this falls back to the whole viewport, so a
 * narrow window never fits content into a sliver beside its panel. */
const DESIGN_MIN_SAFE_VIEWPORT_SIZE = 160;

function safeInset(value: number, size: number): number {
  return Number.isFinite(value) ? Math.min(size, Math.max(0, value)) : 0;
}

/** The visible canvas rectangle, in viewport-local screen pixels. */
export function designSafeViewportRect(
  viewport: DesignViewportSize,
  insets: Readonly<DesignViewportInsets> = DESIGN_VIEWPORT_NO_INSETS,
): DesignCanvasRect {
  const left = safeInset(insets.left, viewport.width);
  const right = safeInset(insets.right, viewport.width);
  const top = safeInset(insets.top, viewport.height);
  const bottom = safeInset(insets.bottom, viewport.height);
  const width = viewport.width - left - right;
  const height = viewport.height - top - bottom;
  const minimumWidth = Math.min(DESIGN_MIN_SAFE_VIEWPORT_SIZE, viewport.width);
  const minimumHeight = Math.min(
    DESIGN_MIN_SAFE_VIEWPORT_SIZE,
    viewport.height,
  );
  const fitsX = width >= minimumWidth;
  const fitsY = height >= minimumHeight;
  return {
    x: fitsX ? left : 0,
    y: fitsY ? top : 0,
    width: fitsX ? width : viewport.width,
    height: fitsY ? height : viewport.height,
  };
}

export interface DesignCanvasFrameRect extends DesignCanvasRect {
  file: string;
}

export interface DesignHighResolutionViewportTile {
  /** Frame-local logical region covered by the resolution-matched tile. */
  crop: DesignCanvasRect;
  /** Requested intrinsic bitmap size. Runtime limits may reduce this safely. */
  outputWidth: number;
  outputHeight: number;
}

/** Rebase a potentially enormous transformed frame into the small logical
 * region that is actually visible. Chromium cannot allocate a compositor
 * surface hundreds of thousands of pixels wide at 25,600% zoom; a bounded
 * viewport tile lets the runtime rerasterize HTML, text, SVG, and CSS directly
 * at the final device resolution instead of magnifying cached frame pixels. */
export function designHighResolutionViewportTile(input: {
  frame: DesignCanvasRect;
  view: DesignViewport;
  viewport: DesignViewportSize;
  devicePixelRatio: number;
  overscan?: number;
}): DesignHighResolutionViewportTile | null {
  const { frame, view, viewport } = input;
  if (
    !Number.isFinite(view.zoom) ||
    view.zoom <= 0 ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    viewport.width <= 0 ||
    viewport.height <= 0 ||
    !Number.isFinite(frame.x) ||
    !Number.isFinite(frame.y) ||
    !Number.isFinite(frame.width) ||
    !Number.isFinite(frame.height) ||
    frame.width <= 0 ||
    frame.height <= 0
  ) {
    return null;
  }
  const overscan = Math.max(
    0,
    Number.isFinite(input.overscan ?? 0) ? (input.overscan ?? 0) : 0,
  );
  // A 1:1 screenshot exposes canvas/foreignObject raster edges even on a 1x
  // monitor. Request a 2x backing tile on every display; the runtime's strict
  // dimension and pixel budgets remain the final memory guard.
  const pixelRatio = 2;
  const screenLeft = view.panX + frame.x * view.zoom;
  const screenTop = view.panY + frame.y * view.zoom;
  const screenRight = screenLeft + frame.width * view.zoom;
  const screenBottom = screenTop + frame.height * view.zoom;
  const tileLeft = Math.max(-overscan, screenLeft);
  const tileTop = Math.max(-overscan, screenTop);
  const tileRight = Math.min(viewport.width + overscan, screenRight);
  const tileBottom = Math.min(viewport.height + overscan, screenBottom);
  if (tileRight <= tileLeft || tileBottom <= tileTop) return null;

  const crop = {
    x: (tileLeft - screenLeft) / view.zoom,
    y: (tileTop - screenTop) / view.zoom,
    width: (tileRight - tileLeft) / view.zoom,
    height: (tileBottom - tileTop) / view.zoom,
  };
  return {
    crop,
    outputWidth: Math.max(1, Math.ceil((tileRight - tileLeft) * pixelRatio)),
    outputHeight: Math.max(1, Math.ceil((tileBottom - tileTop) * pixelRatio)),
  };
}

export interface DesignSnapResult {
  rect: DesignCanvasRect;
  guides: { x?: number; y?: number };
}

/** Convert a client point into the unscaled canvas world. Pointer tools use
 * this single inverse transform so pan/zoom cannot skew creation geometry. */
export function designCanvasPointFromClient(
  client: { x: number; y: number },
  viewportBounds: { left: number; top: number },
  viewport: DesignViewport,
): { x: number; y: number } {
  const zoom =
    Number.isFinite(viewport.zoom) && viewport.zoom > 0 ? viewport.zoom : 1;
  return {
    x: (client.x - viewportBounds.left - viewport.panX) / zoom,
    y: (client.y - viewportBounds.top - viewport.panY) / zoom,
  };
}

/** Normalize either drag direction into one exact positive-size canvas box. */
/** A drag rectangle from its first corner. `maxSize` stops each axis at that
 * extent from the first corner, so a drawn frame never outgrows storage. */
/** A drawn rectangle lands on whole canvas pixels, like a moved frame. Its
 * edges round, so the far edge stays within half a pixel of the pointer. */
export function designWholeCanvasRect(rect: DesignCanvasRect): DesignCanvasRect {
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  return {
    x,
    y,
    width: Math.max(1, Math.round(rect.x + rect.width) - x),
    height: Math.max(1, Math.round(rect.y + rect.height) - y),
  };
}

export function designCanvasRectFromPoints(
  start: { x: number; y: number },
  end: { x: number; y: number },
  maxSize = Number.POSITIVE_INFINITY,
): DesignCanvasRect {
  const reach = (from: number, to: number) =>
    Math.max(from - maxSize, Math.min(from + maxSize, to));
  const x = reach(start.x, end.x);
  const y = reach(start.y, end.y);
  return {
    x: Math.min(start.x, x),
    y: Math.min(start.y, y),
    width: Math.abs(x - start.x),
    height: Math.abs(y - start.y),
  };
}

export interface DesignSpacingMeasurement {
  side: "left" | "right" | "top" | "bottom";
  axis: "horizontal" | "vertical";
  x: number;
  y: number;
  length: number;
  distance: number;
}

/** Dashed projection drawn along the measured target's edge so a measurement
 * line that leaves the target's span still visibly terminates on it. */
export interface DesignMeasureExtension {
  axis: "horizontal" | "vertical";
  x: number;
  y: number;
  length: number;
}

export interface DesignMeasureSpacing {
  lines: DesignSpacingMeasurement[];
  extensions: DesignMeasureExtension[];
}

export type DesignSelectionClickIntent =
  | "primary"
  | "toggle"
  | "deepest"
  | "descend";

/** Resolve the release of a selected-layer pointer press after it proved to
 * be a click, not a drag. This delayed decision is what lets a selected group
 * move as one without sacrificing modifier-based nested selection. */
export function designSelectionClickIntent(input: {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  detail: number;
}): DesignSelectionClickIntent {
  if (input.shiftKey) return "toggle";
  if (input.metaKey || input.ctrlKey) return "deepest";
  if (input.detail > 1) return "descend";
  return "primary";
}

/** Convert an outer-box drag delta back into the computed CSS width/height.
 * Browsers report content-box dimensions for `box-sizing: content-box`; using
 * the outer DOMRect as the CSS value would therefore grow padded nodes twice. */
export function designCssSizeAfterResize(
  computedSize: string | undefined,
  startOuterSize: number,
  resizedOuterSize: number,
): number {
  const match = /^(-?\d+(?:\.\d+)?)px$/i.exec(computedSize?.trim() ?? "");
  const base = match?.[1] ? Number(match[1]) : startOuterSize;
  return Math.max(0, base + resizedOuterSize - startOuterSize);
}

/** Snap moving edges/centers to the nearest peer axis within a world-space
 * threshold. X and Y resolve independently, matching design-tool smart guides. */
export function snapDesignRect(
  moving: DesignCanvasRect,
  peers: readonly DesignCanvasRect[],
  threshold: number,
): DesignSnapResult {
  const movingX = [
    moving.x,
    moving.x + moving.width / 2,
    moving.x + moving.width,
  ];
  const movingY = [
    moving.y,
    moving.y + moving.height / 2,
    moving.y + moving.height,
  ];
  let bestX: { delta: number; guide: number } | null = null;
  let bestY: { delta: number; guide: number } | null = null;
  for (const peer of peers) {
    const peerX = [peer.x, peer.x + peer.width / 2, peer.x + peer.width];
    const peerY = [peer.y, peer.y + peer.height / 2, peer.y + peer.height];
    for (const source of movingX) {
      for (const target of peerX) {
        const delta = target - source;
        if (
          Math.abs(delta) <= threshold &&
          (!bestX || Math.abs(delta) < Math.abs(bestX.delta))
        ) {
          bestX = { delta, guide: target };
        }
      }
    }
    for (const source of movingY) {
      for (const target of peerY) {
        const delta = target - source;
        if (
          Math.abs(delta) <= threshold &&
          (!bestY || Math.abs(delta) < Math.abs(bestY.delta))
        ) {
          bestY = { delta, guide: target };
        }
      }
    }
  }
  return {
    rect: {
      ...moving,
      x: moving.x + (bestX?.delta ?? 0),
      y: moving.y + (bestY?.delta ?? 0),
    },
    guides: {
      ...(bestX ? { x: bestX.guide } : {}),
      ...(bestY ? { y: bestY.guide } : {}),
    },
  };
}

export type DesignResizeHandle =
  | "n"
  | "ne"
  | "e"
  | "se"
  | "s"
  | "sw"
  | "w"
  | "nw";

export interface DesignAuthoredAxis {
  /** The integer CSS offset to author, and the integer CSS size. */
  offset: number;
  size: number;
  /** What those integers move, relative to where the gesture started. Painting
   * these instead of the pointer's own fractional travel is what keeps the
   * overlay on the same pixel as the element. */
  offsetTravel: number;
  sizeTravel: number;
}

/** Quantize one axis of a resize to the whole pixels it will actually author.
 *
 * A gesture writes integer CSS pixels, so a fractional layout base leaves two
 * independent rounding residues — one in the offset, one in the size — and their
 * difference is the edge the user is holding. Rounding them separately makes
 * that edge oscillate a whole pixel twice per pixel of travel: the shake.
 *
 * Quantizing the two EDGES instead keeps every edge monotone in its own travel,
 * so an edge the pointer is not moving does not move at all. When the gesture
 * does not author the offset (a plain east/south drag) the start edge is not
 * ours to touch, and only the size is quantized. */
export function designAuthoredResizeAxis(input: {
  /** Authored CSS offset (`left`/`top`) at gesture start. */
  offset: number;
  /** Authored CSS size (`width`/`height`) at gesture start. */
  size: number;
  /** Travel of the start and end edges in authored CSS units. */
  startTravel: number;
  endTravel: number;
  /** False for handles that keep the start edge where the document put it. */
  authorsOffset: boolean;
  /** False for a move, which carries its size along untouched. */
  authorsSize?: boolean;
  minimum?: number;
}): DesignAuthoredAxis {
  const minimum = input.minimum ?? 1;
  const offset = input.authorsOffset
    ? Math.round(input.offset + input.startTravel)
    : input.offset;
  const offsetTravel = offset - input.offset;
  if (input.authorsSize === false) {
    return { offset, size: input.size, offsetTravel, sizeTravel: 0 };
  }
  const size = input.authorsOffset
    ? Math.max(
        minimum,
        Math.round(input.offset + input.size + input.endTravel) - offset,
      )
    : Math.max(
        minimum,
        Math.round(input.size + input.endTravel - input.startTravel),
      );
  return { offset, size, offsetTravel, sizeTravel: size - input.size };
}

/** Resize handles author only the CSS dimensions they actually control.
 * Keeping the untouched axis authored as-is is especially important for text:
 * a horizontal resize must allow auto-height reflow instead of freezing and
 * clipping the old line box. */
/** A resize handle without the axes a control drives: "se" with a bound
 * width is "s"; null when nothing is left to resize. */
export function designUnboundResizeHandle(handle: DesignResizeHandle, bound: { width: boolean; height: boolean }): DesignResizeHandle | null {
  const kept = handle.split("").filter((edge) => !((edge === "e" || edge === "w") && bound.width) && !((edge === "n" || edge === "s") && bound.height)).join("");
  return kept ? (kept as DesignResizeHandle) : null;
}

export function designResizeStyleAxes(handle: DesignResizeHandle): {
  width: boolean;
  height: boolean;
} {
  return {
    width: handle.includes("e") || handle.includes("w"),
    height: handle.includes("n") || handle.includes("s"),
  };
}

interface DesignResizeLimits {
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
}

interface DesignResizeOptions extends DesignResizeLimits {
  keepAspect?: boolean;
  fromCenter?: boolean;
}

/** Keep a resized rectangle within size limits. The dragged edge absorbs the
 * clamp, so the anchored edge (or the center, from-center) stays put. */
export function clampDesignResizeRect(
  rect: DesignCanvasRect,
  handle: DesignResizeHandle,
  options: DesignResizeLimits & { fromCenter?: boolean } = {},
): DesignCanvasRect {
  const axis = (
    start: number,
    size: number,
    min: number,
    max: number,
    before: boolean,
    after: boolean,
  ): [number, number] => {
    const bounded = Math.min(Math.max(size, min), Math.max(min, max));
    if (bounded === size) return [start, size];
    if (options.fromCenter || before === after)
      return [start + (size - bounded) / 2, bounded];
    return before ? [start + size - bounded, bounded] : [start, bounded];
  };
  const [x, width] = axis(
    rect.x,
    rect.width,
    Math.max(1, options.minWidth ?? 1),
    options.maxWidth ?? Number.POSITIVE_INFINITY,
    handle.includes("w"),
    handle.includes("e"),
  );
  const [y, height] = axis(
    rect.y,
    rect.height,
    Math.max(1, options.minHeight ?? 1),
    options.maxHeight ?? Number.POSITIVE_INFINITY,
    handle.includes("n"),
    handle.includes("s"),
  );
  return { x, y, width, height };
}

/** Keep a frame's origin within ±`limit` canvas px. Past the negative limit
 * the far (right/bottom) edge stays put and the size absorbs the difference;
 * past the positive limit the origin stops and the size is kept. */
export function clampDesignRectPosition(
  rect: DesignCanvasRect,
  limit: number,
): DesignCanvasRect {
  const axis = (start: number, size: number): [number, number] =>
    start < -limit
      ? [-limit, Math.max(1, size - (-limit - start))]
      : start > limit
        ? [limit, size]
        : [start, size];
  const [x, width] = axis(rect.x, rect.width);
  const [y, height] = axis(rect.y, rect.height);
  return x === rect.x &&
    y === rect.y &&
    width === rect.width &&
    height === rect.height
    ? rect
    : { x, y, width, height };
}

/** Pure direct-manipulation geometry shared by frame and element handles.
 * Shift preserves the authored aspect ratio; Alt/Option keeps the center
 * stationary. The dragged edge owns minimum-size clamping, so the opposite
 * anchor never jumps when a pointer crosses it. */
export function resizeDesignRect(
  start: DesignCanvasRect,
  deltaX: number,
  deltaY: number,
  handle: DesignResizeHandle,
  options: DesignResizeOptions = {},
): DesignCanvasRect {
  const minWidth = Math.max(1, options.minWidth ?? 1);
  const minHeight = Math.max(1, options.minHeight ?? 1);
  const west = handle.includes("w");
  const east = handle.includes("e");
  const north = handle.includes("n");
  const south = handle.includes("s");
  let left = start.x;
  let right = start.x + start.width;
  let top = start.y;
  let bottom = start.y + start.height;

  if (west) left += deltaX;
  if (east) right += deltaX;
  if (north) top += deltaY;
  if (south) bottom += deltaY;
  if (options.fromCenter) {
    if (west) right -= deltaX;
    if (east) left -= deltaX;
    if (north) bottom -= deltaY;
    if (south) top -= deltaY;
  }

  if (options.keepAspect && start.width > 0 && start.height > 0) {
    const ratio = start.width / start.height;
    const candidateWidth = Math.max(minWidth, right - left);
    const candidateHeight = Math.max(minHeight, bottom - top);
    const widthChange = Math.abs(candidateWidth / start.width - 1);
    const heightChange = Math.abs(candidateHeight / start.height - 1);
    let width = candidateWidth;
    let height = candidateHeight;
    if ((west || east) && ((!north && !south) || widthChange >= heightChange)) {
      height = width / ratio;
    } else {
      width = height * ratio;
    }
    const maximumScale = Math.min(
      1,
      (options.maxWidth ?? Number.POSITIVE_INFINITY) / width,
      (options.maxHeight ?? Number.POSITIVE_INFINITY) / height,
    );
    width *= maximumScale;
    height *= maximumScale;
    const minimumScale = Math.max(1, minWidth / width, minHeight / height);
    width *= minimumScale;
    height *= minimumScale;

    const centerX = start.x + start.width / 2;
    const centerY = start.y + start.height / 2;
    if (options.fromCenter || (!west && !east)) {
      left = centerX - width / 2;
      right = centerX + width / 2;
    } else if (west) {
      left = right - width;
    } else {
      right = left + width;
    }
    if (options.fromCenter || (!north && !south)) {
      top = centerY - height / 2;
      bottom = centerY + height / 2;
    } else if (north) {
      top = bottom - height;
    } else {
      bottom = top + height;
    }
  }

  if (right - left < minWidth) {
    if (options.fromCenter) {
      const center = start.x + start.width / 2;
      left = center - minWidth / 2;
      right = center + minWidth / 2;
    } else if (west && !east) left = right - minWidth;
    else if (east && !west) right = left + minWidth;
    else {
      const center = (left + right) / 2;
      left = center - minWidth / 2;
      right = center + minWidth / 2;
    }
  }
  if (bottom - top < minHeight) {
    if (options.fromCenter) {
      const center = start.y + start.height / 2;
      top = center - minHeight / 2;
      bottom = center + minHeight / 2;
    } else if (north && !south) top = bottom - minHeight;
    else if (south && !north) bottom = top + minHeight;
    else {
      const center = (top + bottom) / 2;
      top = center - minHeight / 2;
      bottom = center + minHeight / 2;
    }
  }

  return clampDesignResizeRect(
    { x: left, y: top, width: right - left, height: bottom - top },
    handle,
    {
      maxWidth: options.maxWidth,
      maxHeight: options.maxHeight,
      fromCenter: options.fromCenter,
    },
  );
}

/** Project one child rectangle from an original multi-selection box into its
 * resized box. Positions and dimensions use the same independent axis scales
 * as design-tool group resizing; degenerate source axes translate without
 * producing infinities. */
export function resizeDesignRectWithinBounds(
  rect: DesignCanvasRect,
  sourceBounds: DesignCanvasRect,
  resizedBounds: DesignCanvasRect,
): DesignCanvasRect {
  const scaleX =
    sourceBounds.width > 0 ? resizedBounds.width / sourceBounds.width : 1;
  const scaleY =
    sourceBounds.height > 0 ? resizedBounds.height / sourceBounds.height : 1;
  return {
    x: resizedBounds.x + (rect.x - sourceBounds.x) * scaleX,
    y: resizedBounds.y + (rect.y - sourceBounds.y) * scaleY,
    width: Math.max(1, rect.width * scaleX),
    height: Math.max(1, rect.height * scaleY),
  };
}

/** Snap only the actively dragged resize edges. Unlike move snapping, the
 * opposite edge remains the anchor and the size absorbs the guide delta. */
export function snapDesignResizeRect(
  resized: DesignCanvasRect,
  handle: DesignResizeHandle,
  peers: readonly DesignCanvasRect[],
  threshold: number,
): DesignSnapResult {
  const peerX = peers.flatMap((peer) => [
    peer.x,
    peer.x + peer.width / 2,
    peer.x + peer.width,
  ]);
  const peerY = peers.flatMap((peer) => [
    peer.y,
    peer.y + peer.height / 2,
    peer.y + peer.height,
  ]);
  const nearest = (source: number, targets: readonly number[]) => {
    let best: { delta: number; guide: number } | null = null;
    for (const target of targets) {
      const delta = target - source;
      if (
        Math.abs(delta) <= threshold &&
        (!best || Math.abs(delta) < Math.abs(best.delta))
      ) {
        best = { delta, guide: target };
      }
    }
    return best;
  };

  const west = handle.includes("w");
  const east = handle.includes("e");
  const north = handle.includes("n");
  const south = handle.includes("s");
  const xSnap = west
    ? nearest(resized.x, peerX)
    : east
      ? nearest(resized.x + resized.width, peerX)
      : null;
  const ySnap = north
    ? nearest(resized.y, peerY)
    : south
      ? nearest(resized.y + resized.height, peerY)
      : null;
  let { x, y, width, height } = resized;
  if (xSnap) {
    if (west) {
      x += xSnap.delta;
      width -= xSnap.delta;
    } else {
      width += xSnap.delta;
    }
  }
  if (ySnap) {
    if (north) {
      y += ySnap.delta;
      height -= ySnap.delta;
    } else {
      height += ySnap.delta;
    }
  }
  return {
    rect: { x, y, width: Math.max(1, width), height: Math.max(1, height) },
    guides: {
      ...(xSnap ? { x: xSnap.guide } : {}),
      ...(ySnap ? { y: ySnap.guide } : {}),
    },
  };
}

const MEASURE_EPSILON = 0.5;

/** Option/Alt distance feedback between the selection and one measured target
 * (the hovered node, or the selection's parent when nothing is hovered), in
 * frame-local coordinates. When one box contains the other, all four inset
 * distances are measured on the inner box's center axes; otherwise each axis
 * reports either the gap between facing edges or, when the boxes overlap on
 * that axis, both same-side edge deltas. Lines that would leave the target's
 * span get a dashed extension along the target edge they terminate on. */
export function designMeasureSpacing(
  selected: DesignCanvasRect,
  target: DesignCanvasRect,
): DesignMeasureSpacing {
  const sel = {
    left: selected.x,
    top: selected.y,
    right: selected.x + selected.width,
    bottom: selected.y + selected.height,
    centerX: selected.x + selected.width / 2,
    centerY: selected.y + selected.height / 2,
  };
  const tgt = {
    left: target.x,
    top: target.y,
    right: target.x + target.width,
    bottom: target.y + target.height,
  };
  const lines: DesignSpacingMeasurement[] = [];
  const extensions: DesignMeasureExtension[] = [];
  const line = (
    side: DesignSpacingMeasurement["side"],
    axis: DesignSpacingMeasurement["axis"],
    x: number,
    y: number,
    length: number,
  ) => {
    if (!Number.isFinite(length) || length < MEASURE_EPSILON) return;
    lines.push({ side, axis, x, y, length, distance: length });
  };
  /** Dashed reach along the target edge when the measurement line's cross
   * coordinate exits the target's span on that axis. */
  const extend = (
    axis: DesignMeasureExtension["axis"],
    edge: number,
    cross: number,
    spanStart: number,
    spanEnd: number,
  ) => {
    const from = cross < spanStart ? cross : cross > spanEnd ? spanEnd : null;
    const length =
      cross < spanStart
        ? spanStart - cross
        : cross > spanEnd
          ? cross - spanEnd
          : 0;
    if (from === null || length < MEASURE_EPSILON) return;
    extensions.push(
      axis === "vertical"
        ? { axis, x: edge, y: from, length }
        : { axis, x: from, y: edge, length },
    );
  };

  const contains = (outer: typeof tgt, inner: typeof tgt): boolean =>
    outer.left <= inner.left + MEASURE_EPSILON &&
    outer.top <= inner.top + MEASURE_EPSILON &&
    outer.right >= inner.right - MEASURE_EPSILON &&
    outer.bottom >= inner.bottom - MEASURE_EPSILON;

  const selBox = {
    left: sel.left,
    top: sel.top,
    right: sel.right,
    bottom: sel.bottom,
  };
  if (contains(tgt, selBox) || contains(selBox, tgt)) {
    const inner = contains(tgt, selBox) ? selBox : tgt;
    const outer = contains(tgt, selBox) ? tgt : selBox;
    const centerX = (inner.left + inner.right) / 2;
    const centerY = (inner.top + inner.bottom) / 2;
    line("left", "horizontal", outer.left, centerY, inner.left - outer.left);
    line(
      "right",
      "horizontal",
      inner.right,
      centerY,
      outer.right - inner.right,
    );
    line("top", "vertical", centerX, outer.top, inner.top - outer.top);
    line(
      "bottom",
      "vertical",
      centerX,
      inner.bottom,
      outer.bottom - inner.bottom,
    );
    return { lines, extensions };
  }

  if (tgt.left >= sel.right) {
    line("right", "horizontal", sel.right, sel.centerY, tgt.left - sel.right);
    extend("vertical", tgt.left, sel.centerY, tgt.top, tgt.bottom);
  } else if (tgt.right <= sel.left) {
    line("left", "horizontal", tgt.right, sel.centerY, sel.left - tgt.right);
    extend("vertical", tgt.right, sel.centerY, tgt.top, tgt.bottom);
  } else {
    line(
      "left",
      "horizontal",
      Math.min(sel.left, tgt.left),
      sel.centerY,
      Math.abs(sel.left - tgt.left),
    );
    extend("vertical", tgt.left, sel.centerY, tgt.top, tgt.bottom);
    line(
      "right",
      "horizontal",
      Math.min(sel.right, tgt.right),
      sel.centerY,
      Math.abs(sel.right - tgt.right),
    );
    extend("vertical", tgt.right, sel.centerY, tgt.top, tgt.bottom);
  }

  if (tgt.top >= sel.bottom) {
    line("bottom", "vertical", sel.centerX, sel.bottom, tgt.top - sel.bottom);
    extend("horizontal", tgt.top, sel.centerX, tgt.left, tgt.right);
  } else if (tgt.bottom <= sel.top) {
    line("top", "vertical", sel.centerX, tgt.bottom, sel.top - tgt.bottom);
    extend("horizontal", tgt.bottom, sel.centerX, tgt.left, tgt.right);
  } else {
    line(
      "top",
      "vertical",
      sel.centerX,
      Math.min(sel.top, tgt.top),
      Math.abs(sel.top - tgt.top),
    );
    extend("horizontal", tgt.top, sel.centerX, tgt.left, tgt.right);
    line(
      "bottom",
      "vertical",
      sel.centerX,
      Math.min(sel.bottom, tgt.bottom),
      Math.abs(sel.bottom - tgt.bottom),
    );
    extend("horizontal", tgt.bottom, sel.centerX, tgt.left, tgt.right);
  }

  return { lines, extensions };
}

/** One selection's geometry in frame coordinates, decoupled from the axis
 * aligned bounding box so a rotated element can be outlined, handled, and
 * resized along its own axes. Mirrors the runtime box, with a rect-shaped
 * fallback for older runtimes. */
export interface DesignSelectionBox {
  affine?: readonly [number, number, number, number];
  /** Frame-space position of the element's own top-left corner. */
  x: number;
  y: number;
  /** Untransformed border-box size in layout pixels. */
  width: number;
  height: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  /** Pivot as a fraction of the box; 0.5 is the center, and values outside
   * 0–1 place the pivot outside the box. */
  originX: number;
  originY: number;
}

/** DOM placement for a rotated selection overlay. The pivot is the one point
 * a rotation cannot move, so anchoring the overlay there lets a rotation
 * gesture repaint nothing but `transform`. */
export interface DesignSelectionOverlayFrame {
  affine?: DesignSelectionBox["affine"];
  left: number;
  top: number;
  /** Painted size, so a scaled element still outlines its visible bounds while
   * its handles and labels stay square. */
  width: number;
  height: number;
  rotation: number;
  /** Pivot in the overlay's own unrotated coordinates. */
  pivotX: number;
  pivotY: number;
}

const DESIGN_ORIGIN_ANCHORS = [0, 0.5, 1] as const;

function rotateVector(
  vector: { x: number; y: number },
  degrees: number,
): { x: number; y: number } {
  if (degrees === 0) return { x: vector.x, y: vector.y };
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return {
    x: vector.x * cos - vector.y * sin,
    y: vector.x * sin + vector.y * cos,
  };
}

/** Rotate a frame-space pointer delta into a rotated element's own axes, so
 * dragging its right edge widens it along that edge rather than along the
 * screen's x axis. */
export function designLocalDelta(
  delta: { x: number; y: number },
  rotation: number,
): { x: number; y: number } {
  return rotateVector(delta, -rotation);
}

export type DesignLinearMap = readonly [number, number, number, number];

/** The selection's own axes in frame space, as unit columns: where its local
 * x and y point, including a mirrored axis. A rotation alone cannot describe
 * a flipped element; this can. */
export function designSelectionLinear(
  box: Pick<DesignSelectionBox, "affine" | "rotation">,
): DesignLinearMap {
  if (box.affine) return box.affine;
  const radians = (box.rotation * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos, sin, -sin, cos];
}

function invertLinear(linear: DesignLinearMap): DesignLinearMap | null {
  const [a, b, c, d] = linear;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-9)
    return null;
  return [d / determinant, -b / determinant, -c / determinant, a / determinant];
}

function applyLinear(
  linear: DesignLinearMap,
  vector: { x: number; y: number },
): { x: number; y: number } {
  return {
    x: linear[0] * vector.x + linear[2] * vector.y,
    y: linear[1] * vector.x + linear[3] * vector.y,
  };
}

/** A frame-space delta in the selection's own axes. Inverting the whole
 * linear map, not just its angle, keeps a mirrored element's handles and
 * spacing ticks following the pointer on the mirrored axis. */
export function designSelectionLocalDelta(
  delta: { x: number; y: number },
  box: Pick<DesignSelectionBox, "affine" | "rotation">,
): { x: number; y: number } {
  const inverse = box.affine ? invertLinear(box.affine) : null;
  return inverse ? applyLinear(inverse, delta) : rotateVector(delta, -box.rotation);
}

export function designSelectionFrameDelta(
  local: { x: number; y: number },
  box: Pick<DesignSelectionBox, "affine" | "rotation">,
): { x: number; y: number } {
  return box.affine ? applyLinear(box.affine, local) : rotateVector(local, box.rotation);
}

/** Selection chrome that must read on screen — the size badge and the angle
 * readout — sits inside the turned overlay. This undoes the overlay's own
 * map so the chrome can choose its screen orientation; the identity is empty
 * so an upright selection keeps its plain transform. */
export function designOverlayCounterTransform(
  frame: Pick<DesignSelectionOverlayFrame, "affine" | "rotation">,
): string {
  if (frame.affine) {
    const inverse = invertLinear(frame.affine);
    return inverse ? `matrix(${inverse.map(roundedTransformNumber).join(",")},0,0)` : "";
  }
  return Math.abs(frame.rotation) > 1e-6 ? `rotate(${roundedTransformNumber(-frame.rotation)}deg)` : "";
}

function roundedTransformNumber(value: number): string {
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export interface DesignSelectionLabelPlacement {
  /** The anchor, in the overlay's own unturned coordinates: the middle of
   * the edge that faces down on screen. */
  left: number;
  top: number;
  /** Screen angle of that edge, normalized so the text never reads upside
   * down or mirrored. */
  angle: number;
  /** Composed before the inverse camera scale (transform-origin 0 0). */
  transform: string;
}

const LABEL_EDGES = [
  { name: "bottom", x: 0.5, y: 1, normal: { x: 0, y: 1 }, tangent: { x: 1, y: 0 } },
  { name: "right", x: 1, y: 0.5, normal: { x: 1, y: 0 }, tangent: { x: 0, y: 1 } },
  { name: "left", x: 0, y: 0.5, normal: { x: -1, y: 0 }, tangent: { x: 0, y: 1 } },
  { name: "top", x: 0.5, y: 0, normal: { x: 0, y: -1 }, tangent: { x: 1, y: 0 } },
] as const;

/** The size badge sits centred under whichever edge faces down on screen,
 * running along it and never upside down, so a flipped or half-turned
 * selection keeps its badge below it. */
export function designSelectionLabelPlacement(
  frame: Pick<DesignSelectionOverlayFrame, "affine" | "rotation" | "width" | "height">,
  gap = 4,
): DesignSelectionLabelPlacement {
  const linear = designSelectionLinear(frame);
  let best: (typeof LABEL_EDGES)[number] = LABEL_EDGES[0];
  let bestDown = -Infinity;
  for (const edge of LABEL_EDGES) {
    // Ties (an exact 45° turn) keep the earlier edge, so the badge does not
    // flicker between two sides while an angle settles.
    const down = applyLinear(linear, edge.normal).y;
    if (down > bestDown + 1e-6) {
      best = edge;
      bestDown = down;
    }
  }
  let tangent = applyLinear(linear, best.tangent);
  if (tangent.x < 0 || (Math.abs(tangent.x) < 1e-9 && tangent.y < 0))
    tangent = { x: -tangent.x, y: -tangent.y };
  const angle = (Math.atan2(tangent.y, tangent.x) * 180) / Math.PI;
  const counter = designOverlayCounterTransform(frame);
  const turn = Math.abs(angle) > 1e-6 ? `rotate(${roundedTransformNumber(angle)}deg)` : "";
  return {
    left: best.x * frame.width,
    top: best.y * frame.height,
    angle,
    transform: [counter, turn, "scale(var(--design-canvas-inverse-zoom))", `translate(-50%, ${gap}px)`]
      .filter(Boolean)
      .join(" "),
  };
}

function originFractionFromComputed(
  value: string | undefined,
  size: number,
  fallback = 0.5,
): number {
  if (size <= 0) return fallback;
  const parsed = Number.parseFloat(value ?? "");
  return Number.isFinite(parsed) ? parsed / size : fallback;
}

/** Whether the layer has a place in its frame. A hidden one, or one inside a
 * hidden parent, has none: the browser then reports an empty rect and leaves
 * its sizes as they are written ("100%"), which are no pixels. */
export function designLayerIsDrawn(details: {
  rect: DesignCanvasRect;
  box?: Pick<DesignSelectionBox, "width" | "height">;
  styles?: Record<string, string>;
}): boolean {
  if (details.styles?.display === "none") return false;
  const { x, y, width, height } = details.rect;
  return !(details.box && x === 0 && y === 0 && width === 0 && height === 0 && (details.box.width > 0 || details.box.height > 0));
}

/** Resolve one node's selection geometry. Runtimes that predate the transform
 * aware box still report their pivot through computed `transform-origin`, so
 * the origin marker stays correct even when the outline cannot rotate. */
export function designSelectionBox(details: {
  rect: DesignCanvasRect;
  box?: DesignSelectionBox;
  styles?: Record<string, string>;
  borderCoordinateSpace?:
    | readonly [number, number, number, number, number, number]
    | null;
}): DesignSelectionBox {
  if (details.box && details.borderCoordinateSpace) {
    const [a, b, c, d, x, y] = details.borderCoordinateSpace;
    const scaleX = Math.hypot(a, b);
    const scaleY = Math.hypot(c, d);
    const skewed =
      scaleX > 0 &&
      scaleY > 0 &&
      Math.abs((a * c + b * d) / (scaleX * scaleY)) > 0.0005;
    const mirrored = a * d - b * c < 0;
    if (scaleX > 0 && scaleY > 0 && (skewed || mirrored)) {
      // The runtime reports a mirrored box as a half turn with its local y
      // (and origin) flipped: the right corners, but top and bottom swapped,
      // so handles would resize the wrong edge. The coordinate space keeps
      // the element's real axes.
      const runtimeFlippedY =
        mirrored && Math.abs((a * c + b * d) / (scaleX * scaleX)) <= 0.0005;
      return {
        ...details.box,
        x,
        y,
        scaleX,
        scaleY,
        rotation: (Math.atan2(b, a) * 180) / Math.PI,
        originY: runtimeFlippedY ? 1 - details.box.originY : details.box.originY,
        affine: [a / scaleX, b / scaleX, c / scaleY, d / scaleY],
      };
    }
  }
  if (details.box) return details.box;
  const origin = (details.styles?.transformOrigin ?? "").trim().split(/\s+/);
  return {
    x: details.rect.x,
    y: details.rect.y,
    width: details.rect.width,
    height: details.rect.height,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    originX: originFractionFromComputed(origin[0], details.rect.width),
    originY: originFractionFromComputed(origin[1], details.rect.height),
  };
}

function designSelectionBoxSize(box: DesignSelectionBox): {
  width: number;
  height: number;
} {
  return {
    width: box.width * box.scaleX,
    height: box.height * box.scaleY,
  };
}

export function designSelectionOverlayFrame(
  box: DesignSelectionBox,
): DesignSelectionOverlayFrame {
  const { width, height } = designSelectionBoxSize(box);
  const pivotX = box.originX * width;
  const pivotY = box.originY * height;
  if (box.affine)
    return {
      left: box.x,
      top: box.y,
      width,
      height,
      rotation: box.rotation,
      pivotX,
      pivotY,
      affine: box.affine,
    };
  const turned = rotateVector({ x: pivotX, y: pivotY }, box.rotation);
  return {
    left: box.x + turned.x - pivotX,
    top: box.y + turned.y - pivotY,
    width,
    height,
    rotation: box.rotation,
    pivotX,
    pivotY,
  };
}

/** A measured node moved by (dx, dy) in frame space. Its rect, box and
 * coordinate space move together: a turned layer's bounding rect is larger
 * than its own box, so neither can be predicted from the other. */
export function designTranslatedNodeGeometry<
  Node extends {
    rect: DesignCanvasRect;
    box?: DesignSelectionBox;
    borderCoordinateSpace?:
      | readonly [number, number, number, number, number, number]
      | null;
  },
>(node: Node, dx: number, dy: number): Node {
  const space = node.borderCoordinateSpace;
  return {
    ...node,
    rect: { ...node.rect, x: node.rect.x + dx, y: node.rect.y + dy },
    ...(node.box
      ? { box: { ...node.box, x: node.box.x + dx, y: node.box.y + dy } }
      : {}),
    ...(space
      ? {
          borderCoordinateSpace: [
            space[0],
            space[1],
            space[2],
            space[3],
            space[4] + dx,
            space[5] + dy,
          ] as [number, number, number, number, number, number],
        }
      : {}),
  };
}

/** The overlay a rotation gesture paints before the runtime answers: turned
 * further about its pivot. An upright or turned overlay is already anchored on
 * that pivot; a mirrored or skewed one is anchored on its corner, so its corner
 * moves around the pivot with it. */
export function designRotatedOverlayFrame(
  frame: DesignSelectionOverlayFrame,
  degrees: number,
): DesignSelectionOverlayFrame {
  if (!frame.affine) return { ...frame, rotation: frame.rotation + degrees };
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const turn: DesignLinearMap = [cos, sin, -sin, cos];
  const [a, b, c, d] = frame.affine;
  const affine: DesignLinearMap = [
    cos * a - sin * b,
    sin * a + cos * b,
    cos * c - sin * d,
    sin * c + cos * d,
  ];
  const pivot = applyLinear(frame.affine, { x: frame.pivotX, y: frame.pivotY });
  const turnedPivot = applyLinear(turn, pivot);
  return {
    ...frame,
    left: frame.left + pivot.x - turnedPivot.x,
    top: frame.top + pivot.y - turnedPivot.y,
    rotation: frame.rotation + degrees,
    affine,
  };
}

/** Below this many screen pixels on a side, a selection shows no resize
 * handles: eight-pixel corners would cover the whole box, and pressing it
 * must move it. */
export const DESIGN_COMPACT_SELECTION_PIXELS = 16;
/** A frame this small on screen moves from its body: a marquee inside it has
 * no room to start, and its name label has no width left to grab. */
export const DESIGN_TINY_FRAME_PIXELS = 24;

/** Where a marquee inside a frame looks for layers: among the selected
 * layer's siblings, otherwise among the layers of the frame's own root. A
 * frame without a seeded root has none to give, and the body is asked. */
export function designMarqueeScope(input: {
  selectedParentId: string | null | undefined;
  frameRootId: string | undefined;
}): string | null {
  return input.selectedParentId || input.frameRootId || null;
}

/** How far a group has moved, in whole pixels: a zoomed pointer travels in
 * fractions, and one shared whole step keeps every layer's place in the group. */
export function designWholeMoveDelta(
  moved: { x: number; y: number },
  start: { x: number; y: number },
): { x: number; y: number } {
  // `+ 0` keeps a rounded -0 out of authored styles.
  return { x: Math.round(moved.x - start.x) + 0, y: Math.round(moved.y - start.y) + 0 };
}

/** What a Select-tool press on a frame's body becomes when it drags. A selected
 * frame moves, as pressing its name does. With a layer of the frame selected
 * the press asks what is under it: a layer moves like the selected one, empty
 * frame starts the marquee. A modifier always keeps the marquee, and so does
 * the second press of a double-click, which descends instead. */
export function designFrameBodyPress(input: {
  frameSelected: boolean;
  layerSelected: boolean;
  modifier: boolean;
  repeat: boolean;
}): "move-frame" | "layer" | "marquee" {
  if (input.modifier) return "marquee";
  if (input.frameSelected) return "move-frame";
  return input.layerSelected && !input.repeat ? "layer" : "marquee";
}

export interface DesignResizeHandleLayout {
  corners: boolean;
  /** The left and right edge strips, which take width from the body. */
  sideEdges: boolean;
  /** The top and bottom edge strips, which take height from the body. */
  endEdges: boolean;
  /** How far the rotation zones reach into the box's corners. */
  rotationInset: number;
}

export function designResizeHandleLayout(screen: {
  width: number;
  height: number;
}): DesignResizeHandleLayout {
  const width = Number.isFinite(screen.width) ? screen.width : Infinity;
  const height = Number.isFinite(screen.height) ? screen.height : Infinity;
  const smallest = Math.min(width, height);
  return {
    corners: smallest >= DESIGN_COMPACT_SELECTION_PIXELS,
    sideEdges: width >= DESIGN_TINY_FRAME_PIXELS,
    endEdges: height >= DESIGN_TINY_FRAME_PIXELS,
    // Zones that reach five pixels into each corner tile a ten-pixel box.
    rotationInset: smallest >= DESIGN_TINY_FRAME_PIXELS ? 5 : 0,
  };
}

/** The resize cursor for one handle of a turned or mirrored selection: the
 * direction the handle sits from the centre on screen, not in the box. */
export function designResizeHandleCursor(
  handle: DesignResizeHandle,
  box: Pick<DesignSelectionBox, "affine" | "rotation">,
): string {
  const local = {
    x: handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0,
    y: handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0,
  };
  const screen = applyLinear(designSelectionLinear(box), local);
  return designResizeCursor((Math.atan2(screen.y, screen.x) * 180) / Math.PI);
}

/** The rotation cursor's angle at one corner: the corner's screen direction
 * from the centre, a quarter turn on, so the arc wraps the box. Equals the
 * box rotation plus the corner's fixed angle unless the box is mirrored. */
export function designRotationCornerCursorAngle(
  corner: { x: number; y: number },
  box: Pick<DesignSelectionBox, "affine" | "rotation">,
): number {
  const screen = applyLinear(designSelectionLinear(box), {
    x: corner.x * 2 - 1,
    y: corner.y * 2 - 1,
  });
  return (Math.atan2(screen.y, screen.x) * 180) / Math.PI + 90;
}

/** The axis-aligned bounding box of a painted selection. Equals the box itself
 * while upright, and the box a rotation spans once it turns — the frame that
 * constraint guides and other screen-aligned chrome measure against. */
export function designSelectionBoxBounds(
  box: DesignSelectionBox,
): DesignCanvasRect {
  const corners = designSelectionBoxCorners(box);
  const xs = corners.map((corner) => corner.x);
  const ys = corners.map((corner) => corner.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** The parent edges an element's own CSS pins it to. This is what Figma calls a
 * constraint, expressed in the properties HTML actually has: `position` plus the
 * authored `left`/`right`/`top`/`bottom` offsets. Pinning both sides of an axis
 * stretches the element with its parent; pinning neither leaves it to document
 * flow, which starts at the block/inline start edge. */
export type DesignConstraintSide = "left" | "right" | "top" | "bottom";

export interface DesignConstraintSides {
  horizontal: readonly DesignConstraintSide[];
  vertical: readonly DesignConstraintSide[];
  /** An explicit Center constraint on an axis, drawn as a short marker. */
  center?: { x: boolean; y: boolean };
}

/** The physical sides an authored inset shorthand sets (left-to-right). */
const INSET_SHORTHAND_SIDES: Record<string, readonly DesignConstraintSide[]> = {
  inset: ["left", "right", "top", "bottom"],
  "inset-inline": ["left", "right"],
  "inset-block": ["top", "bottom"],
  "inset-inline-start": ["left"],
  "inset-inline-end": ["right"],
  "inset-block-start": ["top"],
  "inset-block-end": ["bottom"],
};

export function designConstraintSides(input: {
  position: string | undefined;
  /** Computed keys with a direct active declaration. Relative offsets resolve
   * symmetrically (`top: 10px` computes `bottom: -10px`), so only the authored
   * side is a real constraint. */
  authored?: readonly string[];
  styles?: Record<string, string>;
}): DesignConstraintSides {
  const position = (input.position ?? "static").trim();
  // Offsets do not apply to a statically positioned box; flow anchors it to the
  // start edges.
  if (position === "static") {
    return { horizontal: ["left"], vertical: ["top"] };
  }
  const authored = input.authored ? new Set(input.authored) : null;
  // Runtimes record the sides an inset shorthand really pins as longhands;
  // only without them does the shorthand stand in for every side it covers.
  const physicalPins =
    authored !== null &&
    (["left", "right", "top", "bottom"] as const).some((side) =>
      authored.has(side),
    );
  const authoredSide = (side: DesignConstraintSide) =>
    authored !== null &&
    (authored.has(side) ||
      (!physicalPins &&
        Object.entries(INSET_SHORTHAND_SIDES).some(
          ([shorthand, sides]) =>
            authored.has(shorthand) && sides.includes(side),
        )));
  const pinned = (side: DesignConstraintSide) => {
    const value = input.styles?.[side]?.trim();
    if (authored) return authoredSide(side) && value !== "auto";
    return value !== undefined && value !== "auto" && value !== "";
  };
  // A positioned box with no inset on an axis sits at its static position:
  // nothing pins it there, so no run is drawn.
  const outOfFlow = position === "absolute" || position === "fixed";
  const axis = (
    start: DesignConstraintSide,
    end: DesignConstraintSide,
  ): readonly DesignConstraintSide[] => {
    const hasStart = pinned(start);
    const hasEnd = pinned(end);
    if (hasStart && hasEnd) return [start, end];
    if (hasEnd) return [end];
    if (hasStart || !outOfFlow) return [start];
    return [];
  };
  const markedAxis = (
    name: "x" | "y",
    start: DesignConstraintSide,
    end: DesignConstraintSide,
  ): readonly DesignConstraintSide[] => {
    const marker = input.styles?.[`--zeros-layout-${name}`];
    if (marker === "center") return [];
    if (marker === "start") return [start];
    if (marker === "end") return [end];
    if (marker === "stretch") return [start, end];
    return axis(start, end);
  };
  const centerX = input.styles?.["--zeros-layout-x"] === "center";
  const centerY = input.styles?.["--zeros-layout-y"] === "center";
  return {
    horizontal: markedAxis("x", "left", "right"),
    vertical: markedAxis("y", "top", "bottom"),
    ...(centerX || centerY ? { center: { x: centerX, y: centerY } } : {}),
  };
}

export interface DesignConstraintGuide {
  side: DesignConstraintSide;
  axis: "horizontal" | "vertical";
  /** Frame-space start of the dashed run, always axis-aligned. */
  x: number;
  y: number;
  length: number;
}

/** Dashed runs from the selection's bounding box to the parent edges it is
 * pinned to. They stay screen-aligned even when the element is rotated: the
 * constraint describes where the box is anchored, not which way it faces. */
export function designConstraintGuides(
  bounds: DesignCanvasRect,
  parent: DesignCanvasRect,
  sides: DesignConstraintSides,
): DesignConstraintGuide[] {
  const centerX = bounds.x + bounds.width / 2;
  const centerY = bounds.y + bounds.height / 2;
  const guides: DesignConstraintGuide[] = [];
  const push = (
    side: DesignConstraintSide,
    axis: "horizontal" | "vertical",
    x: number,
    y: number,
    length: number,
  ) => {
    guides.push({ side, axis, x, y, length: Math.max(0, length) });
  };
  for (const side of sides.horizontal) {
    if (side === "left") {
      push("left", "horizontal", parent.x, centerY, bounds.x - parent.x);
    } else if (side === "right") {
      const right = bounds.x + bounds.width;
      push(
        "right",
        "horizontal",
        right,
        centerY,
        parent.x + parent.width - right,
      );
    }
  }
  for (const side of sides.vertical) {
    if (side === "top") {
      push("top", "vertical", centerX, parent.y, bounds.y - parent.y);
    } else if (side === "bottom") {
      const bottom = bounds.y + bounds.height;
      push(
        "bottom",
        "vertical",
        centerX,
        bottom,
        parent.y + parent.height - bottom,
      );
    }
  }
  return guides;
}

/** The painted corners in frame coordinates, in nw, ne, se, sw order. */
export function designSelectionBoxCorners(
  box: DesignSelectionBox,
): Array<{ x: number; y: number }> {
  const { width, height } = designSelectionBoxSize(box);
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map((corner) => {
    const turned = box.affine
      ? {
          x: box.affine[0] * corner.x + box.affine[2] * corner.y,
          y: box.affine[1] * corner.x + box.affine[3] * corner.y,
        }
      : rotateVector(corner, box.rotation);
    return { x: box.x + turned.x, y: box.y + turned.y };
  });
}

/** Frame-space position of the pivot future rotations turn about. */
export function designSelectionPivot(box: DesignSelectionBox): {
  x: number;
  y: number;
} {
  const { width, height } = designSelectionBoxSize(box);
  if (box.affine)
    return {
      x:
        box.x +
        box.affine[0] * box.originX * width +
        box.affine[2] * box.originY * height,
      y:
        box.y +
        box.affine[1] * box.originX * width +
        box.affine[3] * box.originY * height,
    };
  const turned = rotateVector(
    { x: box.originX * width, y: box.originY * height },
    box.rotation,
  );
  return { x: box.x + turned.x, y: box.y + turned.y };
}

/** Resolve a dragged pivot into box fractions, snapping to the nine standard
 * anchors while the pointer is within tolerance of one. Tolerance arrives in
 * box units so the caller can keep it constant on screen at any zoom. */
export function designOriginFraction(
  box: DesignSelectionBox,
  local: { x: number; y: number },
  tolerance = 0,
): { originX: number; originY: number; snappedX: boolean; snappedY: boolean } {
  const { width, height } = designSelectionBoxSize(box);
  const resolve = (value: number, size: number) => {
    const fraction = size > 0 ? value / size : 0.5;
    if (tolerance <= 0 || size <= 0) {
      return { fraction: clampOriginFraction(fraction), snapped: false };
    }
    for (const anchor of DESIGN_ORIGIN_ANCHORS) {
      if (Math.abs(value - anchor * size) <= tolerance) {
        return { fraction: anchor, snapped: true };
      }
    }
    return { fraction: clampOriginFraction(fraction), snapped: false };
  };
  const horizontal = resolve(local.x, width);
  const vertical = resolve(local.y, height);
  return {
    originX: horizontal.fraction,
    originY: vertical.fraction,
    snappedX: horizontal.snapped,
    snappedY: vertical.snapped,
  };
}

/** A pivot may sit outside its box, but not arbitrarily far: an origin ten
 * boxes away turns a small drag into an unusable orbit. */
function clampOriginFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0.5;
  return Math.round(Math.min(4, Math.max(-3, fraction)) * 10_000) / 10_000;
}

/** The element's own transform as a 2×2 linear map, in the order the transform
 * formatter authors it: rotate, then skew, then scale. */
export function designTransformLinear(transform: {
  rotate: number;
  scaleX: number;
  scaleY: number;
  skewX: number;
  skewY: number;
}): [number, number, number, number] {
  const radians = (transform.rotate * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const tanX = Math.tan((transform.skewX * Math.PI) / 180);
  const tanY = Math.tan((transform.skewY * Math.PI) / 180);
  // rotate · skew
  const a = cos + -sin * tanY;
  const b = sin + cos * tanY;
  const c = cos * tanX + -sin;
  const d = sin * tanX + cos;
  // · scale
  return [
    a * transform.scaleX,
    b * transform.scaleX,
    c * transform.scaleY,
    d * transform.scaleY,
  ];
}

/** Moving the pivot of an already-transformed element must not move the
 * element. CSS transforms about `transform-origin`, so changing that origin
 * re-places the shape unless this compensating translation is authored with
 * it: the shift is `(I - M)(origin - nextOrigin)` for the element's own
 * transform `M`. Returned in the element's own layout pixels, ready to add to
 * an existing `translate()`. */
export function designOriginTranslationShift(input: {
  /** Untransformed border-box size the origin fractions resolve against. */
  width: number;
  height: number;
  originX: number;
  originY: number;
  nextOriginX: number;
  nextOriginY: number;
  transform: {
    rotate: number;
    scaleX: number;
    scaleY: number;
    skewX: number;
    skewY: number;
  };
}): { x: number; y: number } {
  const [a, b, c, d] = designTransformLinear(input.transform);
  const shiftX = (input.originX - input.nextOriginX) * input.width;
  const shiftY = (input.originY - input.nextOriginY) * input.height;
  return {
    x: shiftX - (a * shiftX + c * shiftY),
    y: shiftY - (b * shiftX + d * shiftY),
  };
}

/** The point a resize gesture holds still, as box fractions, recovered from the
 * rectangle `resizeDesignRect` produced. Reading the anchor back out of that
 * result keeps every rule it owns — minimum size, Shift aspect, Option from
 * center, and the crossed-pointer clamp — intact under rotation. */
export function designResizeAnchor(
  start: DesignCanvasRect,
  next: DesignCanvasRect,
): { x: number; y: number } {
  const axis = (
    startPosition: number,
    startSize: number,
    nextPosition: number,
    nextSize: number,
  ) => {
    const delta = nextSize - startSize;
    if (Math.abs(delta) < 1e-9) return 0;
    const anchor = -(nextPosition - startPosition) / delta;
    return Object.is(anchor, -0) ? 0 : anchor;
  };
  return {
    x: axis(start.x, start.width, next.x, next.width),
    y: axis(start.y, start.height, next.y, next.height),
  };
}

/** Where a rotated box's own top-left corner lands once the resize keeps its
 * anchor pinned. Painted geometry follows `box + rotation · localPoint`, so the
 * box position moves by the rotated growth of the anchored corner. */
export function designRotatedResizeOrigin(input: {
  box: DesignSelectionBox;
  anchor: { x: number; y: number };
  /** Layout border-box size after the resize. */
  width: number;
  height: number;
}): { x: number; y: number } {
  const { box, anchor } = input;
  const shift = designSelectionFrameDelta(
    {
      x: anchor.x * (input.width - box.width) * box.scaleX,
      y: anchor.y * (input.height - box.height) * box.scaleY,
    },
    box,
  );
  return { x: box.x - shift.x, y: box.y - shift.y };
}

/** The offset a resized element must author on top of its existing position.
 * CSS grows an element away from its own top-left corner and turns it about a
 * pivot that is a fraction of its size, so a transformed element both grows and
 * drifts: `-(M · anchorGrowth) - (I - M)(pivotGrowth)` cancels the drift in the
 * element's own parent coordinates. Reduces to the plain anchor offset when the
 * element carries no transform. */
export function designResizeLayoutOffset(input: {
  anchor: { x: number; y: number };
  /** Pivot as a fraction of the box, matching `transform-origin`. */
  originX: number;
  originY: number;
  /** Layout border-box growth in the element's own axes. */
  deltaWidth: number;
  deltaHeight: number;
  transform: {
    rotate: number;
    scaleX: number;
    scaleY: number;
    skewX: number;
    skewY: number;
  };
}): { x: number; y: number } {
  const [a, b, c, d] = designTransformLinear(input.transform);
  const anchorX = input.anchor.x * input.deltaWidth;
  const anchorY = input.anchor.y * input.deltaHeight;
  const pivotX = input.originX * input.deltaWidth;
  const pivotY = input.originY * input.deltaHeight;
  return {
    x: -(a * anchorX + c * anchorY) - (pivotX - (a * pivotX + c * pivotY)),
    y: -(b * anchorX + d * anchorY) - (pivotY - (b * pivotX + d * pivotY)),
  };
}

/** The four rotation corners, with the glyph rotation that aims each cursor's
 * arc back at the box it turns. */
export const DESIGN_ROTATION_CORNERS = [
  { corner: "nw", x: 0, y: 0, cursorAngle: -45 },
  { corner: "ne", x: 1, y: 0, cursorAngle: 45 },
  { corner: "se", x: 1, y: 1, cursorAngle: 135 },
  { corner: "sw", x: 0, y: 1, cursorAngle: -135 },
] as const;

export type DesignRotationCorner =
  (typeof DESIGN_ROTATION_CORNERS)[number]["corner"];

/** Convert two screen-space pointer rays into a stable signed rotation. The
 * seam normalization prevents a drag across -180°/180° from jumping a full
 * turn; an optional interval implements design-tool Shift snapping. */
export function designPointerRotation(
  center: { x: number; y: number },
  start: { x: number; y: number },
  current: { x: number; y: number },
  snapInterval = 0,
): number {
  const degrees = (point: { x: number; y: number }) =>
    (Math.atan2(point.y - center.y, point.x - center.x) * 180) / Math.PI;
  const raw = degrees(current) - degrees(start);
  const normalized = ((raw + 540) % 360) - 180;
  if (snapInterval <= 0) return normalized;
  return Math.round(normalized / snapInterval) * snapInterval;
}

/** Reconcile a direct-DOM drag preview with the engine's authoritative result.
 * Even a commit equal to the pre-drag geometry must repaint: React sees no prop
 * change in that clamp case and therefore cannot repair the preview itself. */
export async function settleDesignFrameGesture<T>(
  commit: Promise<T>,
  start: T,
  paint: (geometry: T) => void,
): Promise<T> {
  try {
    const committed = await commit;
    paint(committed);
    return committed;
  } catch (error) {
    paint(start);
    throw error;
  }
}

/** Keep the world point beneath a screen-space pointer fixed while zooming. */
export function zoomDesignViewportAtPoint(
  viewport: DesignViewport,
  nextZoom: number,
  point: { x: number; y: number },
): DesignViewport {
  const zoom = clampDesignZoom(nextZoom);
  const worldX = (point.x - viewport.panX) / viewport.zoom;
  const worldY = (point.y - viewport.panY) / viewport.zoom;
  return {
    zoom,
    panX: point.x - worldX * zoom,
    panY: point.y - worldY * zoom,
  };
}

/** Normalize WheelEvent deltas before applying one shared exponential zoom
 * curve. Chromium reports trackpad pinch in pixels with ctrlKey, while mouse
 * wheels may report line or page units. */
export function designWheelDeltaPixels(
  delta: number,
  deltaMode: number,
  pageSize: number,
): number {
  if (!Number.isFinite(delta)) return 0;
  const multiplier =
    deltaMode === 1 ? 16 : deltaMode === 2 ? Math.max(1, pageSize) : 1;
  return delta * multiplier;
}

/** Chromium encodes a trackpad pinch as a ctrl-modified wheel event whose
 * deltaY approximates -100·ln(scale), so exp(-deltaY / 100) reproduces the
 * native pinch scale and the canvas tracks the fingers 1:1. */
const DESIGN_PINCH_ZOOM_RATE = 0.01;
/** One synthesized pinch update rarely exceeds |deltaY| ≈ 30. The clamp keeps
 * a physical ctrl-scrolled mouse notch (|deltaY| ≈ 120) at a familiar
 * ~1.35× step instead of a disorienting 3× jump per detent. */
const DESIGN_PINCH_ZOOM_MAX_STEP = 0.3;
/** Command-scroll zoom keeps the flatter curve tuned for high-frequency
 * trackpad scroll deltas, which are an order of magnitude larger per event
 * than pinch updates. */
const DESIGN_SCROLL_ZOOM_RATE = 0.002;
const DESIGN_SCROLL_ZOOM_MAX_STEP = 4;

/** Resolve one modifier-wheel event into a multiplicative zoom factor.
 * Pinch and Cmd/Ctrl-scroll share the exponential curve — equal input, equal
 * proximity — but each input device gets the rate its delta scale encodes. */
export function designWheelZoomFactor(event: {
  deltaY: number;
  deltaMode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  pageHeight: number;
}): number {
  const pixels = designWheelDeltaPixels(
    event.deltaY,
    event.deltaMode,
    event.pageHeight,
  );
  const pinch = event.ctrlKey && !event.metaKey;
  const exponent = pinch
    ? Math.max(
        -DESIGN_PINCH_ZOOM_MAX_STEP,
        Math.min(DESIGN_PINCH_ZOOM_MAX_STEP, -pixels * DESIGN_PINCH_ZOOM_RATE),
      )
    : Math.max(
        -DESIGN_SCROLL_ZOOM_MAX_STEP,
        Math.min(
          DESIGN_SCROLL_ZOOM_MAX_STEP,
          -pixels * DESIGN_SCROLL_ZOOM_RATE,
        ),
      );
  return Math.exp(exponent);
}

/** Fit one or more frame rectangles without coupling viewport math to React.
 * With insets, the content fits and centres in the uncovered canvas. */
export function fitDesignRects(
  rects: readonly DesignCanvasRect[],
  viewport: DesignViewportSize,
  padding = 64,
  insets: Readonly<DesignViewportInsets> = DESIGN_VIEWPORT_NO_INSETS,
): DesignViewport | null {
  if (rects.length === 0 || viewport.width <= 0 || viewport.height <= 0) {
    return null;
  }
  const safe = designSafeViewportRect(viewport, insets);
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  const contentWidth = Math.max(1, right - left);
  const contentHeight = Math.max(1, bottom - top);
  const availableWidth = Math.max(1, safe.width - padding * 2);
  const availableHeight = Math.max(1, safe.height - padding * 2);
  const zoom = clampDesignZoom(
    Math.min(availableWidth / contentWidth, availableHeight / contentHeight),
  );
  return {
    zoom,
    panX: safe.x + (safe.width - contentWidth * zoom) / 2 - left * zoom,
    panY: safe.y + (safe.height - contentHeight * zoom) / 2 - top * zoom,
  };
}

/** Screen size below which a frame does not count as visible to the user. */
const DESIGN_MIN_VISIBLE_SCREEN_SIZE = 4;
/** Screen size below which a revealed frame is fitted rather than centered. */
const DESIGN_MIN_REVEALED_SCREEN_SIZE = 24;

function designRectScreenOverlap(
  view: DesignViewport,
  safe: DesignCanvasRect,
  rect: DesignCanvasRect,
): { width: number; height: number } {
  const left = Math.max(safe.x, rect.x * view.zoom + view.panX);
  const top = Math.max(safe.y, rect.y * view.zoom + view.panY);
  const right = Math.min(
    safe.x + safe.width,
    (rect.x + rect.width) * view.zoom + view.panX,
  );
  const bottom = Math.min(
    safe.y + safe.height,
    (rect.y + rect.height) * view.zoom + view.panY,
  );
  return {
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
  };
}

/** Whether the camera shows any of `rects` at a size a person can see. An
 * empty canvas counts as shown: there is nothing to bring into view. A rect
 * entirely under floating chrome (the insets) is not shown. */
export function designViewportShowsAnyRect(
  view: DesignViewport,
  viewport: DesignViewportSize,
  rects: readonly DesignCanvasRect[],
  insets: Readonly<DesignViewportInsets> = DESIGN_VIEWPORT_NO_INSETS,
): boolean {
  if (rects.length === 0) return true;
  const safe = designSafeViewportRect(viewport, insets);
  return rects.some((rect) => {
    const overlap = designRectScreenOverlap(view, safe, rect);
    return (
      overlap.width >= DESIGN_MIN_VISIBLE_SCREEN_SIZE &&
      overlap.height >= DESIGN_MIN_VISIBLE_SCREEN_SIZE
    );
  });
}

/** The camera that brings a rect the user cannot see into view: centered at
 * the current zoom when it reads well there, otherwise fitted. Null while any
 * visible part of it is already on screen, so the camera never moves under a
 * frame the user is looking at. */
export function designRevealRectViewport(
  view: DesignViewport,
  viewport: DesignViewportSize,
  rect: DesignCanvasRect,
  padding = 64,
  insets: Readonly<DesignViewportInsets> = DESIGN_VIEWPORT_NO_INSETS,
): DesignViewport | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  if (designViewportShowsAnyRect(view, viewport, [rect], insets)) return null;
  return designCenterRectViewport(view, viewport, rect, padding, insets);
}

export function designCenterRectViewport(
  view: DesignViewport,
  viewport: DesignViewportSize,
  rect: DesignCanvasRect,
  padding = 64,
  insets: Readonly<DesignViewportInsets> = DESIGN_VIEWPORT_NO_INSETS,
): DesignViewport | null {
  if (viewport.width <= 0 || viewport.height <= 0) return null;
  const safe = designSafeViewportRect(viewport, insets);
  const width = rect.width * view.zoom;
  const height = rect.height * view.zoom;
  const readable =
    Math.max(width, height) >= DESIGN_MIN_REVEALED_SCREEN_SIZE &&
    width <= safe.width - padding * 2 &&
    height <= safe.height - padding * 2;
  if (!readable) return fitDesignRects([rect], viewport, padding, insets);
  return {
    zoom: view.zoom,
    panX: safe.x + safe.width / 2 - (rect.x + rect.width / 2) * view.zoom,
    panY: safe.y + safe.height / 2 - (rect.y + rect.height / 2) * view.zoom,
  };
}

/** Keep only the closest bounded iframe set live. Far frames can retain a
 * raster snapshot without keeping their document/runtime/observers mounted. */
export function selectLiveDesignFrameFiles(input: {
  frames: readonly DesignCanvasFrameRect[];
  viewport: DesignViewportSize;
  view: DesignViewport;
  selectedFrame: string | null;
  maxLive: number;
  /** Frames whose layer tree is open in the panel. Their runtime is the only
   * thing that can answer with a tree, so this demand ranks with the selection
   * rather than with distance: an open frame parked off-canvas must not stall. */
  requiredFiles?: readonly string[];
  /** Frames with a picture of their current generation. One painted no
   * larger than an overview picture shows that picture instead of a live
   * document, so a zoomed-out canvas runs no frame documents it need not. */
  pictured?: ReadonlySet<string>;
  sourceSurfaces?: ReadonlySet<string>;
  devicePixelRatio?: number;
  /** False during a camera gesture: explicit demand still applies, but a
   * passive frame waits for the rest instead of starting a document mid-zoom. */
  admitPassive?: boolean;
  /** Frames already running a document. While `admitPassive` is false they
   * stay ranked, so a gesture only holds back new documents: tearing down a
   * running one mid-pan would also retire its high-resolution tile. */
  running?: ReadonlySet<string>;
}): ReadonlySet<string> {
  const limit = Math.max(1, Math.floor(input.maxLive));
  const ratio = input.devicePixelRatio && input.devicePixelRatio > 0 ? input.devicePixelRatio : 1;
  const pictureSuffices = (frame: DesignCanvasFrameRect) =>
    input.sourceSurfaces?.has(frame.file) === true ||
    (input.pictured?.has(frame.file) === true &&
    Math.max(frame.width, frame.height) * input.view.zoom * ratio <= DESIGN_PREVIEW_LEVELS.overview);
  const worldLeft = -input.view.panX / input.view.zoom;
  const worldTop = -input.view.panY / input.view.zoom;
  const worldWidth = input.viewport.width / input.view.zoom;
  const worldHeight = input.viewport.height / input.view.zoom;
  const centerX = worldLeft + worldWidth / 2;
  const centerY = worldTop + worldHeight / 2;
  const overscanX = worldWidth;
  const overscanY = worldHeight;
  const rankable = input.admitPassive === false
    ? input.frames.filter((frame) => input.running?.has(frame.file) === true)
    : input.frames;
  const ranked = rankable
    .map((frame) => {
      const near =
        frame.x + frame.width >= worldLeft - overscanX &&
        frame.x <= worldLeft + worldWidth + overscanX &&
        frame.y + frame.height >= worldTop - overscanY &&
        frame.y <= worldTop + worldHeight + overscanY;
      const dx = frame.x + frame.width / 2 - centerX;
      const dy = frame.y + frame.height / 2 - centerY;
      return { frame, near, distance: dx * dx + dy * dy };
    })
    .sort(
      (left, right) =>
        Number(right.near) - Number(left.near) ||
        left.distance - right.distance ||
        left.frame.file.localeCompare(right.frame.file),
    );
  const result = new Set<string>();
  if (
    input.selectedFrame &&
    input.frames.some((frame) => frame.file === input.selectedFrame)
  ) {
    result.add(input.selectedFrame);
  }
  for (const file of input.requiredFiles ?? []) {
    if (result.size >= limit) break;
    if (input.frames.some((frame) => frame.file === file)) result.add(file);
  }
  for (const candidate of ranked) {
    if (result.size >= limit) break;
    if (!candidate.near) break;
    if (pictureSuffices(candidate.frame)) continue;
    result.add(candidate.frame.file);
  }
  return result;
}

/** Preserve already-mounted runtimes while their owner surface is hidden.
 * Removed frames are pruned immediately and the explicit bound is enforced,
 * so retained iframes cannot grow with navigation history. */
export function retainLiveDesignFrameFiles(input: {
  previous: ReadonlySet<string>;
  available: readonly string[];
  active: boolean;
  maxLive: number;
  next: ReadonlySet<string>;
}): ReadonlySet<string> {
  const limit = Math.max(1, Math.floor(input.maxLive));
  const allowed = new Set(input.available);
  const source = input.active ? input.next : input.previous;
  const retained = new Set<string>();
  for (const file of source) {
    if (!allowed.has(file)) continue;
    retained.add(file);
    if (retained.size >= limit) break;
  }
  if (
    retained.size === input.previous.size &&
    [...retained].every((file) => input.previous.has(file))
  ) {
    return input.previous;
  }
  return retained;
}
