import type {
  DesignRuntimeAuthoredStyle,
  DesignRuntimeNodeDetails,
} from "@zeros/protocol/design-runtime";

import { canonicalDesignCssProperty } from "./design-computed-css";
import { designComputedFunction } from "./design-style-origins";
import { readDesignComputedStyle } from "./design-style-values";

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

const SHOWN_DISPLAYS: ReadonlySet<string> = new Set(["block", "inline", "flex", "inline-flex", "grid", "inline-grid"]);
const FLEX_PROPERTIES: ReadonlySet<string> = new Set(["flex", "flex-grow", "flex-shrink", "flex-basis"]);

/** Whether a property's own control can't show what is written: a value the
 * browser works out, or one the control has no choice for, such as a sticky
 * position. Listed only while nothing else in the panel shows the code. */
function hiddenByItsControl(property: string, value: string, details: Pick<DesignRuntimeNodeDetails, "authoredStyleProperties" | "styles">): boolean {
  if (designComputedFunction(value)) return true;
  const computed = readDesignComputedStyle(details.styles, property);
  if (FLEX_PROPERTIES.has(property)) {
    // Fill and a fixed size are written as all three at once.
    const written = new Set((details.authoredStyleProperties ?? []).map(canonicalDesignCssProperty));
    const whole = written.has("flex") || ["flex-grow", "flex-shrink", "flex-basis"].every((name) => written.has(name));
    const [grow, shrink, basis] = ["flex-grow", "flex-shrink", "flex-basis"].map((name) => readDesignComputedStyle(details.styles, name));
    return !(whole && (basis === "auto" ? grow === "0" && shrink === "0" : Number.parseFloat(basis!) === 0 && grow === "1" && shrink === "1"));
  }
  switch (property) {
    case "position": return computed === "sticky" || computed === "fixed";
    case "display": return computed !== "" && !SHOWN_DISPLAYS.has(computed);
    case "align-self":
    case "justify-self": return !["", "auto", "normal", "stretch"].includes(computed);
    case "justify-items": return !readDesignComputedStyle(details.styles, "display").includes("grid");
    case "box-sizing": return computed === "content-box";
    case "translate": return computed !== "" && computed !== "none";
    default: return false;
  }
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

const ANIMATION_PROPERTY = /^animation(?:-|$)/;

/** Engine-owned layout markers ride on authored style but are not design
 * properties a person sets. */
function internalProperty(property: string): boolean {
  return property.startsWith("--zeros-");
}

/** Authored declarations on this layer that no dedicated Style control shows,
 * in authored order, each with the value as written. A winner from a shared
 * reset (a universal or type selector such as imported preflight) is not
 * this layer's design and stays out of the list. `complete` also lists what a
 * control has no way to show, for a panel without the layer's code. */
export function designAdvancedStyleRows(
  details: Pick<
    DesignRuntimeNodeDetails,
    "authoredStyleProperties" | "authoredStyles" | "styles" | "baseStyleProperties"
  >,
  complete = false,
): DesignAdvancedStyleRow[] {
  const rows: DesignAdvancedStyleRow[] = [];
  const seen = new Set<string>();
  const base = new Set(details.baseStyleProperties ?? []);
  const marginShown = designLayerHasMargin(details);
  for (const raw of details.authoredStyleProperties ?? []) {
    const property = canonicalDesignCssProperty(raw);
    const authored = details.authoredStyles?.[property];
    // No section edits animations, so one this directory wrote on a type
    // selector (`main { animation: … }`) still lists; an imported reset's
    // does not.
    const sharedReset = (base.has(property) || authored?.scope === "base") &&
      !(ANIMATION_PROPERTY.test(property) && authored?.origin !== "source");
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
      if (complete && value && hiddenByItsControl(property, value, details))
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
