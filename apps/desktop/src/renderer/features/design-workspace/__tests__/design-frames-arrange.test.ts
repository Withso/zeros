import { describe, expect, test } from "vitest";

import { designFramesAfter, designFramesRow, designSharedValue, type DesignFramesChange, type DesignPlacedFrame } from "../design-frames-arrange";

const frame = (file: string, x: number, y: number, w: number, h: number): DesignPlacedFrame => ({ file, geometry: { x, y, w, h, z: 1 } });
const after = (frames: DesignPlacedFrame[], change: DesignFramesChange) =>
  Object.fromEntries(designFramesAfter(frames, change).map(({ file, geometry: { x, y, w, h } }) => [file, [x, y, w, h]]));

const ROW = [frame("b", 500, 40, 200, 100), frame("a", 0, 0, 300, 400), frame("c", 740, 10, 60, 300)];

describe("several selected frames", () => {
  test("a row or a column has room between its frames, a pile has none", () => {
    expect(designFramesRow(ROW)).toEqual({ axis: "x", gaps: [200, 40] });
    expect(designFramesRow([frame("a", 0, 0, 100, 100), frame("b", 20, 160, 100, 100)])).toEqual({ axis: "y", gaps: [60] });
    expect(designFramesRow([frame("a", 0, 0, 100, 100), frame("b", 100, 0, 100, 100)])).toEqual({ axis: "x", gaps: [0] });
    expect(designFramesRow([frame("a", 0, 0, 100, 100), frame("b", 50, 50, 100, 100)])).toBeNull();
    expect(designFramesRow([ROW[0]!])).toBeNull();
    // Two by two stands in both directions at once.
    expect(designFramesRow([frame("a", 0, 0, 9, 9), frame("b", 20, 0, 9, 9), frame("c", 0, 20, 9, 9), frame("d", 20, 20, 9, 9)])).toBeNull();
  });

  test("align moves only what isn't there yet", () => {
    expect(after(ROW, { type: "align", axis: "y", value: "start" })).toEqual({ b: [500, 0, 200, 100], c: [740, 0, 60, 300] });
    expect(after(ROW, { type: "align", axis: "y", value: "center" })).toEqual({ b: [500, 150, 200, 100], c: [740, 50, 60, 300] });
    expect(after(ROW, { type: "align", axis: "y", value: "end" })).toEqual({ b: [500, 300, 200, 100], c: [740, 100, 60, 300] });
    expect(after(ROW, { type: "align", axis: "x", value: "end" })).toEqual({ b: [600, 40, 200, 100], a: [500, 0, 300, 400] });
  });

  test("spread keeps both ends and gives the rest the same room", () => {
    expect(after(ROW, { type: "distribute", axis: "x" })).toEqual({ b: [420, 40, 200, 100] });
    expect(after(ROW.slice(0, 2), { type: "distribute", axis: "x" })).toEqual({});
    // Three that are wider than their place overlap by the same amount.
    expect(after([frame("a", 0, 0, 100, 10), frame("b", 10, 0, 100, 10), frame("c", 100, 0, 100, 10)], { type: "distribute", axis: "x" }))
      .toEqual({ b: [50, 0, 100, 10] });
  });

  test("the gap holds the first frame, one value for all or each its own", () => {
    expect(after(ROW, { type: "gap", axis: "x", to: 80 })).toEqual({ b: [380, 40, 200, 100], c: [660, 10, 60, 300] });
    expect(after(ROW, { type: "gap", axis: "x", by: 10 })).toEqual({ b: [510, 40, 200, 100], c: [760, 10, 60, 300] });
    expect(after(ROW, { type: "gap", axis: "x", by: -100 })).toEqual({ b: [400, 40, 200, 100], c: [600, 10, 60, 300] });
  });

  test("a size along the row keeps the room between them, the other side moves nothing", () => {
    expect(after(ROW, { type: "size", axis: "x", to: 200 })).toEqual({ b: [400, 40, 200, 100], a: [0, 0, 200, 400], c: [640, 10, 200, 300] });
    expect(after(ROW, { type: "size", axis: "x", by: 5 })).toEqual({ b: [505, 40, 205, 100], a: [0, 0, 305, 400], c: [750, 10, 65, 300] });
    expect(after(ROW, { type: "size", axis: "y", to: 100 })).toEqual({ a: [0, 0, 300, 100], c: [740, 10, 60, 100] });
    expect(after(ROW, { type: "size", axis: "y", by: -300 })).toEqual({ b: [500, 40, 200, 1], a: [0, 0, 300, 100], c: [740, 10, 60, 1] });
    expect(after([frame("a", 0, 0, 100, 100), frame("b", 50, 50, 80, 100)], { type: "size", axis: "x", to: 60 }))
      .toEqual({ a: [0, 0, 60, 100], b: [50, 50, 60, 100] });
  });

  test("one shared value, or none", () => {
    expect([designSharedValue([3, 3]), designSharedValue([3, 4]), designSharedValue([]), designSharedValue([0, 0])]).toEqual([3, null, null, 0]);
  });
});
