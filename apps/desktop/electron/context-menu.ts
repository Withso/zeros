// ──────────────────────────────────────────────────────────
// Right-click context menu
// ──────────────────────────────────────────────────────────
//
// Default Electron BrowserWindows have NO context menu — right-click
// is silently ignored. We add a minimal one with:
//   - Cut / Copy / Paste / Select All (only over an editable area)
//   - Copy (when there's a non-editable text selection)
//   - Open link / Copy link (over a web or email link)
//   - Copy image / Save image… (over a loaded image)
//   - Inspect Element, but ONLY while DevTools is already open
//
// Inspect Element is deliberately conditional rather than always-on. A shipped
// app that sprouts a developer menu on every right-click reads as unfinished,
// and right-clicking plain (non-editable, unselected) chrome should still show
// no menu at all. But once you have opened DevTools (⌥⌘I — see
// apps/desktop/electron/devtools.ts), you are inspecting, and having to hunt for a node in
// the Elements tree instead of right-clicking it is the single most annoying
// thing about a custom context menu. Gating on `isDevToolsOpened()` gives the
// browser behaviour exactly when it's wanted and keeps it invisible otherwise.
// ──────────────────────────────────────────────────────────

import { Menu, clipboard, shell, type BrowserWindow, type DownloadItem, type MenuItemConstructorOptions, type WebContents, type WebFrameMain } from "electron";
import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { FILE_MEDIA_SCHEME, fileMediaType } from "@zeros/protocol/file-media";
import { leadsToThisComputer } from "../shared/loopback-url";
import { editHistoryItem } from "./edit-history";
import { downloadWindowFileMedia } from "./file-media-protocol";

function inlineImageFilename(source: string): string | null {
  if (!/^data:image\/[a-z0-9.+-]+;base64,/i.test(source)) return null;
  const encoded = /#zeros-filename=([^#]{1,1024})$/.exec(source)?.[1];
  if (!encoded) return null;
  try {
    const filename = decodeURIComponent(encoded);
    // eslint-disable-next-line no-control-regex -- native dialog suggestions must be plain basenames
    if (filename.length > 255 || /[\x00-\x1f\x7f/\\:*?"<>|]/.test(filename)) return null;
    return fileMediaType(filename)?.kind === "image" ? filename : null;
  } catch {
    return null;
  }
}

/** The address a link's Copy link writes, and whether it can open in the
 * system browser. Relative hrefs resolve against the app document, so links
 * back into the app (in-page anchors, relative file references) are skipped. */
function linkTarget(linkURL: string, isAppUrl: (url: string) => boolean): { copy: string; open: boolean } | null {
  if (!linkURL || isAppUrl(linkURL)) return null;
  const web = normalizeExternalHttpUrl(linkURL);
  if (web) return { copy: web, open: true };
  return /^mailto:[^\s]+$/i.test(linkURL) ? { copy: linkURL, open: false } : null;
}

export function setupContextMenu(
  win: BrowserWindow,
  { isAppUrl = () => false, page, openElsewhere }: {
    isAppUrl?: (url: string) => boolean;
    /** A page that lies over the window with contents of its own, and how its links open. */
    page?: { contents: WebContents; openLink: (url: string) => void };
    /** True: the link is of a page whose workspace runs elsewhere, and was dealt with as such. */
    openElsewhere?: (frame: WebFrameMain, url: string) => boolean;
  } = {},
): void {
  let cancelDownloadListener: (() => void) | undefined;
  const clicked = page?.contents ?? win.webContents;
  clicked.on("context-menu", (_event, params) => {
    const items: MenuItemConstructorOptions[] = [];

    if (params.isEditable) {
      items.push(
        editHistoryItem("undo", clicked),
        editHistoryItem("redo", clicked),
        { type: "separator" },
        { role: "cut", enabled: params.editFlags.canCut },
        { role: "copy", enabled: params.editFlags.canCopy },
        { role: "paste", enabled: params.editFlags.canPaste },
        { type: "separator" },
        { role: "selectAll", enabled: params.editFlags.canSelectAll },
      );
    } else if (params.selectionText && params.selectionText.length > 0) {
      items.push({ role: "copy" });
    }

    const link = linkTarget(params.linkURL, isAppUrl);
    if (link) {
      if (items.length > 0) items.push({ type: "separator" });
      if (link.open) {
        const frame = params.frame;
        const appLoopback = frame === win.webContents.mainFrame && leadsToThisComputer(link.copy);
        items.push({
          label: "Open link",
          click: () => {
            if (win.isDestroyed()) return;
            if (page) return page.openLink(link.copy);
            if (appLoopback) {
              if (frame === win.webContents.mainFrame)
                win.webContents.send("zeros:event", { name: "open-loopback-link", payload: link.copy });
              return;
            }
            if (frame && openElsewhere?.(frame, link.copy)) return;
            void shell.openExternal(link.copy);
          },
        });
      }
      items.push({ label: "Copy link", click: () => clipboard.writeText(link.copy) });
    }

    if (params.frame && params.frame === win.webContents.mainFrame && params.mediaType === "image" && params.hasImageContents) {
      if (items.length > 0) items.push({ type: "separator" });
      items.push({
        label: "Copy image",
        click: () => {
          if (!win.isDestroyed() && params.frame === win.webContents.mainFrame)
            win.webContents.copyImageAt(params.x, params.y);
        },
      });
      const source = params.srcURL;
      const workspaceMedia = source.startsWith(`${FILE_MEDIA_SCHEME}:`);
      if (workspaceMedia || source.startsWith("blob:") || /^data:image\//i.test(source) || normalizeExternalHttpUrl(source)) {
        items.push({
          label: "Save image…",
          click: () => {
            if (win.isDestroyed() || params.frame !== win.webContents.mainFrame) return;
            const failed = () => {
              if (!win.isDestroyed() && params.frame === win.webContents.mainFrame)
                win.webContents.send("zeros:event", { name: "image-save-failed" });
            };
            if (!workspaceMedia) {
              const contents = win.webContents;
              const filename = inlineImageFilename(source);
              const downloadSource = filename ? source.split("#", 1)[0] : source;
              cancelDownloadListener?.();
              const session = contents.session;
              const onDownload = (_event: Electron.Event, item: DownloadItem, sender: WebContents) => {
                if (sender !== contents || item.getURL() !== downloadSource) return;
                cancel();
                if (filename) item.setSaveDialogOptions({ defaultPath: filename });
                item.once("done", (_event, state) => {
                  if (state === "interrupted") failed();
                });
              };
              const cancel = () => {
                session.off("will-download", onDownload);
                clearTimeout(timer);
                cancelDownloadListener = undefined;
              };
              const timer = setTimeout(cancel, 10_000);
              timer.unref();
              cancelDownloadListener = cancel;
              session.on("will-download", onDownload);
              try {
                contents.downloadURL(downloadSource);
              } catch {
                cancel();
                failed();
              }
              return;
            }
            void downloadWindowFileMedia(win, source, params.altText || "image").catch(failed);
          },
        });
      }
    }

    if (clicked.isDevToolsOpened()) {
      if (items.length > 0) items.push({ type: "separator" });
      items.push({
        label: "Inspect Element",
        // params.x/y are in CSS pixels relative to the webContents viewport,
        // which is exactly what inspectElement expects.
        click: () => {
          if (win.isDestroyed() || clicked.isDestroyed()) return;
          clicked.inspectElement(params.x, params.y);
        },
      });
    }

    if (items.length === 0) return;
    Menu.buildFromTemplate(items).popup({ window: win });
  });
}
