export type BrowserIframeControl =
  | { action: "back" }
  | { action: "forward" }
  | { action: "reload" }
  | { action: "stop" }
  | { action: "navigate" | "replace"; url: string };

export type BrowserIframeControlRequest = { frameName: string } & (
  | { action: "stop" }
  | { action: "close" }
  | { action: "form" }
  | { action: "back" | "forward" | "reload"; leave?: true }
  | { action: "navigate"; url: string; leave?: true }
  | { action: "replace"; url: string }
);

interface ControllableBrowserFrame {
  isDestroyed(): boolean;
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
  reload(): boolean;
}

const BROWSER_FRAME_NAME = /^zeros-browser-[A-Za-z0-9._:-]{1,300}$/;

/** Parse the privileged iframe-control boundary. The renderer can select only
 * one app-created Browser frame and one fixed action; it never supplies code. */
export function parseBrowserIframeControl(
  value: Record<string, unknown>,
): BrowserIframeControlRequest | null {
  const frameName = value.frameName;
  const action = value.action;
  if (
    typeof frameName !== "string" ||
    !BROWSER_FRAME_NAME.test(frameName) ||
    (action !== "back" &&
      action !== "forward" &&
      action !== "reload" &&
      action !== "stop" &&
      action !== "close" &&
      action !== "form" &&
      action !== "navigate" &&
      action !== "replace")
  ) {
    return null;
  }
  const leave = value.leave === true ? { leave: true as const } : {};
  if (action === "stop" || action === "close" || action === "form")
    return { frameName, action };
  if (action !== "navigate" && action !== "replace")
    return { frameName, action, ...leave };
  if (typeof value.url !== "string" || value.url.length > 8_192) return null;
  try {
    const url = new URL(value.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return action === "navigate"
      ? { frameName, action, url: url.href, ...leave }
      : { frameName, action, url: url.href };
  } catch {
    return null;
  }
}

/** Dispatch a trusted user Browser-chrome action against Chromium's existing
 * nested browsing context. History traversal stays inside the live frame and
 * therefore preserves the browser's own page-state/history entries. */
export async function controlBrowserIframe(
  frame: ControllableBrowserFrame,
  control: BrowserIframeControl,
): Promise<boolean> {
  if (frame.isDestroyed()) return false;
  try {
    if (control.action === "reload") return frame.reload();
    // Run in the frame's current document: Chromium lets it abort the frame's
    // own pending navigation, and a committed page stops loading resources.
    if (control.action === "stop") {
      await frame.executeJavaScript("window.stop()", false);
      return true;
    }
    const code =
      control.action === "back"
        ? "history.back()"
        : control.action === "forward"
          ? "history.forward()"
          : control.action === "replace"
            ? `location.replace(${JSON.stringify(control.url)})`
            : `location.assign(${JSON.stringify(control.url)})`;
    await frame.executeJavaScript(code, true);
    return true;
  } catch {
    return false;
  }
}
