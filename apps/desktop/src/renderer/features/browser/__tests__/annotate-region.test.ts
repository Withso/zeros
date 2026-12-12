import { describe, expect, it, vi } from "vitest";

import {
  ANNOTATE_PEN_POINTS_MAX,
  appendPenPoint,
  clampPoint,
  clampRegionToViewport,
  createAnnotateValueStore,
  intersectViewport,
  markPath,
  nextAnnotateColorIndex,
  penMark,
  regionDocumentRect,
  regionViewportRect,
  shapeMark,
  snapshotTransform,
} from "../annotate-region";

describe("annotate regions", () => {
  it("takes the least-used colour, earliest first", () => {
    expect(nextAnnotateColorIndex([])).toBe(0);
    expect(nextAnnotateColorIndex([0, 1, 3])).toBe(2);
    expect(nextAnnotateColorIndex([0, 1, 2, 3, 4, 5, 6, 7, 0])).toBe(1);
    expect(nextAnnotateColorIndex([9, Number.NaN])).toBe(0);
  });

  it("moves a box between the viewport and the document with the scroll", () => {
    const viewport = { x: 10, y: 20, width: 30, height: 40 };
    const scroll = { x: 5, y: 300 };
    const doc = regionDocumentRect(viewport, scroll);
    expect(doc).toEqual({ x: 15, y: 320, width: 30, height: 40 });
    expect(regionViewportRect(doc, scroll)).toEqual(viewport);
  });

  it("stops a moved region at the visible edge", () => {
    const viewport = { width: 200, height: 100 };
    expect(clampRegionToViewport({ x: -20, y: 90, width: 50, height: 30 }, viewport)).toEqual({
      x: 0,
      y: 70,
      width: 50,
      height: 30,
    });
    expect(clampRegionToViewport({ x: 0, y: 0, width: 400, height: 30 }, viewport).width).toBe(200);
  });

  it("finds the visible part of a region, or none", () => {
    const viewport = { width: 200, height: 100 };
    expect(intersectViewport({ x: 150, y: -10, width: 100, height: 50 }, viewport)).toEqual({
      x: 150,
      y: 0,
      width: 50,
      height: 40,
    });
    expect(intersectViewport({ x: 0, y: 120, width: 10, height: 10 }, viewport)).toBeNull();
  });

  it("keeps points inside the region", () => {
    expect(clampPoint({ x: -4, y: 80 }, { width: 50, height: 60 })).toEqual({ x: 0, y: 60 });
  });

  it("thins pen points and bounds them", () => {
    let points = appendPenPoint([], { x: 1, y: 1 });
    points = appendPenPoint(points, { x: 1.5, y: 1.5 });
    expect(points).toEqual([1, 1]);
    points = appendPenPoint(points, { x: 10, y: 10 });
    expect(points).toEqual([1, 1, 10, 10]);
    const full = new Array(ANNOTATE_PEN_POINTS_MAX * 2).fill(0);
    expect(appendPenPoint(full, { x: 50, y: 50 })).toBe(full);
  });

  it("drops slips and keeps strokes", () => {
    expect(penMark([1, 1])).toBeNull();
    expect(penMark([1, 1, 2, 2])).toBeNull();
    expect(penMark([1, 1, 20, 2])).toEqual({ kind: "pen", points: [1, 1, 20, 2] });
  });

  it("draws shapes from any corner, square with Shift", () => {
    expect(shapeMark("rect", { x: 30, y: 30 }, { x: 10, y: 20 }, false)).toEqual({
      kind: "rect",
      x: 10,
      y: 20,
      width: 20,
      height: 10,
    });
    expect(shapeMark("ellipse", { x: 30, y: 30 }, { x: 10, y: 20 }, true)).toEqual({
      kind: "ellipse",
      x: 10,
      y: 10,
      width: 20,
      height: 20,
    });
    expect(shapeMark("rect", { x: 0, y: 0 }, { x: 1, y: 2 }, false)).toBeNull();
    expect(shapeMark("arrow", { x: 0, y: 0 }, { x: 3, y: 0 }, false)).toBeNull();
    expect(shapeMark("arrow", { x: 0, y: 0 }, { x: 30, y: 0 }, false)).toEqual({
      kind: "arrow",
      x1: 0,
      y1: 0,
      x2: 30,
      y2: 0,
    });
  });

  it("writes one path for every mark", () => {
    expect(markPath({ kind: "pen", points: [1, 2, 3, 4] })).toBe("M1 2 L3 4");
    expect(markPath({ kind: "rect", x: 1, y: 2, width: 10, height: 5 })).toBe("M1 2 H11 V7 H1 Z");
    expect(markPath({ kind: "ellipse", x: 0, y: 0, width: 10, height: 4 })).toBe(
      "M0 2 A5 2 0 1 0 10 2 A5 2 0 1 0 0 2 Z",
    );
    const arrow = markPath({ kind: "arrow", x1: 0, y1: 0, x2: 40, y2: 0 });
    expect(arrow).toBe("M0 0 L40 0 M29.2 5.2 L40 0 L29.2 -5.2");
  });

  it("maps region px onto a screenshot of its visible part", () => {
    expect(snapshotTransform({ x: 10, y: 0, width: 100, height: 50 }, { width: 200, height: 100 })).toEqual({
      scaleX: 2,
      scaleY: 2,
      offsetX: -20,
      offsetY: -0,
    });
    expect(snapshotTransform({ x: 0, y: 0, width: 0, height: 50 }, { width: 200, height: 100 })).toBeNull();
  });

  it("tells subscribers only about a new value", () => {
    const store = createAnnotateValueStore(1);
    const listener = vi.fn();
    const stop = store.subscribe(listener);
    store.set(1);
    store.set(2);
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
    store.set(3);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.get()).toBe(3);
  });
});
