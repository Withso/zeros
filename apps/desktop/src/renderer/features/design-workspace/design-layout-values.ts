import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { parseDesignTransform } from "./design-effect-values";
import { designTransformLinear } from "./design-canvas-math";
import {
  parseDesignStyleNumericParts,
  readDesignComputedStyle,
  parseDesignCssDeclarations,
} from "./design-style-values";

export type DesignLayoutAxis = "x" | "y";
/** "scale" keeps a layer's position and size as percentages of its parent. */
export type DesignLayoutConstraint = "start" | "center" | "end" | "stretch" | "scale";
/** Position acts on the selected layer itself; Layout's arrange menu on the
 * selected container's children. Absent means children, as before. */
export type DesignLayoutActionTarget = "children" | "self";
export type DesignLayoutAction =
  | {
      type: "auto-layout";
      flow: "none" | "row" | "column" | "grid";
      /** Shift+A: add auto layout only where there is none yet, in the
       * direction the children already sit; `flow` is the fallback. */
      infer?: boolean;
      /** Free layers bring the spacing they were drawn with, as Shift+A does. */
      drawn?: boolean;
    }
  | {
      type: "sizing";
      axis: DesignLayoutAxis;
      mode: "fixed" | "hug" | "fill" | "relative";
    }
  | { type: "reset"; property: string }
  | { type: "clip" }
  | { type: "center"; target?: DesignLayoutActionTarget }
  /** Out of its parent's auto layout, at the box it occupies now. */
  | { type: "place-freely" }
  /** Back into its parent's auto layout, which places it; its size stays. */
  | { type: "join-auto-layout" }
  /** `bases`: each layer's own rotation when the Mixed scrub began, so a
   * preview followed by its commit turns by the delta once. */
  | { type: "rotate"; delta: number; bases?: Readonly<Record<string, number>> }
  | { type: "rotation"; value: number }
  | { type: "flip"; axis: DesignLayoutAxis }
  | {
      type: "constraint";
      axis: DesignLayoutAxis;
      value: DesignLayoutConstraint;
      /** Present for a pin-line click; true adds to the current edge pin. */
      pin?: boolean;
      target?: DesignLayoutActionTarget;
    }
  | {
      type: "align";
      axis: DesignLayoutAxis;
      value: "start" | "center" | "end";
      target?: DesignLayoutActionTarget;
    }
  | { type: "distribute"; axis: DesignLayoutAxis; target?: DesignLayoutActionTarget }
  | { type: "resize-fit" }
  | { type: "resize-fill" }
  /** With `by`, `value` is an amount from each layer's own position or
   * size (a Mixed field's scrub), measured from `bases` when given: the value
   * each layer had when the scrub began, before its own preview moved it. */
  | { type: "position"; axis: DesignLayoutAxis; value: number; by?: boolean; bases?: Readonly<Record<string, number>> }
  | { type: "size"; axis: DesignLayoutAxis; value: number; by?: boolean; bases?: Readonly<Record<string, number>> };

/** Durable layout edits use the confirmed runtime value as their relative
 * base. Scrub previews retain `bases` so each tick stays relative to its
 * origin without applying the delta twice. */
export function designLayoutActionForConfirmedDetails(
  action: DesignLayoutAction,
): DesignLayoutAction {
  if (
    action.type !== "position" &&
    action.type !== "size" &&
    action.type !== "rotate"
  )
    return action;
  return { ...action, bases: undefined };
}

/** In-field glyphs the inspector kit draws (design-inspector-kit.tsx). */
export type InspectorGlyphName =
  | "opacity"
  | "radius"
  | "corners"
  | "padding-x"
  | "padding-y"
  | "padding-top"
  | "padding-right"
  | "padding-bottom"
  | "padding-left"
  | "gap"
  | "gap-y"
  | "rotation"
  | "line-height"
  | "letter-spacing"
  | "stroke-weight"
  | "radius-tl"
  | "radius-tr"
  | "radius-br"
  | "radius-bl"
  | "font-size"
  | "text-indent"
  | "word-spacing"
  | "font-stretch";

