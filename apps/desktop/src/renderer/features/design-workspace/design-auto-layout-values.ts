import { DESIGN_FRAME_MAX_SIZE } from "@zeros/design-core";
import {
  DESIGN_RUNTIME_DOCUMENT_BODY_ID,
  type DesignRuntimeNodeDetails,
} from "@zeros/protocol/design-runtime";
import {
  designFlowTransformStyles,
  borderSize,
  cssSize,
  designLayoutConstraint,
  designIntrinsicSizing,
  designLayoutMode,
  type DesignLayoutAxis,
} from "./design-layout-values";
import { designIntrinsicPlacementStyles } from "@zeros/protocol/design-relocation";
import { isDesignRuntimeStylePropertyAuthored, readDesignComputedStyle } from "./design-style-values";

export type DesignAutoLayoutFlow = "none" | "row" | "column" | "grid";
export type DesignSizingMode = "fixed" | "relative" | "hug" | "fill" | "custom";
type Styles = Record<string, string | null>;
const style = (node: DesignRuntimeNodeDetails, property: string) =>
  readDesignComputedStyle(node.styles, property);
const mainAxis = (node: DesignRuntimeNodeDetails): DesignLayoutAxis =>
  node.layout?.parentFlexDirection?.startsWith("column") ? "y" : "x";

/** Resizing menus reflect the content that can actually be hugged. */
export function canHugDesignContents(node: DesignRuntimeNodeDetails): boolean {
  return (node.childrenLayout?.count ?? 0) > 0;
}

export function canFillDesignContainer(
  node: DesignRuntimeNodeDetails,
): boolean {
  return Boolean(
    node.layout?.parentId &&
    designLayoutMode(node.layout.parentDisplay) !== "none" &&
    !["absolute", "fixed"].includes(style(node, "position")),
  );
}

export function designSizingMode(
  node: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
): DesignSizingMode {
  const property = axis === "x" ? "width" : "height";
  const value =
    (axis === "x" ? node.layout?.widthValue : node.layout?.heightValue) ||
    style(node, property);
  const parentMode = designLayoutMode(node.layout?.parentDisplay ?? "");
  if (canFillDesignContainer(node)) {
    if (
      parentMode === "flex" &&
      mainAxis(node) === axis &&
      Number(style(node, "flex-grow")) > 0
    )
      return "fill";
    const self =
      parentMode === "grid" && axis === "x" ? "justify-self" : "align-self";
    const parentAlignment =
      self === "justify-self"
        ? node.layout?.parentJustifyItems
        : node.layout?.parentAlignItems;
    const alignment = style(node, self) || "auto";
    if (
      value === "auto" &&
      (parentMode === "grid" || mainAxis(node) !== axis) &&
      (alignment === "stretch" ||
        (alignment === "auto" &&
          ["stretch", "normal"].includes(parentAlignment ?? "stretch")))
    )
      return "fill";
  }
  if (["max-content", "min-content", "fit-content"].includes(value))
    return "hug";
  if (/^\d*\.?\d+%$/.test(value)) return "relative";
  if (value === "auto")
    return axis === "y" ||
      canFillDesignContainer(node) ||
      style(node, "display").startsWith("inline")
      ? "hug"
      : "custom";
  return /^\d*\.?\d+px$/.test(value) ? "fixed" : "custom";
}

/** Ordinary CSS carries sizing intent; the runtime supplies unresolved sizes
 * alongside geometry so a 120px measurement does not erase Hug or Fill. */
