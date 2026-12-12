import type { SelectedElement } from "./use-iframe-webview";

const SCREENSHOT_MAX = 2 * 1024 * 1024;
const RETAINED_MAX = 4 * 1024 * 1024;

function sameRect(a: SelectedElement["rect"], b: SelectedElement["rect"]): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** Carry thumbnails over to a new pick list: an element with the same selector
 * and rect keeps its screenshot, so an unchanged pick is never captured twice. */
export function reusePickerScreenshots(
  previous: readonly SelectedElement[],
  next: readonly Omit<SelectedElement, "screenshot">[],
): SelectedElement[] {
  return next.map((element) => {
    const same = previous.find(
      (prior) =>
        prior.screenshot &&
        prior.selector === element.selector &&
        sameRect(prior.rect, element.rect),
    );
    return same ? { ...element, screenshot: same.screenshot } : { ...element };
  });
}

/** Keep selection metadata immediate and bound optional thumbnails. Duplicate
 * rectangles share one capture; a retired page must start no more native work.
 * Elements that already carry a screenshot keep it, and an element the page
 * no longer has is never captured: its rect is where it used to be. */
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
    if (element.screenshot || element.missing) {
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
