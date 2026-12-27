import { describe, expect, it } from "vitest";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import {
  canFillDesignContainer,
  canHugDesignContents,
  designSizingMode,
  designSizingStyles,
  designAutoLayoutAlignment,
  designAutoLayoutAlignmentStyles,
  designAutoLayoutFlowStyles,
  designGridTrackCount,
  designAutoLayoutUpdates,
  designInferredAutoLayoutFlow,
  designFrameAlwaysClips,
  designFrameResizeRootGeometry,
  designFrameResizeRootStyles,
  designFrameRootFixedStyles,
} from "../design-auto-layout-values";

const node = (
  styles: Record<string, string> = {},
  parentDisplay = "flex",
  direction = "row",
): DesignRuntimeNodeDetails => ({
  sourceVersion: "a".repeat(24),
  oid: "child",
  tag: "div",
  name: "Child",
  text: null,
  selector: '[data-oid="child"]',
  visible: true,
  breadcrumb: [],
  rect: { x: 0, y: 0, width: 120, height: 80 },
  layout: {
    x: 0,
    y: 0,
    parentId: "parent",
    parentWidth: 400,
    parentHeight: 300,
    parentDisplay,
    parentPosition: "relative",
    parentFlexDirection: direction,
    parentAlignItems: "stretch",
    parentJustifyItems: "stretch",
    widthValue: "120px",
    heightValue: "80px",
    isContainingBlock: true,
  },
  styles: {
    display: "block",
    position: "relative",
    width: "120px",
    height: "80px",
    boxSizing: "border-box",
    ...styles,
  },
});

describe("auto layout shortcut", () => {
  const at = (x: number, y: number, width = 100, height = 40) => ({ rect: { x, y, width, height } });
  it("runs in the direction the children already sit, as Figma's Shift+A does", () => {
    expect(designInferredAutoLayoutFlow([at(0, 0), at(120, 4), at(240, 0)])).toBe("row");
    expect(designInferredAutoLayoutFlow([at(0, 0), at(6, 60), at(0, 120)])).toBe("column");
    // A wrapped grid of cards reads as rows stacked down the page.
    expect(designInferredAutoLayoutFlow([at(0, 0), at(120, 0), at(0, 200), at(120, 200), at(0, 400)])).toBe("column");
  });
  it("stacks a single child or none vertically", () => {
    expect(designInferredAutoLayoutFlow([])).toBe("column");
    expect(designInferredAutoLayoutFlow([at(40, 40)])).toBe("column");
  });
});