export function designSizingStyles(
  node: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
  mode: Exclude<DesignSizingMode, "custom" | "relative">,
): Styles {
  const property = axis === "x" ? "width" : "height";
  const parentMode = designLayoutMode(node.layout?.parentDisplay ?? "");
  const main =
    canFillDesignContainer(node) &&
    parentMode === "flex" &&
    mainAxis(node) === axis;
  if (mode === "fill" && !canFillDesignContainer(node))
    throw new Error("Fill container needs a layer in an auto layout frame.");
  const result: Styles = {
    [property]:
      mode === "fixed"
        ? cssSize(node, axis, borderSize(node, axis))
        : mode === "hug"
          ? "max-content"
          : "auto",
  };
  if (main)
    Object.assign(result, {
      "flex-grow": mode === "fill" ? "1" : "0",
      "flex-shrink": mode === "fill" ? "1" : "0",
      "flex-basis": mode === "fill" ? "0px" : "auto",
    });
  if (mode === "fill" && !main)
    result[
      parentMode === "grid" && axis === "x" ? "justify-self" : "align-self"
    ] = "stretch";
  // Explicit user limits remain in force. Only release the implicit flex/grid
  // minimum, which otherwise lets long text push past its available space.
  if (
    mode === "fill" &&
    (!style(node, `min-${property}`) ||
      style(node, `min-${property}`) === "auto")
  )
    result[`min-${property}`] = "0px";
  return result;
}

/** Relative sizing: the layer's current size as a percentage of what CSS
 * resolves it against, the parent's content box in flow and its padding box
 * for a positioned layer. */
export function designRelativeSizeStyles(
  node: DesignRuntimeNodeDetails,
  parent: DesignRuntimeNodeDetails | null,
  axis: DesignLayoutAxis,
): Styles {
  const property = axis === "x" ? "width" : "height";
  if (!node.layout?.parentId)
    throw new Error("Relative sizing needs a layer inside a frame.");
  const positioned = ["absolute", "fixed"].includes(style(node, "position"));
  const paddingBox = axis === "x" ? node.layout.parentWidth : node.layout.parentHeight;
  const padding = positioned || !parent
    ? 0
    : (axis === "x" ? ["padding-left", "padding-right"] : ["padding-top", "padding-bottom"])
        .reduce((sum, edge) => sum + (Number.parseFloat(style(parent, edge)) || 0), 0);
  const base = paddingBox - padding;
  if (!(base > 0)) throw new Error("The parent has no room to size against.");
  const size = Number.parseFloat(cssSize(node, axis, borderSize(node, axis)));
  const result: Styles = {
    [property]: `${Math.round((size / base) * 10_000) / 100 || 0}%`,
  };
  // A flex item would otherwise grow or shrink away from its percentage.
  if (
    canFillDesignContainer(node) &&
    designLayoutMode(node.layout.parentDisplay) === "flex" &&
    mainAxis(node) === axis
  )
    Object.assign(result, {
      "flex-grow": "0",
      "flex-shrink": "0",
      "flex-basis": "auto",
    });
  return result;
}

const intrinsicSize = (
  node: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
) =>
  ["max-content", "min-content", "fit-content"].includes(
    (axis === "x" ? node.layout?.widthValue : node.layout?.heightValue) ?? "",
  );

export function hasDesignIntrinsicSize(
  node: DesignRuntimeNodeDetails,
): boolean {
  return intrinsicSize(node, "x") || intrinsicSize(node, "y");
}

/** Canvas viewport bounds follow explicitly authored Hug dimensions. Ordinary
 * document auto sizes keep their existing viewport contract. */
export function designHugFrameSize(
  node: DesignRuntimeNodeDetails,
  frame: { width: number; height: number },
): { width: number; height: number } {
  // Match the Design API's supported canvas dimension range.
  const size = (axis: DesignLayoutAxis) =>
    Math.max(
      1,
      Math.min(DESIGN_FRAME_MAX_SIZE, Math.ceil(borderSize(node, axis))),
    );
  return {
    width: intrinsicSize(node, "x") ? size("x") : frame.width,
    height: intrinsicSize(node, "y") ? size("y") : frame.height,
  };
}

const boxEdges = (node: DesignRuntimeNodeDetails, axis: DesignLayoutAxis) =>
  (axis === "x"
    ? ["padding-left", "padding-right", "border-left-width", "border-right-width"]
    : ["padding-top", "padding-bottom", "border-top-width", "border-bottom-width"]
  ).reduce((sum, edge) => sum + (Number.parseFloat(style(node, edge)) || 0), 0);

