import type { DesignStyleClient } from "./design-workspace-client";
import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import type { NewInlineTextEdit } from "./design-inline-text-editor";
import type { DesignDrawingTool } from "./design-canvas-controls";
import { canInsertDesignFrame, designFrameInsertion } from "./design-frame-insertion";
import { createDesignTextStyle, designNewTextTypography, designTextInsertionPlacement } from "./design-text-editing";
import type { DesignStructure, DesignLayer, DesignLayerPatch, DesignLayers } from "@zeros/protocol/cloud-design";
import { designAutoLayoutUpdates, designInferredAutoLayoutFlow, designRelativeSizeStyles, designSizingStyles } from "./design-auto-layout-values";
import { designLayoutChildUpdates, isDesignLayoutChildAction, type DesignLayoutChildAction } from "./design-layout-children";
import { createDesignLayoutDropResolver, designLayoutDropSourceStyles } from "./design-layout-drag";
import { designLayoutActionUpdates, type DesignLayoutAction } from "./design-layout-values";

export type DesignStyleChanges = Map<string, Record<string, string | null>>;

export function designContainerUpdates(
  parents: readonly DesignRuntimeNodeDetails[],
  children: readonly DesignRuntimeNodeDetails[],
  action: DesignLayoutChildAction | Extract<DesignLayoutAction, { type: "auto-layout" }>,
) {
  return action.type === "auto-layout"
    ? designAutoLayoutUpdates(parents, children,
        action.infer ? designInferredAutoLayoutFlow(children) : action.flow,
        { drawnSpacing: action.infer || action.drawn })
    : designLayoutChildUpdates(parents, children, action);
}

export interface DesignCanvasSelection {
  details: DesignRuntimeNodeDetails;
  children: DesignRuntimeNodeDetails[];
  parent: DesignRuntimeNodeDetails | null;
}

/** Only materialize the inspector's selection and immediate family. The rest
 * of a measured frame shares immutable computed styles on the wire. */
export function measuredDesignSelection(document: DesignLayers, selected: DesignLayer, patch: DesignLayerPatch): DesignCanvasSelection | undefined {
  const { layers, styleTable } = document;
  if (!styleTable || !selected.box || selected.box.styleIndex === undefined) return;
  const index = layers.indexOf(selected);
  if (index === -1) return;
  let parentIndex = index - 1;
  while (parentIndex >= 0 && layers[parentIndex]!.depth >= selected.depth) parentIndex--;
  const read = measuredReader(document, patch);
  const parent = parentIndex >= 0 ? read(layers[parentIndex]!) : undefined;
  const details = read(selected, parent);
  if (!details) return;
  const children = [];
  let count = 0;
  for (let i = index + 1; i < layers.length; i++) {
    const child = layers[i]!;
    if (child.depth <= selected.depth) break;
    if (child.depth !== selected.depth + 1) continue;
    count++;
    const item = read(child, details);
    if (item) children.push(item);
  }
  details.childrenLayout = { count, nodeIds: children.map(child => child.oid), x: "mixed", y: "mixed",
    truncated: count !== children.length || children.length >= 64 };
  return { details, children, parent: parent ?? null };
}

export function measuredStyleClient(selections: DesignCanvasSelection[], stage: (updates: DesignStyleChanges) => Promise<void>): DesignStyleClient {
  const details = selections.map(item => item.details);
  return {
    onCommitStyles: (styles, perNode) => stage(new Map(details.map(({ oid }) => [oid, perNode?.(oid) ?? styles]))),
    onLayoutAction: async action => {
      if (action.type === "auto-layout" || isDesignLayoutChildAction(action)) {
        if (details.some(item => item.childrenLayout?.truncated)) throw new Error("This layout needs measurements for all its children.");
        return stage(designContainerUpdates(details, selections.flatMap(item => item.children), action));
      }
      if (action.type === "sizing") {
        return stage(new Map(selections.map(({ details, parent }) => [details.oid, action.mode === "relative"
          ? designRelativeSizeStyles(details, parent, action.axis)
          : designSizingStyles(details, action.axis, action.mode)])));
      }
      return stage(designLayoutActionUpdates(details, action));
    },
  };
}

