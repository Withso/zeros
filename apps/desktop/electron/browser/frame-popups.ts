// Which Browser preview tab asked the main window for a new window (the tab
// shows "<site> tried to open a new window"). Nothing that reaches the
// window-open handler opens in the person's browser: the app opens its own
// links from the renderer (renderer/platform/external-links.ts).
//
// Electron's window-open handler names no frame. It gives the referrer, which
// a page in a frame sets to its own URL or origin, and which is empty for a
// page link with `rel="noreferrer"`, a `noreferrer` window.open, a page sent
// with Referrer-Policy: no-referrer, and the packaged app's file:// document.
// Chromium focuses a frame on the click or key press that follows a link or
// calls window.open, so a focused Browser frame owns an empty-referrer popup;
// one with no referrer and no focused Browser frame (a timer while the person
// is in the app) cannot be placed and is dropped.

export interface BrowserFrameOrigins {
  frameName: string;
  /** Every http(s) origin in the frame's subtree, its own page first. */
  origins: readonly string[];
}

export type FramePopupSource =
  /** The app's own document: dropped, the renderer opens app links. */
  | { source: "app" }
  | { source: "frame"; frameNames: string[] }
  /** A page that is in no Browser tab: dropped without a card. */
  | { source: "unknown-frame" };

function httpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function decideFramePopupSource(input: {
  referrerUrl: string;
  isAppDocumentUrl: (url: string) => boolean;
  /** The top-level Browser frame holding the focused frame, if any. */
  focusedFrameName: string | null;
  frames: readonly BrowserFrameOrigins[];
}): FramePopupSource {
  const { referrerUrl, focusedFrameName, frames } = input;
  if (!referrerUrl) {
    return focusedFrameName
      ? { source: "frame", frameNames: [focusedFrameName] }
      : { source: "unknown-frame" };
  }
  if (input.isAppDocumentUrl(referrerUrl)) return { source: "app" };
  // Any other referrer is a page, never the app.
  const origin = httpOrigin(referrerUrl);
  const showing = origin
    ? frames.filter((frame) => frame.origins.includes(origin)).map((frame) => frame.frameName)
    : [];
  if (focusedFrameName && showing.includes(focusedFrameName)) {
    return { source: "frame", frameNames: [focusedFrameName] };
  }
  if (showing.length > 0) return { source: "frame", frameNames: showing };
  if (focusedFrameName) return { source: "frame", frameNames: [focusedFrameName] };
  return { source: "unknown-frame" };
}
