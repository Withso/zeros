import { isLoopbackUrl } from "../../shell/workbench/tabs/localhost-url";

/** A Browser iframe document that did not load: Chromium's net error, or the
 * renderer's own load timeout. `retrying` holds the state while Try again
 * runs, so Chromium's error page never shows in between. */
export interface IframeLoadFailure {
  url: string;
  errorCode?: number;
  timedOut?: boolean;
  retrying?: boolean;
  /** Stop ended Try again in the tab, but Chromium may still finish that
   * reload (a frame's own stop can't cancel a reload main started), so the
   * attempt's own report at this URL still decides. */
  settling?: boolean;
}

export type BrowserLoadFailureKind = "not-responding" | "timed-out" | "not-found";

export interface BrowserLoadFailureCopy {
  kind: BrowserLoadFailureKind;
  title: string;
  detail: string;
}

// Chromium net error codes (net/base/net_error_list.h).
const TIMED_OUT = new Set([-7, -118]);
const NAME_NOT_RESOLVED = new Set([-105, -137]);
/** The local server is down, restarting or closed the connection. */
const SERVER_UNREACHABLE = new Set([
  -2, // FAILED
  -100, // CONNECTION_CLOSED
  -101, // CONNECTION_RESET
  -102, // CONNECTION_REFUSED
  -103, // CONNECTION_ABORTED
  -104, // CONNECTION_FAILED
  -108, // ADDRESS_INVALID
  -109, // ADDRESS_UNREACHABLE
  -324, // EMPTY_RESPONSE
  ...NAME_NOT_RESOLVED,
]);

function displayHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? parsed.host
      : null;
  } catch {
    return null;
  }
}

/** The Zeros state that replaces Chromium's error page, or null to leave the
 * page as it is. Local servers get one for any connection failure; other sites
 * only when their name doesn't resolve. Certificate errors, offline and every
 * other code keep Chromium's page until they get their own state. */
export function describeBrowserLoadFailure(
  failure: IframeLoadFailure | null | undefined,
): BrowserLoadFailureCopy | null {
  if (!failure) return null;
  const host = displayHost(failure.url);
  if (!host) return null;
  const local = isLoopbackUrl(failure.url);
  if (failure.timedOut || TIMED_OUT.has(failure.errorCode ?? 0)) {
    return local
      ? {
          kind: "timed-out",
          title: `${host} is taking too long`,
          detail: "Check the server, then try again.",
        }
      : null;
  }
  const code = failure.errorCode;
  if (code === undefined) return null;
  if (local && SERVER_UNREACHABLE.has(code)) {
    return {
      kind: "not-responding",
      title: `${host} isn’t responding`,
      detail: "Start the dev server, then try again.",
    };
  }
  if (!local && NAME_NOT_RESOLVED.has(code)) {
    return {
      kind: "not-found",
      title: `${host} can’t be found`,
      detail: "Check the address, then try again.",
    };
  }
  return null;
}

export type IframeLoadFailureEvent =
  /** Main's net error for the frame's document. */
  | { type: "failed"; url: string; errorCode: number }
  /** No load or error within the renderer's load window. */
  | { type: "timed-out"; url: string }
  /** Main's trusted URL report for the frame. */
  | { type: "navigated"; url: string; loading: boolean; cancelled?: boolean }
  /** The user opened another address or history entry. */
  | { type: "navigate" }
  /** Reload or Try again on the same address. */
  | { type: "retry" }
  /** Stop ended the attempt. */
  | { type: "stopped" };

/** One failure per frame, replaced only by a new attempt's outcome. After a
 * failed load, Chromium finishes loading its error page at the same URL, so a
 * same-URL report clears the failure only when it answers Try again (also
 * one Stop ended in the tab) or a load that had timed out. */
export function nextIframeLoadFailure(
  previous: IframeLoadFailure | null,
  event: IframeLoadFailureEvent,
): IframeLoadFailure | null {
  switch (event.type) {
    case "failed":
      // Main reports one failure on both of Electron's failure events.
      if (
        previous &&
        previous.url === event.url &&
        previous.errorCode === event.errorCode &&
        !previous.retrying &&
        !previous.timedOut &&
        !previous.settling
      ) {
        return previous;
      }
      return { url: event.url, errorCode: event.errorCode };
    case "timed-out":
      return event.url ? { url: event.url, timedOut: true } : previous;
    case "navigate":
      return null;
    case "retry":
      return previous ? { ...previous, retrying: true } : null;
    case "stopped":
      return previous?.retrying
        ? { ...previous, retrying: false, settling: true }
        : previous;
    case "navigated":
      if (!previous) return null;
      if (event.cancelled) {
        return previous.retrying || previous.settling
          ? { ...previous, retrying: false, settling: undefined }
          : previous;
      }
      if (event.url !== previous.url) return null;
      if (event.loading) return previous;
      return previous.retrying || previous.timedOut || previous.settling
        ? null
        : previous;
  }
}
