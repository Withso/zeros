// Who asked the main window for a new window: the app's own UI (its links
// open in the person's browser) or a page in a Browser preview frame (the tab
// shows "<site> tried to open a new window" instead).
//
// Electron's window-open handler names no frame. It gives the referrer, which
// a page in a frame sets to its own URL or origin, and which is empty for the
// app's links (`noreferrer`, or the packaged file:// document) and for a page
// link with `rel="noreferrer"`. Chromium focuses a frame on the click or key
// press that follows a link or calls window.open, so the focused frame tells
// those empty-referrer cases apart.

export interface BrowserFrameOrigins {
  frameName: string;
  /** Every http(s) origin in the frame's subtree, its own page first. */
  origins: readonly string[];
}

export type FramePopupSource =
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
      : { source: "app" };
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
