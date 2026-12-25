import { DESIGN_CAPTURE_HTML_BYTES, DESIGN_CAPTURE_PNG_BYTES, DESIGN_STATIC_RENDER_SCRIPT } from "@zeros/protocol/design-capture";
import { z } from "zod";
import { DESIGN_TOOL_LIMITS, type DesignLookRow } from "./agent-tools";

/** The most layers one frame can have measured. */
export const DESIGN_MEASURE_LAYERS = 20_000;
export const DESIGN_MEASURE_REPLY_BYTES = 8 * 1024 * 1024;

const ID_CHARS = 4096;
const renderId = z.string().min(1).max(ID_CHARS);
const side = z.number().int().min(1).max(DESIGN_TOOL_LIMITS.layoutSide);

/** A private request between the engine and the browser host of the same computer. */
export const designMeasureRequestSchema = z.object({
  version: z.literal(1),
  revision: z.string().min(1).max(128),
  html: z.string().min(1).max(DESIGN_CAPTURE_HTML_BYTES),
  width: side,
  height: side,
  colorScheme: z.enum(["light", "dark"]).default("light"),
  /** The layer whose computed styles are wanted too. */
  styles: renderId.optional(),
  /** A picture of the frame, or of one layer in it, from the same page. */
  picture: z.object({ layer: renderId.optional(), maxSize: z.number().int().min(1).max(DESIGN_TOOL_LIMITS.maxPictureSize) }).strict().optional(),
}).strict();
export type DesignMeasureRequest = z.infer<typeof designMeasureRequestSchema>;

export const designMeasurementSchema = z.object({
  /** Every layer that is drawn, by the id it has in the page. One with
   * `display: contents` is drawn without a box of its own. */
  layers: z.array(z.union([
    z.tuple([renderId]),
    z.tuple([renderId, z.number(), z.number(), z.number().min(0), z.number().min(0)]),
  ])).max(DESIGN_MEASURE_LAYERS),
  styles: z.record(z.string().max(64), z.string().max(DESIGN_TOOL_LIMITS.valueChars)).optional(),
  /** Absent when the layer is not drawn, or is outside the frame. */
  picture: z.object({
    data: z.string().max(Math.ceil((DESIGN_CAPTURE_PNG_BYTES * 4) / 3) + 4),
    width: z.number().int().min(1),
    height: z.number().int().min(1),
    /** Picture pixels per design pixel. */
    scale: z.number().positive(),
  }).strict().optional(),
}).strict();
export type DesignMeasurement = z.infer<typeof designMeasurementSchema>;

export const designMeasureReplySchema = designMeasurementSchema.extend({
  version: z.literal(1),
  revision: z.string().min(1).max(128),
}).strict();

/** The boxes `designFrameLookRows` takes. */
export function designMeasuredBoxes({ layers }: Pick<DesignMeasurement, "layers">): Map<string, DesignLookRow["box"] | null> {
  return new Map(layers.map(([id, x, y, width, height]) =>
    [id, x === undefined ? null : { x, y: y!, width: width!, height: height! }]));
}

/** What a look says about a layer's own looks, and the value that is not worth a word. */
const STYLES: Readonly<Record<string, string>> = {
  display: "", position: "static", "z-index": "auto", overflow: "visible", opacity: "1", transform: "none",
  "flex-direction": "row", "flex-wrap": "nowrap", "justify-content": "normal", "align-items": "normal", gap: "normal",
  "flex-grow": "0", "align-self": "auto", "grid-template-columns": "none", "grid-template-rows": "none",
  padding: "0px", margin: "0px", "max-width": "none", "min-height": "0px",
  color: "", "background-color": "rgba(0, 0, 0, 0)", "background-image": "none",
  "border-radius": "0px", "box-shadow": "none",
  "font-family": "", "font-size": "", "font-weight": "", "line-height": "normal", "letter-spacing": "normal",
  "text-align": "start", "text-transform": "none", "white-space": "normal",
};

/** Host-evaluated in a frame's page, whose own scripts are off. It waits for
 * fonts and images, stands every timeline still and resolves to a
 * `DesignMeasurement`. Positions count from the frame's top left corner. */
