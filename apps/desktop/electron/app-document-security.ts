import type { BrowserWindow } from "electron";
import type { IframeFrameAsks } from "./ipc/iframe-frame-asks";

/** URL membership never substitutes for native WebContents/frame ownership. */
export function appDocumentPolicy(input: { devUrl?: string; documentUrl: string }) {
  const document = new URL(input.documentUrl);
  const devOrigin = input.devUrl ? new URL(input.devUrl).origin : null;
  const isDocument = (value: string | undefined): boolean => {
    if (!value || value === "null") return false;
    try {
      const url = new URL(value);
      if (url.username || url.password) return false;
      if (devOrigin) return (url.protocol === "http:" || url.protocol === "https:") && url.origin === devOrigin;
      return url.protocol === "file:" && url.host === document.host && url.pathname === document.pathname;
    } catch { return false; }
  };
  return {
    isDocument,
    request(value: { owned: boolean; isMainFrame?: boolean; currentUrl?: string; requestingUrl?: string; requestingOrigin?: string; securityOrigin?: string }): boolean {
      if (!value.owned || value.isMainFrame !== true || !isDocument(value.currentUrl) || !isDocument(value.requestingUrl)) return false;
      const expectedOrigin = devOrigin ?? "file://";
      return [value.requestingOrigin, value.securityOrigin].every(origin => origin === undefined || origin === expectedOrigin);
    },
  };
}

const SAFE_PREVIEW_PERMISSIONS = new Set(["fullscreen", "pointerLock"]);

/** Native ownership and frame identity are required even for an app URL. Browser preview frames may also ask for the
 * camera or microphone through the tab's card (ipc/iframe-frame-asks.ts); everything else is denied.
 *
 * The session outlives the window: Electron still consults these handlers while the app quits, after the window is
 * destroyed, when reading `win.webContents` throws. The contents are captured once and a destroyed window denies. */
export function installAppDocumentPermissions(
  win: BrowserWindow,
  policy: ReturnType<typeof appDocumentPolicy>,
  frameAsks: Pick<IframeFrameAsks, "request" | "check">,
): void {
  const contents = win.webContents;
  const owns = (wc: { isDestroyed(): boolean } | null | undefined): boolean =>
    wc === contents && !win.isDestroyed() && !contents.isDestroyed();
  contents.session.setPermissionRequestHandler(
    (wc, permission, callback, details) => {
      const owned = owns(wc);
      if (policy.request({ owned, currentUrl: owned ? contents.mainFrame.url : undefined,
        requestingUrl: details?.requestingUrl, isMainFrame: details?.isMainFrame }) ||
        (owned && SAFE_PREVIEW_PERMISSIONS.has(permission))) {
        callback(true);
        return;
      }
      if (owned && details && frameAsks.request(permission, details, callback)) return;
      callback(false);
    },
  );
  contents.session.setPermissionCheckHandler(
    (wc, permission, requestingOrigin, details) => {
      const owned = owns(wc);
      return policy.request({ owned, currentUrl: owned ? contents.mainFrame.url : undefined,
        requestingOrigin, requestingUrl: details?.requestingUrl,
        isMainFrame: details?.isMainFrame, securityOrigin: details?.securityOrigin }) ||
        (owned && SAFE_PREVIEW_PERMISSIONS.has(permission)) ||
        (owned && Boolean(details) && frameAsks.check(permission, requestingOrigin, details));
    },
  );
}
