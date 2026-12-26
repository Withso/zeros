import { designComponentSlotOf } from "@zeros/protocol/design-runtime";

export interface DesignTextInsertionMarkup {
  nodeId: string;
  text: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  /** Auto-layout and component-slot destinations keep text in flow; ordinary
   * canvas parents position it where the text editor painted it. */
  placement?: "absolute" | "flow";
  typography?: Record<string, string>;
}

export function designTextInsertionPlacement(
  parent: { oid: string; styles?: Record<string, string> } | null | undefined,
): "absolute" | "flow" {
  return parent &&
    (designComponentSlotOf(parent.oid) !== null ||
      ["flex", "inline-flex", "grid", "inline-grid"].includes(
        parent.styles?.display ?? "",
      ))
    ? "flow"
    : "absolute";
}

export function designTextParentNeedsPosition(
  parent: { styles?: Record<string, string> } | null | undefined,
  placement: "absolute" | "flow",
): boolean {
  return (
    placement === "absolute" &&
    (!parent?.styles?.position || parent.styles.position === "static")
  );
}

const typeProperties = { fontFamily: "font-family", fontSize: "font-size", fontWeight: "font-weight",
  fontStyle: "font-style", letterSpacing: "letter-spacing", lineHeight: "line-height" } as const;

export function designTextTypography(styles: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.keys(typeProperties).flatMap(key => {
    const value = styles[key]?.trim();
    // A family name may carry "&" ("Rock & Roll One"); nothing may close the
    // declaration or the attribute it is written into.
    const allowed = key === "fontFamily" ? /^[\p{L}\p{N} "'.,%_&-]+$/u : /^[\p{L}\p{N} "'.,%_-]+$/u;
    return value && value.length <= 256 && allowed.test(value) ? [[key, value]] : [];
  }));
}

/** The admitted typography as CSS properties, for a new text frame's seed. */
export function designTextTypographyProperties(styles: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(designTextTypography(styles))
    .map(([key, value]) => [typeProperties[key as keyof typeof typeProperties], value]));
}

/** Browser fallback faces: a frame that never chose a font renders Times. */
const UNSET_FONT = /^(?:"?times(?: new roman)?"?(?:\s*,\s*serif)?|serif)$/i;
export const DESIGN_NEW_TEXT_FONT = "Inter, system-ui, sans-serif";

/** Typography for a new label: the last text the user styled, else a sans
 * face when the destination only has the browser's serif fallback. */
export function designNewTextTypography(
  parentStyles: Record<string, string> | undefined,
  recent: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (recent && Object.keys(recent).length) return recent;
  const family = parentStyles?.fontFamily?.trim();
  return !family || UNSET_FONT.test(family) ? { fontFamily: DESIGN_NEW_TEXT_FONT } : undefined;
}

const DESIGN_TEXT_NODE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function finiteCoordinate(value: number, name: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Design text ${name} must be finite.`);
  }
  return value;
}

function escapeDesignText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function validateDesignTextInput(input: DesignTextInsertionMarkup): void {
  if (!DESIGN_TEXT_NODE_ID.test(input.nodeId)) {
    throw new Error("Design text node id is invalid.");
  }
  if (input.text.length > 10_000) {
    throw new Error("Design text is too long.");
  }
}

/** The raw inline style for the canvas Text tool. HTML emission escapes it as
 * an attribute; runtime previews need the unescaped form for setAttribute. */
export function createDesignTextStyle(
  input: DesignTextInsertionMarkup,
): string {
  validateDesignTextInput(input);
  // Whole pixels, as a drawn frame: its edges are rounded, not its size.
  const x = finiteCoordinate(input.x, "x"), y = finiteCoordinate(input.y, "y");
  const left = Math.round(x), top = Math.round(y);
  const placement =
    input.placement === "flow"
      ? ""
      : `position:absolute;left:${left}px;top:${top}px;`;
  const size =
    input.width === undefined
      ? "width:max-content;"
      : `width:${Math.max(1, Math.round(x + finiteCoordinate(input.width, "width")) - left)}px;min-height:${Math.max(
          1,
          Math.round(y + finiteCoordinate(input.height ?? 1, "height")) - top,
        )}px;`;
  const typography = Object.entries(designTextTypography(input.typography ?? {}))
    .map(([key, value]) => `${typeProperties[key as keyof typeof typeProperties]}:${value};`).join("");
  return `${placement}${size}margin:0;white-space:pre-wrap;overflow-wrap:anywhere;${typography}`;
}

/** Build the only markup emitted by the canvas Text tool. Values are bounded
 * before the engine's semantic HTML operation performs its own validation. */
export function createDesignTextMarkup(
  input: DesignTextInsertionMarkup,
): string {
  const style = createDesignTextStyle(input)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;");
  return `<div data-oid="${input.nodeId}" style="${style}">${escapeDesignText(input.text)}</div>`;
}

export function createDesignTextNodeId(): string {
  return `text-${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
