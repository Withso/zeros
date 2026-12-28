import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import type { DesignOperation } from "@zeros/design-core";
import { designComponentPartOf } from "@zeros/protocol/design-runtime";
import { designSizingMode } from "./design-auto-layout-values";
import { borderSize, cssSize, designLayoutMode } from "./design-layout-values";

type Node = DesignRuntimeNodeDetails;
type Styles = Record<string, string>;

const px = (value: string | undefined) => Number.parseFloat(value ?? "") || 0;
const isPart = (value: string | undefined) => !!value?.includes("%") && value !== "0%";
const isFree = (node: Node) => node.styles.position === "absolute";
const isOutOfFlow = (node: Node) => isFree(node) || node.styles.position === "fixed" || !["", "none", undefined].includes(node.styles.float);
/** Entries of a list or a table: only their own kind may stand around them. */
export const isDesignListEntry = ({ tag }: Pick<Node, "tag">) => /^(?:li|dt|dd|tr|td|th|thead|tbody|tfoot|caption|option)$/i.test(tag);
const BLOCKS = ["block", "flow-root", "list-item"];

/** How layers of one parent stand, as far as a group can take their place:
 * placed freely, or in its row, column or stack. */
export function designLayersStand(nodes: readonly (Node | null | undefined)[]): "free" | "flow" | null {
  const parent = nodes[0]?.layout?.parentId;
  if (!parent || nodes.some((node) => node?.layout?.parentId !== parent || node.shadow || isDesignListEntry(node) || designComponentPartOf(node.oid) !== null)) return null;
  const layers = nodes as readonly Node[];
  if (layers.every(isFree)) return "free";
  if (layers.some(isOutOfFlow)) return null;
  const display = layers[0]!.layout!.parentDisplay;
  if (designLayoutMode(display) === "flex") return "flow";
  return [...BLOCKS, "inline-block"].includes(display) && layers.every(({ styles }) => [...BLOCKS, "flex", "grid", "table"].includes(styles.display ?? "")) ? "flow" : null;
}

/** Wraps layers of a row, a column or a stack where they stand: the wrapper
 * takes the place of the first one and lays them out as their parent did.
 * `nodes` are in source order, `siblings` are all layers of the parent. */
export function designWrapFlowOperations(parent: Node, nodes: readonly Node[], id: string, kind: "group" | "frame", siblings: readonly Node[]): DesignOperation[] {
  const flex = designLayoutMode(parent.styles.display ?? "") === "flex";
  const { styles, sizes, before } = flex ? flexWrapper(parent, nodes, siblings.filter((node) => !isOutOfFlow(node) && node.styles.display !== "none")) : { styles: { display: "block" } as Styles, sizes: stackSizes(parent, nodes), before: nodes[0]! };
  Object.assign(styles, {
    "box-sizing": "border-box", "background-color": "transparent",
    // "hidden" would let a flex item shrink below its content, and part the
    // margins of a stack.
    overflow: kind === "frame" ? "clip" : "visible",
  });
  const operationId = () => crypto.randomUUID();
  return [
    { type: "node.set-html", operationId: operationId(), nodeId: parent.oid, mode: "append",
      html: `<div data-oid="${id}" data-zeros-selection-wrapper style="${Object.entries(styles).map(([name, value]) => `${name}:${value};`).join("")}"></div>` },
    { type: "node.move", operationId: operationId(), nodeId: id, parentId: parent.oid, beforeId: before.oid },
    ...nodes.map(({ oid }): DesignOperation => ({ type: "node.move", operationId: operationId(), nodeId: oid, parentId: id, beforeId: null })),
    ...[...sizes].map(([nodeId, size]): DesignOperation => ({ type: "node.set-styles", operationId: operationId(), nodeId, styles: size,
      scope: "inline", responsiveContext: "base", stateContext: "default" })),
  ];
}

