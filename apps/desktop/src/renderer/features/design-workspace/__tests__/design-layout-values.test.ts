import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import {
  designLayoutMode,
  designLayoutModeStyles,
  designLayoutActionStyles,
  designLayoutActionForConfirmedDetails,
  designLayoutActionUpdates,
  designLayoutFieldValue,
  designLayoutConstraint,
  roundDesignLayoutValue,
  preserveDesignLayoutPins,
  designLayoutTransform,
  foldTransformOffset,
  hasLegacyRelocationCandidate,
} from "../design-layout-values";
import { designLayoutSelectionUpdates } from "../design-layout-selection";

function node(styles: Record<string, string> = {}): DesignRuntimeNodeDetails {
  return {
    sourceVersion: "a".repeat(24),
    oid: "child",
    tag: "div",
    name: "Child",
    text: null,
    selector: '[data-oid="child"]',
    visible: true,
    breadcrumb: [],
    rect: { x: 800, y: 600, width: 140, height: 120 },
    box: {
      x: 800,
      y: 600,
      width: 100.4,
      height: 60.2,
      rotation: 30,
      scaleX: 1,
      scaleY: 1,
      originX: 0.5,
      originY: 0.5,
    },
    layout: {
      x: 40,
      y: 30,
      parentId: "parent",
      parentWidth: 400,
      parentHeight: 300,
      parentDisplay: "block",
      parentPosition: "relative",
      isContainingBlock: true,
    },
    styles: {
      position: "absolute",
      left: "40px",
      top: "30px",
      right: "auto",
      bottom: "auto",
      width: "100.4px",
      height: "60.2px",
      boxSizing: "border-box",
      transform: "none",
      ...styles,
    },
  };
}

