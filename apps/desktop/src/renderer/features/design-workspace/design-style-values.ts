import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

const CSS_PROPERTY = /^(?:--[A-Za-z0-9_-]+|-?[a-z][a-z0-9-]*)$/;

function withoutCssComments(source: string): string {
  let output = "";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index] ?? "";
    if (quote) {
      output += character;
      if (character === "\\") {
        output += source[index + 1] ?? "";
        index += 1;
      } else if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      output += character;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const close = source.indexOf("*/", index + 2);
      if (close < 0) throw new Error("Unclosed CSS comment.");
      output += " ";
      index = close + 1;
      continue;
    }
    output += character;
  }
  if (quote) throw new Error("Unclosed CSS string.");
  return output;
}

/** Parse one declaration list without accepting selectors or nested rules. */
export function parseDesignCssDeclarations(
  source: string,
  maxDeclarations = 64,
): Record<string, string> {
  const input = withoutCssComments(source).trim();
  if (!input) return {};
  const result = new Map<string, string>();
  let segmentStart = 0;
  let colon = -1;
  let quote = "";
  let escaped = false;
  let depth = 0;

  const finish = (end: number) => {
    const rawSegment = input.slice(segmentStart, end);
    const leadingWhitespace = rawSegment.length - rawSegment.trimStart().length;
    const declarationStart = segmentStart + leadingWhitespace;
    const segment = rawSegment.trim();
    segmentStart = end + 1;
    if (!segment) {
      colon = -1;
      return;
    }
    if (colon < declarationStart) {
      throw new Error(`Invalid CSS declaration: ${segment}`);
    }
    const property = input.slice(declarationStart, colon).trim();
    const value = input.slice(colon + 1, end).trim();
    if (!CSS_PROPERTY.test(property) || !value) {
      throw new Error(`Invalid CSS declaration: ${segment}`);
    }
    const normalized = property.startsWith("--")
      ? property
      : property.toLowerCase();
    result.delete(normalized);
    result.set(normalized, value);
    colon = -1;
    if (result.size > maxDeclarations) {
      throw new Error(`CSS paste exceeds ${maxDeclarations} declarations.`);
    }
  };

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index] ?? "";
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "(" || character === "[") depth += 1;
    else if (character === ")" || character === "]") depth -= 1;
    else if (character === "{" || character === "}") {
      throw new Error("Nested CSS rules are not supported here.");
    } else if (character === ":" && depth === 0 && colon < 0) {
      colon = index;
    } else if (character === ";" && depth === 0) {
      finish(index);
    }
    if (depth < 0) throw new Error("Unbalanced CSS value.");
  }
  if (quote || depth !== 0) throw new Error("Unbalanced CSS value.");
  if (segmentStart < input.length) finish(input.length);
  return Object.fromEntries(result);
}

export function serializeDesignCssDeclarations(
  declarations: Readonly<Record<string, string>>,
): string {
  return Object.entries(declarations)
    .map(([property, value]) => `${property}: ${value};`)
    .join("\n");
}

function runtimeStyleKey(property: string): string {
  if (property.startsWith("--")) return property;
  return property.replace(/-([a-z])/g, (_match, character: string) =>
    character.toUpperCase(),
  );
}

function cssStyleProperty(property: string): string {
  if (property.startsWith("--")) return property;
  return property
    .replace(/([A-Z])/g, "-$1")
    .replace(/^ms-/, "-ms-")
    .toLocaleLowerCase();
}

