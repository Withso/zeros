import type { DesignRuntimeNodeDetails, DesignRuntimeNodeInsert, DesignRuntimeTreeNode } from "@zeros/protocol/design-runtime";
import type { DesignOperation } from "@zeros/design-core";
import { designIntrinsicPlacementStyles } from "@zeros/protocol/design-relocation";
import { borderSize, cssSize, designIntrinsicSizing, designLayoutConstraint, designLayoutMode } from "./design-layout-values";
import { designComponentPartOf, designComponentSlotOf } from "@zeros/protocol/design-runtime";
import { designLayersStand, designWrapFlowOperations, isDesignListEntry } from "./design-flow-wrap";
import { designRelocatedBorderStyles } from "./design-movement-geometry";
import { designRuntimeLayerLabel, isDesignTextTag } from "./design-layer-label";

type Point = { x: number; y: number };

/** Shift+A on one frame that holds layers and does not flow yet lays that
 * frame out in place, as Figma does; any other selection is wrapped in a new
 * flow. */
export function designShiftAConvertsInPlace(nodes: readonly (DesignRuntimeNodeDetails | null | undefined)[]): boolean {
  const node = nodes.length === 1 ? nodes[0] : null;
  return Boolean(node && (node.childrenLayout?.count ?? 0) > 0 && designLayoutMode(node.styles.display) === "none" &&
    designRuntimeLayerLabel({ tag: node.tag, text: node.text, textEditable: node.textEditable }) === "Frame");
}

export function designWrapInFlow(parent: DesignRuntimeNodeDetails, nodes: readonly DesignRuntimeNodeDetails[], id: string): DesignOperation[] {
  if (!nodes.length || !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    (!canInsertDesignFrame(parent) && parent.tag !== "body") || nodes.some(n => n.layout?.parentId !== parent.oid ||
      !n.layout || !Number.isFinite(n.layout.x) || !Number.isFinite(n.layout.y) || designComponentPartOf(n.oid) || n.shadow))
    throw new Error("Select editable layers with the same parent to wrap in flow.");
  const pos = nodes.map(n => ({ n, x: n.layout!.x, y: n.layout!.y, w: n.box?.width ?? n.rect.width, h: borderSize(n, "y") }));
  const left = Math.min(...pos.map(n => n.x)), top = Math.min(...pos.map(n => n.y));
  const column = Math.max(...pos.map(n => n.y)) - top > Math.max(...pos.map(n => n.x)) - left;
  pos.sort((a, b) => column ? a.y - b.y : a.x - b.x);
  const gaps = pos.slice(1).map((v, i) => column ? v.y - pos[i]!.y - pos[i]!.h : v.x - pos[i]!.x - pos[i]!.w);
  const space = gaps.length ? Math.round(gaps.reduce((a,b) => a+b, 0) / gaps.length) : 0;
  const gap = Math.max(0, space);
  // Layers that still reserve their space (block or flex flow alike) hand
  // that slot to the wrapper; only an all-free selection stays free.
  const inFlow = !nodes.every(n => n.styles.position === "absolute" || n.styles.position === "fixed");
  const gridOrFlex = ["flex", "inline-flex", "grid", "inline-grid"].includes(parent.styles.display ?? "");
  // Block flow stacks in source order, so the wrapper takes the slot of the
  // layer drawn first; a flex or grid order may differ from what is drawn.
  const slot = gridOrFlex ? nodes[0]! : pos[0]!.n;
  // A static parent is not the wrapper's containing block. Positioning it
  // would re-anchor its other overlays, so the wrapper is placed in the
  // ancestor space a free selected layer already uses.
  const staticParent = !inFlow && parent.styles.position === "static" && parent.tag !== "body";
  const anchored = staticParent ? nodes.find(n => n.styles.position === "absolute" && !n.layout!.isContainingBlock) : undefined;
  const shift = (offset: string | undefined, margin: string | undefined, at: number) => {
    const value = Number.parseFloat(offset ?? "");
    return Number.isFinite(value) ? value + (Number.parseFloat(margin ?? "") || 0) - at : null;
  };
  const dx = anchored ? shift(anchored.styles.left, anchored.styles.marginLeft, anchored.layout!.x) : null;
  const dy = anchored ? shift(anchored.styles.top, anchored.styles.marginTop, anchored.layout!.y) : null;
  const reanchors = staticParent && (dx === null || dy === null);
  const placement = inFlow ? "position:relative;"
    : `position:absolute;left:${Math.round(left + (reanchors ? 0 : dx ?? 0))}px;top:${Math.round(top + (reanchors ? 0 : dy ?? 0))}px;`;
  const style = `${placement}display:flex;flex-direction:${column ? "column" : "row"};gap:${gap}px;align-items:flex-start;width:max-content;height:max-content;box-sizing:border-box;`;
  const ops: DesignOperation[] = [];
  const update = (nodeId: string, styles: Record<string, string>) => ops.push({ type: "node.set-styles", operationId: crypto.randomUUID(),
    nodeId, styles, scope: "inline", responsiveContext: "base", stateContext: "default" });
  if (reanchors) update(parent.oid, { position: "relative" });
  ops.push({ type: "node.set-html", operationId: crypto.randomUUID(), nodeId: parent.oid, mode: "append", html: `<div data-oid="${id}" style="${style}"></div>` },
    { type: "node.move", operationId: crypto.randomUUID(), nodeId: id, parentId: parent.oid, beforeId: slot.oid });
  // The gap already holds the margins between two layers. Layers that overlap
  // have no gap, there the margins stay.
  const counted = (n: DesignRuntimeNodeDetails, at: number): Record<string, string> => Object.fromEntries(space < 0 ? [] : [
    ...at > 0 ? [column ? "Top" : "Left"] : [], ...at < pos.length - 1 ? [column ? "Bottom" : "Right"] : [],
  ].flatMap((side) => Number.parseFloat(n.styles[`margin${side}`] ?? "") ? [[`margin-${side.toLowerCase()}`, "0px"]] : []));
  for (const [at, { n, w, h }] of pos.entries()) {
    ops.push({ type: "node.move", operationId: crypto.randomUUID(), nodeId: n.oid, parentId: id, beforeId: null });
    update(n.oid, { position: "relative", left: "auto", top: "auto", right: "auto", bottom: "auto", order: "0", flex: "0 0 auto",
      width: cssSize(n, "x", w, true), height: cssSize(n, "y", h), ...counted(n, at), ...designIntrinsicPlacementStyles(designIntrinsicSizing(n)) });
  }
  return ops;
}

