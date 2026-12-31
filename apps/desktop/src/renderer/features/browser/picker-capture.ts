import { maybeSameMark } from "./annotate-model";
import type { SelectedElement } from "./use-iframe-webview";

const SCREENSHOT_MAX = 2 * 1024 * 1024;
const RETAINED_MAX = 4 * 1024 * 1024;

function sameRect(a: SelectedElement["rect"], b: SelectedElement["rect"]): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Carry thumbnails over to a new pick list: an element with the same selector
 * and rect keeps its screenshot, so an unchanged pick is never captured twice.
 * Once the page has looked for the parts, an element goes by its words, and
 * keeps the screenshot only if a single earlier one can have been it. */
export function reusePickerScreenshots(
  previous: readonly SelectedElement[],
  next: readonly Omit<SelectedElement, "screenshot">[],
  /** The page says where the same parts stand now. */
  found = false,
): SelectedElement[] {
  return next.map((element) => {
    const same = previous.filter((prior) =>
      maybeSameMark(prior, element) && (found && element.text
        ? samePart(prior, element)
        : prior.selector === element.selector && sameRect(prior.rect, element.rect)),
    );
    return same.length === 1 && same[0].screenshot ? { ...element, screenshot: same[0].screenshot } : { ...element };
  });
}

function samePart(a: SelectedElement, b: Omit<SelectedElement, "screenshot">): boolean {
  return (
    a.text === b.text && a.tag === b.tag && a.colorIndex === b.colorIndex &&
    a.rect.width === b.rect.width && a.rect.height === b.rect.height
  );
}

/** Keep selection metadata immediate and bound optional thumbnails. Duplicate
 * rectangles share one capture; a retired page must start no more native work.
 * Elements that already carry a screenshot keep it, and an element the page
 * no longer has, or that is on another one, is never captured: its rect is
 * where it used to be. */
export async function capturePickerSelection(
  elements: readonly SelectedElement[],
  capture: (rect: SelectedElement["rect"]) => Promise<string | undefined>,
  current: () => boolean,
): Promise<SelectedElement[]> {
  const images = new Map<string, string | undefined>();
  const result: SelectedElement[] = [];
  let attempts = 0, pixels = 0, retainedBytes = 0;
  for (const element of elements) {
    if (!current()) return [];
    if (element.screenshot || element.missing || element.unchecked) {
      const kept =
        element.screenshot && retainedBytes + element.screenshot.length <= RETAINED_MAX
          ? element.screenshot
          : undefined;
      if (kept) retainedBytes += kept.length;
      result.push({ ...element, screenshot: kept });
      continue;
    }
    const { x, y, width, height } = element.rect;
    const key = `${x},${y},${width},${height}`;
    if (!images.has(key) && attempts < 8 && pixels + width * height <= 4_000_000 && retainedBytes < RETAINED_MAX) {
      attempts++;
      pixels += width * height;
      const image = await capture(element.rect);
      if (!current()) return [];
      const withinLimit = typeof image === "string" && image.length <= SCREENSHOT_MAX && retainedBytes + image.length <= RETAINED_MAX;
      images.set(key, withinLimit ? image : undefined);
    }
    const image = images.get(key);
    const screenshot = image && retainedBytes + image.length <= RETAINED_MAX ? image : undefined;
    if (screenshot) retainedBytes += screenshot.length;
    result.push({ ...element, screenshot });
  }
  return result;
}

/** What main answers a capture with: a picture, or why there is none. */
export interface FrameCaptureShot<Box> {
  dataUrl?: string;
  box?: Box;
  error?: string;
}

/** Main's refusals that pass once its one capture in flight, or its budget
 * for the second, is through (electron/ipc/iframe-picker.ts). */
const RETRYABLE_CAPTURE_ERRORS: ReadonlySet<string> = new Set([
  "capture already in progress",
  "capture budget exceeded",
  "capture pixel budget exceeded",
  "capture covered",
]);
export const REGION_CAPTURE_RETRIES = 2;
export const REGION_CAPTURE_RETRY_MS = 350;
/** A capture that never answers gives up, so the layer that steps aside for
 * it comes back: main's frame lookup alone may take 5 s. */
export const REGION_CAPTURE_TIMEOUT_MS = 7_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One region screenshot: a busy or over-budget refusal is tried again a
 * little later (a region retaken right after another would otherwise lose
 * its picture), and a capture that never answers ends as none. */
export async function captureRegionShot<Box>(
  shoot: () => Promise<FrameCaptureShot<Box>>,
  current: () => boolean,
  wait: (ms: number) => Promise<void> = delay,
): Promise<FrameCaptureShot<Box>> {
  for (let attempt = 0; ; attempt += 1) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const shot = await Promise.race([
      shoot(),
      new Promise<FrameCaptureShot<Box>>((resolve) => {
        timer = setTimeout(() => resolve({ error: "capture timed out" }), REGION_CAPTURE_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    if (
      shot.dataUrl ||
      attempt >= REGION_CAPTURE_RETRIES ||
      !shot.error ||
      !RETRYABLE_CAPTURE_ERRORS.has(shot.error)
    )
      return shot;
    await wait(REGION_CAPTURE_RETRY_MS);
    if (!current()) return shot;
  }
}
