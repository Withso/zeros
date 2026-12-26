import { describe, expect, it, vi } from "vitest";
import { designSelectionFitRects } from "../design-selected-targets";

it("fits nested selections in world coordinates without including unselected frame bounds", () => {
  const frames = [{ file: "a", x: 500, y: -40, width: 900, height: 700 }, { file: "b", x: 20, y: 60, width: 75, height: 90 }];
  const targets = [{ frame: "a", nodeId: "button" }, { frame: "b" }];
  expect(designSelectionFitRects(targets, frames, () => ({ x: 30, y: 80, width: 44, height: 24 })))
    .toEqual([{ x: 530, y: 40, width: 44, height: 24 }, frames[1]]);
  expect(designSelectionFitRects(targets, frames, () => undefined)).toEqual([]);
});

it("keeps all four affine corners and the pivot when the parent chain is skewed", () => {
  const box = designSelectionBox({
    rect: { x: 10, y: 20, width: 280, height: 240 },
    box: {
      x: 10,
      y: 20,
      width: 100,
      height: 80,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      originX: 0.5,
      originY: 0.5,
    },
    borderCoordinateSpace: [2, 0, 1, 3, 10, 20],
  });
  expect(designSelectionBoxCorners(box)).toEqual([
    { x: 10, y: 20 },
    { x: 210, y: 20 },
    { x: 290, y: 260 },
    { x: expect.closeTo(90, 8), y: 260 },
  ]);
  expect(designSelectionPivot(box)).toEqual({ x: 150, y: 140 });
  expect(designSelectionBoxBounds(box)).toEqual({
    x: 10,
    y: 20,
    width: 280,
    height: 240,
  });
  expect(designSelectionOverlayFrame(box)).toMatchObject({
    left: 10,
    top: 20,
    width: 200,
    height: 80 * Math.sqrt(10),
    affine: [1, 0, 1 / Math.sqrt(10), 3 / Math.sqrt(10)],
  });
});

import {
  DESIGN_ROTATION_CORNERS,
  clampDesignRectPosition,
  clampDesignResizeRect,
  designAuthoredResizeAxis,
  designCanvasPointFromClient,
  designCanvasRectFromPoints,
  designWholeCanvasRect,
  designConstraintGuides,
  designConstraintSides,
  designCssSizeAfterResize,
  designLocalDelta,
  designOriginFraction,
  designOriginTranslationShift,
  designResizeStyleAxes,
  designUnboundResizeHandle,
  designResizeAnchor,
  designResizeLayoutOffset,
  designRotatedResizeOrigin,
  designLayerIsDrawn,
  designSelectionBox,
  designSelectionBoxBounds,
  designSelectionBoxCorners,
  designSelectionOverlayFrame,
  designSelectionPivot,
  designHighResolutionViewportTile,
  designRevealRectViewport,
  designSafeViewportRect,
  designViewportShowsAnyRect,
  designSelectionClickIntent,
  designMeasureSpacing,
  designPointerRotation,
  designWheelDeltaPixels,
  designWheelZoomFactor,
  fitDesignRects,
  resizeDesignRect,
  resizeDesignRectWithinBounds,
  snapDesignRect,
  snapDesignResizeRect,
  retainLiveDesignFrameFiles,
  selectLiveDesignFrameFiles,
  settleDesignFrameGesture,
  zoomDesignViewportAtPoint,
  designFrameBodyPress,
  designMarqueeScope,
  designWholeMoveDelta,
} from "../design-canvas-math";

