import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { describe, expect, it } from "vitest";
import { designLayersStand, designWrapFlowOperations } from "../design-flow-wrap";

type Styles = Record<string, string>;
interface Place { x: number; y: number; width: number; height: number }

const node = (oid: string, place: Place, styles: Styles, layout: Partial<NonNullable<DesignRuntimeNodeDetails["layout"]>> = {}, extra: Partial<DesignRuntimeNodeDetails> = {}) => ({
  sourceVersion: "a".repeat(24), oid, tag: "div", name: oid, text: null, selector: "", visible: true, breadcrumb: [], rect: place,
  styles: { position: "static", display: "block", boxSizing: "border-box", flexGrow: "0", flexShrink: "0", flexBasis: "auto", alignSelf: "auto", order: "0", minWidth: "auto", minHeight: "auto", overflowX: "visible", ...styles },
  layout: { x: place.x, y: place.y, parentId: "row", parentWidth: 600, parentHeight: 100, parentDisplay: "flex", parentPosition: "static", parentFlexDirection: "row",
    parentAlignItems: "normal", isContainingBlock: false, widthValue: `${place.width}px`, heightValue: `${place.height}px`, ...layout },
  ...extra,
}) as DesignRuntimeNodeDetails;

const row = (styles: Styles = {}, width = 600) => node("row", { x: 0, y: 0, width, height: 100 },
  { display: "flex", flexDirection: "row", flexWrap: "nowrap", columnGap: "10px", rowGap: "10px", alignItems: "normal", justifyContent: "normal", ...styles },
  { parentId: "body", parentDisplay: "block" });
const box = (oid: string, x: number, styles: Styles = {}, layout = {}, extra = {}) => node(oid, { x, y: 0, width: 50, height: 40 }, styles, layout, extra);

/** Wraps `nodes`, beside the layers that stay outside. */
const wrapped = (parent: DesignRuntimeNodeDetails, nodes: DesignRuntimeNodeDetails[], outside: DesignRuntimeNodeDetails[] = [], kind: "group" | "frame" = "group") => {
  const operations = designWrapFlowOperations(parent, nodes, "wrapper", kind, [...nodes, ...outside]);
  const made = operations.find((operation) => operation.type === "node.set-html");
  const style = Object.fromEntries((made?.type === "node.set-html" ? made.html : "").match(/style="([^"]*)"/)![1]!.split(";").filter(Boolean)
    .map((entry) => [entry.slice(0, entry.indexOf(":")), entry.slice(entry.indexOf(":") + 1)]));
  return { style, moves: operations.flatMap((operation) => operation.type === "node.move" ? [[operation.nodeId, operation.parentId, operation.beforeId]] : []),
    sizes: Object.fromEntries(operations.flatMap((operation) => operation.type === "node.set-styles" ? [[operation.nodeId, operation.styles]] : [])) };
};

describe("how layers stand", () => {
  it("tells free layers from those of a row, a column or a stack", () => {
    expect(designLayersStand([box("a", 0, { position: "absolute" }), box("b", 60, { position: "absolute" })])).toBe("free");
    expect(designLayersStand([box("a", 0), box("b", 60)])).toBe("flow");
    expect(designLayersStand([box("a", 0, {}, { parentDisplay: "block" })])).toBe("flow");
  });
  it("refuses what no wrapper can take the place of", () => {
    expect(designLayersStand([])).toBeNull();
    expect(designLayersStand([null])).toBeNull();
    expect(designLayersStand([box("a", 0), box("b", 60, { position: "absolute" })])).toBeNull();
    expect(designLayersStand([box("a", 0), box("b", 60, {}, { parentId: "other" })])).toBeNull();
    expect(designLayersStand([box("a", 0, {}, { parentDisplay: "grid" })])).toBeNull();
    expect(designLayersStand([box("a", 0, { display: "inline" }, { parentDisplay: "block" })])).toBeNull();
    expect(designLayersStand([box("a", 0, { float: "left" }, { parentDisplay: "block" })])).toBeNull();
    expect(designLayersStand([box("a", 0, {}, {}, { tag: "li" }), box("b", 60, {}, {}, { tag: "li" })])).toBeNull();
  });
});