export function designMeasureScript(styles?: string): string {
  return `(async () => {
  await Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode().catch(() => {}))]);
  ${DESIGN_STATIC_RENDER_SCRIPT};
  // A placed component's inner parts repeat ids of its own file. Its root, when it has one, is the box people see.
  const boxOf = element => {
    const root = element.hasAttribute("data-zd-instance") ? element.firstElementChild : null;
    return root && root.hasAttribute("data-zd-root") ? root : element;
  };
  const isDrawn = element => {
    for (; element && getComputedStyle(element).display === "contents"; element = element.parentElement);
    return !element || element.getClientRects().length > 0;
  };
  const round = value => Math.round(value * 100) / 100;
  const elements = document.querySelectorAll("[data-oid]:not([data-zd-part])");
  if (elements.length > ${DESIGN_MEASURE_LAYERS}) throw new Error("Too many layers to measure.");
  const layers = [];
  let target;
  for (const element of elements) {
    const id = element.getAttribute("data-oid");
    const box = boxOf(element);
    if (id === ${JSON.stringify(styles ?? null)}) target = box;
    if (!id || id.length > ${ID_CHARS} || !isDrawn(box) || getComputedStyle(box).visibility !== "visible") continue;
    const rect = box.getClientRects().length ? box.getBoundingClientRect() : null;
    layers.push(rect ? [id, round(rect.x), round(rect.y), round(rect.width), round(rect.height)] : [id]);
  }
  if (!target) return { layers };
  const computed = getComputedStyle(target);
  const styles = {};
  for (const [property, plain] of Object.entries(${JSON.stringify(STYLES)})) {
    const value = computed.getPropertyValue(property);
    if (value && value !== plain && value !== "auto") styles[property] = value.slice(0, ${DESIGN_TOOL_LIMITS.valueChars});
  }
  if (computed.borderTopStyle !== "none") styles["border-top"] = computed.borderTop;
  return { layers, styles };
})()`;
}

/** Up to this side a frame is pictured at twice its size, as a layer is. */
const SMALL_FRAME = 640;

/** The part of the frame a picture shows, in whole pixels. */
function pictureArea({ width, height, picture }: DesignMeasureRequest, { layers }: DesignMeasurement) {
  if (picture!.layer === undefined) return { x: 0, y: 0, width, height };
  const [, x = 0, y = 0, across = 0, down = 0] = layers.find(([id]) => id === picture!.layer) ?? [];
  const left = Math.max(0, Math.floor(x)), top = Math.max(0, Math.floor(y));
  const right = Math.min(width, Math.ceil(x + across)), bottom = Math.min(height, Math.ceil(y + down));
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** Adds the picture a request asks for. `send` speaks to the debugger of the
 * page that was just measured, which goes away with that page. */
export async function drawDesignMeasurement(input: DesignMeasureRequest, measurement: DesignMeasurement,
  send: (method: "Emulation.setDefaultBackgroundColorOverride" | "Emulation.setDeviceMetricsOverride" | "Page.captureScreenshot", params: object) => Promise<unknown>): Promise<DesignMeasurement> {
  const area = input.picture && pictureArea(input, measurement);
  if (!area) return measurement;
  // A frame without a background is transparent, which a model sees as black.
  await send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 255, g: 255, b: 255, a: 1 } });
  const side = Math.max(area.width, area.height);
  // Twice the size of a layer or a small frame, so its details can be read.
  let scale = Math.min(input.picture!.layer === undefined && side > SMALL_FRAME ? 1 : 2, input.picture!.maxSize / side);
  for (;;) {
    // Less than one pixel across stalls the browser.
    const clip = { ...area, width: Math.max(area.width, 1 / scale), height: Math.max(area.height, 1 / scale), scale };
    // The page keeps its size, only the part that is painted changes.
    await send("Emulation.setDeviceMetricsOverride", { width: input.width, height: input.height, deviceScaleFactor: 1, mobile: false, viewport: clip });
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false, clip }) as { data: string };
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength <= DESIGN_CAPTURE_PNG_BYTES)
      return { ...measurement, picture: { data, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), scale } };
    // Photographs make large files. A smaller picture says more than none.
    if (side * scale < 128) throw new Error("This picture is too large.");
    scale /= 1.5;
  }
}
