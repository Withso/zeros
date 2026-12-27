import type {
  DesignRuntimeNodeDetails,
  DesignRuntimeNodeMove,
} from "@zeros/protocol/design-runtime";
import { designComponentSlotOf } from "@zeros/protocol/design-runtime";
import { canInsertDesignFrame } from "./design-frame-insertion";
import { borderSize, cssSize, designFlowTransformStyles, designIntrinsicSizing, designLayoutMode } from "./design-layout-values";
import {
  DESIGN_REPARENT_HYSTERESIS_PIXELS,
  designNodeRelocation,
  designParentDelta,
  designRelocatedBorderStyles,
} from "./design-movement-geometry";
import {
  designRelocationStyles,
  designIntrinsicPlacementStyles,
  type DesignRelocation,
} from "@zeros/protocol/design-relocation";
import {
  designSelectionBox,
  designSelectionBoxCorners,
} from "./design-canvas-math";

interface Point {
  x: number;
  y: number;
}
export interface DesignLayoutDrop extends DesignRuntimeNodeMove {
  relocation?: DesignRelocation;
  styles: Record<string, string | null>;
  indicator?: { x: number; y: number; width: number; height: number };
}

/** Resolve intent against the gesture's frozen geometry. Reflow during a drag
 * must not move hit-test boundaries underneath a stationary pointer. */
export function designLayoutDrop(
  node: DesignRuntimeNodeDetails,
  targets: readonly DesignRuntimeNodeDetails[],
  point: Point,
  origin: Point,
): DesignLayoutDrop | null {
  return createDesignLayoutDropResolver(node, targets)(point, origin);
}

/** The styles a flow drop writes: the preview resets every positional value so
 * an earlier sample's preview cannot linger, but a layer already in flow with
 * no offset, at its slot's rank and grid placement, needs none of them in its
 * source. */
export function designLayoutDropSourceStyles(
  node: DesignRuntimeNodeDetails,
  drop: DesignLayoutDrop,
): Record<string, string | null> {
  if (drop.styles.position !== "relative" || drop.relocation) return drop.styles;
  const computed = node.styles;
  const styles = { ...drop.styles };
  // Layout targets measure only left and top; for a relative layer those
  // resolve any right or bottom offset too, so they decide on their own.
  if (
    ["static", "relative"].includes(computed.position ?? "") &&
    ["left", "top"].every((side) => ["auto", "0px"].includes(computed[side] ?? "")) &&
    ["right", "bottom"].every((side) => ["auto", "0px", "", undefined].includes(computed[side]))
  )
    for (const key of ["position", "left", "top", "right", "bottom"]) delete styles[key];
  if (styles.order !== undefined && styles.order === (computed.order || "0"))
    delete styles.order;
  for (const axis of ["Column", "Row"]) {
    const placement = [
      computed[`grid${axis}Start`] ?? computed[`grid${axis}`]?.split("/")[0],
      computed[`grid${axis}End`] ?? computed[`grid${axis}`]?.split("/")[1] ?? "auto",
    ];
    if (
      styles[`grid-${axis.toLowerCase()}`] === "auto" &&
      placement.every((value) => value?.trim() === "auto")
    )
      delete styles[`grid-${axis.toLowerCase()}`];
  }
  return styles;
}

const inFlow = (child: DesignRuntimeNodeDetails) =>
  child.visible && !["absolute", "fixed"].includes(child.styles.position ?? "");
const inVisualOrder = (children: readonly DesignRuntimeNodeDetails[]) =>
  [...children].sort((a, b) => Number(a.styles.order || 0) - Number(b.styles.order || 0));

/** Where a layer put at `point` goes among a flow parent's children, given in
 * their visual order: beside the nearest one, on the side the point is on. */
