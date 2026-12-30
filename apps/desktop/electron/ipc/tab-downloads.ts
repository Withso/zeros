// The person's side of downloads from the built-in browser:
//   browser-download TabDownload  (event: a card to show, change or remove)
//   browser:downloads {}  → TabDownload[]  (what is open or loading, and what failed while no window listened)
//   browser:download-answer { id, allow, count }  → boolean
//   browser:download-stop { id }  → boolean
//   browser:download-reveal { id }  → boolean
//   browser:download-tabs-closed { frameNames }  → boolean
//   browser:download-settings {}  → BrowserDownloadSettings
//   browser:download-permission { permission }  → BrowserDownloadSettings
//   browser:download-folder {}  → BrowserDownloadSettings  (opens the Mac's folder dialog)
// No path goes to the renderer or comes from it.

import { dialog, shell, type BrowserWindow, type IpcMainInvokeEvent } from "electron";

import { isDownloadPermission } from "../../shared/browser-downloads";
import type { BrowserDownloadSetting } from "../browser/download-setting";
import type { TabDownloads } from "../browser/tab-downloads";
import { isOwnedMainRendererFrame } from "../preview-frame-ipc-authority";
import { onWindowClosed } from "../window-closed";
import { setCommand } from "./router";

const MAX_FRAME_NAMES = 256;

export function registerTabDownloadCommands({
  mainWindow: win,
  tabs,
  setting,
}: {
  mainWindow: BrowserWindow;
  tabs: TabDownloads;
  setting: BrowserDownloadSetting;
}): void {
  const contents = win.webContents;
  tabs.watchSession(contents.session);
  tabs.watchWindow(contents);

  const own = <T>(run: (args: Record<string, unknown>) => T) =>
    (args: Record<string, unknown>, event: IpcMainInvokeEvent): T => {
      if (
        !isOwnedMainRendererFrame({
          windowDestroyed: win.isDestroyed(),
          senderWebContents: event.sender,
          ownerWebContents: contents,
          senderFrame: event.senderFrame,
          ownerMainFrame: contents.mainFrame,
        })
      ) {
        throw new Error("Downloads are only for the Zeros window.");
      }
      return run(args);
    };

  setCommand("browser:downloads", own(() => tabs.open()));
  setCommand("browser:download-answer", own(({ id, allow, count }) =>
    typeof id === "string" && typeof allow === "boolean" && Number.isSafeInteger(count) && tabs.answer(id, allow, count as number)));
  setCommand("browser:download-stop", own(({ id }) => typeof id === "string" && tabs.stop(id)));
  setCommand("browser:download-reveal", own(({ id }) => {
    const path = typeof id === "string" ? tabs.savedPath(id) : null;
    if (path) shell.showItemInFolder(path);
    return path !== null;
  }));
  setCommand("browser:download-tabs-closed", own(({ frameNames }) => {
    if (!Array.isArray(frameNames) || frameNames.length > MAX_FRAME_NAMES || !frameNames.every((name) => typeof name === "string")) return false;
    tabs.closeTabs(frameNames as string[]);
    return true;
  }));
  setCommand("browser:download-settings", own(() => setting.shown()));
  setCommand("browser:download-permission", own(async ({ permission }) => {
    if (!isDownloadPermission(permission)) throw new Error("Unknown choice for downloads.");
    await setting.setPermission(permission);
    return setting.shown();
  }));
  setCommand("browser:download-folder", own(async () => {
    const { folder } = await setting.read();
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      defaultPath: folder,
      buttonLabel: "Choose",
      properties: ["openDirectory", "createDirectory"],
    });
    if (!canceled && filePaths[0]) await setting.setFolder(filePaths[0]);
    return setting.shown();
  }));

  contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) tabs.awaitWindow();
  });
  onWindowClosed(win, () => tabs.closeAll());
}
