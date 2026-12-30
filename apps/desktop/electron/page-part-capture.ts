// A picture of one part of a Browser page, for a picked element or a drawn region: how often one page may have it taken, how
// large it may be, and what happens when the page doesn't answer. Which part that is, the caller has clamped to the page.
import { screen, type NativeImage } from "electron";
import { CAPTURE_ABANDONED_MAX, CapturePageTimeoutError, captureWithin } from "./capture-page-timeout";
import { CAPTURE_FIT_PIXELS_MAX, captureFitScale, captureFitSize, type CaptureRect } from "./iframe-picker-policy";

const CAPTURE_OUTPUT_BYTES_MAX = 2 * 1024 * 1024;
export interface CaptureBudget { busy: boolean; windowStart: number; captures: number; pixels: number; abandoned: number }
const captureBudgets = new WeakMap<object, CaptureBudget>();

export type CapturedPart = { ok: true; dataUrl: string } | { ok: false; error: string };

/** One at a time, and only so many a second, for each `page`. */
export async function withCaptureBudget(page: object, take: (budget: CaptureBudget) => Promise<CapturedPart>): Promise<CapturedPart> {
  let budget = captureBudgets.get(page);
  const now = performance.now();
  if (!budget) { budget = { busy: false, windowStart: now, captures: 0, pixels: 0, abandoned: 0 }; captureBudgets.set(page, budget); }
  if (budget.busy) return { ok: false, error: "capture already in progress" };
  if (budget.abandoned >= CAPTURE_ABANDONED_MAX) return { ok: false, error: "capture unavailable" };
  if (now - budget.windowStart >= 1000) { budget.windowStart = now; budget.captures = 0; budget.pixels = 0; }
  if (budget.captures >= 8) return { ok: false, error: "capture budget exceeded" };
  budget.busy = true;
  budget.captures++;
  try { return await take(budget); }
  finally { budget.busy = false; }
}

/** A picture of a part, small enough to be sent. */
export function packPart(img: NativeImage, fit: boolean): CapturedPart {
  if (!fit) {
    const dataUrl = img.toDataURL();
    if (dataUrl.length > CAPTURE_OUTPUT_BYTES_MAX) return { ok: false, error: "capture output budget exceeded" };
    return { ok: true, dataUrl };
  }
  // A region: scaled to the output budget, then JPEG and smaller steps
  // when a busy page's PNG is still too large.
  const size = img.getSize();
  let { width, height } = captureFitSize(size);
  if (width < size.width) img = img.resize({ width, height, quality: "good" });
  let dataUrl = img.toDataURL();
  for (let step = 0; dataUrl.length > CAPTURE_OUTPUT_BYTES_MAX && step < 4; step += 1) {
    if (step > 0) {
      width = Math.max(1, Math.floor(width * 0.75));
      height = Math.max(1, Math.floor(height * 0.75));
      img = img.resize({ width, height, quality: "good" });
    }
    dataUrl = `data:image/jpeg;base64,${img.toJPEG(85).toString("base64")}`;
  }
  if (dataUrl.length > CAPTURE_OUTPUT_BYTES_MAX) return { ok: false, error: "capture output budget exceeded" };
  return { ok: true, dataUrl };
}

/** `region` is in the points of the window or view it is taken of. `fit`: a region is made smaller until it may be sent; an element isn't taken at all when it is too large. */
export async function capturePart(
  { region, fit, take }: { region: CaptureRect; fit: boolean; take: (region: CaptureRect) => Promise<NativeImage> },
  budget: CaptureBudget,
): Promise<CapturedPart> {
  const scale = Math.max(1, ...(screen?.getAllDisplays() ?? []).map(display => display.scaleFactor));
  const pixels = Math.ceil(region.width * scale) * Math.ceil(region.height * scale);
  const fitScale = captureFitScale(pixels, fit);
  if (fitScale === null || budget.pixels + pixels > CAPTURE_FIT_PIXELS_MAX)
    return { ok: false, error: "capture pixel budget exceeded" };
  budget.pixels += pixels;
  const capture = take(region);
  try {
    return packPart(await captureWithin(capture), fit);
  } catch (err) {
    if (err instanceof CapturePageTimeoutError) {
      budget.abandoned += 1;
      const settle = () => { budget.abandoned -= 1; };
      capture.then(settle, settle);
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