/** A share of a parent's fixed height would be one of the wrapper, which has none. */
function stackSizes(parent: Node, nodes: readonly Node[]): Map<string, Styles> {
  if (designSizingMode(parent, "y") === "hug") return new Map();
  return new Map(nodes.filter((node) => isPart(node.layout?.heightValue)).map((node) => [node.oid, { height: cssSize(node, "y", borderSize(node, "y")) }]));
}

function flexWrapper(parent: Node, sourceNodes: readonly Node[], siblings: readonly Node[]): { styles: Styles; sizes: Map<string, Styles>; before: Node } {
  const direction = parent.styles.flexDirection || "row", column = direction.startsWith("column"), reverse = direction.endsWith("reverse");
  const main = column ? "y" : "x", cross = column ? "x" : "y";
  const [mainSize, minSize, start, end] = column ? ["height", "minHeight", "top", "bottom"] as const : ["width", "minWidth", "left", "right"] as const;
  const [crossStart, crossEnd] = column ? ["left", "right"] : ["top", "bottom"];
  const nodes = [...sourceNodes].sort((first, second) => px(first.styles.order) - px(second.styles.order));
  const first = nodes[0]!, last = nodes.at(-1)!;
  const box = (node: Node) => node.box ?? node.rect;
  const margin = (node: Node, side: string) => px(node.styles[`margin${side[0]!.toUpperCase()}${side.slice(1)}`]);
  const isAuto = (node: Node, side: string) => {
    const [top, right = top, bottom = top, left = right] = node.authoredStyles?.margin?.value.match(/[^\s(]+(?:\([^)]*\))?/g) ?? [];
    return (node.authoredStyles?.[`margin-${side}`]?.value ?? { top, right, bottom, left }[side]) === "auto";
  };
  const pushes = (node: Node, side: string) => isAuto(node, side) && margin(node, side) > 0.5;
  const lengthOf = (node: Node) => (main === "x" ? node.layout?.widthValue : node.layout?.heightValue) ?? "";
  const crossLengthOf = (node: Node) => (cross === "x" ? node.layout?.widthValue : node.layout?.heightValue) ?? "";

  const ids = new Set(nodes.map(({ oid }) => oid)), all = siblings.every(({ oid }) => ids.has(oid));
  const spreads = (parent.styles.justifyContent ?? "").startsWith("space-");
  const steps = nodes.slice(1).map((node, index) => {
    const [near, far] = reverse ? [node, nodes[index]!] : [nodes[index]!, node];
    return box(far)[main] - box(near)[main] - box(near)[mainSize] - margin(near, end) - margin(far, start);
  });
  // A step back begins another line.
  const wraps = !["", "nowrap", undefined].includes(parent.styles.flexWrap), lines = wraps && all;
  if (wraps && !all && steps.some((step) => step < -0.5)) throw new Error("Select layers of one line, or all of them.");
  const parentGap = column ? parent.styles.rowGap : parent.styles.columnGap;
  const [outerStart, outerEnd] = reverse ? [end, start] : [start, end];
  const pushed = nodes.some((node) => node !== first && pushes(node, outerStart) || node !== last && pushes(node, outerEnd));
  const grow = nodes.reduce((sum, { styles }) => sum + px(styles.flexGrow), 0);
  // All of them: the wrapper takes the whole room, and what they did with it.
  const whole = all && (spreads || pushed || pushes(first, outerStart) || pushes(last, outerEnd) || lines || nodes.some((node) => isPart(lengthOf(node)) || isPart(node.styles.flexBasis)));
  const gap = !whole && steps.length && (spreads || isPart(parentGap)) ? Math.max(0, Math.round(Math.min(...steps) * 100) / 100) : px(parentGap);

  // Room that an automatic margin takes inside stays inside.
  const outside = (node: Node, side: string) => !pushed && (node === first && side === outerStart || node === last && side === outerEnd) && isAuto(node, side);
  const long = nodes.reduce((sum, node) => sum + box(node)[mainSize] + [start, end].reduce((total, side) => total + (outside(node, side) ? 0 : margin(node, side)), 0),
    gap * (nodes.length - 1));
  const styles: Styles = { display: "flex", "flex-direction": direction };
  const sizes = new Map<string, Styles>();
  if (lines) styles["flex-wrap"] = parent.styles.flexWrap!;
  const crossGap = lines ? px(column ? parent.styles.columnGap : parent.styles.rowGap) : gap;
  styles.gap = crossGap === gap ? `${gap}px` : column ? `${gap}px ${crossGap}px` : `${crossGap}px ${gap}px`;
  const align = parent.styles.alignItems || "normal";
  if (align !== "normal") styles["align-items"] = align;
  if (whole && parent.styles.justifyContent && parent.styles.justifyContent !== "normal") styles["justify-content"] = parent.styles.justifyContent;
  if (lines && parent.styles.alignContent && parent.styles.alignContent !== "normal") styles["align-content"] = parent.styles.alignContent;

  const shrink = nodes.some((node) => px(node.styles.flexShrink) > 0) ? 1 : 0;
  if (whole) styles.flex = "1 1 auto";
  else {
    // Shares of the room are counted from the same base as before.
    const counted = grow > 0 && nodes.every(({ styles: own }) => px(own.flexGrow) === 0 || (own.flexBasis ?? "auto") !== "auto");
    const base = counted ? nodes.reduce((sum, node) => sum + margin(node, start) + margin(node, end) +
      (px(node.styles.flexGrow) > 0 ? px(node.styles.flexBasis) : borderSize(node, main)), gap * (nodes.length - 1)) : null;
    styles.flex = `${grow} ${shrink} ${pushed ? `${Math.round(long)}px` : base === null ? "auto" : `${base}px`}`;
    if (outside(first, outerStart)) styles[`margin-${outerStart}`] = "auto";
    if (outside(last, outerEnd)) styles[`margin-${outerEnd}`] = "auto";
    for (const node of nodes) {
      // A share of the parent would become one of the wrapper.
      const size = cssSize(node, main, borderSize(node, main));
      if (isPart(node.styles.flexBasis)) sizes.set(node.oid, { "flex-basis": size });
      else if (isPart(lengthOf(node)) && px(node.styles.flexGrow) === 0) sizes.set(node.oid, { [mainSize]: size });
    }
  }
  // A full row has shrunk its layers. Counted together they would shrink by
  // another measure, so the wrapper keeps at least the size they have now.
  const edges = column ? ["paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"] : ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"];
  const room = box(parent)[mainSize] - edges.reduce((sum, edge) => sum + px(parent.styles[edge]), 0);
  const used = siblings.reduce((sum, node) => sum + box(node)[mainSize] + margin(node, start) + margin(node, end), px(parentGap) * (siblings.length - 1));
  const full = designSizingMode(parent, main) !== "hug" && siblings.every(({ styles: own }) => px(own.flexGrow) === 0) && used > room - 0.5;
  const alone = nodes.length === 1 && lengthOf(first) === "auto";
  const smallest = `min-${mainSize}`;
  if (shrink && !lines && !alone && (all ? long > room + 0.5 : full)) styles[smallest] = `${Math.round(long * 100) / 100}px`;
  else if (nodes.some((node) => px(node.styles.flexShrink) > 0 && (node.styles[minSize] === "0px" || !["visible", "clip", "", undefined].includes(node.styles.overflowX)))) styles[smallest] = "0px";

  const own = new Set(nodes.map((node) => node.styles.alignSelf || "auto"));
  const stretches = own.size > 1 || nodes.some((node) => designSizingMode(node, cross) === "fill" || isPart(crossLengthOf(node)) || isAuto(node, crossStart) || isAuto(node, crossEnd));
  const fills = align === "normal" || align === "stretch";
  if (stretches || lines) { if (!fills) styles["align-self"] = "stretch"; }
  else if (!own.has("auto")) styles["align-self"] = [...own][0]!;
  else if (fills) styles["align-self"] = "flex-start";
  const before = reverse ? last : first;
  if (px(before.styles.order)) styles.order = String(px(before.styles.order));
  return { styles, sizes, before };
}