export function designFlowPlace(
  parent: DesignRuntimeNodeDetails,
  children: readonly DesignRuntimeNodeDetails[],
  point: Point,
): { nearest: DesignRuntimeNodeDetails; beforeId: string | null; end: boolean; column: boolean } | null {
  const flow = designLayoutMode(parent.styles.display ?? "");
  const column =
    flow === "flex" &&
    (parent.styles.flexDirection ?? "row").startsWith("column");
  const reverse =
    flow === "flex" &&
    (parent.styles.flexDirection ?? "").endsWith("reverse");
  const rtl = parent.styles.direction === "rtl";
  const flipped = reverse !== (!column && rtl);
  const wrapped =
    flow === "grid" || (parent.styles.flexWrap ?? "nowrap") !== "nowrap";
  const center = (child: DesignRuntimeNodeDetails) => ({
    x: child.rect.x + child.rect.width / 2,
    y: child.rect.y + child.rect.height / 2,
  });
  const distance = (child: DesignRuntimeNodeDetails) => {
    const mid = center(child);
    if (!wrapped) return Math.abs(column ? point.y - mid.y : point.x - mid.x);
    const dx = Math.max(
      child.rect.x - point.x,
      0,
      point.x - child.rect.x - child.rect.width,
    );
    const dy = Math.max(
      child.rect.y - point.y,
      0,
      point.y - child.rect.y - child.rect.height,
    );
    return (
      Math.hypot(dx, dy) +
      Math.hypot(point.x - mid.x, point.y - mid.y) / 10000
    );
  };
  let nearest: DesignRuntimeNodeDetails | undefined;
  let nearestDistance = Infinity;
  for (const child of children) {
    const candidateDistance = distance(child);
    if (candidateDistance < nearestDistance) {
      nearest = child;
      nearestDistance = candidateDistance;
    }
  }
  if (!nearest) return null;
  const mid = center(nearest);
  const end = column ? point.y > mid.y : point.x > mid.x;
  return {
    nearest,
    beforeId: end !== flipped
      ? (children[children.indexOf(nearest) + 1]?.oid ?? null)
      : nearest.oid,
    end,
    column,
  };
}

/** Where a drawn layer joins its parent's flow. */
export interface DesignDrawnPlace {
  beforeId: string | null;
  /** The CSS order beside it, when it has one. */
  order: number;
}

/** A layer drawn into a row, column or grid goes where the person points.
 * Null where it keeps the exact place it was drawn at, or goes last. */
export async function designDrawnPlace(
  runtime: { supports?(method: string): boolean; getLayoutTargets(): Promise<readonly DesignRuntimeNodeDetails[]> },
  parent: DesignRuntimeNodeDetails,
  point: Point,
): Promise<DesignDrawnPlace | null> {
  if (designComponentSlotOf(parent.oid) !== null || designLayoutMode(parent.styles.display ?? "") === "none" ||
    !runtime.supports?.("getLayoutTargets")) return null;
  const targets = await runtime.getLayoutTargets().catch(() => []);
  const children = inVisualOrder(targets.filter((target) => target.layout?.parentId === parent.oid && inFlow(target)));
  const place = designFlowPlace(parent, children, point);
  if (!place) return null;
  const orderOf = (child: DesignRuntimeNodeDetails | undefined) => Math.trunc(Number(child?.styles.order)) || 0;
  const order = orderOf(place.nearest), next = children.find(({ oid }) => oid === place.beforeId);
  // The next one seen may stand earlier in the source with an order of its
  // own. Then nothing of this order follows, so the end is the right place.
  return { beforeId: next && orderOf(next) === order ? next.oid : null, order };
}

/** Build ancestry, stacking, and flow order once per gesture. Pointer samples
 * only perform hit testing and a linear nearest-slot search. */