/** A Fixed canvas frame's root follows the frame viewport on each fixed axis
 * (`100%` / `100vh`), so its border box must be the frame. A content-box root
 * with padding or borders there subtracts them on that axis alone; the box
 * model and the other axis stay exactly as authored. */
export function designFrameRootFixedStyles(
  root: DesignRuntimeNodeDetails,
  axes: { width?: boolean; height?: boolean },
): Styles {
  const size = (axis: DesignLayoutAxis) => {
    const viewport = axis === "x" ? "100%" : "100vh";
    const edges =
      style(root, "box-sizing") === "content-box" ? boxEdges(root, axis) : 0;
    return edges > 0
      ? `calc(${viewport} - ${Math.round(edges * 100) / 100}px)`
      : viewport;
  };
  const styles: Styles = {};
  if (axes.width) styles.width = size("x");
  if (axes.height) styles.height = size("y");
  return styles;
}

const pixels = (value: string | undefined) => /^\d*\.?\d+px$/.test(value ?? "");

/** A root that sits at its frame's corner unturned with a width declared in
 * pixels. A layer dragged out to the canvas becomes such a frame: its root is
 * the frame, as in Figma, but a pixel size does not follow a resize. Only the
 * width tells: a root that follows the frame keeps its percentage there,
 * while `100vh` computes to pixels like any authored height. */
function pixelSizedFrameRoot(root: DesignRuntimeNodeDetails): boolean {
  const box = root.box;
  if (box && (Math.abs(box.rotation) > 0.001 || Math.abs(box.scaleX - 1) > 0.0001 || Math.abs(box.scaleY - 1) > 0.0001))
    return false;
  return Math.abs(root.rect.x) <= 0.5 && Math.abs(root.rect.y) <= 0.5 && pixels(root.layout?.widthValue);
}

/** The root axes a manual frame resize makes follow the frame. */
function frameResizeRootAxes(
  root: DesignRuntimeNodeDetails,
  start: { w: number; h: number },
  next: { w: number; h: number },
): { width: boolean; height: boolean } {
  const changed = { x: next.w !== start.w, y: next.h !== start.h };
  const pixelRoot = (changed.x || changed.y) && pixelSizedFrameRoot(root);
  const pixelHeight = pixelRoot && pixels(root.layout?.heightValue);
  // A root an earlier resize left behind catches up on the next one.
  const behind = Math.abs((root.box?.width ?? root.rect.width) - start.w) > 0.5;
  const width = (changed.x && (intrinsicSize(root, "x") || pixelRoot)) || (pixelRoot && behind);
  // Once the width follows, a pixel height can no longer be told from 100vh:
  // it follows in the same write.
  const height = (changed.y && (intrinsicSize(root, "y") || pixelHeight)) || (pixelHeight && width);
  return { width, height };
}

/** A manual frame resize fixes each Hug axis it changes, as in Figma; the
 * root then follows the frame viewport like any Fixed canvas frame. Without
 * this the next layout edit re-hugs the frame back to its content. A
 * pixel-sized root follows too, or the frame's fill and children stay behind
 * at the old size. */
export function designFrameResizeRootStyles(
  root: DesignRuntimeNodeDetails | null | undefined,
  start: { w: number; h: number },
  next: { w: number; h: number },
): Styles | null {
  if (!root) return null;
  const axes = frameResizeRootAxes(root, start, next);
  return axes.width || axes.height ? designFrameRootFixedStyles(root, axes) : null;
}

/** Where a frame's root is while its frame is resized by hand, ahead of the
 * runtime, so the root's padding and gap tools track the frame on every
 * sample instead of waiting for the next measurement. An axis that spans the
 * frame, or a Hug axis the resize fixes to it, follows the new size; any other
 * axis keeps its measured extent. A turned root keeps its measurement. */