export interface DesignLayoutFieldOptions {
  whole?: boolean;
  compact?: boolean;
  geometry?: boolean;
  linkedProperties?: readonly string[];
  percentage?: boolean;
  /** In-field glyph shown instead of a text label (also the scrub handle). */
  icon?: InspectorGlyphName;
  shortLabel?: string;
  /** One whole row of the style card: the name at the left, which scrubs, and
   * the value in its box at the right. */
  row?: boolean;
  /** Static trailing text for unit-less presentations. */
  suffix?: string;
  placeholder?: string;
  /** Several selected layers differ here: the field reads Mixed and shows no
   * token until a value is typed for all of them. */
  mixed?: boolean;
  /** The text style row owns this value's token; the field shows its value. */
  tokenHidden?: boolean;
  /** Shown but not editable, such as X and Y of a layer auto layout places. */
  disabled?: boolean;
}

const WHOLE_UNITS = new Set(["", "px", "deg", "%"]);

/** Layout shows and writes whole pixels, degrees and percents. Half a rem, a
 * quarter turn or a second and a half are real values and stay. */
export function roundDesignLayoutValue(value: string): string {
  const numeric = parseDesignStyleNumericParts(value);
  return numeric && WHOLE_UNITS.has(numeric.unit) ? `${Math.round(numeric.number) || 0}${numeric.unit}` : value;
}

/** A layer in flow inside a flex or grid parent: the parent's auto layout
 * decides where it sits, so Position locks X and Y and offers Absolute
 * position instead of pins. */
export function designLayoutPlacedByParent(
  details: DesignRuntimeNodeDetails,
): boolean {
  if (!details.layout?.parentId) return false;
  if (positioned(details)) return false;
  return designLayoutMode(details.layout.parentDisplay) !== "none";
}

/** Absolute position for layers of auto layout parents: "on" when every
 * selected layer is out of its parent's flow, "off" when auto layout places
 * them all. Null where any parent has no auto layout to leave. */
export function designLayoutAbsolutePosition(
  selection: readonly DesignRuntimeNodeDetails[],
): "on" | "off" | "mixed" | null {
  if (selection.length === 0) return null;
  let absolute = 0;
  for (const node of selection) {
    if (!node.layout?.parentId || designLayoutMode(node.layout.parentDisplay) === "none") return null;
    if (positioned(node)) absolute += 1;
  }
  return absolute === 0 ? "off" : absolute === selection.length ? "on" : "mixed";
}

function positioned(details: DesignRuntimeNodeDetails): boolean {
  return ["absolute", "fixed"].includes(style(details, "position"));
}

export function designLayoutMode(display: string): "none" | "flex" | "grid" {
  if (display === "flex" || display === "inline-flex") return "flex";
  if (display === "grid" || display === "inline-grid") return "grid";
  return "none";
}

export function designLayoutModeStyles(mode: string): Record<string, string> {
  return { display: mode === "flex" || mode === "grid" ? mode : "block" };
}

const style = (details: DesignRuntimeNodeDetails, property: string) =>
  readDesignComputedStyle(details.styles, property);
const numeric = (details: DesignRuntimeNodeDetails, property: string) =>
  Number.parseFloat(style(details, property)) || 0;
const px = (value: number) => `${Math.round(value) || 0}px`;
/** A length as a percentage of `base`, to two places; a positioned layer's
 * percentages resolve against its containing block's padding box. */
const percentOf = (value: number, base: number) =>
  `${base > 0 ? Math.round((value / base) * 10_000) / 100 || 0 : 0}%`;
const AXES = {
  x: {
    start: "left",
    end: "right",
    size: "width",
    marginStart: "margin-left",
    marginEnd: "margin-right",
    edges: [
      "padding-left",
      "padding-right",
      "border-left-width",
      "border-right-width",
    ],
  },
  y: {
    start: "top",
    end: "bottom",
    size: "height",
    marginStart: "margin-top",
    marginEnd: "margin-bottom",
    edges: [
      "padding-top",
      "padding-bottom",
      "border-top-width",
      "border-bottom-width",
    ],
  },
} as const;

export function borderSize(
  details: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
): number {
  const size = axis === "x" ? "width" : "height";
  return Math.round(details.box?.[size] ?? details.rect[size]);
}

const INTRINSIC_SIZES = ["min-content", "max-content", "fit-content"];

/** The content-driven (Hug) size a layer keeps when it changes parent: a
 * label's own text sizing, or a frame authored to hug its content. Fixed
 * text and pixel sizes are not intrinsic. */