describe("design canvas viewport math", () => {
  it("caps pointer zoom at 800 percent while preserving its world anchor", () => {
    const view = { zoom: 7, panX: -20, panY: 10 };
    const point = { x: 330, y: 220 };
    const next = zoomDesignViewportAtPoint(view, 20, point);
    expect(next.zoom).toBe(8);
    expect((point.x - next.panX) / next.zoom).toBeCloseTo((point.x - view.panX) / view.zoom);
    expect((point.y - next.panY) / next.zoom).toBeCloseTo((point.y - view.panY) / view.zoom);
    expect(zoomDesignViewportAtPoint(next, 40, point)).toEqual(next);
  });

  it("rebases extreme zoom into one bounded device-resolution viewport tile", () => {
    const zoom = 256;
    const frame = {
      file: "home.html",
      x: 100,
      y: 80,
      width: 1_000,
      height: 700,
    };
    const view = {
      zoom,
      panX: 300 - (frame.x + 505) * zoom,
      panY: 350 - (frame.y + 351) * zoom,
    };

    const tile = designHighResolutionViewportTile({
      frame,
      view,
      viewport: { width: 600, height: 700 },
      devicePixelRatio: 2,
      overscan: 32,
    });

    expect(tile).not.toBeNull();
    expect(tile?.crop.width).toBeCloseTo((600 + 64) / zoom);
    expect(tile?.crop.height).toBeCloseTo((700 + 64) / zoom);
    expect(tile?.outputWidth).toBe(1_328);
    expect(tile?.outputHeight).toBe(1_528);
    expect(tile?.crop.width).toBeLessThan(frame.width / 100);
    expect(tile?.crop.height).toBeLessThan(frame.height / 100);
  });

  it("does not allocate a high-resolution tile for an offscreen frame", () => {
    expect(
      designHighResolutionViewportTile({
        frame: { x: 5_000, y: 5_000, width: 400, height: 300 },
        view: { zoom: 16, panX: 0, panY: 0 },
        viewport: { width: 800, height: 600 },
        devicePixelRatio: 2,
      }),
    ).toBeNull();
  });

  it("oversamples high-zoom viewport tiles even on a 1x display", () => {
    const tile = designHighResolutionViewportTile({
      frame: { x: 0, y: 0, width: 100, height: 100 },
      view: { zoom: 8, panX: 0, panY: 0 },
      viewport: { width: 400, height: 300 },
      devicePixelRatio: 1,
    });

    expect(tile).not.toBeNull();
    expect(tile?.crop).toEqual({ x: 0, y: 0, width: 50, height: 37.5 });
    expect(tile?.outputWidth).toBe(800);
    expect(tile?.outputHeight).toBe(600);
  });

  it("maps insertion gestures through viewport pan and zoom", () => {
    expect(
      designCanvasPointFromClient(
        { x: 380, y: 260 },
        { left: 100, top: 60 },
        { zoom: 0.5, panX: 40, panY: 20 },
      ),
    ).toEqual({ x: 480, y: 360 });
  });

  it("normalizes reverse insertion drags without losing exact bounds", () => {
    expect(
      designCanvasRectFromPoints({ x: 420, y: 300 }, { x: 120, y: 90 }),
    ).toEqual({ x: 120, y: 90, width: 300, height: 210 });
  });

  it("stops a drawn frame at the largest storable size from its first corner", () => {
    expect(
      designCanvasRectFromPoints({ x: 100, y: 50 }, { x: 30_000, y: 400 }, 16_384),
    ).toEqual({ x: 100, y: 50, width: 16_384, height: 350 });
    expect(
      designCanvasRectFromPoints({ x: 0, y: 0 }, { x: -20_000, y: -20_000 }, 16_384),
    ).toEqual({ x: -16_384, y: -16_384, width: 16_384, height: 16_384 });
  });

  it("delays selected-layer click semantics until a group drag is ruled out", () => {
    expect(
      designSelectionClickIntent({
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        detail: 1,
      }),
    ).toBe("toggle");
    expect(
      designSelectionClickIntent({
        shiftKey: false,
        metaKey: true,
        ctrlKey: false,
        detail: 1,
      }),
    ).toBe("deepest");
    expect(
      designSelectionClickIntent({
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        detail: 2,
      }),
    ).toBe("descend");
    expect(
      designSelectionClickIntent({
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        detail: 1,
      }),
    ).toBe("primary");
  });

  it("keeps the world point under the pointer fixed while zooming", () => {
    const previous = { zoom: 0.5, panX: 40, panY: 20 };
    const point = { x: 240, y: 170 };
    const worldBefore = {
      x: (point.x - previous.panX) / previous.zoom,
      y: (point.y - previous.panY) / previous.zoom,
    };

    const next = zoomDesignViewportAtPoint(previous, 1, point);

    expect((point.x - next.panX) / next.zoom).toBe(worldBefore.x);
    expect((point.y - next.panY) / next.zoom).toBe(worldBefore.y);
  });

  it("normalizes pixel, line, and page wheel deltas onto one zoom curve", () => {
    expect(designWheelDeltaPixels(12, 0, 900)).toBe(12);
    expect(designWheelDeltaPixels(3, 1, 900)).toBe(48);
    expect(designWheelDeltaPixels(-0.5, 2, 900)).toBe(-450);
    expect(designWheelDeltaPixels(Number.NaN, 0, 900)).toBe(0);
  });

  it("tracks Chromium's synthesized pinch scale one-to-one", () => {
    // Chromium encodes trackpad pinch as ctrl+wheel with deltaY ≈ -100·ln(s):
    // inverting it must reproduce the native pinch scale exactly.
    const scale = 1.18;
    expect(
      designWheelZoomFactor({
        deltaY: -100 * Math.log(scale),
        deltaMode: 0,
        ctrlKey: true,
        metaKey: false,
        pageHeight: 900,
      }),
    ).toBeCloseTo(scale, 10);
  });

  it("keeps command-scroll zoom on the flatter trackpad scroll curve", () => {
    expect(
      designWheelZoomFactor({
        deltaY: -120,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: true,
        pageHeight: 900,
      }),
    ).toBeCloseTo(Math.exp(120 * 0.002), 10);
    // Meta wins when a pinch-style ctrl flag rides along with it.
    expect(
      designWheelZoomFactor({
        deltaY: -120,
        deltaMode: 0,
        ctrlKey: true,
        metaKey: true,
        pageHeight: 900,
      }),
    ).toBeCloseTo(Math.exp(120 * 0.002), 10);
  });

  it("clamps one physical ctrl-wheel notch to a familiar zoom step", () => {
    // A discrete mouse notch reports |deltaY| ≈ 120; unclamped pinch math
    // would jump 3.3× per detent.
    expect(
      designWheelZoomFactor({
        deltaY: -120,
        deltaMode: 0,
        ctrlKey: true,
        metaKey: false,
        pageHeight: 900,
      }),
    ).toBeCloseTo(Math.exp(0.3), 10);
    expect(
      designWheelZoomFactor({
        deltaY: 120,
        deltaMode: 0,
        ctrlKey: true,
        metaKey: false,
        pageHeight: 900,
      }),
    ).toBeCloseTo(Math.exp(-0.3), 10);
    // Command-scroll bursts keep their historical ±4 exponent guard.
    expect(
      designWheelZoomFactor({
        deltaY: -8_000,
        deltaMode: 0,
        ctrlKey: false,
        metaKey: true,
        pageHeight: 900,
      }),
    ).toBeCloseTo(Math.exp(4), 10);
  });

  it("gives pinch deltas five times the proximity of command-scroll", () => {
    const pinch = designWheelZoomFactor({
      deltaY: -12,
      deltaMode: 0,
      ctrlKey: true,
      metaKey: false,
      pageHeight: 900,
    });
    const scroll = designWheelZoomFactor({
      deltaY: -12,
      deltaMode: 0,
      ctrlKey: false,
      metaKey: true,
      pageHeight: 900,
    });
    expect(Math.log(pinch) / Math.log(scroll)).toBeCloseTo(5, 10);
  });

  it("fits an offset frame into the viewport and centers its bounds", () => {
    const fit = fitDesignRects(
      [{ x: 200, y: 100, width: 1_440, height: 900 }],
      { width: 1_000, height: 700 },
      50,
    );

    expect(fit).not.toBeNull();
    expect(fit!.zoom).toBeCloseTo(0.625);
    expect(200 * fit!.zoom + fit!.panX).toBeCloseTo(50);
    expect(100 * fit!.zoom + fit!.panY).toBeCloseTo(68.75);
  });

  it("returns null for an empty canvas and clamps extreme fits", () => {
    expect(fitDesignRects([], { width: 1_000, height: 700 })).toBeNull();
    expect(
      fitDesignRects([{ x: 0, y: 0, width: 10, height: 10 }], {
        width: 1_000,
        height: 700,
      }),
    ).toEqual({ zoom: 8, panX: 460, panY: 310 });
  });

  it("keeps a bounded live iframe window around the viewport and selection", () => {
    const frames = Array.from({ length: 30 }, (_, index) => ({
      file: `frame-${index}.html`,
      x: index * 500,
      y: 0,
      width: 400,
      height: 300,
    }));
    const live = selectLiveDesignFrameFiles({
      frames,
      viewport: { width: 1_000, height: 700 },
      view: { zoom: 1, panX: 0, panY: 0 },
      selectedFrame: "frame-29.html",
      maxLive: 6,
    });

    expect(live.size).toBe(6);
    expect(live.has("frame-0.html")).toBe(true);
    expect(live.has("frame-1.html")).toBe(true);
    expect(live.has("frame-29.html")).toBe(true);

    const panned = selectLiveDesignFrameFiles({
      frames,
      viewport: { width: 1_000, height: 700 },
      view: { zoom: 1, panX: -5_000, panY: 0 },
      selectedFrame: null,
      maxLive: 4,
    });
    expect(panned.has("frame-10.html")).toBe(true);
    expect(panned.has("frame-0.html")).toBe(false);

    // A frame the Layers panel holds open needs its runtime to answer with a
    // tree, so that demand ranks with the selection instead of with distance.
    const withOpenLayers = selectLiveDesignFrameFiles({
      frames,
      viewport: { width: 1_000, height: 700 },
      view: { zoom: 1, panX: -5_000, panY: 0 },
      selectedFrame: null,
      maxLive: 4,
      requiredFiles: ["frame-0.html", "missing.html"],
    });
    expect(withOpenLayers.has("frame-0.html")).toBe(true);
    expect(withOpenLayers.has("missing.html")).toBe(false);
    expect(withOpenLayers.size).toBe(4);
  });

  it("paints small pictured frames as pictures instead of live documents", () => {
    const frames = [
      { file: "pictured.html", x: 0, y: 0, width: 1_440, height: 900 },
      { file: "unpictured.html", x: 1_600, y: 0, width: 1_440, height: 900 },
      { file: "selected.html", x: 3_200, y: 0, width: 1_440, height: 900 },
    ];
    // Zoomed out: 1440 × 0.1 × 2 = 288 device pixels, inside one overview picture.
    const zoomedOut = selectLiveDesignFrameFiles({
      frames,
      viewport: { width: 1_000, height: 700 },
      view: { zoom: 0.1, panX: 0, panY: 0 },
      selectedFrame: "selected.html",
      maxLive: 12,
      pictured: new Set(["pictured.html", "selected.html"]),
      devicePixelRatio: 2,
    });
    expect([...zoomedOut].sort()).toEqual(["selected.html", "unpictured.html"]);
    // Painted larger than an overview picture, the frame is live again.
    const zoomedIn = selectLiveDesignFrameFiles({
      frames,
      viewport: { width: 1_000, height: 700 },
      view: { zoom: 0.3, panX: 0, panY: 0 },
      selectedFrame: null,
      maxLive: 12,
      pictured: new Set(["pictured.html"]),
      devicePixelRatio: 2,
    });
    expect(zoomedIn.has("pictured.html")).toBe(true);
  });

  it("does not fill unused live slots with distant heavy documents", () => {
    const frames = Array.from({ length: 1000 }, (_, index) => ({
      file: `frame-${index}.html`,
      x: index * 10_000,
      y: 0,
      width: 400,
      height: 300,
    }));
    expect([
      ...selectLiveDesignFrameFiles({
        frames,
        viewport: { width: 1000, height: 700 },
        view: { zoom: 1, panX: 0, panY: 0 },
        selectedFrame: null,
        maxLive: 12,
      }),
    ]).toEqual(["frame-0.html"]);
  });

  it("retains a bounded live iframe window while the design surface is hidden", () => {
    const previous = new Set(["frame-0.html", "frame-1.html", "removed.html"]);
    const retained = retainLiveDesignFrameFiles({
      previous,
      available: ["frame-0.html", "frame-1.html", "frame-2.html"],
      active: false,
      maxLive: 2,
      next: new Set(),
    });

    expect([...retained]).toEqual(["frame-0.html", "frame-1.html"]);
    expect(retained.size).toBeLessThanOrEqual(2);
  });

  it("repaints the committed geometry even when clamping returns the start", async () => {
    const start = { x: 1_000_000, y: 0, w: 400, h: 300, z: 0 };
    const paint = vi.fn();

    await expect(
      settleDesignFrameGesture(Promise.resolve(start), start, paint),
    ).resolves.toEqual(start);
    expect(paint).toHaveBeenCalledWith(start);
  });

  it("resizes every edge without losing the opposite anchor", () => {
    const start = { x: 100, y: 80, width: 240, height: 160 };

    expect(resizeDesignRect(start, -20, 12, "w")).toEqual({
      x: 80,
      y: 80,
      width: 260,
      height: 160,
    });
    expect(resizeDesignRect(start, 30, -20, "ne")).toEqual({
      x: 100,
      y: 60,
      width: 270,
      height: 180,
    });
  });

  it("supports aspect-locked and center-based direct resize", () => {
    const start = { x: 100, y: 100, width: 200, height: 100 };

    expect(resizeDesignRect(start, 40, 5, "se", { keepAspect: true })).toEqual({
      x: 100,
      y: 100,
      width: 240,
      height: 120,
    });
    expect(resizeDesignRect(start, 20, 10, "se", { fromCenter: true })).toEqual(
      { x: 80, y: 90, width: 240, height: 120 },
    );
  });

  it("keeps the center and aspect ratio stable when resize reaches a minimum", () => {
    expect(
      resizeDesignRect({ x: 10, y: 20, width: 100, height: 80 }, 200, 0, "w", {
        fromCenter: true,
        minWidth: 24,
      }),
    ).toEqual({ x: 48, y: 20, width: 24, height: 80 });

    expect(
      resizeDesignRect({ x: 0, y: 0, width: 200, height: 50 }, -180, 0, "e", {
        keepAspect: true,
        minWidth: 24,
        minHeight: 20,
      }),
    ).toEqual({ x: 0, y: 15, width: 80, height: 20 });
  });

  it("clamps resize at a usable minimum while keeping the dragged edge", () => {
    expect(
      resizeDesignRect({ x: 10, y: 20, width: 100, height: 80 }, 200, 0, "w", {
        minWidth: 24,
      }),
    ).toEqual({ x: 86, y: 20, width: 24, height: 80 });
  });

  it("stops a resize at the largest storable size without moving the anchor", () => {
    const limits = { maxWidth: 16_384, maxHeight: 16_384 };
    const tall = { x: 0, y: 0, width: 100, height: 16_000 };

    expect(resizeDesignRect(tall, 0, 1_000, "s", limits)).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 16_384,
    });
    expect(resizeDesignRect(tall, 0, -1_000, "n", limits)).toEqual({
      x: 0,
      y: -384,
      width: 100,
      height: 16_384,
    });
    expect(
      resizeDesignRect(tall, 0, 1_000, "s", { ...limits, fromCenter: true }),
    ).toEqual({ x: 0, y: -192, width: 100, height: 16_384 });
    expect(
      resizeDesignRect(
        { x: 0, y: 0, width: 8_000, height: 16_000 },
        0,
        1_000,
        "se",
        { ...limits, keepAspect: true },
      ),
    ).toEqual({ x: 0, y: 0, width: 8_192, height: 16_384 });
    // Snapping runs after the pointer math and must not push past the limit.
    expect(
      clampDesignResizeRect(
        { x: -10, y: 0, width: 16_400, height: 100 },
        "w",
        limits,
      ),
    ).toEqual({ x: 6, y: 0, width: 16_384, height: 100 });
    expect(
      clampDesignResizeRect(
        { x: 0, y: 0, width: 100, height: 16_390 },
        "s",
        limits,
      ),
    ).toEqual({ x: 0, y: 0, width: 100, height: 16_384 });
  });

  it("keeps a resized frame's origin within the storable coordinates", () => {
    // A west resize past -1,000,000 stops there and keeps the right edge.
    expect(
      clampDesignRectPosition(
        { x: -1_000_050, y: 10, width: 200, height: 100 },
        1_000_000,
      ),
    ).toEqual({ x: -1_000_000, y: 10, width: 150, height: 100 });
    expect(
      clampDesignRectPosition(
        { x: 1_000_020, y: -1_000_001, width: 50, height: 40 },
        1_000_000,
      ),
    ).toEqual({ x: 1_000_000, y: -1_000_000, width: 50, height: 39 });
    const inside = { x: 5, y: 6, width: 7, height: 8 };
    expect(clampDesignRectPosition(inside, 1_000_000)).toBe(inside);
  });

  it("knows when the camera shows none of a canvas's frames", () => {
    const viewport = { width: 800, height: 600 };
    const frames = [
      { x: 0, y: 0, width: 1_440, height: 900 },
      { x: 1_560, y: 0, width: 1_440, height: 900 },
    ];
    expect(
      designViewportShowsAnyRect({ zoom: 0.5, panX: 0, panY: 0 }, viewport, frames),
    ).toBe(true);
    // Parked far away, e.g. after zooming around a 16,384 px frame.
    expect(
      designViewportShowsAnyRect(
        { zoom: 0.05, panX: -40_000, panY: -30_000 },
        viewport,
        frames,
      ),
    ).toBe(false);
    // In view but only a couple of pixels on screen is not "shown".
    expect(
      designViewportShowsAnyRect(
        { zoom: 0.02, panX: 0, panY: 0 },
        viewport,
        [{ x: 0, y: 0, width: 100, height: 100 }],
      ),
    ).toBe(false);
    expect(designViewportShowsAnyRect({ zoom: 1, panX: 0, panY: 0 }, viewport, [])).toBe(
      true,
    );
  });

  it("reveals an off-screen frame without moving one already in view", () => {
    const viewport = { width: 800, height: 600 };
    const view = { zoom: 0.5, panX: 0, panY: 0 };
    // Visible (even partly): the camera stays.
    expect(
      designRevealRectViewport(view, viewport, {
        x: 1_500,
        y: 1_100,
        width: 400,
        height: 300,
      }),
    ).toBeNull();
    // Off to the right at a size that fits: centered at the same zoom.
    expect(
      designRevealRectViewport(view, viewport, {
        x: 4_000,
        y: 0,
        width: 400,
        height: 300,
      }),
    ).toEqual({ zoom: 0.5, panX: -1_700, panY: 225 });
    // Too large (or too small) to read at this zoom: fitted instead.
    expect(
      designRevealRectViewport(
        { zoom: 0.02, panX: -5_000, panY: 0 },
        viewport,
        { x: 0, y: 0, width: 400, height: 300 },
      ),
    ).toEqual(
      fitDesignRects([{ x: 0, y: 0, width: 400, height: 300 }], viewport),
    );
  });

  it("fits, reveals, and judges visibility inside the canvas the chrome leaves", () => {
    // A 1200×800 canvas with the floating Layers + Inspector panel covering
    // its right 300px and the directory pill / tool rail along top and left.
    const viewport = { width: 1_200, height: 800 };
    const insets = { top: 48, right: 300, bottom: 0, left: 48 };
    expect(designSafeViewportRect(viewport, insets)).toEqual({
      x: 48,
      y: 48,
      width: 852,
      height: 752,
    });

    // Fitting centres the content in the uncovered area, not under the panel.
    const fit = fitDesignRects(
      [{ x: 0, y: 0, width: 1_440, height: 900 }],
      viewport,
      64,
      insets,
    )!;
    const left = fit.panX;
    const right = 1_440 * fit.zoom + fit.panX;
    expect(left).toBeGreaterThanOrEqual(48 + 64 - 0.001);
    expect(right).toBeLessThanOrEqual(900 - 64 + 0.001);
    expect((left + right) / 2).toBeCloseTo(48 + 852 / 2);
    // Without insets the old full-viewport fit is unchanged.
    expect(fitDesignRects([{ x: 0, y: 0, width: 1_440, height: 900 }], viewport)).toEqual(
      fitDesignRects(
        [{ x: 0, y: 0, width: 1_440, height: 900 }],
        viewport,
        64,
        { top: 0, right: 0, bottom: 0, left: 0 },
      ),
    );

    // A frame parked entirely behind the panel is not "shown" to the user...
    const view = { zoom: 1, panX: 0, panY: 0 };
    const hidden = { x: 950, y: 100, width: 200, height: 200 };
    expect(designViewportShowsAnyRect(view, viewport, [hidden])).toBe(true);
    expect(designViewportShowsAnyRect(view, viewport, [hidden], insets)).toBe(
      false,
    );
    // ...so revealing it centres it in the visible canvas at the same zoom.
    expect(designRevealRectViewport(view, viewport, hidden, 64, insets)).toEqual({
      zoom: 1,
      panX: 48 + 852 / 2 - 1_050,
      panY: 48 + 752 / 2 - 200,
    });
  });

  it("ignores chrome that would leave only a sliver of canvas", () => {
    // A narrow window: the panel covers nearly all of the width. Fitting
    // into the remaining 60px would be useless, so the axis uses it all.
    expect(
      designSafeViewportRect(
        { width: 400, height: 600 },
        { top: 48, right: 340, bottom: 0, left: 0 },
      ),
    ).toEqual({ x: 0, y: 48, width: 400, height: 552 });
    // Corrupt measurements never produce negative or NaN geometry.
    expect(
      designSafeViewportRect(
        { width: 400, height: 600 },
        { top: Number.NaN, right: -20, bottom: 10_000, left: 0 },
      ),
    ).toEqual({ x: 0, y: 0, width: 400, height: 600 });
  });

  it("projects every selected child through a group resize", () => {
    const source = { x: 100, y: 80, width: 300, height: 200 };
    const resized = { x: 40, y: 50, width: 600, height: 100 };

    expect(
      resizeDesignRectWithinBounds(
        { x: 150, y: 100, width: 80, height: 40 },
        source,
        resized,
      ),
    ).toEqual({ x: 140, y: 60, width: 160, height: 20 });
    expect(
      resizeDesignRectWithinBounds(
        { x: 350, y: 240, width: 50, height: 40 },
        source,
        resized,
      ),
    ).toEqual({ x: 540, y: 130, width: 100, height: 20 });
  });

  it("converts an outer-box resize into the matching computed CSS size", () => {
    // A 120px border box may contain a 96px computed content width. Growing
    // the box by 30px should author 126px, not the 150px outer dimension.
    expect(designCssSizeAfterResize("96px", 120, 150)).toBe(126);
    expect(designCssSizeAfterResize("auto", 120, 90)).toBe(90);
    expect(designCssSizeAfterResize("4px", 20, 0)).toBe(0);
  });

  it("authors only the dimensions controlled by the active resize edge", () => {
    expect(designResizeStyleAxes("e")).toEqual({ width: true, height: false });
    // An axis a control drives is not resized from a handle.
    expect(designUnboundResizeHandle("se", { width: true, height: false })).toBe("s");
    expect(designUnboundResizeHandle("nw", { width: false, height: true })).toBe("w");
    expect(designUnboundResizeHandle("e", { width: true, height: false })).toBeNull();
    expect(designUnboundResizeHandle("ne", { width: false, height: false })).toBe("ne");
    expect(designResizeStyleAxes("n")).toEqual({ width: false, height: true });
    expect(designResizeStyleAxes("sw")).toEqual({ width: true, height: true });
  });

  it("keeps degenerate group axes finite while translating them", () => {
    expect(
      resizeDesignRectWithinBounds(
        { x: 20, y: 40, width: 10, height: 20 },
        { x: 20, y: 40, width: 0, height: 0 },
        { x: 80, y: 90, width: 0, height: 0 },
      ),
    ).toEqual({ x: 80, y: 90, width: 10, height: 20 });
  });

  it("snaps the nearest moving edges and centers without changing size", () => {
    expect(
      snapDesignRect(
        { x: 97, y: 128, width: 40, height: 20 },
        [{ x: 100, y: 100, width: 100, height: 80 }],
        5,
      ),
    ).toEqual({
      rect: { x: 100, y: 130, width: 40, height: 20 },
      guides: { x: 100, y: 140 },
    });
  });

  it("snaps only the actively resized edges to sibling axes", () => {
    expect(
      snapDesignResizeRect(
        { x: 40, y: 52, width: 157, height: 95 },
        "se",
        [{ x: 200, y: 40, width: 100, height: 110 }],
        5,
      ),
    ).toEqual({
      rect: { x: 40, y: 52, width: 160, height: 98 },
      guides: { x: 200, y: 150 },
    });

    expect(
      snapDesignResizeRect(
        { x: 103, y: 52, width: 94, height: 95 },
        "w",
        [{ x: 0, y: 40, width: 100, height: 110 }],
        5,
      ),
    ).toEqual({
      rect: { x: 100, y: 52, width: 97, height: 95 },
      guides: { x: 100 },
    });
  });

  it("measures all four inset distances on the inner box's center axes", () => {
    expect(
      designMeasureSpacing(
        { x: 100, y: 80, width: 60, height: 40 },
        { x: 0, y: 0, width: 400, height: 300 },
      ),
    ).toEqual({
      lines: [
        {
          side: "left",
          axis: "horizontal",
          x: 0,
          y: 100,
          length: 100,
          distance: 100,
        },
        {
          side: "right",
          axis: "horizontal",
          x: 160,
          y: 100,
          length: 240,
          distance: 240,
        },
        {
          side: "top",
          axis: "vertical",
          x: 130,
          y: 0,
          length: 80,
          distance: 80,
        },
        {
          side: "bottom",
          axis: "vertical",
          x: 130,
          y: 120,
          length: 180,
          distance: 180,
        },
      ],
      extensions: [],
    });
    // Measuring into an owned child inverts containment but keeps the same
    // four inset readings, anchored on the child's center axes.
    expect(
      designMeasureSpacing(
        { x: 0, y: 0, width: 400, height: 300 },
        { x: 50, y: 50, width: 100, height: 100 },
      ).lines.map(({ side, distance }) => ({ side, distance })),
    ).toEqual([
      { side: "left", distance: 50 },
      { side: "right", distance: 250 },
      { side: "top", distance: 50 },
      { side: "bottom", distance: 150 },
    ]);
  });

  it("measures the gap to a disjoint neighbor and projects its edges", () => {
    expect(
      designMeasureSpacing(
        { x: 100, y: 100, width: 80, height: 60 },
        { x: 300, y: 220, width: 100, height: 50 },
      ),
    ).toEqual({
      lines: [
        {
          side: "right",
          axis: "horizontal",
          x: 180,
          y: 130,
          length: 120,
          distance: 120,
        },
        {
          side: "bottom",
          axis: "vertical",
          x: 140,
          y: 160,
          length: 60,
          distance: 60,
        },
      ],
      extensions: [
        { axis: "vertical", x: 300, y: 130, length: 90 },
        { axis: "horizontal", x: 140, y: 220, length: 160 },
      ],
    });
  });

  it("measures same-side edge deltas when the boxes overlap on an axis", () => {
    expect(
      designMeasureSpacing(
        { x: 100, y: 100, width: 100, height: 80 },
        { x: 140, y: 60, width: 200, height: 200 },
      ),
    ).toEqual({
      lines: [
        {
          side: "left",
          axis: "horizontal",
          x: 100,
          y: 140,
          length: 40,
          distance: 40,
        },
        {
          side: "right",
          axis: "horizontal",
          x: 200,
          y: 140,
          length: 140,
          distance: 140,
        },
        {
          side: "top",
          axis: "vertical",
          x: 150,
          y: 60,
          length: 40,
          distance: 40,
        },
        {
          side: "bottom",
          axis: "vertical",
          x: 150,
          y: 180,
          length: 80,
          distance: 80,
        },
      ],
      extensions: [],
    });
  });

  it("normalizes pointer rotation across the angle seam and supports snapping", () => {
    const center = { x: 100, y: 100 };
    expect(
      designPointerRotation(center, { x: 99, y: 90 }, { x: 101, y: 90 }),
    ).toBeCloseTo(11.421, 3);
    expect(
      designPointerRotation(center, { x: 100, y: 80 }, { x: 117, y: 90 }, 15),
    ).toBe(60);
  });
});