export function designFrameResizeRootGeometry(
  root: DesignRuntimeNodeDetails,
  start: { w: number; h: number },
  next: { w: number; h: number },
): Pick<DesignRuntimeNodeDetails, "rect" | "box"> | null {
  const box = root.box;
  if (
    box &&
    (Math.abs(box.rotation) > 0.001 ||
      Math.abs(box.scaleX - 1) > 0.0001 ||
      Math.abs(box.scaleY - 1) > 0.0001)
  )
    return null;
  const pixelRoot = pixelSizedFrameRoot(root);
  const follows = frameResizeRootAxes(root, start, next);
  const extent = (axis: DesignLayoutAxis) => {
    const position = axis === "x" ? root.rect.x : root.rect.y;
    const size = axis === "x" ? root.rect.width : root.rect.height;
    const from = axis === "x" ? start.w : start.h;
    const to = axis === "x" ? next.w : next.h;
    if (pixelRoot && (axis === "x" ? follows.width : follows.height)) return Math.max(0, to - position);
    if (to === from) return size;
    if (intrinsicSize(root, axis)) return Math.max(0, to - position);
    return Math.abs(position) <= 0.5 && Math.abs(size - from) <= 0.5
      ? Math.max(0, size + to - from)
      : size;
  };
  const rect = { ...root.rect, width: extent("x"), height: extent("y") };
  return {
    rect,
    box: box ? { ...box, width: rect.width, height: rect.height } : undefined,
  };
}

export function designAutoLayoutFlow(
  node: DesignRuntimeNodeDetails,
): DesignAutoLayoutFlow {
  const mode = designLayoutMode(style(node, "display"));
  return mode === "flex"
    ? style(node, "flex-direction").startsWith("column")
      ? "column"
      : "row"
    : mode;
}

/** The direction Shift+A lays children out in: the one they already sit in.
 * Children that one horizontal line crosses form a row; anything else,
 * including wrapped rows and a single child, stacks down the page. */
export function designInferredAutoLayoutFlow(
  children: readonly Pick<DesignRuntimeNodeDetails, "rect">[],
): "row" | "column" {
  if (children.length < 2) return "column";
  const top = Math.max(...children.map((child) => child.rect.y));
  const bottom = Math.min(...children.map((child) => child.rect.y + child.rect.height));
  return top < bottom ? "row" : "column";
}

export function designAutoLayoutFlowStyles(
  node: DesignRuntimeNodeDetails,
  flow: DesignAutoLayoutFlow,
): Styles {
  if (flow === "none") return { display: "block" };
  const mode = designLayoutMode(style(node, "display"));
  const result: Styles = { display: flow === "grid" ? "grid" : "flex" };
  if (flow !== "grid") result["flex-direction"] = flow;
  if (mode === "none")
    Object.assign(result, {
      "align-items": "flex-start",
      "justify-content": "flex-start",
    });
  if (
    flow === "grid" &&
    (!style(node, "grid-template-columns") ||
      style(node, "grid-template-columns") === "none")
  )
    result["grid-template-columns"] = "repeat(2, minmax(0, 1fr))";
  return result;
}

/** Free layers keep where they were drawn: the spacing between them becomes
 * the gap and their offset from the container becomes its padding, as Figma
 * does when auto layout is added. Authored spacing, including an authored
 * zero, is never replaced. Margins stay in flow, so they are left out. */
