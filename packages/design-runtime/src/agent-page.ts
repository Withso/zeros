import { DESIGN_CAPTURE_PNG_BYTES } from "@zeros/protocol/design-capture";
import { designMeasureScript, type DesignMeasurement, type DesignMeasureRequest } from "./agent-measure";

/** A frame's page in a browser host. Its own scripts are off, and it goes away
 * once it has been read. */
export interface DesignHostPage {
  evaluate(script: string): Promise<unknown>;
  debug(method: "Emulation.setDefaultBackgroundColorOverride" | "Emulation.setDeviceMetricsOverride" | "Page.captureScreenshot", params: object): Promise<unknown>;
}

/** Everything a request asks of a frame, from one load of its page. */
export async function readDesignPage(input: DesignMeasureRequest, page: DesignHostPage): Promise<DesignMeasurement> {
  const measurement = await page.evaluate(designMeasureScript(input.styles)) as DesignMeasurement;
  const area = input.picture && pictureArea(input, measurement);
  return area ? { ...measurement, picture: await takePicture(input, area, page) } : measurement;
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

async function takePicture({ width, height, picture }: DesignMeasureRequest, area: { x: number; y: number; width: number; height: number }, page: DesignHostPage): Promise<DesignMeasurement["picture"]> {
  // A frame without a background is transparent, which a model sees as black.
  await page.debug("Emulation.setDefaultBackgroundColorOverride", { color: { r: 255, g: 255, b: 255, a: 1 } });
  const side = Math.max(area.width, area.height);
  // Twice the size of a layer or a small frame, so its details can be read.
  let scale = Math.min(picture!.layer === undefined && side > SMALL_FRAME ? 1 : 2, picture!.maxSize / side);
  for (;;) {
    // Less than one pixel across stalls the browser.
    const clip = { ...area, width: Math.max(area.width, 1 / scale), height: Math.max(area.height, 1 / scale), scale };
    // The page keeps its size, only the part that is painted changes.
    await page.debug("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false, viewport: clip });
    const { data } = await page.debug("Page.captureScreenshot", { format: "png", fromSurface: true, captureBeyondViewport: false, clip }) as { data: string };
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength <= DESIGN_CAPTURE_PNG_BYTES) return { data, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), scale };
    // Photographs make large files. A smaller picture says more than none.
    if (side * scale < 128) throw new Error("This picture is too large.");
    scale /= 1.5;
  }
}
