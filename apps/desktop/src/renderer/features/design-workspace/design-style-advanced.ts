import type {
  DesignRuntimeAuthoredStyle,
  DesignRuntimeNodeDetails,
} from "@zeros/protocol/design-runtime";

import { canonicalDesignCssProperty } from "./design-computed-css";
import { designRuntimeLayerLabel } from "./design-layer-label";
import { designComputedFunction } from "./design-style-origins";
import { isDesignRuntimeStylePropertyAuthored, readDesignComputedStyle } from "./design-style-values";

/** Properties a dedicated Style control already shows, including the
 * shorthands those controls read through their longhands. Everything else an
 * author (person or agent) declares on a layer is listed under More styles,
 * so no authored CSS is invisible in the Design tab. */
export const DESIGN_STYLE_FIELD_PROPERTIES: ReadonlySet<string> = new Set([
  // Layout, auto layout, constraints and sizing.
  "display", "position", "inset", "top", "right", "bottom", "left",
  "width", "height", "min-width", "min-height", "max-width", "max-height",
  "box-sizing", "flex", "flex-direction", "flex-wrap", "flex-flow",
  "flex-grow", "flex-shrink", "flex-basis", "align-items", "align-self",
  "justify-content", "justify-items", "justify-self", "gap", "row-gap",
  "column-gap", "grid-template-columns", "grid-template-rows", "padding",
  "padding-top", "padding-right", "padding-bottom", "padding-left",
  "padding-inline", "padding-block", "overflow", "overflow-x", "overflow-y",
  "object-fit", "object-position",
  // Appearance and fill.
  "opacity", "mix-blend-mode", "border-radius", "border-top-left-radius",
  "border-top-right-radius", "border-bottom-right-radius",
  "border-bottom-left-radius", "background", "background-color",
  "background-image", "background-position", "background-size",
  "background-repeat", "background-blend-mode", "color",
  // Stroke.
  "border", "border-top", "border-right", "border-bottom", "border-left",
  "border-width", "border-top-width", "border-right-width",
  "border-bottom-width", "border-left-width", "border-style", "border-color",
  "outline", "outline-width", "outline-style", "outline-color",
  "outline-offset",
  // Effects and transform.
  "z-index",
  "box-shadow", "text-shadow", "filter", "backdrop-filter",
  "transform", "transform-origin", "rotate", "scale", "translate",
  "perspective-origin",
  // Typography.
  "font", "font-family", "font-size", "font-weight", "font-style",
  "font-stretch", "line-height", "letter-spacing", "word-spacing",
  "text-align", "text-decoration", "text-decoration-line", "text-transform",
  "text-indent", "text-overflow", "text-wrap", "white-space", "word-break",
  "overflow-wrap", "vertical-align", "writing-mode", "align-content",
  "-webkit-font-smoothing",
  // Transition.
  "transition", "transition-property", "transition-duration",
  "transition-timing-function", "transition-delay",
]);

type LayerFacts = Pick<DesignRuntimeNodeDetails, "authoredStyleProperties" | "authoredStyles" | "styles" | "baseStyleProperties"> &
  Partial<Pick<DesignRuntimeNodeDetails, "tag" | "text" | "textEditable" | "layout">>;

const SHOWN_DISPLAYS: ReadonlySet<string> = new Set(["block", "inline", "flex", "inline-flex", "grid", "inline-grid"]);
const SPREADS: ReadonlySet<string> = new Set(["", "normal", "flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly"]);
const LINE_UPS: ReadonlySet<string> = new Set(["", "normal", "flex-start", "start", "center", "flex-end", "end", "stretch", "baseline"]);
const EVEN_TRACKS = /^(?:repeat\(\s*\d+\s*,\s*(?:minmax\(\s*0(?:px)?\s*,\s*1fr\s*\)|1fr)\s*\)|1fr(?:\s+1fr)*)$/;
/** Shown with a layer's own words, or once another text style is set. */
const TEXT_PROPERTIES = /^(?:font(?:-|$)|line-height|letter-spacing|word-|text-(?!shadow)|white-space|overflow-wrap|vertical-align|writing-mode|-webkit-font-smoothing)/;

/** What the choices for a text style can say. */
const TEXT_CHOICES: Readonly<Record<string, RegExp>> = {
  "font-style": /^(?:normal|italic)?$/,
  "text-decoration": /^(?:none|underline|line-through| )*$/,
  "text-decoration-line": /^(?:none|underline|line-through| )*$/,
  "vertical-align": /^[a-z-]*$/,
};

/** Whether this layer's own controls show what is written. They differ by
 * the kind of layer: a text layer has no padding, only auto layout has a gap,
 * and a sticky position or a value the browser works out is in none. */