/** Wrap the selected layers in a transparent group or frame without moving
 * what is painted. */
export function designWrapSelectionOperations(
  parent: DesignRuntimeNodeDetails,
  nodes: readonly DesignRuntimeNodeDetails[],
  id: string,
  kind: "group" | "frame",
  /** All layers of the parent, for those that stand in its row or column. */
  siblings: readonly DesignRuntimeNodeDetails[] = nodes,
): DesignOperation[] {
  if (nodes.some(isDesignListEntry)) throw new Error("Select the whole list or table, or layers inside one entry.");
  const stand = designLayersStand(nodes);
  if (
    stand === null ||
    nodes[0]!.layout!.parentId !== parent.oid ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(id) ||
    (!canInsertDesignFrame(parent) && parent.tag !== "body")
  )
    throw new Error("Select layers of one row or column, or free layers with the same parent.");
  if (stand === "flow") return designWrapFlowOperations(parent, nodes, id, kind, siblings);
  const boxes = nodes.map((node) => ({
    node,
    x: node.layout!.x,
    y: node.layout!.y,
    width: borderSize(node, "x"),
    height: borderSize(node, "y"),
  }));
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const width = Math.max(...boxes.map((box) => box.x + box.width)) - left;
  const height = Math.max(...boxes.map((box) => box.y + box.height)) - top;
  const operations: DesignOperation[] = [];
  const update = (nodeId: string, styles: Record<string, string | null>) =>
    operations.push({
      type: "node.set-styles",
      operationId: crypto.randomUUID(),
      nodeId,
      styles,
      scope: "inline",
      responsiveContext: "base",
      stateContext: "default",
    });
  const anchor = nodes[0]!;
  const anchorLeft = Number.parseFloat(anchor.styles.left ?? "");
  const anchorTop = Number.parseFloat(anchor.styles.top ?? "");
  const dx =
    anchorLeft +
    (Number.parseFloat(anchor.styles.marginLeft ?? "") || 0) -
    anchor.layout!.x;
  const dy =
    anchorTop +
    (Number.parseFloat(anchor.styles.marginTop ?? "") || 0) -
    anchor.layout!.y;
  if (!Number.isFinite(anchorLeft) || !Number.isFinite(anchorTop) || !Number.isFinite(dx) || !Number.isFinite(dy))
    throw new Error("Select layers with editable positions to group.");
  const style =
    `display:block;position:absolute;left:${Math.round(left + dx)}px;top:${Math.round(top + dy)}px;` +
    `width:${Math.round(width)}px;height:${Math.round(height)}px;box-sizing:border-box;` +
    `background-color:transparent;overflow:${kind === "frame" ? "hidden" : "visible"};`;
  operations.push(
    {
      type: "node.set-html",
      operationId: crypto.randomUUID(),
      nodeId: parent.oid,
      mode: "append",
      html: `<div data-oid="${id}" data-zeros-selection-wrapper style="${style}"></div>`,
    },
    {
      type: "node.move",
      operationId: crypto.randomUUID(),
      nodeId: id,
      parentId: parent.oid,
      beforeId: nodes.at(-1)!.oid,
    },
  );
  for (const box of boxes) {
    const percent = (value: string | undefined) => /%\s*$/.test(value ?? "");
    const stretched = (axis: "x" | "y") =>
      designLayoutConstraint(box.node, axis) === "stretch";
    operations.push({
      type: "node.move",
      operationId: crypto.randomUUID(),
      nodeId: box.node.oid,
      parentId: id,
      beforeId: null,
    });
    update(box.node.oid, {
      left: `${Math.round(box.x - left - (Number.parseFloat(box.node.styles.marginLeft ?? "") || 0))}px`,
      top: `${Math.round(box.y - top - (Number.parseFloat(box.node.styles.marginTop ?? "") || 0))}px`,
      right: "auto",
      bottom: "auto",
      ...(percent(box.node.layout!.widthValue) || stretched("x")
        ? { width: cssSize(box.node, "x", box.width), "--zeros-layout-x": null }
        : {}),
      ...(percent(box.node.layout!.heightValue) || stretched("y")
        ? { height: cssSize(box.node, "y", box.height), "--zeros-layout-y": null }
        : {}),
    });
  }
  return operations;
}

