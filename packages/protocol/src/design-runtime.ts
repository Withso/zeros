// ──────────────────────────────────────────────────────────
// Design iframe runtime protocol
// ──────────────────────────────────────────────────────────
//
// Design frames execute in an opaque sandbox. This file is the one shared
// contract between the engine that injects the runtime and the renderer that
// speaks to it. Authored design files remain HTML/CSS-only: the script below is
// app-owned, nonce-gated, and removed from every screenshot clone.

import { DESIGN_RELOCATION_INHERITED_PROPERTIES, DESIGN_RELOCATION_MAX_INHERITED_STYLES, type DesignRuntimeRelocationContext } from "./design-relocation";
import { DESIGN_RUNTIME_STYLE_PROPERTIES } from "./design-style-properties";
import { DESIGN_STILL_TIMELINES_SOURCE } from "./design-capture";

export const DESIGN_RUNTIME_PROTOCOL = "zeros-design-runtime";
export const DESIGN_RUNTIME_VERSION = 2;
/** Mirrors design-core's document-scoped style/append target. Never emitted as
 * a data-oid: the HTML body is document plumbing, not an authored layer. */
export const DESIGN_RUNTIME_DOCUMENT_BODY_ID = "::zeros-document-body";
/** Shared renderer/engine bound for one additive design selection. */
export const DESIGN_SELECTION_NODE_LIMIT = 32;
export const DESIGN_HISTORY_ENTRY_LIMIT = 100;
export const DESIGN_RUNTIME_AUDIT_WARNING_LIMIT = 128;
export const DESIGN_RUNTIME_TREE_NODE_LIMIT = 20000;
export const DESIGN_RUNTIME_TREE_DEPTH_LIMIT = 64;
/** Reserve one operation for the container in a 256-operation transaction. */
export const DESIGN_LAYOUT_CHILD_LIMIT = 255;
/** Computed snapshots mirror a fixed, app-owned style catalog. Leave bounded
 * headroom for new editor fields without invalidating otherwise-valid ready
 * events whenever that catalog crosses an arbitrary power-of-two boundary. */
const DESIGN_RUNTIME_STYLE_SNAPSHOT_LIMIT = 256;

export type DesignRuntimeErrorCode =
  | "BAD_REQUEST"
  | "SOURCE_VERSION_MISMATCH"
  | "METHOD_NOT_SUPPORTED"
  | "NODE_NOT_FOUND"
  | "CANCELLED"
  | "INTERNAL_ERROR";

export interface DesignRuntimeError {
  code: DesignRuntimeErrorCode;
  message: string;
  retryable: boolean;
}

export interface DesignRuntimeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesignRuntimeTreeNode {
  oid: string;
  tag: string;
  name: string;
  /** Explicit authored data-name, distinct from the inferred fallback name.
   * Optional so trees from older runtimes remain readable. */
  layerName?: string;
  text: string | null;
  visible: boolean;
  /** Lean computed layout identity used by Layers icons. Optional for runtime
   * compatibility with snapshots produced before this metadata existed. */
  display?: string;
  flexDirection?: string;
  /** An absolute or fixed layer whose parent has auto layout (flex or grid):
   * taken out of that flow. Omitted otherwise and by older runtimes. */
  absolute?: true;
  /** Present on layers rendered inside an open shadow root (for example a
   * declarative `<template shadowrootmode>`); omitted for ordinary layers. */
  shadow?: true;
  children: DesignRuntimeTreeNode[];
}

export interface DesignRuntimeTextSizing {
  /** The authored/computed inline sizing behavior, before CSSOM resolves it
   * into the current pixel width. */
  width: "fixed" | "auto" | "min-content" | "max-content" | "fit-content";
  /** Whether content can change the element's block size. */
  height: "fixed" | "auto";
  /** Content-box room supplied by the current containing block. */
  availableWidth: number;
}

export type DesignRuntimeHitMode =
  | "top-level"
  | "deepest"
  | "preserve"
  | "descend";

/** Geometry that survives a CSS transform chain. `rect` is the painted
 * axis-aligned bounding box, which stops describing the element the moment
 * anything on or above it rotates: a rotated square reports a larger upright
 * rectangle. This box keeps the element's own unrotated border box, the
 * accumulated rotation and scale that place it on screen, and the pivot that
 * future rotations turn about, so an editor can draw and manipulate the shape
 * the user actually sees.
 *
 * Chains built from translation, z-rotation, and nonzero scale are exact.
 * Mirroring reports an equivalent positively oriented border box.
 * Skew and 3D transforms report `rotation: 0` with the
 * axis-aligned `rect` position, because no rotated rectangle describes them.
 */
export interface DesignRuntimeNodeBox {
  /** Frame-space position of the border box's top-left corner after the whole
   * transform chain places it — the image of the box's own origin, not the
   * bounding box's corner. */
  x: number;
  y: number;
  /** Untransformed border-box size in layout pixels. */
  width: number;
  height: number;
  /** Accumulated rotation in CSS degrees, normalized to (-180, 180]. */
  rotation: number;
  /** Accumulated axis scale; both are 1 unless the chain scales this element. */
  scaleX: number;
  scaleY: number;
  /** `transform-origin` as a fraction of the border box (0.5 is the center).
   * Values outside 0–1 are legitimate: an origin may sit outside the box. */
  originX: number;
  originY: number;
}

/** Untransformed border-box position in the immediate parent's padding box.
 * Optional on older runtimes. Read with the inspector snapshot, never by the
 * host's pointer handlers. */
export interface DesignRuntimeNodeLayout {
  x: number;
  y: number;
  parentId: string | null;
  parentWidth: number;
  parentHeight: number;
  parentDisplay: string;
  parentPosition: string;
  /** Inspector-only context. Optional for compatibility with older runtimes. */
  parentFlexDirection?: string;
  parentAlignItems?: string;
  parentJustifyItems?: string;
  /** Computed CSS before used-value resolution turns intrinsic sizes into px. */
  widthValue?: string;
  heightValue?: string;
  isContainingBlock: boolean;
  /** For `position: fixed`: the parent, a further ancestor, or the viewport
   * positions the box. Omitted by older runtimes and for other positions. */
  fixedContainingBlock?: "parent" | "ancestor" | "viewport";
  /** What a percentage length resolves against, in px; omitted where it
   * cannot be known (a grid area, a fixed layer) and by older runtimes. A
   * layer in flow reports width only. */
  percentBasis?: { width: number; height?: number };
}

export interface DesignRuntimeChildrenLayout {
  /** All direct authored children, including hidden layers. */
  count: number;
  /** Visible HTML children with a layout box. Never includes grandchildren. */
  nodeIds: string[];
  x: "start" | "center" | "end" | "stretch" | "mixed";
  y: "start" | "center" | "end" | "stretch" | "mixed";
  truncated: boolean;
}

export interface DesignRuntimeNodeDetails {
  sourceVersion: string;
  oid: string;
  selectionWrapper?: true;
  tag: string;
  name: string;
  text: string | null;
  /** True only when replacing this node's text cannot discard child layers. */
  textEditable?: boolean;
  /** Intrinsic sizing survives the iframe-to-host editing handoff. Older
   * runtimes omit this and the editor safely falls back to fixed geometry. */
  textSizing?: DesignRuntimeTextSizing;
  selector: string;
  visible: boolean;
  breadcrumb: string[];
  rect: DesignRuntimeRect;
  /** Transform-aware geometry. Omitted by older runtimes; the editor then
   * falls back to the axis-aligned `rect`. */
  box?: DesignRuntimeNodeBox;
  layout?: DesignRuntimeNodeLayout;
  /** A bounded aggregate for container controls; omitted by older runtimes. */
  childrenLayout?: DesignRuntimeChildrenLayout;
  /** Affine map from the children's padding-box coordinates to frame space.
   * Includes ancestor transforms, reflections, borders, and container scroll. */
  childCoordinateSpace?: [number, number, number, number, number, number];
  borderCoordinateSpace?: DesignRuntimeCoordinateSpace | null;
  parentCoordinateSpace?: DesignRuntimeCoordinateSpace | null;
  relocationContext?: DesignRuntimeRelocationContext;
  styles: Record<string, string>;
  /** Computed-style keys with a direct active declaration on this element.
   * Omitted by older runtimes; inspector chrome treats omission as unknown. */
  authoredStyleProperties?: string[];
  /** The cascade's winning declaration for each authored property, as written
   * (`var(--primary-button-bg)`), where it comes from, and the tokens it reads.
   * Omitted by older runtimes and for any property whose winner is ambiguous
   * (for example a shorthand partly overridden by a longhand); the inspector
   * then shows the computed value, as before. */
  authoredStyles?: Record<string, DesignRuntimeAuthoredStyle>;
  /** Present when the node renders inside an open shadow root. */
  shadow?: true;
  /** The element's authored class attribute, bounded; omitted when absent and
   * by older runtimes. */
  classes?: string;
  /** Authored properties every declaration of which reaches this element only
   * through universal or type selectors (resets, imported preflight). */
  baseStyleProperties?: string[];
  /** The frame root's computed font size in px, for rem conversion. Omitted by
   * older runtimes. */
  rootFontSize?: number;
  /** The states the layer's own rules give it and it can be in, in menu
   * order; omitted when none. */
  states?: DesignRuntimeNodeState[];
  /** Present only on details read while that state is held: its values are
   * the state's, never the layer's Default. */
  heldState?: DesignRuntimeNodeState;
  /** Why a layer does not show: `self` when it is hidden itself, `ancestor`
   * when a layer around it is. Omitted when it shows. */
  hiddenBy?: "self" | "ancestor";
}

/** A value a layer sets on itself (its style attribute or a rule written for
 * it) over one a class, a component or another rule gave it. */
export interface DesignRuntimeFrameChange {
  /** The property as the layer declares it, which can be a shorthand. */
  property: string;
  value: string;
  replaced: DesignRuntimeStyleOrigin & {
    value: string;
    selector?: string;
    subjectClasses?: string[];
  };
}

/** Every layer in the frame with changes made by hand, from one bounded
 * pass over the layers that carry a style attribute or a rule of their own. */
export interface DesignRuntimeFrameChanges {
  sourceVersion: string;
  /** Layers looked at; at most DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.layers. */
  examined: number;
  /** More layers carried their own styles than were looked at. */
  truncated: boolean;
  layers: { oid: string; name: string; changes: DesignRuntimeFrameChange[] }[];
  /** Where each asked-about value comes from now: the layer itself or not,
   * and its winning value (null when nothing sets it). */
  follow?: { oid: string; property: string; own: boolean; value: string | null }[];
}

/** budgetMs: the layer pass stops once it has spent this long (one task in
 * the frame's document) and reports `truncated`; followed values are still
 * answered. */
export const DESIGN_RUNTIME_FRAME_CHANGE_LIMITS = { layers: 200, changes: 32, follow: 64, value: 256, budgetMs: 12 } as const;

function isFrameChangeValue(value: unknown): value is string {
  return typeof value === "string" && value.length <= DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.value;
}

/** A preview of component option values: custom properties the runtime sets
 * in a style it owns, over the frame's generated values, until it is cleared
 * or the document is replaced by the commit's own generation. */
export const DESIGN_RUNTIME_COMPONENT_PREVIEW_LIMITS = { properties: 256, value: 512 } as const;

export interface DesignRuntimeComponentOptionsPreview {
  sourceVersion: string;
  /** Properties set; 0 after a clear. */
  applied: number;
}

/** A component instance's inner part, addressed through its host layer.
 * Parts carry no data-oid, so the id lives in the reserved "::" namespace
 * (like the document body's) and no authored layer can share it; a write
 * that reaches the engine with one finds no layer. Both halves are
 * percent-encoded, so neither can contain the separator. */
export const DESIGN_COMPONENT_PART_PREFIX = "::zeros-part:";

export function designComponentPartNodeId(host: string, part: string): string {
  return `${DESIGN_COMPONENT_PART_PREFIX}${encodeURIComponent(host)}:${encodeURIComponent(part)}`;
}

/** The host and part a part id names; null for any other id. */
export function designComponentPartOf(nodeId: string): { host: string; part: string } | null {
  if (!nodeId.startsWith(DESIGN_COMPONENT_PART_PREFIX)) return null;
  const rest = nodeId.slice(DESIGN_COMPONENT_PART_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0 || split === rest.length - 1 || rest.indexOf(":", split + 1) >= 0) return null;
  try {
    return { host: decodeURIComponent(rest.slice(0, split)), part: decodeURIComponent(rest.slice(split + 1)) };
  } catch {
    return null;
  }
}

/** A slot of a component instance: a frame its main marks with
 * data-zd-slot="<name>", which the instance fills with its own layers
 * (slot="<name>"). Addressed through its host layer as a part is; an empty
 * name is the default slot (the main's bare <slot>), which the host itself
 * stands for. A layer moved or drawn into one lands in the host, with its
 * slot attribute set. */
export const DESIGN_COMPONENT_SLOT_PREFIX = "::zeros-slot:";

export function designComponentSlotNodeId(host: string, name: string): string {
  return `${DESIGN_COMPONENT_SLOT_PREFIX}${encodeURIComponent(host)}:${encodeURIComponent(name)}`;
}

/** The host and slot name a slot id names; null for any other id. */
export function designComponentSlotOf(nodeId: string): { host: string; name: string } | null {
  if (!nodeId.startsWith(DESIGN_COMPONENT_SLOT_PREFIX)) return null;
  const rest = nodeId.slice(DESIGN_COMPONENT_SLOT_PREFIX.length);
  const split = rest.indexOf(":");
  if (split <= 0 || rest.indexOf(":", split + 1) >= 0) return null;
  try {
    return { host: decodeURIComponent(rest.slice(0, split)), name: decodeURIComponent(rest.slice(split + 1)) };
  } catch {
    return null;
  }
}

/** A host oid an instance preview may name: the same strict form inserted
 * layers use, so it can sit in a selector with nothing to escape. */
export const DESIGN_RUNTIME_INSTANCE_TARGET = /^[A-Za-z0-9_-]{1,128}$/;

export function isDesignRuntimeComponentOptionsPreview(value: unknown): value is DesignRuntimeComponentOptionsPreview {
  return isRecord(value) && typeof value.sourceVersion === "string" && /^[a-f0-9]{24}$/.test(value.sourceVersion) &&
    Number.isInteger(value.applied) && (value.applied as number) >= 0 && (value.applied as number) <= DESIGN_RUNTIME_COMPONENT_PREVIEW_LIMITS.properties;
}

export function isDesignRuntimeFrameChanges(value: unknown): value is DesignRuntimeFrameChanges {
  if (!isRecord(value) || !isSourceVersion(value.sourceVersion) || !Array.isArray(value.layers)) return false;
  if (typeof value.examined !== "number" || !Number.isInteger(value.examined) || value.examined < 0 ||
    value.examined > DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.layers || typeof value.truncated !== "boolean") return false;
  if (value.layers.length > DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.layers) return false;
  const layersValid = value.layers.every((layer) =>
    isRecord(layer) && typeof layer.oid === "string" && typeof layer.name === "string" && Array.isArray(layer.changes) &&
    layer.changes.length <= DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.changes &&
    layer.changes.every((change) =>
      isRecord(change) && typeof change.property === "string" && change.property.length <= 64 && isFrameChangeValue(change.value) &&
      isRecord(change.replaced) && isFrameChangeValue(change.replaced.value) && isRuntimeStyleOrigin(change.replaced, true) &&
      (change.replaced.selector === undefined || (typeof change.replaced.selector === "string" && change.replaced.selector.length <= 256)) &&
      (change.replaced.subjectClasses === undefined ||
        (Array.isArray(change.replaced.subjectClasses) && change.replaced.subjectClasses.every((name) => typeof name === "string")))));
  if (!layersValid) return false;
  return value.follow === undefined || (Array.isArray(value.follow) && value.follow.length <= DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.follow &&
    value.follow.every((entry) => isRecord(entry) && typeof entry.oid === "string" && typeof entry.property === "string" &&
      typeof entry.own === "boolean" && (entry.value === null || isFrameChangeValue(entry.value))));
}

export const DESIGN_RUNTIME_NODE_STATES = ["hover", "focus", "focus-visible", "active", "disabled"] as const;
export type DesignRuntimeNodeState = (typeof DESIGN_RUNTIME_NODE_STATES)[number];

export function isDesignRuntimeNodeState(value: unknown): value is DesignRuntimeNodeState {
  return typeof value === "string" && (DESIGN_RUNTIME_NODE_STATES as readonly string[]).includes(value);
}

/** Where a winning declaration lives in the rendered frame document. */
export interface DesignRuntimeStyleOrigin {
  /** `source`: an imported style source; `linked`: a Design stylesheet the
   * frame links (tokens.css, a page stylesheet); `frame`: the frame's own
   * `<style>`; `inline`: the element's `style` attribute. */
  origin: "source" | "linked" | "frame" | "inline";
  /** Imported style source id, for `source`. */
  sourceId?: string;
  /** Design-root-relative stylesheet, for `linked`. */
  file?: string;
  /** The Design component (`components/<name>.html`) whose styles hold the
   * declaration; its rules otherwise read as `frame`. */
  component?: string;
}

/** A custom property a winning value reads, with its resolved value and the
 * winning declaration on the nearest element that sets it. */
export interface DesignRuntimeStyleToken extends Partial<DesignRuntimeStyleOrigin> {
  name: string;
  value: string;
}

export interface DesignRuntimeAuthoredStyle extends DesignRuntimeStyleOrigin {
  value: string;
  important?: boolean;
  tokens?: DesignRuntimeStyleToken[];
  /** The winning rule's selector as written, bounded; absent for inline and
   * nested winners and from older runtimes. */
  selector?: string;
  /** `inline`: the style attribute. `element`: the matching selector names
   * this element by class, id or attribute. `base`: a universal or type
   * selector, such as a reset or imported preflight. */
  scope?: "inline" | "element" | "base";
  /** The element's own classes the winning selector names in its subject
   * (`.btn.btn--primary` → btn, btn--primary). */
  subjectClasses?: string[];
  /** Only on a declaration this layer owns (its style attribute, or a rule
   * whose selector is exactly its `[data-oid]`) that beat another one: the
   * property name as written there, which can be a wider shorthand. */
  declared?: string;
  /** What this layer's own declaration replaced: the best declaration among
   * the others, such as its class's. */
  replaced?: DesignRuntimeReplacedStyle;
  /** The winning value under each other theme, when a theme-scoped rule makes
   * the declaration itself differ (a token handles themes by itself). */
  themeValues?: Record<string, string>;
  /** A rule written for this layer that sits inside @media, @supports or
   * @layer: not the layer's own change, which the editor could remove. */
  conditional?: true;
  /** The held state whose rule wins, on held details only. */
  state?: DesignRuntimeNodeState;
}

export interface DesignRuntimeReplacedStyle extends DesignRuntimeStyleOrigin {
  value: string;
  important?: boolean;
  selector?: string;
  scope?: "element" | "base";
  subjectClasses?: string[];
  tokens?: { name: string; value: string }[];
  /** Other elements in this frame the same rule matches, bounded. */
  others?: number;
}

export const DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS = {
  properties: 128,
  value: 1024,
  tokensPerValue: 8,
  tokenValue: 256,
  subjectClasses: 16,
  className: 128,
  component: 64,
  themes: 8,
  others: 9999,
} as const;

const STYLE_ORIGINS = new Set(["source", "linked", "frame", "inline"]);

function isRuntimeStyleOrigin(
  value: Record<string, unknown>,
  required: boolean,
): boolean {
  if (value.origin === undefined) return !required;
  return (
    typeof value.origin === "string" &&
    STYLE_ORIGINS.has(value.origin) &&
    (value.sourceId === undefined ||
      (typeof value.sourceId === "string" && value.sourceId.length <= 64)) &&
    (value.file === undefined ||
      (typeof value.file === "string" && value.file.length <= 256)) &&
    (value.component === undefined ||
      (typeof value.component === "string" &&
        value.component.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.component))
  );
}

function isRuntimeSubjectClasses(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.subjectClasses &&
      value.every(
        (name) =>
          typeof name === "string" &&
          name.length > 0 &&
          name.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.className,
      ))
  );
}

function isRuntimeStyleTokens(value: unknown, origins: boolean): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.tokensPerValue &&
      value.every(
        (token) =>
          isRecord(token) &&
          typeof token.name === "string" &&
          /^--[A-Za-z0-9_-]{1,126}$/.test(token.name) &&
          typeof token.value === "string" &&
          token.value.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.tokenValue &&
          (!origins || isRuntimeStyleOrigin(token, false)),
      ))
  );
}

function isRuntimeReplacedStyle(value: unknown): boolean {
  if (value === undefined) return true;
  return (
    isRecord(value) &&
    typeof value.value === "string" &&
    value.value.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value &&
    (value.important === undefined || typeof value.important === "boolean") &&
    (value.selector === undefined ||
      (typeof value.selector === "string" && value.selector.length <= 256)) &&
    (value.scope === undefined || value.scope === "element" || value.scope === "base") &&
    (value.others === undefined ||
      (Number.isInteger(value.others) &&
        (value.others as number) >= 0 &&
        (value.others as number) <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.others)) &&
    isRuntimeSubjectClasses(value.subjectClasses) &&
    isRuntimeStyleTokens(value.tokens, false) &&
    isRuntimeStyleOrigin(value, true)
  );
}

function isRuntimeThemeValues(value: unknown): boolean {
  if (value === undefined) return true;
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  return (
    entries.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.themes &&
    entries.every(
      ([theme, themed]) =>
        /^[a-z][a-z0-9_-]{0,63}$/.test(theme) &&
        typeof themed === "string" &&
        themed.length <= DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value,
    )
  );
}

/** Validate `DesignRuntimeNodeDetails.authoredStyles` at a trust boundary. */
export function isDesignRuntimeAuthoredStyles(
  value: unknown,
): value is Record<string, DesignRuntimeAuthoredStyle> {
  return isRuntimeAuthoredStyles(value);
}

/** A declared property name as the runtime reports it: a custom property
 * or a lowercase CSS property, as its declarationProperties keeps them. */
function isRuntimeAuthoredPropertyName(value: unknown): boolean {
  return typeof value === "string" && value.length <= 64 && /^(?:--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(value);
}

function isRuntimeAuthoredStyles(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.properties)
    return false;
  return entries.every(([property, style]) => {
    if (
      !isRuntimeAuthoredPropertyName(property) ||
      !isRecord(style) ||
      typeof style.value !== "string" ||
      style.value.length > DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value ||
      (style.important !== undefined && typeof style.important !== "boolean") ||
      (style.selector !== undefined &&
        (typeof style.selector !== "string" || style.selector.length > 256)) ||
      (style.scope !== undefined &&
        style.scope !== "inline" && style.scope !== "element" && style.scope !== "base") ||
      (style.declared !== undefined && !isRuntimeAuthoredPropertyName(style.declared)) ||
      !isRuntimeStyleOrigin(style, true)
    )
      return false;
    return (
      isRuntimeStyleTokens(style.tokens, true) &&
      isRuntimeSubjectClasses(style.subjectClasses) &&
      isRuntimeReplacedStyle(style.replaced) &&
      isRuntimeThemeValues(style.themeValues) &&
      (style.conditional === undefined || style.conditional === true) &&
      (style.state === undefined || isDesignRuntimeNodeState(style.state))
    );
  });
}

/** Direct children a gesture measures alongside their container. */
export interface DesignRuntimeChildGeometry {
  oid: string;
  rect: DesignRuntimeRect;
  /** Untransformed border box in the container's padding-box coordinates.
   * Sent only while the container is turned or scaled, where the frame-space
   * `rect` is a bounding box rather than the child's own box. */
  local?: DesignRuntimeRect;
  /** `visibility: hidden` keeps an item's layout slot without painting it; it
   * still separates its neighbors, so it stays in the geometry. */
  hidden?: boolean;
  /** Same layer name the tree and details report, so an affordance drawn
   * between two children can still say which two. */
  name: string;
  /** Keyed exactly like `DesignRuntimeNodeDetails.styles`, so a paint helper
   * reads a child the same way whichever call produced it. */
  styles: Record<string, string>;
}

/** The narrow geometry one frame of direct manipulation needs.
 *
 * `getNodeDetails` and `previewStyles` answer with the element's whole computed
 * style catalog plus its authored-property provenance and text — the right
 * payload for an inspector, and the wrong one for a pointer. A drag repaints one
 * outline, four padding hatches, and the gap handles; asking for everything else
 * sixty times a second is what makes the element trail the overlay that
 * describes it. This carries exactly what those paints read, measured in the
 * same task the styles were applied in, so there is no animation frame between
 * the write and the answer. */
export interface DesignRuntimeNodeGeometry {
  sourceVersion: string;
  oid: string;
  rect: DesignRuntimeRect;
  box: DesignRuntimeNodeBox;
  borderCoordinateSpace?: DesignRuntimeCoordinateSpace | null;
  parentCoordinateSpace?: DesignRuntimeCoordinateSpace | null;
  styles: Record<string, string>;
  /** Populated only when the caller asked for children (gap affordances). */
  children: DesignRuntimeChildGeometry[];
}

export type DesignRuntimeCoordinateSpace = [number, number, number, number, number, number];

export function isDesignRuntimeCoordinateSpace(value: unknown): value is DesignRuntimeCoordinateSpace {
  return Array.isArray(value) && value.length === 6 && value.every((entry) => typeof entry === "number" && Number.isFinite(entry));
}

/** Children one geometry response may describe. Gap handles are drawn between
 * adjacent siblings, so a container with more than this is already past the
 * point where individual affordances are usable. */
export const DESIGN_RUNTIME_GEOMETRY_CHILD_LIMIT = 64;

export interface DesignRuntimeWarning {
  ruleId:
    | "contrast"
    | "overflow"
    | "spacing-scale"
    | "audit-limit"
    | "layer-tree-limit";
  message: string;
  oid: string;
  fix: string;
}

export interface DesignRuntimeSnapshot {
  sourceVersion: string;
  revision: number;
  tree: DesignRuntimeTreeNode[];
  frame: DesignRuntimeNodeDetails;
  warnings: DesignRuntimeWarning[];
  viewport: {
    width: number;
    height: number;
    scrollX: number;
    scrollY: number;
  };
}

export interface DesignRuntimeScreenshot {
  sourceVersion: string;
  dataUrl: string;
  mimeType: "image/png";
  width: number;
  height: number;
  scale: number;
  nodeId: string | null;
  /** True when the capture holds only the node's own subtree on a transparent
   * background (requested with `isolate`); older runtimes omit it and return a
   * crop of the whole frame. */
  isolated?: boolean;
}

export interface DesignRuntimeMatchedDeclaration {
  property: string;
  value: string;
  important: boolean;
  selector?: string;
  sourceFile?: string;
  inherited: boolean;
  active: boolean;
}

export interface DesignRuntimeMatchedStyles {
  sourceVersion: string;
  nodeId: string;
  property: string;
  computedValue: string;
  matched: DesignRuntimeMatchedDeclaration[];
  truncated: boolean;
}

export interface DesignRuntimeMotionKeyframe {
  offset: number;
  styles: Record<string, string>;
}

export interface DesignRuntimeMotionPreview {
  keyframes: DesignRuntimeMotionKeyframe[];
  duration: number;
  delay: number;
  easing: string;
  iterations: number;
  direction: "normal" | "reverse" | "alternate" | "alternate-reverse";
  fill: "none" | "forwards" | "backwards" | "both";
  currentTime: number;
  playing: boolean;
}

export interface DesignRuntimeStyleUpdate {
  nodeId: string;
  styles: Record<string, string | null>;
}

/** Engine-confirmed @keyframes mirrored into an already-painted document. */
export interface DesignRuntimeKeyframesUpdate {
  name: string;
  keyframes: Array<{
    /** CSS keyframe percentage in the inclusive 0–100 range. */
    offset: number;
    styles: Record<string, string>;
  }>;
}

/** One base or named-mode custom-property declaration. */
export interface DesignRuntimeTokenUpdate {
  name: string;
  theme: string | null;
  value: string;
}

/** Non-element CSS changes that can be adopted without document navigation. */
export interface DesignRuntimeNodeMove {
  nodeId: string;
  parentId: string;
  beforeId: string | null;
}

export interface DesignRuntimeLayoutPreview {
  /** Paint is handed to a cached canvas image while this layer crosses frames. */
  suppressNodeId?: string | null;
  /** Dragging a layer only needs that layer's box; gap tools request children. */
  children?: boolean;
  updates: DesignRuntimeStyleUpdate[];
  nodeIds: string[];
  moves?: DesignRuntimeNodeMove[];
  cancelMoves?: boolean;
}

/** A bounded, synchronous measurement against confirmed styles. */
export interface DesignRuntimeLayoutMeasure {
  updates: DesignRuntimeStyleUpdate[];
  nodeIds: string[];
  relocation?: boolean;
}

/** A host-authored layer the engine appends to an existing parent (a frame
 * drawn inside a frame). The runtime builds the element from these fields
 * only; it never parses markup. */
export interface DesignRuntimeNodeInsert {
  nodeId: string;
  parentId: string;
  /** Null appends at the parent's end, exactly where the source edit lands. */
  beforeId: string | null;
  tag: "div";
  /** The element's complete inline style attribute, as authored. */
  style: string;
}

export interface DesignRuntimeInsertPreview {
  inserts: DesignRuntimeNodeInsert[];
  /** Parent styles the same transaction writes (a static parent becomes
   * `position: relative`). */
  updates?: DesignRuntimeStyleUpdate[];
}

export interface DesignRuntimeInsertPreviewResult {
  snapshot: DesignRuntimeSnapshot;
  details: DesignRuntimeNodeDetails[];
}

export interface DesignRuntimeGenerationPatch {
  moves?: DesignRuntimeNodeMove[];
  keyframes?: DesignRuntimeKeyframesUpdate[];
  tokens?: DesignRuntimeTokenUpdate[];
  /** Opt-in (`previewInsert`): structural appends adopted in place. */
  inserts?: DesignRuntimeNodeInsert[];
  /** Opt-in (`commitStructure`): engine-confirmed subtree edits. */
  structure?: DesignRuntimeStructureOperation[];
  structurePreviewId?: string;
}

export type DesignRuntimeStructureOperation =
  | { type: "duplicate"; nodeId: string; duplicateNodeId: string }
  | { type: "delete"; nodeId: string };

export interface DesignRuntimeStructurePreview {
  previewId: string;
  operations: DesignRuntimeStructureOperation[];
}

export interface DesignRuntimeStructurePreviewResult {
  sourceVersion: string;
  details: DesignRuntimeNodeDetails[];
}

/** Result of adopting an engine-confirmed visual generation in-place. */
export interface DesignRuntimeStyleCommit {
  sourceVersion: string;
  /** True when the lightweight wire snapshot intentionally omits its tree. */
  treeUnchanged: boolean;
  snapshot: DesignRuntimeSnapshot;
  details: DesignRuntimeNodeDetails[];
}

export type DesignRuntimeMethod =
  | "getSnapshot"
  | "getElementAtLoc"
  | "getElementsInRect"
  | "getNodeDetails"
  | "getMatchedStyles"
  | "setNodeVisibility"
  | "setTheme"
  | "previewStyles"
  | "getLayoutTargets"
  | "previewLayout"
  | "measureLayout"
  | "restoreGeneration"
  | "previewHistory"
  | "previewGeometry"
  | "commitStyles"
  | "commitStructure"
  | "previewStructure"
  | "clearPreviewStructure"
  | "previewText"
  | "clearPreviewText"
  | "previewMotion"
  | "clearPreviewStyles"
  | "captureScreenshot"
  /** Opt-in: advertised only to a host whose handshake requests it. */
  | "previewStylesheet"
  | "setPlayback"
  | "previewInsert"
  | "clearPreviewInserts"
  /** Opt-in: hold the layer in one of its own states, view only. */
  | "holdNodeState"
  | "releaseNodeState"
  /** Opt-in: the frame's changes made by hand, in one reply. */
  | "getFrameChanges"
  /** Opt-in: show a component's option values before they are written. */
  | "previewComponentOptions"
  /** Opt-in: the same, for one instance's host. */
  | "previewComponentInstanceOptions"
  /** Opt-in: an instance's part under a point. A host that asks for it also
   * gets part ids in every node read, and a repeated copy of a main
   * component's layer hits as its source. */
  | "getComponentPartAtLoc"
  /** Opt-in: the properties rules gated on a control's attribute or class
   * would set on a layer at some value, to the gates. */
  | "getGatedStyles";

/** Methods a runtime advertises only when the host's handshake lists them
 * in `features`, so a host that predates them still accepts the runtime's
 * capabilities. */
export const DESIGN_RUNTIME_OPT_IN_METHODS = ["previewStylesheet", "setPlayback", "previewInsert", "clearPreviewInserts", "previewHistory", "commitStructure", "previewStructure", "clearPreviewStructure", "holdNodeState", "releaseNodeState", "getFrameChanges", "previewComponentOptions", "previewComponentInstanceOptions", "getComponentPartAtLoc", "measureLayout", "getGatedStyles"] as const;

export interface DesignRuntimePlaybackStopped {
  sourceVersion: string;
  sessionId: string;
  reason: "escape" | "hidden";
}

/** A held layer state the runtime let go of by itself, before an edit or
 * because its layer left the document. */
export interface DesignRuntimeStateReleased {
  sourceVersion: string;
  holdId: string;
}

/** The document's pixels have been presented since it reported ready. */
export interface DesignRuntimePainted {
  sourceVersion: string;
}

/** Largest in-flight stylesheet text `previewStylesheet` applies. */
export const MAX_DESIGN_RUNTIME_PREVIEW_STYLESHEET_CHARS = 4 * 1024 * 1024;

/** A linked Design stylesheet's in-flight text, applied in place of its
 * inlined copy in this document generation. */
export interface DesignRuntimeStylesheetPreviewResult {
  /** Inlined copies of the stylesheet this document links (0 when none). */
  applied: number;
  snapshot: DesignRuntimeSnapshot;
}

export interface DesignRuntimeCapabilities {
  methods: DesignRuntimeMethod[];
  cancellation: true;
  /** Capture cancellation responds only after decode/encoding cleanup. */
  captureCompletion?: true;
  /** A "painted" event follows "ready" once pixels have been presented. */
  painted?: true;
  typedErrors: true;
  sourcePinned: true;
  maxStyleProperties: number;
  maxMatchedDeclarations: number;
  maxCapturePixels: number;
}

export interface DesignRuntimeReadyPayload {
  sourceVersion: string;
  capabilities: DesignRuntimeCapabilities;
  snapshot: DesignRuntimeSnapshot;
}

const DESIGN_RUNTIME_ERROR_CODES = new Set<DesignRuntimeErrorCode>([
  "BAD_REQUEST",
  "SOURCE_VERSION_MISMATCH",
  "METHOD_NOT_SUPPORTED",
  "NODE_NOT_FOUND",
  "CANCELLED",
  "INTERNAL_ERROR",
]);

const DESIGN_RUNTIME_METHODS = new Set<DesignRuntimeMethod>([
  "getSnapshot",
  "getElementAtLoc",
  "getElementsInRect",
  "getNodeDetails",
  "getMatchedStyles",
  "setNodeVisibility",
  "setTheme",
  "previewStyles",
  "getLayoutTargets",
  "previewLayout",
  "measureLayout",
  "restoreGeneration",
  "previewHistory",
  "previewGeometry",
  "commitStyles",
  "commitStructure",
  "previewStructure",
  "clearPreviewStructure",
  "previewText",
  "clearPreviewText",
  "previewMotion",
  "clearPreviewStyles",
  "captureScreenshot",
  "previewStylesheet",
  "setPlayback",
  "previewInsert",
  "clearPreviewInserts",
  "holdNodeState",
  "releaseNodeState",
  "getFrameChanges",
  "previewComponentOptions",
  "previewComponentInstanceOptions",
  "getComponentPartAtLoc",
  "getGatedStyles",
]);

export interface DesignRuntimeHostRequest {
  protocol: typeof DESIGN_RUNTIME_PROTOCOL;
  version: typeof DESIGN_RUNTIME_VERSION;
  type: "request";
  sourceVersion: string;
  requestId: string;
  method: DesignRuntimeMethod;
  args: Record<string, unknown>;
}

export interface DesignRuntimeHostHandshake {
  protocol: typeof DESIGN_RUNTIME_PROTOCOL;
  version: typeof DESIGN_RUNTIME_VERSION;
  type: "handshake";
  sourceVersion: string;
  /** Opt-in methods this host understands; older runtimes ignore it. */
  features?: Array<(typeof DESIGN_RUNTIME_OPT_IN_METHODS)[number]>;
}

export interface DesignRuntimeHostCancel {
  protocol: typeof DESIGN_RUNTIME_PROTOCOL;
  version: typeof DESIGN_RUNTIME_VERSION;
  type: "cancel";
  sourceVersion: string;
  requestId: string;
}

export interface DesignRuntimeHostTeardown {
  protocol: typeof DESIGN_RUNTIME_PROTOCOL;
  version: typeof DESIGN_RUNTIME_VERSION;
  type: "teardown";
  sourceVersion: string;
}

export type DesignRuntimeHostMessage =
  | DesignRuntimeHostRequest
  | DesignRuntimeHostCancel
  | DesignRuntimeHostTeardown;

export type DesignRuntimeFrameMessage =
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "response";
      requestId: string;
      ok: true;
      result: unknown;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "response";
      requestId: string;
      ok: false;
      error: DesignRuntimeError;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "event";
      event: "ready";
      payload: DesignRuntimeReadyPayload;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "event";
      event: "mutation";
      payload: DesignRuntimeSnapshot;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "event";
      /** Sent only after an opted-in host starts a playback session. */
      event: "playbackStopped";
      payload: DesignRuntimePlaybackStopped;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "event";
      /** Sent only for a hold the host started; never for its own release. */
      event: "stateReleased";
      payload: DesignRuntimeStateReleased;
    }
  | {
      protocol: typeof DESIGN_RUNTIME_PROTOCOL;
      version: typeof DESIGN_RUNTIME_VERSION;
      type: "event";
      event: "painted";
      payload: DesignRuntimePainted;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isSourceVersion(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{24}$/.test(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isRuntimeRect(value: unknown): value is DesignRuntimeRect {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height)
  );
}

function isRuntimeNodeBox(value: unknown): value is DesignRuntimeNodeBox {
  if (!isRecord(value)) return false;
  return (
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.width) &&
    isFiniteNumber(value.height) &&
    isFiniteNumber(value.rotation) &&
    Math.abs(value.rotation as number) <= 180 &&
    isFiniteNumber(value.scaleX) &&
    (value.scaleX as number) > 0 &&
    isFiniteNumber(value.scaleY) &&
    (value.scaleY as number) > 0 &&
    isFiniteNumber(value.originX) &&
    isFiniteNumber(value.originY)
  );
}

function isRuntimeTextSizing(value: unknown): value is DesignRuntimeTextSizing {
  if (!isRecord(value)) return false;
  return (
    ["fixed", "auto", "min-content", "max-content", "fit-content"].includes(
      String(value.width),
    ) &&
    (value.height === "fixed" || value.height === "auto") &&
    isFiniteNumber(value.availableWidth) &&
    value.availableWidth >= 0 &&
    value.availableWidth <= 100_000
  );
}

export function isRuntimeNodeLayout(
  value: unknown,
): value is DesignRuntimeNodeLayout {
  return (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    (value.parentId === null ||
      (typeof value.parentId === "string" && value.parentId.length <= 256)) &&
    isFiniteNumber(value.parentWidth) &&
    value.parentWidth >= 0 &&
    isFiniteNumber(value.parentHeight) &&
    value.parentHeight >= 0 &&
    typeof value.parentDisplay === "string" &&
    typeof value.parentPosition === "string" &&
    [
      "parentFlexDirection",
      "parentAlignItems",
      "parentJustifyItems",
      "widthValue",
      "heightValue",
    ].every(
      (key) =>
        value[key] === undefined ||
        (typeof value[key] === "string" && value[key].length <= 1024),
    ) &&
    typeof value.isContainingBlock === "boolean" &&
    (value.percentBasis === undefined ||
      (isRecord(value.percentBasis) &&
        isFiniteNumber(value.percentBasis.width) && value.percentBasis.width >= 0 &&
        (value.percentBasis.height === undefined ||
          (isFiniteNumber(value.percentBasis.height) && value.percentBasis.height >= 0))))
  );
}

function isRuntimeChildrenLayout(
  value: unknown,
): value is DesignRuntimeChildrenLayout {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.count) &&
    (value.count as number) >= 0 &&
    Array.isArray(value.nodeIds) &&
    value.nodeIds.length <= DESIGN_LAYOUT_CHILD_LIMIT &&
    value.nodeIds.length <= (value.count as number) &&
    value.nodeIds.every(
      (oid) => typeof oid === "string" && oid.length > 0 && oid.length <= 256,
    ) &&
    new Set(value.nodeIds).size === value.nodeIds.length &&
    ["start", "center", "end", "stretch", "mixed"].includes(String(value.x)) &&
    ["start", "center", "end", "stretch", "mixed"].includes(String(value.y)) &&
    typeof value.truncated === "boolean"
  );
}

export function isDesignRuntimeRelocationContext(value: unknown): value is DesignRuntimeRelocationContext {
  const boundedStyles = (styles: unknown) => isRecord(styles) && Object.keys(styles).length <= 64 &&
    Object.entries(styles).every(([key, style]) => key.length <= 128 && typeof style === "string" && style.length <= 2048);
  return isRecord(value) && boundedStyles(value.inheritedStyles) &&
    (value.baseStyles === undefined || boundedStyles(value.baseStyles)) &&
    (value.rootStyles === undefined || boundedStyles(value.rootStyles)) &&
    Array.isArray(value.unsupported) && value.unsupported.length <= 8 &&
    value.unsupported.every((reason) => typeof reason === "string" && reason.length <= 256);
}

/** Validate one node's details at a trust boundary. */
export function isDesignRuntimeNodeDetails(value: unknown): value is DesignRuntimeNodeDetails {
  return isRuntimeNodeDetails(value);
}

function isRuntimeNodeDetails(
  value: unknown,
): value is DesignRuntimeNodeDetails {
  if (!isRecord(value) || !isRecord(value.styles)) return false;
  return (
    isSourceVersion(value.sourceVersion) &&
    typeof value.oid === "string" &&
    typeof value.tag === "string" &&
    typeof value.name === "string" &&
    (value.text === null ||
      (typeof value.text === "string" && value.text.length <= 10_000)) &&
    (value.textEditable === undefined ||
      typeof value.textEditable === "boolean") &&
    (value.shadow === undefined || value.shadow === true) &&
    (value.classes === undefined ||
      (typeof value.classes === "string" && value.classes.length <= 1024)) &&
    (value.baseStyleProperties === undefined ||
      (Array.isArray(value.baseStyleProperties) &&
        value.baseStyleProperties.length <= 128 &&
        value.baseStyleProperties.every(
          (property) => typeof property === "string" && property.length <= 64,
        ))) &&
    (value.textSizing === undefined || isRuntimeTextSizing(value.textSizing)) &&
    typeof value.selector === "string" &&
    typeof value.visible === "boolean" &&
    (value.hiddenBy === undefined || ((value.hiddenBy === "self" || value.hiddenBy === "ancestor") && value.visible === false)) &&
    Array.isArray(value.breadcrumb) &&
    value.breadcrumb.length <= 64 &&
    value.breadcrumb.every((part) => typeof part === "string") &&
    isRuntimeRect(value.rect) &&
    (value.box === undefined || isRuntimeNodeBox(value.box)) &&
    (value.layout === undefined || isRuntimeNodeLayout(value.layout)) &&
    (value.childrenLayout === undefined ||
      isRuntimeChildrenLayout(value.childrenLayout)) &&
    (value.childCoordinateSpace === undefined ||
      (Array.isArray(value.childCoordinateSpace) &&
        value.childCoordinateSpace.length === 6 &&
        value.childCoordinateSpace.every(isFiniteNumber))) &&
    (value.borderCoordinateSpace === undefined || value.borderCoordinateSpace === null || isDesignRuntimeCoordinateSpace(value.borderCoordinateSpace)) &&
    (value.parentCoordinateSpace === undefined || value.parentCoordinateSpace === null || isDesignRuntimeCoordinateSpace(value.parentCoordinateSpace)) &&
    (value.relocationContext === undefined || isDesignRuntimeRelocationContext(value.relocationContext)) &&
    Object.keys(value.styles).length <= DESIGN_RUNTIME_STYLE_SNAPSHOT_LIMIT &&
    Object.values(value.styles).every((style) => typeof style === "string") &&
    (value.authoredStyleProperties === undefined ||
      (Array.isArray(value.authoredStyleProperties) &&
        value.authoredStyleProperties.length <= 128 &&
        value.authoredStyleProperties.every(
          (property) => typeof property === "string" && property.length <= 64,
        ))) &&
    (value.authoredStyles === undefined ||
      isRuntimeAuthoredStyles(value.authoredStyles)) &&
    (value.rootFontSize === undefined ||
      (isFiniteNumber(value.rootFontSize) && value.rootFontSize > 0 && value.rootFontSize <= 1024)) &&
    (value.states === undefined ||
      (Array.isArray(value.states) &&
        value.states.length <= DESIGN_RUNTIME_NODE_STATES.length &&
        value.states.every(isDesignRuntimeNodeState))) &&
    (value.heldState === undefined || isDesignRuntimeNodeState(value.heldState))
  );
}

function isRuntimeTree(value: unknown): value is DesignRuntimeTreeNode[] {
  if (!Array.isArray(value)) return false;
  const pending: Array<{ value: unknown; depth: number }> = value.map(
    (node) => ({
      value: node,
      depth: 0,
    }),
  );
  let count = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (!isRecord(current.value) || current.depth > DESIGN_RUNTIME_TREE_DEPTH_LIMIT) return false;
    if (
      typeof current.value.oid !== "string" ||
      typeof current.value.tag !== "string" ||
      typeof current.value.name !== "string" ||
      (current.value.layerName !== undefined &&
        (typeof current.value.layerName !== "string" || current.value.layerName.length > 80)) ||
      (current.value.text !== null && typeof current.value.text !== "string") ||
      typeof current.value.visible !== "boolean" ||
      (current.value.display !== undefined &&
        (typeof current.value.display !== "string" ||
          current.value.display.length > 64)) ||
      (current.value.flexDirection !== undefined &&
        (typeof current.value.flexDirection !== "string" ||
          current.value.flexDirection.length > 64)) ||
      (current.value.shadow !== undefined && current.value.shadow !== true) ||
      (current.value.absolute !== undefined && current.value.absolute !== true) ||
      !Array.isArray(current.value.children)
    ) {
      return false;
    }
    count += 1;
    if (count > DESIGN_RUNTIME_TREE_NODE_LIMIT) return false;
    for (const child of current.value.children) {
      pending.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
}

function isRuntimeSnapshot(value: unknown): value is DesignRuntimeSnapshot {
  if (!isRecord(value) || !isRecord(value.viewport)) return false;
  if (
    !isSourceVersion(value.sourceVersion) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 0 ||
    !isRuntimeTree(value.tree) ||
    !isRuntimeNodeDetails(value.frame) ||
    !Array.isArray(value.warnings) ||
    value.warnings.length > 128 ||
    !value.warnings.every(
      (warning) =>
        isRecord(warning) &&
        (warning.ruleId === "contrast" ||
          warning.ruleId === "overflow" ||
          warning.ruleId === "spacing-scale" ||
          warning.ruleId === "audit-limit" ||
          warning.ruleId === "layer-tree-limit") &&
        typeof warning.message === "string" &&
        typeof warning.oid === "string" &&
        typeof warning.fix === "string",
    )
  ) {
    return false;
  }
  return (
    isFiniteNumber(value.viewport.width) &&
    isFiniteNumber(value.viewport.height) &&
    isFiniteNumber(value.viewport.scrollX) &&
    isFiniteNumber(value.viewport.scrollY)
  );
}

function isRuntimeCapabilities(
  value: unknown,
): value is DesignRuntimeCapabilities {
  if (!isRecord(value) || !Array.isArray(value.methods)) return false;
  return (
    value.methods.length > 0 &&
    value.methods.length <= DESIGN_RUNTIME_METHODS.size &&
    new Set(value.methods).size === value.methods.length &&
    value.methods.every(
      (method) =>
        typeof method === "string" &&
        DESIGN_RUNTIME_METHODS.has(method as DesignRuntimeMethod),
    ) &&
    value.cancellation === true &&
    value.typedErrors === true &&
    value.sourcePinned === true &&
    isFiniteNumber(value.maxStyleProperties) &&
    value.maxStyleProperties >= 1 &&
    value.maxStyleProperties <= 1_024 &&
    isFiniteNumber(value.maxMatchedDeclarations) &&
    value.maxMatchedDeclarations >= 1 &&
    value.maxMatchedDeclarations <= 10_000 &&
    isFiniteNumber(value.maxCapturePixels) &&
    value.maxCapturePixels >= 1 &&
    value.maxCapturePixels <= 64_000_000
  );
}

export function isDesignRuntimeFrameMessage(
  value: unknown,
): value is DesignRuntimeFrameMessage {
  if (!isRecord(value)) return false;
  const message = value;
  if (
    message.protocol !== DESIGN_RUNTIME_PROTOCOL ||
    message.version !== DESIGN_RUNTIME_VERSION
  ) {
    return false;
  }
  if (message.type === "response") {
    if (
      typeof message.requestId !== "string" ||
      message.requestId.length < 1 ||
      message.requestId.length > 128 ||
      typeof message.ok !== "boolean"
    ) {
      return false;
    }
    if (message.ok) return "result" in message;
    return (
      isRecord(message.error) &&
      typeof message.error.code === "string" &&
      DESIGN_RUNTIME_ERROR_CODES.has(
        message.error.code as DesignRuntimeErrorCode,
      ) &&
      typeof message.error.message === "string" &&
      message.error.message.length <= 2_048 &&
      typeof message.error.retryable === "boolean"
    );
  }
  if (
    message.type !== "event" ||
    (message.event !== "ready" && message.event !== "mutation" && message.event !== "playbackStopped" &&
      message.event !== "painted" && message.event !== "stateReleased") ||
    !isRecord(message.payload)
  ) {
    return false;
  }
  if (message.event === "mutation") return isRuntimeSnapshot(message.payload);
  const payload = message.payload;
  if (message.event === "painted") return isSourceVersion(payload.sourceVersion);
  if (message.event === "stateReleased")
    return isSourceVersion(payload.sourceVersion) && typeof payload.holdId === "string" && payload.holdId.length > 0 && payload.holdId.length <= 64;
  if (message.event === "playbackStopped") {
    return isSourceVersion(payload.sourceVersion) &&
      typeof payload.sessionId === "string" && payload.sessionId.length > 0 && payload.sessionId.length <= 128 &&
      (payload.reason === "escape" || payload.reason === "hidden");
  }
  return (
    isSourceVersion(payload.sourceVersion) &&
    isRuntimeCapabilities(payload.capabilities) &&
    isRuntimeSnapshot(payload.snapshot) &&
    payload.snapshot.sourceVersion === payload.sourceVersion
  );
}

/**
 * Self-contained browser source injected after authored scripts are removed.
 * Keep this ES2020-compatible: Electron executes the string inside sandboxed
 * srcDoc frames without a bundler or module loader.
 */
export const DESIGN_RUNTIME_SOURCE = String.raw`(function () {
  "use strict";

  var PROTOCOL = "zeros-design-runtime";
  var VERSION = 2;
  var SOURCE_VERSION = String(window.__zerosDesignSourceVersion || "");
  var MUTATION_DEBOUNCE_MS = 500;
  var MAX_CAPTURE_DIMENSION = 8192;
  // A full Retina viewport tile needs ~8 MP (2x backing over ~2 M css px).
  // Viewport captures live only in renderer memory — the persisted-thumbnail
  // wire cap below does not apply to them.
  var MAX_VIEWPORT_CAPTURE_PIXELS = 9000000;
  var MAX_AUDIT_WARNINGS = ${DESIGN_RUNTIME_AUDIT_WARNING_LIMIT};
  var MAX_MATCHED_DECLARATIONS = 256;
  var MAX_ACTIVE_REQUESTS = 128;
  var MAX_STYLE_SNAPSHOT_PROPERTIES = 256;
  var MAX_TREE_NODES = ${DESIGN_RUNTIME_TREE_NODE_LIMIT};
  // Keep structured-clone payload nesting well below Chromium's IPC depth
  // ceiling; the outer protocol envelope adds several more object levels.
  var MAX_TREE_DEPTH = ${DESIGN_RUNTIME_TREE_DEPTH_LIMIT};
  var MAX_AUDIT_ELEMENTS = 5000;
  // Keep worst-case RGBA → PNG base64 within the engine's 12 MB wire cap.
  var MAX_CAPTURE_PIXELS = 2000000;
  // Transform accumulation walks to the document root; the bound only protects
  // against a pathological or cyclic parent chain.
  var MAX_TRANSFORM_CHAIN = 128;
  var LINEAR_IDENTITY = [1, 0, 0, 1];
  var STYLE_PROPERTIES = ${JSON.stringify(DESIGN_RUNTIME_STYLE_PROPERTIES)};
  var NON_TEXT_EDITABLE_TAGS = new Set([
    "area", "audio", "base", "br", "canvas", "col", "embed", "hr",
    "iframe", "img", "input", "link", "meta", "object", "param", "path",
    "source", "svg", "track", "video", "wbr"
  ]);
  var METHODS = [
    "getSnapshot", "getElementAtLoc", "getElementsInRect", "getNodeDetails", "getMatchedStyles",
    "setNodeVisibility", "setTheme", "previewStyles", "previewGeometry", "getLayoutTargets", "previewLayout", "restoreGeneration", "commitStyles", "previewText", "clearPreviewText", "previewMotion", "clearPreviewStyles",
    "captureScreenshot"
  ];
  // Advertised only to a host whose handshake asks for them, so a host that
  // predates a method still accepts these capabilities.
  var OPT_IN_METHODS = ["previewStylesheet", "setPlayback", "previewInsert", "clearPreviewInserts", "previewHistory", "commitStructure", "previewStructure", "clearPreviewStructure", "holdNodeState", "releaseNodeState", "getFrameChanges", "previewComponentOptions", "previewComponentInstanceOptions", "getComponentPartAtLoc", "measureLayout", "getGatedStyles"];
  var enabledOptInMethods = [];
  var MAX_PREVIEW_STYLESHEET_CHARS = 4194304;
  // Everything one frame of direct manipulation paints from. Deliberately tiny:
  // the full STYLE_PROPERTIES catalog belongs to the inspector, not the pointer.
  var GEOMETRY_STYLE_PROPERTIES = [
    "display", "position", "flexDirection", "flexWrap",
    "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
    "rowGap", "columnGap", "transformOrigin",
    "gridTemplateColumns", "gridTemplateRows",
    "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
    "justifyContent", "alignContent"
  ];
  var GEOMETRY_CHILD_LIMIT = 64;

  if (window.__zerosDesignRuntimeVersion === VERSION) return;
  if (!/^[a-f0-9]{24}$/.test(SOURCE_VERSION)) {
    throw new Error("Design runtime source generation is missing.");
  }
  window.__zerosDesignRuntimeVersion = VERSION;

  var revision = 1;
  var elementsByOid = new Map();
  var visibilityOverridesByOid = new Map();
  var previewStyleOverridesByOid = new Map();
  var previewTextOverridesByOid = new Map();
  var previewAnimationsByOid = new Map();
  var playbackSessionId = null;
  var committedKeyframesByName = new Map();
  var committedTokensByKey = new Map();
  var committedGenerationStyle = null;
  var committedKeyframeRulesByName = new Map();
  var committedTokenRulesByKey = new Map();
  var lastSnapshot = null;
  // Inlined linked stylesheets showing an agent's in-flight text, with the
  // generation's own text to restore.
  var previewStylesheetTexts = new Map();
  var authoredStylePropertiesCache = new WeakMap();
  var authoredStylesCache = new WeakMap();
  var oidStyleRuleIndex = null;
  var elementMapStale = true;
  var mutationTimer = null;
  var parentPort = null;
  var observer = null;
  var observing = false;
  var disposed = false;
  var activeRequests = new Set();
  var cancelledRequests = new Set();
  var activeCaptures = new Map();
  var trustedParentOrigin = null;
  try {
    trustedParentOrigin = document.referrer
      ? new URL(document.referrer).origin
      : null;
  } catch (_error) {
    trustedParentOrigin = null;
  }

  /** Passive frames stay still. Whole-frame Play and the Motion editor's
   * explicit preview are the only owners allowed to run authored motion. */
  function suspendAuthoredMotion() {
    if (playbackSessionId !== null) return;
    stillAuthoredTimelines();
    if (typeof document.getAnimations !== "function") return;
    var previews = new Set();
    previewAnimationsByOid.forEach(function (animation) {
      previews.add(animation);
    });
    document.getAnimations().forEach(function (animation) {
      if (previews.has(animation)) return;
      try { animation.cancel(); } catch (_error) {}
    });
  }

  /** SVG SMIL timelines, marquees and media loop outside the Web Animations
   * API. They hold their opening state with the capture hosts' definition. */
  ${DESIGN_STILL_TIMELINES_SOURCE}

  /** The same guarantee scoped to one element and its subtree. A preview write
   * can only start a transition on the element it wrote to, so once a gesture's
   * first write has cleared the document there is no reason to re-walk it sixty
   * times a second. */
  function suspendElementMotion(element) {
    if (playbackSessionId !== null) return;
    if (typeof element.getAnimations !== "function") {
      suspendAuthoredMotion();
      return;
    }
    var previews = new Set();
    previewAnimationsByOid.forEach(function (animation) {
      previews.add(animation);
    });
    element.getAnimations({ subtree: true }).forEach(function (animation) {
      if (previews.has(animation)) return;
      try { animation.cancel(); } catch (_error) {}
    });
  }

  function stopPlayback(reason) {
    var sessionId = playbackSessionId;
    playbackSessionId = null;
    suspendAuthoredMotion();
    if (sessionId !== null && reason) {
      event("playbackStopped", { sourceVersion: SOURCE_VERSION, sessionId: sessionId, reason: reason });
    }
  }

  function setPlayback(sessionId, playing) {
    if (typeof sessionId !== "string" || !sessionId.length || sessionId.length > 128 || typeof playing !== "boolean") {
      throw typedError("BAD_REQUEST", "Invalid frame playback session.", false);
    }
    if (playing && document.hidden) throw typedError("BAD_REQUEST", "A hidden frame cannot play.", false);
    if (playing && playbackSessionId !== sessionId) {
      playbackSessionId = sessionId;
      previewAnimationsByOid.forEach(function (animation) { animation.cancel(); });
      previewAnimationsByOid.clear();
      // Cancelling CSSAnimation objects for editing does not make them start
      // again on its own. A synchronous display reset creates fresh authored
      // timelines, including pseudo-elements and inline !important rules,
      // without changing the source, timing, cascade or any painted frame.
      withoutObservedMutations(function () {
        var root = document.documentElement;
        var style = root.getAttribute("style");
        try {
          // A discrete display transition must not postpone this reset.
          root.style.setProperty("transition-property", "none", "important");
          root.style.setProperty("display", "none", "important");
          root.getBoundingClientRect();
          // Flush Chromium's lazy CSSOM attribute before restoring absence;
          // otherwise removeAttribute can leave an empty style attribute.
          root.getAttribute("style");
        } finally {
          if (style === null) root.removeAttribute("style");
          else root.setAttribute("style", style);
        }
        root.getBoundingClientRect();
      });
      document.querySelectorAll("svg").forEach(function (svg) {
        if (svg.ownerSVGElement || typeof svg.unpauseAnimations !== "function") return;
        try { svg.setCurrentTime(0); svg.unpauseAnimations(); } catch (_error) {}
      });
      document.querySelectorAll("marquee").forEach(function (marquee) {
        try { if (typeof marquee.start === "function") marquee.start(); } catch (_error) {}
      });
      document.querySelectorAll("video[autoplay], audio[autoplay]").forEach(function (media) {
        try {
          var started = media.play();
          if (started && typeof started.catch === "function") started.catch(function () {});
        } catch (_error) {}
      });
    } else if (!playing && playbackSessionId === sessionId) {
      stopPlayback();
    }
    return { playing: playbackSessionId !== null, sessionId: playbackSessionId };
  }

  function post(message) {
    if (parentPort && (!disposed || message.type === "response")) parentPort.postMessage(message);
  }

  function event(name, payload) {
    post({
      protocol: PROTOCOL,
      version: VERSION,
      type: "event",
      event: name,
      payload: payload
    });
  }

  function typedError(code, message, retryable) {
    return { code: code, message: String(message), retryable: retryable === true };
  }

  function errorPayload(value) {
    if (value && typeof value === "object" && typeof value.code === "string") {
      return typedError(value.code, value.message || value.code, value.retryable);
    }
    var message = value instanceof Error ? value.message : String(value);
    if (/not found/i.test(message)) return typedError("NODE_NOT_FOUND", message, false);
    if (/unknown design runtime method/i.test(message)) {
      return typedError("METHOD_NOT_SUPPORTED", message, false);
    }
    if (/\b(?:invalid|must|missing|no visible geometry)\b/i.test(message)) {
      return typedError("BAD_REQUEST", message, false);
    }
    return typedError("INTERNAL_ERROR", message, false);
  }

  function response(requestId, ok, value) {
    post(ok
      ? {
          protocol: PROTOCOL,
          version: VERSION,
          type: "response",
          requestId: requestId,
          ok: true,
          result: value
        }
      : {
          protocol: PROTOCOL,
          version: VERSION,
          type: "response",
          requestId: requestId,
          ok: false,
          error: errorPayload(value)
        });
  }

  function capabilities() {
    return {
      methods: METHODS.concat(enabledOptInMethods),
      cancellation: true,
      captureCompletion: true,
      painted: true,
      typedErrors: true,
      sourcePinned: true,
      maxStyleProperties: 64,
      maxMatchedDeclarations: MAX_MATCHED_DECLARATIONS,
      maxCapturePixels: MAX_CAPTURE_PIXELS
    };
  }

  function oidOf(element) {
    if (element && element.hasAttribute && element.hasAttribute("data-zd-part") && partOwnerOf(element)) return "";
    return element && element.getAttribute
      ? element.getAttribute("data-oid") || ""
      : "";
  }

  function targetOidOf(element) {
    if (element === document.body) return ${JSON.stringify(DESIGN_RUNTIME_DOCUMENT_BODY_ID)};
    var instance = rootInstanceOf(element);
    if (instance) return targetOidOf(instance);
    var oid = oidOf(element);
    return !oid && componentAddressing() && element && element.getAttribute ? partIdOf(element) : oid;
  }

  // ── Component instances ───────────────────────────────────
  // An instance's inner elements use data-zd-part for addressing, so the
  // layer tree and hit testing stop at the host. A host that asked for
  // getComponentPartAtLoc can also address a part through its host, and a
  // main component's repeated copy (data-zd-copy) hits as its source layer.

  var PART_PREFIX = ${JSON.stringify(DESIGN_COMPONENT_PART_PREFIX)};
  var SLOT_PREFIX = ${JSON.stringify(DESIGN_COMPONENT_SLOT_PREFIX)};
  var componentMarks = false;

  // ── Gated candidates ──────────────────────────────────────
  // A rule whose selector tests an attribute or class a control fills binds
  // its properties to that control whatever the current value: at a value no
  // such rule matches (a Button's default size), the winner alone says
  // nothing. A test keeps meaning the element that carries the gate: an
  // attribute test becomes the attribute's presence, a class test any class
  // with the hole's prefix. A selector with a gate test inside parentheses,
  // or any escape, cannot be rewritten safely and is skipped. Read once per
  // selected or written layer, never on hover.

  var GATED_RULE_LIMIT = 4096;
  var GATED_PROPERTY_LIMIT = 128;
  var GATED_KEYS_PER_PROPERTY = 8;

  /** One complex selector with its gate tests removed, and which gates; null
   * when it tests none or cannot be rewritten. */
  function withoutGateTests(complex, attributes, prefixes) {
    if (complex.indexOf(String.fromCharCode(92)) >= 0) return null;
    var out = "";
    var keys = [];
    var depth = 0;
    var index = 0;
    while (index < complex.length) {
      var character = complex[index];
      if (character === '"' || character === "'") {
        var close = complex.indexOf(character, index + 1);
        if (close < 0) return null;
        out += complex.slice(index, close + 1);
        index = close + 1;
        continue;
      }
      if (character === "(") depth += 1;
      else if (character === ")") depth = Math.max(0, depth - 1);
      if (character === "[") {
        var end = index + 1;
        var quote = "";
        while (end < complex.length && (quote || complex[end] !== "]")) {
          if (quote) { if (complex[end] === quote) quote = ""; }
          else if (complex[end] === '"' || complex[end] === "'") quote = complex[end];
          end += 1;
        }
        if (end >= complex.length) return null;
        var inner = complex.slice(index + 1, end).trim();
        var nameEnd = 0;
        while (nameEnd < inner.length && "=~|^$*] ".indexOf(inner[nameEnd]) < 0) nameEnd += 1;
        var name = inner.slice(0, nameEnd).toLowerCase();
        if (attributes.indexOf(name) >= 0) {
          if (depth > 0) return null;
          if (keys.indexOf(name) < 0) keys.push(name);
          out += "[" + inner.slice(0, nameEnd) + "]";
        } else {
          out += complex.slice(index, end + 1);
        }
        index = end + 1;
        continue;
      }
      if (character === ".") {
        var identifier = index + 1;
        while (identifier < complex.length && /[A-Za-z0-9_-]/.test(complex[identifier])) identifier += 1;
        var className = complex.slice(index + 1, identifier);
        var prefix = null;
        for (var candidate = 0; candidate < prefixes.length; candidate += 1)
          if (className.indexOf(prefixes[candidate]) === 0) { prefix = prefixes[candidate]; break; }
        if (prefix !== null && className) {
          if (depth > 0) return null;
          if (keys.indexOf("." + prefix) < 0) keys.push("." + prefix);
          out += ':is([class^="' + prefix + '"], [class*=" ' + prefix + '"])';
          index = identifier;
          continue;
        }
      }
      out += character;
      index += 1;
    }
    return keys.length ? { selector: out, keys: keys } : null;
  }

  /** Property to the gates whose rules would set it on this element at some value. */
  function gatedStylesOf(element, gates) {
    var result = {};
    if (!element || !gates || typeof gates !== "object") return result;
    var attributes = (Array.isArray(gates.attributes) ? gates.attributes : []).slice(0, 64)
      .filter(function (name) { return typeof name === "string" && name; }).map(function (name) { return name.toLowerCase(); });
    // Only identifier characters, so a prefix quotes safely in a selector.
    var prefixes = (Array.isArray(gates.classPrefixes) ? gates.classPrefixes : []).slice(0, 64)
      .filter(function (prefix) { return typeof prefix === "string" && /^[A-Za-z0-9_-]+$/.test(prefix); });
    if (!attributes.length && !prefixes.length) return result;
    var rules;
    try { rules = cascadeRules(styleScopeOf(element)).rules; } catch (_error) { return result; }
    var count = 0;
    for (var index = 0; index < rules.length && index < GATED_RULE_LIMIT; index += 1) {
      var entry = rules[index];
      if (!entry.selector || entry.uncertain) continue;
      var complexes = splitTopLevel(entry.selector, ",");
      for (var part = 0; part < complexes.length; part += 1) {
        var rewritten = withoutGateTests(complexes[part], attributes, prefixes);
        if (!rewritten) continue;
        var matches = false;
        try { matches = element.matches(rewritten.selector); } catch (_error) { matches = false; }
        if (!matches) continue;
        for (var declared = 0; declared < entry.declared.length; declared += 1) {
          var property = entry.declared[declared];
          var keys = result[property];
          if (!keys) {
            if (count >= GATED_PROPERTY_LIMIT) continue;
            keys = result[property] = [];
            count += 1;
          }
          rewritten.keys.forEach(function (key) { if (keys.length < GATED_KEYS_PER_PROPERTY && keys.indexOf(key) < 0) keys.push(key); });
        }
      }
    }
    return result;
  }

  function componentAddressing() {
    return enabledOptInMethods.indexOf("getComponentPartAtLoc") >= 0;
  }

  /** The instance a part belongs to: the nearest host above it. */
  function partOwnerOf(element) {
    var parent = element.parentElement;
    while (parent && !parent.hasAttribute("data-zd-instance")) parent = parent.parentElement;
    return parent;
  }

  // A main frame's instance is one box, as in Figma: its main's root layer
  // (data-zd-root) lays out in the host's place and the host, display:
  // contents, has no box. The root is read, measured and previewed as the
  // instance itself, under the host's id, and has no row of its own.
  function instanceRootOf(element) {
    var root = element && element.hasAttribute && element.hasAttribute("data-zd-instance") ? element.firstElementChild : null;
    return root && root.hasAttribute("data-zd-root") ? root : null;
  }

  function rootInstanceOf(element) {
    var host = element && element.hasAttribute && element.hasAttribute("data-zd-root") ? element.parentElement : null;
    return host && host.hasAttribute("data-zd-instance") ? host : null;
  }

  /** The element that renders a layer's box. */
  function layerBoxOf(element) {
    return instanceRootOf(element) || element;
  }

  /** The layer an element's box belongs to. */
  function layerOwnerOf(element) {
    return rootInstanceOf(element) || element;
  }

  // A frame the main marks as a slot is addressed as its slot, so a layer
  // can be dropped or drawn into it; its other part writes go through Options.
  function partIdOf(element) {
    var slot = element.getAttribute("data-zd-slot");
    var part = element.getAttribute("data-zd-part");
    if (!part && !slot) return "";
    var owner = partOwnerOf(element);
    var host = owner ? oidOf(owner) : "";
    if (!host) return "";
    return (slot ? SLOT_PREFIX : PART_PREFIX) + encodeURIComponent(host) + ":" + encodeURIComponent(slot || part);
  }

  /** The element a slot id names: the marked frame, or for the default slot
   * the host itself. */
  function slotElementFor(id) {
    var rest = id.slice(SLOT_PREFIX.length);
    var split = rest.indexOf(":");
    if (split <= 0 || rest.indexOf(":", split + 1) >= 0) return null;
    var host;
    var name;
    try {
      host = decodeURIComponent(rest.slice(0, split));
      name = decodeURIComponent(rest.slice(split + 1));
    } catch (_error) {
      return null;
    }
    ensureElementMap();
    var hostElement = elementsByOid.get(host);
    if (!hostElement || !hostElement.hasAttribute("data-zd-instance")) return null;
    if (!name) return hostElement;
    var marked = hostElement.querySelectorAll("[data-zd-slot]");
    for (var index = 0; index < marked.length; index += 1) {
      if (marked[index].getAttribute("data-zd-slot") === name && !oidOf(marked[index]) && partOwnerOf(marked[index]) === hostElement) return marked[index];
    }
    return null;
  }

  function partElementFor(id) {
    var rest = id.slice(PART_PREFIX.length);
    var split = rest.indexOf(":");
    if (split <= 0 || rest.indexOf(":", split + 1) >= 0) return null;
    var host;
    var part;
    try {
      host = decodeURIComponent(rest.slice(0, split));
      part = decodeURIComponent(rest.slice(split + 1));
    } catch (_error) {
      return null;
    }
    ensureElementMap();
    var hostElement = elementsByOid.get(host);
    if (!hostElement || !hostElement.hasAttribute("data-zd-instance")) return null;
    var marked = hostElement.querySelectorAll("[data-zd-part]");
    for (var index = 0; index < marked.length; index += 1) {
      if (marked[index].getAttribute("data-zd-part") === part && partOwnerOf(marked[index]) === hostElement) return marked[index];
    }
    return null;
  }

  function copySourceOf(element) {
    var copy = element.getAttribute("data-zd-copy");
    if (!copy) return null;
    var mark = copy.lastIndexOf("#");
    return mark > 0 ? elementsByOid.get(copy.slice(0, mark)) || null : null;
  }

  // With selectable (main layer ids), only those parts and slots count; a
  // part outside it gives way to the nearest part in it, else the host.
  function componentPartAtLoc(x, y, hostNodeId, selectable) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("x and y must be finite frame coordinates.");
    }
    var host = elementForOid(hostNodeId);
    if (!host.hasAttribute("data-zd-instance")) throw typedError("BAD_REQUEST", "That layer is not a component instance.", false);
    var allowed = Array.isArray(selectable) ? selectable.slice(0, 256).map(String) : null;
    var found = null;
    visitElementsFromPoint(x, y, function (element) {
      if (element === host || !host.contains(element)) return false;
      for (var current = element; current && current !== host; current = current.parentElement) {
        // The root is the instance's own box, not a part inside it.
        if (rootInstanceOf(current) === host) return true;
        if ((current.hasAttribute("data-zd-part") || current.hasAttribute("data-zd-slot")) && partOwnerOf(current) === host) {
          var part = current.getAttribute("data-zd-part");
          if (allowed && part !== null && !current.hasAttribute("data-zd-slot") && allowed.indexOf(part.replace(/#[\d.]+$/, "")) < 0) continue;
          found = current;
          return true;
        }
      }
      return false;
    });
    return found ? detailsOf(found) : null;
  }

  // Frames may carry open shadow roots, for example a declarative
  // <template shadowrootmode="open"> serialized from a web component. Layers,
  // hit testing and inspection follow what the browser renders: a host's
  // layers are its shadow root's children and a slot's layers are the
  // elements assigned to it. Ordinary documents are unchanged.
  function shadowRootOf(element) {
    var root = element && element.shadowRoot;
    return root && root.mode === "open" ? root : null;
  }

  function composedParentOf(node) {
    if (!node) return null;
    if (node.assignedSlot) return node.assignedSlot;
    if (node.parentElement) return node.parentElement;
    var parent = node.parentNode;
    return parent && parent.nodeType === 11 && parent.host ? parent.host : null;
  }

  function composedChildrenOf(element) {
    var root = shadowRootOf(element);
    if (root) return root.children;
    // Any assigned node, even whitespace text, replaces the fallback content.
    if (element.localName === "slot" && typeof element.assignedNodes === "function" && element.assignedNodes().length > 0) {
      return element.assignedElements();
    }
    return element.children;
  }

  /** The tree whose stylesheets style this element: its shadow root, or the
   * document. */
  function styleScopeOf(element) {
    var root = element && typeof element.getRootNode === "function" ? element.getRootNode() : null;
    return root && root.nodeType === 11 && root.host ? root : document;
  }

  function inShadowTree(element) {
    return styleScopeOf(element) !== document;
  }

  /** The box an element lays out in: slots are display: contents by default,
   * so assigned elements lay out in the slot's parent box. */
  function layoutParentOf(element) {
    var parent = composedParentOf(element);
    while (parent && ((parent.localName === "slot" && getComputedStyle(parent).display === "contents") || instanceRootOf(parent) === element)) {
      parent = composedParentOf(parent);
    }
    return parent;
  }

  /** The topmost element at a point in the rendered tree. Hit testing
   * retargets shadow content to its host, so descend through open roots. */
  function deepElementFromPoint(x, y) {
    var element = document.elementFromPoint(x, y);
    for (var depth = 0; element && depth < MAX_TREE_DEPTH; depth += 1) {
      var root = shadowRootOf(element);
      var inner = root && typeof root.elementFromPoint === "function" ? root.elementFromPoint(x, y) : null;
      if (!inner || inner === element || inner.getRootNode() !== root) break;
      element = inner;
    }
    return element;
  }

  /** Visit the elements at a point, topmost first, expanding each open host
   * in place, until visit returns true. A host's own hits are listed only
   * when the walk reaches it. */
  function visitElementsFromPoint(x, y, visit) {
    var seen = new Set();
    function walk(list, scope) {
      for (var index = 0; index < list.length; index += 1) {
        var element = list[index];
        if (seen.has(element)) continue;
        if (scope !== document && element.getRootNode() !== scope) continue;
        seen.add(element);
        var root = shadowRootOf(element);
        if (root && typeof root.elementsFromPoint === "function" && walk(root.elementsFromPoint(x, y), root)) return true;
        if (visit(element)) return true;
      }
      return false;
    }
    walk(document.elementsFromPoint(x, y), document);
  }

  function directText(element) {
    var pieces = [];
    for (var index = 0; index < element.childNodes.length; index += 1) {
      var node = element.childNodes[index];
      if (node.nodeType === Node.TEXT_NODE && node.textContent) {
        pieces.push(node.textContent);
      }
    }
    var text = pieces.join(" ").replace(/\s+/g, " ").trim();
    return text ? text.slice(0, 120) : null;
  }

  function textEditableOf(element) {
    return element.children.length === 0 && !shadowRootOf(element) &&
      !NON_TEXT_EDITABLE_TAGS.has(element.tagName.toLowerCase());
  }

  function editableTextOf(element) {
    return String(element.textContent || "").slice(0, 10000);
  }

  function typedSizingValue(element, property) {
    try {
      if (typeof element.computedStyleMap !== "function") return "";
      var value = element.computedStyleMap().get(property);
      return value ? String(value).trim().toLowerCase() : "";
    } catch (_error) {
      return "";
    }
  }

  function textSizingOf(element) {
    var computed = getComputedStyle(element);
    var widthValue = typedSizingValue(element, "width");
    var heightValue = typedSizingValue(element, "height");
    var intrinsicWidths = ["min-content", "max-content", "fit-content"];
    var inlineAutoDisplays = [
      "inline", "inline-block", "inline-flex", "inline-grid", "inline-table"
    ];
    var width = intrinsicWidths.indexOf(widthValue) >= 0
      ? widthValue
      : widthValue === "auto" && inlineAutoDisplays.indexOf(computed.display) >= 0
        ? "auto"
        : "fixed";
    var parent = layoutParentOf(element);
    var availableWidth = element.getBoundingClientRect().width;
    if (parent) {
      var parentStyle = getComputedStyle(parent);
      var left = parseFloat(parentStyle.paddingLeft) || 0;
      var right = parseFloat(parentStyle.paddingRight) || 0;
      availableWidth = Math.max(0, parent.clientWidth - left - right);
    }
    return {
      width: width,
      height: heightValue === "auto" ? "auto" : "fixed",
      availableWidth: Math.min(100000, availableWidth)
    };
  }

  function layerNameOf(element) {
    return (element.getAttribute("data-name") || "").replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
  }

  function nameOf(element) {
    var explicit =
      layerNameOf(element) ||
      element.getAttribute("aria-label") ||
      element.getAttribute("title") ||
      element.id ||
      directText(element);
    return explicit
      ? String(explicit).replace(/\s+/g, " ").trim().slice(0, 80)
      : element.tagName.toLowerCase();
  }

  /** "self" when the layer itself is hidden, "ancestor" when a layer around
   * it is, null when it shows. The same walk visibleOf always made. */
  function hiddenByOf(element, elementStyle) {
    var invisibleSelf = false;
    for (
      var current = element;
      current && current instanceof Element;
      current = composedParentOf(current)
    ) {
      var style = current === element && elementStyle
        ? elementStyle
        : getComputedStyle(current);
      var removed = current.hidden || style.display === "none";
      var invisible = style.visibility === "hidden" || style.visibility === "collapse";
      if (current === element) {
        if (removed) return "self";
        // Visibility inherits, so the layer's own hidden value can come from
        // a layer around it: keep walking to see.
        if (invisible) invisibleSelf = true;
        continue;
      }
      if (removed || invisible) return "ancestor";
    }
    return invisibleSelf ? "self" : null;
  }

  function visibleOf(element, elementStyle) {
    return hiddenByOf(element, elementStyle) === null;
  }

  function rectOf(element) {
    var rect = layerBoxOf(element).getBoundingClientRect();
    return {
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    };
  }

  function stylesOf(computed, authoredProperties) {
    var styles = {};
    var knownProperties = new Set();
    var styleCount = 0;
    for (var index = 0; index < STYLE_PROPERTIES.length; index += 1) {
      var property = STYLE_PROPERTIES[index];
      styles[property] = computed[property] || "";
      knownProperties.add(cssPropertyName(property));
      styleCount += 1;
    }
    // The curated catalog keeps pointer/read payloads bounded, while directly
    // authored declarations may use any browser-supported property or custom
    // token. Include those computed values as canonical CSS keys so the CSS
    // inspector can faithfully round-trip them without expanding the snapshot
    // to every browser default.
    for (var authoredIndex = 0; authoredIndex < authoredProperties.length; authoredIndex += 1) {
      var authoredProperty = authoredProperties[authoredIndex];
      if (knownProperties.has(authoredProperty)) continue;
      if (styleCount >= MAX_STYLE_SNAPSHOT_PROPERTIES) break;
      styles[authoredProperty] = computed.getPropertyValue(authoredProperty) || "";
      knownProperties.add(authoredProperty);
      styleCount += 1;
    }
    return styles;
  }

  /** Every finite number in a CSS value, in author order. Computed transform,
   * rotate, scale, and transform-origin values are already resolved to
   * matrices, canonical angles, and pixels, so no unit resolution is needed. */
  function cssNumbers(value) {
    var parts = String(value == null ? "" : value).match(
      /-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi
    );
    if (!parts) return null;
    var result = [];
    for (var index = 0; index < parts.length; index += 1) {
      var parsed = parseFloat(parts[index]);
      if (!isFinite(parsed)) return null;
      result.push(parsed);
    }
    return result;
  }

  /** Compose two 2D linear parts in CSS matrix order (a, b, c, d). Translation
   * is deliberately dropped: it never changes an element's orientation, and the
   * bounding-box inversion in boxOf recovers it exactly. */
  function multiplyLinear(outer, inner) {
    return [
      outer[0] * inner[0] + outer[2] * inner[1],
      outer[1] * inner[0] + outer[3] * inner[1],
      outer[0] * inner[2] + outer[2] * inner[3],
      outer[1] * inner[2] + outer[3] * inner[3]
    ];
  }

  function linearOfTransform(value) {
    var trimmed = String(value || "").trim();
    if (!trimmed || trimmed === "none") return LINEAR_IDENTITY;
    var numbers = cssNumbers(trimmed);
    if (!numbers) return null;
    if (trimmed.indexOf("matrix3d(") === 0) {
      if (numbers.length !== 16) return null;
      var flat =
        numbers[2] === 0 && numbers[3] === 0 && numbers[6] === 0 &&
        numbers[7] === 0 && numbers[8] === 0 && numbers[9] === 0 &&
        numbers[10] === 1 && numbers[11] === 0 && numbers[14] === 0 &&
        numbers[15] === 1;
      if (!flat) return null;
      return [numbers[0], numbers[1], numbers[4], numbers[5]];
    }
    if (trimmed.indexOf("matrix(") !== 0 || numbers.length !== 6) return null;
    return [numbers[0], numbers[1], numbers[2], numbers[3]];
  }

  /** The individual CSS rotate property, which Tailwind's rotate utilities
   * emit and computed transform never reports. */
  function linearOfRotate(value) {
    var trimmed = String(value || "").trim();
    if (!trimmed || trimmed === "none") return LINEAR_IDENTITY;
    if (/[xy]/i.test(trimmed)) return null;
    var numbers = cssNumbers(trimmed);
    if (!numbers || (numbers.length !== 1 && numbers.length !== 4)) return null;
    if (
      numbers.length === 4 &&
      !(numbers[0] === 0 && numbers[1] === 0 && numbers[2] === 1)
    ) {
      return null;
    }
    var degrees = numbers[numbers.length - 1];
    if (/rad/i.test(trimmed)) degrees = (degrees * 180) / Math.PI;
    else if (/turn/i.test(trimmed)) degrees = degrees * 360;
    else if (/grad/i.test(trimmed)) degrees = (degrees * 360) / 400;
    var radians = (degrees * Math.PI) / 180;
    return [Math.cos(radians), Math.sin(radians), -Math.sin(radians), Math.cos(radians)];
  }

  /** The individual CSS scale property, likewise invisible to computed
   * transform. */
  function linearOfScale(value) {
    var trimmed = String(value || "").trim();
    if (!trimmed || trimmed === "none") return LINEAR_IDENTITY;
    var numbers = cssNumbers(trimmed);
    if (!numbers || numbers.length < 1 || numbers.length > 3) return null;
    var unit = trimmed.indexOf("%") >= 0 ? 0.01 : 1;
    if (numbers.length === 3 && numbers[2] * unit !== 1) return null;
    return [
      numbers[0] * unit,
      0,
      0,
      (numbers.length > 1 ? numbers[1] : numbers[0]) * unit
    ];
  }

  function ownLinearOf(computed) {
    var matrix = linearOfTransform(computed.transform);
    var rotate = linearOfRotate(computed.rotate);
    var scale = linearOfScale(computed.scale);
    if (!matrix || !rotate || !scale) return null;
    // Individual properties apply before transform: translate, rotate, scale.
    return multiplyLinear(multiplyLinear(rotate, scale), matrix);
  }

  /** The element's own orientation composed with every ancestor's, so a layer
   * inside a rotated container reports the rotation the user sees. Returns null
   * when any link in the chain is not a 2D transform. */
  function accumulatedLinearOf(element) {
    var linear = LINEAR_IDENTITY;
    var depth = 0;
    for (
      var node = element;
      node && node.nodeType === 1 && depth < MAX_TRANSFORM_CHAIN;
      node = composedParentOf(node)
    ) {
      depth += 1;
      var computed = getComputedStyle(node);
      if ((computed.perspective && computed.perspective !== "none") || (computed.zoom && computed.zoom !== "1" && computed.zoom !== "normal")) return null;
      // Transforms do not apply to non-replaced inline boxes.
      if (computed.display === "inline") continue;
      var own = ownLinearOf(computed);
      if (!own) return null;
      linear = multiplyLinear(own, linear);
    }
    return linear;
  }

  function computedEdgeTotal(computed, properties) {
    var total = 0;
    for (var index = 0; index < properties.length; index += 1) {
      var parsed = parseFloat(computed[properties[index]]);
      if (isFinite(parsed)) total += parsed;
    }
    return total;
  }

  /** Chromium resolves computed width and height against the element's own
   * box-sizing,
   * so a content-box element needs its padding and border added back to reach
   * the border box the selection outline traces. */
  function borderBoxSizeOf(computed) {
    var width = parseFloat(computed.width);
    var height = parseFloat(computed.height);
    if (!isFinite(width) || !isFinite(height) || width < 0 || height < 0) {
      return null;
    }
    if (computed.boxSizing !== "border-box") {
      width += computedEdgeTotal(computed, [
        "paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"
      ]);
      height += computedEdgeTotal(computed, [
        "paddingTop", "paddingBottom", "borderTopWidth", "borderBottomWidth"
      ]);
    }
    return { width: width, height: height };
  }

  function roundedGeometry(value) {
    var result = Math.round(value * 1000000) / 1000000;
    return result === 0 ? 0 : result;
  }

  function boxOf(element, computed, rect) {
    var size = borderBoxSizeOf(computed);
    var width = size ? size.width : rect.width;
    var height = size ? size.height : rect.height;
    var origin = cssNumbers(computed.transformOrigin);
    var originX = origin && origin.length > 0 ? origin[0] : width / 2;
    var originY = origin && origin.length > 1 ? origin[1] : height / 2;
    var box = {
      x: rect.x,
      y: rect.y,
      width: width,
      height: height,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      originX: roundedGeometry(width > 0 ? originX / width : 0.5),
      originY: roundedGeometry(height > 0 ? originY / height : 0.5)
    };
    var linear = size ? accumulatedLinearOf(element) : null;
    if (!linear) return box;
    var a = linear[0], b = linear[1], c = linear[2], d = linear[3];
    var determinant = a * d - b * c;
    var scaleX = Math.sqrt(a * a + b * b);
    // A collapsed or skewed chain cannot be represented by an oriented box.
    if (determinant === 0 || scaleX <= 0) return box;
    if (Math.abs((a * c + b * d) / (scaleX * scaleX)) > 0.0005) return box;
    // The transform maps the box's own origin to the affine translation, so the
    // bounding box's minimum corner recovers where that origin landed.
    var minX = Math.min(0, a * width, a * width + c * height, c * height);
    var minY = Math.min(0, b * width, b * width + d * height, d * height);
    box.x = roundedGeometry(rect.x - minX);
    box.y = roundedGeometry(rect.y - minY);
    if (determinant < 0) {
      // Reflect the local Y axis to describe the same four painted corners
      // with positive extents, as required by the host's rectangle contract.
      box.x = roundedGeometry(box.x + c * height);
      box.y = roundedGeometry(box.y + d * height);
      box.originY = roundedGeometry(1 - box.originY);
      determinant = -determinant;
    }
    box.width = roundedGeometry(width);
    box.height = roundedGeometry(height);
    box.rotation = roundedGeometry((Math.atan2(b, a) * 180) / Math.PI);
    box.scaleX = roundedGeometry(scaleX);
    box.scaleY = roundedGeometry(determinant / scaleX);
    return box;
  }

  function cssPropertyName(property) {
    if (property.indexOf("--") === 0) return property;
    return property
      .replace(/([A-Z])/g, "-$1")
      .replace(/^ms-/, "-ms-")
      .toLowerCase();
  }

  function declarationProperties(style) {
    var declarations = [];
    if (!style) return declarations;
    // CSSOM enumeration may expand authored shorthands into longhands. Parsing
    // normalized declaration text preserves padding as padding, while a real
    // background-color cannot turn into a synthetic background shorthand.
    var text = String(style.cssText || "");
    var parts = [];
    var current = "";
    var depth = 0;
    var quote = "";
    for (var textIndex = 0; textIndex < text.length; textIndex += 1) {
      var character = text[textIndex];
      if (quote) {
        current += character;
        if (character === quote && text[textIndex - 1] !== "\\") quote = "";
        continue;
      }
      if (character === '"' || character === "'") quote = character;
      if (character === "(") depth += 1;
      if (character === ")") depth = Math.max(0, depth - 1);
      if (character === ";" && depth === 0) {
        if (current.trim()) parts.push(current);
        current = "";
      } else {
        current += character;
      }
    }
    if (current.trim()) parts.push(current);
    for (var index = 0; index < parts.length; index += 1) {
      var colon = parts[index].indexOf(":");
      if (colon < 1) continue;
      var property = cssPropertyName(parts[index].slice(0, colon).trim());
      if (
        property.length <= 64 &&
        /^(?:--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(property)
      ) {
        declarations.push(property);
      }
    }
    return declarations;
  }

  /** Record exactly the physical sides a box's insets pin. The computed value
   * of an auto inset on a positioned box is its used length, and neither a
   * shorthand nor a losing rule says which side won, so constraint readers
   * get the cascade's answer: the typed computed value keeps \`auto\`. */
  function recordInsetPins(element, authored) {
    var sides = ["top", "right", "bottom", "left"];
    if (typeof element.computedStyleMap === "function") {
      try {
        var map = element.computedStyleMap();
        sides.forEach(function (side) {
          var value = map.get(side);
          if (!value) return;
          if (String(value) === "auto") authored.delete(side);
          else authored.add(side);
        });
        // Shorthands are resolved into the sides above; logical longhands stay
        // as the provenance they are.
        ["inset", "inset-inline", "inset-block"].forEach(function (shorthand) {
          authored.delete(shorthand);
        });
        return;
      } catch (_error) {
        // Fall back to the inline declaration below.
      }
    }
    if (!authored.has("inset")) return;
    sides.forEach(function (side) {
      var value = element.style.getPropertyValue(side).trim();
      if (value && value !== "auto") authored.add(side);
    });
  }

  /** Where a fixed box is positioned from: the nearest ancestor that creates a
   * containing block for fixed descendants (transform, filter, perspective,
   * containment), or the viewport when none does. */
  function fixedContainingBlockOf(element) {
    var containingParent = composedParentOf(element);
    for (var current = containingParent; current && current !== document.documentElement; current = composedParentOf(current)) {
      var style = getComputedStyle(current);
      var contain = style.contain || "";
      var willChange = style.willChange || "";
      if (
        (style.transform && style.transform !== "none") ||
        (style.filter && style.filter !== "none") ||
        (style.perspective && style.perspective !== "none") ||
        (style.backdropFilter && style.backdropFilter !== "none") ||
        /paint|layout|strict|content/.test(contain) ||
        /transform|filter|perspective/.test(willChange)
      ) {
        return current === containingParent ? "parent" : "ancestor";
      }
    }
    return "viewport";
  }

  function authoredStylePropertiesOf(element) {
    return authoredStyleClassesOf(element).properties.slice();
  }

  /** Authored properties reaching this element only through rules that do
   * not name it (see complexTargetsElement): shared resets and element
   * defaults rather than this layer's own design. */
  function baseStylePropertiesOf(element) {
    return authoredStyleClassesOf(element).base.slice();
  }

  function authoredStyleClassesOf(element) {
    var cached = authoredStylePropertiesCache.get(element);
    if (cached && cached.inline === element.style.cssText) return cached;
    var authored = new Set(declarationProperties(element.style));
    var targeted = new Set(authored);
    var rules = cascadeRules(styleScopeOf(element)).rules;
    for (var ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
      var rule = rules[ruleIndex];
      // A nested rule's selector is relative to its parent rule.
      if (!rule.active || rule.selector === null || rule.declared.length === 0) continue;
      var matches = false;
      try { matches = element.matches(rule.match || rule.selector); } catch (_error) { matches = false; }
      if (!matches) continue;
      var targets = ruleTargetsElement(element, rule);
      for (var propertyIndex = 0; propertyIndex < rule.declared.length; propertyIndex += 1) {
        authored.add(rule.declared[propertyIndex]);
        if (targets) targeted.add(rule.declared[propertyIndex]);
      }
    }
    // Sides pinned through an inset shorthand belong to the declaration that
    // named it.
    var insetTargeted = targeted.has("inset") || targeted.has("inset-inline") || targeted.has("inset-block");
    recordInsetPins(element, authored);
    var result = Array.from(authored).slice(0, 128);
    var base = result.filter(function (property) {
      return !targeted.has(property) && !(insetTargeted && /^(?:top|right|bottom|left)$/.test(property));
    });
    var entry = { inline: element.style.cssText, properties: result, base: base };
    authoredStylePropertiesCache.set(element, entry);
    return entry;
  }

  // ── Winning authored declarations ─────────────────────────
  // The inspector shows what an author wrote (var(--primary-button-bg)), not
  // only the computed color. For each authored property this finds the
  // cascade's winner among the element's style attribute and the active rules
  // that match it: importance, then the style attribute, then cascade layers
  // (reversed for !important), then specificity, then order of appearance.
  // Nesting and element-dependent conditions are conservative candidates:
  // if one can set the property, fall back to the browser's computed value.

  function styleOriginOf(sheet) {
    var node = sheet && sheet.ownerNode;
    if (!node || typeof node.getAttribute !== "function") return { origin: "frame" };
    var sourceId = node.getAttribute("data-zeros-style-source");
    if (sourceId) return { origin: "source", sourceId: sourceId.slice(0, 64) };
    var file = node.getAttribute("data-zeros-source");
    if (file) return { origin: "linked", file: file.slice(0, 256) };
    var component = node.getAttribute("data-zeros-component");
    if (component) return { origin: "frame", component: component.slice(0, ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.component}) };
    return { origin: "frame" };
  }

  // The engine limits a component's style element to its instances by
  // wrapping each selector (scopeDesignComponentStyle in the engine's
  // components.ts); this reads the selector back as it was authored.
  function authoredComponentSelector(selector, component) {
    if (!component || !selector || selector.indexOf(":where(zd-") < 0) return selector;
    var host = "zd-" + component;
    var within = "):where(" + host + ", " + host + " *)";
    var root = ", " + host + "):where(" + host + ")";
    return splitTopLevel(selector, ",").map(function (complex) {
      if (complex.indexOf(":is(") !== 0) return complex;
      if (complex.slice(-root.length) === root) return complex.slice(4, -root.length);
      var end = complex.lastIndexOf(within);
      if (end < 0) return complex;
      var subject = complex.slice(4, end);
      var tail = complex.slice(end + within.length);
      if (tail && /[\s>+~]:where\(\*\)$/.test(subject)) subject = subject.slice(0, -":where(*)".length);
      return (subject === "*" && tail ? "" : subject) + tail;
    }).join(", ");
  }

  function splitTopLevel(text, separator) {
    var parts = [];
    var depth = 0;
    var quote = "";
    var start = 0;
    for (var index = 0; index < text.length; index += 1) {
      var character = text[index];
      if (character === "\\") { index += 1; continue; }
      if (quote) { if (character === quote) quote = ""; continue; }
      if (character === '"' || character === "'") { quote = character; continue; }
      if (character === "(" || character === "[") depth += 1;
      else if (character === ")" || character === "]") depth = Math.max(0, depth - 1);
      else if (character === separator && depth === 0) {
        parts.push(text.slice(start, index));
        start = index + 1;
      }
    }
    parts.push(text.slice(start));
    return parts.map(function (part) { return part.trim(); }).filter(Boolean);
  }

  function identifierEnd(text, index) {
    while (index < text.length) {
      var code = text.charCodeAt(index);
      if (text[index] === "\\") {
        // A hex escape runs up to six digits and swallows one space.
        var hex = 0;
        while (hex < 6 && /[0-9a-fA-F]/.test(text[index + 1 + hex] || "")) hex += 1;
        index += hex > 0 ? 1 + hex + (/\s/.test(text[index + 1 + hex] || "") ? 1 : 0) : 2;
        continue;
      }
      if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 95 || code >= 128) {
        index += 1;
        continue;
      }
      break;
    }
    return index;
  }

  function closingIndex(text, index, open, close) {
    var depth = 0;
    var quote = "";
    for (var cursor = index; cursor < text.length; cursor += 1) {
      var character = text[cursor];
      if (character === "\\") { cursor += 1; continue; }
      if (quote) { if (character === quote) quote = ""; continue; }
      if (character === '"' || character === "'") { quote = character; continue; }
      if (character === open) depth += 1;
      else if (character === close) {
        depth -= 1;
        if (depth === 0) return cursor;
      }
    }
    return text.length - 1;
  }

  function compareSpecificity(left, right) {
    for (var index = 0; index < 3; index += 1) {
      if (left[index] !== right[index]) return left[index] > right[index] ? 1 : -1;
    }
    return 0;
  }

  function maxListSpecificity(list) {
    var best = [0, 0, 0];
    splitTopLevel(list, ",").forEach(function (selector) {
      var specificity = selectorSpecificity(selector);
      if (compareSpecificity(specificity, best) > 0) best = specificity;
    });
    return best;
  }

  /** Selectors Level 4 specificity of one complex selector. */
  function selectorSpecificity(selector) {
    var text = String(selector);
    var a = 0, b = 0, c = 0;
    var index = 0;
    while (index < text.length) {
      var character = text[index];
      if (character === "#") { a += 1; index = identifierEnd(text, index + 1); continue; }
      if (character === ".") { b += 1; index = identifierEnd(text, index + 1); continue; }
      if (character === "[") { b += 1; index = closingIndex(text, index, "[", "]") + 1; continue; }
      if (character === ":") {
        var pseudoElement = text[index + 1] === ":";
        var start = index + (pseudoElement ? 2 : 1);
        var end = identifierEnd(text, start);
        var name = text.slice(start, end).toLowerCase();
        var argument = null;
        index = end;
        if (text[index] === "(") {
          var close = closingIndex(text, index, "(", ")");
          argument = text.slice(index + 1, close);
          index = close + 1;
        }
        if (pseudoElement || name === "before" || name === "after" || name === "first-line" || name === "first-letter") { c += 1; continue; }
        if (name === "where") continue;
        if (name === "is" || name === "not" || name === "has" || name === "matches" || name === "-webkit-any") {
          var inner = maxListSpecificity(argument || "");
          a += inner[0]; b += inner[1]; c += inner[2];
          continue;
        }
        b += 1;
        if ((name === "nth-child" || name === "nth-last-child") && argument) {
          var ofIndex = argument.toLowerCase().indexOf(" of ");
          if (ofIndex >= 0) {
            var filtered = maxListSpecificity(argument.slice(ofIndex + 4));
            a += filtered[0]; b += filtered[1]; c += filtered[2];
          }
        }
        continue;
      }
      var code = text.charCodeAt(index);
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128 || character === "\\") {
        var typeEnd = identifierEnd(text, index);
        // A namespace prefix (ns|type) contributes only its type.
        if (text[typeEnd] !== "|") c += 1;
        index = typeEnd;
        continue;
      }
      index += 1;
    }
    return [a, b, c];
  }

  var cascadeRuleIndex = null;
  /** The one layer held in a state, its copied rules and their originals;
   * null at rest. */
  var heldState = null;
  /** The directory's default theme, as the host last named it with setTheme:
   * undefined until it does, null when the default theme has no name. */
  var defaultTheme = undefined;
  /** True while a held state is set aside, so reads in that span are Default's. */
  var heldStateAside = false;
  var HELD_STATE_RELEASES = ["previewStyles", "previewLayout", "restoreGeneration", "previewHistory", "commitStyles", "commitStructure", "previewStructure", "previewText", "previewMotion", "previewStylesheet", "previewInsert", "setNodeVisibility", "setPlayback"];
  var longhandsByShorthand = new Map();

  /** Every active style rule in document order with its layer position,
   * origin and declared property names. Custom-property declarations are
   * indexed by name so token lookups touch only the rules that set them. */
  function cascadeRules(scope) {
    if (!cascadeRuleIndex) cascadeRuleIndex = new Map();
    var cachedIndex = cascadeRuleIndex.get(scope);
    if (cachedIndex) return cachedIndex;
    var rules = [];
    var customRules = new Map();
    var themed = [];
    var stateRules = [];
    var themeNames = new Set();
    var themeProperties = new Set();
    var siblingsByParent = new Map();
    var anonymousLayers = 0;
    function layerPosition(parentKey, parentPath, dottedName) {
      var key = parentKey;
      var path = parentPath.slice();
      dottedName.split(".").forEach(function (segment) {
        var siblings = siblingsByParent.get(key);
        if (!siblings) { siblings = new Map(); siblingsByParent.set(key, siblings); }
        if (!siblings.has(segment)) siblings.set(segment, siblings.size);
        path.push(siblings.get(segment));
        key = key + "\u0000" + segment;
      });
      return { key: key, path: path };
    }
    // context: the conditions, layer and nesting a rule list sits in. A
    // nested rule one level under a rule with one plain selector resolves its
    // & against that selector (Tailwind writes its variants this way); deeper
    // nesting keeps only its property footprint, as before. A rule is grouped
    // inside any at-rule or nested in another rule: the engine edits only
    // top-level rules outside every at-rule, so neither is the layer's own.
    function visit(list, context) {
      for (var index = 0; index < list.length; index += 1) {
        var rule = list[index];
        var kind = rule.constructor && rule.constructor.name;
        if ((rule.type === CSSRule.STYLE_RULE && rule.selectorText && rule.style) || (context.nested && kind === "CSSNestedDeclarations" && rule.style)) {
          var declared = declarationProperties(rule.style);
          var selector = null;
          var matchSelector = null;
          if (kind === "CSSNestedDeclarations") selector = context.parent;
          else if (!context.nested) {
            selector = authoredComponentSelector(rule.selectorText, context.origin.component);
            if (selector !== rule.selectorText) matchSelector = rule.selectorText;
          }
          else if (context.depth === 1 && context.parent) selector = resolveNestedSelector(rule.selectorText, context.parent);
          // A nested selector that cannot be resolved is relative to its
          // parent, so element.matches() cannot establish applicability or
          // specificity. Keep its property footprint rather than silently
          // selecting a losing outer rule.
          var entry = { rule: rule, selector: selector, match: matchSelector, uncertain: context.uncertain || selector === null, active: context.active, layer: context.layer.path, order: rules.length, origin: context.origin, declared: declared, shadow: scope !== document, grouped: context.grouped || context.nested, chain: context.chain, anonymousLayer: context.anonymous };
          var copied = heldState && heldState.copies.get(rule);
          if (copied) {
            entry.origin = copied.entry.origin;
            entry.reportSelector = copied.entry.reportSelector || copied.entry.selector;
            entry.state = copied.state;
            entry.original = copied.entry;
            // A copy is never source the editor could change.
            entry.grouped = true;
          }
          rules.push(entry);
          if (selector && STATE_HINT.test(selector)) stateRules.push(entry);
          // Theme-scoped rules that set real properties; a theme's tokens
          // need no second look, the computed token value already follows it.
          if (entry.selector && entry.selector.indexOf("data-zd-theme") >= 0 && declared.some(function (property) { return property.indexOf("--") !== 0; })) {
            entry.themed = true;
            themed.push(entry);
            THEME_HOOK.lastIndex = 0;
            for (var hook = THEME_HOOK.exec(entry.selector); hook; hook = THEME_HOOK.exec(entry.selector)) themeNames.add(hook[1]);
            // A shorthand sets its longhands too; those are what fields ask about.
            declared.forEach(function (property) {
              if (property.indexOf("--") === 0) return;
              themeProperties.add(property);
              longhandsOf(property).forEach(function (longhand) { themeProperties.add(longhand); });
            });
          }
          declared.forEach(function (property) {
            if (property.indexOf("--") !== 0) return;
            var list = customRules.get(property);
            if (!list) { list = []; customRules.set(property, list); }
            list.push(entry);
          });
          if (rule.cssRules && kind !== "CSSNestedDeclarations") {
            visit(rule.cssRules, {
              active: context.active,
              layer: context.layer,
              origin: context.origin,
              uncertain: context.uncertain,
              nested: true,
              depth: context.nested ? context.depth + 1 : 1,
              parent: (matchSelector || selector) && splitTopLevel(matchSelector || selector, ",").length === 1 ? matchSelector || selector : null,
              chain: context.chain,
              anonymous: context.anonymous,
              grouped: context.grouped,
            });
          }
        } else if (kind === "CSSLayerStatementRule" && rule.nameList) {
          for (var name = 0; name < rule.nameList.length; name += 1) layerPosition(context.layer.key, context.layer.path, rule.nameList[name]);
        } else if (kind === "CSSLayerBlockRule") {
          anonymousLayers += 1;
          visit(rule.cssRules || [], Object.assign({}, context, {
            layer: layerPosition(context.layer.key, context.layer.path, rule.name || "\u0001" + anonymousLayers),
            chain: rule.name ? context.chain.concat([{ type: "layer", text: rule.name }]) : context.chain,
            anonymous: context.anonymous || !rule.name,
            grouped: true,
          }));
        } else if (rule.cssRules) {
          // Media/supports are document-wide. Container queries, scopes and
          // other groups need evidence this resolver does not have per element.
          var knownCondition = rule.type === CSSRule.MEDIA_RULE || rule.type === CSSRule.SUPPORTS_RULE;
          visit(rule.cssRules, Object.assign({}, context, {
            active: context.active && conditionalRuleActive(rule),
            uncertain: context.uncertain || !knownCondition,
            chain: knownCondition
              ? context.chain.concat([{ type: rule.type === CSSRule.MEDIA_RULE ? "media" : "supports", text: rule.conditionText || (rule.media && rule.media.mediaText) || "" }])
              : context.chain,
            grouped: true,
          }));
        }
      }
    }
    for (var sheetIndex = 0; sheetIndex < scope.styleSheets.length; sheetIndex += 1) {
      var sheet = scope.styleSheets[sheetIndex];
      if (sheet.disabled) continue;
      try {
        visit(sheet.cssRules || [], { active: true, layer: { key: "", path: [] }, origin: styleOriginOf(sheet), uncertain: false, nested: false, depth: 0, parent: null, chain: [], anonymous: false, grouped: false });
      } catch (_error) {
        // Inaccessible sheets cannot provide trustworthy provenance.
      }
    }
    var built = { rules: rules, customRules: customRules, themed: themed, stateRules: stateRules, themeNames: themeNames, themeProperties: themeProperties, others: new Map() };
    cascadeRuleIndex.set(scope, built);
    return built;
  }

  /** Positive when left's layer outranks right's for normal declarations.
   * Unlayered styles follow every sublayer of their parent. */
  function compareLayers(left, right) {
    for (var index = 0; ; index += 1) {
      var leftIndex = index < left.length ? left[index] : Infinity;
      var rightIndex = index < right.length ? right[index] : Infinity;
      if (leftIndex !== rightIndex) return leftIndex > rightIndex ? 1 : -1;
      if (leftIndex === Infinity) return 0;
    }
  }

  function specificityFor(element, match) {
    var entry = match.entry;
    // A matching single selector's specificity is its own.
    var branches = matchedBranches(element, match);
    if (!branches) return entry.complexes.length === 1 ? selectorSpecificity(entry.complexes[0]) : maxListSpecificity(entry.selector);
    var best = null;
    branches.forEach(function (branch) {
      var specificity = selectorSpecificity(entry.complexes[branch]);
      if (!best || compareSpecificity(specificity, best) > 0) best = specificity;
    });
    return best || maxListSpecificity(entry.selector);
  }

  function matchingEntries(element, entries) {
    var result = [];
    for (var index = 0; index < entries.length; index += 1) {
      var entry = entries[index];
      if (!entry.active) continue;
      var matches = entry.selector === null;
      try { if (!matches) matches = element.matches(entry.match || entry.selector); } catch (_error) { matches = false; }
      if (matches) result.push({ entry: entry, specificity: null });
    }
    return result;
  }

  function longhandsOf(property) {
    if (property.indexOf("--") === 0) return [];
    var cached = longhandsByShorthand.get(property);
    if (cached) return cached;
    var probe = document.createElement("div").style;
    var longhands = [];
    try {
      probe.setProperty(property, "inherit");
      for (var index = 0; index < probe.length; index += 1) {
        if (probe[index] !== property) longhands.push(probe[index]);
      }
    } catch (_error) {
      longhands = [];
    }
    longhandsByShorthand.set(property, longhands);
    return longhands;
  }

  function outranks(candidate, current, element) {
    if (candidate.important !== current.important) return candidate.important;
    if (!!candidate.inline !== !!current.inline) return !!candidate.inline;
    if (candidate.inline) return false;
    var layers = compareLayers(candidate.match.entry.layer, current.match.entry.layer);
    if (layers !== 0) return candidate.important ? layers < 0 : layers > 0;
    if (!candidate.match.specificity) candidate.match.specificity = specificityFor(element, candidate.match);
    if (!current.match.specificity) current.match.specificity = specificityFor(element, current.match);
    var specificity = compareSpecificity(candidate.match.specificity, current.match.specificity);
    if (specificity !== 0) return specificity > 0;
    return candidate.match.entry.order > current.match.entry.order;
  }

  function declarationValue(style, property, declared) {
    var value = style.getPropertyValue(property);
    var important = style.getPropertyPriority(property) === "important";
    if (!value) {
      // CSSOM leaves a var()-based shorthand's longhands empty, including in
      // style attributes. Its unknown value still competes in the cascade.
      var shorthand = (declared || declarationProperties(style)).filter(function (name) {
        return name !== property && longhandsOf(name).indexOf(property) >= 0 && style.getPropertyValue(name).indexOf("var(") >= 0;
      })[0];
      if (!shorthand) return null;
      value = null;
      important = style.getPropertyPriority(shorthand) === "important";
    }
    return { value: value === null ? null : value.trim(), important: important };
  }

  /** The winning declaration of one property. A rule that sets it through a
   * var()-based shorthand competes with an unknown value, so the inspector
   * never claims a value the browser could not expand. */
  function winningDeclaration(element, property, matches, without) {
    // With without (the inline style, or one rule), the best declaration
    // once that one is gone: what the layer's own declaration replaced.
    var inlineStyle = without && without.inline ? without.sourceStyle : element.style;
    var inline = inlineStyle ? declarationValue(inlineStyle, property, null) : null;
    if ((!inline || inline.value === null) && inlineStyle && without && without.inline) {
      var longhands = longhandsOf(property);
      var baseline = declarationProperties(inlineStyle).filter(function (name) {
        return longhands.indexOf(name) >= 0 || (name !== property && longhandsOf(name).indexOf(property) >= 0);
      });
      if (baseline.length) inline = { value: baseline.map(function (name) {
        return name + ": " + inlineStyle.getPropertyValue(name).trim() + (inlineStyle.getPropertyPriority(name) ? " !important" : "");
      }).join("; "), important: baseline.some(function (name) { return inlineStyle.getPropertyPriority(name) === "important"; }) };
      else inline = null;
    }
    var best = inline ? { inline: true, value: inline.value, important: inline.important,
      sourceInline: !!(without && without.inline) || !ownsInlineProperty(element, property) } : null;
    for (var index = 0; index < matches.length; index += 1) {
      var match = matches[index];
      if (without && match.entry === without.entry) continue;
      var declaration = declarationValue(match.entry.rule.style, property, match.entry.declared);
      if (!declaration) continue;
      var candidate = { match: match, value: declaration.value, important: declaration.important };
      if (match.entry.uncertain) {
        candidate.value = null;
        return candidate;
      }
      if (!best || outranks(candidate, best, element)) best = candidate;
    }
    if (!best && without && without.inline && without.sourceStyle) return { inline: true, sourceInline: true, value: "", important: false };
    return best;
  }

  function originOfWinner(winner) {
    if (winner.sourceInline) return { origin: "frame" };
    if (winner.inline) return { origin: "inline" };
    var origin = winner.match.entry.origin;
    var result = { origin: origin.origin };
    if (origin.sourceId) result.sourceId = origin.sourceId;
    if (origin.file) result.file = origin.file;
    if (origin.component) result.component = origin.component;
    return result;
  }

  /** The last compound of a complex selector: what names the element itself,
   * after any ancestor or sibling context. */
  function lastCompound(complex) {
    // Scanned forward so an escape such as \31 (a class starting with a
    // digit, as CSSOM writes 2xl:) keeps its terminating space.
    var depth = 0;
    var start = 0;
    for (var index = 0; index < complex.length; index += 1) {
      var character = complex[index];
      if (character === "\\") {
        var hex = 0;
        while (hex < 6 && /[0-9a-fA-F]/.test(complex[index + 1 + hex] || "")) hex += 1;
        index += hex > 0 ? hex + (/\s/.test(complex[index + hex + 1] || "") ? 1 : 0) : 1;
        continue;
      }
      if (character === "(" || character === "[") depth += 1;
      else if (character === ")" || character === "]") depth = Math.max(0, depth - 1);
      else if (depth === 0 && /[\s>+~]/.test(character)) start = index + 1;
    }
    return complex.slice(start);
  }

  /** Whether one complex selector names the element it matches: by class,
   * id, attribute or state; by tag under such a context (.card > p); or by
   * tag in a shadow root's own stylesheet, which styles only its component.
   * Universal selectors and bare tags in the document are shared resets and
   * element defaults. :where() contributes nothing, as in the cascade. */
  function complexTargetsElement(complex, shadow) {
    var subject = lastCompound(complex);
    var own = selectorSpecificity(subject);
    if (own[0] > 0 || own[1] > 0) return true;
    if (own[2] === 0) return false;
    if (shadow) return true;
    var context = selectorSpecificity(complex.slice(0, complex.length - subject.length));
    return context[0] > 0 || context[1] > 0;
  }

  /** Classified once per rule and generation: true or false when every
   * selector in the list agrees, otherwise the selectors that name their
   * element. */
  function ruleTargets(entry) {
    if (entry.targets !== undefined) return entry.targets;
    var complexes = splitTopLevel(entry.selector, ",");
    var naming = complexes.filter(function (complex) { return complexTargetsElement(complex, entry.shadow); });
    entry.targets = naming.length === 0 ? false : naming.length === complexes.length ? true : naming;
    return entry.targets;
  }

  /** Whether a matching rule names this element through any selector of its
   * list, whatever their order. */
  function ruleTargetsElement(element, entry) {
    var targets = ruleTargets(entry);
    if (typeof targets === "boolean") return targets;
    for (var index = 0; index < targets.length; index += 1) {
      try { if (element.matches(targets[index])) return true; } catch (_error) { /* An unsupported selector names nothing. */ }
    }
    return false;
  }

  function sameWinner(left, right) {
    if (!left || !right) return false;
    if (left.inline || right.inline) return !!left.inline && !!right.inline;
    return left.match.entry === right.match.entry;
  }

  /** The nearest element (this one or an ancestor) whose winning declaration
   * sets a custom property, and where that declaration lives. */
  function tokenOrigin(element, name, index) {
    var scope = styleScopeOf(element);
    var entries = index.customRules.get(name) || [];
    for (var current = element; current && current.nodeType === 1; current = composedParentOf(current)) {
      // Custom properties inherit across shadow boundaries; each ancestor's
      // own tree supplies the rules that can set them.
      var currentScope = styleScopeOf(current);
      if (currentScope !== scope) {
        scope = currentScope;
        entries = cascadeRules(scope).customRules.get(name) || [];
      }
      var winner = winningDeclaration(current, name, matchingEntries(current, entries));
      // An uncertain local override also prevents attributing the token to an
      // ancestor. The computed token value is still available to the inspector.
      if (winner) return winner.value === null ? null : originOfWinner(winner);
    }
    return null;
  }

  // ── Where a value comes from ──────────────────────────────
  // What a layer's own declaration replaced, which of its classes a rule
  // names, and a declaration another theme changes. Everything reuses the
  // matches the winners already found; the theme pass tests only the
  // theme-scoped rules whose subject classes the element carries.

  var OWN_RULE = /^\[\s*data-oid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*\]$/i;
  var THEME_HOOK = /\[\s*data-zd-theme\s*=\s*["']?([a-z][a-z0-9_-]{0,63})["']?\s*\]/g;

  /** A rule written for exactly this layer is as much its own as its style
   * attribute: the editor writes there when such a rule already sets it.
   * Inside @media, @supports or @layer the editor cannot remove it, so it is
   * one of the layer's rules, not its own change. */
  function ownRule(entry, oid) {
    return !entry.grouped && namesOwnLayer(entry, oid);
  }

  function namesOwnLayer(entry, oid) {
    if (!oid || !entry.selector) return false;
    if (entry.ownOid === undefined) {
      var found = OWN_RULE.exec(entry.selector.trim());
      entry.ownOid = found ? (found[1] || found[2] || found[3] || "") : null;
    }
    return entry.ownOid === oid;
  }

  function ownsWinner(winner, oid) {
    return winner.inline ? !winner.sourceInline : ownRule(winner.match.entry, oid);
  }

  var instanceInlineCache = new WeakMap();

  function instanceInlineStyles(element) {
    if (!element.hasAttribute("data-zd-part") || !partOwnerOf(element)) return null;
    var ownText = element.getAttribute("data-zd-own-style") || "";
    var sourceText = element.getAttribute("data-zd-source-style") ?? element.getAttribute("style") ?? "";
    var cached = instanceInlineCache.get(element);
    if (cached && cached.ownText === ownText && cached.sourceText === sourceText) return cached;
    var own = document.createElement("div").style;
    var source = document.createElement("div").style;
    own.cssText = ownText;
    source.cssText = sourceText;
    var styles = { own: own, source: source, ownText: ownText, sourceText: sourceText };
    instanceInlineCache.set(element, styles);
    return styles;
  }

  function ownsInlineProperty(element, property) {
    var styles = instanceInlineStyles(element);
    if (!styles) return true;
    var names = longhandsOf(property);
    if (!names.length) names = [property];
    return names.every(function (name) {
      var own = declarationValue(styles.own, name, null);
      var source = declarationValue(styles.source, name, null);
      return own && (!source || own.important || !source.important);
    });
  }

  /** The declaration Reset removes, as the engine picks it: the style
   * attribute's whenever it declares the property, otherwise the layer's one
   * rule. Null when that is not the winner (Reset would change nothing shown)
   * or two of the layer's rules set it (the engine refuses to choose). */
  function resetTargetOf(element, property, winner, matches, oid) {
    if (winner.inline) {
      var styles = instanceInlineStyles(element);
      return { inline: true, sourceStyle: styles ? styles.source : null };
    }
    if (declarationValue(element.style, property, null)) return null;
    for (var index = 0; index < matches.length; index += 1) {
      var entry = matches[index].entry;
      if (entry !== winner.match.entry && ownRule(entry, oid) && declarationValue(entry.rule.style, property, entry.declared)) return null;
    }
    return { entry: winner.match.entry };
  }

  function unescapeIdentifier(text) {
    return text.replace(/\\([0-9a-fA-F]{1,6}\s?|[\s\S])/g, function (_match, escaped) {
      if (/^[0-9a-fA-F]{1,6}\s?$/.test(escaped)) {
        var code = parseInt(escaped, 16);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return escaped;
    });
  }

  /** The class names in one compound selector, outside functional pseudo-
   * classes such as :not(). */
  function classNamesIn(compound) {
    var names = [];
    var depth = 0;
    for (var index = 0; index < compound.length; index += 1) {
      var character = compound[index];
      if (character === "\\") { index += 1; continue; }
      // An attribute selector names no class, whatever its value holds:
      // [href$=".pdf"], or a quoted "]".
      if (character === "[") {
        var quote = "";
        for (index += 1; index < compound.length; index += 1) {
          var inner = compound[index];
          if (inner === "\\") { index += 1; continue; }
          if (quote) { if (inner === quote) quote = ""; continue; }
          if (inner === '"' || inner === "'") { quote = inner; continue; }
          if (inner === "]") break;
        }
        continue;
      }
      if (character === "(") { depth += 1; continue; }
      if (character === ")") { depth = Math.max(0, depth - 1); continue; }
      if (character === "." && depth === 0) {
        var end = identifierEnd(compound, index + 1);
        if (end > index + 1) names.push(unescapeIdentifier(compound.slice(index + 1, end)));
        index = end - 1;
      }
    }
    return names;
  }

  /** Per complex selector of a rule, the classes its subject names; cached
   * per rule and generation. */
  function subjectClassSets(entry) {
    if (entry.subjectClassSets !== undefined) return entry.subjectClassSets;
    if (!entry.complexes) entry.complexes = entry.selector ? splitTopLevel(entry.selector, ",") : [];
    entry.subjectClassSets = entry.complexes.map(function (complex) { return classNamesIn(lastCompound(complex)); });
    return entry.subjectClassSets;
  }

  /** The indexes of a multi-selector rule's branches that match the element,
   * once per match; null for a single selector, which matched whole. */
  function matchedBranches(element, match) {
    var entry = match.entry;
    if (!entry.complexes) entry.complexes = entry.selector ? splitTopLevel(entry.selector, ",") : [];
    if (entry.complexes.length <= 1) return null;
    if (!match.branches) {
      match.branches = [];
      for (var branch = 0; branch < entry.complexes.length; branch += 1) {
        try { if (element.matches(entry.complexes[branch])) match.branches.push(branch); } catch (_error) { /* An unsupported branch names nothing. */ }
      }
    }
    return match.branches;
  }

  function subjectClassesOf(element, match) {
    var names = [];
    var sets = subjectClassSets(match.entry);
    var branches = matchedBranches(element, match);
    for (var set = 0; set < sets.length; set += 1) {
      if (branches && branches.indexOf(set) < 0) continue;
      for (var index = 0; index < sets[set].length; index += 1) {
        var name = sets[set][index];
        if (names.length < ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.subjectClasses} && name.length > 0 && name.length <= ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.className} && names.indexOf(name) < 0 && element.classList.contains(name)) names.push(name);
      }
    }
    return names;
  }

  /** Whether some complex selector of the rule could name this element by
   * its classes; a rule naming a class the element lacks cannot match. */
  function classesAllow(element, entry) {
    var sets = subjectClassSets(entry);
    for (var set = 0; set < sets.length; set += 1) {
      var allowed = true;
      for (var index = 0; index < sets[set].length && allowed; index += 1) allowed = element.classList.contains(sets[set][index]);
      if (allowed) return true;
    }
    return false;
  }

  /** The property name as the layer's own declaration wrote it: itself, or
   * the shorthand that sets it there. */
  function declaredNameOf(element, winner, property) {
    var names = winner.inline
      ? declarationProperties({ cssText: element.getAttribute("style") || "" })
      : winner.match.entry.declared;
    if (names.indexOf(property) >= 0) return property;
    for (var index = names.length - 1; index >= 0; index -= 1) {
      if (longhandsOf(names[index]).indexOf(property) >= 0) return names[index];
    }
    return null;
  }

  /** Other layers in this frame the rule matches; one query per rule and
   * generation. */
  function othersMatching(element, entry, index) {
    var total = index.others.get(entry);
    if (total === undefined) {
      total = 0;
      try {
        var found = styleScopeOf(element).querySelectorAll(entry.match || entry.selector);
        for (var position = 0; position < found.length; position += 1) {
          if (found[position].hasAttribute("data-oid")) total += 1;
        }
      } catch (_error) {
        total = 0;
      }
      index.others.set(entry, total);
    }
    var others = total - (element.hasAttribute("data-oid") ? 1 : 0);
    return Math.max(0, Math.min(${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.others}, others));
  }

  function tokenNamesIn(value) {
    var names = [];
    var pattern = /var\(\s*(--[A-Za-z0-9_-]{1,126})/g;
    for (var found = pattern.exec(value); found && names.length < ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.tokensPerValue}; found = pattern.exec(value)) {
      if (names.indexOf(found[1]) < 0) names.push(found[1]);
    }
    return names;
  }

  function replacedStyleOf(element, candidate, index, computed) {
    // A variable shorthand's longhand has no value of its own until substitution.
    if (candidate.value === null) return null;
    if (candidate.value.length > ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value}) return null;
    var entry = candidate.match && candidate.match.entry;
    var replaced = originOfWinner(candidate);
    replaced.value = candidate.value;
    if (candidate.important) replaced.important = true;
    if (entry && entry.selector) {
      replaced.selector = (entry.reportSelector || entry.selector).slice(0, 256);
      replaced.scope = ruleTargetsElement(element, entry) ? "element" : "base";
      var classes = subjectClassesOf(element, candidate.match);
      if (classes.length > 0) replaced.subjectClasses = classes;
      replaced.others = othersMatching(element, entry.original || entry, index);
    }
    var tokens = tokenNamesIn(candidate.value).map(function (name) {
      return { name: name, value: computed.getPropertyValue(name).trim().slice(0, ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.tokenValue}) };
    });
    if (tokens.length > 0) replaced.tokens = tokens;
    return replaced;
  }

  /** The element's matches with the theme-scoped rules re-tested as if the
   * frame showed another theme: no attribute changes, so no style work. */
  function themeMatchesFor(element, matches, index, theme) {
    var result = [];
    for (var position = 0; position < matches.length; position += 1) {
      if (!matches[position].entry.themed) result.push(matches[position]);
    }
    for (var themedIndex = 0; themedIndex < index.themed.length; themedIndex += 1) {
      var entry = index.themed[themedIndex];
      if (!entry.active || !classesAllow(element, entry)) continue;
      if (!entry.themeSelectors) entry.themeSelectors = new Map();
      if (!entry.complexes) entry.complexes = splitTopLevel(entry.selector, ",");
      var selectors = entry.themeSelectors.get(theme);
      if (selectors === undefined) {
        selectors = entry.complexes.map(function (complex) {
          return complex.replace(THEME_HOOK, function (_hook, name) { return name === theme ? ":root" : ":not(*)"; });
        });
        entry.themeSelectors.set(theme, selectors);
      }
      // The specificity of the original branches that match, not the
      // stand-in's and not a branch that names another element.
      var specificity = null;
      for (var branch = 0; branch < selectors.length; branch += 1) {
        var matched = false;
        try { matched = element.matches(selectors[branch]); } catch (_error) { matched = false; }
        if (!matched) continue;
        var own = selectorSpecificity(entry.complexes[branch]);
        if (!specificity || compareSpecificity(own, specificity) > 0) specificity = own;
      }
      if (specificity) result.push({ entry: entry, specificity: specificity });
    }
    return result;
  }

  function themeValuesOf(element, property, winner, matches, index, byTheme) {
    if (index.themed.length === 0 || !index.themeProperties.has(property)) return null;
    var current = document.documentElement.getAttribute("data-zd-theme");
    var values = null;
    var count = 0;
    index.themeNames.forEach(function (theme) {
      if (theme === current || count >= ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.themes}) return;
      if (!byTheme.has(theme)) byTheme.set(theme, themeMatchesFor(element, matches, index, theme));
      var themed = winningDeclaration(element, property, byTheme.get(theme));
      if (!themed || themed.value === null || themed.value === winner.value) return;
      if (themed.value.length > ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value}) return;
      if (!values) values = {};
      values[theme] = themed.value;
      count += 1;
    });
    // The default theme's own value usually has no theme rule to name it
    // (it is :root), so it is read under its name when the host gave one.
    if (typeof defaultTheme === "string" && defaultTheme !== current && !index.themeNames.has(defaultTheme) &&
      count < ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.themes}) {
      var base = winningDeclaration(element, property, themeMatchesFor(element, matches, index, defaultTheme));
      if (base && base.value !== null && base.value !== winner.value && base.value.length <= ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value}) {
        if (!values) values = {};
        values[defaultTheme] = base.value;
      }
    }
    return values;
  }

  // ── Layer states ──────────────────────────────────────────
  // A layer's own :hover, :focus, :focus-visible, :active and :disabled
  // rules, found from the rule index without querySelectorAll, and held on
  // pick by copying them with the state written as an attribute selector into
  // a runtime-owned sheet. Copies keep the original's layer, @media/@supports
  // and specificity; their order within a layer follows every original.

  var STATE_NAMES = ["hover", "focus", "focus-visible", "active", "disabled"];
  var STATE_HINT = /:(?:hover|focus-visible|focus|active|disabled)(?![\w-])/;
  /** What holding a state applies: focus-visible is also focus, and a press
   * (active) is also a hover. */
  var STATE_TOKENS = { hover: ["hover"], focus: ["focus"], "focus-visible": ["focus", "focus-visible"], active: ["hover", "active"], disabled: ["disabled"] };
  var DISABLEABLE = /^(?:button|input|select|textarea|fieldset|optgroup|option)$/;

  function resolveNestedSelector(child, parent) {
    var parts = splitTopLevel(child, ",");
    var resolved = [];
    for (var index = 0; index < parts.length; index += 1) {
      var part = parts[index].trim();
      if (!part) return null;
      resolved.push(part.indexOf("&") >= 0 ? part.split("&").join(parent) : parent + " " + part);
    }
    return resolved.join(", ");
  }

  /** One complex selector's states in its subject compound, the selector
   * without them, and a template to write them as attributes. Null when a
   * state sits anywhere else (an ancestor, inside :is() or :not()) or the
   * subject is a pseudo-element. */
  function statePartsOf(complex) {
    var subject = lastCompound(complex);
    var prefix = complex.slice(0, complex.length - subject.length);
    if (STATE_HINT.test(prefix)) return null;
    var states = [];
    var template = "";
    var depth = 0;
    for (var index = 0; index < subject.length; index += 1) {
      var character = subject[index];
      if (character === "\\") { template += subject.slice(index, index + 2); index += 1; continue; }
      if (character === "(") depth += 1;
      else if (character === ")") depth = Math.max(0, depth - 1);
      if (character === ":" && depth === 0) {
        if (subject[index + 1] === ":") return null;
        var end = identifierEnd(subject, index + 1);
        var name = subject.slice(index + 1, end).toLowerCase();
        if (STATE_NAMES.indexOf(name) >= 0 && subject[end] !== "(") {
          if (states.indexOf(name) < 0) states.push(name);
          template += "\u0000" + name + "\u0000";
          index = end - 1;
          continue;
        }
      }
      template += character;
    }
    if (states.length === 0) return null;
    var rest = template.replace(/\u0000[a-z-]+\u0000/g, "");
    if (STATE_HINT.test(rest)) return null;
    return {
      states: states,
      classes: classNamesIn(rest),
      stateless: prefix + (rest.trim() ? rest : "*"),
      template: prefix + template,
    };
  }

  /** Cached per rule and generation. Uncertain rules, rules in an anonymous
   * @layer (a copy could not rejoin it) and copies themselves have none. */
  function stateComplexesOf(entry) {
    if (entry.stateComplexes !== undefined) return entry.stateComplexes;
    var result = [];
    if (entry.selector && !entry.uncertain && !entry.anonymousLayer && !entry.state) {
      splitTopLevel(entry.selector, ",").forEach(function (complex) {
        var parts = statePartsOf(complex);
        if (parts) result.push(parts);
      });
    }
    entry.stateComplexes = result;
    return result;
  }

  function canTakeState(element, state) {
    if (state === "disabled") return DISABLEABLE.test(element.localName);
    if (state === "focus" || state === "focus-visible") return element.tabIndex >= 0 || element.hasAttribute("tabindex");
    return true;
  }

  function complexNamesElement(element, complex) {
    for (var index = 0; index < complex.classes.length; index += 1) {
      if (!element.classList.contains(complex.classes[index])) return false;
    }
    try { return element.matches(complex.stateless); } catch (_error) { return false; }
  }

  /** The states the layer's own rules give it, in menu order. */
  function nodeStatesOf(element) {
    if (styleScopeOf(element) !== document) return [];
    var index = cascadeRules(document);
    if (index.stateRules.length === 0) return [];
    var wanted = STATE_NAMES.filter(function (state) { return canTakeState(element, state); });
    var found = new Set();
    for (var ruleIndex = 0; ruleIndex < index.stateRules.length && found.size < wanted.length; ruleIndex += 1) {
      var entry = index.stateRules[ruleIndex];
      if (!entry.active) continue;
      var complexes = stateComplexesOf(entry);
      for (var complexIndex = 0; complexIndex < complexes.length; complexIndex += 1) {
        var complex = complexes[complexIndex];
        var offers = wanted.filter(function (state) {
          if (found.has(state) || complex.states.indexOf(state) < 0) return false;
          return complex.states.every(function (name) { return STATE_TOKENS[state].indexOf(name) >= 0; });
        });
        if (offers.length === 0 || !complexNamesElement(element, complex)) continue;
        offers.forEach(function (state) { found.add(state); });
      }
    }
    return wanted.filter(function (state) { return found.has(state); });
  }

  function resetStyleCaches() {
    authoredStylePropertiesCache = new WeakMap();
    authoredStylesCache = new WeakMap();
    cascadeRuleIndex = null;
  }

  function holdNodeState(oid, state, holdId) {
    var element = elementForOid(oid);
    if (STATE_NAMES.indexOf(state) < 0) throw new Error("Unknown layer state: " + state);
    if (typeof holdId !== "string" || !holdId.length || holdId.length > 64) throw new Error("Invalid hold identity.");
    if (nodeStatesOf(element).indexOf(state) < 0) throw new Error("The layer has no " + state + " state.");
    releaseHeldState();
    var tokens = STATE_TOKENS[state];
    var index = cascadeRules(document);
    var copies = [];
    index.stateRules.forEach(function (entry) {
      if (!entry.active) return;
      var selectors = [];
      stateComplexesOf(entry).forEach(function (complex) {
        if (!complex.states.every(function (name) { return tokens.indexOf(name) >= 0; })) return;
        if (!complexNamesElement(element, complex)) return;
        selectors.push(complex.template.replace(/\u0000([a-z-]+)\u0000/g, function (_match, name) {
          return '[data-zd-state~="' + name + '"]';
        }));
      });
      if (selectors.length > 0 && entry.rule.style.length > 0) copies.push({ entry: entry, text: selectors.join(", ") + "{" + entry.rule.style.cssText + "}" });
    });
    var style = document.createElement("style");
    style.setAttribute("data-zeros-runtime-state", "");
    var copied = new Map();
    withoutObservedMutations(function () {
      (document.head || document.documentElement).appendChild(style);
      copies.forEach(function (copy) {
        var text = copy.text;
        for (var wrapper = copy.entry.chain.length - 1; wrapper >= 0; wrapper -= 1) {
          text = "@" + copy.entry.chain[wrapper].type + " " + copy.entry.chain[wrapper].text + "{" + text + "}";
        }
        try {
          var inserted = style.sheet.cssRules[style.sheet.insertRule(text, style.sheet.cssRules.length)];
          while (inserted && inserted.type !== CSSRule.STYLE_RULE && inserted.cssRules && inserted.cssRules.length) inserted = inserted.cssRules[0];
          if (inserted) copied.set(inserted, { entry: copy.entry, state: state });
        } catch (_error) {
          // A copy the browser refuses shows nothing rather than failing the hold.
        }
      });
      element.setAttribute("data-zd-state", tokens.join(" "));
    });
    heldState = { element: element, oid: oid, state: state, style: style, copies: copied, holdId: holdId };
    resetStyleCaches();
    suspendElementMotion(element);
    return detailsOf(element, false, false);
  }

  /** A capture's document and the computed values it copies are read
   * synchronously before it returns its promise; a held state is set aside
   * for exactly that span, so no picture, export or drag ghost shows it. */
  function withoutHeldState(work) {
    var held = heldState;
    if (!held) return work();
    var heldCascadeRuleIndex = cascadeRuleIndex;
    cascadeRuleIndex = null;
    // Each switch also cancels the transition it would start, so the live
    // values the capture copies are Default's, and the held ones return at once.
    withoutObservedMutations(function () {
      held.element.removeAttribute("data-zd-state");
      held.style.disabled = true;
    });
    suspendElementMotion(held.element);
    // What was cached of it while held would answer for Default (a parent
    // reads each child's own rules).
    authoredStylePropertiesCache.delete(held.element);
    authoredStylesCache.delete(held.element);
    heldStateAside = true;
    try {
      return work();
    } finally {
      heldStateAside = false;
      cascadeRuleIndex = heldState === held ? heldCascadeRuleIndex : null;
      if (heldState === held) {
        withoutObservedMutations(function () {
          held.style.disabled = false;
          held.element.setAttribute("data-zd-state", STATE_TOKENS[held.state].join(" "));
        });
        suspendElementMotion(held.element);
        // Its own winners read while aside are Default's. Nothing else's
        // depend on the state: copies are of rules whose subject it is.
        authoredStylePropertiesCache.delete(held.element);
        authoredStylesCache.delete(held.element);
      }
    }
  }

  /** With notify, tells the host of a release it did not ask for. */
  function releaseHeldState(notify) {
    if (!heldState) return false;
    var held = heldState;
    heldState = null;
    if (notify) event("stateReleased", { sourceVersion: SOURCE_VERSION, holdId: held.holdId });
    withoutObservedMutations(function () {
      held.style.remove();
      held.element.removeAttribute("data-zd-state");
    });
    resetStyleCaches();
    if (held.element.isConnected) suspendElementMotion(held.element);
    return true;
  }

  function authoredStylesOf(element, properties) {
    // Cached like authoredStylePropertiesOf: one rule scan per element and
    // generation; theme and style changes start a new generation.
    var key = element.style.cssText + "\u0000" + properties.join(",");
    var cached = authoredStylesCache.get(element);
    if (cached && cached.key === key) return cached.styles;
    var styles = authoredStylesUncached(element, properties);
    authoredStylesCache.set(element, { key: key, styles: styles });
    return styles;
  }

  function authoredStylesUncached(element, properties) {
    var index = cascadeRules(styleScopeOf(element));
    var matches = matchingEntries(element, index.rules);
    var computed = getComputedStyle(element);
    var result = {};
    var count = 0;
    var budget = 32768;
    var origins = new Map();
    var oid = oidOf(element);
    var byTheme = new Map();
    for (var propertyIndex = 0; propertyIndex < properties.length && count < ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.properties}; propertyIndex += 1) {
      var property = properties[propertyIndex];
      var winner = winningDeclaration(element, property, matches);
      if (!winner || winner.value === null || !winner.value) continue;
      if (winner.value.length > ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.value} || winner.value.length > budget) continue;
      var longhands = longhandsOf(property);
      // A shorthand is authoritative only while none of its longhands has a
      // different winner, such as a later utility that sets one side.
      if (longhands.length > 0 && longhands.some(function (longhand) {
        return !sameWinner(winningDeclaration(element, longhand, matches), winner);
      })) continue;
      var style = originOfWinner(winner);
      if (winner.inline) {
        style.scope = "inline";
      } else if (winner.match.entry.selector) {
        style.selector = (winner.match.entry.reportSelector || winner.match.entry.selector).slice(0, 256);
        if (winner.match.entry.state) style.state = winner.match.entry.state;
        style.scope = ruleTargetsElement(element, winner.match.entry) ? "element" : "base";
        var subjectClasses = subjectClassesOf(element, winner.match);
        if (subjectClasses.length > 0) style.subjectClasses = subjectClasses;
        if (winner.match.entry.grouped && namesOwnLayer(winner.match.entry, oid)) style.conditional = true;
      }
      style.value = winner.value;
      if (winner.important) style.important = true;
      var resetTarget = ownsWinner(winner, oid) ? resetTargetOf(element, property, winner, matches, oid) : null;
      if (resetTarget) {
        var others = winningDeclaration(element, property, matches, resetTarget);
        var replaced = others && (others.value || resetTarget.sourceStyle) ? replacedStyleOf(element, others, index, computed) : null;
        if (replaced) {
          var declared = declaredNameOf(element, winner, property);
          if (declared) style.declared = declared;
          style.replaced = replaced;
        }
      }
      var themeValues = themeValuesOf(element, property, winner, matches, index, byTheme);
      if (themeValues) style.themeValues = themeValues;
      var tokens = [];
      var names = tokenNamesIn(winner.value);
      for (var nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
        var name = names[nameIndex];
        if (!origins.has(name)) origins.set(name, tokenOrigin(element, name, index));
        var token = { name: name, value: computed.getPropertyValue(name).trim().slice(0, ${DESIGN_RUNTIME_AUTHORED_STYLE_LIMITS.tokenValue}) };
        var origin = origins.get(name);
        if (origin) {
          token.origin = origin.origin;
          if (origin.sourceId) token.sourceId = origin.sourceId;
          if (origin.file) token.file = origin.file;
          if (origin.component) token.component = origin.component;
        }
        tokens.push(token);
      }
      if (tokens.length > 0) style.tokens = tokens;
      result[property] = style;
      budget -= winner.value.length;
      count += 1;
    }
    return result;
  }

  /** Rebuild the oid → element map. Callers that only need to resolve a node
   * should use ensureElementMap: a full document walk per request is 1-3 walks
   * per gesture frame, and the observer already knows when the DOM changed. */
  function refreshElementMap() {
    elementMapStale = false;
    var next = new Map();
    var root = document.body || document.documentElement;
    var scopes = [root];
    if (root instanceof Element) {
      var rootOid = oidOf(root);
      if (rootOid) next.set(rootOid, root);
      if (shadowRootOf(root)) scopes.push(shadowRootOf(root));
    }
    for (var scopeIndex = 0; scopeIndex < scopes.length; scopeIndex += 1) {
      var walker = document.createTreeWalker(scopes[scopeIndex], NodeFilter.SHOW_ELEMENT);
      for (var node = walker.nextNode(); node; node = walker.nextNode()) {
        var oid = oidOf(node);
        if (oid && !next.has(oid)) next.set(oid, node);
        var nodeShadow = shadowRootOf(node);
        if (nodeShadow) scopes.push(nodeShadow);
      }
    }
    if (document.body) next.set(${JSON.stringify(DESIGN_RUNTIME_DOCUMENT_BODY_ID)}, document.body);
    elementsByOid = next;
    componentMarks = document.querySelector("[data-zd-copy]") !== null;
    visibilityOverridesByOid.forEach(function (_display, oid) {
      if (!next.has(oid)) visibilityOverridesByOid.delete(oid);
    });
    previewStyleOverridesByOid.forEach(function (_styles, oid) {
      if (!next.has(oid)) previewStyleOverridesByOid.delete(oid);
    });
    previewTextOverridesByOid.forEach(function (_text, oid) {
      if (!next.has(oid)) previewTextOverridesByOid.delete(oid);
    });
  }

  /** A layer's id in Layers: its data-oid, or, for a host that addresses
   * them, an instance's part id. */
  function layerIdOf(element) {
    return oidOf(element) || (componentAddressing() ? partIdOf(element) : "");
  }

  /** The layers under an element. Inside an instance an element without an id
   * (a definition that names no parts) is passed through, so the frame's own
   * layers slotted into it still show. */
  function treeChildrenOf(element, depth, into) {
    var layerChildren = composedChildrenOf(element);
    for (var index = 0; index < layerChildren.length; index += 1) {
      var child = layerChildren[index];
      if (layerIdOf(child)) into.push(child);
      else if (depth < MAX_TREE_DEPTH && componentAddressing() && partOwnerOf(child)) treeChildrenOf(child, depth + 1, into);
    }
    return into;
  }

  function treeNode(element, depth, budget) {
    if (budget.count >= MAX_TREE_NODES) {
      budget.truncated = true;
      return null;
    }
    budget.count += 1;
    var oid = layerIdOf(element);
    var box = layerBoxOf(element);
    var computed = getComputedStyle(box);
    var children = [];
    var layerChildren = treeChildrenOf(box, depth, []);
    if (depth >= MAX_TREE_DEPTH) {
      if (layerChildren.length > 0) budget.truncated = true;
    } else {
      for (var index = 0; index < layerChildren.length; index += 1) {
        var child = layerChildren[index];
        var childNode = treeNode(child, depth + 1, budget);
        if (childNode) children.push(childNode);
      }
    }
    var node = {
      oid: oid,
      tag: element.tagName.toLowerCase(),
      name: nameOf(element),
      layerName: layerNameOf(element),
      text: directText(element),
      visible: visibleOf(box, computed),
      display: computed.display || "",
      flexDirection: computed.flexDirection || "",
      children: children
    };
    if (inShadowTree(element)) node.shadow = true;
    if (computed.position === "absolute" || computed.position === "fixed") {
      var parent = composedParentOf(element);
      if (parent && /^(inline-)?(flex|grid)$/.test(getComputedStyle(parent).display)) node.absolute = true;
    }
    return node;
  }

  function breadcrumbOf(element) {
    var result = [];
    for (var current = element; current && current instanceof Element; current = composedParentOf(current)) {
      var oid = oidOf(current);
      if (oid) {
        result.push(current.tagName.toLowerCase() + " · " + nameOf(current));
      }
      if (current === document.body) break;
    }
    return result.reverse();
  }

  function layoutOriginOf(element) {
    var x = 0, y = 0, depth = 0;
    for (var node = element; node && depth < MAX_TRANSFORM_CHAIN; node = node.offsetParent) {
      depth += 1;
      x += node.offsetLeft || 0;
      y += node.offsetTop || 0;
      if (node.offsetParent) {
        x += node.offsetParent.clientLeft || 0;
        y += node.offsetParent.clientTop || 0;
      }
    }
    return { x: x, y: y };
  }

  function layoutOf(element, computed) {
    var parent = layoutParentOf(element);
    var parentComputed = parent ? getComputedStyle(parent) : null;
    var own = layoutOriginOf(element);
    var parentOrigin = parent ? layoutOriginOf(parent) : { x: 0, y: 0 };
    var parentSize = parentComputed ? borderBoxSizeOf(parentComputed) : null;
    var x = own.x - parentOrigin.x - (parent ? parent.clientLeft || 0 : 0);
    var y = own.y - parentOrigin.y - (parent ? parent.clientTop || 0 : 0);
    // Preserve subpixels for absolute children; offsetLeft/Top are integers.
    if (parent && element.offsetParent === parent && computed.position === "absolute") {
      var left = parseFloat(computed.left), top = parseFloat(computed.top);
      if (isFinite(left)) x = left + (parseFloat(computed.marginLeft) || 0);
      if (isFinite(top)) y = top + (parseFloat(computed.marginTop) || 0);
    }
    return {
      x: x, y: y,
      // A slotted element lays out in the shadow tree but belongs to its host
      // in source, where reorders and moves resolve.
      parentId: element.assignedSlot && element.parentElement
        ? targetOidOf(element.parentElement) || null
        : parent ? targetOidOf(parent) || null : null,
      parentWidth: Math.max(0, parentSize ? parentSize.width - computedEdgeTotal(parentComputed, ["borderLeftWidth", "borderRightWidth"]) : parent ? parent.clientWidth || 0 : window.innerWidth),
      parentHeight: Math.max(0, parentSize ? parentSize.height - computedEdgeTotal(parentComputed, ["borderTopWidth", "borderBottomWidth"]) : parent ? parent.clientHeight || 0 : window.innerHeight),
      parentDisplay: parentComputed ? parentComputed.display : "block",
      parentPosition: parentComputed ? parentComputed.position : "static",
      parentFlexDirection: parentComputed ? parentComputed.flexDirection : "row",
      parentAlignItems: parentComputed ? parentComputed.alignItems : "normal",
      parentJustifyItems: parentComputed ? parentComputed.justifyItems : "normal",
      widthValue: typedSizingValue(element, "width"),
      heightValue: typedSizingValue(element, "height"),
      isContainingBlock: !!parent && (element.offsetParent === parent || parentComputed.position !== "static"),
      fixedContainingBlock: computed.position === "fixed" ? fixedContainingBlockOf(element) : undefined,
      percentBasis: percentBasisOf(element, computed, parent, parentComputed, parentSize)
    };
  }

  /** What a percentage length resolves against, from the reads layoutOf has
   * already made: the positioned parent's padding box for an absolute layer,
   * the parent's content width for one in flow (its height is often not
   * definite, so it is left out). Omitted where neither holds: a grid area,
   * a fixed layer, a containing block further up. */
  function percentBasisOf(element, computed, parent, parentComputed, parentSize) {
    if (!parent || !parentComputed || !parentSize || element.assignedSlot) return undefined;
    var paddingBoxWidth = parentSize.width - computedEdgeTotal(parentComputed, ["borderLeftWidth", "borderRightWidth"]);
    var paddingBoxHeight = parentSize.height - computedEdgeTotal(parentComputed, ["borderTopWidth", "borderBottomWidth"]);
    if (computed.position === "absolute") {
      if (element.offsetParent !== parent) return undefined;
      return { width: Math.max(0, paddingBoxWidth), height: Math.max(0, paddingBoxHeight) };
    }
    if (computed.position === "fixed" || /grid/.test(parentComputed.display) || parentComputed.display === "contents") return undefined;
    return { width: Math.max(0, paddingBoxWidth - computedEdgeTotal(parentComputed, ["paddingLeft", "paddingRight"])) };
  }

  function borderCoordinateSpaceOf(element, computed, rect) {
    var size = borderBoxSizeOf(computed);
    var matrix = size ? accumulatedLinearOf(element) : null;
    if (!matrix || Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]) < 0.000001) return null;
    var a = matrix[0], b = matrix[1], c = matrix[2], d = matrix[3];
    return [a, b, c, d,
      rect.x - Math.min(0, a * size.width, c * size.height, a * size.width + c * size.height),
      rect.y - Math.min(0, b * size.width, d * size.height, b * size.width + d * size.height)];
  }

  function childCoordinateSpaceOf(element, computed, rect) {
    var matrix = borderCoordinateSpaceOf(element, computed, rect);
    if (!matrix) return undefined;
    var a = matrix[0], b = matrix[1], c = matrix[2], d = matrix[3];
    var x = (parseFloat(computed.borderLeftWidth) || 0) - element.scrollLeft;
    var y = (parseFloat(computed.borderTopWidth) || 0) - element.scrollTop;
    return [a, b, c, d,
      matrix[4] + a * x + c * y,
      matrix[5] + b * x + d * y];
  }

  function parentCoordinateSpaceOf(element) {
    var parent = layoutParentOf(element);
    var position = getComputedStyle(element).position;
    if (position === "absolute" || position === "fixed") {
      for (var candidate = parent; candidate; candidate = layoutParentOf(candidate)) {
        var style = getComputedStyle(candidate);
        if ((position === "absolute" && style.position !== "static") ||
            (style.transform && style.transform !== "none") ||
            (style.translate && style.translate !== "none") ||
            (style.rotate && style.rotate !== "none") ||
            (style.scale && style.scale !== "none") ||
            (style.filter && style.filter !== "none") ||
            (style.backdropFilter && style.backdropFilter !== "none") ||
            (style.perspective && style.perspective !== "none") ||
            /paint|layout|strict|content/.test(style.contain || "") ||
            /transform|translate|rotate|scale|filter|perspective/.test(style.willChange || "")) {
          return childCoordinateSpaceOf(candidate, style, rectOf(candidate)) || null;
        }
      }
      return [1, 0, 0, 1, position === "fixed" ? 0 : -window.scrollX, position === "fixed" ? 0 : -window.scrollY];
    }
    return parent ? childCoordinateSpaceOf(parent, getComputedStyle(parent), rectOf(parent)) || null : [1, 0, 0, 1, 0, 0];
  }

  function childConstraintOf(element, computed, authored, axis) {
    var property = "--zeros-layout-" + axis;
    var marker = authored.indexOf(property) >= 0 ? computed.getPropertyValue(property).trim() : "";
    if (["start", "center", "end", "stretch"].indexOf(marker) >= 0) return marker;
    if (computed.position !== "absolute" && computed.position !== "fixed") return "start";
    var start = axis === "x" ? "left" : "top";
    var end = axis === "x" ? "right" : "bottom";
    var hasStart = authored.indexOf(start) >= 0 && computed[start] !== "auto";
    var hasEnd = authored.indexOf(end) >= 0 && computed[end] !== "auto";
    return hasEnd ? hasStart ? "stretch" : "end" : "start";
  }

  function childrenLayoutOf(element, computed) {
    var children = [];
    var layoutChildren = composedChildrenOf(element);
    for (var index = 0; index < layoutChildren.length; index += 1) {
      var child = layoutChildren[index];
      if (oidOf(child)) children.push(child);
    }
    var nodeIds = children.map(oidOf);
    children = children.map(layerBoxOf);
    var result = { count: children.length, nodeIds: [], x: "start", y: "start", truncated: children.length > ${DESIGN_LAYOUT_CHILD_LIMIT} };
    if (result.truncated) {
      result.x = result.y = "mixed";
      return result;
    }
    if (computed.display === "contents" || !visibleOf(element, computed)) return result;
    for (var index = 0; index < children.length; index += 1) {
      var child = children[index];
      if (!(child instanceof HTMLElement)) continue;
      var childComputed = getComputedStyle(child);
      if (childComputed.display === "contents" || !visibleOf(child, childComputed)) continue;
      var authored = authoredStylePropertiesOf(child);
      var x = childConstraintOf(child, childComputed, authored, "x");
      var y = childConstraintOf(child, childComputed, authored, "y");
      result.x = result.nodeIds.length === 0 ? x : result.x === x ? x : "mixed";
      result.y = result.nodeIds.length === 0 ? y : result.y === y ? y : "mixed";
      result.nodeIds.push(nodeIds[index]);
    }
    return result;
  }

  /** What a layer needs to look the same in another parent or frame. Its
   * frame base (the body, styled by the directory's shared imports) comes
   * from the destination's own styles, so only values the layer's context
   * sets beyond that base travel; the base itself is reported for a
   * destination whose base differs. The body carries its whole inherited
   * appearance. Ancestor effects, SVG, scroll state and stilled animations
   * stay where they are, as in any design tool: a layer leaving a faded group
   * is no longer faded. Only a box the planner cannot place is refused. */
  function relocationContextOf(element) {
    var inheritedStyles = {};
    var baseStyles = {};
    var rootStyles = {};
    var unsupported = new Set();
    var computed = getComputedStyle(element);
    var body = document.body;
    var base = body && body !== element && body.contains(element) ? getComputedStyle(body) : null;
    var root = getComputedStyle(document.documentElement);
    var carried = 0;
    var portable = function (value) {
      return value.length <= 2048 && !value.toLowerCase().includes("url(");
    };
    // These default to currentColor. Freezing that resolved color would stop
    // a later color edit from reaching the text, so they follow color instead.
    var followsColor = function (style, property, value) {
      return (property === "-webkit-text-fill-color" || property === "-webkit-text-stroke-color") &&
        value === style.getPropertyValue("color");
    };
    ${JSON.stringify(DESIGN_RELOCATION_INHERITED_PROPERTIES)}.forEach(function (property) {
      var value = computed.getPropertyValue(property);
      var baseValue = base ? base.getPropertyValue(property) : "";
      if (base && baseValue && portable(baseValue) && !followsColor(base, property, baseValue))
        baseStyles[property] = baseValue;
      if (!value || !portable(value) || followsColor(computed, property, value) || (base && value === baseValue)) return;
      inheritedStyles[property] = value;
      carried += 1;
    });
    Array.from(computed).forEach(function (property) {
      if (!property.startsWith("--") || property === "--zeros-layout-origin-flow") return;
      if (carried >= ${DESIGN_RELOCATION_MAX_INHERITED_STYLES} || property.length > 128) return;
      var value = computed.getPropertyValue(property);
      var rootValue = root.getPropertyValue(property);
      if (!portable(value) || value === rootValue) return;
      inheritedStyles[property] = value;
      if (portable(rootValue)) rootStyles[property] = rootValue;
      carried += 1;
    });
    if (computed.display === "contents") unsupported.add("a layer without its own box");
    if (!borderCoordinateSpaceOf(element, computed, rectOf(element))) unsupported.add("unsupported transform");
    return { inheritedStyles: inheritedStyles, baseStyles: baseStyles, rootStyles: rootStyles, unsupported: Array.from(unsupported) };
  }

  function cssEscaped(text) {
    return window.CSS && typeof window.CSS.escape === "function" ? window.CSS.escape(text) : text.replace(/["\\]/g, "\\$&");
  }

  function detailsOf(element, layoutOnly, relocation) {
    var layer = layerOwnerOf(element);
    element = layerBoxOf(layer);
    // A held state can move and resize layers outside it (a wider flex item
    // pushes its siblings). Those are read with the state set aside, so no
    // unmarked reply carries its geometry; the held subtree reads marked.
    if (heldState && !heldStateAside && element !== heldState.element && !heldState.element.contains(element)) {
      return withoutHeldState(function () { return detailsOf(element, layoutOnly, relocation); });
    }
    var oid = targetOidOf(layer);
    if (!oid) throw new Error("The selected element has no stable data-oid.");
    var escaped = window.CSS && typeof window.CSS.escape === "function"
      ? window.CSS.escape(oid)
      : oid.replace(/["\\]/g, "\\$&");
    // An instance's text belongs to its main and its options.
    var textEditable = layer === element && textEditableOf(element);
    var computed = getComputedStyle(element);
    var authoredStyleProperties = layoutOnly ? [] : authoredStylePropertiesOf(element);
    var rect = rectOf(element);
    var hiddenBy = layer === element ? hiddenByOf(element, computed) : hiddenByOf(layer) || (hiddenByOf(element, computed) ? "self" : null);
    var result = {
      sourceVersion: SOURCE_VERSION,
      oid: oid,
      tag: layer.tagName.toLowerCase(),
      name: nameOf(layer),
      text: textEditable ? editableTextOf(element) : directText(layer),
      textEditable: textEditable,
      selector: layer === document.body ? "body" : oidOf(layer) ? "[data-oid=\"" + escaped + "\"]" : layer.hasAttribute("data-zd-part")
        ? "[data-zd-part=\"" + cssEscaped(layer.getAttribute("data-zd-part") || "") + "\"]"
        : "[data-zd-slot=\"" + cssEscaped(layer.getAttribute("data-zd-slot") || "") + "\"]",
      visible: hiddenBy === null,
      breadcrumb: layoutOnly ? [] : breadcrumbOf(layer),
      rect: rect,
      box: boxOf(element, computed, rect),
      layout: layoutOf(element, computed),
      childrenLayout: layoutOnly ? undefined : childrenLayoutOf(element, computed),
      childCoordinateSpace: childCoordinateSpaceOf(element, computed, rect),
      borderCoordinateSpace: borderCoordinateSpaceOf(element, computed, rect),
      parentCoordinateSpace: parentCoordinateSpaceOf(element),
      styles: layoutOnly ? Object.fromEntries(["display", "position", "left", "top", "width", "height", "boxSizing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "marginTop", "marginRight", "marginBottom", "marginLeft", "flexDirection", "flexWrap", "direction", "order", "gridColumnStart", "gridColumnEnd", "gridRowStart", "gridRowEnd"].map(function (key) { return [key, computed[key] || ""]; })) : stylesOf(computed, authoredStyleProperties),
      authoredStyleProperties: authoredStyleProperties
    };
    if (layer.hasAttribute("data-zeros-selection-wrapper")) result.selectionWrapper = true;
    if (inShadowTree(element)) result.shadow = true;
    if (!layoutOnly) {
      var baseProperties = baseStylePropertiesOf(element);
      if (baseProperties.length > 0) result.baseStyleProperties = baseProperties;
      var states = nodeStatesOf(element);
      if (states.length > 0) result.states = states;
      var rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize);
      if (rootFontSize > 0 && rootFontSize <= 1024) result.rootFontSize = rootFontSize;
    }
    if (hiddenBy) result.hiddenBy = hiddenBy;
    var classAttribute = element.getAttribute("class");
    if (classAttribute && classAttribute.trim()) result.classes = classAttribute.replace(/\s+/g, " ").trim().slice(0, 1024);
    result.styles["--zeros-layout-origin-flow"] = element.style ? element.style.getPropertyValue("--zeros-layout-origin-flow").trim() : "";
    if (textEditable && !layoutOnly) result.textSizing = textSizingOf(element);
    if (relocation) result.relocationContext = relocationContextOf(element);
    if (!layoutOnly) attachAuthoredStyles(result, element, authoredStyleProperties);
    // Values read while a state is held are that state's, for the held layer
    // and anything inheriting from it; the host keeps them apart.
    if (heldState && !heldStateAside && (element === heldState.element || heldState.element.contains(element))) result.heldState = heldState.state;
    return result;
  }

  /** Provenance is advisory: a failure leaves the computed-only details. */
  function attachAuthoredStyles(result, element, properties) {
    try {
      result.authoredStyles = authoredStylesOf(element, properties);
    } catch (_error) {
      // Older-runtime behavior: the inspector shows computed values.
    }
  }

  // ── Changes made by hand ──────────────────────────────────
  // A value a layer sets on itself over one a class, a component or another
  // rule gave it, as the panel's Changed here names them. Only layers that
  // carry a style attribute or a rule written for them can have one, so the
  // pass starts from those; it reads the rule index and no computed style.

  function ownChangesOf(element, oid) {
    var index = cascadeRules(styleScopeOf(element));
    var matches = matchingEntries(element, index.rules);
    var inlineStyles = instanceInlineStyles(element);
    var names = declarationProperties(inlineStyles ? { cssText: inlineStyles.ownText } : element.style);
    var ownRules = styleRulesByOid().get(oid) || [];
    for (var ruleIndex = 0; ruleIndex < ownRules.length; ruleIndex += 1) {
      var declared = declarationProperties(ownRules[ruleIndex].style);
      for (var nameIndex = 0; nameIndex < declared.length; nameIndex += 1) {
        if (names.indexOf(declared[nameIndex]) < 0) names.push(declared[nameIndex]);
      }
    }
    var changes = [];
    for (var position = 0; position < names.length && changes.length < ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.changes}; position += 1) {
      var property = names[position];
      var winner = winningDeclaration(element, property, matches);
      if (!winner || !winner.value || !ownsWinner(winner, oid)) continue;
      var target = resetTargetOf(element, property, winner, matches, oid);
      if (!target) continue;
      var other = winningDeclaration(element, property, matches, target);
      if (!other || other.value === null || (!other.value && !inlineStyles)) continue;
      var replaced = originOfWinner(other);
      replaced.value = other.value.slice(0, ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.value});
      var entry = other.match && other.match.entry;
      if (entry && entry.selector) {
        replaced.selector = (entry.reportSelector || entry.selector).slice(0, 256);
        var classes = subjectClassesOf(element, other.match);
        if (classes.length > 0) replaced.subjectClasses = classes;
      }
      changes.push({ property: property, value: winner.value.slice(0, ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.value}), replaced: replaced });
    }
    return changes;
  }

  // ── Component option preview ──────────────────────────────
  // Custom properties a component's options set, shown before they are
  // written: one runtime-owned style, replaced on each call, gone on clear or
  // with the document. Only --zd-* names and plain values: no rule can end,
  // no comment open, nothing load.

  var COMPONENT_PREVIEW_NAME = /^--zd-[a-z0-9-]{1,80}$/;
  var COMPONENT_PREVIEW_VALUE = /^[A-Za-z0-9 #%.,()\/+_-]*$/;

  function componentPreviewValueOk(value) {
    if (typeof value !== "string" || value.length > ${DESIGN_RUNTIME_COMPONENT_PREVIEW_LIMITS.value} || !COMPONENT_PREVIEW_VALUE.test(value)) return false;
    if (/url\(|expression\(|image\(|\/\*|\*\//i.test(value)) return false;
    var depth = 0;
    for (var index = 0; index < value.length; index += 1) {
      if (value[index] === "(") depth += 1;
      else if (value[index] === ")") { depth -= 1; if (depth < 0) return false; }
    }
    return depth === 0;
  }

  function componentPreviewDeclarations(properties) {
    if (!properties || typeof properties !== "object" || Array.isArray(properties)) throw typedError("BAD_REQUEST", "Component option preview needs properties.", false);
    var names = Object.keys(properties);
    if (names.length > ${DESIGN_RUNTIME_COMPONENT_PREVIEW_LIMITS.properties}) throw typedError("BAD_REQUEST", "Too many component option properties.", false);
    var declarations = [];
    for (var nameIndex = 0; nameIndex < names.length; nameIndex += 1) {
      var name = names[nameIndex];
      var value = properties[name];
      if (!COMPONENT_PREVIEW_NAME.test(name) || !componentPreviewValueOk(value)) throw typedError("BAD_REQUEST", "Component option preview refused " + name.slice(0, 80) + ".", false);
      declarations.push(name + ": " + value);
    }
    return declarations;
  }

  var INSTANCE_TARGET = ${DESIGN_RUNTIME_INSTANCE_TARGET.toString()};

  /** One instance's preview, over its generated :where() rule: the host is
   * named by its own oid, so other instances and the frame keep theirs, and
   * an inner instance's own rule still sets its own values. */
  function previewComponentInstanceOptions(args) {
    var target = args && args.target;
    if (typeof target !== "string" || !INSTANCE_TARGET.test(target)) throw typedError("BAD_REQUEST", "Component instance preview needs a host layer.", false);
    ensureElementMap();
    var host = elementsByOid.get(target);
    if (!host) {
      refreshElementMap();
      host = elementsByOid.get(target);
    }
    if (!host || !host.hasAttribute("data-zd-instance")) throw typedError("BAD_REQUEST", "That layer is not a component instance.", false);
    var existing = document.querySelector("style[data-zeros-runtime-instance-options]");
    if (args.clear === true) {
      if (existing) withoutObservedMutations(function () { existing.remove(); });
      return { sourceVersion: SOURCE_VERSION, applied: 0 };
    }
    var declarations = componentPreviewDeclarations(args.properties);
    withoutObservedMutations(function () {
      var style = existing;
      if (!style) {
        style = document.createElement("style");
        style.setAttribute("data-zeros-runtime-instance-options", "");
        (document.head || document.documentElement).appendChild(style);
      }
      style.textContent = declarations.length ? "[data-zd-instance][data-oid=\"" + target + "\"] { " + declarations.join("; ") + "; }" : "";
    });
    return { sourceVersion: SOURCE_VERSION, applied: declarations.length };
  }

  function previewComponentOptions(args) {
    var existing = document.querySelector("style[data-zeros-runtime-options]");
    if (args && args.clear === true) {
      if (existing) withoutObservedMutations(function () { existing.remove(); });
      return { sourceVersion: SOURCE_VERSION, applied: 0 };
    }
    var declarations = componentPreviewDeclarations(args && args.properties);
    withoutObservedMutations(function () {
      var style = existing;
      if (!style) {
        style = document.createElement("style");
        style.setAttribute("data-zeros-runtime-options", "");
        (document.head || document.documentElement).appendChild(style);
      }
      // :root:root wins over the generated :root rule wherever it sits.
      style.textContent = declarations.length ? ":root:root { " + declarations.join("; ") + "; }" : "";
    });
    return { sourceVersion: SOURCE_VERSION, applied: declarations.length };
  }

  function frameChangesOf(args) {
    ensureElementMap();
    var candidates = [];
    var seen = new Set();
    var styled = document.querySelectorAll("[style]");
    for (var styledIndex = 0; styledIndex < styled.length; styledIndex += 1) {
      var candidate = layerOwnerOf(styled[styledIndex]);
      if (!targetOidOf(candidate) || seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
    }
    styleRulesByOid().forEach(function (_rules, oid) {
      var owner = elementsByOid.get(oid);
      if (owner && !seen.has(owner)) {
        seen.add(owner);
        candidates.push(owner);
      }
    });
    var limit = Math.min(candidates.length, ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.layers});
    var started = performance.now();
    var examined = 0;
    var layers = [];
    for (var layerIndex = 0; layerIndex < limit; layerIndex += 1) {
      if (layerIndex > 0 && performance.now() - started > ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.budgetMs}) break;
      examined += 1;
      var layer = candidates[layerIndex];
      var layerOid = targetOidOf(layer);
      var found = ownChangesOf(layerBoxOf(layer), layerOid);
      if (found.length > 0) layers.push({ oid: layerOid, name: nameOf(layer), changes: found });
    }
    var result = { sourceVersion: SOURCE_VERSION, examined: examined, truncated: candidates.length > examined, layers: layers };
    if (Array.isArray(args.follow)) {
      result.follow = [];
      for (var followIndex = 0; followIndex < args.follow.length && result.follow.length < ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.follow}; followIndex += 1) {
        var asked = args.follow[followIndex];
        if (!asked || typeof asked.oid !== "string" || typeof asked.property !== "string" || asked.property.length > 64) continue;
        var element = elementsByOid.get(asked.oid);
        if (!element) continue;
        var current = winningDeclaration(element, asked.property, matchingEntries(element, cascadeRules(styleScopeOf(element)).rules));
        result.follow.push({
          oid: asked.oid,
          property: asked.property,
          own: Boolean(current && current.value && ownsWinner(current, asked.oid)),
          value: current && current.value ? current.value.slice(0, ${DESIGN_RUNTIME_FRAME_CHANGE_LIMITS.value}) : null
        });
      }
    }
    return result;
  }

  function frameDetailsOf(element) {
    var oid = targetOidOf(element);
    if (oid) return detailsOf(element);
    var computed = getComputedStyle(element);
    var authoredStyleProperties = authoredStylePropertiesOf(element);
    var rect = rectOf(element);
    var result = {
      sourceVersion: SOURCE_VERSION,
      oid: "",
      tag: element.tagName.toLowerCase(),
      name: nameOf(element),
      text: directText(element),
      textEditable: false,
      selector: element === document.body ? "body" : "html",
      visible: visibleOf(element, computed),
      breadcrumb: [],
      rect: rect,
      box: boxOf(element, computed, rect),
      childrenLayout: childrenLayoutOf(element, computed),
      styles: stylesOf(computed, authoredStyleProperties),
      authoredStyleProperties: authoredStyleProperties
    };
    attachAuthoredStyles(result, element, authoredStyleProperties);
    return result;
  }

  function frameElement() {
    var body = document.body;
    if (body) {
      var roots = Array.from(body.children).filter(function (child) { return !!oidOf(child); });
      // Only explicitly seeded frame shells share the canvas row. An authored
      // main/div may be a small visible layer with its own children and styles.
      // A main component's one root is the component itself, so its frame is
      // that root's box, as in Figma.
      if (roots.length === 1 && (roots[0].hasAttribute("data-zeros-frame-root") ||
        (document.head && document.head.querySelector(":scope > template[data-zd-options]")))) return roots[0];
    }
    return body || document.documentElement;
  }

  var parsedColors = new Map();
  function parsedColor(value) {
    var text = String(value || "").trim().toLowerCase();
    if (parsedColors.has(text)) return parsedColors.get(text);
    var color = colorFromCss(text);
    if (parsedColors.size >= 512) parsedColors.clear();
    parsedColors.set(text, color);
    return color;
  }

  function multiply(matrix, vector) {
    return matrix.map(function (row) { return row[0] * vector[0] + row[1] * vector[1] + row[2] * vector[2]; });
  }

  var XYZ_TO_LINEAR_SRGB = [[3.2409699419045226, -1.537383177570094, -0.4986107602930034], [-0.9692436362808796, 1.8759675015077202, 0.04155505740717559], [0.05563007969699366, -0.20397695888897652, 1.0569715142428786]];
  var D50_TO_D65 = [[0.9554734527042182, -0.023098536874261423, 0.0632593086610217], [-0.028369706963208136, 1.0099954580058226, 0.021041398966943008], [0.012314001688319899, -0.020507696433477912, 1.3303659366080753]];
  var RGB_SPACES = {
    "display-p3": { matrix: [[0.4865709486482162, 0.26566769316909306, 0.1982172852343625], [0.2289745640697488, 0.6917385218365064, 0.079286914093745], [0, 0.04511338185890264, 1.043944368900976]], linear: srgbLinear },
    rec2020: { matrix: [[0.6369580483012914, 0.14461690358620832, 0.1688809751641721], [0.2627002120112671, 0.6779980715188708, 0.05930171646986196], [0, 0.028072693049087428, 1.060985057710791]], linear: function (value) {
      var sign = value < 0 ? -1 : 1, magnitude = Math.abs(value);
      return sign * (magnitude < 0.018053968510807 * 4.5 ? magnitude / 4.5 : Math.pow((magnitude + 0.09929682680944) / 1.09929682680944, 1 / 0.45));
    } },
    "a98-rgb": { matrix: [[0.5766690429101305, 0.1855582379065463, 0.1882286462349947], [0.29734497525053605, 0.6273635662554661, 0.07529145849399788], [0.02703136138641234, 0.07068885253582723, 0.9913375368376388]], linear: function (value) {
      return (value < 0 ? -1 : 1) * Math.pow(Math.abs(value), 563 / 256);
    } },
    "prophoto-rgb": { d50: true, matrix: [[0.7977604896723027, 0.13518583717574031, 0.0313493495815248], [0.2880711282292934, 0.7118432178101014, 0.00008565396060525902], [0, 0, 0.8251046025104601]], linear: function (value) {
      var magnitude = Math.abs(value);
      return (value < 0 ? -1 : 1) * (magnitude <= 16 / 512 ? magnitude / 16 : Math.pow(magnitude, 1.8));
    } }
  };

  function srgbLinear(value) {
    var sign = value < 0 ? -1 : 1, magnitude = Math.abs(value);
    return sign * (magnitude <= 0.04045 ? magnitude / 12.92 : Math.pow((magnitude + 0.055) / 1.055, 2.4));
  }

  function srgbEncoded(value) {
    var magnitude = Math.abs(value);
    var encoded = magnitude <= 0.0031308 ? magnitude * 12.92 : 1.055 * Math.pow(magnitude, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(1, (value < 0 ? -1 : 1) * encoded));
  }

  function labToXyzD50(lightness, a, b) {
    var kappa = 24389 / 27, epsilon = 216 / 24389;
    var f1 = (lightness + 16) / 116, f0 = a / 500 + f1, f2 = f1 - b / 200;
    var x = Math.pow(f0, 3) > epsilon ? Math.pow(f0, 3) : (116 * f0 - 16) / kappa;
    var y = lightness > kappa * epsilon ? Math.pow(f1, 3) : lightness / kappa;
    var z = Math.pow(f2, 3) > epsilon ? Math.pow(f2, 3) : (116 * f2 - 16) / kappa;
    return [x * 0.9642956764295677, y, z * 0.8251046025104602];
  }

  function oklabToLinearSrgb(lightness, a, b) {
    var l = Math.pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3);
    var m = Math.pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3);
    var s = Math.pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3);
    return [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s
    ];
  }

  // Computed colours keep their space: rgb() for sRGB; oklch(), oklab(),
  // lab(), lch() or color() otherwise. Each becomes gamma-encoded sRGB, so a
  // colour outside sRGB is measured as the display clips it. An unreadable
  // colour returns null and is not audited.
  function colorFromCss(text) {
    var match = /^([a-z0-9-]+)\(([^()]*)\)$/.exec(text);
    if (!match) return null;
    var name = match[1];
    var halves = match[2].split("/");
    var channels = halves[0].trim().split(/[\s,]+/).filter(Boolean);
    var space = name;
    if (name === "color") space = channels.shift() || "";
    var alphaToken = halves.length > 1 ? halves[1].trim() : (name === "rgb" || name === "rgba") && channels.length === 4 ? channels.pop() : "1";
    if (channels.length !== 3) return null;
    function channel(token, percent) {
      if (token === "none") return 0;
      var number = parseFloat(token);
      return token.slice(-1) === "%" ? number / 100 * percent : number;
    }
    var alpha = channel(alphaToken, 1);
    var c;
    if (space === "rgb" || space === "rgba") c = [channel(channels[0], 255) / 255, channel(channels[1], 255) / 255, channel(channels[2], 255) / 255];
    else if (space === "srgb") c = [channel(channels[0], 1), channel(channels[1], 1), channel(channels[2], 1)];
    else {
      var linear;
      if (space === "srgb-linear") linear = [channel(channels[0], 1), channel(channels[1], 1), channel(channels[2], 1)];
      else if (space === "oklab" || space === "oklch") {
        var okLightness = channel(channels[0], 1), okA = channel(channels[1], 0.4), okB = channel(channels[2], 0.4);
        if (space === "oklch") {
          var okHue = parseFloat(channels[2]) * Math.PI / 180 || 0;
          okA = channel(channels[1], 0.4) * Math.cos(okHue);
          okB = channel(channels[1], 0.4) * Math.sin(okHue);
        }
        linear = oklabToLinearSrgb(okLightness, okA, okB);
      } else if (space === "lab" || space === "lch") {
        var labLightness = channel(channels[0], 100), labA = channel(channels[1], 125), labB = channel(channels[2], 125);
        if (space === "lch") {
          var labHue = parseFloat(channels[2]) * Math.PI / 180 || 0;
          labA = channel(channels[1], 150) * Math.cos(labHue);
          labB = channel(channels[1], 150) * Math.sin(labHue);
        }
        linear = multiply(XYZ_TO_LINEAR_SRGB, multiply(D50_TO_D65, labToXyzD50(labLightness, labA, labB)));
      } else if (space === "xyz" || space === "xyz-d65" || space === "xyz-d50") {
        var xyz = [channel(channels[0], 1), channel(channels[1], 1), channel(channels[2], 1)];
        linear = multiply(XYZ_TO_LINEAR_SRGB, space === "xyz-d50" ? multiply(D50_TO_D65, xyz) : xyz);
      } else if (RGB_SPACES[space]) {
        var definition = RGB_SPACES[space];
        var toXyz = multiply(definition.matrix, [channel(channels[0], 1), channel(channels[1], 1), channel(channels[2], 1)].map(definition.linear));
        linear = multiply(XYZ_TO_LINEAR_SRGB, definition.d50 ? multiply(D50_TO_D65, toXyz) : toXyz);
      } else return null;
      c = linear.map(srgbEncoded);
    }
    if (c.some(function (value) { return !isFinite(value); }) || !isFinite(alpha)) return null;
    return {
      r: Math.max(0, Math.min(1, c[0])),
      g: Math.max(0, Math.min(1, c[1])),
      b: Math.max(0, Math.min(1, c[2])),
      a: Math.max(0, Math.min(1, alpha))
    };
  }

  function composite(foreground, background) {
    var alpha = foreground.a + background.a * (1 - foreground.a);
    if (alpha <= 0) return { r: 1, g: 1, b: 1, a: 1 };
    return {
      r: (foreground.r * foreground.a + background.r * background.a * (1 - foreground.a)) / alpha,
      g: (foreground.g * foreground.a + background.g * background.a * (1 - foreground.a)) / alpha,
      b: (foreground.b * foreground.a + background.b * background.a * (1 - foreground.a)) / alpha,
      a: alpha
    };
  }

  function backgroundColorOf(element) {
    var layers = [];
    for (var current = element; current && current instanceof Element; current = composedParentOf(current)) {
      var layer = parsedColor(getComputedStyle(current).backgroundColor);
      if (layer && layer.a > 0) layers.push(layer);
    }
    var result = { r: 1, g: 1, b: 1, a: 1 };
    for (var index = layers.length - 1; index >= 0; index -= 1) {
      result = composite(layers[index], result);
    }
    return result;
  }

  function luminance(color) {
    function channel(value) {
      return value <= 0.04045
        ? value / 12.92
        : Math.pow((value + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
  }

  function contrastRatio(foreground, background) {
    var fg = luminance(composite(foreground, background));
    var bg = luminance(background);
    return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
  }

  function pixelValue(value) {
    var match = /^(-?[0-9]+(?:\.[0-9]+)?)px$/.exec(String(value || "").trim());
    return match ? Number(match[1]) : null;
  }

  function auditWarnings() {
    var warnings = [];
    var seen = new Set();
    var auditedElements = 0;
    function add(ruleId, oid, message, fix) {
      var key = ruleId + "\u0000" + oid;
      if (seen.has(key) || warnings.length >= MAX_AUDIT_WARNINGS) return;
      seen.add(key);
      warnings.push({ ruleId: ruleId, oid: oid, message: message, fix: fix });
    }
    elementsByOid.forEach(function (element, oid) {
      if (auditedElements >= MAX_AUDIT_ELEMENTS) return;
      auditedElements += 1;
      if (!visibleOf(element)) return;
      var computed = getComputedStyle(element);
      // An ellipsis or a line clamp cuts text off on purpose.
      var ellipsis = computed.textOverflow === "ellipsis" && computed.overflowX !== "visible";
      var clamped = !!computed.webkitLineClamp && computed.webkitLineClamp !== "none" && computed.overflowY !== "visible";
      if (
        (!ellipsis && element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1) ||
        (!clamped && element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1)
      ) {
        add(
          "overflow",
          oid,
          "Content overflows this element's layout box.",
          "Increase the box size, allow wrapping, or choose an intentional overflow behavior."
        );
      }
      var spacingProperties = [
        "gap", "rowGap", "columnGap", "paddingTop", "paddingRight",
        "paddingBottom", "paddingLeft", "marginTop", "marginRight",
        "marginBottom", "marginLeft"
      ];
      var offScale = [];
      for (var spacingIndex = 0; spacingIndex < spacingProperties.length; spacingIndex += 1) {
        var spacingProperty = spacingProperties[spacingIndex];
        var pixels = pixelValue(computed[spacingProperty]);
        if (pixels !== null && Math.abs(pixels) > 0.01 && Math.abs(pixels / 4 - Math.round(pixels / 4)) > 0.01) {
          offScale.push(spacingProperty + "=" + pixels + "px");
        }
      }
      if (offScale.length > 0) {
        add(
          "spacing-scale",
          oid,
          "Spacing is off the 4px design scale: " + offScale.slice(0, 3).join(", ") + ".",
          "Use a design spacing token or a multiple of 4px."
        );
      }
      if (directText(element)) {
        var foreground = parsedColor(computed.color);
        if (foreground) {
          var background = backgroundColorOf(element);
          var ratio = contrastRatio(foreground, background);
          var fontSize = pixelValue(computed.fontSize) || 0;
          var weight = Number(computed.fontWeight) || 400;
          var threshold = fontSize >= 24 || (fontSize >= 18.66 && weight >= 700) ? 3 : 4.5;
          if (ratio + 0.01 < threshold) {
            add(
              "contrast",
              oid,
              "Text contrast is " + ratio.toFixed(2) + ":1; this text needs at least " + threshold.toFixed(1) + ":1.",
              "Increase the foreground/background contrast or use a verified color token pair."
            );
          }
        }
      }
    });
    if (elementsByOid.size > MAX_AUDIT_ELEMENTS) {
      add(
        "audit-limit",
        oidOf(frameElement()) || "frame",
        "The design audit sampled the first " + MAX_AUDIT_ELEMENTS + " authored elements.",
        "Audit smaller component scopes when reviewing very large documents."
      );
    }
    return warnings;
  }

  function snapshot(retainAudits) {
    // A snapshot is Default: the host stores it as the frame's own values.
    if (heldState && !heldStateAside) return withoutHeldState(function () { return snapshot(retainAudits); });
    if (structurePreviews.length) return withStructurePresentation(function () { return snapshot(retainAudits); });
    // A snapshot is the semantic cache generation. Theme changes and observed
    // DOM/style mutations both arrive through this boundary.
    authoredStylePropertiesCache = new WeakMap();
    authoredStylesCache = new WeakMap();
    cascadeRuleIndex = null;
    oidStyleRuleIndex = null;
    refreshElementMap();
    var roots = [];
    var treeBudget = { count: 0, truncated: false };
    var body = document.body;
    if (body && oidOf(body)) {
      var bodyNode = treeNode(body, 0, treeBudget);
      if (bodyNode) roots.push(bodyNode);
    } else if (body) {
      for (var index = 0; index < body.children.length; index += 1) {
        var child = body.children[index];
        if (!oidOf(child)) continue;
        var rootNode = treeNode(child, 0, treeBudget);
        if (rootNode) roots.push(rootNode);
      }
    }
    // Structural adoption needs current ancestry immediately. Contrast/style
    // audits are separate readback work, coalesced by the host after editing.
    var warnings = retainAudits && lastSnapshot
      ? lastSnapshot.warnings.filter(function (warning) { return warning.ruleId !== "layer-tree-limit" && elementsByOid.has(warning.oid); })
      : auditWarnings();
    if (treeBudget.truncated) {
      warnings.unshift({
        ruleId: "layer-tree-limit",
        oid: oidOf(frameElement()) || "frame",
        message: "Layers were bounded to " + MAX_TREE_NODES + " nodes and " + MAX_TREE_DEPTH + " nested levels.",
        fix: "Split this document into smaller frames or components before editing deeper layers."
      });
      if (warnings.length > MAX_AUDIT_WARNINGS) warnings.length = MAX_AUDIT_WARNINGS;
    }
    var result = {
      sourceVersion: SOURCE_VERSION,
      revision: revision,
      tree: roots,
      frame: frameDetailsOf(frameElement()),
      warnings: warnings,
      viewport: {
        width: document.documentElement.clientWidth || window.innerWidth,
        height: document.documentElement.clientHeight || window.innerHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY
      }
    };
    lastSnapshot = result;
    return result;
  }

  function styleOnlySnapshot() {
    if (heldState && !heldStateAside) return withoutHeldState(styleOnlySnapshot);
    if (!lastSnapshot) return snapshot();
    authoredStylePropertiesCache = new WeakMap();
    authoredStylesCache = new WeakMap();
    cascadeRuleIndex = null;
    oidStyleRuleIndex = null;
    ensureElementMap();
    var result = {
      sourceVersion: SOURCE_VERSION,
      revision: revision,
      tree: lastSnapshot.tree,
      frame: frameDetailsOf(frameElement()),
      // The engine mutation response owns the authoritative lint refresh. Keep
      // runtime audit payloads off the pointer-up path; the next requested or
      // observed full snapshot recomputes this bounded list.
      warnings: lastSnapshot.warnings,
      viewport: {
        width: document.documentElement.clientWidth || window.innerWidth,
        height: document.documentElement.clientHeight || window.innerHeight,
        scrollX: window.scrollX,
        scrollY: window.scrollY
      }
    };
    lastSnapshot = result;
    return result;
  }

  function ensureElementMap() {
    if (elementMapStale) refreshElementMap();
  }

  function elementForOid(oid) {
    if (typeof oid !== "string" || !oid) {
      throw new Error("nodeId must be a non-empty data-oid.");
    }
    if (oid.indexOf(PART_PREFIX) === 0 && componentAddressing()) {
      var part = partElementFor(oid);
      if (!part) throw new Error("Element not found: " + oid);
      return part;
    }
    if (oid.indexOf(SLOT_PREFIX) === 0 && componentAddressing()) {
      var slot = slotElementFor(oid);
      if (!slot) throw new Error("Element not found: " + oid);
      return slot;
    }
    ensureElementMap();
    var element = elementsByOid.get(oid);
    if (!element) {
      // A miss is the one case worth a walk: an element can only arrive through
      // a path the observer saw, but a rebuild here keeps that a fact.
      refreshElementMap();
      element = elementsByOid.get(oid);
    }
    if (!element) throw new Error("Element not found: " + oid);
    return element;
  }

  function editableOidPath(element) {
    var path = [];
    var current = element;
    var copies = componentMarks && componentAddressing();
    while (current && current instanceof Element) {
      if (oidOf(current)) path.push(current);
      else if (copies) {
        var source = copySourceOf(current);
        if (source && path[path.length - 1] !== source) path.push(source);
      }
      current = composedParentOf(current);
    }
    path.reverse();
    // Legacy documents may put a frame oid on <body>. It is an ownership
    // shell, not the first editable top-level layer when descendants exist.
    if (path.length > 1 && path[0] === document.body) path.shift();
    return path;
  }

  function elementAtLoc(x, y, mode, selectedNodeId) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error("x and y must be finite frame coordinates.");
    }
    ensureElementMap();
    // Hover samples this every frame: the single topmost hit usually has an
    // editable path, and the full point list is walked only when it does not.
    var top = deepElementFromPoint(x, y);
    var path = top ? editableOidPath(top) : [];
    if (path.length === 0) {
      visitElementsFromPoint(x, y, function (element) {
        path = editableOidPath(element);
        return path.length > 0;
      });
    }
    if (path.length > 0) {
      var hitMode = mode === "deepest" || mode === "top-level" ||
        mode === "preserve" || mode === "descend" ? mode : "deepest";
      var chosen = hitMode === "deepest" ? path[path.length - 1] : path[0];
      if (hitMode === "preserve" || hitMode === "descend") {
        var selectedIndex = -1;
        for (var pathIndex = 0; pathIndex < path.length; pathIndex += 1) {
          if (oidOf(path[pathIndex]) === selectedNodeId) selectedIndex = pathIndex;
        }
        if (hitMode === "preserve" && selectedIndex >= 0) {
          chosen = path[selectedIndex];
        } else if (hitMode === "descend" && selectedIndex >= 0) {
          chosen = path[Math.min(selectedIndex + 1, path.length - 1)];
        } else if (typeof selectedNodeId === "string" && selectedNodeId) {
          refreshElementMap();
          var selectedElement = elementsByOid.get(selectedNodeId);
          if (selectedElement) {
            var selectedDepth = editableOidPath(selectedElement).length;
            var targetIndex = Math.min(
              path.length - 1,
              Math.max(0, selectedDepth - 1 + (hitMode === "descend" ? 1 : 0))
            );
            chosen = path[targetIndex];
          }
        }
      }
      return detailsOf(chosen);
    }
    return null;
  }

  function elementsInRect(x, y, width, height, scopeNodeId) {
    if (
      !Number.isFinite(x) || !Number.isFinite(y) ||
      !Number.isFinite(width) || !Number.isFinite(height) ||
      width < 0 || height < 0 || width > 100000 || height > 100000
    ) {
      throw new Error("Selection rectangle must contain bounded finite coordinates.");
    }
    ensureElementMap();
    var scope = scopeNodeId ? elementForOid(scopeNodeId) : document.body;
    var right = x + width;
    var bottom = y + height;
    var result = [];
    var scopeChildren = composedChildrenOf(scope);
    for (var index = 0; index < scopeChildren.length; index += 1) {
      var element = scopeChildren[index];
      if (!oidOf(element) || !visibleOf(element)) continue;
      var rect = rectOf(element);
      if (rect.width <= 0 || rect.height <= 0) continue;
      var intersects =
        rect.x < right && rect.x + rect.width > x &&
        rect.y < bottom && rect.y + rect.height > y;
      if (intersects) result.push(detailsOf(element));
      if (result.length >= 128) break;
    }
    return result;
  }

  function withoutObservedMutations(work) {
    var resume = observer && observing;
    if (resume) {
      // Authored scripts are stripped and blocked by CSP, so every mutation
      // source in this document is runtime-owned. Disconnecting before preview
      // writes suppresses only ephemeral runtime churn; revisit this if authored
      // execution is ever introduced.
      observer.takeRecords();
      observer.disconnect();
      observing = false;
    }
    try {
      return work();
    } finally {
      if (resume && !disposed) startObserving();
    }
  }

  function detailsAfterLayout(element) {
    return new Promise(function (resolve) {
      var settled = false;
      var fallback = null;
      function finish() {
        if (settled) return;
        settled = true;
        if (fallback !== null) window.clearTimeout(fallback);
        resolve(detailsOf(element));
      }
      fallback = window.setTimeout(finish, 50);
      if (document.visibilityState !== "visible") {
        finish();
        return;
      }
      window.requestAnimationFrame(finish);
    });
  }

  function setNodeVisibility(oid, visible) {
    var element = elementForOid(oid);
    var changed = withoutObservedMutations(function () {
      var wasVisible = visibleOf(element);
      var prior = visibilityOverridesByOid.get(oid);
      if (!prior) {
        prior = {
          value: element.style.getPropertyValue("display"),
          priority: element.style.getPropertyPriority("display"),
          hidden: element.hidden
        };
        visibilityOverridesByOid.set(oid, prior);
      }
      if (visible) {
        element.hidden = false;
        if (prior.value) {
          element.style.setProperty("display", prior.value, prior.priority);
        } else {
          element.style.removeProperty("display");
        }
        if (!visibleOf(element)) {
          element.style.setProperty("display", "revert", "important");
        }
      } else {
        element.hidden = prior.hidden;
        element.style.setProperty("display", "none", "important");
      }
      return visibleOf(element) !== wasVisible;
    });
    // Visibility is a semantic document change, not ephemeral preview churn.
    // The observer is suppressed across the write, so publish the resulting
    // generation here: the host's layer tree must carry the new visible flags
    // within this interaction, or its next toggle would repeat this one.
    if (changed) publishGenerationNow();
    return detailsAfterLayout(element);
  }

  function setTheme(theme, base) {
    if (theme !== null && (typeof theme !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(theme))) {
      throw new Error("theme must be null or a portable theme name.");
    }
    if (base !== undefined && base !== null && (typeof base !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(base))) {
      throw new Error("baseTheme must be null or a portable theme name.");
    }
    // The default theme can change without a new handshake, so it travels
    // with every theme the host applies. Absent: the host did not say.
    var nextBase = base === undefined ? undefined : base;
    var baseChanged = nextBase !== defaultTheme;
    defaultTheme = nextBase;
    var currentTheme = document.documentElement.getAttribute("data-zd-theme");
    // Re-applying the active mode is a semantic no-op. Reuse the exact cached
    // snapshot so the host store can preserve reference identity and avoid a
    // second React commit during iframe readiness.
    if (currentTheme === theme) {
      // A new default theme changes only what each value lists for it.
      if (baseChanged) resetStyleCaches();
      return lastSnapshot || snapshot();
    }
    // Only a theme that changes ends a held state.
    releaseHeldState(true);
    withoutObservedMutations(function () {
      if (theme === null) document.documentElement.removeAttribute("data-zd-theme");
      else document.documentElement.setAttribute("data-zd-theme", theme);
    });
    suspendAuthoredMotion();
    revision += 1;
    return snapshot();
  }

  /** Show a linked Design stylesheet's in-flight text in place of its inlined
   * copy (data-zeros-source), or restore the generation's text with null.
   * Only this document changes; the saved generation replaces it. */
  function previewStylesheet(file, css) {
    if (typeof file !== "string" || !file || file.length > 1024) {
      throw new Error("file must be a Design stylesheet path.");
    }
    if (css !== null && (typeof css !== "string" || css.length > MAX_PREVIEW_STYLESHEET_CHARS)) {
      throw new Error("css must be null or bounded stylesheet text.");
    }
    var sheets = Array.prototype.filter.call(
      document.querySelectorAll("style[data-zeros-source]"),
      function (element) { return element.getAttribute("data-zeros-source") === file; }
    );
    var applied = 0;
    var changed = false;
    withoutObservedMutations(function () {
      sheets.forEach(function (element) {
        applied += 1;
        if (css === null) {
          if (!previewStylesheetTexts.has(element)) return;
          element.textContent = previewStylesheetTexts.get(element);
          previewStylesheetTexts.delete(element);
          changed = true;
          return;
        }
        if (!previewStylesheetTexts.has(element)) previewStylesheetTexts.set(element, element.textContent);
        if (element.textContent === css) return;
        element.textContent = css;
        changed = true;
      });
    });
    if (!changed) return { applied: applied, snapshot: lastSnapshot || snapshot() };
    suspendAuthoredMotion();
    revision += 1;
    return { applied: applied, snapshot: styleOnlySnapshot() };
  }

  function previewStyleProperties(property) {
    var probe = document.createElement("div").style;
    probe.setProperty(property, "initial");
    return probe.length ? Array.from(probe) : [property];
  }

  function restorePreviewStyle(element, prior) {
    prior.effects.forEach(function (effect) {
      if (effect.value) element.style.setProperty(effect.property, effect.value, effect.priority);
      else element.style.removeProperty(effect.property);
      if (prior.rule) {
        if (effect.ruleValue) prior.rule.style.setProperty(effect.property, effect.ruleValue, effect.rulePriority);
        else prior.rule.style.removeProperty(effect.property);
      }
    });
  }

  function applyPreviewStyles(element, oid, styles, suspendMotion) {
    if (!styles || typeof styles !== "object" || Array.isArray(styles)) {
      throw new Error("styles must be an object.");
    }
    var entries = Object.entries(styles);
    if (entries.length < 1 || entries.length > 64) {
      throw new Error("styles must contain between 1 and 64 properties.");
    }
    entries.forEach(function (entry) {
      if (!/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(entry[0]) || (typeof entry[1] !== "string" && entry[1] !== null)) throw new Error("Invalid preview style: " + entry[0]);
    });
    var priorByProperty = previewStyleOverridesByOid.get(oid);
    var entering = !priorByProperty;
    if (!priorByProperty) {
      priorByProperty = new Map();
      previewStyleOverridesByOid.set(oid, priorByProperty);
    }
    if (entries.some(function (entry) { return !priorByProperty.has(entry[0]); })) {
      var originalInline = document.createElement("div").style;
      originalInline.cssText = element.style.cssText;
      var originalRules = new Map();
      priorByProperty.forEach(function (prior) {
        if (prior.rule && !originalRules.has(prior.rule)) {
          var original = document.createElement("div").style;
          original.cssText = prior.rule.style.cssText;
          originalRules.set(prior.rule, original);
        }
        prior.effects.forEach(function (effect) {
          if (effect.value) originalInline.setProperty(effect.property, effect.value, effect.priority);
          else originalInline.removeProperty(effect.property);
          if (prior.rule) {
            var rule = originalRules.get(prior.rule);
            if (effect.ruleValue) rule.setProperty(effect.property, effect.ruleValue, effect.rulePriority);
            else rule.removeProperty(effect.property);
          }
        });
      });
      entries.forEach(function (entry) {
        var property = entry[0];
        if (priorByProperty.has(property)) return;
        var inlineValue = originalInline.getPropertyValue(property);
        var exactRules = inlineValue ? [] : exactTopLevelStyleRules(oid, property);
        var rule = exactRules.length === 1 ? exactRules[0] : null;
        var originalRule = rule ? originalRules.get(rule) || rule.style : null;
        priorByProperty.set(property, {
          value: inlineValue,
          priority: originalInline.getPropertyPriority(property),
          rule: rule,
          ruleValue: originalRule ? originalRule.getPropertyValue(property) : "",
          rulePriority: originalRule ? originalRule.getPropertyPriority(property) : "",
          effects: previewStyleProperties(property).map(function (affected) {
            return {
              property: affected,
              value: originalInline.getPropertyValue(affected),
              priority: originalInline.getPropertyPriority(affected),
              ruleValue: originalRule ? originalRule.getPropertyValue(affected) : "",
              rulePriority: originalRule ? originalRule.getPropertyPriority(affected) : ""
            };
          })
        });
      });
    }
    withoutObservedMutations(function () {
      for (var index = 0; index < entries.length; index += 1) {
        var property = entries[index][0];
        var value = entries[index][1];
        var prior = priorByProperty.get(property);
        prior.latestValue = value;
        if (prior.rule) {
          element.style.removeProperty(property);
          if (value === null) prior.rule.style.removeProperty(property);
          else prior.rule.style.setProperty(property, value, prior.rulePriority);
        } else if (value === null) element.style.removeProperty(property);
        else element.style.setProperty(property, value, prior.priority);
      }
    });
    // The first write of a preview clears the document, because anything already
    // running would repaint against the editor. Every later write in the same
    // preview can only have started something on this element.
    if (suspendMotion !== false) {
      if (entering) suspendAuthoredMotion();
      else suspendElementMotion(element);
    }
  }

  function previewStyles(oid, styles) {
    var element = layerBoxOf(elementForOid(oid));
    applyPreviewStyles(element, oid, styles);
    return detailsAfterLayout(element);
  }

  function geometryStylesOf(computed) {
    var styles = {};
    for (var index = 0; index < GEOMETRY_STYLE_PROPERTIES.length; index += 1) {
      var property = GEOMETRY_STYLE_PROPERTIES[index];
      styles[property] = computed[property] || "";
    }
    return styles;
  }

  /** Measure one element the way a gesture needs it: in this task, right after
   * the write, with no animation frame in between.
   *
   * Reading a rect flushes layout synchronously, so the first read already
   * reflects the styles just applied — and every later read in this same task is
   * free, which is what lets the children come along without a second reflow. */
  function geometryOf(element, includeChildren) {
    element = layerBoxOf(element);
    var oid = targetOidOf(element);
    if (!oid) throw new Error("The selected element has no stable data-oid.");
    var computed = getComputedStyle(element);
    var rect = rectOf(element);
    var box = boxOf(element, computed, rect);
    var transformed = box.rotation !== 0 || box.scaleX !== 1 || box.scaleY !== 1;
    var children = [];
    if (includeChildren) {
      var geometryChildren = composedChildrenOf(element);
      for (var index = 0; index < geometryChildren.length; index += 1) {
        if (children.length >= GEOMETRY_CHILD_LIMIT || index >= ${DESIGN_LAYOUT_CHILD_LIMIT}) break;
        var childOid = oidOf(geometryChildren[index]);
        var child = layerBoxOf(geometryChildren[index]);
        if (!childOid || geometryChildren[index].hidden) continue;
        var childComputed = getComputedStyle(child);
        // Layout participation, not paint: a visibility:hidden item still holds
        // its slot, while display:none and display:contents boxes hold none.
        if (childComputed.display === "none" || childComputed.display === "contents") continue;
        var childRect = rectOf(child);
        if (childRect.width <= 0 && childRect.height <= 0) continue;
        var entry = {
          oid: childOid,
          rect: childRect,
          name: nameOf(child),
          // Margins are part of the space between two boxes but not the gap.
          styles: {
            position: childComputed.position || "",
            order: childComputed.order || "",
            marginTop: childComputed.marginTop || "",
            marginRight: childComputed.marginRight || "",
            marginBottom: childComputed.marginBottom || "",
            marginLeft: childComputed.marginLeft || ""
          }
        };
        if (childComputed.visibility === "hidden" || childComputed.visibility === "collapse") {
          entry.hidden = true;
        }
        if (transformed) {
          var childLayout = layoutOf(child, childComputed);
          var childSize = borderBoxSizeOf(childComputed);
          // Layout offsets ignore scrolling; the painted box does not.
          entry.local = {
            x: childLayout.x - (element.scrollLeft || 0),
            y: childLayout.y - (element.scrollTop || 0),
            width: childSize ? childSize.width : childRect.width,
            height: childSize ? childSize.height : childRect.height
          };
        }
        children.push(entry);
      }
    }
    return {
      sourceVersion: SOURCE_VERSION,
      oid: oid,
      rect: rect,
      box: box,
      borderCoordinateSpace: borderCoordinateSpaceOf(element, computed, rect),
      parentCoordinateSpace: parentCoordinateSpaceOf(element),
      styles: geometryStylesOf(computed),
      children: children
    };
  }

  function previewGeometry(oid, styles, includeChildren) {
    var element = layerBoxOf(elementForOid(oid));
    if (styles !== undefined && styles !== null) {
      applyPreviewStyles(element, oid, styles);
    }
    return geometryOf(element, includeChildren === true);
  }

  function measureLayout(args) {
    var updates = args.updates || [];
    var nodeIds = args.nodeIds || [];
    if (!Array.isArray(updates) || updates.length > ${DESIGN_LAYOUT_CHILD_LIMIT + 1} ||
        !Array.isArray(nodeIds) || nodeIds.length > 64 ||
        nodeIds.some(function (oid) { return typeof oid !== "string" || !oid || oid.length > 256; })) {
      throw new Error("Layout measurement is too large or has invalid targets.");
    }
    updates.forEach(function (update) {
      if (!update || typeof update.nodeId !== "string" || !update.nodeId || update.nodeId.length > 256 ||
          !update.styles || typeof update.styles !== "object" || Array.isArray(update.styles)) throw new Error("Invalid layout measurement styles.");
      var entries = Object.entries(update.styles);
      if (entries.length > 64 || entries.some(function (entry) {
        return !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(entry[0]) ||
          (entry[1] !== null && (typeof entry[1] !== "string" || entry[1].length > 2048));
      })) throw new Error("Invalid layout measurement styles.");
    });
    var motionScopes = [document];
    var motionScopeSet = new Set(motionScopes);
    var motionScopeQueue = [];
    var importantTransitionElements = new Set();
    var animationNameUpdates = new Map();
    updates.forEach(function (update) {
      if (Object.prototype.hasOwnProperty.call(update.styles, "animation-name")) {
        var names = animationNameUpdates.get(update.nodeId) || [];
        names.push(update.styles["animation-name"]);
        animationNameUpdates.set(update.nodeId, names);
      }
    });
    var motionNodeCount = 0;
    var documentRoot = document.body || document.documentElement;
    var queueShadowRoot = function (element) {
      var shadow = shadowRootOf(element);
      if (shadow && !motionScopeSet.has(shadow)) {
        if (motionScopes.length >= 256) throw new Error("Layout measurement exceeds its motion isolation safety budget.");
        motionScopeSet.add(shadow);
        motionScopes.push(shadow);
        motionScopeQueue.push(shadow);
      }
    };
    var inspectMotionElement = function (element) {
      motionNodeCount += 1;
      if (motionNodeCount > 20000) throw new Error("Layout measurement exceeds its motion isolation safety budget.");
      queueShadowRoot(element);
      if (element.style && [
        "transition", "transition-property", "transition-duration", "transition-delay", "transition-behavior"
      ].some(function (property) { return element.style.getPropertyPriority(property) === "important"; })) {
        importantTransitionElements.add(element);
      }
    };
    if (documentRoot) {
      inspectMotionElement(documentRoot);
      var documentWalker = document.createTreeWalker(documentRoot, NodeFilter.SHOW_ELEMENT);
      for (var documentNode = documentWalker.nextNode(); documentNode; documentNode = documentWalker.nextNode()) {
        inspectMotionElement(documentNode);
      }
    }
    while (motionScopeQueue.length) {
      var shadowScope = motionScopeQueue.shift();
      var shadowWalker = document.createTreeWalker(shadowScope, NodeFilter.SHOW_ELEMENT);
      for (var shadowNode = shadowWalker.nextNode(); shadowNode; shadowNode = shadowWalker.nextNode()) {
        inspectMotionElement(shadowNode);
      }
    }
    var measurementAnimations = [];
    var seenAnimations = new Set();
    var activeTransition = false;
    var changedCssAnimationName = false;
    motionScopes.forEach(function (scope) {
      if (typeof scope.getAnimations !== "function") return;
      scope.getAnimations({ subtree: true }).forEach(function (animation) {
        if (seenAnimations.has(animation)) return;
        seenAnimations.add(animation);
        var isTransition = typeof CSSTransition === "function" && animation instanceof CSSTransition;
        var isCssAnimation = typeof CSSAnimation === "function" && animation instanceof CSSAnimation;
        if (isTransition && (animation.playState === "running" || animation.playState === "paused" || animation.pending)) {
          activeTransition = true;
          return;
        }
        var effect = animation.effect;
        if (!effect || !("target" in effect) || !effect.target) return;
        var currentTime = animation.currentTime;
        var playState = animation.playState;
        if (animation.pending || currentTime === null || (playState === "running" && animation.startTime === null)) {
          throw new Error("Layout measurement cannot safely preserve a pending animation or one without a current time. Wait for it to settle and retry.");
        }
        if (isCssAnimation && animationNameUpdates.has(targetOidOf(effect.target))) {
          var currentName = window.getComputedStyle(effect.target).animationName;
          if (animationNameUpdates.get(targetOidOf(effect.target)).some(function (name) {
            return name === null || name.trim() !== currentName;
          })) changedCssAnimationName = true;
        }
        if (measurementAnimations.length >= 1024) throw new Error("Layout measurement exceeds its motion isolation safety budget.");
        measurementAnimations.push({
          animation: animation,
          effect: effect,
          target: effect.target,
          currentTime: currentTime,
          playState: playState,
          startTime: animation.startTime
        });
      });
    });
    if (activeTransition) {
      throw new Error("Active CSS transitions prevent layout measurement. Wait for them to finish, or stop frame playback and retry.");
    }
    if (changedCssAnimationName) {
      throw new Error("Layout measurement cannot safely preserve a CSS animation when changing animation-name on its target. Measure without changing animation-name, then apply that edit separately.");
    }
    var saved = {
      elements: elementsByOid, elementMapStale: elementMapStale, componentMarks: componentMarks,
      visibility: visibilityOverridesByOid, styles: previewStyleOverridesByOid,
      text: previewTextOverridesByOid, moves: previewMovesByOid, inserts: previewInsertsByOid,
      structure: structurePreviews, authoredProperties: authoredStylePropertiesCache,
      authoredStyles: authoredStylesCache, cascade: cascadeRuleIndex, oidRules: oidStyleRuleIndex,
      revision: revision, snapshot: lastSnapshot
    };
    var relationships = new Map();
    var inline = new Map();
    var transitionTargets = new Set();
    var declarations = new Map();
    var textChildren = new Map();
    var disabledSheets = new Map();
    var temporarySheets = [];
    var transitionSuppressionRules = [];
    var transitionSuppressionAdoptedSheets = [];
    var previewElements = new Map();
    var bytes = 0;
    var reserve = function (value) {
      bytes += typeof value === "string" ? value.length * 2 : 128;
      if (bytes > 4 * 1024 * 1024) throw new Error("Layout measurement exceeds its safety budget.");
    };
    var selectors = new Map();
    function rememberSelectors(plan) {
      (plan.selectors || []).forEach(function (edit) {
        if (selectors.has(edit.rule)) return;
        reserve(edit.rule.selectorText);
        selectors.set(edit.rule, edit.rule.selectorText);
      });
    }
    var rememberDeclaration = function (style) {
      if (declarations.has(style)) return;
      var text = style.cssText;
      reserve(text);
      declarations.set(style, text);
    };
    var rememberInline = function (element) {
      if (!element || !element.style || inline.has(element)) return;
      var value = element.getAttribute("style");
      reserve(value);
      inline.set(element, value);
      transitionTargets.add(element);
      rememberDeclaration(element.style);
    };
    var rememberNode = function (element) {
      if (!element || relationships.has(element)) return;
      reserve(element);
      relationships.set(element, { parent: element.parentNode, before: element.nextSibling });
      rememberInline(element);
    };
    var rememberStyles = function (element, oid) {
      rememberInline(element);
      (styleRulesByOid().get(oid) || []).forEach(function (rule) { rememberDeclaration(rule.style); });
    };
    var savedElementForOid = function (oid) {
      if (saved.elements.has(oid)) return saved.elements.get(oid);
      if (saved.moves.has(oid)) return saved.moves.get(oid).element;
      if (saved.inserts.has(oid)) return saved.inserts.get(oid).element;
      for (var previewIndex = 0; previewIndex < saved.structure.length; previewIndex += 1) {
        var plan = saved.structure[previewIndex].plan;
        var planned = plan.inserts.concat(plan.deletes);
        for (var nodeIndex = 0; nodeIndex < planned.length; nodeIndex += 1) {
          if (oidOf(planned[nodeIndex].element) === oid) return planned[nodeIndex].element;
        }
      }
      return elementForOid(oid);
    };
    var disableSheet = function (sheet) {
      if (!sheet || disabledSheets.has(sheet)) return;
      disabledSheets.set(sheet, sheet.disabled);
      sheet.disabled = true;
    };
    importantTransitionElements.forEach(rememberInline);
    var activeElement = document.activeElement;
    var selection = window.getSelection();
    var ranges = [];
    if (selection) for (var rangeIndex = 0; rangeIndex < selection.rangeCount; rangeIndex += 1) ranges.push(selection.getRangeAt(rangeIndex).cloneRange());
    var addTransitionSuppression = function () {
      var sentinel = "zeros-layout-measure-sentinel-" + String(revision);
      while (motionScopes.some(function (scope) {
        return scope.getElementById ? scope.getElementById(sentinel) : scope.querySelector("#" + sentinel);
      })) sentinel += "-x";
      var specificity = "";
      for (var index = 0; index < 16; index += 1) specificity += ":not(#" + sentinel + ")";
      var rule = "@layer { *" + specificity + ", *" + specificity + "::before, *" + specificity +
        "::after, *" + specificity + "::marker, *" + specificity +
        "::backdrop { transition-property: none !important; transition-duration: 0s !important; transition-delay: 0s !important; } }";
      var temporarilyDisabled = new Set();
      previewStylesheetTexts.forEach(function (_text, element) {
        if (element.sheet) temporarilyDisabled.add(element.sheet);
      });
      document.querySelectorAll("style[data-zeros-runtime-options],style[data-zeros-runtime-instance-options]").forEach(function (element) {
        if (element.sheet) temporarilyDisabled.add(element.sheet);
      });
      var sheetsForScope = function (scope) {
        var sheets = [];
        var addSheet = function (sheet) {
          if (sheet && sheets.indexOf(sheet) < 0) sheets.push(sheet);
        };
        if (scope.nodeType === 9) {
          Array.from(scope.styleSheets).forEach(addSheet);
        } else {
          scope.querySelectorAll("style,link[rel~='stylesheet']").forEach(function (element) {
            addSheet(element.sheet);
          });
        }
        if (scope.adoptedStyleSheets) Array.from(scope.adoptedStyleSheets).forEach(addSheet);
        return sheets;
      };
      var addSuppressionRule = function (scope) {
        var sheets = sheetsForScope(scope);
        for (var sheetIndex = 0; sheetIndex < sheets.length; sheetIndex += 1) {
          var sheet = sheets[sheetIndex];
          if (sheet.disabled || temporarilyDisabled.has(sheet)) continue;
          // A rule in a sheet whose media does not match is never applied.
          var media = sheet.media && sheet.media.mediaText;
          if (media && !window.matchMedia(media).matches) continue;
          try {
            var rules = sheet.cssRules;
            var insertionIndex = 0;
            while (insertionIndex < rules.length &&
                   (rules[insertionIndex].type === CSSRule.CHARSET_RULE ||
                    rules[insertionIndex].type === CSSRule.IMPORT_RULE)) insertionIndex += 1;
            var insertedIndex = sheet.insertRule(rule, insertionIndex);
            transitionSuppressionRules.push({ sheet: sheet, rule: sheet.cssRules[insertedIndex] });
            return;
          } catch (_error) {
            // Try the next stylesheet; unreadable and unmodifiable sheets are
            // not safe places for a reversible temporary rule.
          }
        }
        if (typeof CSSStyleSheet !== "function" || !("adoptedStyleSheets" in scope)) {
          throw new Error("Layout measurement cannot isolate motion in this scope.");
        }
        var adopted = new CSSStyleSheet();
        if (typeof adopted.replaceSync !== "function") {
          throw new Error("Layout measurement cannot isolate motion in this scope.");
        }
        adopted.replaceSync(rule);
        var originalSheets = Array.from(scope.adoptedStyleSheets || []);
        transitionSuppressionAdoptedSheets.push({ scope: scope, original: originalSheets });
        scope.adoptedStyleSheets = originalSheets.concat(adopted);
      };
      motionScopes.forEach(addSuppressionRule);
      transitionTargets.forEach(function (element) {
        element.style.setProperty("transition-property", "none", "important");
      });
    };
    var suppressInlineTransitions = function () {
      transitionTargets.forEach(function (element) {
        element.style.setProperty("transition-property", "none", "important");
      });
    };
    var restoreAnimations = function () {
      var failure = null;
      measurementAnimations.forEach(function (state) {
        var animation = state.animation;
        var attempt = function (work) {
          try { work(); } catch (error) { if (!failure) failure = error; }
        };
        attempt(function () {
          if (animation.effect !== state.effect) animation.effect = state.effect;
        });
        attempt(function () {
          if (state.effect.target !== state.target) state.effect.target = state.target;
        });
        attempt(function () {
          if (state.playState === "running" && animation.playState !== "running") animation.play();
          else if (state.playState === "paused" && animation.playState !== "paused") animation.pause();
          else if (state.playState === "finished" && animation.playState !== "finished") animation.finish();
        });
        attempt(function () {
          if (state.currentTime !== null && animation.currentTime !== state.currentTime) {
            animation.currentTime = state.currentTime;
          }
        });
      });
      if (failure) throw failure;
    };
    var detachAnimations = function () {
      measurementAnimations.forEach(function (state) {
        if (state.animation.playState === "running") state.animation.pause();
        if (state.currentTime !== null) state.animation.currentTime = state.currentTime;
        if (state.animation.effect !== null) state.animation.effect = null;
      });
    };
    var flushMotionScopes = function () {
      motionScopes.forEach(function (scope) {
        var element = scope.nodeType === 9 ? scope.documentElement : scope.host;
        if (element) element.getBoundingClientRect();
      });
    };
    return withoutObservedMutations(function () {
      try {
        // Original maps and caches never participate in temporary tree reads:
        // refreshElementMap prunes missing nodes, including projected deletes.
        visibilityOverridesByOid = new Map(saved.visibility);
        previewStyleOverridesByOid = new Map();
        previewTextOverridesByOid = new Map();
        previewMovesByOid = new Map();
        previewInsertsByOid = new Map();
        structurePreviews = [];
        elementsByOid = new Map(saved.elements);
        authoredStylePropertiesCache = new WeakMap();
        authoredStylesCache = new WeakMap();
        cascadeRuleIndex = null;
        oidStyleRuleIndex = null;

        saved.styles.forEach(function (properties, oid) {
          var element = layerBoxOf(elementForOid(oid));
          previewElements.set(oid, element);
          rememberStyles(element, oid);
          properties.forEach(function (prior) { if (prior.rule) rememberDeclaration(prior.rule.style); });
        });
        saved.text.forEach(function (_preview, oid) {
          var element = elementForOid(oid);
          rememberInline(element);
          var children = Array.from(element.childNodes);
          children.forEach(reserve);
          textChildren.set(element, children);
        });
        saved.moves.forEach(function (prior) { rememberNode(prior.element); });
        saved.inserts.forEach(function (preview) { rememberNode(preview.element); });
        saved.structure.forEach(function (preview) {
          rememberSelectors(preview.plan);
          preview.plan.inserts.forEach(function (insert) { rememberNode(insert.element); });
          preview.plan.deletes.forEach(function (deleted) { rememberNode(deleted.element); });
        });
        updates.forEach(function (update) {
          rememberInline(layerBoxOf(savedElementForOid(update.nodeId)));
        });
        var history = [];
        if (historyPresentationTarget !== null && paintedSourceVersion !== SOURCE_VERSION) {
          var versions = generationHistory.length ? [generationHistory[0].from].concat(generationHistory.map(function (entry) { return entry.to; })) : [SOURCE_VERSION];
          var from = versions.lastIndexOf(paintedSourceVersion);
          var to = versions.lastIndexOf(SOURCE_VERSION);
          if (from < 0 || to < 0) throw new Error("History generation is no longer retained.");
          history = generationHistory.slice(Math.min(from, to), Math.max(from, to));
          history.forEach(function (entry) {
            rememberSelectors(entry);
            (entry.moves || []).forEach(function (move) { rememberNode(move.element); });
            (entry.inserts || []).forEach(function (insert) { rememberNode(insert.element); });
            (entry.deletes || []).forEach(function (deleted) { rememberNode(deleted.element); });
            entry.changes.forEach(function (change) {
              rememberDeclaration(change.target);
              saved.elements.forEach(function (element) {
                var box = layerBoxOf(element);
                if (box && box.style === change.target) rememberInline(box);
              });
            });
          });
        }
        addTransitionSuppression();
        detachAnimations();
        // Capture first, then invert projections using their existing nodes.
        // Every write below is covered by the outer finally, even a partial throw.
        saved.styles.forEach(function (properties, oid) {
          properties.forEach(function (prior) { restorePreviewStyle(previewElements.get(oid), prior); });
        });
        Array.from(saved.moves.values()).reverse().forEach(function (prior) {
          prior.parent.insertBefore(prior.element, prior.before && prior.before.parentNode === prior.parent ? prior.before : null);
        });
        Array.from(saved.inserts.values()).reverse().forEach(function (preview) {
          if (preview.element.parentNode) preview.element.remove();
        });
        saved.structure.slice().reverse().forEach(function (preview) {
          paintCopySelectors(preview.plan, false);
          preview.plan.inserts.slice().reverse().forEach(function (insert) { insert.element.remove(); });
          preview.plan.deletes.slice().reverse().forEach(function (deleted) {
            deleted.parent.insertBefore(deleted.element, deleted.before && deleted.before.parentNode === deleted.parent ? deleted.before : null);
          });
        });
        saved.text.forEach(function (preview, oid) {
          var element = saved.elements.get(oid) || elementForOid(oid);
          element.textContent = preview.text;
          restoreTextPreviewPaint(element, preview);
        });
        if (history.length) replayLayoutHistory(paintedSourceVersion, SOURCE_VERSION);
        // Keep existing CSSStyleSheet/rule identities intact. The temporary
        // original sheet occupies the same cascade position as its preview.
        previewStylesheetTexts.forEach(function (original, element) {
          reserve(original);
          var baseline = document.createElement("style");
          baseline.textContent = original;
          if (element.hasAttribute("media")) baseline.setAttribute("media", element.getAttribute("media"));
          ["data-zeros-source", "data-zeros-component"].forEach(function (attribute) {
            if (element.hasAttribute(attribute)) baseline.setAttribute(attribute, element.getAttribute(attribute));
          });
          temporarySheets.push(baseline);
          disableSheet(element.sheet);
          element.parentNode.insertBefore(baseline, element.nextSibling);
        });
        document.querySelectorAll("style[data-zeros-runtime-options],style[data-zeros-runtime-instance-options]").forEach(function (element) {
          disableSheet(element.sheet);
        });
        elementMapStale = true;
        refreshElementMap();
        resetStyleCaches();
        oidStyleRuleIndex = null;
        updates.forEach(function (update) {
          var element = layerBoxOf(elementForOid(update.nodeId));
          rememberStyles(element, update.nodeId);
          if (Object.keys(update.styles).length) applyPreviewStyles(element, update.nodeId, update.styles, false);
        });
        resetStyleCaches();
        flushMotionScopes();
        detachAnimations();
        return nodeIds.map(function (oid) { return detailsOf(elementForOid(oid), false, args.relocation === true); });
      } finally {
        var failure = null;
        var restore = function (work) {
          try { work(); } catch (error) { if (!failure) failure = error; }
        };
        var restored = new Set();
        var restoreNode = function (element) {
          if (restored.has(element)) return;
          restored.add(element);
          var relation = relationships.get(element);
          if (!relation) return;
          if (relationships.has(relation.parent)) restoreNode(relation.parent);
          if (relationships.has(relation.before)) restoreNode(relation.before);
          if (!relation.parent) {
            if (element.parentNode) element.remove();
          } else if (element.parentNode !== relation.parent || element.nextSibling !== relation.before) {
            relation.parent.insertBefore(element, relation.before);
          }
        };
        selectors.forEach(function (text, rule) { restore(function () { rule.selectorText = text; }); });
        relationships.forEach(function (_relation, element) { restore(function () { restoreNode(element); }); });
        textChildren.forEach(function (children, element) {
          restore(function () {
            // Text preview owns these direct text children; preserve the live
            // objects and their ranges instead of recreating them from strings.
            Array.from(element.childNodes).forEach(function (child) {
              if (children.indexOf(child) < 0) element.removeChild(child);
            });
            for (var index = children.length - 1; index >= 0; index -= 1) {
              var before = children[index + 1] || null;
              if (children[index].parentNode !== element || children[index].nextSibling !== before) element.insertBefore(children[index], before);
            }
          });
        });
        var inlineStyles = new Set();
        inline.forEach(function (_value, element) { inlineStyles.add(element.style); });
        declarations.forEach(function (text, style) {
          if (!inlineStyles.has(style)) restore(function () { if (style.cssText !== text) style.cssText = text; });
        });
        temporarySheets.forEach(function (element) { restore(function () { element.remove(); }); });
        disabledSheets.forEach(function (disabled, sheet) { restore(function () { sheet.disabled = disabled; }); });
        inline.forEach(function (value, element) {
          restore(function () {
            if (value === null) {
              element.getAttribute("style");
              element.removeAttribute("style");
            } else if (element.getAttribute("style") !== value) element.setAttribute("style", value);
          });
        });
        restore(function () { suppressInlineTransitions(); });
        elementsByOid = saved.elements;
        elementMapStale = saved.elementMapStale;
        componentMarks = saved.componentMarks;
        visibilityOverridesByOid = saved.visibility;
        previewStyleOverridesByOid = saved.styles;
        previewTextOverridesByOid = saved.text;
        previewMovesByOid = saved.moves;
        previewInsertsByOid = saved.inserts;
        structurePreviews = saved.structure;
        authoredStylePropertiesCache = saved.authoredProperties;
        authoredStylesCache = saved.authoredStyles;
        cascadeRuleIndex = saved.cascade;
        oidStyleRuleIndex = saved.oidRules;
        revision = saved.revision;
        lastSnapshot = saved.snapshot;
        restore(function () {
          if (activeElement && activeElement.isConnected && document.activeElement !== activeElement) activeElement.focus({ preventScroll: true });
          if (selection && ranges.length && relationships.size + textChildren.size > 0) {
            selection.removeAllRanges();
            ranges.forEach(function (range) { selection.addRange(range); });
          }
        });
        restore(function () {
          restoreAnimations();
          flushMotionScopes();
        });
        inline.forEach(function (value, element) {
          restore(function () {
            if (value === null) {
              element.getAttribute("style");
              element.removeAttribute("style");
            }
            else if (element.getAttribute("style") !== value) element.setAttribute("style", value);
          });
        });
        restore(function () { flushMotionScopes(); });
        transitionSuppressionRules.forEach(function (entry) {
          restore(function () {
            var rules = entry.sheet.cssRules;
            for (var index = rules.length - 1; index >= 0; index -= 1) {
              if (rules[index] === entry.rule) {
                entry.sheet.deleteRule(index);
                break;
              }
            }
          });
        });
        transitionSuppressionAdoptedSheets.slice().reverse().forEach(function (entry) {
          restore(function () { entry.scope.adoptedStyleSheets = entry.original; });
        });
        if (failure) throw failure;
      }
    });
  }

  function replayLayoutHistory(fromVersion, toVersion) {
    var versions = generationHistory.length ? [generationHistory[0].from].concat(generationHistory.map(function (entry) { return entry.to; })) : [SOURCE_VERSION];
    var from = versions.lastIndexOf(fromVersion);
    var to = versions.lastIndexOf(toVersion);
    if (from < 0 || to < 0) throw new Error("History generation is no longer retained.");
    var apply = function (entry, forward) {
      paintCopySelectors(entry, forward);
      var changes = entry.changes || [];
      var moves = entry.moves || [];
      var inserts = entry.inserts || [];
      var deletes = entry.deletes || [];
      if (!forward) deletes.slice().reverse().forEach(function (deleted) {
        deleted.parent.insertBefore(deleted.element, deleted.before && deleted.before.parentNode === deleted.parent ? deleted.before : null);
      });
      if (forward) inserts.forEach(function (insert) {
        insert.parent.insertBefore(insert.element, insert.before && insert.before.parentNode === insert.parent ? insert.before : null);
      });
      (forward ? moves : moves.slice().reverse()).forEach(function (move) {
        var parent = forward ? move.parent : move.oldParent;
        var before = forward ? move.before : move.oldBefore;
        parent.insertBefore(move.element, before && before.parentNode === parent ? before : null);
      });
      (forward ? changes : changes.slice().reverse()).forEach(function (change) {
        var value = forward ? change.after : change.before;
        var priority = forward ? change.afterPriority : change.beforePriority;
        if (value) change.target.setProperty(change.property, value, priority);
        else change.target.removeProperty(change.property);
      });
      if (!forward) inserts.slice().reverse().forEach(function (insert) { if (insert.element.parentNode) insert.element.parentNode.removeChild(insert.element); });
      if (forward) deletes.forEach(function (deleted) { deleted.element.remove(); });
    };
    withoutObservedMutations(function () {
      while (from > to) { from -= 1; apply(generationHistory[from], false); }
      while (from < to) { apply(generationHistory[from], true); from += 1; }
    });
    resetStyleCaches();
  }

  /** Mirror an uncontrolled inline editor into the exact painted element.
   * The authored text is retained once and restored on Escape or teardown. */
  function restoreTextPreviewPaint(element, preview) {
    preview.paint.forEach(function (prior, property) {
      if (prior.value) element.style.setProperty(property, prior.value, prior.priority);
      else element.style.removeProperty(property);
    });
  }

  function previewText(oid, text) {
    var element = elementForOid(oid);
    if (!textEditableOf(element)) {
      throw new Error("The selected element cannot be edited as direct text.");
    }
    if (typeof text !== "string" || text.length > 10000) {
      throw new Error("text must be a string no longer than 10000 characters.");
    }
    if (!previewTextOverridesByOid.has(oid)) {
      var paint = new Map();
      // Preserve semantic/computed color while the host editor owns glyph
      // paint. Selection readback can occur during this transient preview;
      // changing color here would make a later contenteditable transparent.
      ["text-shadow", "text-decoration-color", "-webkit-text-fill-color", "-webkit-text-stroke-color"].forEach(function (property) {
        paint.set(property, {
          value: element.style.getPropertyValue(property),
          priority: element.style.getPropertyPriority(property)
        });
      });
      previewTextOverridesByOid.set(oid, { text: element.textContent || "", paint: paint });
    }
    withoutObservedMutations(function () {
      element.textContent = text;
      element.style.setProperty("text-shadow", "none", "important");
      element.style.setProperty("text-decoration-color", "transparent", "important");
      element.style.setProperty("-webkit-text-fill-color", "transparent", "important");
      element.style.setProperty("-webkit-text-stroke-color", "transparent", "important");
    });
    return detailsAfterLayout(element);
  }

  function clearPreviewText(oid) {
    var element = elementForOid(oid);
    if (!previewTextOverridesByOid.has(oid)) {
      return detailsAfterLayout(element);
    }
    var preview = previewTextOverridesByOid.get(oid);
    withoutObservedMutations(function () {
      element.textContent = preview.text;
      restoreTextPreviewPaint(element, preview);
      previewTextOverridesByOid.delete(oid);
    });
    return detailsAfterLayout(element);
  }

  /** Every top-level data-oid attribute rule, grouped by the oid it names.
   *
   * The first preview of each property has to find the authored rule behind it,
   * and doing that per property meant walking every rule of every sheet again —
   * on a utility-class document that is tens of thousands of comparisons at the
   * exact moment a drag begins. One pass per generation answers all of them; the
   * index drops with the other style caches whenever the document changes. */
  function styleRulesByOid() {
    if (oidStyleRuleIndex !== null) return oidStyleRuleIndex;
    var index = new Map();
    var selectorPattern = /^\[\s*data-oid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*\]$/i;
    for (var sheetIndex = 0; sheetIndex < document.styleSheets.length; sheetIndex += 1) {
      var rules;
      if (document.styleSheets[sheetIndex].disabled) continue;
      var owner = document.styleSheets[sheetIndex].ownerNode;
      // A component's sheet is its main's source, never the frame's own rule.
      if (owner && owner.hasAttribute && owner.hasAttribute("data-zeros-component")) continue;
      try { rules = document.styleSheets[sheetIndex].cssRules || []; }
      catch (_error) { continue; }
      for (var ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
        var rule = rules[ruleIndex];
        if (rule.type !== CSSRule.STYLE_RULE || !rule.selectorText || !rule.style) continue;
        var selectorMatch = selectorPattern.exec(rule.selectorText.trim());
        var ruleOid = rule.selectorText.trim() === "body"
          ? ${JSON.stringify(DESIGN_RUNTIME_DOCUMENT_BODY_ID)}
          : selectorMatch ? selectorMatch[1] || selectorMatch[2] || selectorMatch[3] || "" : "";
        if (!ruleOid) continue;
        var bucket = index.get(ruleOid);
        if (!bucket) {
          bucket = [];
          index.set(ruleOid, bucket);
        }
        bucket.push(rule);
      }
    }
    oidStyleRuleIndex = index;
    return index;
  }

  function exactTopLevelStyleRules(oid, property) {
    var candidates = styleRulesByOid().get(oid);
    if (!candidates) return [];
    var matches = [];
    for (var index = 0; index < candidates.length; index += 1) {
      if (declarationProperties(candidates[index].style).indexOf(property) === -1) {
        continue;
      }
      matches.push(candidates[index]);
    }
    return matches;
  }

  function prepareGenerationPatch(patch) {
    if (patch === undefined || patch === null) {
      return {
        changed: false,
        keyframeUpdates: [],
        keyframes: committedKeyframesByName,
        tokenUpdates: [],
        tokens: committedTokensByKey
      };
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("Committed generation patch must be an object.");
    }
    var patchKeys = Object.keys(patch);
    if (patchKeys.some(function (key) { return key !== "keyframes" && key !== "tokens"; })) {
      throw new Error("Committed generation patch contains an unknown field.");
    }
    var keyframeUpdates = patch.keyframes === undefined ? [] : patch.keyframes;
    var tokenUpdates = patch.tokens === undefined ? [] : patch.tokens;
    if (!Array.isArray(keyframeUpdates) || keyframeUpdates.length > 32) {
      throw new Error("Committed keyframes must be a bounded array.");
    }
    if (!Array.isArray(tokenUpdates) || tokenUpdates.length > 128) {
      throw new Error("Committed tokens must be a bounded array.");
    }
    var nextKeyframes = new Map(committedKeyframesByName);
    keyframeUpdates.forEach(function (definition) {
      if (!definition || typeof definition !== "object" || Array.isArray(definition)) {
        throw new Error("Each committed keyframe definition must be an object.");
      }
      if (
        typeof definition.name !== "string" ||
        !/^[A-Za-z_][A-Za-z0-9_-]{0,127}$/.test(definition.name) ||
        !Array.isArray(definition.keyframes) ||
        definition.keyframes.length < 2 ||
        definition.keyframes.length > 32
      ) {
        throw new Error("Invalid committed keyframe definition.");
      }
      var seenOffsets = new Set();
      var keyframes = definition.keyframes.map(function (keyframe) {
        if (!keyframe || typeof keyframe !== "object" || Array.isArray(keyframe)) {
          throw new Error("Each committed keyframe must be an object.");
        }
        var offset = Number(keyframe.offset);
        var styles = keyframe.styles;
        if (
          !Number.isFinite(offset) ||
          offset < 0 ||
          offset > 100 ||
          seenOffsets.has(offset) ||
          !styles ||
          typeof styles !== "object" ||
          Array.isArray(styles)
        ) {
          throw new Error("Invalid committed keyframe.");
        }
        seenOffsets.add(offset);
        var entries = Object.entries(styles);
        if (entries.length < 1 || entries.length > 64) {
          throw new Error("Committed keyframe styles must be bounded.");
        }
        entries.forEach(function (entry) {
          if (
            !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(entry[0]) ||
            typeof entry[1] !== "string" ||
            entry[1].length > 2048
          ) {
            throw new Error("Invalid committed keyframe style: " + entry[0]);
          }
        });
        return { offset: offset, styles: Object.fromEntries(entries) };
      });
      nextKeyframes.set(definition.name, {
        name: definition.name,
        keyframes: keyframes
      });
    });
    var nextTokens = new Map(committedTokensByKey);
    tokenUpdates.forEach(function (token) {
      if (!token || typeof token !== "object" || Array.isArray(token)) {
        throw new Error("Each committed token must be an object.");
      }
      if (
        typeof token.name !== "string" ||
        !/^--[A-Za-z0-9_-]{1,126}$/.test(token.name) ||
        (token.theme !== null &&
          (typeof token.theme !== "string" ||
            !/^[a-z][a-z0-9_-]{0,63}$/.test(token.theme))) ||
        typeof token.value !== "string" ||
        token.value.length > 2048
      ) {
        throw new Error("Invalid committed design token.");
      }
      nextTokens.set(String(token.theme || "") + "\u0000" + token.name, {
        name: token.name,
        theme: token.theme,
        value: token.value
      });
    });
    return {
      changed: keyframeUpdates.length > 0 || tokenUpdates.length > 0,
      keyframeUpdates: keyframeUpdates.map(function (definition) {
        return nextKeyframes.get(definition.name);
      }),
      keyframes: nextKeyframes,
      tokenUpdates: tokenUpdates.map(function (token) {
        return nextTokens.get(String(token.theme || "") + "\u0000" + token.name);
      }),
      tokens: nextTokens
    };
  }

  function removeTopLevelRule(sheet, target) {
    for (var index = sheet.cssRules.length - 1; index >= 0; index -= 1) {
      if (sheet.cssRules[index] === target) {
        sheet.deleteRule(index);
        return;
      }
    }
  }

  function baseTokenInsertionIndex(sheet, tokenRulesByKey) {
    var namedRules = new Set();
    tokenRulesByKey.forEach(function (rule, key) {
      if (key.slice(0, key.indexOf("\u0000"))) namedRules.add(rule);
    });
    for (var index = 0; index < sheet.cssRules.length; index += 1) {
      if (namedRules.has(sheet.cssRules[index])) return index;
    }
    return sheet.cssRules.length;
  }

  function keyframeDefinitionsEqual(left, right) {
    if (!left || !right || left.name !== right.name) return false;
    if (left.keyframes.length !== right.keyframes.length) return false;
    return left.keyframes.every(function (leftFrame, index) {
      var rightFrame = right.keyframes[index];
      if (!rightFrame || leftFrame.offset !== rightFrame.offset) return false;
      var leftEntries = Object.entries(leftFrame.styles);
      var rightEntries = Object.entries(rightFrame.styles);
      if (leftEntries.length !== rightEntries.length) return false;
      return leftEntries.every(function (entry) {
        return rightFrame.styles[entry[0]] === entry[1];
      });
    });
  }

  function replaceKeyframeRule(rule, definition) {
    for (var index = rule.cssRules.length - 1; index >= 0; index -= 1) {
      rule.deleteRule(rule.cssRules[index].keyText);
    }
    definition.keyframes.forEach(function (keyframe) {
      rule.appendRule(String(keyframe.offset) + "% {}");
      var frameRule = rule.cssRules[rule.cssRules.length - 1];
      if (!frameRule || !frameRule.style) {
        throw new Error("Committed keyframe rule is unavailable.");
      }
      Object.entries(keyframe.styles).forEach(function (entry) {
        frameRule.style.setProperty(entry[0], entry[1]);
      });
    });
  }

  /**
   * Patch only generation dependencies named by the confirmed update. Keeping
   * the style element and unrelated CSSRule objects alive avoids invalidating
   * every token, animation, and glyph run for a one-property edit.
   */
  function applyCommittedGenerationPatch(plan) {
    var style = committedGenerationStyle;
    var created = !style || !style.isConnected || !style.sheet;
    if (created) {
      style = document.createElement("style");
      style.setAttribute("data-zeros-runtime-generation", "");
      style.setAttribute("media", "not all");
      (document.head || document.documentElement).appendChild(style);
    }
    var sheet = style.sheet;
    if (!sheet) {
      if (created) style.remove();
      throw new Error("Committed generation stylesheet is unavailable.");
    }

    var nextKeyframeRules = created
      ? new Map()
      : new Map(committedKeyframeRulesByName);
    var nextTokenRules = created ? new Map() : new Map(committedTokenRulesByKey);
    var keyframeDefinitions = created
      ? Array.from(plan.keyframes.values())
      : plan.keyframeUpdates;
    var tokenDefinitions = created
      ? Array.from(plan.tokens.values())
      : plan.tokenUpdates;
    var rollback = [];

    try {
      tokenDefinitions.forEach(function (token) {
        var key = String(token.theme || "") + "\u0000" + token.name;
        var existing = committedTokensByKey.get(key);
        if (
          !created &&
          existing &&
          existing.name === token.name &&
          existing.theme === token.theme &&
          existing.value === token.value
        ) return;
        var rule = nextTokenRules.get(key);
        if (!rule) {
          var selector = token.theme === null
            ? ":root"
            : '[data-zd-theme="' + token.theme + '"]';
          var insertionIndex = token.theme === null
            ? baseTokenInsertionIndex(sheet, nextTokenRules)
            : sheet.cssRules.length;
          var ruleIndex = sheet.insertRule(selector + " {}", insertionIndex);
          rule = sheet.cssRules[ruleIndex];
          if (!rule || !rule.style) {
            throw new Error("Committed token rule is unavailable.");
          }
          nextTokenRules.set(key, rule);
          rollback.push(function () { removeTopLevelRule(sheet, rule); });
        } else {
          var previousValue = rule.style.getPropertyValue(token.name);
          var previousPriority = rule.style.getPropertyPriority(token.name);
          rollback.push(function () {
            if (previousValue) {
              rule.style.setProperty(token.name, previousValue, previousPriority);
            } else {
              rule.style.removeProperty(token.name);
            }
          });
        }
        rule.style.setProperty(token.name, token.value);
      });

      keyframeDefinitions.forEach(function (definition) {
        var existing = committedKeyframesByName.get(definition.name);
        if (!created && keyframeDefinitionsEqual(existing, definition)) return;
        var rule = nextKeyframeRules.get(definition.name);
        if (!rule) {
          var ruleIndex = sheet.insertRule(
            "@keyframes " + definition.name + " {}",
            sheet.cssRules.length
          );
          rule = sheet.cssRules[ruleIndex];
          if (!rule || typeof rule.appendRule !== "function") {
            throw new Error("Committed keyframes rule is unavailable.");
          }
          nextKeyframeRules.set(definition.name, rule);
          rollback.push(function () { removeTopLevelRule(sheet, rule); });
        } else {
          var previousDefinition = existing;
          rollback.push(function () {
            if (previousDefinition) replaceKeyframeRule(rule, previousDefinition);
          });
        }
        replaceKeyframeRule(rule, definition);
      });

      if (created) style.removeAttribute("media");
      committedGenerationStyle = style;
      committedKeyframeRulesByName = nextKeyframeRules;
      committedTokenRulesByKey = nextTokenRules;
      committedKeyframesByName = plan.keyframes;
      committedTokensByKey = plan.tokens;
    } catch (error) {
      if (created) {
        style.remove();
      } else {
        for (var index = rollback.length - 1; index >= 0; index -= 1) {
          try { rollback[index](); } catch (_rollbackError) {}
        }
      }
      throw error;
    }
  }

  /**
   * Commit an engine-confirmed visual mutation into this already-painted
   * document, then advance the source CAS generation on the same private port.
   * Every update is validated before the first write so malformed input cannot
   * leave a partially adopted canvas.
   */
  var previewMovesByOid = new Map();
  var previewInsertsByOid = new Map();
  var generationHistory = [];
  var paintedSourceVersion = SOURCE_VERSION;
  var historyPresentationTarget = null;
  var historyPresentationMeasure = [];
  var INSERT_PARENT_REJECTED = /^(AREA|BASE|BR|COL|COLGROUP|EMBED|HR|IMG|INPUT|LINK|META|PARAM|SOURCE|TRACK|WBR|SELECT|OPTION|OPTGROUP|TABLE|THEAD|TBODY|TFOOT|TR|UL|OL|DL|SCRIPT|STYLE|TEMPLATE|TEXTAREA|IFRAME|SVG)$/i;

  /** Validate every insert before the first write. A previewed element is the
   * same node a later commit confirms; any other existing id is a conflict. */
  function prepareInserts(inserts) {
    if (inserts === undefined) return [];
    if (enabledOptInMethods.indexOf("previewInsert") < 0) throw new Error("Layer inserts require previewInsert.");
    if (!Array.isArray(inserts) || inserts.length < 1 || inserts.length > 8) throw new Error("Invalid layer inserts.");
    var seen = new Set();
    return inserts.map(function (insert) {
      if (!insert || typeof insert !== "object" || Array.isArray(insert) ||
          typeof insert.nodeId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(insert.nodeId) ||
          typeof insert.parentId !== "string" || insert.tag !== "div" ||
          typeof insert.style !== "string" || insert.style.length > 4096 ||
          (insert.beforeId !== null && typeof insert.beforeId !== "string")) {
        throw new Error("Invalid layer insert.");
      }
      if (seen.has(insert.nodeId)) throw new Error("Duplicate layer insert.");
      seen.add(insert.nodeId);
      var parent = elementForOid(insert.parentId);
      if (parent === document.documentElement || INSERT_PARENT_REJECTED.test(parent.tagName)) {
        throw new Error("This layer cannot contain a frame.");
      }
      var before = insert.beforeId ? elementForOid(insert.beforeId) : null;
      if (before && before.parentElement !== parent) throw new Error("Invalid layer insert position.");
      var previewed = previewInsertsByOid.get(insert.nodeId) || null;
      ensureElementMap();
      var existing = elementsByOid.get(insert.nodeId);
      if (existing && (!previewed || existing !== previewed.element)) {
        throw new Error("Layer already exists: " + insert.nodeId);
      }
      return { oid: insert.nodeId, parent: parent, before: before, style: insert.style, previewed: previewed };
    });
  }

  function insertedElement(plan) {
    var element = document.createElement("div");
    element.setAttribute("data-oid", plan.oid);
    element.setAttribute("style", plan.style);
    return element;
  }

  /** Restore only the parent properties an insert preview wrote and no other
   * live insert preview still claims; other previews keep their baseline. */
  function restoreInsertParentStyles(parentStyles) {
    parentStyles.forEach(function (entry) {
      var element = layerBoxOf(elementsByOid.get(entry.oid));
      var priorByProperty = previewStyleOverridesByOid.get(entry.oid);
      if (!element || !priorByProperty) return;
      var claimed = new Set();
      previewInsertsByOid.forEach(function (preview) {
        preview.parentStyles.forEach(function (other) {
          if (other.oid === entry.oid) other.properties.forEach(function (property) { claimed.add(property); });
        });
      });
      entry.properties.forEach(function (property) {
        var prior = priorByProperty.get(property);
        if (!prior || claimed.has(property)) return;
        restorePreviewStyle(element, prior);
        priorByProperty.delete(property);
      });
      if (priorByProperty.size === 0) previewStyleOverridesByOid.delete(entry.oid);
    });
  }

  /** Remove previewed inserts: the named ones, or all of them. A preview lives
   * until its own commit adopts it, its author cancels it, or a preview with
   * the same id replaces it; another generation's commit never retires it. */
  function clearInsertPreviews(only) {
    if (!previewInsertsByOid.size) return false;
    var removed = false;
    withoutObservedMutations(function () {
      Array.from(previewInsertsByOid.entries()).reverse().forEach(function (entry) {
        if (only && !only.has(entry[0])) return;
        var preview = entry[1];
        if (preview.element.parentNode) preview.element.parentNode.removeChild(preview.element);
        previewInsertsByOid.delete(entry[0]);
        restoreInsertParentStyles(preview.parentStyles);
        removed = true;
      });
    });
    // The tree changed without an observed mutation: advance the semantic
    // generation so hosts never mistake this snapshot for the previous one.
    if (removed) {
      refreshElementMap();
      revision += 1;
    }
    return removed;
  }

  /** Paint a drawn layer before the engine confirms it. Latest preview wins;
   * a commit with the same inserts adopts these exact elements. */
  function previewInsert(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid insert preview.");
    var updates = args.updates === undefined ? [] : args.updates;
    if (!Array.isArray(updates) || updates.length > 8) throw new Error("Invalid insert parent styles.");
    if (Array.isArray(args.inserts)) {
      clearInsertPreviews(new Set(args.inserts.map(function (insert) { return insert && insert.nodeId; })));
    }
    var plans = prepareInserts(args.inserts);
    if (previewInsertsByOid.size + plans.length > 8) throw new Error("Too many pending layer inserts.");
    var parentStyles = updates.map(function (update) {
      if (!update || typeof update !== "object" || typeof update.nodeId !== "string" ||
          !update.styles || typeof update.styles !== "object" || Array.isArray(update.styles)) {
        throw new Error("Invalid insert parent style.");
      }
      return { oid: update.nodeId, element: layerBoxOf(elementForOid(update.nodeId)), styles: update.styles, properties: Object.keys(update.styles) };
    });
    var inserted = [];
    withoutObservedMutations(function () {
      parentStyles.forEach(function (entry) { applyPreviewStyles(entry.element, entry.oid, entry.styles); });
      plans.forEach(function (plan) {
        var element = insertedElement(plan);
        plan.parent.insertBefore(element, plan.before);
        // Every insert of the batch claims the parent styles it needs, so
        // cancelling one keeps them while a sibling preview remains.
        previewInsertsByOid.set(plan.oid, { element: element, parentStyles: parentStyles });
        inserted.push(element);
      });
    });
    revision += 1;
    var nextSnapshot = snapshot();
    return { snapshot: nextSnapshot, details: inserted.map(function (element) { return detailsOf(element); }) };
  }

  function clearPreviewInserts(nodeIds) {
    if (nodeIds !== undefined && (!Array.isArray(nodeIds) || nodeIds.length > 8 ||
        nodeIds.some(function (oid) { return typeof oid !== "string"; }))) {
      throw new Error("Invalid insert preview ids.");
    }
    clearInsertPreviews(nodeIds === undefined ? null : new Set(nodeIds));
    return { snapshot: snapshot() };
  }
  var dragPaintStyle = null;

  function suppressDragPaint(oid) {
    if (oid === undefined) return;
    var element = oid === null ? null : elementForOid(oid);
    if (dragPaintStyle) dragPaintStyle.remove();
    dragPaintStyle = null;
    if (!element) return;
    var style = document.createElement("style");
    style.setAttribute("data-zeros-drag-paint", "");
    var selector = element === document.body ? "body" : '[data-oid="' + CSS.escape(oid) + '"]';
    if (instanceRootOf(element)) selector += ", " + selector + " > [data-zd-root]";
    style.textContent = selector + "{opacity:0!important}";
    document.head.appendChild(style);
    dragPaintStyle = style;
  }

  /** A gesture needs containers and siblings, never thousands of SVG paths.
   * Prioritize its exact selected ancestry before the bounded context scan so
   * document order cannot make a late selected layer uneditable. */
  function layoutTargets(args) {
    ensureElementMap();
    var selected = args.nodeId ? elementForOid(args.nodeId) : null;
    var found = new Set();
    function add(element) {
      element = element && layerOwnerOf(element);
      if (!element || found.size >= 512 || found.has(element) || !targetOidOf(element)) return;
      if (!(element instanceof HTMLElement) && element.tagName.toLowerCase() !== "svg") return;
      if (visibleOf(element)) found.add(element);
    }
    for (var ancestor = selected, depth = 0; ancestor && depth < MAX_TRANSFORM_CHAIN; ancestor = ancestor.parentElement, depth += 1) add(ancestor);
    // Nearby siblings have priority in a large flow. Their DOM order is
    // restored below, independently of the order in which they were found.
    if (selected) {
      var previous = selected.previousElementSibling, next = selected.nextElementSibling;
      for (var index = 0; index < 128 && (previous || next); index += 1) {
        add(previous); add(next);
        previous = previous && previous.previousElementSibling;
        next = next && next.nextElementSibling;
      }
    }
    add(document.body);
    var root = document.body;
    var current = root;
    var visited = 0;
    while (current && visited < 2048 && found.size < 512) {
      visited += 1;
      var visible = visibleOf(current);
      if (visible) add(current);
      // SVG is an atomic layout item; its internal drawing commands cannot
      // contain HTML frames. Hidden subtrees need no geometry readback.
      if (visible && current instanceof HTMLElement && current !== selected && current.firstElementChild) {
        current = current.firstElementChild;
        continue;
      }
      while (current && current !== root && !current.nextElementSibling) current = current.parentElement;
      current = current && current !== root ? current.nextElementSibling : null;
    }
    return Array.from(found).sort(function (a, b) {
      return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    }).map(function (element) { return detailsOf(element, true); });
  }

  /** Match design-web's authored duplicate identity rule. The parity tests
   * compare real DOM output with the source adapter, including collisions. */
  function duplicateStructureIdentity(rootId, originalId, index, used) {
    var safe = originalId.replace(/[^A-Za-z0-9._:-]+/g, "-").replace(/^-+|-+$/g, "") || "node-" + index;
    var prefix = (rootId + "-" + safe).slice(0, 248);
    var candidate = prefix;
    var suffix = 2;
    while (used.has(candidate)) {
      var ending = "-" + suffix++;
      candidate = prefix.slice(0, 256 - ending.length) + ending;
    }
    return candidate;
  }

  // Work on the frame's own sheets only. Linked and generated sheets have
  // no corresponding edit in the saved frame.
  function prepareCopySelectors(plan, ids, commit, copiedSheets) {
    if (!ids.size) return;
    function mapped(text) {
      return text.replace(/\[(data-oid|data-zd-part)="((?:\\.|[^"\\])*)"\]|"(?:\\.|[^"\\])*"/gi, function (attribute, name, value) {
        if (!name) return attribute;
        var copy = ids.get(value.replace(/\\(["\\])/g, "$1"));
        return copy ? '[' + name + '="' + copy.replace(/["\\]/g, "\\$&") + '"]' : attribute;
      });
    }
    function visit(rules) {
      for (var rule of rules) {
        if (rule.type === CSSRule.STYLE_RULE && rule.selectorText && /data-(oid|zd-part)/i.test(rule.selectorText)) {
          var before = rule.selectorText;
          var copies = [];
          var kept = splitTopLevel(before, ",").map(function (branch) {
            var copy = mapped(branch);
            if (copy === branch) return branch;
            var positive = branch.replace(/:not\([^()]*\)/gi, "");
            if (mapped(positive) !== positive) {
              copies.push(copy);
              return branch;
            }
            return branch.replace(/:not\(([^()]*)\)/gi, function (whole, inside) {
              var terms = splitTopLevel(inside, ",");
              var more = terms.map(mapped).filter(function (value, index) {
                return value !== terms[index];
              });
              return more.length ? ":not(" + inside + ", " + more.join(", ") + ")" : whole;
            });
          });
          var after = kept.concat(copies).join(", ");
          if (before !== after) {
            // The editor updates an exact top-level rule directly. Give the
            // copy a separate declaration object for those later writes.
            var own = commit && !rule.parentRule && !rule.cssRules.length && copies.length === 1 && OWN_RULE.test(copies[0]);
            var bytes = (before.length + after.length + (own ? rule.cssText.length : 0)) * 2;
            plan.bytes += bytes;
            if (plan.bytes > 4 * 1024 * 1024) throw new Error("Structural edits exceed the memory budget.");
            plan.inserts[0].bytes += bytes;
            plan.selectors.push({ rule: rule, before: own ? ":not(*)" : before, after: own ? copies[0] : after, insert: own });
          }
        }
        if (rule.cssRules) visit(rule.cssRules);
      }
    }
    for (var sheet of document.styleSheets) {
      var owner = sheet.ownerNode;
      if (!owner || !owner.matches("style:not([data-zeros-source],[data-zeros-style-source],[data-zeros-component])")) continue;
      var embedded = copiedSheets.get(owner);
      if (embedded) {
        // Its copy owns the sheet. Rewrite selectors in that sheet alone,
        // leaving values and the original layer's rules untouched.
        var local = new CSSStyleSheet();
        local.replaceSync(Array.from(sheet.cssRules, function (rule) { return rule.cssText; }).join("\n"));
        var remap = function (rules) {
          for (var rule of rules) {
            if (rule.selectorText) rule.selectorText = mapped(rule.selectorText);
            if (rule.cssRules) remap(rule.cssRules);
          }
        };
        remap(local.cssRules);
        embedded.textContent = Array.from(local.cssRules, function (rule) { return rule.cssText; }).join("\n");
      } else visit(sheet.cssRules);
    }
  }

  function paintCopySelectors(plan, forward) {
    if (!plan.selectors || !plan.selectors.length) return;
    plan.selectors.forEach(function (edit) {
      if (edit.insert) {
        var sheet = edit.rule.parentStyleSheet;
        var index = Array.prototype.indexOf.call(sheet.cssRules, edit.rule) + 1;
        sheet.insertRule(edit.after + "{" + edit.rule.style.cssText + "}", index);
        // History retains the declaration object. Disable the rule on undo so
        // subsequent redo edits still refer to the very same declaration.
        edit.rule = sheet.cssRules[index];
        edit.insert = false;
      } else edit.rule.selectorText = forward ? edit.after : edit.before;
    });
    oidStyleRuleIndex = null;
    resetStyleCaches();
  }

  /** Clone only the existing sanitized DOM, never host-supplied HTML. Prepare
   * every operation and bound its retained subtree before the first write. */
  function prepareStructure(operations, commit) {
    var result = { inserts: [], deletes: [], elements: new Map(), selectors: [], bytes: 0 };
    var copiedIds = new Map();
    var copiedSheets = new Map();
    if (operations === undefined) return result;
    if (enabledOptInMethods.indexOf("commitStructure") < 0) throw new Error("Structural commits require commitStructure.");
    if (!Array.isArray(operations) || operations.length < 1 || operations.length > 256) throw new Error("Invalid structural edits.");
    ensureElementMap();
    var used = new Set(elementsByOid.keys());
    var projectedNodes = elementsByOid.size - (document.body ? 1 : 0);
    var selected = [];
    var nodes = 0;
    operations.forEach(function (operation) {
      if (!operation || (operation.type !== "duplicate" && operation.type !== "delete") || typeof operation.nodeId !== "string") throw new Error("Invalid structural edit.");
      var element = elementForOid(operation.nodeId);
      if (element === document.body || element === document.documentElement || !element.parentElement ||
          selected.some(function (other) { return other === element || other.contains(element) || element.contains(other); })) throw new Error("Overlapping structural edits.");
      // Removing supplied slot layers can reveal fallback only source expansion knows.
      if (operation.type === "delete" && partOwnerOf(element) &&
          (!oidOf(element.parentElement) || element.parentElement.hasAttribute("data-zd-instance")))
        throw new Error("Slot content changes require source reload.");
      selected.push(element);
      var descendants = element.getElementsByTagName("*");
      nodes += descendants.length + 1;
      if (nodes > MAX_TREE_NODES) throw new Error("Structural edits exceed the node budget.");
      var bytes = element.outerHTML.length * 2 + (descendants.length + 1) * 256;
      result.bytes += bytes;
      if (result.bytes > 4 * 1024 * 1024) throw new Error("Structural edits exceed the memory budget.");
      var originals = [element].concat(Array.from(descendants));
      // A speculative style/move is not authored source. The host can safely
      // reload instead when a subtree has another gesture still in progress.
      if (originals.some(function (node) { var id = node.getAttribute("data-oid"); return previewStyleOverridesByOid.has(id) || previewMovesByOid.has(id) || previewInsertsByOid.has(id); }))
        throw new Error("The subtree still has an unconfirmed preview.");
      if (operation.type === "delete") {
        projectedNodes -= originals.length;
        result.deletes.push({ oid: operation.nodeId, element: element, parent: element.parentElement, before: element.nextSibling, bytes: bytes });
        return;
      }
      projectedNodes += originals.length;
      if (projectedNodes > MAX_TREE_NODES) throw new Error("The copied document exceeds the node budget.");
      if (typeof operation.duplicateNodeId !== "string" || !operation.duplicateNodeId.length || operation.duplicateNodeId.length > 256 ||
          operation.duplicateNodeId.trim() !== operation.duplicateNodeId || /[\u0000-\u001f\u007f]/.test(operation.duplicateNodeId) || used.has(operation.duplicateNodeId)) throw new Error("Invalid duplicate identity.");
      var clone = element.cloneNode(true);
      var copies = [clone].concat(Array.from(clone.getElementsByTagName("*")));
      copies.forEach(function (node, index) {
        if (node.localName === "style") copiedSheets.set(originals[index], node);
        var oldId = oidOf(node);
        if (!oldId) return;
        var id = index === 0 ? operation.duplicateNodeId : duplicateStructureIdentity(operation.duplicateNodeId, oldId, index, used);
        node.setAttribute("data-oid", id);
        used.add(id);
        copiedIds.set(oldId, id);
        result.elements.set(id, node);
      });
      result.inserts.push({ oid: operation.duplicateNodeId, element: clone, parent: element.parentElement, before: element.nextSibling, bytes: bytes });
    });
    prepareCopySelectors(result, copiedIds, commit, copiedSheets);
    return result;
  }

  var structurePreviews = [];

  function paintStructure(plan) {
    withoutObservedMutations(function () {
      paintCopySelectors(plan, true);
      plan.inserts.forEach(function (insert) { insert.parent.insertBefore(insert.element, insert.before && insert.before.parentNode === insert.parent ? insert.before : null); });
      plan.deletes.forEach(function (deleted) { deleted.element.remove(); });
    });
    refreshElementMap();
  }

  function rewindStructurePreviews() {
    var previous = structurePreviews;
    structurePreviews = [];
    if (!previous.length) return previous;
    withoutObservedMutations(function () {
      previous.slice().reverse().forEach(function (preview) {
        preview.updates = [];
        preview.moves = [];
        preview.plan.elements.forEach(function (element, oid) {
          var styles = previewStyleOverridesByOid.get(oid);
          if (styles) preview.updates.push({ nodeId: oid, styles: Object.fromEntries(Array.from(styles, function (entry) { return [entry[0], entry[1].latestValue]; })) });
          if (previewMovesByOid.has(oid) && element.parentElement) preview.moves.push({ nodeId: oid,
            parentId: targetOidOf(element.parentElement), beforeId: element.nextElementSibling ? targetOidOf(element.nextElementSibling) : null });
          previewStyleOverridesByOid.delete(oid);
          previewMovesByOid.delete(oid);
        });
        preview.plan.deletes.slice().reverse().forEach(function (deleted) {
          deleted.parent.insertBefore(deleted.element, deleted.before && deleted.before.parentNode === deleted.parent ? deleted.before : null);
        });
        paintCopySelectors(preview.plan, false);
        preview.plan.inserts.slice().reverse().forEach(function (insert) { insert.element.remove(); });
      });
    });
    refreshElementMap();
    return previous;
  }

  function repaintStructurePreviews(previous) {
    previous.forEach(function (preview) {
      try {
        // Earlier writes may have changed the copied source. Rebuild from the
        // confirmed DOM, in input order, rather than promoting an old clone.
        var plan = prepareStructure(preview.operations);
        if (plan.bytes + structurePreviews.reduce(function (sum, current) { return sum + current.plan.bytes; }, 0) > 4 * 1024 * 1024) return;
        paintStructure(plan);
        structurePreviews.push({ id: preview.id, operations: preview.operations, plan: plan });
        if (preview.updates && preview.updates.length || preview.moves && preview.moves.length)
          previewLayout({ updates: preview.updates, moves: preview.moves, nodeIds: [] });
      } catch (_retiredPreview) {
        // This projection has lost its source. The checked source operation
        // owns any conflict; a failed optional repaint cannot fail a save.
      }
    });
  }

  function previewStructure(args) {
    if (!args || typeof args.previewId !== "string" || args.previewId.length < 1 || args.previewId.length > 128) throw new Error("Invalid structural preview identity.");
    if (structurePreviews.some(function (preview) { return preview.id === args.previewId; })) throw new Error("Structural preview already exists.");
    if (structurePreviews.length >= 32) throw new Error("Too many pending structural previews.");
    var plan = prepareStructure(args.operations);
    if (plan.bytes + structurePreviews.reduce(function (sum, preview) { return sum + preview.plan.bytes; }, 0) > 4 * 1024 * 1024 ||
        args.operations.length + structurePreviews.reduce(function (sum, preview) { return sum + preview.operations.length; }, 0) > 256) throw new Error("Pending structural previews exceed their budget.");
    paintStructure(plan);
    structurePreviews.push({ id: args.previewId, operations: args.operations, plan: plan });
    // No snapshot publication or source generation change: these are pixels
    // awaiting a checked source write, not confirmed document authority.
    return { sourceVersion: SOURCE_VERSION, details: plan.inserts.map(function (insert) { return detailsOf(insert.element); }) };
  }

  function clearPreviewStructure(args) {
    if (args.previewId !== undefined && (typeof args.previewId !== "string" || args.previewId.length > 128)) throw new Error("Invalid structural preview identity.");
    if (args.previewId !== undefined && !structurePreviews.some(function (preview) { return preview.id === args.previewId; })) return {};
    var previous = rewindStructurePreviews();
    if (args.previewId !== undefined) repaintStructurePreviews(previous.filter(function (preview) { return preview.id !== args.previewId; }));
    return {};
  }

  function withStructurePresentation(commit, patch) {
    var id = patch && patch.structurePreviewId;
    var own = structurePreviews.find(function (preview) { return preview.id === id; });
    if (own && JSON.stringify(own.operations) !== JSON.stringify(patch.structure)) throw new Error("Structural preview does not match the confirmed edit.");
    var previous = rewindStructurePreviews();
    var committed = false;
    try {
      var result = commit();
      committed = true;
      return result;
    } finally {
      repaintStructurePreviews(committed ? previous.filter(function (preview) { return preview.id !== id; }) : previous);
    }
  }

  function prepareMoves(moves, inserted) {
    if (moves === undefined) return [];
    if (!Array.isArray(moves) || moves.length > 32) throw new Error("Too many layer moves.");
    var seen = new Set();
    var plans = moves.map(function (move) {
      if (!move || typeof move.nodeId !== "string" || typeof move.parentId !== "string") throw new Error("Invalid layer move.");
      var find = function (oid) { return inserted && inserted.get(oid) || elementForOid(oid); };
      var element = find(move.nodeId);
      var parent = find(move.parentId);
      var before = move.beforeId ? find(move.beforeId) : null;
      if (seen.has(element) || element === document.body || element === parent || element.contains(parent) || (before && (before.parentElement !== parent || before === element))) throw new Error("Invalid layer destination.");
      if (/^(AREA|BASE|BR|COL|EMBED|HR|IMG|INPUT|LINK|META|PARAM|SOURCE|TRACK|WBR|SELECT|OPTION|TABLE|THEAD|TBODY|TFOOT|TR|UL|OL|DL)$/.test(parent.tagName)) throw new Error("This layer cannot contain a frame.");
      seen.add(element);
      return { oid: move.nodeId, element: element, parent: parent, before: before };
    });
    // Validate the resulting ancestry too (two individually valid moves can
    // otherwise create a cycle together).
    plans.forEach(function (plan) {
      var current = plan.parent;
      var visited = new Set([plan.element]);
      while (current) {
        if (visited.has(current)) throw new Error("Layer moves cannot create a cycle.");
        visited.add(current);
        var next = plans.find(function (candidate) { return candidate.element === current; });
        current = next ? next.parent : current.parentElement;
      }
    });
    return plans;
  }

  function cancelMovePreviews() {
    withoutObservedMutations(function () {
      Array.from(previewMovesByOid.values()).reverse().forEach(function (prior) {
        prior.parent.insertBefore(prior.element, prior.before && prior.before.parentElement === prior.parent ? prior.before : null);
      });
      previewMovesByOid.clear();
    });
  }

  function previewLayout(args) {
    var updates = args.updates || [];
    var nodeIds = args.nodeIds || [];
    if (!Array.isArray(updates) || updates.length > ${DESIGN_LAYOUT_CHILD_LIMIT + 1} || !Array.isArray(nodeIds) || nodeIds.length > 32) throw new Error("Layout preview is too large.");
    var moves = prepareMoves(args.moves);
    // All targets and values are checked before the first DOM write.
    var elements = updates.map(function (update) {
      if (!update || !update.styles || typeof update.styles !== "object" || Array.isArray(update.styles)) throw new Error("Invalid layout styles.");
      var entries = Object.entries(update.styles);
      if (entries.length > 64 || entries.some(function (entry) { return !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(entry[0]) || (entry[1] !== null && (typeof entry[1] !== "string" || entry[1].length > 2048)); })) throw new Error("Invalid layout styles.");
      return layerBoxOf(elementForOid(update.nodeId));
    });
    var measured = nodeIds.map(elementForOid);
    if (args.suppressNodeId !== undefined && args.suppressNodeId !== null) elementForOid(args.suppressNodeId);
    withoutObservedMutations(function () {
      suppressDragPaint(args.suppressNodeId);
      if (args.cancelMoves) cancelMovePreviews();
      moves.forEach(function (move) {
        if (!previewMovesByOid.has(move.oid)) previewMovesByOid.set(move.oid, { element: move.element, parent: move.element.parentElement, before: move.element.nextSibling });
        if (move.element.parentElement !== move.parent || move.element.nextElementSibling !== move.before) move.parent.insertBefore(move.element, move.before);
      });
      updates.forEach(function (update, index) {
        if (Object.keys(update.styles).length) applyPreviewStyles(elements[index], update.nodeId, update.styles);
      });
    });
    return measured.map(function (element) { return geometryOf(element, args.children !== false); });
  }

  function restoreGeneration(target, commit, measure, readback) {
    if (!/^[a-f0-9]{24}$/.test(target)) throw new Error("Invalid history generation.");
    var versions = generationHistory.length ? [generationHistory[0].from].concat(generationHistory.map(function (entry) { return entry.to; })) : [SOURCE_VERSION];
    var touched = new Set();
    var treeUnchanged = true;
    var from = versions.lastIndexOf(paintedSourceVersion);
    var to = versions.lastIndexOf(target);
    if (from < 0 || to < 0) throw new Error("History generation is no longer retained.");
    rewindStructurePreviews();
    // A speculative inverse may already be painted. Confirmation must still
    // publish every node (and structural change) between the saved versions.
    var confirmedFrom = versions.lastIndexOf(SOURCE_VERSION);
    for (var index = Math.min(from, to, confirmedFrom); index < Math.max(from, to, confirmedFrom); index += 1) {
      var entry = generationHistory[index];
      if (!entry) continue;
      entry.nodeIds.forEach(function (oid) { touched.add(oid); });
      if (entry.moves.length || (entry.inserts && entry.inserts.length) || (entry.deletes && entry.deletes.length) || entry.changes.some(function (change) { return /^(display|visibility|flex-direction|flex-flow|all)$/.test(change.property); })) treeUnchanged = false;
    }
    withoutObservedMutations(function () {
      cancelMovePreviews();
      if (clearInsertPreviews()) treeUnchanged = false;
      Array.from(previewStyleOverridesByOid.keys()).forEach(clearPreviewStyles);
      var apply = function (entry, forward) {
        paintCopySelectors(entry, forward);
        var inserts = entry.inserts || [];
        var deletes = entry.deletes || [];
        if (entry.moves.length || inserts.length || deletes.length || entry.changes.some(function (change) { return /^(display|visibility|flex-direction|flex-flow|all)$/.test(change.property); })) treeUnchanged = false;
        entry.nodeIds.forEach(function (oid) { touched.add(oid); });
        if (!forward) deletes.slice().reverse().forEach(function (deleted) {
          deleted.parent.insertBefore(deleted.element, deleted.before && deleted.before.parentNode === deleted.parent ? deleted.before : null);
        });
        if (forward) inserts.forEach(function (insert) {
          insert.parent.insertBefore(insert.element, insert.before && insert.before.parentNode === insert.parent ? insert.before : null);
        });
        var moves = forward ? entry.moves : entry.moves.slice().reverse();
        moves.forEach(function (move) {
          var parent = forward ? move.parent : move.oldParent;
          var before = forward ? move.before : move.oldBefore;
          parent.insertBefore(move.element, before && before.parentNode === parent ? before : null);
        });
        (forward ? entry.changes : entry.changes.slice().reverse()).forEach(function (change) {
          var value = forward ? change.after : change.before;
          var priority = forward ? change.afterPriority : change.beforePriority;
          if (value) change.target.setProperty(change.property, value, priority);
          else change.target.removeProperty(change.property);
        });
        if (!forward) inserts.slice().reverse().forEach(function (insert) {
          if (insert.element.parentNode) insert.element.parentNode.removeChild(insert.element);
        });
        if (forward) deletes.forEach(function (deleted) { deleted.element.remove(); });
      };
      while (from > to) { from -= 1; apply(generationHistory[from], false); }
      while (from < to) { apply(generationHistory[from], true); from += 1; }
    });
    paintedSourceVersion = target;
    if (commit) {
      SOURCE_VERSION = target;
      window.__zerosDesignSourceVersion = SOURCE_VERSION;
    }
    revision += 1;
    if (readback === false) return null;
    var nextSnapshot = treeUnchanged ? styleOnlySnapshot() : snapshot();
    // An undone insert is no longer in the document; report only live nodes.
    var details = Array.from(touched).slice(0, 256).flatMap(function (oid) {
      ensureElementMap();
      var element = elementsByOid.get(oid);
      return element && element.isConnected ? [detailsOf(element)] : [];
    });
    // History can move boxes it never touched (the selection among them). The
    // host names those it shows so they are measured in this same round trip;
    // a box the restored generation no longer contains is simply omitted.
    (Array.isArray(measure) ? measure.slice(0, 64) : []).forEach(function (oid) {
      if (typeof oid !== "string" || !oid || touched.has(oid)) return;
      touched.add(oid);
      ensureElementMap();
      var element = elementsByOid.get(oid);
      if (!element) {
        refreshElementMap();
        element = elementsByOid.get(oid);
      }
      if (element && element.isConnected) details.push(detailsOf(element));
    });
    return { sourceVersion: SOURCE_VERSION, treeUnchanged: treeUnchanged,
      snapshot: treeUnchanged ? Object.assign({}, nextSnapshot, { tree: [] }) : nextSnapshot,
      details: details };
  }

  // A pending Undo is presentation, never the next save's baseline. Authority
  // is applied and measured on its own source, then the latest inverse is
  // repainted in this same task, before the browser can display the save.
  function withHistoryPresentation(commit) {
    var target = historyPresentationTarget;
    if (target !== null) restoreGeneration(SOURCE_VERSION, false, undefined, false);
    try {
      var result = commit();
      if (target !== null) {
        var measured = new Set(result.details.map(function (detail) { return detail.oid; }));
        historyPresentationMeasure.forEach(function (oid) {
          if (measured.has(oid)) return;
          try { result.details.push(detailsOf(elementForOid(oid))); } catch (_missingSelection) {}
        });
      }
      return result;
    } finally {
      if (target !== null) {
        try { restoreGeneration(target, false, undefined, false); }
        catch (_expiredHistory) { historyPresentationTarget = null; historyPresentationMeasure = []; }
      }
    }
  }

  function previewHistory(args) {
    if (args.targetSourceVersion !== null &&
        (typeof args.targetSourceVersion !== "string" || !/^[a-f0-9]{24}$/.test(args.targetSourceVersion)))
      throw new Error("Invalid history presentation generation.");
    var target = args.targetSourceVersion;
    var measure = Array.isArray(args.measure) ? args.measure.filter(function (oid) { return typeof oid === "string"; }).slice(0, 64) : [];
    var result = restoreGeneration(target === null ? SOURCE_VERSION : target, false, measure, target !== null);
    historyPresentationTarget = target;
    historyPresentationMeasure = target === null ? [] : measure;
    return result;
  }

  function commitStyles(updates, nextSourceVersion, patch) {
    if (!/^[a-f0-9]{24}$/.test(nextSourceVersion)) {
      throw new Error("nextSourceVersion must be a valid source generation.");
    }
    var inserts = prepareInserts(patch ? patch.inserts : undefined);
    var structure = prepareStructure(patch ? patch.structure : undefined, true);
    var moves = prepareMoves(patch && patch.moves, structure.elements);
    if (patch && patch.structure && (inserts.length || patch.tokens || patch.keyframes ||
        moves.some(function (move) { return !structure.inserts.some(function (insert) { return insert.element === move.element; }) || structure.elements.has(targetOidOf(move.parent)); }))) throw new Error("Structural commits can only place their copied roots.");
    // A new copy has no prior authored location. Its final placement belongs
    // to the insertion history, so Undo removes it and Redo puts it back there.
    moves = moves.filter(function (move) {
      var insert = structure.inserts.find(function (candidate) { return candidate.element === move.element; });
      if (!insert) return true;
      insert.parent = move.parent;
      insert.before = move.before;
      return false;
    });
    var generationPatch = prepareGenerationPatch(patch && { keyframes: patch.keyframes, tokens: patch.tokens });
    if (
      !Array.isArray(updates) ||
      updates.length > ${DESIGN_LAYOUT_CHILD_LIMIT + 1} ||
      (updates.length < 1 && !generationPatch.changed && moves.length === 0 && inserts.length === 0 && structure.inserts.length === 0 && structure.deletes.length === 0)
    ) {
      throw new Error("A commit must contain styles or a generation patch.");
    }
    var prepared = updates.map(function (update) {
      if (!update || typeof update !== "object" || Array.isArray(update)) {
        throw new Error("Each committed style update must be an object.");
      }
      var oid = update.nodeId;
      var styles = update.styles;
      if (typeof oid !== "string" || oid.length < 1 || oid.length > 256) {
        throw new Error("Each committed style update needs a bounded nodeId.");
      }
      if (!styles || typeof styles !== "object" || Array.isArray(styles)) {
        throw new Error("Each committed style update needs a styles object.");
      }
      var entries = Object.entries(styles);
      if (entries.length < 1 || entries.length > 64) {
        throw new Error("Committed styles must contain between 1 and 64 properties.");
      }
      entries.forEach(function (entry) {
        var property = entry[0];
        var value = entry[1];
        if (
          !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(property) ||
          (typeof value !== "string" && value !== null) ||
          (typeof value === "string" && value.length > 2048)
        ) {
          throw new Error("Invalid committed style: " + property);
        }
      });
      var element = structure.elements.get(oid) || layerBoxOf(elementForOid(oid));
      // Instance styles carry render-only provenance; the new render has it.
      if (element && element.hasAttribute && instanceInlineStyles(element)) throw new Error("Reload the saved source after styling a component instance.");
      if (structure.deletes.some(function (deleted) { return deleted.element === element || deleted.element.contains(element); })) throw new Error("Cannot style a deleted subtree.");
      var preview = previewStyleOverridesByOid.get(oid);
      if (preview) {
        var committedProperties = new Set(entries.map(function (entry) { return entry[0]; }));
        var committedEffects = new Set(entries.flatMap(function (entry) { return previewStyleProperties(entry[0]); }));
        preview.forEach(function (prior, property) {
          if (!committedProperties.has(property) && prior.effects.some(function (effect) { return committedEffects.has(effect.property); })) throw new Error("Reload the saved source after overlapping style previews.");
        });
      }
      var plans = entries.map(function (entry) {
        var property = entry[0];
        var prior = preview ? preview.get(property) : null;
        var inlineValue = prior
          ? prior.value
          : element.style.getPropertyValue(property);
        var inlinePriority = prior
          ? prior.priority
          : element.style.getPropertyPriority(property);
        var exactRules = inlineValue || (prior && prior.rule)
          ? []
          : exactTopLevelStyleRules(oid, property);
        return {
          property: property,
          value: entry[1],
          prior: prior,
          newerPreview: prior && prior.latestValue !== entry[1] ? prior.latestValue : undefined,
          inlineValue: inlineValue,
          inlinePriority: inlinePriority,
          rule: prior && prior.rule
            ? prior.rule
            : (exactRules.length === 1 ? exactRules[0] : null)
        };
      });
      return { oid: oid, element: element, preview: preview, plans: plans };
    });
    var changes = [];
    var historyInserts = structure.inserts.slice();
    var historyMoves = moves.map(function (move) {
      var prior = previewMovesByOid.get(move.oid);
      return Object.assign({}, move, { oldParent: prior ? prior.parent : move.element.parentElement, oldBefore: prior ? prior.before : move.element.nextSibling });
    }).filter(function (move) {
      var before = move.oldBefore;
      while (before && before.nodeType !== Node.ELEMENT_NODE) before = before.nextSibling;
      return move.oldParent !== move.parent || before !== move.before;
    });
    withoutObservedMutations(function () {
      paintCopySelectors(structure, true);
      structure.inserts.forEach(function (insert) { insert.parent.insertBefore(insert.element, insert.before); });
      prepared.forEach(function (update) {
        update.plans.forEach(function (plan) {
          var target = plan.rule ? plan.rule.style : update.element.style;
          var effects = previewStyleProperties(plan.property).map(function (property) {
            var prior = plan.prior && plan.prior.effects.find(function (effect) { return effect.property === property; });
            return { target: target, property: property,
              before: prior ? (plan.rule ? prior.ruleValue : prior.value) : target.getPropertyValue(property),
              beforePriority: prior ? (plan.rule ? prior.rulePriority : prior.priority) : target.getPropertyPriority(property) };
          });

          if (plan.rule) {
            // Auto-scope edits one unambiguous top-level data-oid rule. Remove
            // the speculative inline preview before mirroring that exact CSSOM
            // change so !important and the surrounding cascade stay honest.
            update.element.style.removeProperty(plan.property);
            if (plan.value === null) plan.rule.style.removeProperty(plan.property);
            else {
              var rulePriority = plan.rule.style.getPropertyPriority(plan.property);
              plan.rule.style.setProperty(plan.property, plan.value, rulePriority);
            }
          } else if (plan.value === null) {
            update.element.style.removeProperty(plan.property);
          } else {
            update.element.style.setProperty(
              plan.property,
              plan.value,
              plan.inlinePriority
            );
          }
          effects.forEach(function (effect) {
            changes.push(Object.assign(effect, { after: target.getPropertyValue(effect.property), afterPriority: target.getPropertyPriority(effect.property) }));
          });
          if (update.preview) update.preview.delete(plan.property);
          if (plan.newerPreview !== undefined) {
            applyPreviewStyles(update.element, update.oid, { [plan.property]: plan.newerPreview });
          }
        });
        if (update.preview && update.preview.size === 0) {
          previewStyleOverridesByOid.delete(update.oid);
        }
      });
      moves.forEach(function (move) {
        var prior = previewMovesByOid.get(move.oid);
        var currentParent = move.element.parentElement;
        var currentBefore = move.element.nextSibling;
        var newer = prior && (currentParent !== move.parent || move.element.nextElementSibling !== move.before);
        if (currentParent !== move.parent || move.element.nextElementSibling !== move.before) move.parent.insertBefore(move.element, move.before);
        previewMovesByOid.delete(move.oid);
        if (newer) {
          previewMovesByOid.set(move.oid, { element: move.element, parent: move.parent, before: move.before });
          currentParent.insertBefore(move.element, currentBefore);
        }
      });
      inserts.forEach(function (plan) {
        var element = plan.previewed ? plan.previewed.element : insertedElement(plan);
        if (plan.previewed) previewInsertsByOid.delete(plan.oid);
        if (element.parentElement !== plan.parent || (plan.before && element.nextElementSibling !== plan.before)) {
          plan.parent.insertBefore(element, plan.before);
        }
        historyInserts.push({ oid: plan.oid, element: element, parent: plan.parent, before: plan.before });
      });
      structure.deletes.forEach(function (deleted) { deleted.element.remove(); });
      if (generationPatch.changed) applyCommittedGenerationPatch(generationPatch);
    });
    if (historyInserts.length || structure.deletes.length) refreshElementMap();
    if (generationPatch.changed) generationHistory = [];
    else {
      var branch = generationHistory.findIndex(function (entry) { return entry.from === SOURCE_VERSION; });
      if (branch >= 0) generationHistory.splice(branch);
      generationHistory.push({ from: SOURCE_VERSION, to: nextSourceVersion, changes: changes, moves: historyMoves, inserts: historyInserts, deletes: structure.deletes, selectors: structure.selectors, nodeIds: prepared.map(function (update) { return update.oid; }).concat(moves.map(function (move) { return move.oid; })).concat(historyInserts.map(function (insert) { return insert.oid; })).concat(structure.deletes.map(function (deleted) { return deleted.oid; })) });
      var bytes = function (entry) { return entry.changes.reduce(function (total, change) { return total + (change.before.length + change.after.length + change.property.length) * 2 + 128; }, 0) + entry.moves.length * 256 + (entry.inserts || []).concat(entry.deletes || []).reduce(function (total, node) { return total + (node.bytes || 256); }, 0); };
      var historyBytes = generationHistory.reduce(function (total, entry) { return total + bytes(entry); }, 0);
      while (generationHistory.length > 64 || historyBytes > 4 * 1024 * 1024) historyBytes -= bytes(generationHistory.shift());
    }
    paintedSourceVersion = nextSourceVersion;
    suspendAuthoredMotion();
    revision += 1;
    SOURCE_VERSION = nextSourceVersion;
    window.__zerosDesignSourceVersion = SOURCE_VERSION;
    var treeUnchanged = historyMoves.length === 0 && historyInserts.length === 0 && structure.deletes.length === 0 && prepared.every(function (update) {
      return update.plans.every(function (plan) {
        return plan.property !== "display" &&
          plan.property !== "visibility" &&
          plan.property !== "flex-direction" &&
          plan.property !== "flex-flow" &&
          plan.property !== "all";
      });
    });
    var nextSnapshot = treeUnchanged ? styleOnlySnapshot() : snapshot(true);
    return {
      sourceVersion: SOURCE_VERSION,
      treeUnchanged: treeUnchanged,
      snapshot: treeUnchanged
        ? Object.assign({}, nextSnapshot, { tree: [] })
        : nextSnapshot,
      details: prepared.map(function (update) {
        return detailsOf(elementForOid(update.oid));
      }).concat(historyInserts.map(function (insert) { return detailsOf(insert.element); }))
    };
  }

  function previewMotion(oid, input) {
    var element = layerBoxOf(elementForOid(oid));
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("motion preview must be an object.");
    }
    var keyframes = input.keyframes;
    if (!Array.isArray(keyframes) || keyframes.length < 2 || keyframes.length > 32) {
      throw new Error("motion preview requires between 2 and 32 keyframes.");
    }
    var seenOffsets = new Set();
    var animationFrames = keyframes.map(function (keyframe) {
      if (!keyframe || typeof keyframe !== "object" || Array.isArray(keyframe)) {
        throw new Error("motion preview contains an invalid keyframe.");
      }
      var offset = Number(keyframe.offset);
      var styles = keyframe.styles;
      if (
        !Number.isFinite(offset) || offset < 0 || offset > 100 ||
        seenOffsets.has(offset) || !styles || typeof styles !== "object" ||
        Array.isArray(styles)
      ) {
        throw new Error("motion preview contains an invalid keyframe.");
      }
      seenOffsets.add(offset);
      var entries = Object.entries(styles);
      if (entries.length < 1 || entries.length > 64) {
        throw new Error("motion keyframes require between 1 and 64 styles.");
      }
      var frame = { offset: offset / 100 };
      for (var index = 0; index < entries.length; index += 1) {
        var property = entries[index][0];
        var value = entries[index][1];
        if (
          !/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(property) ||
          typeof value !== "string" || value.length < 1 || value.length > 2048
        ) {
          throw new Error("motion preview contains an invalid style.");
        }
        var animationProperty = property.indexOf("--") === 0
          ? property
          : property.replace(/-([a-z])/g, function (_match, letter) {
              return letter.toUpperCase();
            });
        frame[animationProperty] = value;
      }
      return frame;
    }).sort(function (left, right) { return left.offset - right.offset; });
    var duration = Number(input.duration);
    var delay = Number(input.delay);
    var iterations = Number(input.iterations);
    var currentTime = Number(input.currentTime);
    var directions = ["normal", "reverse", "alternate", "alternate-reverse"];
    var fills = ["none", "forwards", "backwards", "both"];
    if (
      !Number.isFinite(duration) || duration < 1 || duration > 60000 ||
      !Number.isFinite(delay) || delay < -60000 || delay > 60000 ||
      !Number.isFinite(iterations) || iterations < 0 || iterations > 1000 ||
      !Number.isFinite(currentTime) || currentTime < delay || currentTime > delay + duration ||
      typeof input.easing !== "string" || input.easing.length < 1 || input.easing.length > 256 ||
      directions.indexOf(input.direction) < 0 || fills.indexOf(input.fill) < 0 ||
      typeof input.playing !== "boolean"
    ) {
      throw new Error("motion preview timing is invalid.");
    }
    var prior = previewAnimationsByOid.get(oid);
    if (prior) prior.cancel();
    suspendAuthoredMotion();
    var animation = element.animate(animationFrames, {
      duration: duration,
      delay: delay,
      easing: input.easing,
      iterations: iterations,
      direction: input.direction,
      fill: input.fill
    });
    animation.currentTime = currentTime;
    if (input.playing) animation.play();
    else animation.pause();
    previewAnimationsByOid.set(oid, animation);
    return detailsAfterLayout(element);
  }

  function clearPreviewStyles(oid) {
    var element = layerBoxOf(elementForOid(oid));
    var priorByProperty = previewStyleOverridesByOid.get(oid);
    var previewAnimation = previewAnimationsByOid.get(oid);
    if (previewAnimation) {
      previewAnimation.cancel();
      previewAnimationsByOid.delete(oid);
    }
    withoutObservedMutations(function () {
      if (priorByProperty) {
        priorByProperty.forEach(function (prior) { restorePreviewStyle(element, prior); });
        previewStyleOverridesByOid.delete(oid);
      }
    });
    suspendAuthoredMotion();
    return detailsAfterLayout(element);
  }

  function stylesheetSource(sheet) {
    var owner = sheet.ownerNode;
    if (owner && owner.getAttribute) {
      var authored = owner.getAttribute("data-zeros-source") ||
        owner.getAttribute("data-zeros-component");
      if (authored) {
        return String(authored).replace(/^\.\//, "").split(/[?#]/, 1)[0];
      }
    }
    if (sheet.href) {
      try {
        var url = new URL(sheet.href, document.baseURI);
        var pieces = url.pathname.split("/");
        return pieces[pieces.length - 1] || undefined;
      } catch (_error) {
        return undefined;
      }
    }
    return undefined;
  }

  function conditionalRuleActive(rule) {
    if (rule.type === CSSRule.MEDIA_RULE && rule.media) {
      return window.matchMedia(rule.media.mediaText).matches;
    }
    if (
      typeof CSSRule.SUPPORTS_RULE === "number" &&
      rule.type === CSSRule.SUPPORTS_RULE &&
      rule.conditionText && window.CSS && typeof window.CSS.supports === "function"
    ) {
      try { return window.CSS.supports(rule.conditionText); } catch (_error) { return false; }
    }
    return true;
  }

  function isScopeRule(rule) {
    return typeof CSSScopeRule !== "undefined" && rule instanceof CSSScopeRule;
  }

  // An @scope rule reaches an element only below a root its start matches
  // and above any limit its end matches. A rootless one is rooted at the
  // parent of the style that holds it.
  function withinScopeRule(element, rule) {
    var start = rule.start;
    var end = rule.end;
    var ownerNode = rule.parentStyleSheet && rule.parentStyleSheet.ownerNode;
    var ownerParent = ownerNode && ownerNode.parentElement;
    if (!start && !ownerParent) return true;
    for (var root = element; root; root = root.parentElement) {
      var isRoot = false;
      try { isRoot = start ? root.matches(start) : root === ownerParent; } catch (_error) { isRoot = false; }
      if (!isRoot) continue;
      var limited = false;
      for (var at = element; end && at && at !== root && !limited; at = at.parentElement) {
        try { limited = at.matches(end); } catch (_error) { limited = true; }
      }
      if (!limited) return true;
    }
    return false;
  }

  function matchedDeclarationsForElement(element, property, inherited, output) {
    if (element.style) {
      var inlineValue = element.style.getPropertyValue(property);
      if (inlineValue && output.length < MAX_MATCHED_DECLARATIONS) {
        output.push({
          property: property,
          value: inlineValue,
          important: element.style.getPropertyPriority(property) === "important",
          inherited: inherited,
          active: true
        });
      }
    }
    function visitRules(rules, sourceFile, active, component) {
      for (var index = 0; index < rules.length; index += 1) {
        if (output.length >= MAX_MATCHED_DECLARATIONS) return;
        var rule = rules[index];
        if (rule.type === CSSRule.STYLE_RULE && rule.selectorText && rule.style) {
          var matches = false;
          try { matches = element.matches(rule.selectorText); } catch (_error) { matches = false; }
          var value = rule.style.getPropertyValue(property);
          if (matches && value) {
            output.push({
              property: property,
              value: value,
              important: rule.style.getPropertyPriority(property) === "important",
              selector: authoredComponentSelector(rule.selectorText, component),
              sourceFile: sourceFile,
              inherited: inherited,
              active: active
            });
          }
        } else if (rule.cssRules) {
          if (isScopeRule(rule) && !withinScopeRule(element, rule)) continue;
          visitRules(
            rule.cssRules,
            sourceFile,
            active && conditionalRuleActive(rule),
            component
          );
        }
      }
    }
    var matchedScope = styleScopeOf(element);
    for (var sheetIndex = 0; sheetIndex < matchedScope.styleSheets.length; sheetIndex += 1) {
      var sheet = matchedScope.styleSheets[sheetIndex];
      try {
        var owner = sheet.ownerNode;
        visitRules(sheet.cssRules || [], stylesheetSource(sheet), true,
          owner && owner.getAttribute && !owner.getAttribute("data-zeros-source") ? owner.getAttribute("data-zeros-component") : null);
      } catch (_error) {
        // The design renderer normally owns every stylesheet. If a browser
        // still marks one inaccessible, omit it instead of inventing source.
      }
    }
  }

  function getMatchedStyles(oid, rawProperty) {
    var element = layerBoxOf(elementForOid(oid));
    var raw = String(rawProperty || "").trim();
    var property = raw.indexOf("--") === 0 ? raw : raw.toLowerCase();
    if (!/^(--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/.test(property)) {
      throw new Error("Invalid matched-style property: " + property);
    }
    var matched = [];
    matchedDeclarationsForElement(element, property, false, matched);
    if (matched.length === 0) {
      for (
        var parent = composedParentOf(element);
        parent && matched.length === 0;
        parent = composedParentOf(parent)
      ) {
        matchedDeclarationsForElement(parent, property, true, matched);
      }
    }
    return {
      sourceVersion: SOURCE_VERSION,
      nodeId: oid,
      property: property,
      computedValue: getComputedStyle(element).getPropertyValue(property),
      matched: matched,
      truncated: matched.length >= MAX_MATCHED_DECLARATIONS
    };
  }

  // Chromium runs toBlob PNG encoding off the frame's main thread. Settled
  // camera moves request multi-megapixel viewport tiles; the synchronous
  // toDataURL path would stall live previews and animations for the whole
  // encode, so it remains only as the fallback for engines without toBlob.
  function encodeCanvasPng(canvas, onDataUrl, onError, operation) {
    var fallback = function () {
      try {
        if (operation.cancelled) throw typedError("CANCELLED", "Capture cancelled.", false);
        onDataUrl(canvas.toDataURL("image/png"));
      } catch (error) {
        onError(error);
      }
    };
    if (
      typeof canvas.toBlob !== "function" ||
      typeof FileReader === "undefined"
    ) {
      fallback();
      return;
    }
    try {
      canvas.toBlob(function (blob) {
        if (operation.cancelled) {
          onError(typedError("CANCELLED", "Capture cancelled.", false));
          return;
        }
        if (!blob) {
          fallback();
          return;
        }
        var reader = new FileReader();
        operation.cancelEncoding = function () { reader.abort(); };
        reader.onabort = function () { onError(typedError("CANCELLED", "Capture cancelled.", false)); };
        reader.onload = function () {
          var result = reader.result;
          if (typeof result === "string" && result.indexOf("data:") === 0) {
            onDataUrl(result);
          } else {
            fallback();
          }
        };
        reader.onerror = fallback;
        reader.readAsDataURL(blob);
      }, "image/png");
    } catch (error) {
      fallback();
    }
  }

  function captureScreenshot(args, requestId) {
    var captureSourceVersion = SOURCE_VERSION;
    var requestedCrop = args && typeof args.crop === "object" ? args.crop : null;
    var requestedOutput = args && typeof args.outputSize === "object"
      ? args.outputSize
      : null;
    var viewportCapture = requestedCrop !== null || requestedOutput !== null;
    if (viewportCapture && (!requestedCrop || !requestedOutput)) {
      throw new Error("Viewport screenshot crop and output size are both required.");
    }
    var nodeId = typeof args.nodeId === "string" && args.nodeId
      ? args.nodeId
      : null;
    // A dragged layer's picture holds only that layer: every other box is
    // hidden and the canvas behind it stays transparent.
    var isolate = args.isolate === true && nodeId !== null && !viewportCapture;
    var viewportWidth = document.documentElement.clientWidth || window.innerWidth;
    var viewportHeight = document.documentElement.clientHeight || window.innerHeight;
    var crop;
    if (viewportCapture) {
      var cropX = Number(requestedCrop.x);
      var cropY = Number(requestedCrop.y);
      var cropWidth = Number(requestedCrop.width);
      var cropHeight = Number(requestedCrop.height);
      var requestedOutputWidth = Number(requestedOutput.width);
      var requestedOutputHeight = Number(requestedOutput.height);
      if (
        !Number.isFinite(cropX) || !Number.isFinite(cropY) ||
        !Number.isFinite(cropWidth) || !Number.isFinite(cropHeight) ||
        !Number.isFinite(requestedOutputWidth) ||
        !Number.isFinite(requestedOutputHeight) ||
        cropWidth <= 0 || cropHeight <= 0 ||
        requestedOutputWidth <= 0 || requestedOutputHeight <= 0
      ) {
        throw new Error("Viewport screenshot geometry is invalid.");
      }
      var cropLeft = Math.max(0, Math.min(viewportWidth, cropX));
      var cropTop = Math.max(0, Math.min(viewportHeight, cropY));
      var cropRight = Math.max(
        cropLeft,
        Math.min(viewportWidth, cropX + cropWidth)
      );
      var cropBottom = Math.max(
        cropTop,
        Math.min(viewportHeight, cropY + cropHeight)
      );
      crop = {
        x: cropLeft,
        y: cropTop,
        width: cropRight - cropLeft,
        height: cropBottom - cropTop
      };
    } else {
      crop = nodeId
        ? rectOf(elementForOid(nodeId))
        : { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
    }
    var documentX = crop.x + window.scrollX;
    var documentY = crop.y + window.scrollY;
    if (crop.width <= 0 || crop.height <= 0) {
      throw new Error("The screenshot target has no visible geometry.");
    }
    var requestedScale = viewportCapture
      ? Math.min(
          Number(requestedOutput.width) / crop.width,
          Number(requestedOutput.height) / crop.height
        )
      : (typeof args.scale === "number" ? args.scale : 1);
    var scale = viewportCapture
      ? requestedScale
      : Math.max(0.1, Math.min(isolate ? 4 : 2, requestedScale));
    scale = Math.min(
      scale,
      MAX_CAPTURE_DIMENSION / crop.width,
      MAX_CAPTURE_DIMENSION / crop.height,
      Math.sqrt(
        (viewportCapture ? MAX_VIEWPORT_CAPTURE_PIXELS : MAX_CAPTURE_PIXELS) /
          (crop.width * crop.height)
      )
    );
    scale = Math.max(0.01, scale);
    var outputWidth = Math.max(1, Math.round(crop.width * scale));
    var outputHeight = Math.max(1, Math.round(crop.height * scale));
    // A cropped output still decodes a whole-document SVG. Reserve for that
    // image, the canvas/encoder and source strings before cloning the DOM.
    if (viewportWidth * viewportHeight * 8 + outputWidth * outputHeight * 16 + 128 * 1024 * 1024 > 256 * 1024 * 1024) {
      throw typedError("BAD_REQUEST", "Capture temporary image budget exceeded.", false);
    }
    if (disposed || cancelledRequests.has(requestId)) throw typedError("CANCELLED", "Capture cancelled.", false);
    var clone = document.documentElement.cloneNode(true);
    var provenanceNodes = clone.querySelectorAll("[data-zd-own-style], [data-zd-source-style]");
    for (var provenanceIndex = 0; provenanceIndex < provenanceNodes.length; provenanceIndex += 1) {
      provenanceNodes[provenanceIndex].removeAttribute("data-zd-own-style");
      provenanceNodes[provenanceIndex].removeAttribute("data-zd-source-style");
    }
    clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
    // A held layer state is set aside around this capture already; these
    // strips keep any copy of it out of the picture regardless.
    var heldStateStyles = clone.querySelectorAll("style[data-zeros-runtime-state]");
    for (var heldStyleIndex = 0; heldStyleIndex < heldStateStyles.length; heldStyleIndex += 1) heldStateStyles[heldStyleIndex].remove();
    var heldStateNodes = clone.querySelectorAll("[data-zd-state]");
    for (var heldNodeIndex = 0; heldNodeIndex < heldStateNodes.length; heldNodeIndex += 1) heldStateNodes[heldNodeIndex].removeAttribute("data-zd-state");
    // A dragged layer's paint is suppressed while the host shows its picture;
    // that editor state is not part of what the frame looks like.
    var dragPaintStyles = clone.querySelectorAll("style[data-zeros-drag-paint]");
    for (var dragPaintIndex = 0; dragPaintIndex < dragPaintStyles.length; dragPaintIndex += 1) {
      dragPaintStyles[dragPaintIndex].remove();
    }
    // A document propagates a solid BODY background to its transparent root
    // canvas. Inside foreignObject, BODY instead paints only its own box.
    // Reproduce that canvas paint without adding it twice for translucent fills.
    var captureBody = document.body;
    var clonedCaptureBody = clone.querySelector("body");
    var captureRootStyle = getComputedStyle(document.documentElement);
    var captureBodyStyle = captureBody ? getComputedStyle(captureBody) : null;
    function captureColorIsTransparent(color) {
      return color === "transparent" || /^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/.test(color) ||
        /\/\s*0(?:\.0+)?%?\s*\)$/.test(color);
    }
    if (!isolate && captureBody && clonedCaptureBody && captureBodyStyle &&
        captureRootStyle.backgroundImage === "none" &&
        captureColorIsTransparent(captureRootStyle.backgroundColor) &&
        captureBodyStyle.backgroundImage === "none" &&
        !captureColorIsTransparent(captureBodyStyle.backgroundColor) &&
        captureBodyStyle.display !== "none" &&
        captureRootStyle.contain === "none" && captureBodyStyle.contain === "none" &&
        captureRootStyle.contentVisibility === "visible" && captureBodyStyle.contentVisibility === "visible") {
      // Changing the root/BODY paint must not change descendants that
      // explicitly inherit it. Preserve immediate children and both elements'
      // pseudo colors; deeper inheritance then follows those values.
      for (var captureChildIndex = 0; captureChildIndex < captureBody.children.length; captureChildIndex += 1) {
        var clonedCaptureChild = clonedCaptureBody.children[captureChildIndex];
        if (clonedCaptureChild && clonedCaptureChild.style) {
          clonedCaptureChild.style.setProperty("background-color", getComputedStyle(captureBody.children[captureChildIndex]).backgroundColor, "important");
        }
      }
      var capturePseudoCss = "";
      [document.documentElement, captureBody].forEach(function (element) {
        ["::before", "::after", "::first-line", "::first-letter"].forEach(function (pseudo) {
          var pseudoStyle = getComputedStyle(element, pseudo);
          if (pseudo === "::first-line" || pseudo === "::first-letter" ||
              (pseudoStyle.content !== "none" && pseudoStyle.content !== "normal")) {
            capturePseudoCss += element.localName + pseudo + "{background-color:" + pseudoStyle.backgroundColor + "!important}";
          }
        });
      });
      if (capturePseudoCss) {
        var capturePseudoStyle = document.createElement("style");
        // The first important layer outranks authored important rules, even
        // ID selectors in later layers. An anonymous layer cannot collide
        // with an authored name. This stylesheet exists only in the clone.
        capturePseudoStyle.textContent = "@layer{" + capturePseudoCss + "}";
        var captureStyleParent = clone.querySelector("head") || clone;
        captureStyleParent.insertBefore(capturePseudoStyle, captureStyleParent.firstChild);
      }
      clone.style.setProperty("background-color", captureBodyStyle.backgroundColor, "important");
      clonedCaptureBody.style.setProperty("background-color", "transparent", "important");
    }

    if (isolate) {
      var isolatedTarget = nodeId === ${JSON.stringify(DESIGN_RUNTIME_DOCUMENT_BODY_ID)} ? clone.querySelector("body") : null;
      var isolateCandidates = clone.querySelectorAll("[data-oid], [data-zd-part], [data-zd-slot]");
      for (var isolateIndex = 0; !isolatedTarget && isolateIndex < isolateCandidates.length; isolateIndex += 1) {
        if (targetOidOf(isolateCandidates[isolateIndex]) === nodeId) isolatedTarget = isolateCandidates[isolateIndex];
      }
      if (!isolatedTarget) throw new Error("The screenshot target is not in the frame document.");
      isolatedTarget.setAttribute("data-zeros-capture-isolate", "");
      var isolateStyle = document.createElement("style");
      // The first important layer outranks authored important rules (see
      // above); nothing outside the target paints, while the target's own
      // descendants keep any visibility they author. The rules stay inside
      // the cloned page: a hidden <foreignObject> paints none of its content.
      isolateStyle.textContent = "@layer{html,body{background:transparent!important}" +
        "html:not([data-zeros-capture-isolate]),html :not([data-zeros-capture-isolate]):not([data-zeros-capture-isolate] *){visibility:hidden!important}" +
        "[data-zeros-capture-isolate]{visibility:visible!important}}";
      var isolateStyleParent = clone.querySelector("head") || clone;
      isolateStyleParent.insertBefore(isolateStyle, isolateStyleParent.firstChild);
      clone.style.setProperty("background", "transparent", "important");
    }
    var scripts = clone.querySelectorAll("script");
    for (var index = scripts.length - 1; index >= 0; index -= 1) {
      scripts[index].remove();
    }
    scripts = null;
    clone.style.setProperty("width", viewportWidth + "px", "important");
    clone.style.setProperty("height", viewportHeight + "px", "important");
    clone.style.setProperty("overflow", isolate ? "visible" : "hidden", "important");
    if (isolate) {
      // A dragged layer is often already partly past the viewport when its
      // picture is taken. Only it paints, so the page is shifted (without
      // relayout or new viewport units) to bring its box to the origin.
      clone.style.setProperty("translate", (-documentX) + "px " + (-documentY) + "px", "important");
    }
    var serialized = new XMLSerializer().serializeToString(clone);
    clone = null;
    if (serialized.length > 16 * 1024 * 1024) throw typedError("BAD_REQUEST", "Capture source budget exceeded.", false);
    // Authored svg/foreignObject rules must never move or resize the capture's
    // own containers. Keep inherited font/color and :root rules intact: copying
    // every computed property would freeze currentColor before descendants can
    // inherit it. Inline important geometry also outranks authored CSS layers.
    var captureContainerStyle = "display:block!important;position:static!important;inset:auto!important;x:0!important;y:0!important;" +
      "margin:0!important;padding:0!important;border:0!important;" +
      "transform:none!important;translate:none!important;rotate:none!important;scale:none!important;zoom:1!important;" +
      "min-width:0!important;min-height:0!important;max-width:none!important;max-height:none!important;" +
      "width:" + viewportWidth + "px!important;height:" + viewportHeight + "px!important;";
    var svg =
      "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"" + viewportWidth +
      "\" height=\"" + viewportHeight + "\" style=\"" + captureContainerStyle + "\" viewBox=\"0 0 " + viewportWidth +
      " " + viewportHeight + "\"><foreignObject x=\"0\" y=\"0\" width=\"" + viewportWidth +
      "\" height=\"" + viewportHeight + "\" style=\"" + captureContainerStyle + "\">" + serialized +
      "</foreignObject></svg>";
    // A blob URL makes Chromium mark a foreignObject canvas as origin-unclean.
    // A self-contained data URL preserves the same pixels without tainting.
    var url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    serialized = "";
    svg = "";
    return new Promise(function (resolve, reject) {
      var settled = false;
      var image = new Image();
      var canvas = null;
      var encoding = false;
      var operation = { cancelled: false, cancelEncoding: null, cancel: function () {
        operation.cancelled = true;
        if (operation.cancelEncoding) operation.cancelEncoding();
        else if (!encoding) finish(typedError("CANCELLED", "Capture cancelled.", false));
        // toBlob cannot be interrupted. Keep ownership until its callback.
      } };
      activeCaptures.set(requestId, operation);
      function finish(error, result) {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        image.onload = null;
        image.onerror = null;
        image.src = "";
        if (canvas) { canvas.width = 0; canvas.height = 0; canvas = null; }
        operation.cancelEncoding = null;
        activeCaptures.delete(requestId);
        if (operation.cancelled) reject(typedError("CANCELLED", "Capture cancelled.", false));
        else if (error) reject(error);
        else resolve(result);
      }
      var timer = window.setTimeout(function () {
        operation.cancel();
      }, 8000);
      image.onload = function () {
        if (settled) return;
        try {
          if (operation.cancelled) { operation.cancel(); return; }
          canvas = document.createElement("canvas");
          canvas.width = outputWidth;
          canvas.height = outputHeight;
          var context = canvas.getContext("2d");
          if (!context) throw new Error("Canvas capture is unavailable.");
          context.drawImage(
            image, isolate ? 0 : documentX, isolate ? 0 : documentY, crop.width, crop.height,
            0, 0, outputWidth, outputHeight
          );
          encoding = true;
          encodeCanvasPng(canvas, function (dataUrl) {
            var captured = {
              sourceVersion: captureSourceVersion,
              dataUrl: dataUrl,
              mimeType: "image/png",
              width: outputWidth,
              height: outputHeight,
              scale: scale,
              nodeId: nodeId
            };
            if (isolate) captured.isolated = true;
            finish(null, captured);
          }, function (error) { finish(error); }, operation);
        } catch (error) {
          finish(error);
        }
      };
      image.onerror = function () {
        if (settled) return;
        finish(new Error("Frame screenshot could not be rendered."));
      };
      image.src = url;
      url = "";
    });
  }

  function handle(method, args, requestId) {
    // Any write or theme change ends a held state first, so a state never
    // reaches a commit, a preview or another theme.
    if (heldState && (HELD_STATE_RELEASES.indexOf(method) >= 0 || (method === "previewGeometry" && args.styles))) releaseHeldState(true);
    switch (method) {
      case "getSnapshot":
        return snapshot();
      case "getElementAtLoc":
        return elementAtLoc(Number(args.x), Number(args.y), args.mode, args.selectedNodeId);
      case "getElementsInRect":
        return elementsInRect(
          Number(args.x), Number(args.y), Number(args.width), Number(args.height),
          typeof args.scopeNodeId === "string" && args.scopeNodeId ? args.scopeNodeId : null
        );
      case "getNodeDetails":
        return detailsOf(elementForOid(args.nodeId), false, args.relocation === true);
      case "getMatchedStyles":
        return getMatchedStyles(args.nodeId, args.property);
      case "setNodeVisibility":
        return setNodeVisibility(args.nodeId, args.visible === true);
      case "setTheme":
        return setTheme(args.theme === null ? null : args.theme, args.baseTheme);
      case "previewStyles":
        return previewStyles(args.nodeId, args.styles);
      case "getLayoutTargets":
        return layoutTargets(args);
      case "previewLayout":
        return previewLayout(args);
      case "measureLayout":
        if (enabledOptInMethods.indexOf("measureLayout") < 0) throw new Error("Unknown design runtime method: measureLayout");
        return measureLayout(args);
      case "restoreGeneration":
        return args.commit === true
          ? withHistoryPresentation(function () { return restoreGeneration(args.targetSourceVersion, true, args.measure); })
          : restoreGeneration(args.targetSourceVersion, false, args.measure);
      case "previewHistory":
        if (enabledOptInMethods.indexOf("previewHistory") < 0) throw new Error("Unknown design runtime method: previewHistory");
        return previewHistory(args);
      case "previewGeometry":
        return previewGeometry(args.nodeId, args.styles, args.children);
      case "commitStyles":
        return withHistoryPresentation(function () { return withStructurePresentation(function () { return commitStyles(args.updates, args.nextSourceVersion, args.patch); }, args.patch); });
      case "commitStructure":
        if (enabledOptInMethods.indexOf("commitStructure") < 0) throw new Error("Unknown design runtime method: commitStructure");
        return withHistoryPresentation(function () { return withStructurePresentation(function () { return commitStyles(args.updates, args.nextSourceVersion, args.patch); }, args.patch); });
      case "previewStructure":
        if (enabledOptInMethods.indexOf("previewStructure") < 0) throw new Error("Unknown design runtime method: previewStructure");
        return previewStructure(args);
      case "clearPreviewStructure":
        if (enabledOptInMethods.indexOf("clearPreviewStructure") < 0) throw new Error("Unknown design runtime method: clearPreviewStructure");
        return clearPreviewStructure(args);
      case "previewText":
        return previewText(args.nodeId, args.text);
      case "clearPreviewText":
        return clearPreviewText(args.nodeId);
      case "previewMotion":
        return previewMotion(args.nodeId, args);
      case "clearPreviewStyles":
        return clearPreviewStyles(args.nodeId);
      case "captureScreenshot":
        return withoutHeldState(function () { return captureScreenshot(args, requestId); });
      case "setPlayback":
        if (enabledOptInMethods.indexOf("setPlayback") < 0) {
          throw new Error("Unknown design runtime method: setPlayback");
        }
        return setPlayback(args.sessionId, args.playing);
      case "previewStylesheet":
        if (enabledOptInMethods.indexOf("previewStylesheet") < 0) {
          throw new Error("Unknown design runtime method: previewStylesheet");
        }
        return previewStylesheet(args.file, args.css === null ? null : args.css);
      case "previewInsert":
        if (enabledOptInMethods.indexOf("previewInsert") < 0) {
          throw new Error("Unknown design runtime method: previewInsert");
        }
        return previewInsert(args);
      case "clearPreviewInserts":
        if (enabledOptInMethods.indexOf("clearPreviewInserts") < 0) {
          throw new Error("Unknown design runtime method: clearPreviewInserts");
        }
        return clearPreviewInserts(args.nodeIds);
      case "holdNodeState":
        if (enabledOptInMethods.indexOf("holdNodeState") < 0) throw new Error("Unknown design runtime method: holdNodeState");
        return holdNodeState(args.nodeId, args.state, args.holdId);
      case "releaseNodeState":
        if (enabledOptInMethods.indexOf("releaseNodeState") < 0) throw new Error("Unknown design runtime method: releaseNodeState");
        return { released: releaseHeldState() };
      case "previewComponentOptions":
        if (enabledOptInMethods.indexOf("previewComponentOptions") < 0) throw new Error("Unknown design runtime method: previewComponentOptions");
        return previewComponentOptions(args);
      case "previewComponentInstanceOptions":
        if (enabledOptInMethods.indexOf("previewComponentInstanceOptions") < 0) throw new Error("Unknown design runtime method: previewComponentInstanceOptions");
        return previewComponentInstanceOptions(args);
      case "getGatedStyles": {
        if (enabledOptInMethods.indexOf("getGatedStyles") < 0) throw new Error("Unknown design runtime method: getGatedStyles");
        // An instance is read through its root box, as its details are.
        return gatedStylesOf(layerBoxOf(layerOwnerOf(elementForOid(args.nodeId))), args.gates);
      }
      case "getComponentPartAtLoc":
        if (enabledOptInMethods.indexOf("getComponentPartAtLoc") < 0) throw new Error("Unknown design runtime method: getComponentPartAtLoc");
        return componentPartAtLoc(Number(args.x), Number(args.y), args.hostNodeId, args.selectable);
      case "getFrameChanges":
        if (enabledOptInMethods.indexOf("getFrameChanges") < 0) throw new Error("Unknown design runtime method: getFrameChanges");
        // Read as Default: a held state's copies are no layer's own value.
        return withoutHeldState(function () { return frameChangesOf(args); });
      default:
        throw new Error("Unknown design runtime method: " + method);
    }
  }

  function teardown() {
    releaseHeldState();
    rewindStructurePreviews();
    if (disposed) return;
    stopPlayback();
    disposed = true;
    if (mutationTimer !== null) {
      window.clearTimeout(mutationTimer);
      mutationTimer = null;
    }
    if (observer) {
      observer.takeRecords();
      observer.disconnect();
      observing = false;
    }
    previewStyleOverridesByOid.forEach(function (properties, oid) {
      var element = elementsByOid.get(oid);
      if (!element) return;
      element = layerBoxOf(element);
      properties.forEach(function (prior) { restorePreviewStyle(element, prior); });
    });
    visibilityOverridesByOid.forEach(function (prior, oid) {
      var element = elementsByOid.get(oid);
      if (!element) return;
      element.hidden = prior.hidden;
      if (prior.value) element.style.setProperty("display", prior.value, prior.priority);
      else element.style.removeProperty("display");
    });
    previewTextOverridesByOid.forEach(function (preview, oid) {
      var element = elementsByOid.get(oid);
      if (!element) return;
      element.textContent = preview.text;
      restoreTextPreviewPaint(element, preview);
    });
    previewStyleOverridesByOid.clear();
    previewTextOverridesByOid.clear();
    previewAnimationsByOid.forEach(function (animation) { animation.cancel(); });
    previewAnimationsByOid.clear();
    visibilityOverridesByOid.clear();
    activeRequests.forEach(function (id) { cancelledRequests.add(id); });
    activeCaptures.forEach(function (capture) { capture.cancel(); });
    window.removeEventListener("message", receiveHandshake);
    finishTeardown();
  }

  function finishTeardown() {
    if (disposed && activeRequests.size === 0 && parentPort) {
      parentPort.onmessage = null;
      parentPort.close();
      parentPort = null;
    }
  }

  function receivePortMessage(portEvent) {
    var message = portEvent.data;
    // A style/history commit may advance the generation while an old capture
    // finishes. Its private-port cancellation still owns the original job.
    if (message && message.protocol === PROTOCOL && message.version === VERSION && message.type === "cancel") {
      if (activeRequests.has(message.requestId)) {
        cancelledRequests.add(message.requestId);
        var capture = activeCaptures.get(message.requestId);
        if (capture) capture.cancel();
      }
      return;
    }
    if (
      !message ||
      message.protocol !== PROTOCOL ||
      message.version !== VERSION ||
      message.sourceVersion !== SOURCE_VERSION
    ) {
      if (message && typeof message.requestId === "string") {
        response(
          message.requestId,
          false,
          typedError(
            "SOURCE_VERSION_MISMATCH",
            "Design runtime request targets another source generation.",
            true
          )
        );
      }
      return;
    }
    if (message.type === "teardown") {
      teardown();
      return;
    }
    if (
      disposed ||
      message.type !== "request" ||
      typeof message.requestId !== "string" ||
      typeof message.method !== "string" ||
      !message.args ||
      typeof message.args !== "object" ||
      Array.isArray(message.args)
    ) {
      return;
    }
    if (activeRequests.size >= MAX_ACTIVE_REQUESTS) {
      response(
        message.requestId,
        false,
        typedError("BAD_REQUEST", "Too many active design runtime requests.", true)
      );
      return;
    }
    activeRequests.add(message.requestId);
    Promise.resolve()
      .then(function () { return handle(message.method, message.args, message.requestId); })
      .then(
        function (result) {
          if (message.method === "captureScreenshot" && cancelledRequests.has(message.requestId)) {
            response(message.requestId, false, typedError("CANCELLED", "Capture cancelled.", false));
          } else if (!cancelledRequests.has(message.requestId)) {
            response(message.requestId, true, result);
          }
        },
        function (error) {
          if (message.method === "captureScreenshot" || !cancelledRequests.has(message.requestId)) {
            response(message.requestId, false, error);
          }
        }
      )
      .then(function () {
        activeRequests.delete(message.requestId);
        cancelledRequests.delete(message.requestId);
        finishTeardown();
      });
  }

  function receiveHandshake(messageEvent) {
    if (messageEvent.source !== parent || parentPort !== null) return;
    var message = messageEvent.data;
    if (
      !message ||
      message.protocol !== PROTOCOL ||
      message.version !== VERSION ||
      message.type !== "handshake" ||
      message.sourceVersion !== SOURCE_VERSION ||
      messageEvent.ports.length !== 1
    ) {
      if (messageEvent.ports.length === 1) messageEvent.ports[0].close();
      return;
    }
    // Sandboxed frames may have an opaque origin. Validate a real protocol
    // handshake first, then pin its exact parent origin for this document.
    if (trustedParentOrigin === null) trustedParentOrigin = messageEvent.origin;
    if (messageEvent.origin !== trustedParentOrigin) return;
    enabledOptInMethods = Array.isArray(message.features)
      ? OPT_IN_METHODS.filter(function (method) { return message.features.indexOf(method) >= 0; })
      : [];
    parentPort = messageEvent.ports[0];
    parentPort.onmessage = receivePortMessage;
    parentPort.start();
    var publishReady = function () {
      if (disposed || !parentPort) return;
      suspendAuthoredMotion();
      event("ready", {
        sourceVersion: SOURCE_VERSION,
        capabilities: capabilities(),
        snapshot: snapshot()
      });
      // Ready is layout, not pixels, and a hidden document still runs animation
      // frames: counting them said "painted" before the host had shown this
      // document. The browser's own paint record exists only once pixels were
      // presented. A document that paints nothing never gets one; the timer
      // bounds that case.
      var readyVersion = SOURCE_VERSION;
      var announced = false;
      var announce = function () {
        if (announced) return;
        announced = true;
        if (!disposed && parentPort) event("painted", { sourceVersion: readyVersion });
      };
      try {
        var paintRecord = new PerformanceObserver(function (list) {
          if (!list.getEntries().length) return;
          paintRecord.disconnect();
          announce();
        });
        paintRecord.observe({ type: "paint", buffered: true });
        window.setTimeout(function () { paintRecord.disconnect(); announce(); }, 1000);
      } catch (_error) {
        window.requestAnimationFrame(function () { window.requestAnimationFrame(announce); });
      }
    };
    // The iframe load event can precede web-font layout. Do not hand fallback
    // glyph pixels to the parent as a revealable document generation.
    var fontsReady = document.fonts && document.fonts.ready;
    if (fontsReady && typeof fontsReady.then === "function") {
      fontsReady.then(publishReady, publishReady);
    } else {
      publishReady();
    }
  }

  window.addEventListener("message", receiveHandshake);
  // A CSS animation that starts later (a hover, :checked or media query
  // state) is stilled as it starts, and media cannot start playing, so no
  // frame repaints in a loop while it sits on the canvas.
  document.addEventListener("animationstart", function (startEvent) {
    if (disposed) return;
    var target = startEvent.target;
    if (target && typeof target.getAnimations === "function") suspendElementMotion(target);
  }, true);
  document.addEventListener("play", function (playEvent) {
    var target = playEvent.target;
    if (playbackSessionId !== null || !target || typeof target.pause !== "function") return;
    try { target.pause(); } catch (_error) {}
  }, true);
  document.addEventListener("transitionrun", function (startEvent) {
    var target = startEvent.target;
    if (target && typeof target.getAnimations === "function") suspendElementMotion(target);
  }, true);
  document.addEventListener("keydown", function (keyEvent) {
    if (playbackSessionId === null || keyEvent.key !== "Escape") return;
    keyEvent.preventDefault();
    stopPlayback("escape");
  }, true);
  document.addEventListener("visibilitychange", function () {
    if (document.hidden) stopPlayback("hidden");
  });
  // Native controls and same-document anchors work in Play. The sandbox's
  // navigation/network policy remains intact even for an iframe's own URL.
  function containNavigation(clickEvent) {
    // Seen from here, what lies in a shadow root is its host.
    var link = clickEvent.composedPath().find(function (part) { return part.matches && part.matches("a, area"); });
    if (!link) return;
    clickEvent.preventDefault();
    if (playbackSessionId === null || clickEvent.type !== "click") return;
    var href = link.getAttribute("href") || "";
    if (href.charAt(0) !== "#") return;
    try {
      var destination = document.getElementById(decodeURIComponent(href.slice(1)));
      if (destination) destination.scrollIntoView();
    } catch (_error) {}
  }
  document.addEventListener("click", containNavigation, true);
  document.addEventListener("auxclick", containNavigation, true);
  document.addEventListener("contextmenu", containNavigation, true);
  document.addEventListener("submit", function (submitEvent) { submitEvent.preventDefault(); }, true);
  // Dropping a file or URL onto a browsing document can navigate that iframe
  // without clicking a link. Playback never turns it into a navigation target.
  document.addEventListener("dragover", function (dragEvent) { dragEvent.preventDefault(); }, true);
  document.addEventListener("drop", function (dropEvent) { dropEvent.preventDefault(); }, true);

  function publishMutation() {
    mutationTimer = null;
    if (heldState && !heldState.element.isConnected) releaseHeldState(true);
    revision += 1;
    event("mutation", snapshot());
  }

  /** Absorb any pending observer debounce so an explicit runtime write and the
   * churn it caused publish exactly one new generation, without its 500ms wait. */
  function publishGenerationNow() {
    if (mutationTimer !== null) window.clearTimeout(mutationTimer);
    publishMutation();
  }

  observer = new MutationObserver(function (records) {
    if (disposed || !observing) return;
    // Only a structural change can invalidate the oid map, and this is the one
    // place that learns about one. Runtime-owned writes run inside
    // withoutObservedMutations and never add or remove elements.
    for (var index = 0; index < records.length; index += 1) {
      if (records[index].type === "childList") {
        elementMapStale = true;
        break;
      }
    }
    // Native controls in a playback document are ephemeral; the host restores
    // the saved editing document on exit instead of publishing these changes.
    if (playbackSessionId !== null) return;
    if (mutationTimer !== null) window.clearTimeout(mutationTimer);
    mutationTimer = window.setTimeout(publishMutation, MUTATION_DEBOUNCE_MS);
  });
  function startObserving() {
    if (disposed || !observer || observing) return;
    observer.observe(document.documentElement, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true
    });
    observing = true;
  }
  // The runtime is inserted in the head. Parser-created body nodes are the
  // initial saved document, not edits that can invalidate a just-started
  // gesture when the mutation debounce fires after readiness.
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserving, { once: true });
  } else {
    startObserving();
  }
})();`;