function shownByItsControl(property: string, value: string, layer: LayerFacts): boolean {
  if (designComputedFunction(value)) return false;
  const read = (name: string) => readDesignComputedStyle(layer.styles, name);
  const wrote = (name: string) => isDesignRuntimeStylePropertyAuthored(layer.authoredStyleProperties, name);
  const kind = designRuntimeLayerLabel({ tag: "", ...layer }), text = kind === "Text", container = kind === "Frame";
  const display = read("display"), grid = container && display.includes("grid"), flex = container && display.includes("flex");
  const column = read("flex-direction").startsWith("column"), both = grid || (flex && read("flex-wrap") !== "nowrap" && read("flex-wrap") !== "");
  const free = !!layer.layout?.parentId && ["absolute", "fixed"].includes(read("position"));
  // Between layers that are spread evenly there is no gap to show.
  const spread = flex && read("justify-content").startsWith("space-");
  if (TEXT_PROPERTIES.test(property)) return (text || DESIGN_TYPOGRAPHY_PROPERTIES.some(wrote)) && (TEXT_CHOICES[property]?.test(read(property)) ?? true);
  if (property.startsWith("padding")) return grid || flex;
  if (property.startsWith("flex") && !/^flex-(?:direction|wrap|flow)$/.test(property)) {
    // Fill and a fixed size are written as all three at once.
    const names = ["flex-grow", "flex-shrink", "flex-basis"], [grow, shrink, basis] = names.map(read);
    return names.every(wrote) && (basis === "auto" ? grow === "0" && shrink === "0" : Number.parseFloat(basis!) === 0 && grow === "1" && shrink === "1");
  }
  switch (property) {
    case "display": return container && ["", ...SHOWN_DISPLAYS].includes(display);
    case "flex-direction": return flex;
    case "flex-wrap":
    case "flex-flow": return flex && read("flex-wrap") !== "wrap-reverse";
    case "gap": return !spread && (both || ((grid || flex) && read("row-gap") === read("column-gap")));
    case "row-gap": return column ? flex && !spread : both;
    case "column-gap": return column ? both : grid || (flex && !spread);
    case "justify-content": return flex && SPREADS.has(read(property));
    case "align-items": return (grid || flex) && LINE_UPS.has(read(property));
    case "justify-items": return grid && LINE_UPS.has(read(property));
    case "align-content": return text && ["block", "inline-block", "list-item"].includes(display);
    case "align-self":
    case "justify-self": return ["", "auto", "normal", "stretch"].includes(read(property));
    case "grid-template-columns":
    case "grid-template-rows": return grid && EVEN_TRACKS.test(value.trim());
    case "position": return ["", "static", "absolute"].includes(read(property));
    case "z-index": return free;
    case "inset":
    case "top":
    case "right":
    case "bottom":
    case "left": return free && value.trim().split(/\s+/).every((part) => /^(?:auto|0|-?[\d.]+px)$/.test(part));
    case "min-width":
    case "min-height":
    case "max-width":
    case "max-height": return !["", "0px", "auto", "none"].includes(read(property));
    case "box-sizing": return read(property) !== "content-box";
    case "object-fit":
    case "object-position": return DESIGN_OBJECT_FIT_TAGS.has(layer.tag ?? "");
    case "overflow":
    case "overflow-x":
    case "overflow-y": return container && ["overflow-x", "overflow-y"].every((axis) => ["", "visible", "hidden", "clip"].includes(read(axis)));
    case "border-radius":
    case "border-top-left-radius":
    case "border-top-right-radius":
    case "border-bottom-right-radius":
    case "border-bottom-left-radius":
    case "background-image":
    case "background-blend-mode": return !text;
    case "background-position":
    case "background-size":
    case "background-repeat": return !text && read("background-image").includes("url(");
    case "background": return !text || (layer.textEditable === true && ["", "none"].includes(read("background-image")));
    case "background-color": return !text || layer.textEditable === true;
    case "outline-offset": return !["", "none"].includes(read("outline-style"));
    case "rotate": return /^(?:none|-?[\d.]+[a-z]+)?$/.test(read(property));
    case "scale":
    case "translate": return ["", "none"].includes(read(property));
    case "transform-origin":
    case "perspective-origin": return !["", "none"].includes(read("transform"));
    default: return true;
  }
}

/** A rule that reaches layers by kind: an imported one or one for every
 * element is a reset. One this frame or its stylesheets write for a tag
 * (`section { position: sticky }`) is design. */
function resetRule(authored: DesignRuntimeAuthoredStyle | undefined): boolean {
  return !authored || authored.origin === "source" || (authored.selector ?? "*").split(",").some((part) => /^\s*(?:\*|::?[\w-]+)/.test(part));
}

const MARGIN_PROPERTIES: ReadonlySet<string> = new Set([
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
]);

/** Layout's Margin group shows only for a layer whose margin is not zero;
 * otherwise an authored margin (a `margin: 0` reset) is listed here. */