export function designIntrinsicSizing(details: DesignRuntimeNodeDetails): { width?: string; height?: string } {
  const keyword = (value: string | undefined) => value && INTRINSIC_SIZES.includes(value) ? value : undefined;
  return {
    width: details.textSizing?.width ?? keyword(details.layout?.widthValue),
    height: details.textSizing?.height ?? keyword(details.layout?.heightValue),
  };
}

export function cssSize(
  details: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
  size: number,
  /** Never smaller than what is drawn: a label a fraction too narrow breaks
   * onto a second line. */
  exact = false,
): string {
  const edges =
    style(details, "box-sizing") === "border-box"
      ? 0
      : AXES[axis].edges.reduce((sum, edge) => sum + numeric(details, edge), 0);
  const inside = Math.max(0, size - edges);
  return exact ? `${Math.max(0, Math.ceil(inside * 100 - 0.01)) / 100}px` : px(inside);
}

function ownRotation(details: DesignRuntimeNodeDetails): number {
  const value = style(details, "rotate").trim();
  if (!value || value === "none") return 0;
  const match = /^(?:z\s+|0\s+0\s+1\s+)?([-+\d.e]+)(deg|rad|turn|grad)$/i.exec(
    value,
  );
  if (!match) throw new Error("Edit this layer's 3D rotation in CSS.");
  const angle = Number(match[1]);
  const factor =
    { deg: 1, rad: 180 / Math.PI, turn: 360, grad: 0.9 }[
      match[2]!.toLowerCase()
    ] ?? 1;
  return angle * factor;
}

export function designLayoutRotation(
  details: DesignRuntimeNodeDetails,
): number {
  try {
    return (
      Math.round(
        ownRotation(details) +
          parseDesignTransform(style(details, "transform")).rotate,
      ) || 0
    );
  } catch {
    return 0;
  }
}

/** Include independent rotate/scale in the local map used by canvas gestures. */
export function designLayoutTransform(details: DesignRuntimeNodeDetails) {
  const transform = parseDesignTransform(style(details, "transform"));
  if (transform.raw) return transform;
  let angle = 0;
  try {
    angle = (ownRotation(details) * Math.PI) / 180;
  } catch {
    return transform;
  }
  const scales = style(details, "scale").split(/\s+/).map(Number);
  const sx = Number.isFinite(scales[0]) && scales[0] !== 0 ? scales[0]! : 1;
  const sy = Number.isFinite(scales[1]) ? scales[1]! : sx;
  const [a, b, c, d] = designTransformLinear(transform);
  const cos = Math.cos(angle),
    sin = Math.sin(angle);
  return parseDesignTransform(
    `matrix(${[
      cos * sx * a - sin * sy * b,
      sin * sx * a + cos * sy * b,
      cos * sx * c - sin * sy * d,
      sin * sx * c + cos * sy * d,
      transform.x,
      transform.y,
    ]
      .map((value) => (Math.abs(value) < 1e-12 ? 0 : value))
      .join(", ")})`,
  );
}

/** Local painted bounds include a child's own rotation, scale and pivot. An
 * ancestor transform never changes the size of this container's layout box. */
export function designLayoutChildBounds(node: DesignRuntimeNodeDetails) {
  const transform = designLayoutTransform(node);
  const [a, b, c, d] = designTransformLinear(transform);
  const width = borderSize(node, "x"),
    height = borderSize(node, "y");
  const origin = style(node, "transform-origin")
    .split(/\s+/)
    .map(Number.parseFloat);
  const ox = Number.isFinite(origin[0]) ? origin[0]! : width / 2;
  const oy = Number.isFinite(origin[1]) ? origin[1]! : height / 2;
  const points = [
    [0, 0],
    [width, 0],
    [0, height],
    [width, height],
  ].map(([x, y]) => ({
    x: node.layout!.x + ox + a * (x! - ox) + c * (y! - oy) + transform.x,
    y: node.layout!.y + oy + b * (x! - ox) + d * (y! - oy) + transform.y,
  }));
  return {
    left: Math.min(...points.map((p) => p.x)),
    top: Math.min(...points.map((p) => p.y)),
    right: Math.max(...points.map((p) => p.x)),
    bottom: Math.max(...points.map((p) => p.y)),
  };
}

