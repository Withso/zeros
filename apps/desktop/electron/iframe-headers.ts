// ──────────────────────────────────────────────────────────
// Iframe header stripping — make arbitrary URLs loadable as iframes
// ──────────────────────────────────────────────────────────
//
// Browser previews use an `<iframe>` so they participate in the renderer's DOM
// stacking and layout. The session removes only the framing restrictions that
// would otherwise prevent user-selected development URLs from loading there.
//
// What gets stripped from HTTP(S) subframe document responses:
//   1. `X-Frame-Options` — DENY / SAMEORIGIN responses would otherwise
//      refuse to render inside our iframe at all. Stripping removes
//      the framing restriction so any URL loads.
//   2. `Content-Security-Policy: frame-ancestors …` directive — same
//      problem at the CSP level. We surgically remove just the
//      `frame-ancestors` directive from the CSP string and leave the
//      rest of the policy intact. Other CSP directives (script-src,
//      img-src, etc.) keep the page's own security posture; we only
//      drop the bit that controls who's allowed to embed it.
//
// Scope: the session listener sees HTTP(S) traffic but mutates only resources
// whose Electron type is `subFrame`. The renderer document and scripts, XHR,
// styles, images, and other subresources retain their original headers.
//
// Control-plane cloud-preview origins receive a short-lived Zeros capability
// kept only in Electron main. Headers are scoped to the exact origin and frame
// ancestry. The authorization expires with the origin and is replaced atomically
// when the renderer renews it.
//
// Iframe trade-offs:
//   - Lose per-tab Chromium process isolation. All iframes share the
//     main renderer process. A bad iframe can affect others. For an
//     embedded preview the accepted boundary is a URL explicitly selected by
//     the user, with the renderer sandbox and navigation policy still intact.
//   - Lose `webContents.debugger` (CDP) access. The element picker
//     uses `executeJavaScript` via `WebFrameMain.executeJavaScript`
//     instead — same capability for the inspect-element use case,
//     just one API level up.
//   - Some sites use JavaScript frame-busting (`if (top !== self) …`).
//     We don't try to defeat those; they just won't load. Primary
//     use case is the user's own dev server (no busting), so it's a
//     rare hit.
//
// This policy stays isolated because weakening upstream framing controls is a
// security-sensitive browser-session decision, not ordinary renderer layout.

import { type HeadersReceivedResponse, type OnHeadersReceivedListenerDetails, type Session, type WebFrameMain } from "electron";
import { previewFrameAuthorizations } from "./preview-frame-authorizations";

function frameTreeNodeIds(frame: WebFrameMain | null | undefined): number[] {
  const ids: number[] = [];
  const seen = new Set<number>();
  let current = frame ?? null;
  // A malicious preview can create nested frames, but it cannot make header
  // admission walk an unbounded or cyclic frame graph.
  try {
    while (current && ids.length < 32) {
      const id = current.frameTreeNodeId;
      if (!Number.isSafeInteger(id) || id < 1 || seen.has(id)) break;
      ids.push(id);
      seen.add(id);
      current = current.parent;
    }
  } catch {
    // WebFrameMain can be disposed between any two native property reads.
    // Partial ancestry is unsafe because it could contain an authorized frame.
    return [];
  }
  return ids;
}

type HeadersListener = (details: OnHeadersReceivedListenerDetails, callback: (response: HeadersReceivedResponse) => void) => void;
/** Whether a page may not be shown. Null: nothing to find out. */
type KeptAway = (details: OnHeadersReceivedListenerDetails) => Promise<boolean> | null;

/** What is kept away gets an answer without a page, so its frame stays on the one it shows. */
function unlessKeptAway(keptAway: KeptAway, listener: HeadersListener): HeadersListener {
  return (details, callback) => {
    const kept = keptAway(details);
    if (!kept) return listener(details, callback);
    void kept.catch(() => true).then(away => away ? callback({ statusLine: "HTTP/1.1 204 No Content", responseHeaders: {} }) : listener(details, callback));
  };
}

/** Strip iframe-blocking headers from this session's http(s)
 *  responses. Idempotent — calling twice replaces the listener.
 *  Pass `win.webContents.session` from createMainWindow(). A session has
 *  one such listener only, so it asks `keptAway` too. */
export function installIframeHeaderStripping(session: Session, appDocument?: { url: string; webContentsId: number; csp: string }, keptAway: KeptAway = () => null): void {
  session.webRequest.onBeforeSendHeaders(
    { urls: ["https://*/*", "wss://*/*"] },
    (details, callback) => {
      let ancestry: number[] = [];
      try {
        ancestry = frameTreeNodeIds(details.frame);
      } catch {
        // `details.frame` itself may be backed by a disposed native frame.
      }
      const extraHeaders = previewFrameAuthorizations.requestHeaders(
        details.url,
        ancestry,
      );
      if (!extraHeaders) {
        callback({ cancel: false });
        return;
      }
      callback({
        cancel: false,
        requestHeaders: {
          ...details.requestHeaders,
          ...extraHeaders,
        },
      });
    },
  );
  session.webRequest.onHeadersReceived(
    { urls: ["http://*/*", "https://*/*", ...(appDocument ? ["file://*/*"] : [])] },
    unlessKeptAway(keptAway, (details, callback) => {
      if (appDocument && details.resourceType === "mainFrame" && details.webContentsId === appDocument.webContentsId &&
          details.url?.split(/[?#]/, 1)[0] === appDocument.url) {
        const headers = { ...(details.responseHeaders ?? {}) };
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "content-security-policy") delete headers[key];
        headers["Content-Security-Policy"] = [appDocument.csp];
        callback({ cancel: false, responseHeaders: headers });
        return;
      }
      // Only strip framing protections for subframe documents (the
      // browser-tab iframes, which must be able to frame arbitrary sites). The
      // app's own document and its sub-resources (scripts/xhr/styles) keep their
      // headers, so a stray framed resource elsewhere isn't silently un-protected.
      if (details.resourceType !== "subFrame") {
        callback({ cancel: false });
        return;
      }
      const headers = details.responseHeaders ?? {};
      const next: Record<string, string[]> = {};
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (lower === "x-frame-options") {
          // Drop entirely.
          continue;
        }
        if (lower === "content-security-policy") {
          // Surgical: only remove `frame-ancestors` directive(s);
          // keep the rest of the CSP intact (script-src, img-src,
          // etc. still apply). The directive can be at any position,
          // semi-separated.
          const values = Array.isArray(value) ? value : [value];
          const stripped = values
            .flatMap((v) => v.split(","))
            .map((v) => v.split(";").map(d => d.trim()).filter(d => d && !/^frame-ancestors(?:\s|$)/i.test(d)).join("; "))
            .filter((v) => v.length > 0);
          if (stripped.length > 0) next[key] = stripped;
          continue;
        }
        next[key] = Array.isArray(value) ? value : [value];
      }
      callback({ cancel: false, responseHeaders: next });
    }),
  );
}
