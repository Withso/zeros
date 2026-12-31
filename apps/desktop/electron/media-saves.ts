import { shell, type BrowserWindow, type DownloadItem, type WebContents, type WebFrameMain } from "electron";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileMediaType } from "@zeros/protocol/file-media";

// Files the person saved from this window in this run. Only these, by their
// exact path, may be opened afterwards without a workspace item.
const MAX_SAVED = 32;
const saved: string[] = [];

/** Tell the window a save finished, so it can offer Show in Finder. */
export function recordSavedMedia(win: BrowserWindow, path: string): void {
  const absolute = resolve(path);
  const index = saved.indexOf(absolute);
  if (index !== -1) saved.splice(index, 1);
  saved.push(absolute);
  if (saved.length > MAX_SAVED) saved.shift();
  if (!win.isDestroyed()) win.webContents.send("zeros:event", { name: "media-saved", payload: { path: absolute } });
}

/** Report every download the app window itself completes: Download buttons and
 * Save image… both land here. Other windows sharing the session are skipped,
 * and so are pages in Browser tabs, which have cards of their own. */
export function installMediaSaveNotices(
  win: BrowserWindow,
  isAppDownload: (item: DownloadItem, contents: WebContents, frame: WebFrameMain | null) => boolean,
): void {
  const contents = win.webContents;
  const session = contents.session;
  const onDownload = (_event: Electron.Event, item: DownloadItem, sender: WebContents, frame: WebFrameMain | null) => {
    if (sender !== contents || !isAppDownload(item, sender, frame)) return;
    item.once("done", (_done, state) => {
      const path = item.getSavePath();
      if (state === "completed" && path) recordSavedMedia(win, path);
    });
  };
  session.on("will-download", onDownload);
  contents.once("destroyed", () => session.off("will-download", onDownload));
}

/** Open a saved image or video in the Mac's default app. */
export async function openSavedMedia(path: unknown): Promise<void> {
  if (typeof path !== "string" || !saved.includes(resolve(path))) throw new Error("Save this file first.");
  await openMediaFile(path);
}

export async function openMediaFile(path: string): Promise<void> {
  const real = realpathSync(path);
  if (!statSync(real).isFile() || !fileMediaType(real)) throw new Error("Only images and videos open here.");
  const failure = await shell.openPath(real);
  if (failure) throw new Error(failure);
}
