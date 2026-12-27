import { describe, expect, it } from "vitest";
import {
  designMovementDelta,
  designNudgeStep,
  designNodeMovementStyles,
  designNodeRelocation,
  designParentDelta,
  designRelocatedBorderStyles,
  designSettledRelocation,
} from "../design-movement-geometry";
import type { DesignRuntimeCoordinateSpace, DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

describe("design movement coordinates", () => {
  it("prepares the same bounded inherited affine placement for preview and relocation", () => {
    const node: DesignRuntimeNodeDetails = {
      sourceVersion: "a".repeat(24),
      oid: "child",
      tag: "div",
      name: "Child",
      text: null,
      selector: "",
      visible: true,
      breadcrumb: [],
      rect: { x: 40, y: 80, width: 240, height: 280 },
      styles: {},
      box: {
        x: 40,
        y: 80,
        width: 100,
        height: 80,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        originX: 0.5,
        originY: 0.5,
      },
      borderCoordinateSpace: [0, 2, -3, 1, 280, 80],
      relocationContext: {
        inheritedStyles: {
          color: "navy",
          "font-size": "30px",
          "--accent": "red",
        },
        unsupported: [],
      },
    };
    expect(
      designNodeRelocation(node, { x: 100, y: 80 }, [2, 0, 0, 2, 100, 50]),
    ).toEqual({
      width: 100,
      height: 80,
      matrix: [0, 1, -1.5, 0.5, 120, 15],
      inheritedStyles: node.relocationContext!.inheritedStyles,
    });
    expect(designNodeRelocation(node, { x: 0, y: 0 }).matrix).toEqual([
      0, 2, -3, 1, 240, 0,
    ]);
    expect(() =>
      designNodeRelocation(
        {
          ...node,
          relocationContext: {
            inheritedStyles: {},
            unsupported: ["ancestor compositing"],
          },
        },
        { x: 0, y: 0 },
      ),
    ).toThrow(/ancestor compositing/);
    expect(() =>
      designNodeRelocation(
        { ...node, relocationContext: undefined },
        { x: 0, y: 0 },
      ),
    ).toThrow(/appearance/);
  });
  it("moves a layer pinned from the right by its right inset, not by adding a left one", () => {
    // Writing `left` beside the authored `right` squeezed the layer between them.
    const badge = {
      sourceVersion: "a".repeat(24), oid: "badge", tag: "span", name: "Badge", text: null, selector: "",
      visible: true, breadcrumb: [],
      rect: { x: 615.531, y: 48, width: 56.469, height: 31 },
      box: { x: 615.531, y: 48, width: 56.469, height: 31, rotation: 0, scaleX: 1, scaleY: 1, originX: 0.5, originY: 0.5 },
      parentCoordinateSpace: [1, 0, 0, 1, 0, 0],
      styles: { position: "absolute", left: "615.531px", right: "48px", top: "48px", bottom: "341px" },
      authoredStyleProperties: ["position", "right", "top"],
      layout: { x: 615.531, y: 48, parentId: "hero", parentDisplay: "block", parentPosition: "relative", isContainingBlock: true, parentWidth: 720, parentHeight: 420 },
    } as DesignRuntimeNodeDetails;
    const moved = designNodeMovementStyles(badge, { x: -20, y: 50 });
    expect(moved).toMatchObject({ left: "auto", right: "68px", top: "98px" });
    expect(moved.bottom).toBeUndefined();
    // Pinned on both sides it keeps its stretch: both insets move, the width stays automatic.
    const banner = { ...badge, styles: { ...badge.styles, left: "24px", right: "48px" }, authoredStyleProperties: ["position", "left", "right", "top"],
      rect: { ...badge.rect, x: 24, width: 648 }, box: { ...badge.box!, x: 24, width: 648 }, layout: { ...badge.layout!, x: 24 } } as DesignRuntimeNodeDetails;
    expect(designNodeMovementStyles(banner, { x: 10, y: 0 })).toMatchObject({ left: "34px", right: "38px" });
  });
  it("lands an upright layer on whole pixels of its new parent, and leaves a turned one exact", () => {
    // A zoomed pointer, and the matrix arithmetic, leave fractions behind.
    const upright = {
      sourceVersion: "a".repeat(24), oid: "tile", tag: "div", name: "Tile", text: null, selector: "",
      visible: true, breadcrumb: [], styles: {},
      rect: { x: 457, y: 502, width: 653, height: 628 },
      box: { x: 457, y: 502, width: 653, height: 628, rotation: 0, scaleX: 1, scaleY: 1, originX: 0.5, originY: 0.5 },
      borderCoordinateSpace: [1, 0, 0, 1, 457, 502],
      relocationContext: { inheritedStyles: {}, unsupported: [] },
    } as DesignRuntimeNodeDetails;
    expect(designNodeRelocation(upright, { x: 2085.50070014, y: 502.0022643 }, [1, 0, 0, 1, 0, 0]).matrix)
      .toEqual([1, 0, 0, 1, 2086, 502]);
    const turned = { ...upright, borderCoordinateSpace: [0, 1, -1, 0, 457, 502] } as DesignRuntimeNodeDetails;
    expect(designNodeRelocation(turned, { x: 460.25, y: 502 }, [1, 0, 0, 1, 0, 0]).matrix)
      .toEqual([0, 1, -1, 0, 460.25, 502]);
  });
  it("previews a same-frame relocation with every inherited value and saves only what the drop parent would change", () => {
    // A label taking the body's dark text, dropped into a `.card { color: white }`.
    const label = {
      sourceVersion: "a".repeat(24), oid: "label", tag: "span", name: "Label", text: null, selector: "",
      visible: true, breadcrumb: [], styles: { position: "absolute" },
      rect: { x: 10, y: 20, width: 100, height: 20 },
      box: { x: 10, y: 20, width: 100, height: 20, rotation: 0, scaleX: 1, scaleY: 1, originX: 0.5, originY: 0.5 },
      borderCoordinateSpace: [1, 0, 0, 1, 10, 20],
      relocationContext: {
        inheritedStyles: { "font-size": "14px" },
        baseStyles: { color: "dimgray", "font-family": "Georgia" },
        rootStyles: {},
        unsupported: [],
      },
    } as DesignRuntimeNodeDetails;
    const card = {
      ...label, oid: "card",
      relocationContext: {
        inheritedStyles: { color: "white", "--surface": "navy" },
        baseStyles: { color: "dimgray", "font-family": "Georgia" },
        rootStyles: { "--surface": "snow" },
        unsupported: [],
      },
    } as DesignRuntimeNodeDetails;
    const preview = designNodeRelocation(label, { x: 40, y: 60 }, [1, 0, 0, 1, 30, 40], null);
    expect(preview.inheritedStyles).toEqual({ "font-size": "14px", color: "dimgray", "font-family": "Georgia" });
    expect(designSettledRelocation(preview, label, card)).toEqual({
      ...preview,
      inheritedStyles: { "font-size": "14px", color: "dimgray", "--surface": "snow" },
    });
    // An unmeasured parent keeps the preview's complete appearance.
    expect(designSettledRelocation(preview, label, null)).toBe(preview);
    expect(designSettledRelocation(preview, label, { ...card, relocationContext: undefined })).toBe(preview);
  });

  it("uses one and ten world pixels, preserving fractional parent offsets and center pins", () => {
    expect(designNudgeStep(false)).toBe(1);
    expect(designNudgeStep(true)).toBe(10);
    const node: DesignRuntimeNodeDetails = {
      sourceVersion: "a".repeat(24),
      oid: "child",
      tag: "div",
      name: "Child",
      text: null,
      selector: "",
      visible: true,
      breadcrumb: [],
      rect: { x: 20, y: 30, width: 100, height: 80 },
      styles: { position: "absolute", left: "20px", top: "30px" },
      parentCoordinateSpace: [0, 2, -3, 0, 100, 50],
    };
    const moved = designNodeMovementStyles(node, { x: 1, y: 0 });
    expect(moved.left).toBe("20px");
    expect(parseFloat(moved.top)).toBeCloseTo(30 - 1 / 3, 6);
    const centered: DesignRuntimeNodeDetails = {
      ...node,
      parentCoordinateSpace: [2, 0, 0, 2, 0, 0],
      styles: {
        position: "absolute",
        left: "150px",
        top: "0px",
        "--zeros-layout-x": "center",
      },
      layout: {
        x: 150,
        y: 0,
        parentId: "parent",
        parentDisplay: "block",
        parentPosition: "relative",
        isContainingBlock: true,
        parentWidth: 300,
        parentHeight: 200,
      },
    };
    expect(designNodeMovementStyles(centered, { x: 1, y: 0 }).left).toBe(
      "calc(50% + 0.5px)",
    );
    expect(
      designNodeMovementStyles(
        {
          ...centered,
          rect: { ...centered.rect, width: 33.4 },
          styles: {
            position: "absolute",
            left: "20px",
            top: "0px",
            "--zeros-layout-x": "end",
          },
        },
        { x: 1, y: 0 },
      ).right,
    ).toBe("246.1px");
  });
  it("keeps a world grab point beneath the pointer while the camera pans and zooms", () => {
    const start = { x: 128, y: 92 };
    const viewport = { left: 20, top: 30 };
    const grab = { x: 40, y: 20 };
    expect(designMovementDelta({ x: 154, y: 206 }, viewport, { panX: 50, panY: 120, zoom: 0.5 }, start, grab)).toEqual({ x: 0, y: 0 });
    expect(designMovementDelta({ x: 155, y: 206 }, viewport, { panX: 0, panY: 120, zoom: 0.5 }, start, grab)).toEqual({ x: 102, y: 0 });
    expect(designMovementDelta({ x: 356, y: 374 }, viewport, { panX: 0, panY: 120, zoom: 2 }, start, grab)).toEqual({ x: 0, y: 0 });
  });

  it("inverts the full parent linear map for a world-space nudge", () => {
    expect(designParentDelta([0, 2, -3, 0, 100, 50], { x: 1, y: 0 })).toEqual({ x: 0, y: -1 / 3 });
    expect(designParentDelta([-2, 0, 1, 3, 100, 50], { x: 8, y: 3 })).toEqual({ x: -3.5, y: 1 });
    expect(() => designParentDelta(null, { x: 1, y: 0 })).toThrow(/coordinates/);
    expect(() => designParentDelta([0, 0, 0, 0, 0, 0], { x: 1, y: 0 })).toThrow(/invertible/);
  });

  it("keeps fractional positions when ungrouping or dropping a turned layer", () => {
    const placement = {
      parent: [1, 0, 0, 1, 10, 20] satisfies DesignRuntimeCoordinateSpace,
      delta: { x: 0, y: 0 },
      margin: { x: 0, y: 0 },
    };
    const ungrouped = designRelocatedBorderStyles({ ...placement, border: [1, 0, 0, 1, 50.25, 80.75] });
    const turned = designRelocatedBorderStyles({ ...placement, border: [0, 1, -1, 0, 50.25, 80.75], snapToPixels: true });
    for (const styles of [ungrouped, turned]) expect(styles).toMatchObject({ left: "40.25px", top: "60.75px" });
  });

  it("preserves the complete border transform and margins on reparenting", () => {
    const result = designRelocatedBorderStyles({
      border: [0, 2, -3, 1, 160, 180],
      parent: [2, 0, 0, 2, 100, 50],
      delta: { x: 60, y: 0 },
      margin: { x: 20, y: 5 },
    });
    expect(result).toEqual({ left: "40px", top: "60px", transform: "matrix(0,1,-1.5,0.5,0,0)", "transform-origin": "0 0", rotate: "none", scale: "none", translate: "none" });
  });
});
