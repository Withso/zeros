import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import {
  createDesignLayoutDropResolver,
  designDrawnPlace,
  designLayoutDrop,
  designLayoutDropSourceStyles,
} from "../design-layout-drag";

function node(
  oid: string,
  parentId: string | null,
  x: number,
  y: number,
  width = 100,
  height = 80,
  display = "block",
): DesignRuntimeNodeDetails {
  return {
    oid,
    sourceVersion: "a".repeat(24),
    name: oid,
    tag: "div",
    text: null,
    selector: "",
    visible: true,
    breadcrumb: [],
    rect: { x, y, width, height },
    styles: {
      display,
      position: parentId ? "relative" : "static",
      flexDirection: "row",
      width: `${width}px`,
      height: `${height}px`,
      boxSizing: "border-box",
    },
    layout: {
      x,
      y,
      parentId,
      parentWidth: 600,
      parentHeight: 400,
      parentDisplay: "flex",
      parentPosition: "relative",
      isContainingBlock: true,
    },
    childCoordinateSpace: [1, 0, 0, 1, x, y],
  };
}
const root = node("root", null, 0, 0, 600, 400, "flex");
const a = node("a", "root", 0, 0);
const b = node("b", "root", 110, 0);
const c = node("c", "root", 220, 0);
describe("where a drawn layer lands", () => {
  const drawn = (parent: DesignRuntimeNodeDetails, targets: DesignRuntimeNodeDetails[], x: number, y = 20) =>
    designDrawnPlace({ supports: () => true, getLayoutTargets: async () => [parent, ...targets] }, parent, { x, y });
  it("joins a row beside the layer it was drawn at, before it or after it", async () => {
    expect(await drawn(root, [a, b, c], 10)).toEqual({ beforeId: "a", order: 0 });
    expect(await drawn(root, [a, b, c], 105)).toEqual({ beforeId: "b", order: 0 });
    expect(await drawn(root, [a, b, c], 205)).toEqual({ beforeId: "c", order: 0 });
    expect(await drawn(root, [a, b, c], 500)).toEqual({ beforeId: null, order: 0 });
  });
  it("reads a column from top to bottom and passes free and hidden layers", async () => {
    const column = { ...root, styles: { ...root.styles, flexDirection: "column" } };
    const top = node("top", "root", 0, 0), end = node("end", "root", 0, 100);
    const free = { ...node("free", "root", 0, 50), styles: { ...top.styles, position: "absolute" } };
    const hidden = { ...node("hidden", "root", 0, 50), visible: false };
    expect(await drawn(column, [top, free, hidden, end], 300, 95)).toEqual({ beforeId: "end", order: 0 });
  });
  it("takes the order of the layer it stands beside", async () => {
    const first = { ...c, styles: { ...c.styles, order: "-1" } };
    expect(await drawn(root, [a, b, { ...first, rect: { ...first.rect, x: -110 } }], -90)).toEqual({ beforeId: "c", order: -1 });
  });
  it("lands between two layers that stand in another order in the source", async () => {
    const ordered = (child: DesignRuntimeNodeDetails, order: string, x: number) =>
      ({ ...child, rect: { ...child.rect, x }, styles: { ...child.styles, order } });
    const row = [ordered(a, "3", 240), ordered(b, "1", 0), ordered(c, "2", 120)];
    expect(await drawn(root, row, 105)).toEqual({ beforeId: null, order: 1 });
    expect(await drawn(root, row, 125)).toEqual({ beforeId: "c", order: 2 });
    expect(await drawn(root, row, 215)).toEqual({ beforeId: null, order: 2 });
    expect(await drawn(root, row, 245)).toEqual({ beforeId: "a", order: 3 });
  });
  it("keeps its exact place in a frame without auto layout, and goes last where nothing can be measured", async () => {
    expect(await drawn(node("root", null, 0, 0, 600, 400, "block"), [a, b], 10)).toBeNull();
    expect(await drawn(root, [], 10)).toBeNull();
    expect(await designDrawnPlace({ getLayoutTargets: async () => [a] }, root, { x: 0, y: 0 })).toBeNull();
    expect(await designDrawnPlace({ supports: () => true, getLayoutTargets: () => Promise.reject(new Error("gone")) }, root, { x: 0, y: 0 })).toBeNull();
  });
});
describe("canvas layout drop intent", () => {
  it.each(["flex", "block"])("keeps an intrinsic label's axes when dropped into %s", display => {
    const parent = node("container", null, 0, 0, 400, 200, display);
    const child = { ...node("label", "previous", 500, 50, 61, 19), tag: "span",
      textSizing: { width: "max-content", height: "auto", availableWidth: 400 } as const };
    const drop = (label: DesignRuntimeNodeDetails) => designLayoutDrop(label, [parent, label], { x: 100, y: 80 }, { x: 70, y: 70 });
    expect(drop(child)?.styles).toMatchObject({ width: "max-content", height: "auto" });
    expect(drop({ ...child, textSizing: { ...child.textSizing, width: "fixed" } })?.styles)
      .toMatchObject({ width: "61px", height: "auto" });
  });
  it("keeps a hugging frame hugging when it changes parent, and a fixed one fixed", () => {
    const parent = node("container", null, 0, 0, 400, 200, "block");
    const hug = (width: string, height: string) => {
      const base = node("button", "previous", 500, 50, 61, 19, "flex");
      return { ...base, layout: { ...base.layout!, widthValue: width, heightValue: height } };
    };
    const drop = (button: DesignRuntimeNodeDetails) => designLayoutDrop(button, [parent, button], { x: 100, y: 80 }, { x: 70, y: 70 });
    expect(drop(hug("max-content", "fit-content"))?.styles).toMatchObject({ width: "max-content", height: "fit-content" });
    expect(drop(hug("61px", "19px"))?.styles).toMatchObject({ width: "61px", height: "19px" });
  });
  it("retains flow-origin intent when a flowing child becomes free and reenters its layout", () => {
    const outer = node("outer", null, 0, 0, 900, 700);
    const leaving = createDesignLayoutDropResolver(a, [outer, root, a, b, c], {
      zoom: () => 0.25,
    });
    const free = leaving({ x: 750, y: 200 }, { x: 700, y: 160 });
    expect(free?.styles["--zeros-layout-origin-flow"]).toBe("1");
    const detached = {
      ...a,
      rect: { ...a.rect, x: 700, y: 160 },
      layout: { ...a.layout!, parentId: "outer" },
      styles: {
        ...a.styles,
        position: "absolute",
        "--zeros-layout-origin-flow": "1",
      },
    };
    const entering = createDesignLayoutDropResolver(
      detached,
      [outer, root, b, c, detached],
      { zoom: () => 0.25 },
    );
    expect(entering({ x: 400, y: 380 }, { x: 350, y: 340 })).toMatchObject({
      parentId: "root",
      styles: { position: "relative", "--zeros-layout-origin-flow": null },
    });
  });
  it("admits a rotated child's actual quad even when its AABB corners leave the rotated parent", () => {
    const parent = {
      ...node("parent", "outer", 0, 0, 400, 400),
      box: { width: 200, height: 200 },
      borderCoordinateSpace: [1, 1, -1, 1, 200, 0],
      childCoordinateSpace: [1, 1, -1, 1, 200, 0],
    } as DesignRuntimeNodeDetails;
    const child = {
      ...node("child", "outside", 80, 100, 240, 240),
      styles: { position: "absolute" },
      box: {
        x: 200,
        y: 100,
        width: 120,
        height: 120,
        rotation: 45,
        scaleX: Math.SQRT2,
        scaleY: Math.SQRT2,
        originX: 0.5,
        originY: 0.5,
      },
      borderCoordinateSpace: [1, 1, -1, 1, 200, 100],
      relocationContext: { inheritedStyles: {}, unsupported: [] },
    } as DesignRuntimeNodeDetails;
    const resolve = createDesignLayoutDropResolver(child, [parent, child], {
      zoom: () => 1,
      preserveFreePosition: true,
    });
    expect(resolve({ x: 200, y: 220 }, { x: 80, y: 100 })?.parentId).toBe(
      "parent",
    );
  });
  it("puts a copy right above its original, also when the original is the topmost layer", () => {
    const free = (oid: string, x: number) => {
      const layer = node(oid, "parent", x, 40, 60, 60);
      return { ...layer, styles: { ...layer.styles, position: "absolute", left: `${x}px`, top: "40px" } };
    };
    const parent = node("parent", null, 0, 0, 600, 400, "block");
    const layers = [free("first", 40), free("second", 60), free("third", 80)];
    const place = (copied: DesignRuntimeNodeDetails) => createDesignLayoutDropResolver(
      { ...copied, oid: "copy" }, [parent, ...layers], { zoom: () => 1, copyOf: copied.oid },
    )({ x: 120, y: 90 }, { x: 90, y: 60 });
    expect(place(layers[1]!)).toMatchObject({ nodeId: "copy", parentId: "parent", beforeId: "third" });
    expect(place(layers[2]!)).toMatchObject({ nodeId: "copy", parentId: "parent", beforeId: null });
  });
  it("never puts a copy inside its own original", () => {
    const parent = node("parent", null, 0, 0, 900, 700, "block");
    const card = {
      ...node("card", "parent", 100, 100, 300, 200),
      styles: { ...root.styles, position: "absolute", left: "100px", top: "100px", "--zeros-layout-origin-flow": "1" },
    };
    const inner = node("inner", "card", 120, 120, 200, 120);
    const resolve = createDesignLayoutDropResolver({ ...card, oid: "copy" }, [parent, card, inner], {
      zoom: () => 1,
      copyOf: "card",
    });
    expect(resolve({ x: 160, y: 160 }, { x: 110, y: 108 })?.parentId).toBe("parent");
  });
  it("keeps an absolute child's containing-block offsets when its immediate parent is static", () => {
    const parent = node("parent", "root", 100, 0, 400, 300);
    parent.styles.position = "static";
    const child = {
      ...node("child", "parent", 20, 30, 40, 30),
      parentCoordinateSpace: [1, 0, 0, 1, 0, 0],
      styles: { position: "absolute", left: "20px", top: "30px" },
      layout: {
        ...a.layout!,
        parentId: "parent",
        x: -80,
        y: 30,
        isContainingBlock: false,
      },
    } as DesignRuntimeNodeDetails;
    expect(
      designLayoutDrop(
        child,
        [parent, child],
        { x: 150, y: 100 },
        { x: 80, y: 30 },
      )?.styles,
    ).toMatchObject({ left: "80px", top: "30px" });
  });
  it("lands a layer dragged out of a column on whole pixels in its new parent", () => {
    const frame = node("frame", null, 10, 15, 900, 700);
    const column = node("column", "frame", 50, 50, 300, 400, "flex");
    column.styles.flexDirection = "column";
    const child: DesignRuntimeNodeDetails = {
      ...node("label", "column", 60, 60),
      borderCoordinateSpace: [1, 0, 0, 1, 60, 60],
      styles: { position: "relative", marginLeft: "2.5px", marginTop: "4.25px" },
    };
    const drop = createDesignLayoutDropResolver(child, [frame, column, child], { zoom: () => 0.76 });
    expect(drop({ x: 116, y: 619 }, { x: 65.65, y: 579.22 })).toMatchObject({
      parentId: "frame",
      styles: { position: "absolute", left: "53px", top: "560px" },
    });
  });
  it("lands a layer moved within its parent on whole pixels at any zoom", () => {
    // A zoomed-out pointer travels in fractions of a canvas pixel.
    const parent = node("parent", "root", 100, 0, 400, 300);
    const child = {
      ...node("child", "parent", 120, 30, 40, 30),
      parentCoordinateSpace: [1, 0, 0, 1, 0, 0],
      styles: { position: "absolute", left: "20px", top: "30px" },
      layout: { ...a.layout!, parentId: "parent", x: 20, y: 30 },
    } as DesignRuntimeNodeDetails;
    expect(
      designLayoutDrop(child, [parent, child], { x: 190, y: 80 }, { x: 171.6, y: 63.2 })?.styles,
    ).toMatchObject({ left: "72px", top: "63px" });
  });
  it.each([0.5, 1, 8])(
    "uses the moved center and screen-space boundary hysteresis at zoom %s",
    (zoom) => {
      const outer = node("outer", null, 0, 0, 900, 700);
      const inner = node("inner", "outer", 100, 100, 200, 200);
      const child = {
        ...node("child", "inner", 150, 150, 20, 20),
        styles: { position: "absolute", width: "20px", height: "20px" },
      };
      const resolve = createDesignLayoutDropResolver(
        child,
        [outer, inner, child],
        { zoom: () => zoom },
      );
      expect(resolve({ x: 890, y: 690 }, { x: 150, y: 150 })?.parentId).toBe(
        "inner",
      );
      expect(
        resolve({ x: 0, y: 0 }, { x: 290 + 7 / zoom, y: 150 })?.parentId,
      ).toBe("inner");
      expect(
        resolve({ x: 0, y: 0 }, { x: 290 + 9 / zoom, y: 150 })?.parentId,
      ).toBe("outer");
    },
  );

  it("does not treat the empty corner of a rotated parent AABB as a containing parent", () => {
    const outer = node("outer", null, 0, 0, 500, 500);
    const parent = {
      ...node("diamond", "outer", 100, 0, 200, 200),
      box: { width: 100, height: 100 },
      borderCoordinateSpace: [1, 1, -1, 1, 200, 0],
    } as DesignRuntimeNodeDetails;
    const child = {
      ...node("child", "diamond", 180, 80, 10, 10),
      styles: { position: "absolute" },
    };
    const resolve = createDesignLayoutDropResolver(
      child,
      [outer, parent, child],
      { zoom: () => 1 },
    );
    expect(resolve({ x: 110, y: 10 }, { x: 105, y: 5 })?.parentId).toBe(
      "outer",
    );
  });

  it("joins the flow of another auto layout it is dragged into, as in a design tool, even a static one", () => {
    // A free layer keeps its free position only within its own parent.
    // Dragged into an auto layout it takes a slot there; the static flex
    // container needs no positioning to hold it.
    const outer = node("outer", null, 0, 0, 900, 700);
    const child = {
      ...a,
      layout: { ...a.layout!, parentId: "outer" },
      styles: { ...a.styles, position: "absolute" },
      relocationContext: { inheritedStyles: {}, unsupported: [] },
    };
    const resolve = createDesignLayoutDropResolver(
      child,
      [outer, root, child],
      { zoom: () => 1, preserveFreePosition: true },
    );
    expect(resolve({ x: 300, y: 200 }, { x: 250, y: 160 })).toMatchObject({
      parentId: "root",
      styles: { position: "relative", left: "auto", top: "auto" },
    });
    expect(resolve({ x: 300, y: 200 }, { x: 250, y: 160 })?.relocation).toBeUndefined();
    // Within its own parent it stays where it is put.
    const inside = createDesignLayoutDropResolver(
      { ...child, layout: { ...child.layout!, parentId: "root" } },
      [outer, root, child],
      { zoom: () => 1, preserveFreePosition: true },
    );
    expect(inside({ x: 300, y: 200 }, { x: 250, y: 160 })?.styles.position).toBe("absolute");
  });
  it("reorders in a flow instead of adding offsets or nesting into a sibling", () => {
    const drop = designLayoutDrop(
      a,
      [root, a, b, c],
      { x: 190, y: 30 },
      { x: 180, y: 0 },
    );
    expect(drop).toMatchObject({
      parentId: "root",
      beforeId: "c",
      styles: { position: "relative", left: "auto", top: "auto" },
    });
  });
  it("keeps explicitly absolute children out of flow and preserves their stacking order", () => {
    const floating = {
      ...a,
      styles: {
        ...a.styles,
        position: "absolute",
        marginLeft: "4px",
        marginTop: "6px",
      },
    };
    expect(
      designLayoutDrop(
        floating,
        [root, floating, b, c],
        { x: 190, y: 30 },
        { x: 180, y: 20 },
      ),
    ).toMatchObject({
      parentId: "root",
      beforeId: "b",
      styles: { position: "absolute", left: "176px", top: "14px" },
    });
  });

  it("maps reversed flex and grid placement to authored sibling order", () => {
    const reverse = {
      ...root,
      styles: { ...root.styles, flexDirection: "row-reverse" },
    };
    expect(
      designLayoutDrop(a, [reverse, a, b, c], { x: 119, y: 30 }, { x: 0, y: 0 })
        ?.beforeId,
    ).toBe("c");
    const grid = { ...root, styles: { ...root.styles, display: "grid" } };
    expect(
      designLayoutDrop(a, [grid, a, b, c], { x: 119, y: 30 }, { x: 0, y: 0 })
        ?.beforeId,
    ).toBe("b");
  });
  it("drops a free layer into a flow slot without the offset it was drawn at", () => {
    const outer = node("outer", null, 0, 0, 900, 700);
    const parent = { ...root, layout: { ...root.layout!, parentId: "outer" } };
    const free = {
      ...a,
      layout: { ...a.layout!, parentId: "outer" },
      styles: { ...a.styles, position: "absolute", transform: "matrix(1, 0, 0, 1, 66, 223)", transformOrigin: "0px 0px" },
    };
    expect(designLayoutDrop(free, [outer, parent, free, b], { x: 400, y: 300 }, { x: 350, y: 260 })).toMatchObject({
      parentId: "root",
      styles: { position: "relative", left: "auto", top: "auto", transform: "none" },
    });
  });

  it("leaves an inner parent, excludes descendants, and enters an auto-layout parent", () => {
    const outer = node("outer", null, 0, 0, 900, 700);
    const parent = { ...root, layout: { ...root.layout!, parentId: "outer" } };
    expect(
      designLayoutDrop(
        a,
        [outer, parent, a, b],
        { x: 750, y: 500 },
        { x: 700, y: 460 },
      ),
    ).toMatchObject({
      parentId: "outer",
      styles: { position: "absolute", left: "700px", top: "460px" },
    });
    const free = {
      ...a,
      layout: { ...a.layout!, parentId: "outer", parentDisplay: "block" },
    };
    expect(
      designLayoutDrop(
        free,
        [outer, parent, free, b],
        { x: 400, y: 200 },
        { x: 400, y: 200 },
      )?.parentId,
    ).toBe("root");
    expect(
      designLayoutDrop(
        a,
        [root, a, b],
        { x: 1000, y: 1000 },
        { x: 980, y: 980 },
      ),
    ).toBeNull();
  });
});

