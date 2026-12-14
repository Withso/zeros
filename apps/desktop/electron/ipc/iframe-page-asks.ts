// HTTP sign-in and local HTTPS certificates for Browser tab frames in the
// main window. Chromium's defaults stay (sign-in cancelled, certificate
// errors rejected) until the person answers the tab's card:
//   browser-frame-sign-in { origin }  (event: a frame's site asked to sign in)
//   browser:frame-sign-in { origin, username, password }  → boolean
//   browser:frame-continue-certificate { url }  → boolean
// The renderer reloads the frame after a true answer.

import { onWindowClosed } from "../window-closed";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { emitEvent } from "./events";
import { setCommand } from "./router";
import { isOwnedMainRendererFrame } from "../preview-frame-ipc-authority";
import {
  LocalCertificateAllowance,
  NoticeThrottle,
  SignInGate,
  httpOrigin,
} from "../browser/page-notices";

export function attachIframePageAsks(
  win: BrowserWindow,
  isAppDocumentUrl: (url: string) => boolean,
): void {
  const signIn = new SignInGate();
  const certificates = new LocalCertificateAllowance();
  const signInNotices = new NoticeThrottle();
  const contents = win.webContents;

  contents.on("login", (event, details, authInfo, callback) => {
    const origin = httpOrigin(details.url);
    if (authInfo.isProxy || !origin || isAppDocumentUrl(details.url)) return;
    const credentials = signIn.challenge(origin);
    if (credentials) {
      event.preventDefault();
      callback(credentials.username, credentials.password);
      return;
    }
    // The renderer shows the card only in tabs whose page is on this origin.
    if (signInNotices.take()) emitEvent("browser-frame-sign-in", { origin });
  });

  // The app's own document is never a candidate: frames only.
  contents.on(
    "certificate-error",
    (event, url, _error, certificate, callback, isMainFrame) => {
      if (isMainFrame) return;
      if (certificates.check(url, certificate.fingerprint)) {
        event.preventDefault();
        callback(true);
      }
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
  setCommand("browser:frame-sign-in", (args, event) => {
    if (!trusted(event)) return false;
    const origin = typeof args.origin === "string" ? args.origin : "";
    if (httpOrigin(origin) !== origin) return false;
    return signIn.provide(origin, args.username, args.password);
  });
  setCommand("browser:frame-continue-certificate", (args, event) => {
    if (!trusted(event)) return false;
    return certificates.allow(args.url);
  });

  onWindowClosed(win, () => {
    signIn.clear();
    certificates.clear();
  });
}
