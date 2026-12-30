// The app's own web links open in the person's browser from here, never
// through window.open. Main's window-open handler cannot tell the app's links
// from a Browser preview page's popup (both can arrive with no referrer and
// the app focused), so it opens nothing itself (electron/browser/frame-popups.ts):
// a click on an app link that would open a new window is opened here, through
// the validated shell command, after Chromium's own popup was dropped.
//
// Same-window web links keep going through main's will-navigate guard, which
// only the app document's own navigation reaches. Clicks inside preview
// frames are events of their own documents and never reach this listener.

import { normalizeExternalHttpUrl } from "@zeros/protocol/external-url";
import { shellOpenUrl } from "./app";
import { nativeListen } from "./runtime";
import { handleWorkspaceLoopback } from "./workspace-links";
import { workspaceLinkOrigin } from "./workspace-link-origin";
import { leadsToThisComputer } from "../../../shared/loopback-url";

export interface ExternalLinkActivation {
  url: string;
  /** Chromium's default for this click is a new window or tab. */
  opensWindow: boolean;
}

type LinkEvent = Pick<
  MouseEvent,
  "type" | "button" | "ctrlKey" | "metaKey" | "shiftKey" | "altKey" | "composedPath"
>;

const SAME_WINDOW_TARGETS = new Set(["", "_self", "_top", "_parent"]);

function anchorOf(event: LinkEvent): HTMLAnchorElement | null {
  for (const node of event.composedPath()) {
    if (node instanceof HTMLAnchorElement) return node.hasAttribute("href") ? node : null;
  }
  return null;
}

function writtenUrl(event: MouseEvent, url: string): string {
  const href = anchorOf(event)?.getAttribute("href");
  return href && normalizeExternalHttpUrl(href) === url ? href : url;
}

/** The app link this click activates, when it is a web address outside the
 * app document. Alt-click (a download), the context-menu button and links
 * with `download` are left to Chromium. */
export function externalLinkActivation(
  event: LinkEvent,
  documentLocation: Pick<Location, "protocol" | "origin">,
  mac: boolean,
): ExternalLinkActivation | null {
  const primary = event.type === "click" && event.button === 0;
  const middle = event.type === "auxclick" && event.button === 1;
  if ((!primary && !middle) || event.altKey) return null;
  const anchor = anchorOf(event);
  if (!anchor || anchor.hasAttribute("download")) return null;
  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // The dev renderer's own routes are not external.
  const appIsWeb = documentLocation.protocol === "http:" || documentLocation.protocol === "https:";
  if (appIsWeb && url.origin === documentLocation.origin) return null;
  const target = (
    anchor.getAttribute("target") ??
    anchor.ownerDocument.querySelector("base[target]")?.getAttribute("target") ??
    ""
  ).trim().toLowerCase();
  // Chromium's new-tab chord is ⌘ on macOS and Ctrl elsewhere; Shift is a new
  // window; the middle button a background tab.
  const opensWindow =
    middle ||
    event.shiftKey ||
    (mac ? event.metaKey : event.ctrlKey) ||
    !SAME_WINDOW_TARGETS.has(target);
  return { url: url.href, opensWindow };
}

/** Opens app links that would open a new window in the person's browser,
 * unless a handler of the app (an in-app route for a PR or preview link)
 * took the click. Returns the uninstaller. */
export function installExternalLinkRouter(input: {
  target: Pick<Window, "addEventListener" | "removeEventListener" | "location">;
  mac: boolean;
  open?: (url: string) => void;
  defer?: (run: () => void) => void;
}): () => void {
  const open =
    input.open ??
    ((url: string) => {
      void shellOpenUrl(url).catch(() => {});
    });
  const defer = input.defer ?? ((run: () => void) => void setTimeout(run, 0));
  const listener = (event: Event) => {
    if (!(event instanceof MouseEvent) || event.defaultPrevented) return;
    const link = externalLinkActivation(event, input.target.location, input.mac);
    if (!link) return;
    const folder = workspaceLinkOrigin(event);
    if (folder && handleWorkspaceLoopback(folder, writtenUrl(event, link.url))) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!link.opensWindow) return;
    // Decide once every handler has run: capture sees links whose handlers
    // stop propagation, and a handler that routes the link inside the app
    // prevents the default. Chromium's own popup is dropped by main.
    defer(() => {
      if (!event.defaultPrevented) open(link.url);
    });
  };
  // The native menu can outlive the pane it came from. Keep just the
  // right-clicked link and its owner until the next menu or activation.
  let menuLink: { url: string; written: string; folder?: string } | undefined;
  const captureMenu = (event: Event) => {
    menuLink = undefined;
    if (!(event instanceof MouseEvent)) return;
    const url = anchorOf(event)?.href;
    if (url && leadsToThisComputer(url)) {
      menuLink = { url, written: writtenUrl(event, url), folder: workspaceLinkOrigin(event) };
    }
  };
  const unsubscribe = nativeListen<string>("open-loopback-link", (url) => {
    if (!menuLink || menuLink.url !== url) return;
    const { folder, written } = menuLink;
    menuLink = undefined;
    if (!handleWorkspaceLoopback(folder, written)) open(url);
  });
  input.target.addEventListener("contextmenu", captureMenu, true);
  input.target.addEventListener("click", listener, true);
  input.target.addEventListener("auxclick", listener, true);
  return () => {
    menuLink = undefined;
    void unsubscribe.then(remove => remove());
    input.target.removeEventListener("contextmenu", captureMenu, true);
    input.target.removeEventListener("click", listener, true);
    input.target.removeEventListener("auxclick", listener, true);
  };
}
