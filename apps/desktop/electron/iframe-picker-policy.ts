// ──────────────────────────────────────────────────────────
// Design Mode picker policy for ordinary Browser iframes
// ──────────────────────────────────────────────────────────
//
// The picker runs in the visited page's main world (WebFrameMain exposes no
// isolated-world API), so any value that later reaches main through the
// renderer may have been forged by that page. These helpers keep the main-side
// decisions pure and testable: which frames receive the picker, and how a
// renderer-requested element screenshot is bounded to the requesting iframe.

import { htmlFrameKind } from "../shared/html-frame-name";

export const BROWSER_FRAME_NAME_PREFIX = "zeros-browser-";
export const BROWSER_FRAME_NAME_MAX = 320;

/** Upper bound for any coordinate main accepts from the renderer. Far beyond
 *  any real display, small enough to keep arithmetic exact. */
const MAX_COORDINATE = 1_000_000;

export function isBrowserFrameName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(BROWSER_FRAME_NAME_PREFIX) &&
    value.length > BROWSER_FRAME_NAME_PREFIX.length &&
    value.length <= BROWSER_FRAME_NAME_MAX
  );
}

/** Design Mode is available on every ordinary web page shown in a Browser
 *  frame. Error pages, about:, data:, blob:, file:, devtools and extension
 *  schemes never receive the picker. */
export function pickerAllowedForUrl(url: string): boolean {
  if (typeof url !== "string" || url.length > 32_768) return false;
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FrameBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function isBoundedNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= MAX_COORDINATE
  );
}

/** Device pixels one capture may hold. */
export const CAPTURE_OUTPUT_PIXELS_MAX = 4_000_000;
/** Device pixels a region capture (`fit`) may read before it is scaled down
 *  to CAPTURE_OUTPUT_PIXELS_MAX: a whole viewport on a high-density screen. */
export const CAPTURE_FIT_PIXELS_MAX = 16_000_000;

/** How much a capture of `pixels` device pixels is scaled to fit the output
 *  budget: 1 when it already fits, null when it may not be taken at all.
 *  Element thumbnails never scale; a region (`fit`) scales down to fit. */
export function captureFitScale(pixels: number, fit: boolean): number | null {
  if (!Number.isSafeInteger(pixels) || pixels <= 0) return null;
  if (pixels <= CAPTURE_OUTPUT_PIXELS_MAX) return 1;
  if (!fit || pixels > CAPTURE_FIT_PIXELS_MAX) return null;
  return Math.sqrt(CAPTURE_OUTPUT_PIXELS_MAX / pixels);
}

/** The size a region screenshot of `size` device px is sent at: its own
 *  pixels decide, not the estimate taken before it (which assumes the
 *  densest screen), so a region on a standard screen is not shrunk twice. */
export function captureFitSize(size: { width: number; height: number }): {
  width: number;
  height: number;
} {
  const pixels = size.width * size.height;
  const scale = pixels > CAPTURE_OUTPUT_PIXELS_MAX ? Math.sqrt(CAPTURE_OUTPUT_PIXELS_MAX / pixels) : 1;
  return {
    width: Math.max(1, Math.floor(size.width * scale)),
    height: Math.max(1, Math.floor(size.height * scale)),
  };
}

export function parseCaptureRegionArgs(
  args: unknown,
): { frameName: string; rect: CaptureRect; fit?: true } | null {
  if (!args || typeof args !== "object") return null;
  const raw = args as Record<string, unknown>;
  const { frameName, x, y, width, height } = raw;
  if (typeof frameName !== "string" || !(isBrowserFrameName(frameName) || htmlFrameKind(frameName))) return null;
  if (
    !isBoundedNumber(x) ||
    !isBoundedNumber(y) ||
    !isBoundedNumber(width) ||
    !isBoundedNumber(height) ||
    x < 0 ||
    y < 0 ||
    width <= 0 ||
    height <= 0
  )
    return null;
  return {
    frameName,
    rect: { x, y, width, height },
    ...(raw.fit === true ? { fit: true as const } : {}),
  };
}

export function parseFrameBounds(value: unknown): FrameBounds | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const { left, top, right, bottom } = raw;
  if (
    !isBoundedNumber(left) ||
    !isBoundedNumber(top) ||
    !isBoundedNumber(right) ||
    !isBoundedNumber(bottom) ||
    right <= left ||
    bottom <= top
  )
    return null;
  return { left, top, right, bottom };
}

/** Intersect a requested capture with the requesting iframe and the window
 *  content area. `rect` and `frame` are in the page's CSS pixels, `content` and
 *  the result in the window's: the app's `zoom` lies between them. Edges round
 *  inward so the result never includes a pixel of app UI outside the iframe. */
export function clampCaptureRegion(
  rect: CaptureRect,
  frame: FrameBounds,
  content: { width: number; height: number },
  zoom = 1,
): CaptureRect | null {
  // Whole pixels stay whole although `1.1 * 200` isn't.
  const inward = (from: number, to: number) => [Math.max(0, Math.ceil(from - 0.01)), Math.floor(to + 0.01)] as const;
  const [left, right] = inward(
    Math.max(rect.x, frame.left, 0) * zoom,
    Math.min(Math.min(rect.x + rect.width, frame.right) * zoom, content.width),
  );
  const [top, bottom] = inward(
    Math.max(rect.y, frame.top, 0) * zoom,
    Math.min(Math.min(rect.y + rect.height, frame.bottom) * zoom, content.height),
  );
  if (right - left <= 0 || bottom - top <= 0) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Script evaluated in the trusted app renderer (never in a visited page) to
 *  read the requesting iframe's on-screen bounds. A hidden, inert (inactive
 *  tab) or ambiguous frame yields null, so capture fails closed. */
export function browserFrameBoundsScript(frameName: string): string {
  return `(() => {
  const name = ${JSON.stringify(frameName)};
  const matches = Array.prototype.filter.call(
    document.getElementsByTagName("iframe"),
    (frame) => frame.getAttribute("name") === name,
  );
  if (matches.length !== 1) return null;
  const frame = matches[0];
  if (!frame.isConnected || frame.closest("[inert]")) return null;
  if (
    typeof frame.checkVisibility === "function" &&
    !frame.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  )
    return null;
  const r = frame.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
})()`;
}
