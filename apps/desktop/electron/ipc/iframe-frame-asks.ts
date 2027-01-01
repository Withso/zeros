// Camera, microphone, location and notification asks, popups and crashes of
// Browser preview frames in the main window. Agent tabs have their own pages
// and handlers (browser/service.ts); the app's own document never reaches
// these paths (main.ts decides it first).
//   browser-frame-permission { id, origin, kinds, frameNames }   ask card
//   browser-frame-permission-settled { id }
//   browser-frame-permission-blocked { origin, kinds, reason, frameNames }
//   browser-frame-popup { frameNames, url }
//   browser-frame-crashed { frameName }
//   browser:frame-permission-answer { id, allow, kinds } → boolean

import { onWindowClosed } from "../window-closed";
import {
  systemPreferences,
  webFrameMain,
  type BrowserWindow,
  type HandlerDetails,
  type IpcMainInvokeEvent,
  type WebFrameMain,
} from "electron";

import { emitEvent } from "./events";
import { browserTabFrameName } from "./iframe-picker";
import { setCommand } from "./router";
import { isOwnedMainRendererFrame } from "../preview-frame-ipc-authority";
import { FrameCrashWatch, type ObservedBrowserFrame } from "../browser/frame-crashes";
import {
  FramePermissionAsks,
  classifyFramePermission,
  frameSitePermissions,
  type FrameMediaKind,
  type FrameMediaSystemAccess,
} from "../browser/frame-permissions";
import { decideFramePopupSource, type BrowserFrameOrigins } from "../browser/frame-popups";
import { NoticeThrottle, httpOrigin, popupNoticeUrl } from "../browser/page-notices";

const CRASH_POLL_MS = 2_000;

export interface FramePermissionDetails {
  isMainFrame?: boolean;
  requestingUrl?: string;
  mediaTypes?: unknown;
  securityOrigin?: string;
  mediaType?: string;
}

export interface IframeFrameAsks {
  /** Takes the request when it is a Browser preview frame's; false leaves
   * the caller to deny it. */
  request(
    permission: string,
    details: FramePermissionDetails,
    callback: (granted: boolean) => void,
  ): boolean;
  check(permission: string, requestingOrigin: string, details: FramePermissionDetails): boolean;
  /** Shows a preview page's popup as its tab's card, or drops it. Never
   * opens anything: the caller denies every window. */
  popup(details: Pick<HandlerDetails, "url" | "referrer">): void;
}

export function macMediaAccess(): FrameMediaSystemAccess | null {
  if (process.platform !== "darwin") return null;
  return {
    status(kind) {
      const status = systemPreferences.getMediaAccessStatus(kind);
      if (status === "granted") return "granted";
      if (status === "not-determined") return "not-determined";
      return "denied";
    },
    ask: (kind) => systemPreferences.askForMediaAccess(kind),
  };
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    // A frame disposed mid-read (navigation, tab closed) is simply gone.
    return fallback;
  }
}

