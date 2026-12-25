import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import { designLayersAreOrdered, designOrderMoves, designPlaces, type DesignOrderKey } from "../design-order-keys";

type Styles = Partial<DesignRuntimeNodeDetails["styles"]>;
const layer = (oid: string, x: number, y: number, styles: Styles = {}, parentId: string | null = "row", size = [40, 40]) => ({
  oid, tag: "div", visible: true, rect: { x, y, width: size[0], height: size[1] },
  styles: { position: "static", ...styles },
  layout: { parentId, parentDisplay: "flex" },
}) as unknown as DesignRuntimeNodeDetails;
const parent = (styles: Styles) => layer("row", 0, 0, styles, null, [400, 400]);

/** The order after a press, with the layers where the moves put them. */
function press(ids: string[], key: DesignOrderKey, targets: DesignRuntimeNodeDetails[]) {
  const order = targets.filter(({ layout }) => layout?.parentId === "row").map(({ oid }) => oid);
  const moves = designOrderMoves(ids, targets, key);
  for (const { nodeId, beforeId } of moves) {
    order.splice(order.indexOf(nodeId), 1);
    order.splice(beforeId ? order.indexOf(beforeId) : order.length, 0, nodeId);
  }
  return { order: order.join(""), styles: moves.map(({ styles }) => styles) };
}
const row = (styles: Styles = {}, ids = "abcd") => [parent({ display: "flex", flexDirection: "row", ...styles }), ...[...ids].map((id, at) => layer(id, at * 50, 0))];

