// Reports the network error behind a Browser tab iframe's failed load, so the
// renderer can show its own state in place of Chromium's error page.

import { onWindowClosed } from "../window-closed";
import { webFrameMain, type BrowserWindow, type WebFrameMain } from "electron";
import { emitEvent } from "./events";
import { isBrowserFrameName } from "../iframe-picker-policy";

// Chromium's ERR_ABORTED: a cancelled navigation, not a failure to show.
const NET_ERROR_ABORTED = -3;
const MAX_PINNED_FRAMES = 512;

export interface BrowserFrameLoadFailure {
  frameName: string;
  url: string;
  errorCode: number;
}

/** `window.name` is page-mutable, so a frame keeps the name React gave its
 * iframe element when Chromium created it. */
export class BrowserFrameNamePins {
  private readonly names = new Map<number, string>();

  pin(frameTreeNodeId: number, name: string): void {
    if (this.names.has(frameTreeNodeId) || !isBrowserFrameName(name)) return;
    this.names.set(frameTreeNodeId, name);
    while (this.names.size > MAX_PINNED_FRAMES) {
      const oldest = this.names.keys().next().value as number | undefined;
      if (oldest === undefined) break;
      this.names.delete(oldest);
    }
  }

  name(frameTreeNodeId: number): string | null {
    return this.names.get(frameTreeNodeId) ?? null;
  }

  clear(): void {
    this.names.clear();
  }
}

/** The renderer-facing failure, or null for anything that is not a failed
 * load of a pinned Browser tab frame's own http(s) document. */
export function browserFrameLoadFailure(input: {
  frameName: string | null;
  errorCode: number;
  validatedUrl: string;
}): BrowserFrameLoadFailure | null {
  if (
    !input.frameName ||
    !Number.isInteger(input.errorCode) ||
    input.errorCode >= 0 ||
    input.errorCode === NET_ERROR_ABORTED
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(input.validatedUrl);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // Never send HTTP basic-auth credentials through renderer state.
  url.username = "";
  url.password = "";
  return { frameName: input.frameName, url: url.href, errorCode: input.errorCode };
}

function isTopLevelChildFrame(
  frame: WebFrameMain,
  mainFrame: WebFrameMain,
): boolean {
  return frame !== mainFrame && frame.parent === mainFrame;
}

/** Attach before the picker's navigation listeners (registration order is
 * Electron's dispatch order): the renderer then hears the failure before the
 * failed navigation's terminal URL event. For an error page Electron emits
 * did-fail-provisional-load first, then did-fail-load, and the picker reports
 * its terminal URL on the first of them, so both are heard here. A repeated
 * report of the same failure changes nothing in the renderer. */
export function attachIframeLoadFailureReporter(win: BrowserWindow): void {
  const pins = new BrowserFrameNamePins();
  win.webContents.on("frame-created", (_event, details) => {
    const frame = details.frame;
    if (!frame || !isTopLevelChildFrame(frame, win.webContents.mainFrame)) {
      return;
    }
    pins.pin(frame.frameTreeNodeId, frame.name);
  });
  const report = (
    _event: unknown,
    errorCode: number,
    _errorDescription: string,
    validatedUrl: string,
    isMainFrame: boolean,
    frameProcessId: number,
    frameRoutingId: number,
  ) => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(frameProcessId, frameRoutingId);
    if (!frame || !isTopLevelChildFrame(frame, win.webContents.mainFrame)) {
      return;
    }
    const failure = browserFrameLoadFailure({
      frameName: pins.name(frame.frameTreeNodeId),
      errorCode,
      validatedUrl,
    });
    if (failure) emitEvent("browser-frame-load-failed", failure);
  };
  win.webContents.on("did-fail-provisional-load", report);
  win.webContents.on("did-fail-load", report);
  onWindowClosed(win, () => pins.clear());
}