/** Ungroup a wrapper generated by the canvas, restoring its children's
 * coordinates in the wrapper's parent before removing the wrapper. */
export function designUngroupOperations(
  parent: DesignRuntimeNodeDetails,
  group: DesignRuntimeNodeDetails,
  children: readonly DesignRuntimeNodeDetails[],
): DesignOperation[] {
  if (
    (!group.selectionWrapper && !/^(?:selection-group|selection-frame)-/.test(group.oid)) ||
    group.layout?.parentId !== parent.oid ||
    children.some((child) => child.layout?.parentId !== group.oid)
  )
    throw new Error("Select a group to ungroup.");
  const operations: DesignOperation[] = [];
  const transformed = ["transform", "rotate", "scale", "translate"].some(
    property => (group.styles[property] || "none") !== "none",
  );
  const joinsFlow = group.styles.position === "relative" || group.styles.position === "static";
  const space = group.parentCoordinateSpace === undefined ? parent.childCoordinateSpace : group.parentCoordinateSpace;
  for (const child of children) {
    if (joinsFlow && !transformed && !["absolute", "fixed"].includes(child.styles.position ?? "")) {
      // It was in the group's row, and goes on in the row around it.
      operations.push({ type: "node.move", operationId: crypto.randomUUID(), nodeId: child.oid, parentId: parent.oid, beforeId: group.oid });
      const order = group.styles.order || "0";
      if ((child.styles.order || "0") !== order) operations.push({ type: "node.set-styles", operationId: crypto.randomUUID(), nodeId: child.oid,
        styles: { order }, scope: "inline", responsiveContext: "base", stateContext: "default" });
      continue;
    }
    const margin = {
      x: Number.parseFloat(child.styles.marginLeft ?? "") || 0,
      y: Number.parseFloat(child.styles.marginTop ?? "") || 0,
    };
    let placement: Record<string, string> = {
      left: `${group.layout!.x + child.layout!.x - margin.x}px`,
      top: `${group.layout!.y + child.layout!.y - margin.y}px`,
    };
    if (transformed) {
      if (!space || !child.borderCoordinateSpace) throw new Error("The group has unsupported coordinates.");
      placement = designRelocatedBorderStyles({ border: child.borderCoordinateSpace, parent: space, delta: { x: 0, y: 0 }, margin });
    }
    operations.push({
      type: "node.move",
      operationId: crypto.randomUUID(),
      nodeId: child.oid,
      parentId: parent.oid,
      beforeId: group.oid,
    });
    operations.push({
      type: "node.set-styles",
      operationId: crypto.randomUUID(),
      nodeId: child.oid,
      scope: "inline",
      responsiveContext: "base",
      stateContext: "default",
      styles: {
        ...placement,
        ...(joinsFlow ? { position: "relative", left: "auto", top: "auto", order: group.styles.order || "0" } : {}),
        right: "auto",
        bottom: "auto",
      },
    });
  }
  operations.push({
    type: "node.delete",
    operationId: crypto.randomUUID(),
    nodeId: group.oid,
  });
  return operations;
}