const poseNumber = (value: number) =>
  String(Math.round(value * 100_000_000) / 100_000_000 || 0);

/** The offset an older relocation saved in a layer's transform, beside its
 * box (`matrix(1,0,0,1,x,y)` about the corner), so it read as X 0, Y 0 and
 * carried into a flow as a stray shift. Only a relocation's own pose counts:
 * an authored transform (`translate(...)`, other origins) stays the layer's
 * Transform. Null when there is no such offset. */
function readRelocationMatrix(value: string): { values: [number, number, number, number, number, number] } | null {
  const match = /^matrix\(([^)]+)\)$/i.exec(value.trim());
  if (!match) return null;
  const values = match[1]!.split(",").map((part) => Number(part.trim()));
  if (values.length !== 6 || !values.every(Number.isFinite)) return null;
  return { values: values as [number, number, number, number, number, number] };
}

/** Whether authored inline CSS contains the only relocation form that needs
 * a current runtime measurement before a reset can preserve its placement. */
export function hasLegacyRelocationCandidate(styleText: string | undefined): boolean {
  if (!styleText) return false;
  let declarations: Record<string, string>;
  try {
    declarations = parseDesignCssDeclarations(styleText);
  } catch {
    return false;
  }
  if (declarations["transform-origin"] && !/^0(?:px)?\s+0(?:px)?(?:\s+0(?:px)?)?$/.test(declarations["transform-origin"].trim()))
    return false;
  const matrix = readRelocationMatrix(declarations.transform ?? "");
  if (!matrix) return false;
  const [, , , , x, y] = matrix.values;
  return Math.abs(x) >= 1e-9 || Math.abs(y) >= 1e-9;
}

