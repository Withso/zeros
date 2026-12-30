// "This page may have changes that aren't saved": what main says a Browser
// tab's page held back (electron/ipc/iframe-leave-asks.ts), and closing a tab
// only once its page lets go.

import { nativeInvoke } from "../../platform/runtime";

export type BrowserFrameLeaveAsk =
  | { action: "navigate" | "form"; url: string; fromPage?: true }
  | { action: "back" | "forward" | "reload" | "close"; fromPage?: true };

/** A page went through its own history: which way isn't said, only which ways the page sees. */
export interface BrowserFrameHistoryAsk {
  action: "history";
  back: boolean;
  forward: boolean;
}

/** The ask when it is this frame's, else null. */
export function parseFrameLeaveAsk(payload: unknown, frameName: string): BrowserFrameLeaveAsk | BrowserFrameHistoryAsk | null {
  if (!payload || typeof payload !== "object") return null;
  const value = payload as Record<string, unknown>;
  if (value.frameName !== frameName) return null;
  const fromPage = value.fromPage === true ? { fromPage: true as const } : {};
  switch (value.action) {
    case "back":
    case "forward":
    case "reload":
    case "close":
      return { action: value.action, ...fromPage };
    case "history":
      return { action: "history", back: value.back === true, forward: value.forward === true };
    case "navigate":
    case "form":
      return typeof value.url === "string" && /^https?:\/\//i.test(value.url)
        ? { action: value.action, url: value.url, ...fromPage }
        : null;
    default:
      return null;
  }
}

const closing = new Set<string>();

/** Asks a tab's page before the tab closes. A page that holds on keeps the
 * tab, which shows the card; `held` then brings it to the front. `elsewhere`:
 * its page is another computer's, which main keeps by itself. */
export function closeBrowserFrame(frameName: string, close: () => void, held: () => void, elsewhere = false): void {
  if (closing.has(frameName)) return;
  closing.add(frameName);
  void (elsewhere
    ? nativeInvoke<boolean>("remote_hosts_page", { do: "closing", tab: frameName }).then((free) => ({ held: free === false }))
    : nativeInvoke<{ held?: unknown } | undefined>("browser:control-iframe", { frameName, action: "close" }))
    .then((answer) => answer?.held === true, () => false)
    .then((stays) => {
      closing.delete(frameName);
      if (stays) held();
      else close();
    });
}