const AUTHORED_SHORTHAND_TARGETS: Readonly<Record<string, readonly string[]>> =
  {
    margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
    "margin-inline": ["margin-right", "margin-left"],
    "margin-inline-start": ["margin-left", "margin-right"],
    "margin-inline-end": ["margin-right", "margin-left"],
    "margin-block": ["margin-top", "margin-bottom"],
    "margin-block-start": ["margin-top", "margin-bottom"],
    "margin-block-end": ["margin-bottom", "margin-top"],
    padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
    "padding-inline": ["padding-right", "padding-left"],
    "padding-inline-start": ["padding-left", "padding-right"],
    "padding-inline-end": ["padding-right", "padding-left"],
    "padding-block": ["padding-top", "padding-bottom"],
    "padding-block-start": ["padding-top", "padding-bottom"],
    "padding-block-end": ["padding-bottom", "padding-top"],
    inset: ["top", "right", "bottom", "left"],
    "inset-inline": ["right", "left"],
    "inset-inline-start": ["left", "right"],
    "inset-inline-end": ["right", "left"],
    "inset-block": ["top", "bottom"],
    "inset-block-start": ["top", "bottom"],
    "inset-block-end": ["bottom", "top"],
    border: ["border-width", "border-style", "border-color"],
    "border-top": ["border-width", "border-style", "border-color"],
    "border-right": ["border-width", "border-style", "border-color"],
    "border-bottom": ["border-width", "border-style", "border-color"],
    "border-left": ["border-width", "border-style", "border-color"],
    "border-block": ["border-width", "border-style", "border-color"],
    "border-inline": ["border-width", "border-style", "border-color"],
    "border-radius": [
      "border-top-left-radius",
      "border-top-right-radius",
      "border-bottom-right-radius",
      "border-bottom-left-radius",
    ],
    background: [
      "background-color",
      "background-image",
      "background-position",
      "background-size",
      "background-repeat",
    ],
    font: ["font-family", "font-size", "font-weight", "line-height"],
    flex: ["flex-grow", "flex-shrink", "flex-basis"],
    "flex-flow": ["flex-direction", "flex-wrap"],
    gap: ["row-gap", "column-gap"],
    overflow: ["overflow-x", "overflow-y"],
    outline: ["outline-width", "outline-style", "outline-color"],
    "place-content": ["align-content", "justify-content"],
    "place-items": ["align-items", "justify-items"],
    "place-self": ["align-self", "justify-self"],
    transition: [
      "transition-property",
      "transition-duration",
      "transition-timing-function",
      "transition-delay",
    ],
    animation: [
      "animation-name",
      "animation-duration",
      "animation-timing-function",
      "animation-delay",
      "animation-iteration-count",
      "animation-direction",
      "animation-fill-mode",
    ],
  };

export function authoredDeclarationAffects(
  authoredProperty: string,
  inspectedProperty: string,
): boolean {
  if (authoredProperty === inspectedProperty) return true;
  if (authoredProperty === "all" && !inspectedProperty.startsWith("--")) {
    return (
      inspectedProperty !== "direction" && inspectedProperty !== "unicode-bidi"
    );
  }
  if (
    AUTHORED_SHORTHAND_TARGETS[authoredProperty]?.includes(inspectedProperty)
  ) {
    return true;
  }
  if (
    ["border-width", "border-style", "border-color"].includes(inspectedProperty)
  ) {
    const suffix = inspectedProperty.slice("border-".length);
    return new RegExp(
      `^border-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?)-${suffix}$`,
    ).test(authoredProperty);
  }
  return false;
}

function isZeroComputedStyle(value: string): boolean {
  return /^[-+]?0(?:\.0+)?(?:[a-z%]+)?$/i.test(value.trim());
}

/** Older live v2 frame runtimes can remain mounted across renderer HMR and
 * omit authored metadata. Restrict the fallback to non-inherited properties
 * whose computed initial value is unambiguous; geometry-derived width/height
 * and inherited typography must never be guessed as authored. */
function inferAuthoredStyleFromComputed(
  property: string,
  computedValue: string,
): boolean {
  const value = computedValue.trim().toLocaleLowerCase();
  if (!value) return false;
  if (/^(?:margin|padding)-(?:top|right|bottom|left)$/.test(property)) {
    return !isZeroComputedStyle(value);
  }
  if (/^border-(?:width|radius)$/.test(property)) {
    return !isZeroComputedStyle(value);
  }
  const initialValues: Readonly<Record<string, string>> = {
    top: "auto",
    right: "auto",
    bottom: "auto",
    left: "auto",
    "z-index": "auto",
    opacity: "1",
    transform: "none",
    perspective: "none",
    "box-shadow": "none",
    "text-shadow": "none",
    filter: "none",
    "backdrop-filter": "none",
    "background-color": "rgba(0, 0, 0, 0)", // check:ui ignore-line (CSSOM initial value)
    "background-image": "none",
    "border-radius": "0px",
    gap: "normal",
    "row-gap": "normal",
    "column-gap": "normal",
    "transition-duration": "0s",
    "transition-delay": "0s",
    "animation-name": "none",
  };
  const initial = initialValues[property];
  return initial !== undefined && value !== initial;
}

/** Exact authored longhand membership; a shorthand does not claim its parts. */
export function isDesignRuntimeStylePropertyDirectlyAuthored(
  properties: readonly string[] | undefined,
  property: string,
): boolean {
  const inspectedProperty = cssStyleProperty(property);
  return Boolean(
    properties?.some(
      (authoredProperty) =>
        cssStyleProperty(authoredProperty) === inspectedProperty,
    ),
  );
}

