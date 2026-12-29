import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import {
  canInsertDesignFrame,
  designUngroupOperations,
  designWrapInFlow,
  designWrapSelectionOperations,
  designShiftAConvertsInPlace,
  designDrawnFrameWrapOperations,
  designFrameInsertion,
  designFrameInsertionOperations,
  designTreeChildIds,
  designSizeInChildCoordinateSpace,
} from "../design-frame-insertion";

const parent: DesignRuntimeNodeDetails = {
  sourceVersion: "a".repeat(24),
  oid: "parent",
  tag: "div",
  name: "Frame",
  text: null,
  selector: '[data-oid="parent"]',
  visible: true,
  breadcrumb: [],
  rect: { x: 10, y: 20, width: 200, height: 200 },
  childCoordinateSpace: [2, 0, 0, 2, 10, 20],
  styles: { display: "block", position: "static" },
};

describe("child frame insertion", () => {
  it("lets Shift+A lay out one selected frame in place, as Figma does, and wraps anything else", () => {
    const children: NonNullable<DesignRuntimeNodeDetails["childrenLayout"]> = { count: 2, nodeIds: ["a", "b"], x: "start", y: "start", truncated: false };
    const frame: DesignRuntimeNodeDetails = { ...parent, childrenLayout: children };
    expect(designShiftAConvertsInPlace([frame])).toBe(true);
    // A frame that already flows, an empty frame, text, an image, or several
    // layers are wrapped in a new flow instead.
    expect(designShiftAConvertsInPlace([{ ...frame, styles: { ...frame.styles, display: "flex" } }])).toBe(false);
    expect(designShiftAConvertsInPlace([{ ...frame, childrenLayout: { ...children, count: 0, nodeIds: [] } }])).toBe(false);
    expect(designShiftAConvertsInPlace([{ ...frame, tag: "p", text: "Hello" }])).toBe(false);
    expect(designShiftAConvertsInPlace([{ ...frame, tag: "img" }])).toBe(false);
    expect(designShiftAConvertsInPlace([frame, { ...frame, oid: "other" }])).toBe(false);
    expect(designShiftAConvertsInPlace([null])).toBe(false);
  });
  it("reads a layer's direct children, or the frame root's top level", () => {
    const leaf = (oid: string, children: DesignRuntimeTreeNode[] = []): DesignRuntimeTreeNode =>
      ({ oid, tag: "div", name: oid, text: null, visible: true, children });
    const tree = [leaf("card", [leaf("title"), leaf("row", [leaf("deep")])]), leaf("footer")];
    expect(designTreeChildIds(tree, "card", "body")).toEqual(["title", "row"]);
    expect(designTreeChildIds(tree, "body", "body")).toEqual(["card", "footer"]);
    expect(designTreeChildIds(tree, "missing", "body")).toEqual([]);
    // A frame root the tree lists (a seeded <main>) is read like any layer.
    expect(designTreeChildIds([leaf("main", [leaf("label")])], "main", "main")).toEqual(["label"]);
  });
  it("adopts free layers a drawn frame fully encloses, keeping their canvas place", () => {
    const free = (oid: string, x: number, y: number, extra: Partial<DesignRuntimeNodeDetails["styles"]> = {}) => ({
      ...parent, oid, styles: { ...parent.styles, position: "absolute", ...extra },
      layout: { ...parent.layout!, parentId: parent.oid, x, y }, rect: { x, y, width: 61, height: 19 },
    }) as DesignRuntimeNodeDetails;
    const bounds = { x: 40, y: 30, width: 200, height: 80 };
    const ops = designDrawnFrameWrapOperations(parent, "drawn", bounds, [
      free("inside", 60, 40), free("overlapping", 200, 40), free("rotated", 60, 40, { transform: "rotate(10deg)" }),
      { ...free("flow", 60, 40), styles: { ...parent.styles, position: "static" } }, null,
    ]);
    expect(ops).toEqual([
      expect.objectContaining({ type: "node.move", nodeId: "inside", parentId: "drawn", beforeId: null }),
      expect.objectContaining({ type: "node.set-styles", nodeId: "inside", styles: { left: "20px", top: "10px", right: "auto", bottom: "auto" } }),
    ]);
    expect(designDrawnFrameWrapOperations({ ...parent, styles: { ...parent.styles, display: "flex" } }, "drawn", bounds,
      [free("inside", 60, 40)])).toEqual([]);
    // A percentage size would resolve against the drawn frame; it keeps its measured pixels.
    const percent = free("percent", 60, 40);
    percent.layout = { ...percent.layout!, widthValue: "50%", heightValue: "auto" };
    percent.styles = { ...percent.styles, width: "61px", boxSizing: "border-box" };
    expect(designDrawnFrameWrapOperations(parent, "drawn", bounds, [percent])[1]).toMatchObject({
      styles: { left: "20px", top: "10px", width: "61px" } });
    expect(designDrawnFrameWrapOperations(parent, "drawn", bounds, [percent])[1]).not.toHaveProperty("styles.height");
    // A layer stretched between both insets keeps its size on that axis.
    const stretched = free("stretched", 60, 40, { left: "20px", right: "119px", width: "61px", boxSizing: "border-box" });
    stretched.authoredStyleProperties = ["position", "left", "right", "top"];
    const placed = designDrawnFrameWrapOperations(parent, "drawn", bounds, [stretched])[1];
    expect(placed).toMatchObject({ styles: { left: "20px", right: "auto", width: "61px" } });
    expect(placed).not.toHaveProperty("styles.height");
  });
  it("wraps free layers of a static parent without re-anchoring the parent's other overlays", () => {
    // The parent sits 200px inside its positioned ancestor; its free layers
    // are anchored to that ancestor.
    const free = (oid: string, x: number) => ({ ...parent, oid,
      styles: { ...parent.styles, position: "absolute", left: `${x + 200}px`, top: "220px" },
      layout: { parentId: parent.oid, x, y: 20, isContainingBlock: false }, rect: { x, y: 20, width: 61, height: 19 },
    }) as unknown as DesignRuntimeNodeDetails;
    const ops = designWrapInFlow(parent, [free("a", 10), free("b", 84)], "wrap");
    expect(ops.some(op => op.type === "node.set-styles" && op.nodeId === parent.oid)).toBe(false);
    expect(ops.find(op => op.type === "node.set-html")?.html).toContain("position:absolute;left:210px;top:220px;");
  });
  it("groups absolute layers into a transparent wrapper without changing their canvas positions", () => {
    const absolute = (oid: string, x: number, width = 61) => ({
      ...parent,
      oid,
      styles: {
        ...parent.styles,
        position: "absolute",
        left: `${x}px`,
        top: "30px",
        width: `${width}px`,
        height: "60px",
        boxSizing: "border-box",
      },
      layout: {
        parentId: "parent",
        x,
        y: 30,
        parentWidth: 200,
        parentHeight: 200,
        parentDisplay: "block",
        parentPosition: "relative",
        isContainingBlock: true,
      },
      box: { x, y: 30, width, height: 60, rotation: 0, scaleX: 1, scaleY: 1, originX: 0.5, originY: 0.5 },
      rect: { x, y: 30, width, height: 60 },
    }) as DesignRuntimeNodeDetails;
    const ops = designWrapSelectionOperations(
      parent,
      [absolute("a", 10), absolute("b", 84, 64)],
      "selection-group-test",
      "group",
    );
    const html = ops.find((op) => op.type === "node.set-html");
    expect(html).toMatchObject({
      nodeId: "parent",
      html: expect.stringContaining("left:10px;top:30px;width:138px;height:60px"),
    });
    expect(html?.html).toContain("background-color:transparent");
    expect(
      ops.find((op) => op.type === "node.move" && op.nodeId === "selection-group-test"),
    ).toMatchObject({ beforeId: "b" });

    expect(
      ops.find(
        (op) => op.type === "node.set-styles" && op.nodeId === "b",
      ),
    ).toMatchObject({
      styles: { left: "74px", top: "0px" },
    });
  });

  it("rejects ungrouping an ordinary drawn frame", () => {
    const drawn = {
      ...parent,
      oid: "frame-drawn",
      layout: { parentId: "parent", x: 10, y: 30, parentWidth: 200, parentHeight: 200, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
    } as DesignRuntimeNodeDetails;
    expect(() => designUngroupOperations(parent, drawn, [])).toThrow(
      /select a group/i,
    );
  });

  it("ungroups a pasted wrapper and preserves its rotated child in parent coordinates", () => {
    const layout = { parentId: parent.oid, x: 0, y: 0, parentWidth: 200, parentHeight: 200,
      parentDisplay: "block", parentPosition: "relative", isContainingBlock: true };
    const group = { ...parent, oid: "copy-1", selectionWrapper: true, layout,
      styles: { position: "absolute", rotate: "90deg" } } as DesignRuntimeNodeDetails;
    const child = { ...parent, oid: "child", layout: { ...layout, parentId: group.oid },
      borderCoordinateSpace: [0, 2, -2, 0, 110, 80], styles: { position: "absolute" } } as DesignRuntimeNodeDetails;
    const placement = { left: "50px", top: "30px", transform: "matrix(0,1,-1,0,0,0)", "transform-origin": "0 0" };
    for (const oid of ["selection-group-legacy", "copy-1"]) {
      const operations = designUngroupOperations(parent, { ...group, oid }, [{ ...child, layout: { ...child.layout!, parentId: oid } }]);
      expect(operations.find(op => op.type === "node.set-styles")).toMatchObject({ styles: placement });
    }
  });

  it("promotes children of a pasted flow group into the same flow slot on Ungroup", () => {
    const layout = { parentId: parent.oid, x: 0, y: 40, parentWidth: 200, parentHeight: 200,
      parentDisplay: "flex", parentPosition: "relative", isContainingBlock: true };
    const group = { ...parent, oid: "copy-flow", selectionWrapper: true, layout, styles: { position: "relative" } } as DesignRuntimeNodeDetails;
    const children = ["a", "b"].map(oid => ({ ...parent, oid, styles: { position: "absolute" },
      layout: { ...layout, parentId: group.oid } } as DesignRuntimeNodeDetails));
    const operations = designUngroupOperations({ ...parent, styles: { display: "flex" } }, group, children);
    expect(operations.filter(op => op.type === "node.move").map(op => [op.nodeId, op.beforeId])).toEqual([["a", group.oid], ["b", group.oid]]);
    for (const op of operations.filter(op => op.type === "node.set-styles")) {
      expect(op.styles).toMatchObject({ position: "relative", left: "auto", top: "auto" });
    }
  });

  it("puts layers that stood in a group's row back into the row around it, unchanged", () => {
    const layout = { parentId: parent.oid, x: 0, y: 40, parentWidth: 200, parentHeight: 200,
      parentDisplay: "flex", parentPosition: "relative", isContainingBlock: true };
    const group = { ...parent, oid: "selection-group-row", layout, styles: { display: "flex", position: "static", order: "0" } } as DesignRuntimeNodeDetails;
    const child = (oid: string, order: string) => ({ ...parent, oid, styles: { position: "static", order }, layout: { ...layout, parentId: group.oid } }) as DesignRuntimeNodeDetails;
    const operations = designUngroupOperations({ ...parent, styles: { display: "flex" } }, group, [child("a", "0"), child("b", "1")]);
    expect(operations.map((op) => [op.type, "nodeId" in op ? op.nodeId : null])).toEqual([["node.move", "a"], ["node.move", "b"], ["node.set-styles", "b"], ["node.delete", group.oid]]);
    expect(operations.find((op) => op.type === "node.set-styles")).toMatchObject({ styles: { order: "0" } });
  });

  it("ungroups a generated wrapper by restoring children to its parent", () => {
    const group = {
      ...parent,
      oid: "selection-group-test",
      styles: { ...parent.styles, position: "absolute", left: "10px", top: "30px" },
      layout: { parentId: "parent", x: 10, y: 30, parentWidth: 200, parentHeight: 200, parentDisplay: "block", parentPosition: "relative", isContainingBlock: true },
    } as DesignRuntimeNodeDetails;
    const child = {
      ...parent,
      oid: "a",
      borderCoordinateSpace: [1, 0, 0, 1, 38, 80],
      styles: { ...parent.styles, rotate: "12deg", position: "absolute", left: "4px", top: "0px" },
      layout: { parentId: "selection-group-test", x: 4, y: 0, parentWidth: 138, parentHeight: 60, parentDisplay: "block", parentPosition: "absolute", isContainingBlock: true },
    } as DesignRuntimeNodeDetails;
    const ops = designUngroupOperations(parent, group, [child]);
    expect(ops).toContainEqual(
      expect.objectContaining({ type: "node.delete", nodeId: "selection-group-test" }),
    );
    expect(
      ops.find(
        (op) => op.type === "node.set-styles" && op.nodeId === "a",
      ),
    ).toMatchObject({ styles: { left: "14px" } });
    expect(ops.find(op => op.type === "node.set-styles")).not.toMatchObject({ styles: { rotate: "none" } });
  });

  it("keeps the slot block layers reserve when Shift+A wraps them", () => {
    // Two stacked paragraphs of an auto-height card: the wrapper stays in
    // flow where the first one stood, so the card keeps its height.
    const paragraph = (oid: string, y: number) => ({ ...parent, oid, tag: "p", text: oid,
      styles: { ...parent.styles, position: "static" },
      layout: { parentId: parent.oid, x: 0, y }, rect: { x: 0, y, width: 180, height: 19 },
    }) as unknown as DesignRuntimeNodeDetails;
    const ops = designWrapInFlow(parent, [paragraph("second", 40), paragraph("first", 0)], "wrap");
    const html = ops.find(op => op.type === "node.set-html")?.html ?? "";
    expect(html).toContain("position:relative;display:flex;flex-direction:column;");
    expect(html).not.toContain("left:");
    expect(ops.find(op => op.type === "node.move" && op.nodeId === "wrap")).toMatchObject({ parentId: parent.oid, beforeId: "first" });
    expect(ops.some(op => op.type === "node.set-styles" && op.nodeId === parent.oid)).toBe(false);
  });
  it("wraps siblings in spatial order, infers the gap and leaves a label content-sized", () => {
    const item = (oid: string, x: number) => ({ ...parent, oid,
      layout: { parentId: parent.oid, x, y: 20 }, rect: { x, y: 20, width: 61, height: 19 },
      textSizing: { width: "max-content", height: "auto", availableWidth: 200 },
    }) as DesignRuntimeNodeDetails;
    const ops = designWrapInFlow(parent, [item("right", 84), item("left", 10)], "wrap");
    expect(ops.find(op => op.type === "node.set-html")?.html).toContain("width:max-content;height:max-content;");
    expect(ops.find(op => op.type === "node.set-html")?.html).toContain("flex-direction:row;gap:13px;");
    expect(ops.flatMap(op => op.type === "node.move" && op.parentId === "wrap" ? [op.nodeId] : [])).toEqual(["left", "right"]);
    expect(ops.find(op => op.type === "node.set-styles" && op.nodeId === "right")).toMatchObject({ styles: { width: "max-content", height: "auto" } });
  });
  describe("Shift+A on layers with margins and broken widths", () => {
    const item = (oid: string, x: number, width: number, styles: Record<string, string> = {}) => ({ ...parent, oid,
      styles: { ...parent.styles, boxSizing: "border-box", ...styles },
      layout: { parentId: parent.oid, x, y: 20 }, rect: { x, y: 20, width, height: 19 },
    }) as unknown as DesignRuntimeNodeDetails;
    const wrapped = (...nodes: DesignRuntimeNodeDetails[]) => {
      const ops = designWrapInFlow(parent, nodes, "wrap");
      return { html: ops.find(op => op.type === "node.set-html")?.html,
        styles: ops.flatMap(op => op.type === "node.set-styles" ? [op.styles] : []) };
    };
    it("counts the margins between two layers once, in the gap", () => {
      const margins = { marginLeft: "6px", marginRight: "10px" };
      const { html, styles } = wrapped(item("a", 6, 60, margins), item("b", 82, 60, margins), item("c", 158, 60));
      expect(html).toContain("gap:16px;");
      expect(styles[0]).toMatchObject({ "margin-right": "0px" });
      expect(styles[0]).not.toHaveProperty("margin-left");
      expect(styles[1]).toMatchObject({ "margin-left": "0px", "margin-right": "0px" });
      expect(styles[2]).not.toHaveProperty("margin-left");
    });
    it("leaves layers that overlap through their margins overlapping", () => {
      const { html, styles } = wrapped(item("a", 0, 32), item("b", 24, 32, { marginLeft: "-8px" }));
      expect(html).toContain("gap:0px;");
      expect(styles[1]).not.toHaveProperty("margin-left");
    });
    it("never makes a layer narrower, so that no label breaks", () => {
      const { html, styles } = wrapped(item("a", 20, 64.59375), item("b", 92.59375, 70), item("c", 170.59375, 70.03125));
      expect(html).toContain("gap:8px;");
      expect(styles.map(({ width }) => width)).toEqual(["64.6px", "70px", "70.04px"]);
    });
  });
  it("creates an opaque white frame with no auto layout", () => {
    const operation = designFrameInsertionOperations(parent, "child", {
      x: 10,
      y: 20,
    }).find((entry) => entry.type === "node.set-html");
    expect(operation?.html).toContain("display:block;");
    expect(operation?.html).toContain("background-color:#ffffff;opacity:1;"); // check:ui ignore-line -- authored canvas frame color, not editor chrome.
  });
  it("converts a drawn size into a scaled parent's child coordinates", () => {
    expect(
      designSizeInChildCoordinateSpace(parent, { x: 40, y: 20 }),
    ).toEqual({ x: 20, y: 10 });
  });
  it("keeps a square drawn size nonzero inside a rotated parent", () => {
    const half = Math.SQRT1_2;
    expect(
      designSizeInChildCoordinateSpace(
        { ...parent, childCoordinateSpace: [half, -half, half, half, 10, 20] },
        { x: 40, y: 40 },
      ),
    ).toEqual({ x: 40, y: 40 });
  });
  it("keeps the click-created default size inside a rotated and scaled parent", () => {
    const operations = designFrameInsertionOperations(
      { ...parent, childCoordinateSpace: [1, 1, -1, 1, 10, 20] },
      "child",
      { x: 10, y: 40 },
      undefined,
    );
    const insertion = operations.find(
      (operation) => operation.type === "node.set-html",
    );
    expect(insertion?.html).toContain(
      "left:10px;top:10px;width:100px;height:100px;",
    );
  });
  it("skips controls and structural tags that cannot contain a frame", () => {
    for (const tag of ["input", "img", "br", "select", "table", "tr", "ul"])
      expect(canInsertDesignFrame({ ...parent, tag })).toBe(false);
    expect(canInsertDesignFrame(parent)).toBe(true);
    expect(
      canInsertDesignFrame({ ...parent, styles: { display: "contents" } }),
    ).toBe(false);
  });
  it("keeps both drawn edges on their nearest whole pixel after inverse scaling", () => {
    const operations = designFrameInsertionOperations(
      parent,
      "child",
      { x: 11.2, y: 21.2 },
      { x: 210.4, y: 220.4 },
    );
    const insertion = operations.find(
      (operation) => operation.type === "node.set-html",
    );
    expect(insertion).toMatchObject({ nodeId: "parent", mode: "append" });
    expect(insertion?.html).toContain(
      "left:1px;top:1px;width:99px;height:99px;",
    );
    expect(operations[0]).toMatchObject({
      type: "node.set-styles",
      nodeId: "parent",
      styles: { position: "relative" },
    });
  });

  it.each(["flex", "inline-flex", "grid", "inline-grid"])(
    "adds a drawn frame to the end of %s flow without rewriting the parent",
    (display) => {
      const operations = designFrameInsertionOperations(
        { ...parent, styles: { ...parent.styles, display } },
        "child",
        { x: 10, y: 20 },
        { x: 210, y: 220 },
      );
      expect(operations).toHaveLength(1);
      const insertion = operations[0];
      if (insertion?.type !== "node.set-html")
        throw new Error("Missing insertion");
      expect(insertion).toMatchObject({ nodeId: "parent", mode: "append" });
      expect(insertion.html).toContain(
        "display:block;position:relative;width:100px;height:100px;",
      );
      expect(insertion.html).not.toContain("left:");
    },
  );

  it("writes a drawn layer's name and moves it to its place in the flow", () => {
    const { operations, insert } = designFrameInsertion({ ...parent, styles: { ...parent.styles, display: "flex" } }, "child",
      { x: 10, y: 20 }, { x: 210, y: 220 }, { name: "Rectangle", place: { beforeId: "second", order: 2 } });
    expect(operations).toHaveLength(2);
    expect(operations[0]).toMatchObject({ type: "node.set-html", mode: "append" });
    expect(operations[0]?.type === "node.set-html" && operations[0].html).toBe(
      `<div data-oid="child" data-name="Rectangle" style="${insert.style}"></div>`);
    expect(insert.style.endsWith("order:2;")).toBe(true);
    expect(operations[1]).toMatchObject({ type: "node.move", nodeId: "child", parentId: "parent", beforeId: "second" });
    expect(insert).toMatchObject({ parentId: "parent", beforeId: "second" });
  });

  it("places a drawn frame absolutely inside an ordinary block parent", () => {
    const operations = designFrameInsertionOperations(
      parent,
      "child",
      { x: 10, y: 20 },
      { x: 210, y: 220 },
    );
    expect(operations[0]).toMatchObject({
      type: "node.set-styles",
      nodeId: "parent",
      styles: { position: "relative" },
    });
    const insertion = operations[1];
    if (insertion?.type !== "node.set-html")
      throw new Error("Missing insertion");
    expect(insertion.html).toContain(
      "display:block;position:absolute;left:0px;top:0px;width:100px;height:100px;",
    );
  });
});