export function designLayerHasMargin(
  details: Pick<DesignRuntimeNodeDetails, "styles">,
): boolean {
  return ["margin-top", "margin-right", "margin-bottom", "margin-left"].some(
    (property) => (Number.parseFloat(readDesignComputedStyle(details.styles, property)) || 0) !== 0,
  );
}

export interface DesignAdvancedStyleRow {
  property: string;
  /** The winning declaration as written (`var(--gap-lg)`), else computed. */
  value: string;
  /** The winning declaration's origin, when the runtime knows it. */
  authored?: DesignRuntimeAuthoredStyle;
  /** Its own control can't show the value, so it is typed here as written. */
  written?: true;
}

/** Setting one of these opens the text controls of any layer. */
export const DESIGN_TYPOGRAPHY_PROPERTIES = [
  "font-family", "font-size", "font-weight", "line-height", "letter-spacing",
  "text-align", "color", "font-style", "text-transform", "text-decoration",
] as const;
/** Layers that show another file and can fit it to their box. */
export const DESIGN_OBJECT_FIT_TAGS: ReadonlySet<string> = new Set(["img", "video", "canvas", "svg", "iframe"]);

const ANIMATION_PROPERTY = /^animation(?:-|$)/;

/** Engine-owned layout markers ride on authored style but are not design
 * properties a person sets. */
function internalProperty(property: string): boolean {
  return property.startsWith("--zeros-");
}

/** Authored declarations on this layer that no dedicated Style control shows,
 * in authored order, each with the value as written. A winner from a shared
 * reset (a universal or type selector such as imported preflight) is not
 * this layer's design and stays out of the list. `complete` also lists what
 * this layer's controls don't show, for a panel without the layer's code. */
export function designAdvancedStyleRows(
  details: LayerFacts,
  complete = false,
): DesignAdvancedStyleRow[] {
  const rows: DesignAdvancedStyleRow[] = [];
  const seen = new Set<string>();
  const base = new Set(details.baseStyleProperties ?? []);
  const marginShown = designLayerHasMargin(details);
  for (const raw of details.authoredStyleProperties ?? []) {
    const property = canonicalDesignCssProperty(raw);
    const authored = details.authoredStyles?.[property];
    const shared = base.has(property) || authored?.scope === "base";
    // No section edits animations, so one this directory wrote on a type
    // selector (`main { animation: … }`) still lists; an imported reset's
    // does not.
    const sharedReset = shared && !(ANIMATION_PROPERTY.test(property) && authored?.origin !== "source") &&
      !(complete && !resetRule(authored) && (marginShown || !MARGIN_PROPERTIES.has(property)));
    if (
      seen.has(property) ||
      sharedReset ||
      internalProperty(property)
    )
      continue;
    seen.add(property);
    const field = DESIGN_STYLE_FIELD_PROPERTIES.has(property) || (marginShown && MARGIN_PROPERTIES.has(property));
    if (field) {
      const value = authored?.value || readDesignComputedStyle(details.styles, property);
      if (complete && value && !shownByItsControl(property, value, details))
        rows.push({ property, value, written: true, ...(authored ? { authored } : {}) });
      continue;
    }
    // An imported framework's own variables (Tailwind's --tw-*) implement its
    // utilities; custom properties authored in this directory stay listed.
    if (property.startsWith("--") && authored?.origin === "source") continue;
    const value =
      authored?.value || readDesignComputedStyle(details.styles, property);
    if (!value) continue;
    rows.push(authored ? { property, value, authored } : { property, value });
  }
  return rows;
}

const CSS_PROPERTY_NAME = /^(?:--[A-Za-z0-9_-]{1,126}|-?[a-z][a-z0-9-]{0,63})$/;

/** A property name a person typed into Advanced, normalized, or null. The
 * DOM spelling `zIndex` names `z-index`. */
export function designAdvancedPropertyName(input: string): string | null {
  const trimmed = input.trim();
  const property = trimmed.startsWith("--")
    ? trimmed
    : trimmed.includes("-")
      ? trimmed.toLowerCase()
      : canonicalDesignCssProperty(trimmed.charAt(0).toLowerCase() + trimmed.slice(1));
  return CSS_PROPERTY_NAME.test(property) ? property : null;
}

/** Whether this browser implements a property and accepts a value for it, as
 * the CSS panel checks before it writes. Custom properties take any value. */
export function designAdvancedDeclarationSupport(
  property: string,
  value: string,
): { name: boolean; value: boolean } {
  if (
    property.startsWith("--") ||
    typeof CSS === "undefined" ||
    typeof CSS.supports !== "function"
  )
    return { name: true, value: true };
  const trimmed = value.trim();
  return {
    name: CSS.supports(property, "inherit"),
    value: !trimmed || CSS.supports(property, trimmed),
  };
}