const NON_FRAME_CONTAINERS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
  "select",
  "option",
  "optgroup",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "colgroup",
  "ul",
  "ol",
  "dl",
]);

/** A designer-facing Frame label alone does not imply an HTML content model
 * that accepts a div (inputs and table rows also receive that generic label). */
export function canInsertDesignFrame(
  parent: DesignRuntimeNodeDetails,
): boolean {
  return canMoveDesignLayersIn(parent) && parent.styles.display !== "contents" &&
    (designComponentSlotOf(parent.oid) !== null || designRuntimeLayerLabel(parent) === "Frame" && !isDesignTextTag(parent.tag));
}

/** Whether the layers inside can change places. */
export function canMoveDesignLayersIn({ oid, tag }: Pick<DesignRuntimeTreeNode, "oid" | "tag">): boolean {
  // An instance's layers are its main's; only a slot the main marks takes
  // the instance's own.
  if (designComponentSlotOf(oid) !== null) return true;
  return designComponentPartOf(oid) === null && !tag.toLowerCase().startsWith("zd-") && !NON_FRAME_CONTAINERS.has(tag.toLowerCase());
}

/** What the canvas asks a frame's runtime to find the frame a drawn layer
 * joins. */
export interface DesignDrawParentRuntime {
  supports?(method: string): boolean;
  getElementAtLoc(x: number, y: number, options: { mode: "deepest" }): Promise<DesignRuntimeNodeDetails | null>;
  getComponentPartAtLoc?(x: number, y: number, hostNodeId: string): Promise<DesignRuntimeNodeDetails | null>;
  getNodeDetails(nodeId: string): Promise<DesignRuntimeNodeDetails | null>;
}

/** The nearest drawable frame under a point. Hit testing stops at an
 * instance, so over one the part under the point is asked for: a slot it
 * sits in takes the layer, and otherwise the layer goes beside the instance.
 * Text and images are passed for their nearest frame, never entered. */
export async function designDrawParentAt(runtime: DesignDrawParentRuntime, point: Point): Promise<DesignRuntimeNodeDetails | null> {
  let parent = await runtime.getElementAtLoc(point.x, point.y, { mode: "deepest" });
  if (parent?.tag.toLowerCase().startsWith("zd-") && runtime.supports?.("getComponentPartAtLoc") && runtime.getComponentPartAtLoc) {
    const host = parent;
    let part = await runtime.getComponentPartAtLoc(point.x, point.y, host.oid);
    for (let depth = 0; part && !canInsertDesignFrame(part) && part.oid !== host.oid && depth < 32; depth++) {
      part = part.layout?.parentId ? await runtime.getNodeDetails(part.layout.parentId) : null;
    }
    if (part && canInsertDesignFrame(part)) return part;
  }
  for (let depth = 0; parent && !canInsertDesignFrame(parent) && depth < 32; depth++) {
    parent = parent.layout?.parentId ? await runtime.getNodeDetails(parent.layout.parentId) : null;
  }
  return parent;
}