export function relocationOffset(
  details: DesignRuntimeNodeDetails,
): { x: number; y: number; pose: string } | null {
  if (!/^0(?:px)?\s+0(?:px)?(?:\s+0(?:px)?)?$/.test(style(details, "transform-origin").trim()))
    return null;
  const authored = details.authoredStyles?.transform?.value.trim();
  if (authored && !/^matrix\(/i.test(authored)) return null;
  const matrix = readRelocationMatrix(style(details, "transform"));
  if (!matrix) return null;
  const [a, b, c, d, x, y] = matrix.values;
  if (Math.abs(x) < 1e-9 && Math.abs(y) < 1e-9) return null;
  const near = (value: number, target: number) => Math.abs(value - target) < 1e-9;
  return {
    x,
    y,
    pose:
      near(a, 1) && near(b, 0) && near(c, 0) && near(d, 1)
        ? "none"
        : `matrix(${[a, b, c, d, 0, 0].map(poseNumber).join(",")})`,
  };
}

/** A layer joining a flex or grid flow keeps its rotation, scale and skew but
 * not the offset it was drawn at in a free layout: the flow places it now. */
export function designFlowTransformStyles(
  details: DesignRuntimeNodeDetails,
): Record<string, string> {
  const styles: Record<string, string> = {};
  const offset = relocationOffset(details);
  if (offset) styles.transform = offset.pose;
  const translate = style(details, "translate").trim();
  if (translate && translate !== "none" && !/^0(?:px)?(?:\s+0(?:px)?){0,2}$/.test(translate))
    styles.translate = "none";
  return styles;
}

/** A free layer drawn at an offset, rewritten so its box is where it is
 * drawn: the offset moves into its insets and the transform keeps the pose.
 * Position, alignment and pins then work from what a person sees. */
export function foldTransformOffset(details: DesignRuntimeNodeDetails): {
  details: DesignRuntimeNodeDetails;
  styles: Record<string, string>;
} | null {
  if (!["absolute", "fixed"].includes(style(details, "position"))) return null;
  const offset = relocationOffset(details);
  if (!offset) return null;
  const styles: Record<string, string> = { transform: offset.pose };
  for (const axis of ["x", "y"] as const) {
    const { start, end, marginStart } = AXES[axis];
    const startSet = designInsetIsSet(details, start);
    const endSet = designInsetIsSet(details, end);
    // Both pins move together, so a layer stretched between them keeps its
    // size; either alone moves as the only pin; neither, from where it is.
    if (startSet) styles[start] = px(numeric(details, start) + offset[axis]);
    if (endSet) styles[end] = px(numeric(details, end) - offset[axis]);
    if (!startSet && !endSet)
      styles[start] = px((details.layout?.[axis] ?? 0) - numeric(details, marginStart) + offset[axis]);
  }
  const camel = (property: string) =>
    property.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return {
    details: {
      ...details,
      layout: details.layout
        ? { ...details.layout, x: details.layout.x + offset.x, y: details.layout.y + offset.y }
        : undefined,
      styles: {
        ...details.styles,
        ...Object.fromEntries(Object.entries(styles).map(([property, value]) => [camel(property), value])),
      } as DesignRuntimeNodeDetails["styles"],
    },
    styles,
  };
}

/** Translate a gesture's offsets back to its active responsive pins. */
export function preserveDesignLayoutPins(
  details: DesignRuntimeNodeDetails,
  styles: Record<string, string>,
  subpixel = false,
): Record<string, string> {
  const format = subpixel ? (value: number) => `${Math.round(value * 1_000_000) / 1_000_000 || 0}px` : px;
  const result = { ...styles };
  if (!details.layout || style(details, "position") !== "absolute")
    return result;
  for (const axis of ["x", "y"] as const) {
    // A layer authored with only `right` or `bottom` is pinned there without a
    // marker; an added start inset would squeeze it between the two. The
    // runtime's authored list is what tells a pin from a computed pixel inset.
    const marker = details.authoredStyleProperties
      ? designLayoutConstraint(details, axis)
      : style(details, `--zeros-layout-${axis}`);
    const keys = AXES[axis];
    if (
      !marker ||
      marker === "start" ||
      (!styles[keys.start] && !styles[keys.size])
    )
      continue;
    const parentSize =
      axis === "x" ? details.layout.parentWidth : details.layout.parentHeight;
    const start =
      styles[keys.start] === undefined
        ? numeric(details, keys.start)
        : Number.parseFloat(styles[keys.start]!);
    const measuredSize = subpixel ? (details.box?.[keys.size as "width" | "height"] ?? details.rect[keys.size as "width" | "height"]) : borderSize(details, axis);
    const size =
      styles[keys.size] === undefined
        ? measuredSize
        : measuredSize +
          Number.parseFloat(styles[keys.size]!) -
          numeric(details, keys.size);
    if (!Number.isFinite(start) || !Number.isFinite(size)) continue;
    if (marker === "scale") {
      // A scaled layer keeps percentages: the move lands as a share of the
      // parent so the next parent resize still scales it.
      result[keys.start] = percentOf(start, parentSize);
      if (styles[keys.size] !== undefined)
        result[keys.size] = percentOf(Number.parseFloat(styles[keys.size]!), parentSize);
      continue;
    }
    if (marker === "center") {
      const offset = subpixel ? start - parentSize / 2 : Math.round(start - parentSize / 2);
      result[keys.start] =
        offset === 0
          ? "50%"
          : `calc(50% ${offset < 0 ? "-" : "+"} ${format(Math.abs(offset))})`;
    } else {
      result[keys.end] = format(
        parentSize -
          start -
          numeric(details, keys.marginStart) -
          size -
          numeric(details, keys.marginEnd),
      );
      if (marker === "end") result[keys.start] = "auto";
      else if (marker === "stretch") result[keys.size] = "auto";
    }
  }
  return result;
}

/** Keep parent setup and all selected layers in one undoable style update. */
export function designLayoutActionUpdates(
  details: readonly DesignRuntimeNodeDetails[],
  action: DesignLayoutAction,
): Map<string, Record<string, string | null>> {
  const updates = new Map<string, Record<string, string | null>>();
  for (const node of details) {
    // A mixed selection's ticked layers stay where they are, and its
    // unticked ones stay in the flow.
    if (action.type === "place-freely" && !designLayoutPlacedByParent(node)) continue;
    if (action.type === "join-auto-layout" && designLayoutAbsolutePosition([node]) !== "on") continue;
    if (
      (action.type === "constraint" ||
        action.type === "align" ||
        action.type === "center" ||
        action.type === "place-freely") &&
      node.layout?.parentId &&
      !node.layout.isContainingBlock
    ) {
      updates.set(node.layout.parentId, {
        ...updates.get(node.layout.parentId),
        position: updates.get(node.layout.parentId)?.position ?? "relative",
      });
    }
    updates.set(node.oid, {
      ...updates.get(node.oid),
      ...designLayoutActionStyles(node, action),
    });
  }
  return updates;
}

export function designLayoutFieldValue(
  details: DesignRuntimeNodeDetails,
  property: string,
): string {
  if (property === "left" || property === "top") {
    const axis = property === "left" ? "x" : "y";
    return px(
      (details.layout?.[axis] ?? numeric(details, property)) +
        (relocationOffset(details)?.[axis] ?? 0),
    );
  }
  if (property === "width" || property === "height") {
    return px(borderSize(details, property === "width" ? "x" : "y"));
  }
  if (property === "rotate") return `${designLayoutRotation(details)}deg`;
  return roundDesignLayoutValue(style(details, property));
}

/** What a relative layout step moves from on one layer: its position, size
 * or own rotation as the field reads it. */
export function designLayoutStepBase(details: DesignRuntimeNodeDetails, property: string): number {
  if (property === "rotate") return ownRotation(details);
  if (property === "width" || property === "height") return borderSize(details, property === "width" ? "x" : "y");
  return Number.parseFloat(designLayoutFieldValue(details, property)) || 0;
}

/** Custom properties describe pin intent that computed pixel insets alone
 * cannot recover. The actual resizing is ordinary CSS; no resize script or
 * private sidecar is needed. Only directly authored markers are read. */
export function designLayoutConstraint(
  details: DesignRuntimeNodeDetails,
  axis: DesignLayoutAxis,
): DesignLayoutConstraint {
  const marker = style(details, `--zeros-layout-${axis}`);
  if (["start", "end", "center", "stretch", "scale"].includes(marker))
    return marker as DesignLayoutConstraint;
  const { start, end } = AXES[axis];
  if (!["absolute", "fixed"].includes(style(details, "position")))
    return "start";
  const has = (key: string) => designInsetIsSet(details, key);
  if (has(start) && has(end)) return "stretch";
  return has(end) ? "end" : "start";
}

/** Whether an inset pins the layer. Computed insets of a positioned layer
 * are its used pixels even when authored `auto`; the runtime's authored
 * property list says which sides were actually set. */
function designInsetIsSet(details: DesignRuntimeNodeDetails, key: string): boolean {
  const value = style(details, key);
  return (
    value !== "" &&
    value !== "auto" &&
    (!details.authoredStyleProperties ||
      details.authoredStyleProperties.includes(key))
  );
}

export function designLayoutActionStyles(
  details: DesignRuntimeNodeDetails,
  action: DesignLayoutAction,
): Record<string, string | null> {
  if (
    action.type === "distribute" ||
    action.type === "resize-fit" ||
    action.type === "auto-layout" ||
    action.type === "sizing"
  )
    throw new Error("This action needs the frame's children.");
  if (
    action.type === "position" ||
    action.type === "align" ||
    action.type === "constraint" ||
    action.type === "center" ||
    action.type === "resize-fill" ||
    action.type === "place-freely"
  ) {
    const folded = foldTransformOffset(details);
    if (folded)
      return { ...folded.styles, ...designLayoutActionStyles(folded.details, action) };
  }
  if (action.type === "place-freely") {
    const layout = details.layout;
    if (!layout?.parentId) throw new Error("Select a layer inside a frame.");
    // Both dimensions freeze at their used size, or an intrinsic layer would
    // grow or collapse once its parent stops sizing it. A flow layer drawn at
    // a translate (an older nesting's relocation) is placed where it is drawn,
    // keeping only its rotation, scale and skew.
    const offset = relocationOffset(details);
    return {
      position: "absolute",
      left: px(layout.x - numeric(details, "margin-left") + (offset?.x ?? 0)),
      top: px(layout.y - numeric(details, "margin-top") + (offset?.y ?? 0)),
      right: "auto",
      bottom: "auto",
      width: cssSize(details, "x", borderSize(details, "x")),
      height: cssSize(details, "y", borderSize(details, "y")),
      ...(offset ? { transform: offset.pose } : {}),
      "--zeros-layout-x": "start",
      "--zeros-layout-y": "start",
    };
  }
  if (action.type === "join-auto-layout") {
    const authored = details.authoredStyles;
    const floats = (value: string | undefined) => value === "absolute" || value === "fixed";
    const position = authored?.position;
    const ownOnly = !position || (position.scope === "inline" && !floats(position.replaced?.value));
    // Removing only the layer's own declaration would leave a rule's absolute
    // and offsets. relative overrides it and, unlike static, stays the box
    // the layer's own absolute layers are placed in.
    const inset = (property: "left" | "top" | "right" | "bottom") => {
      const entry = authored?.[property];
      if (ownOnly || !entry) return null;
      const ruled = entry.scope === "inline" ? entry.replaced && entry.replaced.value !== "auto" : entry.value !== "auto";
      return ruled ? "auto" : null;
    };
    return {
      position: ownOnly ? null : "relative",
      left: inset("left"),
      top: inset("top"),
      right: inset("right"),
      bottom: inset("bottom"),
      "--zeros-layout-x": null,
      "--zeros-layout-y": null,
    };
  }
  if (action.type === "resize-fill") {
    if (!details.layout?.parentId)
      throw new Error("Select a frame inside another frame to fill.");
    return {
      position: "absolute",
      left: px(-numeric(details, "margin-left")),
      top: px(-numeric(details, "margin-top")),
      right: px(-numeric(details, "margin-right")),
      bottom: px(-numeric(details, "margin-bottom")),
      width: "auto",
      height: "auto",
      "min-width": "0px",
      "min-height": "0px",
      "max-width": "none",
      "max-height": "none",
      "--zeros-layout-x": "stretch",
      "--zeros-layout-y": "stretch",
    };
  }
  if (
    action.type === "constraint" &&
    action.pin !== undefined &&
    (action.value === "start" || action.value === "end")
  ) {
    const current = designLayoutConstraint(details, action.axis);
    action = {
      ...action,
      value:
        current === "stretch"
          ? action.value === "start"
            ? "end"
            : "start"
          : action.pin && current !== action.value && current !== "center"
            ? "stretch"
            : action.value,
    };
  }
  if (action.type === "reset") {
    const reset: Record<string, string | null> = { [action.property]: null };
    if (action.property === "left" || action.property === "top") {
      const axis = action.property === "left" ? "x" : "y";
      reset[AXES[axis].end] = null;
      reset[`--zeros-layout-${axis}`] = null;
    }
    return reset;
  }
  if (action.type === "clip") {
    const clipped = ["overflow", "overflow-x", "overflow-y"].some((property) =>
      ["hidden", "clip"].includes(style(details, property)),
    );
    const value = clipped ? "visible" : "hidden";
    return { overflow: value, "overflow-x": value, "overflow-y": value };
  }
  if (action.type === "center") {
    const x = designLayoutActionStyles(details, {
      type: "constraint",
      axis: "x",
      value: "center",
    });
    return {
      ...x,
      ...designLayoutActionStyles(
        {
          ...details,
          layout: details.layout
            ? { ...details.layout, isContainingBlock: true }
            : undefined,
          styles: { ...details.styles, ...x } as Record<string, string>,
        },
        { type: "constraint", axis: "y", value: "center" },
      ),
    };
  }
  if (action.type === "rotate" || action.type === "rotation") {
    const rotation =
      action.type === "rotate"
        ? (action.bases?.[details.oid] ?? ownRotation(details)) + action.delta
        : action.value -
          parseDesignTransform(style(details, "transform")).rotate;
    if (!Number.isFinite(rotation)) throw new Error("Enter a finite angle.");
    return { rotate: `${Math.round(rotation) || 0}deg` };
  }
  if (action.type === "flip") {
    const raw = style(details, "scale");
    const values =
      !raw || raw === "none" ? [1, 1] : raw.split(/\s+/).map(Number);
    if (values.some((value) => !Number.isFinite(value)))
      throw new Error("Edit this layer's scale in CSS.");
    const x = values[0] ?? 1;
    const y = values[1] ?? x;
    return {
      scale: [
        action.axis === "x" ? -x : x,
        action.axis === "y" ? -y : y,
        ...values.slice(2),
      ].join(" "),
    };
  }
  const { axis } = action;
  const keys = AXES[axis];
  if (action.type === "size") {
    const target = action.by
      ? Math.max(0, (action.bases?.[details.oid] ?? borderSize(details, axis)) + action.value)
      : action.value;
    if (!Number.isFinite(target) || target < 0)
      throw new Error("Enter a size of zero or more.");
    const result: Record<string, string | null> = {
      [keys.size]: cssSize(details, axis, Math.round(target)),
    };
    if (
      designLayoutMode(details.layout?.parentDisplay ?? "") === "flex" &&
      !["absolute", "fixed"].includes(style(details, "position")) &&
      (details.layout?.parentFlexDirection?.startsWith("column")
        ? "y"
        : "x") === axis
    ) {
      Object.assign(result, {
        "flex-grow": "0",
        "flex-shrink": "0",
        "flex-basis": "auto",
      });
    }
    if (designLayoutConstraint(details, axis) === "stretch") {
      result[keys.end] = "auto";
      result[`--zeros-layout-${axis}`] = "start";
    }
    return result;
  }
  const layout = details.layout;
  const position = style(details, "position");
  if (action.type === "position") {
    const target = action.by
      ? (action.bases?.[details.oid] ?? designLayoutStepBase(details, axis === "x" ? "left" : "top")) + action.value
      : action.value;
    if (!Number.isFinite(target))
      throw new Error("Enter a finite position.");
    const value = Math.round(target);
    const offset =
      (position === "absolute" || position === "fixed") &&
      (!layout || layout.isContainingBlock)
        ? value - numeric(details, keys.marginStart)
        : value - (layout?.[axis] ?? 0) + numeric(details, keys.start);
    return {
      position: position === "static" || !position ? "relative" : position,
      [keys.start]: px(offset),
      [keys.end]: "auto",
      [`--zeros-layout-${axis}`]: "start",
      // A stretch ends here; the layer keeps the size it had rather than
      // shrinking to its content once its far pin is released.
      ...(designLayoutConstraint(details, axis) === "stretch"
        ? { [keys.size]: cssSize(details, axis, borderSize(details, axis)) }
        : {}),
    };
  }
  if (!layout?.parentId) throw new Error("Select a layer inside a frame.");
  const size = borderSize(details, axis);
  const parentSize = axis === "x" ? layout.parentWidth : layout.parentHeight;
  const marginStart = numeric(details, keys.marginStart);
  const marginEnd = numeric(details, keys.marginEnd);
  const start = Math.round(layout[axis]);
  const end = Math.round(parentSize - start - size);
  const result: Record<string, string | null> = {};
  // Leaving flow freezes both dimensions and the other axis before changing
  // one pin. Otherwise an intrinsic child can jump or stretch on conversion.
  if (position !== "absolute" || !layout.isContainingBlock) {
    Object.assign(result, {
      position: "absolute",
      left: px(layout.x - numeric(details, "margin-left")),
      top: px(layout.y - numeric(details, "margin-top")),
      right: "auto",
      bottom: "auto",
      width: cssSize(details, "x", borderSize(details, "x")),
      height: cssSize(details, "y", borderSize(details, "y")),
    });
  }
  result.position = "absolute";
  result[keys.size] = cssSize(details, axis, size);
  result[keys.start] = "auto";
  result[keys.end] = "auto";
  if (action.type === "align") {
    const bounds = designLayoutChildBounds(details);
    const first = axis === "x" ? bounds.left : bounds.top;
    const last = axis === "x" ? bounds.right : bounds.bottom;
    const delta =
      action.value === "start"
        ? -first
        : action.value === "end"
          ? parentSize - last
          : (parentSize - first - last) / 2;
    result[keys.start] = px(layout[axis] + delta - marginStart);
    result[`--zeros-layout-${axis}`] = "start";
    return result;
  }
  result[`--zeros-layout-${axis}`] = action.value;
  if (action.value === "scale") {
    result[keys.start] = percentOf(start - marginStart, parentSize);
    result[keys.size] = percentOf(
      Number.parseFloat(cssSize(details, axis, size)),
      parentSize,
    );
    return result;
  }
  if (action.value === "end") result[keys.end] = px(end - marginEnd);
  else if (action.value === "center") {
    const offset = Math.round(start - parentSize / 2 - marginStart);
    result[keys.start] =
      offset === 0
        ? "50%"
        : `calc(50% ${offset < 0 ? "-" : "+"} ${px(Math.abs(offset))})`;
  } else {
    result[keys.start] = px(start - marginStart);
    if (action.value === "stretch") {
      result[keys.end] = px(end - marginEnd);
      result[keys.size] = "auto";
    }
  }
  return result;
}