function measuredReader({ revision, styleTable }: DesignLayers, patch: DesignLayerPatch) {
  const shared = new Map<number, Record<string, string>>();
  return function read(layer: DesignLayer, parent?: DesignRuntimeNodeDetails): DesignRuntimeNodeDetails | undefined {
    const box = layer.box;
    if (!box || box.styleIndex === undefined) return;
    let row = styleTable?.[box.styleIndex];
    if (!row) return;
    if (box.styleBase !== undefined) {
      const base = styleTable?.[box.styleBase];
      if (!base) return;
      const key = box.styleBase * 2048 + box.styleIndex;
      row = shared.get(key) ?? { ...base, ...row };
      shared.set(key, row);
    }
    const edited = patch.updates?.find(update => update.nodeId === layer.id);
    const styles: Record<string, string> = edited ? { ...row } : row;
    if (edited) for (const [name, value] of Object.entries(edited.styles)) {
      const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      styles[key] = value ?? "";
    }
    const size = (axis: "width" | "height") => {
      const value = edited?.styles[axis];
      if (!value || !/^\d+(?:\.\d+)?px$/.test(value)) return box[axis];
      const edges = styles.boxSizing === "border-box" ? 0 : Math.max(0, box[axis] - (parseFloat(row[axis] ?? "") || box[axis]));
      return parseFloat(value) + edges;
    };
    return {
      oid: layer.id, sourceVersion: revision, name: layer.title, tag: layer.tag,
      text: layer.text ?? null, textEditable: layer.text !== undefined,
      visible: true, selector: layer.tag, breadcrumb: parent ? [parent.name, layer.title] : [layer.title],
      styles, rect: { x: box.x, y: box.y, width: size("width"), height: size("height") },
      layout: parent ? {
        parentId: parent.oid, parentDisplay: parent.styles.display ?? "", parentPosition: parent.styles.position ?? "",
        parentFlexDirection: parent.styles.flexDirection, parentAlignItems: parent.styles.alignItems,
        isContainingBlock: parent.styles.position !== "static",
        parentWidth: parent.rect.width, parentHeight: parent.rect.height,
        x: box.x - parent.rect.x, y: box.y - parent.rect.y,
      } : undefined,
    };
  };
}

export function measuredDesignDrop(document: DesignLayers, nodeId: string, zoom: number) {
  if (!document.styleTable) return;
  const read = measuredReader(document, {});
  const ancestors: (DesignRuntimeNodeDetails | undefined)[] = [];
  const targets: DesignRuntimeNodeDetails[] = [];
  for (const layer of document.layers) {
    ancestors.length = layer.depth;
    const details = read(layer, ancestors.at(-1));
    ancestors.push(details);
    if (details) targets.push(details);
  }
  const node = targets.find(item => item.oid === nodeId);
  if (!node?.layout?.parentId) return;
  const resolve = createDesignLayoutDropResolver(node, targets, { zoom: () => zoom });
  return (point: { x: number; y: number }, origin: { x: number; y: number }) => {
    const drop = resolve(point, origin);
    if (!drop || drop.parentId === node.layout?.parentId) return null;
    const target = targets.find(item => item.oid === drop.parentId);
    if (!target || (drop.styles.position === "absolute" && target.styles.position === "static")) return null;
    const styles = designLayoutDropSourceStyles(node, drop);
    if (node.styles.translate && node.styles.translate !== "none") styles.translate = null;
    return { parentId: drop.parentId, beforeId: drop.beforeId,
      ...(Object.keys(styles).length ? { styles } : {}), rect: target.rect };
  };
}

type Point = { x: number; y: number };

export function measuredDesignInsertion(document: DesignLayers, hit: DesignLayer, tool: DesignDrawingTool, start: Point, end?: Point) {
  const read = measuredReader(document, {});
  const ancestors: DesignLayer[] = [];
  for (const layer of document.layers) {
    ancestors.length = layer.depth;
    ancestors.push(layer);
    if (layer === hit) break;
  }
  for (const layer of ancestors.reverse()) {
    const parent = read(layer);
    if (!parent || !canInsertDesignFrame(parent)) continue;
    const styles = parent.styles;
    const left = parent.rect.x + (parseFloat(styles.borderLeftWidth ?? "") || 0);
    const top = parent.rect.y + (parseFloat(styles.borderTopWidth ?? "") || 0);
    parent.childCoordinateSpace = [1, 0, 0, 1, left, top];
    const id = tool + "-" + crypto.randomUUID();
    const { insert, parentStyles, bounds } = designFrameInsertion(parent, id, start, end);
    const text = tool === "text" ? {
      nodeId: id, x: bounds.x, y: bounds.y,
      ...(end ? { width: bounds.width, height: bounds.height } : {}),
      placement: designTextInsertionPlacement(parent), typography: designNewTextTypography(styles, undefined),
    } : undefined;
    const style = text ? createDesignTextStyle({ ...text, text: "" }) : insert.style;
    const structure: DesignStructure = { kind: "insert", id, style, ...(parentStyles ? { positionParent: true } : {}) };
    return { nodeId: parent.oid, structure, selection: [id], text: text && {
      ...text, id, kind: "new", owner: "frame", status: "editing", initialText: "", sourceVersion: document.revision,
      parentNodeId: parent.oid, parentNeedsPosition: !!parentStyles, inheritedStyles: styles,
      frame: null, previousFrame: null, previousNodeId: null, previousNodeIds: [],
      canvasX: Math.min(start.x, end?.x ?? start.x), canvasY: Math.min(start.y, end?.y ?? start.y),
    } satisfies NewInlineTextEdit };
  }
}
