import { app, dialog, safeStorage, webFrameMain } from "electron";
import { join } from "node:path";

import { previewWindowOf } from "../browser-preview-window";
import { onMainAccountsLeft } from "../ipc/commands/auth-session";
import { emitEvent, getMainWindow } from "../ipc/events";
import { browserTabFrameName } from "../ipc/iframe-picker";
import { previewFrameAuthorizations } from "../preview-frame-authorizations";
import { safeStorageSealing } from "../remote-hosts/controller-identity";
import { DownloadClicks } from "./download-clicks";
import { BrowserDownloadSetting } from "./download-setting";
import { BrowserDownloads } from "./downloads";
import { markFromInternet } from "./internet-mark";
import { TabDownloads } from "./tab-downloads";

export interface InstalledDownloads {
  setting: BrowserDownloadSetting;
  clicks: DownloadClicks;
  downloads: BrowserDownloads;
  tabs: TabDownloads;
}

/** The one rule for downloads of pages in the built-in browser. */
export function installBrowserDownloads({
  artifactRoot,
  isAppUrl,
}: {
  artifactRoot: string;
  isAppUrl: (url: string) => boolean;
}): InstalledDownloads {
  const downloadsFolder = () => app.getPath("downloads");
  const setting = new BrowserDownloadSetting({
    root: app.getPath("userData"),
    home: app.getPath("home"),
    sealing: safeStorageSealing(safeStorage),
    downloadsFolder,
  });
  const clicks = new DownloadClicks();
  const downloads = new BrowserDownloads({
    savingRoot: join(artifactRoot, "saving"),
    setting,
    downloadsFolder,
    mark: markFromInternet,
  });
  const tabs = new TabDownloads({
    downloads,
    clicks,
    appContents: () => getMainWindow()?.webContents ?? null,
    isAppUrl,
    tabFrameName: browserTabFrameName,
    frameById: (processId, routingId) => webFrameMain.fromId(processId, routingId),
    grantOf: (url) => previewFrameAuthorizations.grantOf(url),
    emit: (download) => emitEvent("browser-download", download),
    previewWindow: (contents) => {
      const preview = previewWindowOf(contents);
      return preview && {
        frameName: preview.frameName,
        ask: async (message, signal) => {
          // Return answers "Don't download": the sheet can open while the
          // person types into the page.
          const { response } = await dialog.showMessageBox(preview.win, {
            type: "none",
            message,
            buttons: ["Download", "Don’t download"],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
            signal,
          });
          return response === 0;
        },
      };
    },
  });
  setting.onChange(({ permission }) => {
    if (permission === "never") downloads.refuseAll();
    downloads.startAfresh();
  });
  onMainAccountsLeft((left) => {
    if ("signedOut" in left) tabs.signOut(left.signedOut);
  });
  app.once("will-quit", () => downloads.dispose());
  return { setting, clicks, downloads, tabs };
}