function designDrawnFlowSpacing(
  parent: DesignRuntimeNodeDetails,
  children: readonly DesignRuntimeNodeDetails[],
  flow: "row" | "column",
): Styles {
  const placed = children.filter((child) => child.layout && Number.isFinite(child.layout.x) && Number.isFinite(child.layout.y));
  if (!placed.length) return {};
  const column = flow === "column";
  const margin = (child: DesignRuntimeNodeDetails, side: "left" | "right" | "top" | "bottom") =>
    Number.parseFloat(style(child, `margin-${side}`)) || 0;
  const start = (child: DesignRuntimeNodeDetails) =>
    column ? child.layout!.y - margin(child, "top") : child.layout!.x - margin(child, "left");
  const end = (child: DesignRuntimeNodeDetails) =>
    (column ? child.layout!.y : child.layout!.x) + borderSize(child, column ? "y" : "x") +
    margin(child, column ? "bottom" : "right");
  const sorted = [...placed].sort((a, b) => start(a) - start(b));
  const gaps = sorted.slice(1).map((child, index) => start(child) - end(sorted[index]!));
  const result: Styles = {};
  const declared = (property: string) => {
    const value = style(parent, property);
    return parent.authoredStyleProperties
      ? isDesignRuntimeStylePropertyAuthored(parent.authoredStyleProperties, property)
      : Boolean(value) && value !== "normal" && Number.parseFloat(value) !== 0;
  };
  const gap = gaps.length ? Math.max(0, Math.round(gaps.reduce((sum, value) => sum + value, 0) / gaps.length)) : 0;
  if (gap > 0 && !declared(column ? "row-gap" : "column-gap") && !declared("gap")) result.gap = `${gap}px`;
  // Each side keeps its own drawn inset, measured from the parent's padding
  // box: mirroring one side would make padding outgrow a fixed-size frame.
  const inner = (axis: "x" | "y") => borderSize(parent, axis) -
    (Number.parseFloat(style(parent, axis === "x" ? "border-left-width" : "border-top-width")) || 0) -
    (Number.parseFloat(style(parent, axis === "x" ? "border-right-width" : "border-bottom-width")) || 0);
  const insets = {
    left: Math.min(...placed.map((child) => child.layout!.x - margin(child, "left"))),
    top: Math.min(...placed.map((child) => child.layout!.y - margin(child, "top"))),
    right: inner("x") - Math.max(...placed.map((child) => child.layout!.x + borderSize(child, "x") + margin(child, "right"))),
    bottom: inner("y") - Math.max(...placed.map((child) => child.layout!.y + borderSize(child, "y") + margin(child, "bottom"))),
  };
  for (const [side, value] of Object.entries(insets)) {
    const inset = Math.round(value);
    if (inset > 0 && !declared(`padding-${side}`)) result[`padding-${side}`] = `${inset}px`;
  }
  return result;
}

/** The sizes a layer takes from its content where it stands. One the flow
 * stretches is as large as its container, not as its content. */
function huggedSizing(child: DesignRuntimeNodeDetails): ReturnType<typeof designIntrinsicSizing> {
  const { width, height } = designIntrinsicSizing(child);
  // A text that is as wide as its words has "auto" in a flow. As wide as its
  // room, it may stand on several lines and keeps that width.
  const words = child.textSizing && child.layout?.widthValue === "auto" && borderSize(child, "x") < child.textSizing.availableWidth - 1;
  return {
    width: designSizingMode(child, "x") !== "hug" ? undefined : words ? "max-content" : width,
    height: designSizingMode(child, "y") === "hug" ? height : undefined,
  };
}

