// PURPOSE: Editing a text with styled words in its frame: reads it, and lets
// the frame make room for it without painting it a second time.

import type { CSSProperties } from "react";
import type { DesignRuntimeNodeDetails, DesignRuntimeTextSizing } from "@zeros/protocol/design-runtime";
import type { DesignFrameRuntimeConnection } from "../../platform/bridge/design-frame-runtime";
import { designTextKeeps, foldDesignTextRuns, type DesignMarkedText } from "./design-marked-text";
import { readDesignComputedStyle } from "./design-style-values";
import { DESIGN_WORD_PROPERTIES, type DesignMarkStyles, type DesignWordBase, type DesignWordProperty } from "./design-word-styles";
import {
  DESIGN_FRAME_DOCUMENT_MAX_AGE_MS, designFrameDocumentCache, designFrameDocumentKey, fetchDesignFrameDocument,
} from "./state/design-workspace-cache";

export interface DesignMarkedTextEdit {
  text: DesignMarkedText;
  styles: DesignMarkStyles;
  base: DesignWordBase;
  /** How the text itself is painted, as it was when typing began. */
  computed: Readonly<Record<string, string>>;
  /** The height of a line, as a word in it would inherit it. */
  lineHeight: string;
  sizing: DesignRuntimeTextSizing | undefined;
  /** It had no styled words when typing began, so its letters alone are saved
   * for as long as that stays so. */
  plain: boolean;
}

/** What a word has from the text around it unless it says otherwise. */
const INHERITED: ReadonlySet<string> = new Set([
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontKerning", "fontFeatureSettings",
  "fontVariationSettings", "letterSpacing", "wordSpacing", "textTransform", "textShadow", "color",
]);

const MARK_STYLES = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontKerning", "fontFeatureSettings",
  "fontVariationSettings", "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textDecoration", "textShadow",
  "verticalAlign", "color", "background", "boxShadow", "opacity", "display", "padding", "margin", "borderRadius",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle", "borderColor",
] as const;

/** A computed line height is in pixels, also where larger words would get
 * larger lines. Only the way it was written tells; most often it is a factor. */
function lineHeightOf({ styles, authoredStyles }: DesignRuntimeNodeDetails): string {
  const height = Number.parseFloat(styles.lineHeight ?? ""), size = Number.parseFloat(styles.fontSize ?? "");
  const written = authoredStyles?.["line-height"]?.value.trim();
  if (!Number.isFinite(height)) return "normal";
  if (!(size > 0) || written && /[a-z%]$/i.test(written)) return `${height}px`;
  return String(height / size);
}

const lineHeightFor = (lineHeight: string, fontSize: string): string =>
  /^[\d.]+$/.test(lineHeight) ? `${Number(lineHeight) * Number.parseFloat(fontSize)}px` : lineHeight;

/** Values that follow the words around them. */
const AS_AROUND = /^(?:inherit|unset|currentcolor|1em|100%)$/i;

/** What a word says about itself, also where the words around it say the same:
 * theirs may change without it. */
function saysItself({ authoredStyleProperties, authoredStyles }: DesignRuntimeNodeDetails): (property: string) => boolean {
  return (property) => {
    const name = property.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
    return authoredStyleProperties?.includes(name) === true && !AS_AROUND.test(authoredStyles?.[name]?.value.trim() ?? "");
  };
}

/** How a word looks in the frame, as far as it differs from the words around
 * it or says so itself. Null when it does not stand in the line as words do, such as one that is
 * hidden or placed freely. */
export function designMarkStyle(styles: Readonly<Record<string, string>>, around: Readonly<Record<string, string>> = {}, lineHeight?: string,
  own: (property: string) => boolean = () => false): CSSProperties | null {
  const { display = "", position = "", float = "", visibility = "" } = styles;
  if (!["inline", "inline-block"].includes(display) || !["", "static", "relative"].includes(position) ||
    !["", "none"].includes(float) || !["", "visible"].includes(visibility)) return null;
  const style: Record<string, string> = {};
  for (const property of MARK_STYLES) {
    if (styles[property] && !(INHERITED.has(property) && styles[property] === around[property] && !own(property))) style[property] = styles[property];
  }
  const inherited = lineHeight && lineHeightFor(lineHeight, styles.fontSize ?? "");
  if (inherited && (inherited === style.lineHeight || Math.abs(Number.parseFloat(inherited) - Number.parseFloat(style.lineHeight ?? "")) < 0.1)) delete style.lineHeight;
  const clip = styles["background-clip"] ?? styles["-webkit-background-clip"];
  const filled = clip?.includes("text") === true;
  if (filled) style.backgroundClip = "text";
  style.webkitTextFillColor = styles["-webkit-text-fill-color"] ?? (filled ? "transparent" : "currentcolor");
  return style;
}

