// A page of a workspace on another computer may not be this Mac's, whatever name it goes by. What its address says is
// checked before it is asked for (ipc/iframe-elsewhere.ts, browser-preview-window.ts); here it is what really answered.
import { webFrameMain, type OnHeadersReceivedListenerDetails, type WebContents, type WebFrameMain } from "electron";
import { leadsHere } from "./this-computer";

/** Null: this frame may show pages of this Mac. Otherwise what to do once one was kept away from it. */
type Away = (frame: WebFrameMain, url: string) => (() => void) | null;

const windows = new Map<number, { contents: WebContents; away: Away; judged: Map<number, string> }>();

export function keepFramesAway(contents: WebContents, away: Away): void {
  const { id } = contents, judged = new Map<number, string>();
  windows.set(id, { contents, away, judged });
  contents.on("destroyed", () => windows.delete(id));
  contents.on("did-frame-navigate", (_event, url, _code, _status, _main, process, routing) => {
    const frame = webFrameMain.fromId(process, routing);
    if (!frame || !/^https?:/i.test(url)) return;
    const seen = judged.get(frame.frameTreeNodeId), refused = away(frame, url);
    judged.delete(frame.frameTreeNodeId);
    // What a service worker answers makes no request, so nobody saw where it came from.
    if (refused && seen !== url.split("#")[0]) void empty(contents, frame, url, refused);
  });
}

async function empty(contents: WebContents, frame: WebFrameMain, url: string, refused: () => void): Promise<void> {
  if (!await leadsHere(contents.session, url)) return;
  try {
    if (frame.isDestroyed() || new URL(frame.url).origin !== new URL(url).origin) return;
    void (frame.parent ? frame.executeJavaScript("location.replace('about:blank')") : contents.loadURL("about:blank")).catch(() => {});
    refused();
  } catch {
    // The frame went away meanwhile, and its page with it.
  }
}

/** Whether a page that is about to be shown came from this Mac and may not. Null: nothing to find out. */
export function cameFromHere(details: OnHeadersReceivedListenerDetails): Promise<boolean> | null {
  const window = windows.get(details.webContentsId ?? -1);
  if (!window || (details.resourceType !== "mainFrame" && details.resourceType !== "subFrame")) return null;
  try {
    // Electron names the address that answered, but its types don't. A copy from the cache has none.
    const { frame, url, ip } = details as OnHeadersReceivedListenerDetails & { ip?: string }, refused = frame && window.away(frame, url);
    if (!frame || !refused) return null;
    const id = frame.frameTreeNodeId;
    return leadsHere(window.contents.session, url, ip).then(here => {
      if (here) refused();
      else window.judged.set(id, url.split("#")[0]!);
      return here;
    });
  } catch {
    // A frame that is gone shows nothing.
    return null;
  }
}
