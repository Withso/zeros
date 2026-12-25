import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import { designLayersAreOrdered, designOrderMoves, type DesignOrderKey } from "../design-order-keys";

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

  it("frees a grid layer from its fixed place and keeps its span", () => {
    const at = { gridColumnStart: "1", gridColumnEnd: "3", gridRowStart: "auto", gridRowEnd: "auto" };
    const grid = [parent({ display: "grid" }), layer("a", 0, 0, at), layer("b", 0, 50), layer("c", 0, 100)];
    expect(press(["a"], "ArrowDown", grid)).toEqual({ order: "bac", styles: [{ "grid-column": "span 2" }] });
    expect(press(["b"], "ArrowDown", grid).styles).toEqual([{}]);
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
  });
});