export function designAutoLayoutUpdates(
  parents: readonly DesignRuntimeNodeDetails[],
  children: readonly DesignRuntimeNodeDetails[],
  flow: DesignAutoLayoutFlow,
  /** Drawn offsets become the new layout's gap and padding. */
  options: { drawnSpacing?: boolean } = {},
): Map<string, Styles> {
  const result = new Map<string, Styles>();
  const childUpdates = new Map<string, Styles>();
  for (const parent of parents) {
    if (designAutoLayoutFlow(parent) === flow) continue;
    const oldMode = designLayoutMode(style(parent, "display"));
    const group = children.filter(
      (entry) =>
        entry.layout?.parentId === parent.oid &&
        entry.visible &&
        !["none", "contents"].includes(style(entry, "display")),
    );
    // Flex/grid needs no new positioning anchor. When removing layout, keep
    // native block flow if preparing a free canvas would reanchor an authored
    // overlay that belongs to a further ancestor.
    const freezesFlow =
      flow === "none" &&
      oldMode !== "none" &&
      !group.some(
        (child) =>
          style(child, "position") === "absolute" &&
          !child.layout!.isContainingBlock,
      );
    const styles = designAutoLayoutFlowStyles(parent, flow);
    if (freezesFlow) {
      if (!style(parent, "position") || style(parent, "position") === "static")
        styles.position = "relative";
      styles.width = cssSize(parent, "x", borderSize(parent, "x"));
      styles.height = cssSize(parent, "y", borderSize(parent, "y"));
    }
    result.set(parent.oid, { ...result.get(parent.oid), ...styles });
    // A CSS composition can mix normal flow with absolute decoration. Only
    // a free layout without flow participants brings all drawn boxes into
    // flow. The existing direct-only marker remembers participants after
    // removing layout, so repeated toggles never absorb original overlays.
    const hasFlow = group.some(
      (child) =>
        !["absolute", "fixed"].includes(style(child, "position")) ||
        style(child, "--zeros-layout-origin-flow") === "1",
    );
    const joined: DesignRuntimeNodeDetails[] = [];
    for (const child of group) {
      const positioned = ["absolute", "fixed"].includes(
        style(child, "position"),
      );
      const joinsFlow =
        style(child, "position") === "absolute" &&
        (style(child, "--zeros-layout-origin-flow") === "1" ||
          (!hasFlow &&
            // An all-edges-pinned background remains an overlay even in an
            // otherwise free layout. Fixed layers never join container flow.
            !(
              designLayoutConstraint(child, "x") === "stretch" &&
              designLayoutConstraint(child, "y") === "stretch"
            )));
      if (
        (oldMode === "none" && flow !== "none" && joinsFlow) ||
        (freezesFlow && !positioned)
      ) {
        childUpdates.set(child.oid, {
          ...childUpdates.get(child.oid),
          position: flow === "none" ? "absolute" : "relative",
          left:
            flow === "none"
              ? `${child.layout!.x - (parseFloat(style(child, "margin-left")) || 0)}px`
              : "auto",
          top:
            flow === "none"
              ? `${child.layout!.y - (parseFloat(style(child, "margin-top")) || 0)}px`
              : "auto",
          right: "auto",
          bottom: "auto",
          width: cssSize(child, "x", borderSize(child, "x")),
          height: cssSize(child, "y", borderSize(child, "y")),
          // Hug text and content keep hugging in the new flow, and without
          // one: a text in pixels would break its line.
          ...designIntrinsicPlacementStyles(flow === "none" ? huggedSizing(child) : designIntrinsicSizing(child)),
          "flex-grow": "0",
          "flex-shrink": "0",
          "flex-basis": "auto",
          "--zeros-layout-x": null,
          "--zeros-layout-y": null,
          "--zeros-layout-origin-flow": flow === "none" ? "1" : null,
          // Joining a flow drops the offset it was drawn at; it keeps its pose.
          ...(flow === "none" ? {} : designFlowTransformStyles(child)),
        });
        if (flow !== "none") joined.push(child);
      } else if (oldMode !== "none" && flow !== "none" && !positioned) {
        const next = {
          ...child,
          layout: {
            ...child.layout!,
            parentDisplay: flow === "grid" ? "grid" : "flex",
            parentFlexDirection: flow === "grid" ? "row" : flow,
          },
        };
        const sizing: Styles = {};
        if (flow === "grid")
          Object.assign(sizing, {
            "flex-grow": "0",
            "flex-shrink": "0",
            "flex-basis": "auto",
          });
        for (const axis of ["x", "y"] as const) {
          const intent = designSizingMode(child, axis);
          // A percentage stays as authored; it resolves the same in the new flow.
          if (intent !== "custom" && intent !== "relative")
            Object.assign(sizing, designSizingStyles(next, axis, intent));
        }
        childUpdates.set(child.oid, { ...childUpdates.get(child.oid), ...sizing });
      }
    }
    if (options.drawnSpacing && (flow === "row" || flow === "column")) {
      const drawn = joined.length > 1 ? designInferredAutoLayoutFlow(joined) : flow;
      const spacing = designDrawnFlowSpacing(parent, joined, drawn);
      // What was drawn below each other needs other room beside each other.
      if (drawn !== flow) for (const side of ["right", "bottom"]) delete spacing[`padding-${side}`];
      result.set(parent.oid, { ...result.get(parent.oid), ...spacing });
    }
  }
  // A nested selection is both a container and a child. Parent preparation
  // must not overwrite its placement as a child when selection order changes.
  for (const [oid, styles] of childUpdates)
    result.set(oid, { ...result.get(oid), ...styles });
  return result;
}