describe("designer layout values", () => {
  it("rebases a durable Mixed delta from restored details, not scrub bases", () => {
    const action = designLayoutActionForConfirmedDetails({
      type: "position",
      axis: "x",
      value: 5,
      by: true,
      bases: { child: 100 },
    });
    expect(
      designLayoutActionStyles(
        {
          ...node({ left: "10px" }),
          layout: { ...node().layout!, x: 10 },
        },
        action,
      ),
    ).toMatchObject({
      left: "15px",
    });
  });

  it("aligns a multi-selection to its own bounds rather than the parent", () => {
    const first = node({ left: "10px", width: "40px" });
    first.oid = "first";
    first.layout = { ...first.layout!, x: 10 };
    first.box = { ...first.box!, width: 40 };
    first.rect = { ...first.rect, width: 40 };
    const second = node({ left: "100px", width: "60px" });
    second.oid = "second";
    second.layout = { ...second.layout!, x: 100 };
    second.box = { ...second.box!, width: 60 };
    second.rect = { ...second.rect, width: 60 };
    const updates = designLayoutSelectionUpdates([first, second], {
      type: "align",
      axis: "x",
      value: "end",
      target: "self",
    });
    expect(updates.get("first")).toMatchObject({ left: "120px" });
    expect(updates.get("second")?.left).toBeUndefined();
  });

  it("distributes a multi-selection by equal gaps in visual order", () => {
    const make = (oid: string, x: number, width: number) => {
      const item = node({ left: `${x}px`, width: `${width}px` });
      item.oid = oid;
      item.layout = { ...item.layout!, x };
      item.box = { ...item.box!, width };
      item.rect = { ...item.rect, width };
      return item;
    };
    const updates = designLayoutSelectionUpdates(
      [make("c", 300, 80), make("a", 10, 40), make("b", 100, 60)],
      { type: "distribute", axis: "x", target: "self" },
    );
    expect(updates.get("a")?.left).toBeUndefined();
    expect(updates.get("b")).toMatchObject({ left: "145px" });
    expect(updates.get("c")?.left).toBeUndefined();
  });

  it("leaves mixed-parent selections unchanged", () => {
    const first = node({ width: "40px" });
    first.oid = "first";
    first.layout = { ...first.layout!, parentId: "parent-a", x: 10 };
    first.box = { ...first.box!, width: 40 };
    first.rect = { ...first.rect, width: 40 };
    const second = node({ width: "60px" });
    second.oid = "second";
    second.layout = { ...second.layout!, parentId: "parent-b", x: 100 };
    second.box = { ...second.box!, width: 60 };
    second.rect = { ...second.rect, width: 60 };
    const updates = designLayoutSelectionUpdates([first, second], {
      type: "align",
      axis: "x",
      value: "end",
      target: "self",
    });
    expect(updates.size).toBe(0);
  });

  it("does not position a static parent when aligning its layers", () => {
    const first = node({ width: "40px", left: "210px" });
    first.oid = "first";
    first.layout = { ...first.layout!, x: 10, parentPosition: "static", isContainingBlock: false };
    first.box = { ...first.box!, width: 40 };
    first.rect = { ...first.rect, width: 40 };
    const second = node({ width: "60px", left: "300px" });
    second.oid = "second";
    second.layout = { ...second.layout!, x: 100, parentPosition: "static", isContainingBlock: false };
    second.box = { ...second.box!, width: 60 };
    second.rect = { ...second.rect, width: 60 };
    const updates = designLayoutSelectionUpdates([first, second], {
      type: "align",
      axis: "x",
      value: "end",
      target: "self",
    });
    expect(updates.has("parent")).toBe(false);
    expect(updates.get("first")).toMatchObject({ left: "320px" });
  });

  it("moves block-flow layers when a multi-selection is aligned", () => {
    const first = node({ position: "static", left: "auto", width: "40px" });
    first.oid = "first";
    first.layout = { ...first.layout!, x: 10 };
    first.box = { ...first.box!, width: 40 };
    first.rect = { ...first.rect, width: 40 };
    const second = node({ position: "static", left: "auto", width: "60px" });
    second.oid = "second";
    second.layout = { ...second.layout!, x: 100 };
    second.box = { ...second.box!, width: 60 };
    second.rect = { ...second.rect, width: 60 };
    const updates = designLayoutSelectionUpdates([first, second], {
      type: "align",
      axis: "x",
      value: "end",
      target: "self",
    });
    expect(updates.get("first")).toMatchObject({ left: "110px" });
  });

  it("leaves auto-layout children out of selection distribution", () => {
    const free = node({ left: "10px" });
    free.oid = "free";
    free.layout = { ...free.layout!, x: 10 };
    const placed = node({ position: "relative", left: "100px" });
    placed.oid = "placed";
    placed.layout = {
      ...placed.layout!,
      x: 100,
      parentDisplay: "flex",
    };
    const updates = designLayoutSelectionUpdates([free, placed], {
      type: "align",
      axis: "x",
      value: "end",
      target: "self",
    });
    expect(updates.has("placed")).toBe(false);
  });

  it("pins selected parents and children independently in either selection order", () => {
    const parent = node({ position: "static" });
    parent.oid = "parent";
    parent.layout = { ...parent.layout!, parentId: "grandparent" };
    const child = node({ position: "static" });
    child.layout = { ...child.layout!, isContainingBlock: false };
    for (const selection of [
      [parent, child],
      [child, parent],
    ]) {
      const updates = designLayoutActionUpdates(selection, {
        type: "constraint",
        axis: "x",
        value: "end",
      });
      expect(updates.get("parent")).toMatchObject({
        position: "absolute",
        right: "260px",
      });
      expect(updates.get("child")).toMatchObject({
        position: "absolute",
        right: "260px",
      });
    }
  });
  it("preserves both coordinates when pinning into a newly positioned parent", () => {
    const child = node({ top: "200px" });
    child.layout = {
      ...child.layout!,
      isContainingBlock: false,
      parentPosition: "static",
    };
    expect(
      designLayoutActionStyles(child, {
        type: "constraint",
        axis: "x",
        value: "end",
      }),
    ).toMatchObject({ top: "30px", right: "260px", height: "60px" });
    expect(designLayoutActionStyles(child, { type: "center" })).toMatchObject({
      left: "calc(50% - 160px)",
      top: "calc(50% - 120px)",
    });
  });
  it("edits parent-local positions when the CSS containing block is an ancestor", () => {
    const child = node({ left: "240px", top: "200px" });
    child.layout = {
      ...child.layout!,
      isContainingBlock: false,
      parentPosition: "static",
    };
    expect(
      designLayoutActionStyles(child, {
        type: "position",
        axis: "x",
        value: 50,
      }),
    ).toMatchObject({ left: "250px" });
  });
  it("toggles clipping from the current CSS state on both axes", () => {
    expect(
      designLayoutActionStyles(
        node({ overflowX: "visible", overflowY: "visible" }),
        { type: "clip" },
      ),
    ).toEqual({
      overflow: "hidden",
      "overflow-x": "hidden",
      "overflow-y": "hidden",
    });
    expect(
      designLayoutActionStyles(
        node({ overflowX: "hidden", overflowY: "hidden" }),
        { type: "clip" },
      ),
    ).toEqual({
      overflow: "visible",
      "overflow-x": "visible",
      "overflow-y": "visible",
    });
  });
  it("preserves pin behavior through canvas movement and resizing", () => {
    const pinned = node({
      "--zeros-layout-x": "end",
      left: "40px",
      right: "260px",
    });
    expect(preserveDesignLayoutPins(pinned, { left: "50px" })).toEqual({
      left: "auto",
      right: "250px",
    });
    expect(preserveDesignLayoutPins(pinned, { width: "120px" })).toEqual({
      left: "auto",
      right: "240px",
      width: "120px",
    });
    const centered = node({ "--zeros-layout-y": "center" });
    expect(preserveDesignLayoutPins(centered, { top: "40px" })).toEqual({
      top: "calc(50% - 110px)",
    });
  });

  it("includes Layout rotation and mirroring in direct-manipulation geometry", () => {
    const turned = designLayoutTransform(
      node({ rotate: "90deg", scale: "-1 1", transform: "none" }),
    );
    expect(turned.rotate).toBeCloseTo(-90);
    expect(turned.scaleX).toBe(1);
    expect(turned.scaleY).toBe(-1);
  });
  it("uses None for normal flow and never hides a frame when disabling automatic layout", () => {
    expect(designLayoutMode("block")).toBe("none");
    expect(designLayoutMode("inline-flex")).toBe("flex");
    expect(designLayoutMode("inline-grid")).toBe("grid");
    expect(designLayoutModeStyles("none")).toEqual({ display: "block" });
  });

  it("rounds Layout numbers without changing raw CSS functions or other editors", () => {
    expect(roundDesignLayoutValue("1395.140625px")).toBe("1395px");
    expect(roundDesignLayoutValue("650.875px")).toBe("651px");
    expect(roundDesignLayoutValue("-0.2deg")).toBe("0deg");
    expect(roundDesignLayoutValue("33.4%")).toBe("33%");
    for (const value of ["1.5rem", "0.25em", "0.25turn", "2.5vw"]) expect(roundDesignLayoutValue(value)).toBe(value);
    expect(roundDesignLayoutValue("calc(50% - 2.5px)")).toBe(
      "calc(50% - 2.5px)",
    );
    expect(designLayoutFieldValue(node(), "left")).toBe("40px");
    expect(designLayoutFieldValue(node(), "width")).toBe("100px");
  });

  it("pins a child to its parent's far edge without moving it or replacing its transform", () => {
    const styles = designLayoutActionStyles(node(), {
      type: "constraint",
      axis: "x",
      value: "end",
    });
    expect(styles).toMatchObject({
      position: "absolute",
      left: "auto",
      right: "260px",
      width: "100px",
    });
    expect(styles.transform).toBeUndefined();
    expect(styles.top).toBeUndefined();
    expect(
      designLayoutConstraint(
        {
          ...node(),
          styles: { ...node().styles, ...styles },
        } as DesignRuntimeNodeDetails,
        "x",
      ),
    ).toBe("end");
  });

  it("centers responsively with a preserved offset and stretches between two pins", () => {
    expect(
      designLayoutActionStyles(node(), {
        type: "constraint",
        axis: "x",
        value: "center",
      }),
    ).toMatchObject({
      left: "calc(50% - 160px)",
      right: "auto",
      width: "100px",
    });
    expect(
      designLayoutActionStyles(node(), {
        type: "constraint",
        axis: "y",
        value: "stretch",
      }),
    ).toMatchObject({ top: "30px", bottom: "210px", height: "auto" });
  });

  it("aligns the visible corners of a rotated layer with each parent edge", () => {
    const child = node({ rotate: "30deg", height: "70px", width: "100px" });
    child.box = { ...child.box!, width: 100, height: 70 };
    const align = (axis: "x" | "y", value: "start" | "center" | "end") =>
      designLayoutActionStyles(child, { type: "align", axis, value, target: "self" });
    expect(align("x", "start")).toMatchObject({ left: "11px", right: "auto" });
    expect(align("x", "end").left).toBe("289px");
    expect(align("x", "center").left).toBe("150px");
    expect(align("y", "start")).toMatchObject({ top: "20px", bottom: "auto" });
    expect(align("y", "end").top).toBe("210px");
    expect(align("y", "center").top).toBe("115px");
  });

  it("centers a layer turned around its corner and accounts for its margin", () => {
    const child = node({ rotate: "90deg", transformOrigin: "0px 0px", marginLeft: "8px" });
    // Painted width is 60px, all to the left of the pivot.
    expect(
      designLayoutActionStyles(child, { type: "align", axis: "x", value: "center" }),
    ).toMatchObject({ left: "222px", width: "100px" });
  });

  it("aligns with parent geometry, not frame-space or rotated bounding-box dimensions", () => {
    expect(
      designLayoutActionStyles(node(), {
        type: "align",
        axis: "x",
        value: "end",
      }),
    ).toMatchObject({ left: "300px", right: "auto" });
    expect(
      designLayoutActionStyles(node(), {
        type: "align",
        axis: "y",
        value: "center",
      }),
    ).toMatchObject({ top: "120px", bottom: "auto" });
  });

  it("keeps content-box sizing and margins consistent with the designer's border box", () => {
    const details = node({
      boxSizing: "content-box",
      paddingLeft: "10px",
      paddingRight: "10px",
      borderLeftWidth: "2px",
      borderRightWidth: "2px",
      marginLeft: "8px",
      marginRight: "12px",
    });
    expect(
      designLayoutActionStyles(details, {
        type: "size",
        axis: "x",
        value: 150,
      }),
    ).toMatchObject({ width: "126px" });
    expect(
      designLayoutActionStyles(details, {
        type: "constraint",
        axis: "x",
        value: "end",
      }),
    ).toMatchObject({ right: "248px", width: "76px" });
  });

  it("moves or resizes by an amount from each layer's own value, for a Mixed scrub", () => {
    const details = node();
    expect(designLayoutActionStyles(details, { type: "size", axis: "x", value: 10, by: true })).toMatchObject({ width: "110px" });
    expect(designLayoutActionStyles(details, { type: "size", axis: "x", value: -500, by: true })).toMatchObject({ width: "0px" });
    expect(designLayoutActionStyles(details, { type: "position", axis: "y", value: 5, by: true })).toMatchObject({ top: "35px" });
    // From the value the scrub began with, not one its preview already moved.
    expect(designLayoutActionStyles(node({ width: "200px" }), { type: "size", axis: "x", value: 10, by: true, bases: { child: 100 } })).toMatchObject({ width: "110px" });
    expect(designLayoutActionStyles(details, { type: "rotate", delta: 15, bases: { child: 30 } })).toMatchObject({ rotate: "45deg" });
  });

  it("clears the obsolete far edge when typing a position on a right-pinned child", () => {
    expect(
      designLayoutActionStyles(node({ left: "auto", right: "260px" }), {
        type: "position",
        axis: "x",
        value: 25.7,
      }),
    ).toMatchObject({ left: "26px", right: "auto" });
  });

  it("reads and edits a relocated layer at the position it is drawn, normalizing an older translate", () => {
    // Older relocations saved the layer's offset in transform: drawn 66, 223
    // from a box at 0, 0. X and Y must read where it is drawn.
    const legacy = node({ left: "0px", top: "0px", transform: "matrix(1, 0, 0, 1, 66, 223)", transformOrigin: "0px 0px" });
    legacy.layout = { ...legacy.layout!, x: 0, y: 0 };
    expect(designLayoutFieldValue(legacy, "left")).toBe("66px");
    expect(designLayoutFieldValue(legacy, "top")).toBe("223px");
    expect(designLayoutActionStyles(legacy, { type: "position", axis: "x", value: 100 })).toMatchObject({ left: "100px", top: "223px", transform: "none" });
    expect(designLayoutActionStyles(legacy, { type: "align", axis: "x", value: "start" })).toMatchObject({ left: "0px", top: "223px", transform: "none" });
    // A turned layer keeps its pose, only its offset becomes its position.
    const turned = node({ left: "0px", top: "0px", transform: "matrix(0, 1, -1, 0, 66, 223)", transformOrigin: "0px 0px" });
    turned.layout = { ...turned.layout!, x: 0, y: 0 };
    expect(designLayoutActionStyles(turned, { type: "position", axis: "y", value: 10 })).toMatchObject({ left: "66px", top: "10px", transform: "matrix(0,1,-1,0,0,0)" });
    // A layer without an offset keeps its transform untouched, and so does an
    // authored translate: it is the layer's Transform, not its position.
    expect(designLayoutActionStyles(node(), { type: "position", axis: "x", value: 12 }).transform).toBeUndefined();
    const authored = node({ transform: "matrix(0.98, 0.17, -0.17, 0.98, 5, 8)", transformOrigin: "50px 30px" });
    expect(designLayoutFieldValue(authored, "left")).toBe("40px");
    expect(designLayoutActionStyles(authored, { type: "position", axis: "x", value: 12 }).transform).toBeUndefined();
    const written = { ...legacy, authoredStyles: { transform: { origin: "inline" as const, value: "translate(66px, 223px)" } } };
    expect(designLayoutFieldValue(written, "left")).toBe("0px");
  });

  it("rotates clockwise relative to each layer and preserves translation and scale", () => {
    const details = node({
      rotate: "30deg",
      transform: "matrix(1, 0, 0, 1, 24, 12)",
      scale: "2 3",
    });
    expect(
      designLayoutActionStyles(details, { type: "rotate", delta: 90 }),
    ).toEqual({ rotate: "120deg" });
    expect(
      designLayoutActionStyles(details, { type: "flip", axis: "x" }),
    ).toEqual({ scale: "-2 3" });
    expect(
      designLayoutActionStyles(node({ scale: "-2 3" }), {
        type: "flip",
        axis: "x",
      }),
    ).toEqual({ scale: "2 3" });
  });

  it("folds only a legacy relocation offset into each active pin", () => {
    const left = node({ left: "10px", top: "20px", right: "auto", bottom: "auto", transform: "matrix(1, 0, 0, 1, 6, 8)", transformOrigin: "0px 0px" });
    left.authoredStyleProperties = ["left", "top", "transform"];
    expect(foldTransformOffset(left)?.styles).toMatchObject({ left: "16px", top: "28px" });
    expect(hasLegacyRelocationCandidate("transform: matrix(1, 0, 0, 1, 6, 8);")).toBe(true);

    const right = node({ left: "auto", top: "auto", right: "30px", bottom: "40px", transform: "matrix(1, 0, 0, 1, 6, 8)", transformOrigin: "0px 0px" });
    right.authoredStyleProperties = ["right", "bottom", "transform"];
    expect(foldTransformOffset(right)?.styles).toMatchObject({ right: "24px", bottom: "32px" });

    const stretched = node({ left: "10px", top: "20px", right: "30px", bottom: "40px", transform: "matrix(0, 1, -1, 0, 6, 8)", transformOrigin: "0px 0px" });
    stretched.authoredStyleProperties = ["left", "right", "top", "bottom", "transform"];
    expect(foldTransformOffset(stretched)?.styles).toMatchObject({ left: "16px", right: "24px", top: "28px", bottom: "32px" });
    expect(foldTransformOffset(stretched)?.styles.transform).toBe("matrix(0,1,-1,0,0,0)");

    expect(hasLegacyRelocationCandidate("transform: translate(6px, 8px);")).toBe(false);
    expect(hasLegacyRelocationCandidate("transform: matrix(1, 0, 0, 1, 0, 0);")).toBe(false);
    expect(hasLegacyRelocationCandidate("transform-origin: 50px 30px; transform: matrix(1, 0, 0, 1, 6, 8);")).toBe(false);
  });
});