describe("arrow keys in a row, a column and a grid", () => {
  it("moves one place, and stays at an end", () => {
    expect(press(["b"], "ArrowRight", row()).order).toBe("acbd");
    expect(press(["b"], "ArrowLeft", row()).order).toBe("bacd");
    expect(press(["c"], "ArrowRight", row()).order).toBe("abdc");
    expect(designOrderMoves(["d"], row(), "ArrowRight")).toEqual([]);
    expect(designOrderMoves(["a"], row(), "ArrowLeft")).toEqual([]);
    expect(designOrderMoves(["b"], row(), "ArrowDown")).toEqual([]);
  });

  it("goes the way the arrow points when the line runs backwards", () => {
    expect(press(["b"], "ArrowRight", row({ flexDirection: "row-reverse" })).order).toBe("bacd");
    expect(press(["b"], "ArrowRight", row({ direction: "rtl" })).order).toBe("bacd");
    expect(press(["b"], "ArrowRight", row({ direction: "rtl", flexDirection: "row-reverse" })).order).toBe("acbd");
    expect(press(["b"], "ArrowDown", row({ flexDirection: "column" })).order).toBe("acbd");
    expect(press(["b"], "ArrowDown", row({ flexDirection: "column-reverse", direction: "rtl" })).order).toBe("bacd");
  });

  it("keeps several layers together", () => {
    expect(press(["a", "b"], "ArrowRight", row()).order).toBe("cabd");
    expect(press(["c", "d"], "ArrowLeft", row()).order).toBe("acdb");
    expect(press(["a", "c"], "ArrowRight", row()).order).toBe("badc");
    expect(press(["a", "d"], "ArrowRight", row()).order).toBe("bacd");
    expect(designOrderMoves(["c", "d"], row(), "ArrowRight")).toEqual([]);
  });

  it("passes a layer with its own order by taking that order", () => {
    const targets = row();
    targets[4] = layer("d", 0, 0, { order: "-1" });
    // Drawn as d a b c.
    expect(press(["a"], "ArrowLeft", targets)).toEqual({ order: "bcad", styles: [{ order: "-1" }] });
    expect(designOrderMoves(["d"], targets, "ArrowLeft")).toEqual([]);
    // A chosen layer that stays at the end is no guide to a place in the file.
    const mixed = row({}, "cab");
    mixed[1] = layer("c", 0, 0, { order: "1" });
    expect(press(["a", "c"], "ArrowRight", mixed).order).toBe("cba");
  });

  it("goes to the nearest layer of the next line", () => {
    const grid = [parent({ display: "grid" }), layer("a", 0, 0), layer("b", 50, 0), layer("c", 0, 50), layer("d", 50, 50), layer("e", 0, 100)];
    expect(press(["b"], "ArrowDown", grid).order).toBe("acdbe");
    expect(press(["d"], "ArrowUp", grid).order).toBe("adbce");
    expect(press(["d"], "ArrowDown", grid).order).toBe("abced");
    expect(press(["a"], "ArrowRight", grid).order).toBe("bacde");
    expect(designOrderMoves(["b"], grid, "ArrowUp")).toEqual([]);
    const wrapped = [parent({ display: "flex", flexWrap: "wrap" }), ...grid.slice(1)];
    expect(press(["b"], "ArrowDown", wrapped).order).toBe("acdbe");
  });

  it("never goes sideways when layers of one line differ in height", () => {
    const sized = (id: string, x: number, y: number, height: number) => layer(id, x, y, {}, "row", [40, height]);
    const one = [parent({ display: "flex", flexWrap: "wrap" }), sized("a", 0, 0, 40), sized("b", 50, 0, 200), sized("c", 100, 160, 40)];
    expect(designOrderMoves(["a"], one, "ArrowDown")).toEqual([]);
    expect(designOrderMoves(["c"], one, "ArrowUp")).toEqual([]);
    const two = [...one, sized("d", 0, 210, 40), sized("e", 50, 210, 160), sized("f", 100, 210, 40)];
    expect(press(["a"], "ArrowDown", two).order).toBe("bcdaef");
    expect(press(["b"], "ArrowDown", two).order).toBe("acdebf");
    expect(press(["f"], "ArrowUp", two).order).toBe("abfcde");
    // b reaches over both rows of the grid.
    const grid = [parent({ display: "grid" }), sized("a", 0, 0, 40), sized("b", 50, 0, 90), sized("c", 0, 50, 40)];
    expect(press(["a"], "ArrowDown", grid).order).toBe("bca");
    expect(designOrderMoves(["b"], grid, "ArrowDown")).toEqual([]);
  });

  it("moves a grid layer only where its order decides", () => {
    const at = (start: string, end = "auto") => ({ gridColumnStart: start, gridColumnEnd: end, gridRowStart: "auto", gridRowEnd: "auto" });
    // A full row keeps its width.
    const hero = [parent({ display: "grid" }), layer("a", 0, 0, at("1", "-1"), "row", [90, 40]), layer("b", 0, 50, at("span 1")), layer("c", 50, 50)];
    expect(press(["a"], "ArrowDown", hero)).toEqual({ order: "bac", styles: [{}] });
    expect(designOrderMoves(["b"], hero, "ArrowLeft")).toEqual([]);
    expect(press(["b"], "ArrowRight", hero).order).toBe("acb");
    // Held in columns 3 and 1, the other way round in the file.
    const held = [parent({ display: "grid" }), layer("a", 100, 0, at("3")), layer("b", 0, 0, at("1"))];
    // Held in row 2, among others that are held there too.
    const second = { gridRow: "2" }, rows = [parent({ display: "grid" }), layer("a", 0, 0), layer("b", 50, 50, second), layer("c", 0, 50, second), layer("d", 100, 50)];
    expect(press(["b"], "ArrowLeft", rows).order).toBe("acbd");
    expect(designOrderMoves(["b"], rows, "ArrowRight")).toEqual([]);
    expect(designOrderMoves(["b"], rows, "ArrowUp")).toEqual([]);
    for (const id of ["a", "b"]) for (const key of ["ArrowLeft", "ArrowRight"] as const) expect(designOrderMoves([id], held, key)).toEqual([]);
  });

  it("steps over what is hidden or free", () => {
    const targets = [parent({ display: "flex" }), layer("a", 0, 0), layer("b", 0, 0, { position: "absolute" }), layer("c", 50, 0)];
    expect(press(["a"], "ArrowRight", targets).order).toBe("bca");
  });

  it("leaves free layers, blocks and lists to the nudge", () => {
    const tree = (tag: string) => [{ oid: "root", tag: "body", children: [{ oid: "row", tag, children: [] }] }] as unknown as DesignRuntimeTreeNode[];
    const [, a, b] = row() as [DesignRuntimeNodeDetails, DesignRuntimeNodeDetails, DesignRuntimeNodeDetails];
    expect(designLayersAreOrdered([a, b], tree("div"))).toBe(true);
    expect(designLayersAreOrdered([a], tree("ul"))).toBe(false);
    expect(designLayersAreOrdered([a, layer("c", 0, 0, { position: "absolute" })], tree("div"))).toBe(false);
    expect(designLayersAreOrdered([{ ...a, layout: { ...a.layout!, parentDisplay: "block" } }], tree("div"))).toBe(false);
    expect(designLayersAreOrdered([a, layer("c", 0, 0, {}, "other")], tree("div"))).toBe(false);
    expect(designLayersAreOrdered([], tree("div"))).toBe(false);
    // A named area decides the place, not the order. In a row it says nothing.
    const named = { ...a, styles: { ...a.styles, gridColumn: "hero", gridRow: "hero" } };
    expect(designLayersAreOrdered([named], tree("div"))).toBe(true);
    const inGrid = (gridColumn: string, gridRow: string) =>
      designLayersAreOrdered([{ ...a, styles: { ...a.styles, gridColumn, gridRow }, layout: { ...a.layout!, parentDisplay: "grid" } }], tree("div"));
    expect([inGrid("hero", "hero"), inGrid("3", "1 / span 2"), inGrid("3", "auto"), inGrid("auto / span 2", "span 2 / auto")]).toEqual([false, false, true, true]);
  });
});

describe("the places that are saved", () => {
  it("ends in the wanted order, whatever the order was", () => {
    let seed = 3;
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
    for (let round = 0; round < 500; round++) {
      const start = [..."abcdefg"], turn = start.filter(() => random(2)).sort(() => random(3) - 1);
      const wanted = start.filter((id) => !turn.includes(id));
      for (const id of turn) wanted.splice(random(wanted.length + 1), 0, id);
      const order = [...start], places = designPlaces(wanted, new Set(turn));
      for (const { nodeId, beforeId } of places) {
        order.splice(order.indexOf(nodeId), 1);
        order.splice(beforeId ? order.indexOf(beforeId) : order.length, 0, nodeId);
      }
      expect(order).toEqual(wanted);
      expect(places.map(({ nodeId }) => nodeId).sort()).toEqual([...turn].sort());
    }
  });
});