export function isDesignRuntimeStylePropertyAuthored(
  properties: readonly string[] | undefined,
  property: string,
  computedValue?: string,
): boolean {
  const inspectedProperty = cssStyleProperty(property);
  if (properties) {
    return properties.some((authoredProperty) =>
      authoredDeclarationAffects(
        cssStyleProperty(authoredProperty),
        inspectedProperty,
      ),
    );
  }
  return computedValue === undefined
    ? false
    : inferAuthoredStyleFromComputed(inspectedProperty, computedValue);
}

/** Removing paint clears actual authored declarations, including shorthands.
 * Older runtimes without provenance need explicit empty values instead.
 * Keep unrelated geometry (especially border radii) intact. The background
 * shorthand has no independently removable colour member, so background-color
 * removal overrides it rather than dropping image layers with the shorthand. */
export function designPaintRemovalStyles(
  kind: "border" | "outline" | "fill" | "background-color",
  authoredProperties: readonly string[] = [],
): Record<string, string | null> {
  const matches =
    kind === "border"
      ? /^border(?:-(?:top|right|bottom|left|block(?:-start|-end)?|inline(?:-start|-end)?))?(?:-(?:width|style|color))?$/
      : kind === "outline"
        ? /^outline(?:-(?:width|style|color|offset))?$/
        : kind === "background-color"
          ? /^background-color$/
          : /^background(?:-(?:color|image))?$/;
  const removed = Object.fromEntries(
    authoredProperties
      .map(cssStyleProperty)
      .filter((property) => matches.test(property))
      .map((property) => [property, null]),
  );
  if (Object.keys(removed).length > 0) return removed;
  if (kind === "fill") {
    return { "background-color": "transparent", "background-image": "none" };
  }
  if (kind === "background-color") return { "background-color": "transparent" };
  return { [`${kind}-style`]: "none" };
}

export function designStyleFieldValue(
  properties: readonly string[] | undefined,
  property: string,
  computedValue: string,
): string {
  return isDesignRuntimeStylePropertyAuthored(
    properties,
    property,
    computedValue,
  )
    ? computedValue
    : "";
}

export function readDesignComputedStyle(
  styles: Readonly<Record<string, string>>,
  property: string,
): string {
  return styles[runtimeStyleKey(property)] ?? styles[property] ?? "";
}

const DESIGN_OFFSET_PROPERTIES = new Set(["left", "top", "right", "bottom"]);

/** CSS offsets are inert on a static element. Keep the inspector's generic
 * X/Y fields, color/fill tools, and pasted declaration path consistent by
 * promoting only offset edits to relative positioning. An explicitly authored
 * position always wins. */
export function withDesignPositionContext<T extends string | null>(
  styles: Readonly<Record<string, T>>,
  computedPosition: string,
): Record<string, T | string> {
  if (
    computedPosition !== "static" ||
    styles.position !== undefined ||
    !Object.keys(styles).some((property) =>
      DESIGN_OFFSET_PROPERTIES.has(property),
    )
  ) {
    return { ...styles };
  }
  return { position: "relative", ...styles };
}

interface DesignNumericValue {
  number: number;
  unit: string;
}

function parseDesignNumericValue(value: string): DesignNumericValue | null {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([A-Za-z%]*)$/.exec(
    value.trim(),
  );
  if (!match?.[1]) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) ? { number, unit: match[2] ?? "" } : null;
}

