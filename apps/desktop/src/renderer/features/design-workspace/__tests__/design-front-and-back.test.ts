import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import { designFramesStacked, designLayersStandFree, designStackMoves, type DesignStackKey } from "../design-front-and-back";

const frame = (file: string, z: number, x = 0, y = 0) => ({ file, x, y, width: 100, height: 100, z });
type Frame = ReturnType<typeof frame>;
const stacked = (frames: Frame[], chosen: string[], key: DesignStackKey, highest = 1000) =>
  designFramesStacked(frames, new Set(chosen), key, highest);

describe("frames to the front and to the back", () => {
  it("goes just above what it covers, and just below", () => {
    const frames = [frame("a", 2), frame("b", 4, 50), frame("c", 9, 500)];
    expect(stacked(frames, ["a"], "Front")).toEqual(new Map([["a", 5]]));
    expect(stacked(frames, ["b"], "Back")).toEqual(new Map([["b", 1]]));
  });

  it("changes nothing where it is there already, or where nothing overlaps", () => {
    expect(stacked([frame("a", 0), frame("b", 0, 50)], ["b"], "Front")).toEqual(new Map());
    expect(stacked([frame("a", 0), frame("b", 0, 50)], ["a"], "Back")).toEqual(new Map());
    expect(stacked([frame("a", 0), frame("b", 0, 100)], ["a"], "Front")).toEqual(new Map());
  });

  it("raises the others where there is no height below them", () => {
    expect(stacked([frame("a", 0), frame("b", 0, 50), frame("c", 0, 400)], ["b"], "Back")).toEqual(new Map([["a", 1]]));
  });

  it("says so when there is no height left", () => {
    expect(stacked([frame("a", 3), frame("b", 3, 50)], ["a"], "Front", 3)).toBeNull();
  });

  it("keeps who covers whom among all the others and among the chosen", () => {
    let seed = 7;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 2000; round++) {
      const frames = Array.from({ length: 2 + random(7) }, (_, index) => frame(`f${index}`, random(4), random(300), random(300)));
      const chosen = new Set(frames.filter(() => random(3) === 0).map(({ file }) => file)), key = random(2) ? "Front" : "Back";
      const heights = designFramesStacked(frames, chosen, key, 1000)!;
      const above = (a: Frame, b: Frame, z: (frame: Frame) => number) => z(a) - z(b) || frames.indexOf(a) - frames.indexOf(b);
      for (const a of frames) for (const b of frames) {
        if (a === b || Math.abs(a.x - b.x) >= 100 || Math.abs(a.y - b.y) >= 100) continue;
        const now = above(a, b, ({ file, z }) => heights.get(file) ?? z) > 0;
        const wanted = chosen.has(a.file) === chosen.has(b.file) ? above(a, b, ({ z }) => z) > 0 : chosen.has(a.file) === (key === "Front");
        expect(now).toBe(wanted);
      }
      for (const z of heights.values()) expect(z).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("layers to the front and to the back", () => {
  const siblings = (...heights: (string | null)[]) => heights.map((height, index) => ({ oid: "abcdef"[index]!, height }));
  const moves = (ids: string, layers: ReturnType<typeof siblings>, key: DesignStackKey) =>
    designStackMoves([...ids], layers, "parent", key).map(({ nodeId, beforeId, styles }) => [nodeId, beforeId, styles["z-index"]]);

  it("moves to the end or the start of the parent", () => {
    expect(moves("a", siblings("auto", "auto", "auto"), "Front")).toEqual([["a", null, undefined]]);
    expect(moves("bc", siblings("auto", "auto", "auto"), "Back")).toEqual([["b", "a", undefined], ["c", "a", undefined]]);
  });

  it("changes nothing where it is there already", () => {
    expect(moves("c", siblings("auto", "auto", "auto"), "Front")).toEqual([]);
    expect(moves("ab", siblings("3", "auto", "4"), "Back")).toEqual([]);
    expect(moves("a", siblings("auto"), "Front")).toEqual([]);
  });

  it("takes the height of the others where theirs or its own goes before the order", () => {
    expect(moves("a", siblings("auto", "5", "2"), "Front")).toEqual([["a", null, "5"]]);
    expect(moves("c", siblings("auto", "auto", "7"), "Back")).toEqual([["c", "a", "auto"]]);
    expect(moves("ab", siblings("2", "auto", "3"), "Front")).toEqual([["b", null, "3"], ["a", null, "3"]]);
  });

  it("lies above layers in the flow without a height", () => {
    expect(moves("b", siblings(null, "4", null), "Back")).toEqual([["b", "a", undefined]]);
  });
});

describe("layers that stand free", () => {
  const node = (parentId: string | null, position = "absolute", shadow = false) =>
    ({ oid: "layer", styles: { position }, layout: { parentId }, shadow }) as unknown as DesignRuntimeNodeDetails;
  const tree = [{ oid: "body", tag: "body", children: [{ oid: "card", tag: "div", children: [] }, { oid: "button", tag: "button", children: [] }] }] as unknown as DesignRuntimeTreeNode[];

  it("needs one parent whose layers can change places", () => {
    expect(designLayersStandFree([node("card"), node("card")], tree)).toBe(true);
    expect(designLayersStandFree([node("card"), node("body")], tree)).toBe(false);
    expect(designLayersStandFree([node("card", "static")], tree)).toBe(false);
    expect(designLayersStandFree([node("card", "absolute", true)], tree)).toBe(false);
    expect(designLayersStandFree([node(null)], tree)).toBe(false);
    expect(designLayersStandFree([], tree)).toBe(false);
  });
});