describe("auto layout intent", () => {
  it.each(["row", "column", "grid"] as const)(
    "preserves overlays and responsive flow children when enabling %s",
    (flow) => {
      const parent = { ...node({ display: "block" }), oid: "parent" };
      const background = {
        ...node({ position: "absolute", width: "400px", height: "300px" }, "block"),
        oid: "background",
      };
      const copy = node({ position: "relative", top: "4px", maxWidth: "520px" }, "block");
      copy.layout!.widthValue = "80%";
      copy.layout!.heightValue = "auto";
      const fixed = { ...background, oid: "fixed", styles: { position: "fixed" } };
      const updates = designAutoLayoutUpdates([parent], [background, copy, fixed], flow);
      // The full-height background must not consume the first flex/grid slot,
      // and ordinary flow content must remain responsive to later text/size edits.
      expect([...updates.keys()]).toEqual(["parent"]);
    },
  );

  it("brings free children into a new auto layout at their flow place, not the offset they were drawn at", () => {
    // A nested frame was placed with a translate; vertical auto layout must
    // stack it at the top-left, as in a design tool.
    const parent = { ...node({ display: "block" }, "block"), oid: "parent" };
    const moved = { ...node({ position: "absolute", left: "0px", top: "0px", transform: "matrix(1, 0, 0, 1, 66, 223)", transformOrigin: "0px 0px" }, "block"), oid: "moved" };
    const turned = { ...node({ position: "absolute", left: "10px", top: "20px", transform: "matrix(0, 1, -1, 0, 5, 6)", transformOrigin: "0px 0px" }, "block"), oid: "turned" };
    const updates = designAutoLayoutUpdates([parent], [moved, turned], "column");
    expect(updates.get("moved")).toMatchObject({ position: "relative", left: "auto", top: "auto", transform: "none" });
    expect(updates.get("turned")).toMatchObject({ position: "relative", transform: "matrix(0,1,-1,0,0,0)" });
  });

  it("keeps drawn spacing and hug text when Shift+A lays out a free frame", () => {
    const parent = { ...node({ display: "block" }, "block"), oid: "parent", rect: { x: 0, y: 0, width: 400, height: 400 } };
    const label = (oid: string, y: number) => {
      const text = { ...node({ position: "absolute", width: "78px", height: "19px" }, "block"), oid };
      text.layout = { ...text.layout!, x: 58, y, widthValue: "max-content", heightValue: "auto" };
      text.rect = { x: 58, y, width: 78, height: 19 };
      return text;
    };
    const shiftA = { drawnSpacing: true };
    const updates = designAutoLayoutUpdates([parent], [label("a", 120), label("b", 188), label("c", 256)], "column", shiftA);
    expect(updates.get("parent")).toMatchObject({ display: "flex", "flex-direction": "column", gap: "49px",
      "padding-left": "58px", "padding-right": "264px", "padding-top": "120px", "padding-bottom": "125px" });
    expect(updates.get("a")).toMatchObject({ position: "relative", width: "max-content" });
    // The panel's Auto layout buttons keep the container's own spacing.
    const panel = designAutoLayoutUpdates([parent], [label("a", 120), label("b", 188)], "column").get("parent")!;
    expect(panel).not.toHaveProperty("gap");
    expect(panel).not.toHaveProperty("padding-left");
    // Authored spacing stays as it is.
    const spaced = { ...parent, styles: { ...parent.styles, gap: "8px", paddingLeft: "4px" } };
    const kept = designAutoLayoutUpdates([spaced], [label("a", 120), label("b", 188)], "column", shiftA).get("parent")!;
    expect(kept).not.toHaveProperty("gap");
    expect(kept).not.toHaveProperty("padding-left");
    expect(kept).toMatchObject({ "padding-right": "264px", "padding-top": "120px", "padding-bottom": "193px" });
    // An authored zero is authored spacing too.
    const zero = { ...parent, authoredStyleProperties: ["gap", "padding-left"], styles: { ...parent.styles, gap: "0px", paddingLeft: "0px" } };
    const zeroKept = designAutoLayoutUpdates([zero], [label("a", 120), label("b", 188)], "column", shiftA).get("parent")!;
    expect(zeroKept).not.toHaveProperty("gap");
    expect(zeroKept).not.toHaveProperty("padding-left");
    expect(zeroKept).toMatchObject({ "padding-top": "120px" });
  });

  it("keeps a text on its line when Column goes back to Free", () => {
    const parent = { ...node({ display: "flex", flexDirection: "column" }, "block"), oid: "parent" };
    const text = (oid: string, widthValue: string, layout = {}) => {
      const child = { ...node({ position: "relative", width: "105.7px", height: "19px" }, "flex"), oid, rect: { x: 10, y: 20, width: 105.7, height: 19 } };
      child.layout = { ...child.layout!, parentFlexDirection: "column", parentAlignItems: "flex-start", widthValue, heightValue: "auto", ...layout };
      return child;
    };
    const updates = designAutoLayoutUpdates([parent], [
      { ...text("hugs", "max-content"), textSizing: { width: "max-content", height: "auto", availableWidth: 300 } },
      { ...text("words", "auto"), textSizing: { width: "fixed", height: "auto", availableWidth: 300 } },
      { ...text("full", "auto"), textSizing: { width: "fixed", height: "auto", availableWidth: 106 } },
      { ...text("pixels", "105.7px"), textSizing: { width: "fixed", height: "fixed", availableWidth: 300 } },
      { ...text("stretched", "auto", { parentAlignItems: "stretch" }), textSizing: { width: "fixed", height: "auto", availableWidth: 300 } },
    ], "none");
    expect(updates.get("hugs")).toMatchObject({ position: "absolute", width: "max-content", height: "auto" });
    expect(updates.get("words")).toMatchObject({ width: "max-content", height: "auto" });
    expect(updates.get("full")).toMatchObject({ width: "106px", height: "auto" });
    expect(updates.get("pixels")).toMatchObject({ width: "106px" });
    // It filled its column, so the column's width stays with it.
    expect(updates.get("stretched")).toMatchObject({ width: "106px", height: "auto" });
  });

  it("takes the gap from how the layers were drawn when the card picks the other direction", () => {
    const parent = { ...node({ display: "block" }, "block"), oid: "parent", rect: { x: 0, y: 0, width: 400, height: 400 } };
    const box = (oid: string, y: number) => {
      const child = { ...node({ position: "absolute", width: "100px", height: "40px" }, "block"), oid, rect: { x: 16, y, width: 100, height: 40 } };
      child.layout = { ...child.layout!, x: 16, y };
      return child;
    };
    const row = designAutoLayoutUpdates([parent], [box("a", 16), box("b", 76)], "row", { drawnSpacing: true }).get("parent")!;
    expect(row).toMatchObject({ "flex-direction": "row", gap: "20px", "padding-left": "16px", "padding-top": "16px" });
    // Beside each other they need the room that was free at their right.
    expect(row).not.toHaveProperty("padding-right");
    expect(row).not.toHaveProperty("padding-bottom");
  });

  it("measures each side's drawn inset, so Shift+A never outgrows a fixed frame", () => {
    // A 400 × 200 frame with 2px borders; one layer sits near its right edge.
    const parent = { ...node({ display: "block", width: "400px", height: "200px", borderLeftWidth: "2px", borderRightWidth: "2px",
      borderTopWidth: "2px", borderBottomWidth: "2px", boxSizing: "border-box" }, "block"), oid: "parent",
      rect: { x: 0, y: 0, width: 400, height: 200 } };
    const layer = { ...node({ position: "absolute", width: "100px", height: "40px" }, "block"), oid: "layer" };
    layer.layout = { ...layer.layout!, x: 276, y: 30 };
    layer.rect = { x: 276, y: 30, width: 100, height: 40 };
    expect(designAutoLayoutUpdates([parent], [layer], "row", { drawnSpacing: true }).get("parent")).toMatchObject({
      "padding-left": "276px", "padding-right": "20px", "padding-top": "30px", "padding-bottom": "126px" });
  });

  it("leaves retained margins out of Shift+A's drawn spacing", () => {
    const parent = { ...node({ display: "block" }, "block"), oid: "parent" };
    const label = (oid: string, y: number) => {
      const text = { ...node({ position: "absolute", width: "78px", height: "19px", marginLeft: "8px", marginTop: "4px", marginBottom: "6px" }, "block"), oid };
      text.layout = { ...text.layout!, x: 58, y, widthValue: "max-content", heightValue: "auto" };
      text.rect = { x: 58, y, width: 78, height: 19 };
      return text;
    };
    // In flow each label sits at padding + its margin, so the drawn positions hold.
    const parentStyles = designAutoLayoutUpdates([parent], [label("a", 120), label("b", 188)], "column", { drawnSpacing: true }).get("parent")!;
    expect(parentStyles).toMatchObject({ gap: "39px", "padding-left": "50px", "padding-top": "116px" });
  });

  it("reports a frame's own layer as clipping at the frame's edges, as the canvas draws it", () => {
    // A canvas frame is a document of its own: content past its edges is
    // never drawn, so "Clip content" must not read unchecked for it.
    const root = { ...node({ overflow: "visible" }, "block"), oid: "root", rect: { x: 0, y: 0, width: 400, height: 300 } };
    expect(designFrameAlwaysClips(root, true)).toBe(true);
    expect(designFrameAlwaysClips({ ...root, oid: "::zeros-document-body", tag: "body" }, true)).toBe(true);
    // A smaller root, or the same layer selected as a child, follows its CSS.
    expect(designFrameAlwaysClips({ ...root, rect: { x: 0, y: 0, width: 200, height: 300 } }, true)).toBe(false);
    expect(designFrameAlwaysClips(root, false)).toBe(false);
  });

  it("keeps a stretched background and fixed overlays out of a drawn layout", () => {
    const parent = { ...node({ display: "block" }), oid: "parent" };
    const background = {
      ...node({ position: "absolute", left: "0px", right: "0px", top: "0px", bottom: "0px" }, "block"),
      oid: "background",
      authoredStyleProperties: ["position", "left", "right", "top", "bottom"],
    };
    background.layout!.widthValue = "auto";
    background.layout!.heightValue = "auto";
    const child = node({ position: "absolute" }, "block");
    const fixed = { ...node({ position: "fixed" }, "block"), oid: "fixed" };
    const updates = designAutoLayoutUpdates([parent], [background, child, fixed], "column");
    expect(updates.has("background")).toBe(false);
    expect(updates.has("fixed")).toBe(false);
    expect(updates.get("child")).toMatchObject({ position: "relative" });
  });

  it("remembers flow participants across None and re-enable without absorbing overlays", () => {
    const parent = { ...node({ display: "flex", flexDirection: "column" }), oid: "parent" };
    const child = node({}, "flex", "column");
    const overlay = { ...node({ position: "absolute" }), oid: "overlay" };
    const removed = designAutoLayoutUpdates([parent], [overlay, child], "none");
    expect(removed.has("overlay")).toBe(false);
    expect(removed.get("child")).toMatchObject({
      position: "absolute",
      "--zeros-layout-origin-flow": "1",
    });
    const frozen = {
      ...child,
      styles: { ...child.styles, ...removed.get("child") } as Record<string, string>,
    };
    const restored = designAutoLayoutUpdates(
      [{ ...parent, styles: { ...parent.styles, display: "block" } }],
      [overlay, frozen],
      "column",
    );
    expect(restored.has("overlay")).toBe(false);
    expect(restored.get("child")).toMatchObject({
      position: "relative",
      "--zeros-layout-origin-flow": null,
    });
  });

  it("leaves hidden children and descendants alone when converting drawn children", () => {
    const parent = { ...node({ display: "block" }), oid: "parent" };
    const child = node({ position: "absolute" }, "block");
    const hidden = { ...node({ display: "none", position: "absolute" }, "block"), oid: "hidden", visible: false };
    const contents = { ...node({ display: "contents" }, "block"), oid: "contents" };
    const nested = { ...node({}, "block"), oid: "nested" };
    nested.layout!.parentId = "child";
    const updates = designAutoLayoutUpdates([parent], [child, hidden, contents, nested], "column");
    expect([...updates.keys()]).toEqual(["parent", "child"]);
  });

  it("does not rewrite dimensions or positioning when selecting the current layout", () => {
    const block = { ...node({ display: "flow-root", position: "static" }), oid: "parent" };
    expect(designAutoLayoutUpdates([block], [node({}, "block")], "none").size).toBe(0);
    const flex = { ...node({ display: "flex", flexDirection: "column" }), oid: "parent" };
    expect(designAutoLayoutUpdates([flex], [node()], "column").size).toBe(0);
  });

  it("does not establish a new containing block when enabling or switching layout", () => {
    const parent = { ...node({ display: "block", position: "static" }), oid: "parent" };
    const overlay = { ...node({ position: "absolute" }), oid: "overlay" };
    overlay.layout!.isContainingBlock = false;
    const updates = designAutoLayoutUpdates([parent], [node(), overlay], "column");
    expect(updates.get("parent")).not.toHaveProperty("position");
    const switched = designAutoLayoutUpdates(
      [{ ...parent, styles: { ...parent.styles, display: "flex", flexDirection: "column" } }],
      [node(), overlay], "grid",
    );
    expect(switched.get("parent")).not.toHaveProperty("position");
  });

  it("restores natural block flow when freezing would reanchor an existing overlay", () => {
    const parent = { ...node({ display: "flex", position: "static" }), oid: "parent" };
    const overlay = { ...node({ position: "absolute" }), oid: "overlay" };
    overlay.layout!.isContainingBlock = false;
    const updates = designAutoLayoutUpdates([parent], [node(), overlay], "none");
    expect([...updates]).toEqual([["parent", { display: "block" }]]);
  });

  it("freezes nested selected containers independently of selection order", () => {
    const parent = { ...node({ display: "flex" }), oid: "parent" };
    const nested = node({ display: "flex", position: "static" });
    const leaf = { ...node(), oid: "leaf" };
    leaf.layout!.parentId = "child";
    const forward = designAutoLayoutUpdates([parent, nested], [nested, leaf], "none");
    const reverse = designAutoLayoutUpdates([nested, parent], [nested, leaf], "none");
    expect(forward.get("child")).toMatchObject({ display: "block", position: "absolute" });
    expect(forward.get("child")).toEqual(reverse.get("child"));
    expect(forward.get("leaf")).toEqual(reverse.get("leaf"));
  });

  it("brings drawn children into flow and freezes their positions when removing layout", () => {
    const parent = { ...node({ display: "block" }), oid: "parent" };
    const child = node({ position: "absolute" }, "block");
    const added = designAutoLayoutUpdates([parent], [child], "row");
    expect(added.get("child")).toMatchObject({
      position: "relative",
      left: "auto",
      width: "120px",
      "flex-shrink": "0",
    });
    const removed = designAutoLayoutUpdates(
      [{ ...parent, styles: { display: "flex" } }],
      [node()],
      "none",
    );
    expect(removed.get("child")).toMatchObject({
      position: "absolute",
      left: "0px",
      top: "0px",
      width: "120px",
    });
  });

  it("keeps per-axis Fill when changing the parent's direction", () => {
    const parent = {
      ...node({ display: "flex", flexDirection: "row" }),
      oid: "parent",
    };
    const child = node({ flexGrow: "1", flexBasis: "0px", alignSelf: "auto" });
    child.layout!.widthValue = "auto";
    const changed = designAutoLayoutUpdates([parent], [child], "column");
    expect(changed.get("child")).toMatchObject({
      width: "auto",
      "align-self": "stretch",
      height: "80px",
      "flex-grow": "0",
      "flex-basis": "auto",
    });
  });
  it("offers Hug only to layers containing children", () => {
    expect(canHugDesignContents(node())).toBe(false);
    expect(
      canHugDesignContents({
        ...node(),
        childrenLayout: {
          count: 1,
          nodeIds: ["nested"],
          x: "start",
          y: "start",
          truncated: false,
        },
      }),
    ).toBe(true);
    expect(
      canHugDesignContents({
        ...node(),
        childrenLayout: {
          count: 0,
          nodeIds: [],
          x: "start",
          y: "start",
          truncated: false,
        },
      }),
    ).toBe(false);
  });

  it("offers Fill only to in-flow children of flex and grid parents", () => {
    expect(canFillDesignContainer(node())).toBe(true);
    expect(canFillDesignContainer(node({}, "grid"))).toBe(true);
    expect(canFillDesignContainer(node({}, "block"))).toBe(false);
    expect(canFillDesignContainer(node({ position: "absolute" }))).toBe(false);
    expect(canFillDesignContainer({ ...node(), layout: undefined })).toBe(
      false,
    );
  });

  it.each(["row", "row-reverse", "column", "column-reverse"])(
    "fills the main axis of %s without leaving flow",
    (direction) => {
      const axis = direction.startsWith("row") ? "x" : "y";
      const styles = designSizingStyles(
        node({}, "flex", direction),
        axis,
        "fill",
      );
      expect(styles).toMatchObject({
        [axis === "x" ? "width" : "height"]: "auto",
        "flex-grow": "1",
        "flex-basis": "0px",
      });
      expect(styles.position).toBeUndefined();
      expect(styles.left).toBeUndefined();
    },
  );

  it("fills cross axes and grid cells using stretch, preserving the other axis", () => {
    expect(
      designSizingStyles(node({}, "flex", "column"), "x", "fill"),
    ).toMatchObject({ width: "auto", "align-self": "stretch" });
    const grid = designSizingStyles(node({}, "grid"), "x", "fill");
    expect(grid).toMatchObject({ width: "auto", "justify-self": "stretch" });
    expect(grid.height).toBeUndefined();
    expect(grid["flex-grow"]).toBeUndefined();
    expect(() => designSizingStyles(node({}, "block"), "x", "fill")).toThrow();
  });

  it("freezes fixed sizing and releases flex growth when leaving Fill", () => {
    expect(
      designSizingStyles(
        node({ flexGrow: "1", flexBasis: "0px" }),
        "x",
        "fixed",
      ),
    ).toMatchObject({
      width: "120px",
      "flex-grow": "0",
      "flex-shrink": "0",
      "flex-basis": "auto",
    });
    expect(designSizingStyles(node(), "x", "hug")).toMatchObject({
      width: "max-content",
      "flex-grow": "0",
    });
  });

  it("makes a pixel-sized frame root follow the frame it is resized with", () => {
    // A layer dragged out to the canvas becomes a frame whose root keeps the
    // layer's pixel size. Resizing that frame left its fill behind.
    const root = (widthValue: string, heightValue: string, rect = { x: 0, y: 0, width: 83, height: 48 }) => ({
      ...node(),
      rect,
      layout: { ...node().layout!, widthValue, heightValue },
    });
    const start = { w: 83, h: 48 };
    expect(designFrameResizeRootStyles(root("83px", "48px"), start, { w: 114, h: 176 }))
      .toEqual({ width: "100%", height: "100vh" });
    // Only the edited axis changes while the width still marks the root.
    expect(designFrameResizeRootStyles(root("83px", "48px"), start, { w: 83, h: 176 })).toEqual({ height: "100vh" });
    // Once the width follows, a pixel height could not be told from 100vh:
    // it follows in the same write.
    expect(designFrameResizeRootStyles(root("83px", "48px"), start, { w: 114, h: 48 }))
      .toEqual({ width: "100%", height: "100vh" });
    // A root left behind by an earlier resize catches up on the next one.
    expect(designFrameResizeRootStyles(root("83px", "48px"), { w: 114, h: 176 }, { w: 157, h: 100 }))
      .toEqual({ width: "100%", height: "100vh" });
    // A Hug height stays Hug.
    expect(designFrameResizeRootStyles(root("83px", "max-content"), start, { w: 114, h: 48 })).toEqual({ width: "100%" });
    // A root that already follows the frame is left alone: 100vh computes to pixels.
    expect(designFrameResizeRootStyles(root("100%", "48px"), start, { w: 114, h: 176 })).toBeNull();
    // A root placed away from the frame's corner, or turned, is authored content.
    expect(designFrameResizeRootStyles(root("83px", "48px", { x: 20, y: 0, width: 83, height: 48 }), start, { w: 114, h: 48 })).toBeNull();
    expect(designFrameResizeRootStyles({ ...root("83px", "48px"), box: { x: 0, y: 0, width: 83, height: 48, rotation: 15, scaleX: 1, scaleY: 1 } } as never,
      start, { w: 114, h: 176 })).toBeNull();
    // The overlay follows on the same samples, ahead of the runtime.
    expect(designFrameResizeRootGeometry(root("83px", "48px"), { w: 114, h: 176 }, { w: 157, h: 100 })?.rect)
      .toMatchObject({ width: 157, height: 100 });
    expect(designFrameResizeRootGeometry(root("83px", "48px"), { w: 114, h: 176 }, { w: 157, h: 176 })?.rect)
      .toMatchObject({ width: 157, height: 176 });
    // A height-only drag of a root that is behind brings its width along.
    expect(designFrameResizeRootStyles(root("83px", "48px"), { w: 114, h: 176 }, { w: 114, h: 200 }))
      .toEqual({ width: "100%", height: "100vh" });
  });

  it("fixes only the Hug axes a manual frame resize changes", () => {
    const root = (widthValue: string, heightValue: string) => ({
      ...node(),
      layout: { ...node().layout!, widthValue, heightValue },
    });
    const start = { w: 800, h: 600 };
    // Taller Hug frame: height becomes the frame viewport; width untouched.
    expect(
      designFrameResizeRootStyles(root("max-content", "max-content"), start, {
        w: 800,
        h: 900,
      }),
    ).toEqual({ height: "100vh" });
    expect(
      designFrameResizeRootStyles(root("fit-content", "100vh"), start, {
        w: 1_000,
        h: 700,
      }),
    ).toEqual({ width: "100%" });
    // Fixed roots already follow the viewport; an unchanged axis stays Hug.
    expect(
      designFrameResizeRootStyles(root("100%", "100vh"), start, {
        w: 900,
        h: 900,
      }),
    ).toBeNull();
    expect(
      designFrameResizeRootStyles(root("max-content", "max-content"), start, start),
    ).toBeNull();
    expect(designFrameResizeRootStyles(null, start, { w: 1, h: 1 })).toBeNull();
  });

  it("keeps a content-box root inside the frame it now follows", () => {
    // A body root with 20px padding and content-box sizing: `height:100vh`
    // alone would make its border box 40px taller than the frame.
    const root = {
      ...node({
        boxSizing: "content-box",
        paddingTop: "20px",
        paddingBottom: "20px",
        paddingLeft: "10px",
        paddingRight: "10px",
        width: "300px",
      }),
      box: {
        x: 0,
        y: 0,
        width: 320,
        height: 140,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        originX: 0.5,
        originY: 0.5,
      },
      layout: {
        ...node().layout!,
        widthValue: "300px",
        heightValue: "max-content",
      },
    };
    // Only the edited axis changes: its border box becomes the frame, and the
    // other axis (and the box model) are left exactly as authored, so queued
    // W and H edits can never overwrite each other's root style.
    expect(
      designFrameResizeRootStyles(root, { w: 320, h: 140 }, { w: 320, h: 240 }),
    ).toEqual({ height: "calc(100vh - 40px)" });
    expect(designFrameRootFixedStyles(root, { width: true })).toEqual({
      width: "calc(100% - 20px)",
    });
    // Border-box roots and roots without edges on the fixed axis stay as-is.
    expect(
      designFrameResizeRootStyles(
        { ...root, styles: { ...root.styles, boxSizing: "border-box" } },
        { w: 320, h: 140 },
        { w: 320, h: 240 },
      ),
    ).toEqual({ height: "100vh" });
    expect(
      designFrameRootFixedStyles(
        {
          ...root,
          styles: { ...root.styles, paddingTop: "0px", paddingBottom: "0px" },
        },
        { height: true },
      ),
    ).toEqual({ height: "100vh" });
  });

  it("reads intrinsic sizing from the exact snapshot instead of computed pixels", () => {
    const child = node({ width: "120px" });
    child.layout!.widthValue = "max-content";
    expect(designSizingMode(child, "x")).toBe("hug");
    child.layout!.widthValue = "auto";
    child.styles.flexGrow = "1";
    expect(designSizingMode(child, "x")).toBe("fill");
    child.styles.flexGrow = "0";
    expect(designSizingMode(child, "x")).toBe("hug");
    // A percentage is Relative sizing; other written lengths stay custom.
    child.layout!.widthValue = "60%";
    expect(designSizingMode(child, "x")).toBe("relative");
    child.layout!.widthValue = "12em";
    expect(designSizingMode(child, "x")).toBe("custom");
  });

  it("maps physical alignment through reversed flex directions", () => {
    const row = node({ display: "flex", flexDirection: "row-reverse" });
    const styles = designAutoLayoutAlignmentStyles(row, 0, 2);
    expect(styles).toEqual({
      "justify-content": "flex-end",
      "align-items": "flex-end",
    });
    expect(
      designAutoLayoutAlignment({
        ...row,
        styles: { ...row.styles, ...styles },
      }),
    ).toMatchObject({ x: 0, y: 2 });
    const grid = node({ display: "grid" });
    expect(designAutoLayoutAlignmentStyles(grid, 2, 1)).toEqual({
      "justify-items": "end",
      "align-items": "center",
    });
  });

  it("keeps automatic spacing while changing cross-axis alignment", () => {
    const column = node({
      display: "flex",
      flexDirection: "column",
      justifyContent: "space-between",
    });
    expect(designAutoLayoutAlignmentStyles(column, 2, 1)).toEqual({
      "align-items": "flex-end",
    });
  });

  it("starts new automatic layouts with predictable alignment and a usable grid", () => {
    expect(
      designAutoLayoutFlowStyles(node({}, "block"), "column"),
    ).toMatchObject({
      display: "flex",
      "flex-direction": "column",
      "align-items": "flex-start",
      "justify-content": "flex-start",
    });
    expect(designAutoLayoutFlowStyles(node(), "grid")).toMatchObject({
      display: "grid",
      "grid-template-columns": "repeat(2, minmax(0, 1fr))",
    });
    expect(
      designAutoLayoutFlowStyles(node({ display: "flex" }), "none"),
    ).toEqual({ display: "block" });
    expect(designGridTrackCount("100px 200px 100px")).toBe(3);
    expect(designGridTrackCount("[start] minmax(0px, 1fr) [end] 100px")).toBe(
      2,
    );
  });
});

describe("Relative never relabels a size that read Fill", () => {
  const sized = (widthValue: string, styles: Record<string, string> = {}) => {
    const child = node(styles);
    child.layout!.widthValue = widthValue;
    return child;
  };

  it("reads an authored 50% width as Relative", () => {
    expect(designSizingMode(sized("50%"), "x")).toBe("relative");
  });

  it("keeps a growing 100% flex item on Fill, as it read before", () => {
    expect(designSizingMode(sized("100%", { flexGrow: "1" }), "x")).toBe("fill");
  });

  it("reads a fixed-growth 100% as Relative: Fill never writes a percentage", () => {
    // Before Relative existed this read Custom (word "CSS"); Fill's own
    // output is auto plus growth or stretch, so no Fill reading moves.
    expect(designSizingMode(sized("100%", { flexGrow: "0" }), "x")).toBe("relative");
    for (const axis of ["x", "y"] as const) {
      const fill = designSizingStyles(node(), axis, "fill");
      expect(Object.values(fill).some((value) => value?.endsWith("%"))).toBe(false);
    }
  });
});