function formatDesignNumber(value: number): string {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export interface DesignStyleNumericParts {
  number: number;
  text: string;
  unit: string;
}

/** Split a simple CSS number from its unit for compact design-tool controls.
 * Functional values such as calc() deliberately stay intact in the text field. */
export function parseDesignStyleNumericParts(
  value: string,
): DesignStyleNumericParts | null {
  const parsed = parseDesignNumericValue(value);
  if (!parsed) return null;
  return {
    number: parsed.number,
    text: formatDesignNumber(parsed.number),
    unit: parsed.unit.toLocaleLowerCase(),
  };
}

const DESIGN_LENGTH_UNITS = ["px", "%", "em", "rem", "vw", "vh"];
const DESIGN_ABSOLUTE_LENGTH_UNITS = ["px", "em", "rem"];
const DESIGN_GRID_LENGTH_UNITS = ["px", "%", "fr", "em", "rem", "vw", "vh"];

const DESIGN_PERCENT_LENGTH_PROPERTIES = new Set([
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "gap",
  "row-gap",
  "column-gap",
  "flex-basis",
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "font-size",
  "line-height",
  "text-indent",
]);

const DESIGN_ABSOLUTE_LENGTH_PROPERTIES = new Set([
  "border-width",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "outline-width",
  "outline-offset",
  "letter-spacing",
  "word-spacing",
  "perspective",
]);

/** Return the concise units that are valid and useful for a simple numeric
 * property. Keep an already-authored uncommon unit available so opening the
 * selector can never make a valid value lossy. */
export function designStyleUnitOptions(
  property: string,
  currentUnit = "",
): string[] {
  const normalizedProperty = cssStyleProperty(property);
  let options: readonly string[] = [];
  if (normalizedProperty === "rotate") return ["deg"];
  if (DESIGN_MS_DEFAULT_PROPERTIES.has(normalizedProperty)) {
    options = ["ms", "s"];
  } else if (
    normalizedProperty === "grid-auto-columns" ||
    normalizedProperty === "grid-auto-rows"
  ) {
    options = DESIGN_GRID_LENGTH_UNITS;
  } else if (DESIGN_PERCENT_LENGTH_PROPERTIES.has(normalizedProperty)) {
    options = DESIGN_LENGTH_UNITS;
  } else if (DESIGN_ABSOLUTE_LENGTH_PROPERTIES.has(normalizedProperty)) {
    options = DESIGN_ABSOLUTE_LENGTH_UNITS;
  }

  const normalizedUnit = currentUnit.trim().toLocaleLowerCase();
  return normalizedUnit && !options.includes(normalizedUnit)
    ? [...options, normalizedUnit]
    : [...options];
}

export function replaceDesignStyleNumericUnit(
  value: string,
  unit: string,
): string | null {
  const parsed = parseDesignStyleNumericParts(value);
  const normalizedUnit = unit.trim().toLocaleLowerCase();
  if (!parsed || !/^(?:[a-z]+|%)$/.test(normalizedUnit)) return null;
  return `${parsed.text}${normalizedUnit}`;
}

export function scrubDesignNumericValue(
  value: string,
  delta: number,
): string | null {
  const parsed = parseDesignNumericValue(value);
  if (!parsed || !Number.isFinite(delta)) return null;
  return `${formatDesignNumber(parsed.number + delta)}${parsed.unit}`;
}

export interface DesignScrubStep {
  /** One pointer pixel or one arrow press, in the value's own unit. */
  step: number;
  /** The finer step Alt selects, or null where decimals are not offered. */
  fine: number | null;
}

const DESIGN_DECIMAL_SCRUB_PROPERTIES = new Set(["line-height", "letter-spacing"]);

/** Scrubbing and arrow keys land on whole numbers. Decimals stay for line
 * height and letter spacing, where a unitless or em value lives below one, and
 * for rem and em: a whole one is a text size, far more than a step. */
export function designScrubStep(
  property: string | undefined,
  unit: string,
): DesignScrubStep {
  if (!property || !DESIGN_DECIMAL_SCRUB_PROPERTIES.has(property)) {
    return unit === "rem" || unit === "em" ? { step: 0.1, fine: 0.01 } : { step: 1, fine: null };
  }
  if (unit !== "" && unit !== "em" && unit !== "rem") return { step: 1, fine: 0.1 };
  return property === "letter-spacing"
    ? { step: 0.01, fine: 0.001 }
    : { step: 0.1, fine: 0.01 };
}

/** The multiple of `step` nearest to `value`. */
export function snapDesignNumberToStep(value: number, step: number): number {
  const snapped = Math.round(value / step) * step;
  // Multiplying back by 0.1 or 0.01 leaves binary noise such as 0.6000000001.
  // `+ 0` turns a rounded -0 into 0, which would otherwise print as "-0".
  return Math.round(snapped * 10_000) / 10_000 + 0;
}

/** A scrubbed or arrow-stepped value. A fractional pointer distance (a zoomed
 * window) and a fractional start (a computed 19.25px) both snap to the step. */
export function scrubDesignSteppedValue(
  value: string,
  distance: number,
  step: number,
): string | null {
  const parsed = parseDesignNumericValue(value);
  if (!parsed || !Number.isFinite(distance) || !(step > 0)) return null;
  return `${formatDesignNumber(snapDesignNumberToStep(parsed.number + distance, step))}${parsed.unit}`;
}

const DESIGN_PX_DEFAULT_PROPERTIES = new Set([
  "top",
  "right",
  "bottom",
  "left",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "gap",
  "row-gap",
  "column-gap",
  "flex-basis",
  "grid-auto-columns",
  "grid-auto-rows",
  "border-width",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "outline-width",
  "outline-offset",
  "font-size",
  "letter-spacing",
  "word-spacing",
  "text-indent",
  "perspective",
  "transform-origin",
  "object-position",
  "background-position",
  "background-size",
]);

const DESIGN_MS_DEFAULT_PROPERTIES = new Set([
  "transition-duration",
  "transition-delay",
  "animation-duration",
  "animation-delay",
]);

const DESIGN_LAYOUT_PROPERTIES = new Set([
  "position",
  "top",
  "right",
  "bottom",
  "left",
  "inset",
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "aspect-ratio",
  "box-sizing",
  "margin",
  "padding",
  "border-width",
  "border-style",
  "display",
  "flex",
  "flex-direction",
  "flex-wrap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "align-items",
  "align-self",
  "align-content",
  "justify-content",
  "justify-items",
  "justify-self",
  "order",
  "gap",
  "row-gap",
  "column-gap",
  "grid",
  "grid-template-columns",
  "grid-template-rows",
  "grid-auto-flow",
  "grid-auto-columns",
  "grid-auto-rows",
  "grid-column",
  "grid-row",
  "float",
  "clear",
  "font",
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-indent",
  "text-overflow",
  "text-wrap",
  "word-break",
  "overflow-wrap",
  "text-transform",
  "white-space",
  "vertical-align",
  "writing-mode",
  "hyphens",
  "transform",
  "transform-origin",
  "rotate",
  "scale",
  "translate",
  "overflow",
  "overflow-x",
  "overflow-y",
  "perspective",
  "perspective-origin",
]);

/** Design tools treat a bare spatial value as pixels and a bare timing value
 * as milliseconds. CSS itself rejects values such as `width: 320`, so apply
 * the editor convention before both speculative preview and source commit. */
/** Properties whose negative values CSS rejects. The engine writes
 * declarations verbatim, so a negative draft would persist a declaration the
 * browser ignores and the field would appear to snap back. */
const DESIGN_NON_NEGATIVE_PROPERTIES = new Set([
  "width",
  "height",
  "min-width",
  "min-height",
  "max-width",
  "max-height",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "padding-block",
  "padding-block-start",
  "padding-block-end",
  "padding-inline",
  "padding-inline-start",
  "padding-inline-end",
  "gap",
  "row-gap",
  "column-gap",
  "flex-grow",
  "flex-shrink",
  "flex-basis",
  "border-width",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-right-radius",
  "border-bottom-left-radius",
  "outline-width",
  "font-size",
  "line-height",
  "perspective",
  "stroke-width",
  "transition-duration",
  "animation-duration",
  "animation-iteration-count",
]);

/** Numeric components below zero settle on zero for a property that cannot
 * be negative, one at a time in a shorthand (`-5px 10px` → `0px 10px`, with
 * border-radius's `/`). A value that is not plain numbers is returned as-is. */
export function clampDesignStyleFieldValue(
  property: string,
  value: string,
): string {
  if (!DESIGN_NON_NEGATIVE_PROPERTIES.has(cssStyleProperty(property)))
    return value;
  const tokens = value
    .trim()
    .split(/\s*(\/)\s*|\s+/)
    .filter((token) => token !== undefined && token !== "");
  const parts = tokens.map((token) =>
    token === "/" ? token : parseDesignNumericValue(token),
  );
  if (
    parts.some((part) => part === null) ||
    !parts.some((part) => typeof part === "object" && part!.number < 0)
  )
    return value;
  return parts
    .map((part, index) =>
      typeof part === "object" && part!.number < 0
        ? `0${part!.unit}`
        : tokens[index],
    )
    .join(" ");
}

/** A typed value as CSS will take it: an expression worked out and a bare
 * number given the property's unit. A negative stays negative, for the field
 * to refuse (designStyleFieldRefusal). */
export function normalizeDesignStyleFieldInput(
  property: string,
  input: string,
  baseline: string,
): string {
  const normalizedProperty = cssStyleProperty(property);
  const resolved = resolveDesignNumericExpression(input, baseline);
  const parsed = parseDesignNumericValue(resolved);
  if (!parsed || parsed.unit) return resolved;
  const number = formatDesignNumber(parsed.number);
  if (normalizedProperty === "rotate") return `${number}deg`;
  if (DESIGN_PX_DEFAULT_PROPERTIES.has(normalizedProperty)) {
    return `${number}px`;
  }
  if (DESIGN_MS_DEFAULT_PROPERTIES.has(normalizedProperty)) {
    return `${number}ms`;
  }
  return resolved;
}

/** Why CSS would reject a typed value, if it would: a negative number for a
 * property that cannot be negative, in any component of a shorthand, or a
 * value the property does not take at all. The browser that paints the frame
 * judges the second; without one (tests, workers) only negatives are refused. */
export function designStyleFieldRefusal(property: string, value: string): "negative" | "invalid" | null {
  if (clampDesignStyleFieldValue(property, value) !== value) return "negative";
  const normalized = cssStyleProperty(property);
  const declared = value.trim().replace(/\s*!\s*important$/i, "");
  if (!declared || normalized.startsWith("--") || typeof CSS === "undefined" || typeof CSS.supports !== "function") return null;
  return CSS.supports(normalized, declared) ? null : "invalid";
}

const INHERITED_PROPERTIES = new Set([
  "color",
  "cursor",
  "direction",
  "font",
  "font-family",
  "font-feature-settings",
  "font-size",
  "font-stretch",
  "font-style",
  "font-variant",
  "font-weight",
  "letter-spacing",
  "line-height",
  "list-style",
  "list-style-position",
  "list-style-type",
  "tab-size",
  "text-align",
  "text-indent",
  "text-shadow",
  "text-transform",
  "visibility",
  "white-space",
  "word-break",
  "word-spacing",
]);

/** A layer takes this property from its parent when it does not set it. */
export function designStylePropertyInherits(property: string): boolean {
  return INHERITED_PROPERTIES.has(cssStyleProperty(property));
}

/** Whether a preview needs browser layout readback to keep the selected box,
 * spacing controls, and child gap bands aligned with the painted element. */
export function designStylePropertyAffectsLayout(property: string): boolean {
  const normalized = cssStyleProperty(property);
  return (
    normalized.startsWith("--") ||
    DESIGN_LAYOUT_PROPERTIES.has(normalized) ||
    /^(?:margin|padding|border)-(?:top|right|bottom|left)(?:-width)?$/.test(
      normalized,
    ) ||
    /^(?:margin|padding|inset)-(?:block|inline)/.test(normalized) ||
    /^grid-(?:column|row)(?:-|$)/.test(normalized)
  );
}

class DesignDivisionByZero extends Error {}

class NumericExpressionParser {
  private index = 0;
  /** Every unit written in the expression; x brings the baseline's. */
  readonly units = new Set<string>();

  constructor(
    private readonly source: string,
    private readonly baseline: number,
    private readonly baselineUnit = "",
  ) {}

  parse(): number {
    const value = this.additive();
    this.whitespace();
    if (this.index !== this.source.length || !Number.isFinite(value)) {
      throw new Error("Invalid numeric expression.");
    }
    return value;
  }

  private whitespace() {
    while (/\s/.test(this.source[this.index] ?? "")) this.index += 1;
  }

  private match(character: string): boolean {
    this.whitespace();
    if (this.source[this.index] !== character) return false;
    this.index += 1;
    return true;
  }

  private additive(): number {
    let value = this.multiplicative();
    while (true) {
      if (this.match("+")) value += this.multiplicative();
      else if (this.match("-")) value -= this.multiplicative();
      else return value;
    }
  }

  private multiplicative(): number {
    let value = this.power();
    while (true) {
      if (this.match("*")) value *= this.power();
      else if (this.match("/")) {
        const divisor = this.power();
        if (divisor === 0) throw new DesignDivisionByZero();
        value /= divisor;
      } else return value;
    }
  }

  private power(): number {
    let value = this.unary();
    if (this.match("^")) value **= this.power();
    return value;
  }

  private unary(): number {
    if (this.match("+")) return this.unary();
    if (this.match("-")) return -this.unary();
    return this.primary();
  }

  private primary(): number {
    this.whitespace();
    if (this.match("(")) {
      const value = this.additive();
      if (!this.match(")")) throw new Error("Unbalanced numeric expression.");
      return value;
    }
    if ((this.source[this.index] ?? "").toLocaleLowerCase() === "x") {
      this.index += 1;
      if (this.baselineUnit) this.units.add(this.baselineUnit);
      return this.baseline;
    }
    const remainder = this.source.slice(this.index);
    const match = /^(\d+(?:\.\d*)?|\.\d+)(%|[a-z]+)?/i.exec(remainder);
    if (!match?.[1]) throw new Error("Expected a number.");
    this.index += match[0].length;
    if (match[2]) this.units.add(match[2].toLocaleLowerCase());
    return Number(match[1]);
  }
}

export type DesignExpressionResult = { value: string } | { refused: "mixed-units" | "division" };

/** Work out compact design-tool maths (24*2, +8, x/2, 50%/2) against the
 * value captured on focus. A unit written in it is the result's unit (50%/2
 * is 25%); otherwise the baseline's. Two different units are refused, as is
 * a division by zero. Null for anything that is not such maths: a plain
 * value or a CSS function stays for the field and CSS to judge. */
export function evaluateDesignNumericExpression(
  input: string,
  baseline: string,
): DesignExpressionResult | null {
  const source = input.trim();
  const prior = parseDesignNumericValue(baseline);
  if (!prior || !source) return null;
  const absolute = parseDesignNumericValue(source);
  if (
    absolute &&
    !absolute.unit &&
    /^-\s*(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(source)
  ) {
    return { value: `${formatDesignNumber(absolute.number)}${prior.unit}` };
  }
  if (absolute?.unit || (!/[xX()+*/^]/.test(source) && !/^[+-]/.test(source))) return null;
  // A CSS function keeps its own maths: the panel never rewrites it.
  if (/[a-z]{2,}\s*\(/i.test(source)) return null;
  const expression =
    /^[+*/^]/.test(source) || /^-\s*\d/.test(source) ? `x${source}` : source;
  const parser = new NumericExpressionParser(expression, prior.number, prior.unit.toLocaleLowerCase());
  let value: number;
  try {
    value = parser.parse();
  } catch (error) {
    if (error instanceof DesignDivisionByZero) return { refused: "division" };
    return null;
  }
  if (parser.units.size > 1) return { refused: "mixed-units" };
  const unit = parser.units.values().next().value ?? prior.unit;
  return { value: `${formatDesignNumber(value)}${unit}` };
}

/** Resolve compact design-tool equations (+10, *2, or x-based arithmetic)
 * against the value captured on focus. Ordinary absolute CSS values, and
 * maths the field refuses, pass through unchanged. */
export function resolveDesignNumericExpression(
  input: string,
  baseline: string,
): string {
  const result = evaluateDesignNumericExpression(input, baseline);
  return result && "value" in result ? result.value : input;
}

/** What a unit is measured against, for converting a value between units:
 * the reference a percentage resolves against, the root and element font
 * sizes in px. A missing basis means that unit is not offered. */
export interface DesignLengthBasis {
  percent?: number;
  rem?: number;
  em?: number;
}

function designUnitPixels(unit: string, basis: DesignLengthBasis): number | null {
  if (unit === "px") return 1;
  const reference = unit === "%" ? basis.percent : unit === "rem" ? basis.rem : unit === "em" ? basis.em : undefined;
  if (reference === undefined || !(reference > 0) || !Number.isFinite(reference)) return null;
  return unit === "%" ? reference / 100 : reference;
}

/** The value in another unit, measured against its basis: 12px of a 400px
 * parent is 3%. Percent, rem and em round to two decimals, px to a whole
 * number in a whole-number field. Null without a basis or a number. */
export function convertDesignLength(
  value: string,
  unit: string,
  basis: DesignLengthBasis,
  options: { whole?: boolean } = {},
): string | null {
  if (unit === "auto") return "auto";
  const parsed = parseDesignNumericValue(value);
  if (!parsed) return null;
  const from = designUnitPixels(parsed.unit.toLocaleLowerCase() || "px", basis);
  const to = designUnitPixels(unit, basis);
  if (from === null || to === null) return null;
  const converted = (parsed.number * from) / to;
  const factor = unit === "px" && options.whole ? 1 : 100;
  return `${formatDesignNumber(Math.round(converted * factor) / factor)}${unit}`;
}

/** Properties where CSS takes auto as a length. */
const DESIGN_AUTO_LENGTH_PROPERTIES = new Set([
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "flex-basis",
]);

/** The unit menu for a length: px, then percent and rem where their basis is
 * known, the unit already written if it is another, and Auto where CSS takes
 * it. Other kinds of value (durations, angles) keep their own units. */
export function designLengthUnitOptions(
  property: string,
  currentUnit: string,
  basis: DesignLengthBasis,
): string[] {
  const normalizedProperty = cssStyleProperty(property);
  const options = designStyleUnitOptions(normalizedProperty, currentUnit);
  if (!options.includes("px")) return options;
  const unit = currentUnit.trim().toLocaleLowerCase();
  const menu = ["px"];
  if (options.includes("%") && designUnitPixels("%", basis) !== null) menu.push("%");
  if (options.includes("rem") && designUnitPixels("rem", basis) !== null) menu.push("rem");
  if (unit && !menu.includes(unit)) menu.push(unit);
  if (DESIGN_AUTO_LENGTH_PROPERTIES.has(normalizedProperty)) menu.push("auto");
  return menu;
}

/** Each layer of a Mixed field moved by the same number of steps from its
 * own value, in its own unit and with its own step, stopping at zero where
 * CSS takes no negative. A layer with no plain number is left out. */
export function designMixedScrubValues(
  property: string,
  layers: readonly { nodeId: string; value: string }[],
  steps: number,
  options: { whole: boolean; fine?: boolean },
): { values: Record<string, string>; skipped: string[] } {
  const values: Record<string, string> = {};
  const skipped: string[] = [];
  for (const layer of layers) {
    const parsed = parseDesignNumericValue(layer.value);
    if (!parsed) {
      skipped.push(layer.nodeId);
      continue;
    }
    const scrub = options.whole ? { step: 1, fine: null } : designScrubStep(property, parsed.unit);
    const step = options.fine && scrub.fine !== null ? scrub.fine : scrub.step;
    let number = snapDesignNumberToStep(parsed.number + steps * step, step);
    if (options.whole) number = Math.round(number);
    if (number < 0 && DESIGN_NON_NEGATIVE_PROPERTIES.has(cssStyleProperty(property))) number = 0;
    values[layer.nodeId] = `${formatDesignNumber(number)}${parsed.unit}`;
  }
  return { values, skipped };
}

/** The history key a Style commit carries: continuous edits of the same
 * properties on the same layers fold into one undo step. Reset, choosing a
 * token and Detach are steps of their own, so Undo returns to the edit
 * before them. */
export function designStyleCommitCoalesceKey(
  nodeIds: readonly string[],
  properties: readonly string[],
  intent?: "reset" | "token" | "detach",
): string {
  const prefix = intent ? `${intent}:${crypto.randomUUID()}:` : "";
  let key = `styles:${nodeIds.join(":")}:${properties.join(":")}`;
  // Transactions bound the key like any ID; deep-copied layer IDs overflow it.
  if (prefix.length + key.length > DESIGN_COALESCE_KEY_LIMIT)
    key = `styles:h-${designKeyDigest(`${nodeIds.join("\u0000")}\u0001${properties.join("\u0000")}`)}`;
  return prefix + key;
}

const DESIGN_COALESCE_KEY_LIMIT = 256;

function designKeyDigest(value: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x5bd1e995);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36).padStart(7, "0")}`;
}

/** A length the layer's own winning declaration writes as a plain number
 * with a unit (50%, 1rem): what the field shows, so its unit is the one
 * written. Anything else (a token, calc(), a unitless line height) is left
 * to the computed value. */
export function designAuthoredLength(details: DesignRuntimeNodeDetails, property: string): string | null {
  const value = details.authoredStyles?.[property]?.value;
  if (!value) return null;
  const parsed = parseDesignNumericValue(value);
  return parsed && parsed.unit && designStyleUnitOptions(property, parsed.unit).length > 0 ? value.trim() : null;
}

/** Percentages that resolve against the containing block's width, height. */
const DESIGN_WIDTH_PERCENT_PROPERTIES = new Set([
  "width", "min-width", "max-width", "left", "right", "text-indent", "column-gap", "flex-basis",
  "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
  "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
]);
const DESIGN_HEIGHT_PERCENT_PROPERTIES = new Set(["height", "min-height", "max-height", "top", "bottom", "row-gap"]);

function finitePositive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** What each unit of a layer's length is measured against, for converting
 * `current` between units. A basis that cannot be known is left out, so its
 * unit is not offered. */
export function designLengthBasis(
  details: DesignRuntimeNodeDetails,
  property: string,
  current: string,
): DesignLengthBasis {
  const normalized = cssStyleProperty(property);
  const rem = finitePositive(details.rootFontSize);
  const fontSize = finitePositive(Number.parseFloat(readDesignComputedStyle(details.styles, "font-size")));
  const basis: DesignLengthBasis = {};
  if (normalized === "font-size") {
    // Its em and percent are the parent's size, known only from the ratio
    // the value is already written in.
    const parsed = parseDesignNumericValue(current);
    const unit = parsed?.unit.toLocaleLowerCase();
    const parent = fontSize && parsed && parsed.number > 0
      ? unit === "em" ? fontSize / parsed.number : unit === "%" ? fontSize / (parsed.number / 100) : undefined
      : undefined;
    if (parent) basis.percent = Math.round(parent * 10_000) / 10_000;
    if (rem) basis.rem = rem;
    if (parent) basis.em = basis.percent;
    return basis;
  }
  const reference = DESIGN_WIDTH_PERCENT_PROPERTIES.has(normalized)
    ? details.layout?.percentBasis?.width
    : DESIGN_HEIGHT_PERCENT_PROPERTIES.has(normalized)
      ? details.layout?.percentBasis?.height
      : normalized === "line-height"
        ? fontSize
        : undefined;
  const percent = finitePositive(reference);
  if (percent) basis.percent = percent;
  if (rem) basis.rem = rem;
  if (fontSize) basis.em = fontSize;
  return basis;
}
