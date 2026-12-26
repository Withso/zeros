import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { designHandTranslate, designMoveEase, designRoomChildren, designRoomClipPath, designRoomCut, designRoomSlots } from "../design-drag-room";

const layer = (oid: string, x: number, y: number, width: number, height: number, styles: Record<string, string> = {}, parentId: string | null = "row") =>
  ({ oid, tag: "div", visible: true, rect: { x, y, width, height }, styles, layout: { parentId } }) as unknown as DesignRuntimeNodeDetails;
const parent = (styles: Record<string, string>, space?: number[]) =>
  ({ ...layer("row", 0, 0, 600, 300, styles, null), childCoordinateSpace: space }) as unknown as DesignRuntimeNodeDetails;
const places = (...input: Parameters<typeof designRoomSlots>) => {
  const slots = designRoomSlots(...input);
  return slots && Object.fromEntries([...slots].map(([oid, { x, y }]) => [oid, [x, y]]));
};

describe("where the others make room", () => {
  const row = parent({ display: "flex" });
  const uneven = [layer("a", 20, 10, 100, 80), layer("b", 140, 30, 40, 40), layer("c", 200, 10, 60, 80)];

  it("keeps the gap of a row, and each layer's own height in it", () => {
    expect(places(row, uneven, "a", null)).toEqual({ b: [20, 30], c: [80, 10], a: [160, 10] });
    expect(places(row, uneven, "c", "a")).toEqual({ c: [20, 10], a: [100, 10], b: [220, 30] });
    expect(places(row, uneven, "b", "c")).toEqual({ a: [20, 10], b: [140, 30], c: [200, 10] });
  });

  it("follows a column, a row from the right and a scaled one", () => {
    const column = [layer("a", 0, 0, 100, 80), layer("b", 0, 90, 100, 20), layer("c", 0, 120, 100, 50)];
    expect(places(parent({ display: "flex", flexDirection: "column" }), column, "a", "c")).toEqual({ b: [0, 0], a: [0, 30], c: [0, 120] });
    const fromRight = [layer("a", 500, 0, 100, 80), layer("b", 450, 0, 40, 80), layer("c", 380, 0, 60, 80)];
    expect(places(parent({ display: "flex", flexDirection: "row-reverse" }), fromRight, "a", null)).toEqual({ b: [560, 0], c: [490, 0], a: [380, 0] });
    const margin = { marginLeft: "10px" };
    const scaled = [layer("a", 0, 0, 100, 80), layer("b", 125, 0, 50, 80, margin), layer("c", 195, 0, 20, 80)];
    expect(places(parent({ display: "flex" }, [0.5, 0, 0, 0.5, 0, 0]), scaled, "b", "a")).toEqual({ b: [5, 0], a: [75, 0], c: [195, 0] });
  });

  it("changes places in a grid or a wrapped row of layers with one size", () => {
    const cells = [layer("a", 0, 0, 50, 50), layer("b", 60, 0, 50, 50), layer("c", 0, 60, 50, 50)];
    const wanted = { b: [0, 0], c: [60, 0], a: [0, 60] };
    expect(places(parent({ display: "grid" }), cells, "a", null)).toEqual(wanted);
    expect(places(parent({ display: "flex", flexWrap: "wrap" }), cells, "a", null)).toEqual(wanted);
  });

  it("leaves the rest to layout", () => {
    const wrapped = [layer("a", 0, 0, 50, 50), layer("b", 60, 0, 90, 50), layer("c", 0, 60, 50, 50)];
    expect(places(parent({ display: "flex", flexWrap: "wrap" }), wrapped, "a", null)).toBeNull();
    expect(places(parent({ display: "grid" }), wrapped, "a", null)).toBeNull();
    const held = [layer("a", 0, 0, 50, 50, { gridColumnStart: "2" }), layer("b", 60, 0, 50, 50)];
    expect(places(parent({ display: "grid" }), held, "b", "a")).toBeNull();
    expect(places(parent({ display: "flex" }, [0, 1, -1, 0, 0, 0]), uneven, "a", null)).toBeNull();
    expect(places(row, uneven, "from elsewhere", "a")).toBeNull();
    expect(places(row, uneven, "a", "gone")).toBeNull();
  });

  it("counts only what layout places, in its order", () => {
    const targets = [layer("b", 0, 0, 1, 1, { order: "2" }), layer("a", 0, 0, 1, 1, { order: "1" }), layer("free", 0, 0, 1, 1, { position: "absolute" }),
      { ...layer("hidden", 0, 0, 1, 1), visible: false }, layer("elsewhere", 0, 0, 1, 1, {}, "column")];
    expect(designRoomChildren(targets, "row").map(({ oid }) => oid)).toEqual(["a", "b"]);
  });
});

describe("the way from its place to the hand", () => {
  it("adds to a layer's own translate", () => {
    expect(designHandTranslate(undefined, { x: 4, y: -0.00001 })).toBe("4px 0px");
    expect(designHandTranslate("none", { x: 4, y: 5 })).toBe("4px 5px");
    expect(designHandTranslate("10px", { x: 4, y: 5 })).toBe("calc(10px + 4px) 5px");
    expect(designHandTranslate("-50% calc(10% + 2px) 3px", { x: 4, y: 5.12345 })).toBe("calc(-50% + 4px) calc(calc(10% + 2px) + 5.123px) 3px");
  });

  it("moves on the curve of the app", () => {
    expect([-1, 0, 1, 2].map(designMoveEase)).toEqual([0, 0, 1, 1]);
    expect(designMoveEase(0.5)).toBeCloseTo(0.7756, 3);
    const steps = Array.from({ length: 50 }, (_, index) => designMoveEase(index / 49));
    expect(steps.every((value, index) => !index || value > steps[index - 1])).toBe(true);
  });
});

describe("where a parent cuts the layer in the hand", () => {
  const cut = (styles: Record<string, string>) => designRoomCut(layer("row", 10, 20, 100, 60, styles));

  it("knows the parents that cut, on one side or on both", () => {
    expect(cut({})).toBeNull();
    expect(cut({ "overflow-x": "visible", "overflow-y": "visible" })).toBeNull();
    expect(cut({ overflow: "hidden", borderTopWidth: "2px", borderLeftWidth: "4px", borderTopLeftRadius: "12px", borderBottomRightRadius: "8px" }))
      .toEqual({ id: "row", left: 14, top: 22, right: 110, bottom: 80, corners: [8, 0, 8, 0] });
    expect(cut({ "overflow-x": "clip", "overflow-y": "visible", borderTopLeftRadius: "12px" }))
      .toMatchObject({ left: 10, right: 110, top: -10_000, bottom: 10_000, corners: [0, 0, 0, 0] });
  });

  it("shows what all of them leave, round only at the corner of the parent that rounds it", () => {
    const row = cut({ overflow: "hidden", borderTopLeftRadius: "10px", borderBottomLeftRadius: "10px" })!;
    const card = designRoomCut(layer("card", 0, 0, 60, 200, { overflow: "hidden", borderTopLeftRadius: "30px" }))!;
    expect(designRoomClipPath([])).toBe("");
    expect(designRoomClipPath([row])).toMatch(/^path\("M20 20h90a0 0 .*v60a0 0 .*h-90a10 10 .*v-40a10 10 .*z"\)$/);
    expect(designRoomClipPath([row, card])).toMatch(/^path\("M20 20h40/);
    // Two that share nothing leave nothing, not a box turned inside out.
    expect(designRoomClipPath([row, designRoomCut(layer("far", 500, 500, 10, 10, { overflow: "hidden" }))!])).toMatch(/M500 500h0/);
  });
});