describe("a wrapper in a row", () => {
  const other = box("z", 500);
  it("takes the place of the first layer and lays them out as the row did", () => {
    const { style, moves, sizes } = wrapped(row({ alignItems: "center" }), [box("a", 0), box("c", 120)], [box("b", 60)]);
    expect(moves).toEqual([["wrapper", "row", "a"], ["a", "wrapper", null], ["c", "wrapper", null]]);
    expect(style).toMatchObject({ display: "flex", "flex-direction": "row", gap: "10px", "align-items": "center", flex: "0 0 auto", overflow: "visible" });
    expect(style).not.toHaveProperty("position");
    expect(style).not.toHaveProperty("align-self");
    expect(sizes).toEqual({});
  });
  it("is as high as its layers, or as the row where one of them fills it", () => {
    const center = row({ alignItems: "center" });
    expect(wrapped(row(), [box("a", 0)], [other]).style["align-self"]).toBe("flex-start");
    expect(wrapped(row(), [box("a", 0, {}, { heightValue: "auto" })], [other]).style).not.toHaveProperty("align-self");
    expect(wrapped(center, [box("a", 0, {}, { heightValue: "100%" })], [other]).style["align-self"]).toBe("stretch");
    expect(wrapped(center, [box("a", 0, { alignSelf: "flex-end" })], [other]).style["align-self"]).toBe("flex-end");
  });
  it("keeps the room a spread row leaves between them", () => {
    const parent = row({ justifyContent: "space-between" }), [a, b, c] = [box("a", 0), box("b", 225), box("c", 450)];
    expect(wrapped(parent, [a!, b!], [c!]).style).toMatchObject({ gap: "175px", flex: "0 0 auto" });
    // All of them go on spreading over the whole row.
    expect(wrapped(parent, [a!, b!, c!]).style).toMatchObject({ gap: "10px", flex: "1 1 auto", "justify-content": "space-between" });
  });
  it("takes the share of the layers that fill the row", () => {
    const fills = { flexGrow: "1", flexShrink: "1", flexBasis: "0px", minWidth: "0px" };
    expect(wrapped(row(), [box("a", 0), box("b", 60, fills)], [other]).style).toMatchObject({ flex: "1 1 60px", "min-width": "0px" });
  });
  it("keeps the size its layers have in a row that is too full for them", () => {
    const shrinks = { flexShrink: "1" }, nodes = [box("a", 0, shrinks), box("b", 60, shrinks)], outside = [box("c", 120, shrinks)];
    expect(wrapped(row({}, 170), nodes, outside).style).toMatchObject({ flex: "0 1 auto", "min-width": "110px" });
    expect(wrapped(row({}, 171), nodes, outside).style).not.toHaveProperty("min-width");
    // A row as long as its layers is never too full.
    const hugs = { ...row({}, 170), layout: { ...row().layout!, widthValue: "max-content" } };
    expect(wrapped(hugs, nodes, outside).style).not.toHaveProperty("min-width");
  });
  it("writes a share of the row in pixels, unless the wrapper is as wide as the row", () => {
    const half = box("a", 0, {}, { widthValue: "50%" });
    expect(wrapped(row(), [half], [other]).sizes).toEqual({ a: { width: "50px" } });
    expect(wrapped(row(), [half, other])).toMatchObject({ sizes: {}, style: { flex: "1 1 auto" } });
  });
  it("is pushed to the end as its layer was", () => {
    const pushed = box("b", 550, { marginLeft: "480px" }, {}, { authoredStyles: { "margin-left": { value: "auto" } } });
    expect(wrapped(row(), [pushed], [other]).style["margin-left"]).toBe("auto");
  });
  it("sees the push in a margin that is written in one", () => {
    const pushed = box("b", 550, { marginLeft: "440px" }, {}, { authoredStyles: { margin: { value: "0 0 0 auto" } } });
    expect(wrapped(row(), [pushed], [box("a", 0)]).style["margin-left"]).toBe("auto");
  });
  it("follows the order and the direction of the row", () => {
    const { style, moves } = wrapped(row({ flexDirection: "column-reverse" }), [box("a", 0, { order: "2" }), box("b", 0, { order: "2" })]);
    expect(moves[0]).toEqual(["wrapper", "row", "b"]);
    expect(style).toMatchObject({ "flex-direction": "column-reverse", order: "2" });
  });
  it("refuses a part of several lines", () => {
    const parent = row({ flexWrap: "wrap" }), [a, b, c] = [box("a", 400), box("b", 0), box("c", 60)];
    expect(() => wrapped(parent, [a!, b!], [c!])).toThrow(/one line/i);
    expect(wrapped(parent, [a!, b!, c!]).style).toMatchObject({ "flex-wrap": "wrap", flex: "1 1 auto" });
  });
});

it("a share of a stack's height, or one less some pixels, keeps its size", () => {
  const stack = (height: string) => node("row", { x: 0, y: 0, width: 200, height: 8 }, {}, { parentId: "body", parentDisplay: "block", heightValue: height });
  const bar = (heightValue: string) => node("bar", { x: 0, y: 0, width: 120, height: 8 }, {}, { parentDisplay: "block", heightValue });
  expect(wrapped(stack("8px"), [bar("100%")]).sizes).toEqual({ bar: { height: "8px" } });
  expect(wrapped(stack("8px"), [bar("8px")]).sizes).toEqual({});
  expect(wrapped(stack("auto"), [bar("100%")]).sizes).toEqual({});
  const wide = node("a", { x: 0, y: 0, width: 50, height: 40 }, {}, { widthValue: "calc(10% - 10px)" });
  expect(wrapped(row(), [wide], [box("z", 500)]).sizes).toEqual({ a: { width: "50px" } });
});

it("a wrapper in a stack lets the margins of its layers through", () => {
  const stack = row({ display: "block" }), item = (oid: string) => box(oid, 0, {}, { parentDisplay: "block" });
  expect(wrapped(stack, [item("a"), item("b")]).style).toMatchObject({ display: "block", overflow: "visible" });
  // "hidden" would keep them in.
  expect(wrapped(stack, [item("a")], [], "frame").style.overflow).toBe("clip");
});