const alignmentIndex = (value: string, reverse = false) => {
  const index =
    value === "center"
      ? 1
      : ["end", "flex-end", "right"].includes(value)
        ? 2
        : 0;
  return reverse ? 2 - index : index;
};
export function designAutoLayoutAlignment(node: DesignRuntimeNodeDetails) {
  const grid = designLayoutMode(style(node, "display")) === "grid";
  const column = style(node, "flex-direction").startsWith("column");
  const reversed =
    style(node, "flex-direction").endsWith("reverse") !==
    (style(node, "direction") === "rtl" && !column);
  const auto = !grid && style(node, "justify-content").startsWith("space-");
  const main = alignmentIndex(style(node, "justify-content"), reversed);
  const cross = alignmentIndex(
    style(node, "align-items"),
    column && style(node, "direction") === "rtl",
  );
  return {
    x: grid
      ? alignmentIndex(
          style(node, "justify-items"),
          style(node, "direction") === "rtl",
        )
      : column
        ? cross
        : main,
    y: grid
      ? alignmentIndex(style(node, "align-items"))
      : column
        ? main
        : cross,
    auto,
    column,
    grid,
  };
}

export function designAutoLayoutAlignmentStyles(
  node: DesignRuntimeNodeDetails,
  x: number,
  y: number,
): Record<string, string> {
  const { grid, column, auto } = designAutoLayoutAlignment(node);
  const rtl = style(node, "direction") === "rtl";
  const values = grid
    ? ["start", "center", "end"]
    : ["flex-start", "center", "flex-end"];
  if (grid)
    return {
      "justify-items": values[rtl ? 2 - x : x]!,
      "align-items": values[y]!,
    };
  const reverse =
    style(node, "flex-direction").endsWith("reverse") !== (rtl && !column);
  const main = column ? y : x;
  const cross = column ? x : y;
  return {
    ...(auto ? {} : { "justify-content": values[reverse ? 2 - main : main]! }),
    "align-items": values[column && rtl ? 2 - cross : cross]!,
  };
}

export function designGridTrackCount(value: string): number {
  if (!value || value === "none") return 1;
  const repeated = /^repeat\(\s*(\d+)\s*,/.exec(value);
  if (repeated) return Number(repeated[1]);
  return Math.max(
    1,
    (
      value.replace(/\[[^\]]*\]/g, "").match(/(?:[^\s()]+\([^)]*\)|[^\s]+)/g) ??
      []
    ).length,
  );
}

/** Whether a selected frame's own layer is clipped at the frame's edges on
 * the canvas whatever its overflow says. A canvas frame is its own document,
 * so nothing it holds is drawn outside it: its body, or a root layer filling
 * the whole frame, always clips there. "Clip content" stays the layer's own
 * overflow (it matters outside the canvas) and says so. */
export function designFrameAlwaysClips(
  details: DesignRuntimeNodeDetails,
  frameSelected: boolean | undefined,
): boolean {
  if (!frameSelected) return false;
  if (details.oid === DESIGN_RUNTIME_DOCUMENT_BODY_ID || details.tag === "body") return true;
  const layout = details.layout;
  if (!layout) return false;
  const near = (left: number, right: number) => Math.abs(left - right) < 0.5;
  return (
    near(details.rect.x, 0) &&
    near(details.rect.y, 0) &&
    near(details.rect.width, layout.parentWidth) &&
    near(details.rect.height, layout.parentHeight)
  );
}