export function createDesignLayoutDropResolver(
  node: DesignRuntimeNodeDetails,
  targets: readonly DesignRuntimeNodeDetails[],
  options?: { zoom: () => number; preserveFreePosition?: boolean; copyOf?: string },
): (point: Point, origin: Point) => DesignLayoutDrop | null {
  // The targets were measured before a copy existed: its original stands there.
  const measuredId = options?.copyOf ?? node.oid;
  const byId = new Map(targets.map((target) => [target.oid, target]));
  const byParent = new Map<string, DesignRuntimeNodeDetails[]>();
  for (const target of targets) {
    const parentId = target.layout?.parentId;
    if (!parentId) continue;
    const siblings = byParent.get(parentId) ?? [];
    siblings.push(target);
    byParent.set(parentId, siblings);
  }
  const flowChildren = new Map(
    [...byParent].map(([id, siblings]) => [
      id,
      inVisualOrder(siblings.filter((child) => child.oid !== node.oid && inFlow(child))),
    ]),
  );
  const contains = (
    target: DesignRuntimeNodeDetails,
    point: Point,
    inset = 0,
  ) => {
    if (target.borderCoordinateSpace === null) return false;
    if (target.borderCoordinateSpace && target.box) {
      const [a, b, c, d, e, f] = target.borderCoordinateSpace;
      const determinant = a * d - b * c;
      if (Math.abs(determinant) < 0.000001) return false;
      const x = (d * (point.x - e) - c * (point.y - f)) / determinant;
      const y = (-b * (point.x - e) + a * (point.y - f)) / determinant;
      const insetX = (inset * Math.hypot(d, c)) / Math.abs(determinant);
      const insetY = (inset * Math.hypot(b, a)) / Math.abs(determinant);
      return (
        x >= insetX &&
        y >= insetY &&
        x <= target.box.width - insetX &&
        y <= target.box.height - insetY
      );
    }
    const rect = target.rect;
    return (
      point.x >= rect.x + inset &&
      point.y >= rect.y + inset &&
      point.x <= rect.x + rect.width - inset &&
      point.y <= rect.y + rect.height - inset
    );
  };
  const below = (target: DesignRuntimeNodeDetails) => {
    const visited = new Set<string>();
    let current: DesignRuntimeNodeDetails | undefined = target;
    while (current && !visited.has(current.oid)) {
      if (current.oid === measuredId) return true;
      visited.add(current.oid);
      current = byId.get(current.layout?.parentId ?? "");
    }
    return false;
  };
  const original = byId.get(node.layout?.parentId ?? "");
  let currentParent = original;
  const parents = targets
    .filter(
      (target) =>
        target.visible &&
        !below(target) &&
        // A free layer placed in another free parent needs it positioned; an
        // auto layout places the layer itself, static or not.
        !(
          node.relocationContext &&
          options?.preserveFreePosition &&
          target !== original &&
          target.tag !== "body" &&
          target.styles.position === "static" &&
          designLayoutMode(target.styles.display ?? "") === "none"
        ) &&
        (canInsertDesignFrame(target) || target.tag === "body"),
    )
    .sort(
      (a, b) =>
        a.rect.width * a.rect.height - b.rect.width * b.rect.height ||
        (a.tag === "body"
          ? 1
          : b.tag === "body"
            ? -1
            : targets.indexOf(b) - targets.indexOf(a)),
    );
  return (point, origin) => {
    const anchor = options
      ? {
          x: origin.x + node.rect.width / 2,
          y: origin.y + node.rect.height / 2,
        }
      : point;
    const hysteresis = options
      ? DESIGN_REPARENT_HYSTERESIS_PIXELS / options.zoom()
      : 0;
    // Crossing a sibling in a flow means insertion. It must not accidentally
    // create a new nesting level just because that sibling is itself a frame.
    const parent =
      original &&
      (!options || node.styles.position !== "absolute") &&
      designLayoutMode(original.styles.display ?? "") !== "none" &&
      contains(original, anchor, -hysteresis)
        ? original
        : parents.find((target) => {
            if (
              node.styles["--zeros-layout-origin-flow"] === "1" &&
              designLayoutMode(target.styles.display ?? "") !== "none"
            )
              return contains(target, point);
            if (
              !contains(
                target,
                anchor,
                target === currentParent ? -hysteresis : hysteresis,
              )
            )
              return false;
            if (!options || target === currentParent) return true;
            return designSelectionBoxCorners(designSelectionBox(node)).every(
              (corner) =>
                contains(target, {
                  x: corner.x + origin.x - node.rect.x,
                  y: corner.y + origin.y - node.rect.y,
                }),
            );
          });
    currentParent = parent;
    if (!parent) return null;
    const sameParent = parent.oid === node.layout?.parentId;
    // A free layer stays free within its own parent. Dragged into another
    // auto layout it joins that flow, as in a design tool.
    const flow =
      sameParent && node.styles.position === "absolute"
        ? "none"
        : designLayoutMode(parent.styles.display ?? "");
    const styles: Record<string, string | null> = {
      position: flow === "none" ? "absolute" : "relative",
      left: "auto",
      top: "auto",
      right: "auto",
      bottom: "auto",
    };
    if (flow !== "none" && node.styles["--zeros-layout-origin-flow"] === "1")
      styles["--zeros-layout-origin-flow"] = null;
    if (
      flow === "none" &&
      !sameParent &&
      original &&
      designLayoutMode(original.styles.display ?? "") !== "none" &&
      node.styles.position !== "absolute"
    )
      styles["--zeros-layout-origin-flow"] = "1";
    if (parent.oid !== node.layout?.parentId)
      Object.assign(styles, {
        width: cssSize(node, "x", borderSize(node, "x")),
        height: cssSize(node, "y", borderSize(node, "y")),
        ...designIntrinsicPlacementStyles(designIntrinsicSizing(node)),
        "flex-grow": "0",
        "flex-shrink": "0",
        "flex-basis": "auto",
        "align-self": "auto",
        "justify-self": "auto",
      });
    if (flow === "none") {
      const margin = {
        x: parseFloat(node.styles.marginLeft ?? "0") || 0,
        y: parseFloat(node.styles.marginTop ?? "0") || 0,
      };
      const delta = { x: origin.x - node.rect.x, y: origin.y - node.rect.y };
      const [a, b, c, d, e, f] = parent.childCoordinateSpace ?? [
        1,
        0,
        0,
        1,
        parent.rect.x,
        parent.rect.y,
      ];
      const determinant = a * d - b * c;
      if (Math.abs(determinant) < 0.000001) return null;
      styles.left = `${Math.round((d * (origin.x - e) - c * (origin.y - f)) / determinant - (parseFloat(node.styles.marginLeft ?? "0") || 0))}px`;
      styles.top = `${Math.round((-b * (origin.x - e) + a * (origin.y - f)) / determinant - (parseFloat(node.styles.marginTop ?? "0") || 0))}px`;
      if (
        node.borderCoordinateSpace === null ||
        node.parentCoordinateSpace === null
      )
        throw new Error(
          "This layer has unsupported or non-invertible coordinates and cannot be moved safely.",
        );
      if (sameParent && node.parentCoordinateSpace && node.layout) {
        const local = designParentDelta(node.parentCoordinateSpace, delta);
        const left = parseFloat(node.styles.left ?? "");
        const top = parseFloat(node.styles.top ?? "");
        // A zoomed pointer travels in fractions of a pixel; the layer lands on
        // whole ones, like a frame.
        styles.left = `${Math.round((Number.isFinite(left) ? left : node.layout.x - margin.x) + local.x)}px`;
        styles.top = `${Math.round((Number.isFinite(top) ? top : node.layout.y - margin.y) + local.y)}px`;
      } else if (node.borderCoordinateSpace && parent.childCoordinateSpace) {
        Object.assign(
          styles,
          designRelocatedBorderStyles({
            border: node.borderCoordinateSpace,
            parent: parent.childCoordinateSpace,
            delta,
            margin,
            snapToPixels: true,
          }),
        );
      }
      const siblings = byParent.get(parent.oid) ?? [];
      const beforeId = sameParent
        ? (siblings[siblings.findIndex((target) => target.oid === measuredId) + 1]
            ?.oid ?? null)
        : null;
      if (!sameParent && node.relocationContext) {
        if (!parent.childCoordinateSpace)
          throw new Error(
            "The destination's editable coordinates are unavailable.",
          );
        // The parent is not measured while dragging; the preview carries
        // every inherited value, and the release keeps only what the
        // measured drop parent would not give the layer.
        const relocation = designNodeRelocation(
          node,
          origin,
          parent.childCoordinateSpace,
          null,
        );
        return {
          nodeId: node.oid,
          parentId: parent.oid,
          beforeId,
          relocation,
          styles: designRelocationStyles(relocation, styles),
        };
      }
      return { nodeId: node.oid, parentId: parent.oid, beforeId, styles };
    }
    // A free layer joining this flow drops the offset it was drawn at.
    if (["absolute", "fixed"].includes(node.styles.position ?? ""))
      Object.assign(styles, designFlowTransformStyles(node));
    const children = flowChildren.get(parent.oid) ?? [];
    const place = designFlowPlace(parent, children, point);
    const beforeId = place?.beforeId ?? null;
    let indicator: DesignLayoutDrop["indicator"];
    if (place) {
      const { nearest, end, column } = place;
      const rect = nearest.rect;
      indicator = column
        ? {
            x: rect.x,
            y: rect.y + (end ? rect.height : 0),
            width: rect.width,
            height: 0,
          }
        : {
            x: rect.x + (end ? rect.width : 0),
            y: rect.y,
            width: 0,
            height: rect.height,
          };
      // CSS order still participates in the cascade. Match the destination rank
      // so DOM insertion is effective without rewriting unrelated siblings.
      styles.order = nearest.styles.order || "0";
    }
    if (flow === "grid") {
      for (const axis of ["Column", "Row"]) {
        const start = node.styles[`grid${axis}Start`] ?? "";
        const end = node.styles[`grid${axis}End`] ?? "";
        const span = /span\s+([1-9]\d*)/.exec(`${start} ${end}`)?.[1];
        const explicit = Number(end) - Number(start);
        styles[`grid-${axis.toLowerCase()}`] = span
          ? `span ${span}`
          : Number.isInteger(explicit) && explicit > 1
            ? `span ${explicit}`
            : "auto";
      }
    }
    return {
      nodeId: node.oid,
      parentId: parent.oid,
      beforeId,
      styles,
      indicator,
    };
  };
}
