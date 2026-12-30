import type { BrowserWindow, WebFrameMain } from "electron";
import { ELSEWHERE_FRAME } from "../../shared/browser-frame-name";
import { leadsToThisComputer } from "../../shared/loopback-url";
import { keepFramesAway } from "../elsewhere-frames";
import { emitEvent } from "./events";

interface Tabs {
  /** The name a tab's own frame was created with; null for any other frame. */
  name(frame: WebFrameMain): string | null;
  /** A preview that Zeros itself gave this tab. */
  allows(frameName: string, url: string): boolean;
  /** The tab's own frame stays where it is. Electron says nothing more of what was on its way there. */
  stays(frame: WebFrameMain, frameName: string): void;
}

/**
 * Keeps a tab whose workspace runs on another computer from showing this one: a page in it, a frame inside that page or a
 * redirect may not lead to localhost here. Has to listen before whatever follows a tab's navigations.
 */
export function keepElsewhereTabsAway(win: BrowserWindow, tabs: Tabs): void {
  const { webContents } = win;
  /** What to do when `frame` was kept from `url`. Null: it is no tab of a workspace elsewhere, or may show it. */
  const away = (frame: WebFrameMain, url: string) => {
    let top = frame;
    while (top.parent && top.parent !== webContents.mainFrame) top = top.parent;
    const name = tabs.name(top);
    if (!name?.startsWith(ELSEWHERE_FRAME) || tabs.allows(name, url)) return null;
    return () => {
      if (frame !== top) return;
      tabs.stays(top, name);
      // No address: which page led here is nobody's business but the tab's.
      emitEvent("browser-frame-elsewhere", { frameName: name });
    };
  };
  const stop = (event: { url: string; frame: WebFrameMain | null; preventDefault(): void }) => {
    const refused = event.frame && leadsToThisComputer(event.url) && away(event.frame, event.url);
    if (!refused) return;
    event.preventDefault();
    refused();
  };
  webContents.on("will-frame-navigate", stop);
  webContents.on("will-redirect", stop);
  keepFramesAway(webContents, away);
}