describe("design rotated selection geometry", () => {
  const upright = {
    x: 100,
    y: 50,
    width: 200,
    height: 100,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    originX: 0.5,
    originY: 0.5,
  };

  it("tells a layer without a place from one that is only small", () => {
    const nowhere = { x: 0, y: 0, width: 0, height: 0 };
    // "100%" of a hidden layer reaches us as 100.
    expect(designLayerIsDrawn({ rect: nowhere, box: { width: 100, height: 80 }, styles: { display: "none" } })).toBe(false);
    // A layer in a hidden parent is not hidden itself.
    expect(designLayerIsDrawn({ rect: nowhere, box: { width: 100, height: 0 }, styles: { display: "flex" } })).toBe(false);
    expect(designLayerIsDrawn({ rect: nowhere, box: { width: 0, height: 0 }, styles: { display: "block" } })).toBe(true);
    expect(designLayerIsDrawn({ rect: { ...nowhere, y: 20 }, box: { width: 100, height: 80 } })).toBe(true);
    expect(designLayerIsDrawn({ rect: { ...nowhere, width: 100, height: 80 }, box: { width: 100, height: 80 } })).toBe(true);
  });

  it("falls back to the axis-aligned rect and its computed pivot", () => {
    expect(
      designSelectionBox({
        rect: { x: 12, y: 20, width: 200, height: 80 },
        styles: { transformOrigin: "50px 20px" },
      }),
    ).toEqual({
      x: 12,
      y: 20,
      width: 200,
      height: 80,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      originX: 0.25,
      originY: 0.25,
    });
    // A runtime-reported box always wins over the rect.
    expect(
      designSelectionBox({
        rect: { x: 0, y: 0, width: 10, height: 10 },
        box: { ...upright, rotation: 30 },
      }).rotation,
    ).toBe(30);
  });

  it("anchors a rotated overlay on the pivot a rotation cannot move", () => {
    // An upright box needs no compensation at all, so existing placement and
    // every geometry assertion built on it stay byte-identical.
    expect(designSelectionOverlayFrame(upright)).toEqual({
      left: 100,
      top: 50,
      width: 200,
      height: 100,
      rotation: 0,
      pivotX: 100,
      pivotY: 50,
    });
    // Rotating about the center: the overlay's own box shifts so that rotating
    // it about the same pivot reproduces the painted shape.
    const turned = designSelectionOverlayFrame({ ...upright, rotation: 90 });
    expect(turned.left).toBeCloseTo(100 + (-50 - 100), 6);
    expect(turned.top).toBeCloseTo(50 + (100 - 50), 6);
    // A corner pivot leaves the box exactly where the element's corner is.
    expect(
      designSelectionOverlayFrame({
        ...upright,
        rotation: 37,
        originX: 0,
        originY: 0,
      }),
    ).toMatchObject({ left: 100, top: 50, pivotX: 0, pivotY: 0 });
    // Painted size folds in scale, so handles and labels stay undistorted.
    expect(
      designSelectionOverlayFrame({ ...upright, scaleX: 2, scaleY: 0.5 }),
    ).toMatchObject({ width: 400, height: 50 });
  });

  it("places rotated corners and the pivot in frame coordinates", () => {
    const corners = designSelectionBoxCorners({ ...upright, rotation: 90 });
    expect(corners[0]).toEqual({ x: 100, y: 50 });
    expect(corners[1]?.x).toBeCloseTo(100, 6);
    expect(corners[1]?.y).toBeCloseTo(250, 6);
    expect(corners[2]?.x).toBeCloseTo(0, 6);
    expect(corners[2]?.y).toBeCloseTo(250, 6);
    expect(designSelectionPivot(upright)).toEqual({ x: 200, y: 100 });
    const pivot = designSelectionPivot({ ...upright, rotation: 180 });
    expect(pivot.x).toBeCloseTo(0, 6);
    expect(pivot.y).toBeCloseTo(0, 6);
  });

  it("rotates pointer deltas into the element's own axes", () => {
    const local = designLocalDelta({ x: 10, y: 0 }, 90);
    expect(local.x).toBeCloseTo(0, 6);
    expect(local.y).toBeCloseTo(-10, 6);
    expect(designLocalDelta({ x: 3, y: -4 }, 0)).toEqual({ x: 3, y: -4 });
  });

  it("snaps a dragged pivot to the nine standard anchors", () => {
    // Coordinates are box-local: the caller un-rotates the pointer first.
    expect(designOriginFraction(upright, { x: 4, y: -2 }, 6)).toEqual({
      originX: 0,
      originY: 0,
      snappedX: true,
      snappedY: true,
    });
    expect(designOriginFraction(upright, { x: 150, y: 48 }, 6)).toEqual({
      originX: 0.75,
      originY: 0.5,
      snappedX: false,
      snappedY: true,
    });
    // No tolerance means no snapping, and a pivot may leave its box.
    expect(designOriginFraction(upright, { x: -100, y: 250 })).toEqual({
      originX: -0.5,
      originY: 2.5,
      snappedX: false,
      snappedY: false,
    });
    // An origin cannot orbit arbitrarily far from the box it turns.
    expect(designOriginFraction(upright, { x: 100_000, y: -100_000 })).toEqual({
      originX: 4,
      originY: -3,
      snappedX: false,
      snappedY: false,
    });
  });

  it("compensates a moved pivot so the element itself does not move", () => {
    const identity = designOriginTranslationShift({
      width: 200,
      height: 100,
      originX: 0.5,
      originY: 0.5,
      nextOriginX: 0,
      nextOriginY: 0,
      transform: { rotate: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    // With no transform there is nothing to compensate.
    expect(identity.x).toBeCloseTo(0, 6);
    expect(identity.y).toBeCloseTo(0, 6);
    // Under a quarter turn, (I - R)(origin - next) rotates the pivot delta.
    const quarter = designOriginTranslationShift({
      width: 200,
      height: 100,
      originX: 0.5,
      originY: 0.5,
      nextOriginX: 0,
      nextOriginY: 0,
      transform: { rotate: 90, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    expect(quarter.x).toBeCloseTo(150, 6);
    expect(quarter.y).toBeCloseTo(-50, 6);
  });

  it("recovers the held anchor from an unrotated resize result", () => {
    const start = { x: 0, y: 0, width: 200, height: 100 };
    // Dragging the north-west handle out by 60 × 30 holds the south-east corner.
    expect(
      designResizeAnchor(start, resizeDesignRect(start, -60, -30, "nw")),
    ).toEqual({ x: 1, y: 1 });
    expect(
      designResizeAnchor(start, resizeDesignRect(start, 60, 30, "se")),
    ).toEqual({ x: 0, y: 0 });
    // Option-resize holds the center on both axes.
    expect(
      designResizeAnchor(
        start,
        resizeDesignRect(start, 60, 30, "se", { fromCenter: true }),
      ),
    ).toEqual({ x: 0.5, y: 0.5 });
    // Shift-resize from an edge handle changes the untouched axis about its
    // center, which the recovered anchor reports rather than assumes.
    expect(
      designResizeAnchor(
        start,
        resizeDesignRect(start, 60, 0, "e", { keepAspect: true }),
      ),
    ).toEqual({ x: 0, y: 0.5 });
  });

  it("keeps the pinned corner still while a rotated box resizes", () => {
    // Unrotated, growing from the south-east handle leaves the box position
    // alone; growing from the north-west moves it by the growth.
    expect(
      designRotatedResizeOrigin({
        box: upright,
        anchor: { x: 0, y: 0 },
        width: 260,
        height: 130,
      }),
    ).toEqual({ x: 100, y: 50 });
    expect(
      designRotatedResizeOrigin({
        box: upright,
        anchor: { x: 1, y: 1 },
        width: 260,
        height: 130,
      }),
    ).toEqual({ x: 40, y: 20 });
    // Rotated a quarter turn, that same growth moves the box along the
    // element's own axes instead of the screen's.
    const box = { ...upright, rotation: 90 };
    const turned = designRotatedResizeOrigin({
      box,
      anchor: { x: 1, y: 1 },
      width: 260,
      height: 130,
    });
    expect(turned.x).toBeCloseTo(130, 6);
    expect(turned.y).toBeCloseTo(-10, 6);
    // Independent check: the pinned corner has not moved on canvas.
    const pinned = designSelectionBoxCorners(box)[2];
    const resized = designSelectionBoxCorners({
      ...box,
      x: turned.x,
      y: turned.y,
      width: 260,
      height: 130,
    })[2];
    expect(resized?.x).toBeCloseTo(pinned?.x ?? Number.NaN, 6);
    expect(resized?.y).toBeCloseTo(pinned?.y ?? Number.NaN, 6);
  });

  it("cancels the drift a transformed element picks up while resizing", () => {
    const shared = {
      anchor: { x: 1, y: 1 },
      originX: 0.5,
      originY: 0.5,
      deltaWidth: 60,
      deltaHeight: 30,
    };
    // Without a transform this is exactly the offset the old resize authored.
    expect(
      designResizeLayoutOffset({
        ...shared,
        transform: { rotate: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      }),
    ).toEqual({ x: -60, y: -30 });
    // Quarter-turned about its center, a 200×100 box grown by 60×30 from the
    // north-west handle must author (-15, -45) to hold its far corner: the
    // element's own painted anchor sits at (50, 150) before and after.
    const rotated = designResizeLayoutOffset({
      ...shared,
      transform: { rotate: 90, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    expect(rotated.x).toBeCloseTo(-15, 6);
    expect(rotated.y).toBeCloseTo(-45, 6);
    // A pivot on the anchored corner leaves nothing to cancel: the element
    // grows away from exactly the point it turns about.
    const pinnedPivot = designResizeLayoutOffset({
      ...shared,
      originX: 1,
      originY: 1,
      transform: { rotate: 90, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    expect(pinnedPivot.x).toBeCloseTo(-60, 6);
    expect(pinnedPivot.y).toBeCloseTo(-30, 6);
  });

  it("spans a rotated box with its own bounding box", () => {
    expect(designSelectionBoxBounds(upright)).toEqual({
      x: 100,
      y: 50,
      width: 200,
      height: 100,
    });
    const turned = designSelectionBoxBounds({ ...upright, rotation: 90 });
    expect(turned.x).toBeCloseTo(0, 6);
    expect(turned.y).toBeCloseTo(50, 6);
    expect(turned.width).toBeCloseTo(100, 6);
    expect(turned.height).toBeCloseTo(200, 6);
  });

  it("reads constraints off the CSS that actually pins the element", () => {
    // Offsets do not apply to a static box; flow anchors it to the start edges.
    expect(
      designConstraintSides({
        position: "static",
        authored: ["right", "bottom"],
      }),
    ).toEqual({ horizontal: ["left"], vertical: ["top"] });
    // A relative box computes both offsets of an axis symmetrically, so only the
    // authored side is a real constraint.
    expect(
      designConstraintSides({
        position: "relative",
        authored: ["right", "top"],
        styles: { left: "-20px", right: "20px", top: "8px", bottom: "-8px" },
      }),
    ).toEqual({ horizontal: ["right"], vertical: ["top"] });
    // Pinning both sides stretches the element with its parent.
    expect(
      designConstraintSides({
        position: "absolute",
        authored: ["left", "right", "bottom"],
      }),
    ).toEqual({ horizontal: ["left", "right"], vertical: ["bottom"] });
    // Without authored provenance, a resolved offset still reads as a pin, and
    // an axis with no inset stays at its static position with no run.
    expect(
      designConstraintSides({
        position: "absolute",
        styles: { left: "auto", right: "12px", top: "auto", bottom: "auto" },
      }),
    ).toEqual({ horizontal: ["right"], vertical: [] });
    // An authored inset shorthand pins the sides it sets: the runtime reports
    // them as longhands, since an auto inset computes to its used length.
    expect(
      designConstraintSides({
        position: "absolute",
        authored: ["inset", "right", "bottom"],
        styles: { left: "470px", right: "30px", top: "180px", bottom: "40px" },
      }),
    ).toEqual({ horizontal: ["right"], vertical: ["bottom"] });
    expect(
      designConstraintSides({
        position: "absolute",
        authored: ["inset"],
        styles: { left: "40px", right: "30px", top: "50px", bottom: "40px" },
      }),
    ).toEqual({ horizontal: ["left", "right"], vertical: ["top", "bottom"] });
  });

  it("measures constraint runs to the pinned parent edges only", () => {
    const parent = { x: 0, y: 0, width: 500, height: 400 };
    const bounds = { x: 100, y: 50, width: 200, height: 100 };
    expect(
      designConstraintGuides(bounds, parent, {
        horizontal: ["right"],
        vertical: ["bottom"],
      }),
    ).toEqual([
      { side: "right", axis: "horizontal", x: 300, y: 100, length: 200 },
      { side: "bottom", axis: "vertical", x: 200, y: 150, length: 250 },
    ]);
    expect(
      designConstraintGuides(bounds, parent, {
        horizontal: ["left", "right"],
        vertical: ["top"],
      }),
    ).toEqual([
      { side: "left", axis: "horizontal", x: 0, y: 100, length: 100 },
      { side: "right", axis: "horizontal", x: 300, y: 100, length: 200 },
      { side: "top", axis: "vertical", x: 200, y: 0, length: 50 },
    ]);
    // An element outside its parent reports no negative run.
    expect(
      designConstraintGuides({ x: -40, y: 50, width: 20, height: 20 }, parent, {
        horizontal: ["left"],
        vertical: [],
      }),
    ).toEqual([{ side: "left", axis: "horizontal", x: 0, y: 60, length: 0 }]);
  });

  it("ignores reset insets and follows explicit designer pins", () => {
    expect(
      designConstraintSides({
        position: "absolute",
        authored: ["left", "right", "top", "bottom"],
        styles: { left: "auto", right: "20px", top: "30px", bottom: "auto" },
      }),
    ).toEqual({ horizontal: ["right"], vertical: ["top"] });
    expect(
      designConstraintSides({
        position: "absolute",
        styles: { "--zeros-layout-x": "center", "--zeros-layout-y": "end" },
      }),
    ).toEqual({
      horizontal: [],
      vertical: ["bottom"],
      // A Center pin has no edge run; the canvas marks its axis instead.
      center: { x: true, y: false },
    });
  });

  it("lists the rotation corners clockwise from the top left", () => {
    expect(DESIGN_ROTATION_CORNERS.map((corner) => corner.corner)).toEqual([
      "nw",
      "ne",
      "se",
      "sw",
    ]);
  });
});

describe("designAuthoredResizeAxis", () => {
  /** The reported shake: dragging the west edge of a box whose layout offset and
   * width are both fractional used to move the anchored east edge a whole pixel
   * back and forth, twice per pixel of travel. */
  it("holds the edge the pointer is not dragging exactly still", () => {
    const offset = 10.34;
    const size = 137.21;
    const edges = new Set<number>();
    for (let travel = 0; travel > -6; travel -= 0.15) {
      const axis = designAuthoredResizeAxis({
        offset,
        size,
        startTravel: travel,
        endTravel: 0,
        authorsOffset: true,
      });
      edges.add(axis.offset + axis.size);
      // Both authored values are whole pixels.
      expect(axis.offset).toBe(Math.round(axis.offset));
      expect(axis.size).toBe(Math.round(axis.size));
    }
    expect(edges.size).toBe(1);
  });

  it("keeps the dragged edge monotone in its own travel", () => {
    const sizes = [0, -0.4, -0.9, -1.6, -2.2, -3.1].map(
      (travel) =>
        designAuthoredResizeAxis({
          offset: 10.34,
          size: 137.21,
          startTravel: travel,
          endTravel: 0,
          authorsOffset: true,
        }).size,
    );
    for (let index = 1; index < sizes.length; index += 1) {
      expect(sizes[index]!).toBeGreaterThanOrEqual(sizes[index - 1]!);
    }
  });

  it("leaves the offset alone when the handle does not author it", () => {
    const axis = designAuthoredResizeAxis({
      offset: 10.34,
      size: 137.21,
      startTravel: 0,
      endTravel: 12.6,
      authorsOffset: false,
    });
    expect(axis).toEqual({
      offset: 10.34,
      size: 150,
      offsetTravel: 0,
      sizeTravel: 150 - 137.21,
    });
  });

  it("reports the travel the authored integers actually produce", () => {
    const axis = designAuthoredResizeAxis({
      offset: 20,
      size: 100,
      startTravel: -4.7,
      endTravel: 0,
      authorsOffset: true,
    });
    expect(axis.offset).toBe(15);
    expect(axis.offsetTravel).toBe(-5);
    expect(axis.size).toBe(105);
    expect(axis.sizeTravel).toBe(5);
  });

  it("never authors a size below the minimum", () => {
    const axis = designAuthoredResizeAxis({
      offset: 0,
      size: 40,
      startTravel: 80,
      endTravel: 0,
      authorsOffset: true,
      minimum: 1,
    });
    expect(axis.size).toBe(1);
  });
});

describe("designWholeCanvasRect", () => {
  it("lands a drawn rectangle on whole canvas pixels by rounding its edges, like a moved frame", () => {
    // A zoomed pointer maps to fractional canvas positions.
    expect(designWholeCanvasRect({ x: -103.285, y: 1573.52, width: 240.4, height: 99.7 }))
      .toEqual({ x: -103, y: 1574, width: 240, height: 99 });
    // Edges round, so the far edge stays within half a pixel of the pointer.
    expect(designWholeCanvasRect({ x: 10.6, y: 20.4, width: 100.6, height: 50.2 }))
      .toEqual({ x: 11, y: 20, width: 100, height: 51 });
    expect(designWholeCanvasRect({ x: 5.2, y: 5.2, width: 0.2, height: 0.2 })).toEqual({ x: 5, y: 5, width: 1, height: 1 });
  });
});


describe("a press on a frame's body", () => {
  const plain = { frameSelected: false, layerSelected: false, modifier: false, repeat: false };
  it("moves a selected frame, as pressing its name does", () => {
    // It started a marquee: a frame with a fill could only be moved by its name.
    expect(designFrameBodyPress({ ...plain, frameSelected: true })).toBe("move-frame");
  });
  it("asks what is under the pointer once a layer in the frame is selected, so that layer can move", () => {
    expect(designFrameBodyPress({ ...plain, layerSelected: true })).toBe("layer");
  });
  it("keeps the marquee for an unselected frame, a modifier, and the second press of a double-click", () => {
    expect(designFrameBodyPress(plain)).toBe("marquee");
    expect(designFrameBodyPress({ ...plain, frameSelected: true, modifier: true })).toBe("marquee");
    expect(designFrameBodyPress({ ...plain, layerSelected: true, modifier: true })).toBe("marquee");
    expect(designFrameBodyPress({ ...plain, layerSelected: true, repeat: true })).toBe("marquee");
  });
});

describe("a marquee inside a frame", () => {
  it("looks among the layers of the frame's own root, not at that root", () => {
    // With nothing selected it asked for the body's children: the root alone,
    // so the marquee selected the frame instead of the layers it covered.
    expect(designMarqueeScope({ selectedParentId: null, frameRootId: "f-main" })).toBe("f-main");
  });
  it("stays among the selected layer's siblings, and asks the body of a frame without a root", () => {
    expect(designMarqueeScope({ selectedParentId: "card", frameRootId: "f-main" })).toBe("card");
    expect(designMarqueeScope({ selectedParentId: null, frameRootId: "" })).toBeNull();
    expect(designMarqueeScope({ selectedParentId: null, frameRootId: undefined })).toBeNull();
  });
});

describe("designWholeMoveDelta", () => {
  it("moves a group by whole pixels, so every layer keeps its place in the group", () => {
    // A zoomed-out pointer travels in fractions of a canvas pixel.
    expect(designWholeMoveDelta({ x: 159.576, y: 176.841 }, { x: 119, y: 92 })).toEqual({ x: 41, y: 85 });
    expect(designWholeMoveDelta({ x: 10.4, y: -3.6 }, { x: 10, y: 0 })).toEqual({ x: 0, y: -4 });
  });
});
