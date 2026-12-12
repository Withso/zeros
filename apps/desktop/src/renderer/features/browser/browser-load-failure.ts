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

export type BrowserLoadFailureKind =
  | "not-responding"
  | "timed-out"
  | "not-found"
  | "certificate"
  | "offline"
  | "failed";

export interface BrowserLoadFailureCopy {
  kind: BrowserLoadFailureKind;
  title: string;
  detail: string;
  /** A local HTTPS server whose certificate isn't trusted: the tab offers
   * "Continue anyway". Never set for another host. */
  localCertificate?: { host: string };
}

// Chromium net error codes (net/base/net_error_list.h).
const TIMED_OUT = new Set([-7, -118]);
const INTERNET_DISCONNECTED = -106;
/** Chromium's certificate errors are -200 to -299. */
function isCertificateError(code: number): boolean {
  return code <= -200 && code >= -299;
}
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
 * when their name doesn't resolve, their certificate isn't trusted or the Mac
 * is offline. Other codes keep Chromium's page, unless `fallback` asks for a
 * plain state (the agent's browser paints no error page). */
export function describeBrowserLoadFailure(
  failure: IframeLoadFailure | null | undefined,
  options: { fallback?: boolean } = {},
): BrowserLoadFailureCopy | null {
  if (!failure) return null;
  const host = displayHost(failure.url);
  if (!host) return null;
  const local = isLoopbackUrl(failure.url);
  const fallback: BrowserLoadFailureCopy | null = options.fallback
    ? {
        kind: "failed",
        title: `${host} couldn’t load`,
        detail: "Try again in a moment.",
      }
    : null;
  if (failure.timedOut || TIMED_OUT.has(failure.errorCode ?? 0)) {
    return local
      ? {
          kind: "timed-out",
          title: `${host} is taking too long`,
          detail: "Check the server, then try again.",
        }
      : fallback;
  }
  const code = failure.errorCode;
  if (code === undefined) return null;
  if (code === INTERNET_DISCONNECTED) {
    return {
      kind: "offline",
      title: "You’re offline",
      detail: "The page will reload when you’re back.",
    };
  }
  if (isCertificateError(code)) {
    const secure = new URL(failure.url).protocol === "https:";
    return {
      kind: "certificate",
      title: `Can’t open ${host} securely`,
      detail: "Its certificate isn’t trusted.",
      ...(secure && isLocalCertificateHost(new URL(failure.url).hostname)
        ? { localCertificate: { host } }
        : {}),
    };
  }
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
  return fallback;
}

/** "Continue anyway" is offered for a dev server on this Mac only: the same
 * hosts main accepts (`localhost`, `*.localhost`, 127.0.0.0/8, `::1`). */
export function isLocalCertificateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") {
    return true;
  }
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(octets?.slice(1).every((octet) => Number(octet) <= 255));
}

// Chromium net error names main reports for the agent's page
// (net/base/net_error_list.h), mapped back to their codes.
const NET_ERROR_CODES: Record<string, number> = {
  ERR_FAILED: -2,
  ERR_TIMED_OUT: -7,
  ERR_CONNECTION_CLOSED: -100,
  ERR_CONNECTION_RESET: -101,
  ERR_CONNECTION_REFUSED: -102,
  ERR_CONNECTION_ABORTED: -103,
  ERR_CONNECTION_FAILED: -104,
  ERR_NAME_NOT_RESOLVED: -105,
  ERR_INTERNET_DISCONNECTED: -106,
  ERR_ADDRESS_INVALID: -108,
  ERR_ADDRESS_UNREACHABLE: -109,
  ERR_CONNECTION_TIMED_OUT: -118,
  ERR_NAME_RESOLUTION_FAILED: -137,
  ERR_EMPTY_RESPONSE: -324,
};

/** The code behind a net error name; every ERR_CERT_* maps into the
 * certificate range. Unknown names are -2 (ERR_FAILED). */
export function browserNetErrorCode(name: string): number {
  if (/^ERR_CERT_/.test(name)) return -200;
  return NET_ERROR_CODES[name] ?? -2;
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