function designChildCoordinateSpaceInverse(
  parent: DesignRuntimeNodeDetails,
): { matrix: [number, number, number, number, number, number]; determinant: number } {
  const matrix = parent.childCoordinateSpace;
  if (!matrix)
    throw new Error("The frame's editable coordinates are unavailable.");
  const [a, b, c, d] = matrix;
  const determinant = a * d - b * c;
  if (Math.abs(determinant) < 0.000001)
    throw new Error("The frame has no drawable area.");
  return { matrix: matrix as [number, number, number, number, number, number], determinant };
}

export function designPointInChildCoordinateSpace(
  parent: DesignRuntimeNodeDetails,
  point: Point,
): Point {
  const { matrix, determinant } = designChildCoordinateSpaceInverse(parent);
  const [a, b, c, d, e, f] = matrix;
  return {
    x: (d * (point.x - e) - c * (point.y - f)) / determinant,
    y: (-b * (point.x - e) + a * (point.y - f)) / determinant,
  };
}

export function designSizeInChildCoordinateSpace(
  parent: DesignRuntimeNodeDetails,
  size: Point,
): Point {
  const { matrix, determinant } = designChildCoordinateSpaceInverse(parent);
  const [a, b, c, d] = matrix;
  return {
    x: size.x * Math.hypot(d / determinant, b / determinant),
    y: size.y * Math.hypot(c / determinant, a / determinant),
  };
}

/** Insertion remains in the exact parent's coordinates even when the canvas
 * zooms, ancestors rotate/reflect, or the parent scrolls. */
export function designFrameInsertionOperations(
  parent: DesignRuntimeNodeDetails,
  nodeId: string,
  start: Point,
  end?: Point,
): DesignOperation[] {
  return designFrameInsertion(parent, nodeId, start, end).operations;
}

/** The names a drawn layer can have in the file. */
export const DESIGN_DRAWN_NAMES = ["Rectangle"] as const;

export function designDrawnMarkup(nodeId: string, style: string, name?: string): string {
  return `<div data-oid="${nodeId}"${name ? ` data-name="${name}"` : ""} style="${style}"></div>`;
}

/** The transaction plus its structured twin: the live runtime paints and later
 * adopts exactly the element this source edit appends, so a drawn child never
 * waits for a document reload. */
export function designFrameInsertion(
  parent: DesignRuntimeNodeDetails,
  nodeId: string,
  start: Point,
  end?: Point,
  /** Its place in the parent's flow, and its name in the file. */
  { place, name }: { place?: { beforeId: string | null; order: number } | null; name?: string } = {},
): {
  operations: DesignOperation[];
  insert: DesignRuntimeNodeInsert;
  parentStyles: Record<string, string> | null;
  /** The new frame's box in the parent's coordinates. */
  bounds: { x: number; y: number; width: number; height: number };
} {
  const local = (point: Point) => designPointInChildCoordinateSpace(parent, point);
  const from = local(start);
  // A click creates the standard size in the parent's own coordinates; a
  // rotated screen-space diagonal must not turn that square into a thin line.
  const to = end ? local(end) : { x: from.x + 100, y: from.y + 100 };
  const x = Math.round(Math.min(from.x, to.x));
  const y = Math.round(Math.min(from.y, to.y));
  const width = Math.max(1, Math.round(Math.max(from.x, to.x)) - x);
  const height = Math.max(1, Math.round(Math.max(from.y, to.y)) - y);
  if (![x, y, width, height].every(Number.isFinite))
    throw new Error("The frame's drawable bounds are invalid.");
  // A slot's frame is the main's to style, so a layer drawn into one
  // joins its flow rather than asking it to be positioned.
  const flow = designComponentSlotOf(parent.oid) !== null || ["flex", "inline-flex", "grid", "inline-grid"].includes(
    parent.styles.display ?? "",
  );
  const operations: DesignOperation[] = [];
  const parentStyles =
    !flow && (!parent.styles.position || parent.styles.position === "static")
      ? { position: "relative" }
      : null;
  if (parentStyles) {
    operations.push({
      operationId: `container:${nodeId}`,
      type: "node.set-styles",
      nodeId: parent.oid,
      styles: parentStyles,
      scope: "auto",
      responsiveContext: "base",
      stateContext: "default",
    });
  }
  // IDs originate in the editor, but keep the fragment boundary safe for callers.
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(nodeId))
    throw new Error("The new frame needs a stable layer id.");
  // check:ui ignore-next -- authored canvas frame color, independent of the editor theme.
  const style = `display:block;position:${flow ? "relative" : "absolute"};${flow ? "" : `left:${x}px;top:${y}px;`}width:${width}px;height:${height}px;box-sizing:border-box;flex-shrink:0;background-color:#ffffff;opacity:1;${flow && place?.order ? `order:${place.order};` : ""}`;
  operations.push({
    operationId: `insert:${nodeId}`,
    type: "node.set-html",
    nodeId: parent.oid,
    mode: "append",
    html: designDrawnMarkup(nodeId, style, name),
  });
  const beforeId = flow ? place?.beforeId ?? null : null;
  if (beforeId) operations.push({ operationId: `place:${nodeId}`, type: "node.move", nodeId, parentId: parent.oid, beforeId });
  return {
    operations,
    insert: { nodeId, parentId: parent.oid, beforeId, tag: "div", style },
    parentStyles,
    bounds: { x, y, width, height },
  };
}