export function attachIframeFrameAsks(
  win: BrowserWindow,
  isAppDocumentUrl: (url: string) => boolean,
): IframeFrameAsks {
  const contents = win.webContents;

  const browserFrames = (): Array<{ frame: WebFrameMain; frameName: string }> =>
    safely(() => {
      const mainFrame = contents.mainFrame;
      const found: Array<{ frame: WebFrameMain; frameName: string }> = [];
      for (const frame of mainFrame.frames) {
        const frameName = safely(() => browserTabFrameName(frame, mainFrame), null);
        if (frameName) found.push({ frame, frameName });
      }
      return found;
    }, []);

  const frameOrigins = (): BrowserFrameOrigins[] =>
    browserFrames().map(({ frame, frameName }) => ({
      frameName,
      origins: safely(() => {
        const origins = new Set<string>();
        for (const child of frame.framesInSubtree) {
          const origin = httpOrigin(child.origin);
          if (origin) origins.add(origin);
        }
        return [...origins];
      }, []),
    }));

  const framesShowing = (origin: string): string[] =>
    frameOrigins()
      .filter((frame) => frame.origins.includes(origin))
      .map((frame) => frame.frameName);

  const asks = new FramePermissionAsks({
    sites: frameSitePermissions,
    system: macMediaAccess(),
    onAsk: (event) => emitEvent("browser-frame-permission", event),
    onSettled: (id) => emitEvent("browser-frame-permission-settled", { id }),
    onBlocked: (event) => emitEvent("browser-frame-permission-blocked", event),
  });

  const crashes = new FrameCrashWatch();
  let poll: ReturnType<typeof setInterval> | null = null;
  const stopPolling = () => {
    if (poll) clearInterval(poll);
    poll = null;
  };
  // Every child of the main frame, including Browser frames whose renderer
  // process died (frame-crashes.ts): those only keep their frame tree id.
  const observeFrames = (): ObservedBrowserFrame[] =>
    safely(() => {
      const mainFrame = contents.mainFrame;
      return mainFrame.frames.flatMap((frame): ObservedBrowserFrame[] =>
        safely((): ObservedBrowserFrame[] => {
          const id = frame.frameTreeNodeId;
          if (safely(() => frame.isDestroyed(), true)) return [{ id, frameName: null, state: "gone" }];
          const frameName = browserTabFrameName(frame, mainFrame);
          if (!frameName) return [];
          return [{ id, frameName, state: httpOrigin(frame.url) ? "web" : "other" }];
        }, []),
      );
    }, []);
  const tick = () => {
    if (win.isDestroyed()) {
      stopPolling();
      return;
    }
    for (const frameName of crashes.observe(observeFrames())) {
      emitEvent("browser-frame-crashed", { frameName });
    }
    if (asks.pendingCount > 0) asks.framesChanged(framesShowing);
    // A crashed frame that is still in its tab keeps the poll going until it
    // is reported, reloaded or closed.
    if (crashes.size === 0 && asks.pendingCount === 0) stopPolling();
  };
  const startPolling = () => {
    if (poll || win.isDestroyed()) return;
    poll = setInterval(tick, CRASH_POLL_MS);
    poll.unref?.();
  };

  contents.on(
    "did-frame-navigate",
    (_event, url, _code, _status, isMainFrame, frameProcessId, frameRoutingId) => {
      if (isMainFrame) return;
      const origin = httpOrigin(url);
      if (origin) asks.pageLoaded(origin);
      const frame = safely(() => webFrameMain.fromId(frameProcessId, frameRoutingId), undefined);
      const frameName = frame
        ? safely(() => browserTabFrameName(frame, contents.mainFrame), null)
        : null;
      if (frame && frameName) {
        crashes.committed(frame.frameTreeNodeId, frameName, origin !== null);
      }
      if (asks.pendingCount > 0) asks.framesChanged(framesShowing);
      startPolling();
    },
  );

  const trusted = (event: IpcMainInvokeEvent) =>
    isOwnedMainRendererFrame({
      windowDestroyed: win.isDestroyed(),
      senderWebContents: event.sender,
      ownerWebContents: contents,
      senderFrame: event.senderFrame,
      ownerMainFrame: contents.mainFrame,
    });
  setCommand("browser:frame-permission-answer", (args, event) => {
    if (!trusted(event)) return false;
    return asks.answer(args.id, args.allow, args.kinds);
  });

  const popups = new NoticeThrottle();
  const popupDrops = new NoticeThrottle();
  onWindowClosed(win, () => {
    stopPolling();
    asks.dispose();
  });

  return {
    request(permission, details, callback) {
      if (details.isMainFrame !== false || !details.requestingUrl) return false;
      if (isAppDocumentUrl(details.requestingUrl)) return false;
      const origin = httpOrigin(details.requestingUrl);
      const classified = classifyFramePermission(permission, details.mediaTypes);
      if (!origin || !classified) return false;
      if (
        classified.kind === "media" &&
        details.securityOrigin !== undefined &&
        httpOrigin(details.securityOrigin) !== origin
      ) {
        return false;
      }
      const frameNames = framesShowing(origin);
      if (frameNames.length === 0) return false;
      startPolling();
      if (classified.kind === "blocked") {
        callback(false);
        asks.blocked({ origin, kinds: [classified.blocked], reason: "page", frameNames });
        return true;
      }
      asks.request({ origin, kinds: classified.kinds, frameNames, callback });
      return true;
    },

    check(permission, requestingOrigin, details) {
      if (permission !== "media" || details.isMainFrame !== false) return false;
      const origin = httpOrigin(details.securityOrigin ?? requestingOrigin);
      if (!origin) return false;
      if (details.requestingUrl !== undefined && httpOrigin(details.requestingUrl) !== origin) {
        return false;
      }
      const kind: FrameMediaKind | null =
        details.mediaType === "video" ? "camera" : details.mediaType === "audio" ? "microphone" : null;
      if (!kind || !asks.allows(origin, kind)) return false;
      return framesShowing(origin).length > 0;
    },

    popup(details) {
      const focusedFrameName = safely(() => {
        const mainFrame = contents.mainFrame;
        let frame = contents.focusedFrame;
        while (frame?.parent && frame.parent !== mainFrame) frame = frame.parent;
        return frame ? browserTabFrameName(frame, mainFrame) : null;
      }, null);
      const decision = decideFramePopupSource({
        referrerUrl: details.referrer?.url ?? "",
        isAppDocumentUrl,
        focusedFrameName,
        frames: frameOrigins(),
      });
      if (decision.source !== "frame") {
        // The app's links never get here (renderer/platform/external-links.ts),
        // and a page popup no tab owns has no card to show.
        if (popupDrops.take()) {
          console.warn(
            decision.source === "app"
              ? "[Zeros] dropped a window.open from the app document; open app links with shellOpenUrl"
              : "[Zeros] dropped a popup no Browser tab owns",
          );
        }
        return;
      }
      // Only http(s) addresses become a card; javascript:, data:, file: and
      // app schemes from a page are dropped.
      const url = popupNoticeUrl(details.url);
      if (url && popups.take()) {
        emitEvent("browser-frame-popup", { frameNames: decision.frameNames, url });
      }
    },
  };
}
