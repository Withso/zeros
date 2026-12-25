// PURPOSE: Editing a text with styled words in its frame: reads it, and lets
// the frame make room for it without painting it a second time.

import type { CSSProperties } from "react";
import type { DesignRuntimeNodeDetails, DesignRuntimeTextSizing } from "@zeros/protocol/design-runtime";
import type { DesignFrameRuntimeConnection } from "../../platform/bridge/design-frame-runtime";
import { designTextKeeps, type DesignMarkedText } from "./design-marked-text";
import type { DesignMarkStyles } from "./design-marked-text-field";
import {
  DESIGN_FRAME_DOCUMENT_MAX_AGE_MS, designFrameDocumentCache, designFrameDocumentKey, fetchDesignFrameDocument,
} from "./state/design-workspace-cache";

export interface DesignMarkedTextEdit {
  text: DesignMarkedText;
  styles: DesignMarkStyles;
  sizing: DesignRuntimeTextSizing;
}

const MARK_STYLES = [
  "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontStretch", "fontVariant", "fontKerning", "fontFeatureSettings",
  "fontVariationSettings", "lineHeight", "letterSpacing", "wordSpacing", "textTransform", "textDecoration", "textShadow",
  "verticalAlign", "color", "background", "boxShadow", "opacity", "display", "padding", "margin", "borderRadius",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderStyle", "borderColor",
] as const;

/** How a word looks in the frame. Null when it does not stand in the line as
 * words do, such as one that is hidden or placed freely. */
export function designMarkStyle(styles: Readonly<Record<string, string>>): CSSProperties | null {
  const { display = "", position = "", float = "", visibility = "" } = styles;
  if (!["inline", "inline-block"].includes(display) || !["", "static", "relative"].includes(position) ||
    !["", "none"].includes(float) || !["", "visible"].includes(visibility)) return null;
  const style: Record<string, string> = {};
  for (const property of MARK_STYLES) if (styles[property]) style[property] = styles[property];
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
}): Promise<DesignMarkedTextEdit | null> {
  const { workspaceId, frame, details, runtime } = input;
  const key = designFrameDocumentKey(workspaceId, frame.file, frame.sourceVersion);
  const [document, { readDesignMarkedText }] = await Promise.all([
    designFrameDocumentCache.load(key, () => fetchDesignFrameDocument(key), { maxAgeMs: DESIGN_FRAME_DOCUMENT_MAX_AGE_MS }),
    import("./design-marked-text-source"),
  ]);
  const text = readDesignMarkedText(document.source, frame.file, details.oid, designTextKeeps(details.styles.whiteSpace));
  if (!text) return null;
  const styles: Record<string, CSSProperties> = {};
  for (const mark of await Promise.all(Object.keys(text.marks).map((id) => runtime.getNodeDetails(id)))) {
    const style = designMarkStyle(mark.styles);
    if (!style) return null;
    styles[mark.oid] = style;
  }
  return { text, styles, sizing: sizingOf(details) };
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
  { runtime, nodeId }: MarkedTextInFrame, size: { width?: number; height?: number },
): Promise<DesignRuntimeNodeDetails | null> {
  if (!runtime || (size.width === undefined && size.height === undefined)) return null;
  const styles: Record<string, string> = { "box-sizing": "border-box" };
  if (size.width !== undefined) styles.width = `${size.width}px`;
  if (size.height !== undefined) styles.height = `${size.height}px`;
  return runtime.previewStyles(nodeId, styles).catch(() => null);
}

export function showDesignMarkedText({ runtime, nodeId, marked }: MarkedTextInFrame): void {
  if (runtime && marked) send([nodeId, ...Object.keys(marked.text.marks)].map((id) => runtime.clearPreviewStyles(id)));
}