/** The direct children of a layer in a runtime tree. A frame root the tree
 * does not list itself (the document body) owns the tree's top level. */
export function designTreeChildIds(tree: readonly DesignRuntimeTreeNode[], parentId: string, rootId?: string | null): string[] {
  const stack = [...tree];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (node.oid === parentId) return node.children.map(child => child.oid);
    stack.push(...node.children);
  }
  return parentId === rootId ? tree.map(node => node.oid) : [];
}

/** Layers a drawn frame fully encloses become its children, as in Figma, each
 * keeping its place on the canvas. Only free (absolute), untransformed layers
 * of a parent without auto layout qualify; anything else stays where it is. */
export function designDrawnFrameWrapOperations(
  parent: DesignRuntimeNodeDetails,
  nodeId: string,
  bounds: { x: number; y: number; width: number; height: number },
  children: readonly (DesignRuntimeNodeDetails | null)[],
): DesignOperation[] {
  if (designComponentSlotOf(parent.oid) !== null ||
    ["flex", "inline-flex", "grid", "inline-grid"].includes(parent.styles.display ?? "")) return [];
  const operations: DesignOperation[] = [];
  for (const child of children) {
    const layout = child?.layout;
    if (!child || !layout || layout.parentId !== parent.oid || child.oid === nodeId || child.shadow ||
      designComponentPartOf(child.oid) !== null || child.styles.position !== "absolute" ||
      ["transform", "rotate", "scale", "translate"].some(key => (child.styles[key] ?? "none") !== "none") ||
      !Number.isFinite(layout.x) || !Number.isFinite(layout.y)) continue;
    const width = borderSize(child, "x"), height = borderSize(child, "y");
    // A percentage resolves against the containing block, which becomes the
    // drawn frame, and a stretched layer's size comes from the far inset this
    // clears: either keeps its measured size instead.
    const percent = (value: string | undefined) => /%\s*$/.test(value ?? "");
    const stretched = (axis: "x" | "y") => designLayoutConstraint(child, axis) === "stretch";
    const kept = {
      ...(percent(layout.widthValue) || stretched("x") ? { width: cssSize(child, "x", width) } : {}),
      ...(percent(layout.heightValue) || stretched("y") ? { height: cssSize(child, "y", height) } : {}),
      ...(stretched("x") ? { "--zeros-layout-x": null } : {}),
      ...(stretched("y") ? { "--zeros-layout-y": null } : {}),
    };
    if (layout.x < bounds.x || layout.y < bounds.y ||
      layout.x + width > bounds.x + bounds.width || layout.y + height > bounds.y + bounds.height) continue;
    operations.push(
      { type: "node.move", operationId: `wrap-move:${child.oid}`, nodeId: child.oid, parentId: nodeId, beforeId: null },
      { type: "node.set-styles", operationId: `wrap-place:${child.oid}`, nodeId: child.oid, scope: "inline",
        responsiveContext: "base", stateContext: "default",
        styles: { left: `${Math.round(layout.x - bounds.x - (Number.parseFloat(child.styles.marginLeft ?? "") || 0))}px`,
          top: `${Math.round(layout.y - bounds.y - (Number.parseFloat(child.styles.marginTop ?? "") || 0))}px`, right: "auto", bottom: "auto", ...kept } },
    );
  }
  return operations;
}