describe("the styles a flow drop saves", () => {
  // Layout targets report this subset of computed styles for a layer in flow.
  const inFlow = (target: DesignRuntimeNodeDetails, styles: Record<string, string> = {}) => ({
    ...target,
    styles: {
      ...target.styles,
      position: "static",
      left: "auto",
      top: "auto",
      order: "0",
      gridColumnStart: "auto",
      gridColumnEnd: "auto",
      gridRowStart: "auto",
      gridRowEnd: "auto",
      ...styles,
    },
  });

  it("saves nothing positional for a reorder of a layer already in flow", () => {
    const moving = inFlow(a);
    const siblings = [root, moving, inFlow(b), inFlow(c)];
    const drop = designLayoutDrop(moving, siblings, { x: 190, y: 30 }, { x: 180, y: 0 })!;
    expect(drop.styles).toMatchObject({ position: "relative", left: "auto", order: "0" });
    expect(designLayoutDropSourceStyles(moving, drop)).toEqual({});
    const grid = { ...root, styles: { ...root.styles, display: "grid" } };
    const gridDrop = designLayoutDrop(moving, [grid, moving, inFlow(b), inFlow(c)], { x: 190, y: 30 }, { x: 180, y: 0 })!;
    expect(gridDrop.styles).toMatchObject({ "grid-column": "auto", "grid-row": "auto" });
    expect(designLayoutDropSourceStyles(moving, gridDrop)).toEqual({});
  });

  it("keeps what the slot needs: its rank, a grid span, and clearing an offset", () => {
    const moving = inFlow(a);
    const ranked = designLayoutDrop(moving, [root, moving, inFlow(b, { order: "2" }), inFlow(c, { order: "2" })], { x: 190, y: 30 }, { x: 180, y: 0 })!;
    expect(designLayoutDropSourceStyles(moving, ranked)).toEqual({ order: "2" });
    const offset = inFlow(a, { position: "relative", left: "12px" });
    const shifted = designLayoutDrop(offset, [root, offset, inFlow(b), inFlow(c)], { x: 190, y: 30 }, { x: 180, y: 0 })!;
    expect(designLayoutDropSourceStyles(offset, shifted)).toEqual({
      position: "relative",
      left: "auto",
      top: "auto",
      right: "auto",
      bottom: "auto",
    });
    const spanning = inFlow(a, { gridColumnStart: "span 2" });
    const grid = { ...root, styles: { ...root.styles, display: "grid" } };
    const spanned = designLayoutDrop(spanning, [grid, spanning, inFlow(b), inFlow(c)], { x: 190, y: 30 }, { x: 180, y: 0 })!;
    expect(designLayoutDropSourceStyles(spanning, spanned)).toEqual({ "grid-column": "span 2" });
  });

  it("clears the offset of a free layer that joins a flow", () => {
    const outer = node("outer", null, 0, 0, 900, 700);
    const parent = { ...root, layout: { ...root.layout!, parentId: "outer" } };
    const free = {
      ...inFlow(a, { position: "absolute", left: "66px", top: "223px" }),
      layout: { ...a.layout!, parentId: "outer" },
    };
    const drop = designLayoutDrop(free, [outer, parent, free, b], { x: 400, y: 300 }, { x: 350, y: 260 })!;
    expect(designLayoutDropSourceStyles(free, drop)).toMatchObject({
      position: "relative",
      left: "auto",
      top: "auto",
      right: "auto",
      bottom: "auto",
      width: "100px",
    });
  });
});
