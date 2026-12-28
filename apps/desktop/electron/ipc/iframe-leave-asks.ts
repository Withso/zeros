// "Leave this page?" for the pages people see in Browser tabs: frames of the
// main window. The deciding part is browser/frame-leave-asks.ts. An agent's
// own page is another web contents and never gets here.
//   browser-frame-leave { frameName, action, url?, fromPage? }   ask card
//   browser-frame-leave-settled { frameName }

import { randomUUID } from "node:crypto";
import { webFrameMain, type BrowserWindow, type WebFrameMain } from "electron";

import { onWindowClosed } from "../window-closed";
import {
  FrameLeaveAsks,
  frameLeaveWatchScript,
  parseFrameLeaveReport,
  type FrameLeaveAction,
} from "../browser/frame-leave-asks";
import { emitEvent } from "./events";

/** A page that keeps saying it was held must not keep main busy. */
const WATCH_AGAIN_MS = 250;

export interface IframeLeaveAsks {
  /** Runs a toolbar action the page may hold back. */
  run(
    frameName: string,
    action: Exclude<FrameLeaveAction, "close" | "form">,
    url: string | undefined,
    control: () => Promise<boolean>,
  ): Promise<boolean>;
  /** Runs it past the page's question. False when the page still stays, even
   * one that no longer answers. */
  leave(frameName: string, control: () => Promise<boolean>): Promise<boolean>;
  /** Sends the form the page held back, once. */
  leaveWithForm(frame: WebFrameMain, frameName: string): Promise<boolean>;
  /** True when the page holds on to its tab, which then shows the card. */
  close(frame: WebFrameMain, frameName: string): Promise<boolean>;
  stopped(frameName: string): void;
}

export function attachIframeLeaveAsks(
  win: BrowserWindow,
  tabs: {
    /** The live page of a tab. */
    frame(frameName: string): WebFrameMain | null;
    /** The tab whose own page this is; null for anything inside a page. */
    name(frame: WebFrameMain): string | null;
    /** A web page, not an error page or a blank one. */
    isWebPage(frame: WebFrameMain): boolean;
    /** Says again what the tab shows: the held action changed its address. */
    restore(frame: WebFrameMain): void;
  },
): IframeLeaveAsks {
  const asks = new FrameLeaveAsks({
    present: (frameName) => tabs.frame(frameName) !== null,
    ping: async (frameName) => {
      const frame = tabs.frame(frameName);
      if (!frame) return false;
      await frame.executeJavaScript("1", false);
      return true;
    },
    onAsk: (frameName, ask) => {
      emitEvent("browser-frame-leave", { frameName, ...ask });
      const frame = ask.fromPage ? null : tabs.frame(frameName);
      if (frame) tabs.restore(frame);
    },
    onSettled: (frameName) => emitEvent("browser-frame-leave-settled", { frameName }),
  });

  const documents = new Map<string, object>();
  const watch = async (frame: WebFrameMain, frameName: string) => {
    const document = {};
    documents.set(frameName, document);
    while (documents.get(frameName) === document) {
      const again = `zeros-${randomUUID()}`;
      // The page answers only after holding a navigation back, so this waits
      // as long as the page lives; a page that is gone rejects or never
      // answers, and nothing else holds on to it.
      const report = parseFrameLeaveReport(
        await frame.executeJavaScript(frameLeaveWatchScript(again), false).catch(() => null),
      );
      if (!report || documents.get(frameName) !== document) break;
      asks.reported(frameName, report, again);
      await new Promise((resolve) => setTimeout(resolve, WATCH_AGAIN_MS));
    }
    if (documents.get(frameName) === document) documents.delete(frameName);
  };

  const tabOf = (frame: WebFrameMain | null | undefined) => {
    try {
      return frame ? tabs.name(frame) : null;
    } catch {
      // A frame disposed mid-read (navigation, tab closed) is simply gone.
      return null;
    }
  };
  const contents = win.webContents;
  contents.on("will-prevent-unload", (event) => {
    // A closing window has already let every page go (main-window-lifecycle.ts).
    if (!event.defaultPrevented && asks.asked()) event.preventDefault();
  });
  contents.on("did-start-navigation", (details) => {
    const frameName = tabOf(details.frame);
    if (!frameName) return;
    if (details.isSameDocument) asks.movedInPage(frameName);
    else asks.navigationStarted(frameName);
  });
  // As the new page starts, before it can replace what the listener uses.
  contents.on("did-frame-navigate", (_event, _url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    const frame = webFrameMain.fromId(processId, routingId);
    const frameName = tabOf(frame);
    if (!frame || !frameName) return;
    documents.delete(frameName);
    if (tabs.isWebPage(frame)) void watch(frame, frameName);
  });
  onWindowClosed(win, () => {
    documents.clear();
    asks.dispose();
  });

  const leave: IframeLeaveAsks["leave"] = (frameName, control) => {
    const left = asks.leaving(frameName);
    return Promise.race([left, control().then((ran) => ran && left)]);
  };
  return {
    run(frameName, action, url, control) {
      asks.started(frameName, { action, ...(url ? { url } : {}) });
      return control();
    },
    leave,
    async leaveWithForm(frame, frameName) {
      const again = asks.takeForm(frameName);
      if (!again) return false;
      return leave(frameName, () =>
        frame
          .executeJavaScript(`window.dispatchEvent(new Event(${JSON.stringify(again)}))`, false)
          .then(() => true, () => false),
      );
    },
    async close(frame, frameName) {
      const mayClose = asks.closing(frameName);
      // Taking the frame away never asks its page; going to a blank one does.
      void frame.executeJavaScript('location.replace("about:blank")', false).catch(() => undefined);
      return !(await mayClose);
    },
    stopped: (frameName) => asks.movedInPage(frameName),
  };
}
