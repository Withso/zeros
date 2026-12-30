// What Electron does for pages of other computers (remote-pages.ts).
import path from "node:path";
import { app, net, session, shell, WebContentsView, type BrowserWindow, type NativeImage } from "electron";
import { leadsToThisComputer } from "../../shared/loopback-url";
import { createBrowserAppearanceController } from "../browser/appearance";
import { captureBrowserSurface, captureBrowserSurfaceImage } from "../browser/surface";
import { setupContextMenu } from "../context-menu";
import { resolveIframeFaviconDataUrl } from "../iframe-favicon";
import { captureFitScale } from "../iframe-picker-policy";
import { capturePart, packPart, withCaptureBudget } from "../page-part-capture";
import { leadsHere } from "../this-computer";
import { guardKeys } from "../window-keys";
import { askInWindow } from "./page-questions";
import type { PageTabsDeps } from "./page-tabs";
import type { RemotePagesDeps } from "./remote-pages";

const PROBE_MS = 5_000, PICTURE_BYTES = 8 * 1024 * 1024;

export const pageViews: Omit<RemotePagesDeps<WebContentsView>, "line"> = {
  // Beside the sessions' own folders, so that both are always of the same profile.
  root: () => path.join(app.getPath("sessionData"), "remote-pages"),
  partitions: () => path.join(app.getPath("sessionData"), "Partitions"),
  session: partition => session.fromPartition(partition),
  view: from => new WebContentsView({ webPreferences: { session: from, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true } }),
  probe: (from, url, credentials) => new Promise((done, fail) => {
    const asks = net.request({ session: from, url, cache: "no-store" });
    const late = setTimeout(() => { fail(new Error("A page's way out doesn't answer.")); asks.abort(); }, PROBE_MS);
    asks.on("login", (proxy, answer) => answer(...credentials(proxy) ?? []));
    asks.on("response", answer => { clearTimeout(late); answer.on("data", () => {}); done(answer.statusCode); });
    asks.on("error", error => { clearTimeout(late); fail(error); });
    asks.end();
  }),
};

/** What such a page looks like in the app's window. */
export const pageLooks = (window: () => BrowserWindow | null): Pick<PageTabsDeps, "window" | "icon" | "picture" | "part" | "stills" | "dress"> => ({
  window,
  icon: (contents, pageUrl, advertised) => resolveIframeFaviconDataUrl({ browserSession: contents.session, pageUrl, advertised }),
  picture: contents => captureBrowserSurface(contents, PICTURE_BYTES),
  stills: {
    take: contents => captureBrowserSurfaceImage<NativeImage>(contents),
    pack: image => {
      const png = image.toPNG(), small = png.length <= PICTURE_BYTES ? png : image.toJPEG(82);
      return small.length <= PICTURE_BYTES ? small : null;
    },
    cut: (image, region, fit) => captureFitScale(region.width * region.height, fit) === null ? { ok: false, error: "capture pixel budget exceeded" } : packPart(image.crop(region), fit),
  },
  // Also while something of the app lies over it.
  part: (contents, region, fit) => withCaptureBudget(contents, budget => capturePart({ region, fit, zoom: 1, take: part => contents.capturePage(part, { stayHidden: true, stayAwake: true }) }, budget)),
  dress: (contents, openHere, onScreen) => {
    const win = window();
    if (win) {
      guardKeys(win, contents);
      // `localhost` is that computer's, so such a link stays in the app. No other link may lead to this Mac either.
      setupContextMenu(win, { page: { contents, openLink: url => {
        if (leadsToThisComputer(url)) return openHere(url);
        void leadsHere(contents.session, url).then(here => { if (!here) void shell.openExternal(url); });
      } } });
    }
    const colors = createBrowserAppearanceController({ debugger: contents.debugger, isAlive: () => !contents.isDestroyed() });
    contents.once("destroyed", () => colors.dispose());
    return { appearance: to => colors.set(to), ...askInWindow(contents, window, onScreen) };
  },
});