/** Null when this text can't be edited as a whole without losing something. */
export async function readDesignMarkedTextEdit(input: {
  workspaceId: string;
  frame: { file: string; sourceVersion: string };
  details: DesignRuntimeNodeDetails;
  runtime: DesignFrameRuntimeConnection;
  fixed: boolean;
}): Promise<DesignMarkedTextEdit | null> {
  const { workspaceId, frame, details, runtime, fixed } = input;
  const key = designFrameDocumentKey(workspaceId, frame.file, frame.sourceVersion);
  const [document, { readDesignMarkedText }] = await Promise.all([
    designFrameDocumentCache.load(key, () => fetchDesignFrameDocument(key), { maxAgeMs: DESIGN_FRAME_DOCUMENT_MAX_AGE_MS }),
    import("./design-marked-text-source"),
  ]);
  const text = readDesignMarkedText(document.source, frame.file, details.oid, designTextKeeps(details.styles.whiteSpace));
  if (!text) return null;
  const marks = await Promise.all(Object.keys(text.marks).map((id) => runtime.getNodeDetails(id)));
  const layers = new Map(marks.map((mark) => [mark.oid, mark]));
  const styles: Record<string, CSSProperties> = {}, lineHeight = lineHeightOf(details);
  for (const run of text.runs) {
    for (const [depth, id] of run.marks.entries()) {
      if (styles[id]) continue;
      const layer = layers.get(id), around = depth ? layers.get(run.marks[depth - 1]!)?.styles : details.styles;
      const height = depth ? run.marks.slice(0, depth).map((mark) => styles[mark]?.lineHeight).filter(Boolean).at(-1) : undefined;
      const style = layer ? designMarkStyle(layer.styles, around, height === undefined ? lineHeight : String(height), saysItself(layer)) : null;
      if (!style) return null;
      styles[id] = style;
    }
  }
  return { ...editOf(details, fixed), text, styles, plain: false };
}

/** A text without styled words, so that some can become so while typing. */
export function designPlainTextEdit(details: DesignRuntimeNodeDetails, fixed: boolean): DesignMarkedTextEdit {
  const keeps = designTextKeeps(details.styles.whiteSpace), text = details.text ?? "";
  const runs = foldDesignTextRuns([{ text: keeps.lines ? text : text.replace(/\n/g, " "), marks: [] }], keeps);
  return { ...editOf(details, fixed), text: { runs, marks: {}, keeps }, styles: {}, plain: true };
}

function editOf(details: DesignRuntimeNodeDetails, fixed: boolean): Pick<DesignMarkedTextEdit, "base" | "computed" | "lineHeight" | "sizing"> {
  const look: Partial<Record<DesignWordProperty, string>> = {}, written: Partial<Record<DesignWordProperty, string>> = {};
  for (const property of DESIGN_WORD_PROPERTIES) {
    look[property] = readDesignComputedStyle(details.styles, property);
    const own = details.authoredStyles?.[property]?.value;
    if (own) written[property] = own;
  }
  return {
    base: { look: look as DesignWordBase["look"], written, fixed },
    computed: details.styles, lineHeight: lineHeightOf(details), sizing: details.textSizing ?? sizingOf(details),
  };
}

/** The frame reports this for a plain text only; for one with layers inside it
 * the same follows from its layout. */
function sizingOf({ layout, rect, styles }: DesignRuntimeNodeDetails): DesignRuntimeTextSizing {
  const width = layout?.widthValue ?? "auto", height = layout?.heightValue ?? "auto";
  return {
    width: width === "min-content" || width === "max-content" || width === "fit-content" ? width
      : width === "auto" && styles.display?.startsWith("inline") ? "auto" : "fixed",
    height: height === "auto" ? "auto" : "fixed",
    availableWidth: layout?.percentBasis?.width ?? rect.width,
  };
}

type MarkedTextInFrame = { runtime: DesignFrameRuntimeConnection | null; nodeId: string; marked?: DesignMarkedTextEdit };

/** A frame that was replaced meanwhile shows the saved text by itself. */
const send = (requests: ReadonlyArray<Promise<unknown>>) => void Promise.allSettled(requests);

/** The words the field paints now disappear from the frame, but keep their place. */
export function hideDesignMarkedText({ runtime, nodeId, marked }: MarkedTextInFrame): void {
  if (!runtime || !marked) return;
  send([
    runtime.previewStyles(nodeId, {
      "-webkit-text-fill-color": "transparent", "-webkit-text-stroke-color": "transparent",
      "text-decoration-color": "transparent", "text-shadow": "none",
    }),
    ...Object.keys(marked.text.marks).map((mark) => runtime.previewStyles(mark, { visibility: "hidden" })),
  ]);
}

/** Layers around it move along while the text grows, as they will after
 * saving. Answers where the text itself stands then. */
export async function resizeDesignMarkedText(
  { runtime, nodeId, marked }: MarkedTextInFrame,
  { room, styles: own }: { room: { width?: number; height?: number }; styles: Readonly<Record<string, string>> },
): Promise<DesignRuntimeNodeDetails | null> {
  if (!runtime || !marked) return null;
  const styles: Record<string, string> = { "box-sizing": "border-box" };
  if (room.width !== undefined) styles.width = `${room.width}px`;
  if (room.height !== undefined) styles.height = `${room.height}px`;
  // The space around a text is often written in sizes of its letters.
  const fontSize = own["font-size"] ?? marked.base.look["font-size"];
  if (fontSize) styles["font-size"] = fontSize;
  return runtime.previewStyles(nodeId, styles).catch(() => null);
}

export function showDesignMarkedText({ runtime, nodeId, marked }: MarkedTextInFrame): void {
  if (runtime && marked) send([nodeId, ...Object.keys(marked.text.marks)].map((id) => runtime.clearPreviewStyles(id)));
}
