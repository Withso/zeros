// Main-process rules behind the Browser tab's page cards: sign-in, "Continue
// anyway" on a local certificate, page dialogs and popup reports. Shared by
// the agent's isolated pages (service.ts) and the main window's preview
// frames (ipc/iframe-page-asks.ts). Nothing here keeps a credential longer
// than the one reload it was typed for.

import { randomBytes } from "node:crypto";

const SIGN_IN_CHALLENGE_MS = 5 * 60_000;
const SIGN_IN_CREDENTIAL_MS = 60_000;
const CERTIFICATE_ERROR_MS = 10 * 60_000;
const MAX_TRACKED_ORIGINS = 32;
const MAX_CREDENTIAL_LENGTH = 1_024;

/** The http(s) origin of `value`, or null. Userinfo never survives. */
export function httpOrigin(value: string | undefined | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

/** "Continue anyway" is for a dev server on this Mac: `localhost`,
 * `*.localhost`, 127.0.0.0/8 and `::1`. Never a LAN or public host. */
export function isLocalCertificateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1") {
    return true;
  }
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(octets?.slice(1).every((octet) => Number(octet) <= 255));
}

export function isLocalHttpsOrigin(origin: string | null): origin is string {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return url.protocol === "https:" && isLocalCertificateHost(url.hostname);
  } catch {
    return false;
  }
}

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_ORIGINS) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** HTTP basic/digest sign-in for one browsing context. A challenge is
 * cancelled at once (the page shows its 401) and reported; the person types
 * credentials into the tab's card, which arms them for that origin's next
 * challenge only. Chromium then caches them for the session itself. */
export class SignInGate {
  private readonly challenges = new Map<string, number>();
  private readonly credentials = new Map<
    string,
    { username: string; password: string; expiresAt: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /** Credentials to answer this challenge with, or null to cancel it and ask. */
  challenge(origin: string): { username: string; password: string } | null {
    const armed = this.credentials.get(origin);
    this.credentials.delete(origin);
    if (armed && armed.expiresAt > this.now()) {
      this.challenges.delete(origin);
      return { username: armed.username, password: armed.password };
    }
    remember(this.challenges, origin, this.now());
    return null;
  }

  /** Arms credentials only for an origin that asked recently. */
  provide(origin: string, username: unknown, password: unknown): boolean {
    const askedAt = this.challenges.get(origin);
    if (
      askedAt === undefined ||
      this.now() - askedAt > SIGN_IN_CHALLENGE_MS ||
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.length > MAX_CREDENTIAL_LENGTH ||
      password.length > MAX_CREDENTIAL_LENGTH
    ) {
      return false;
    }
    this.challenges.delete(origin);
    const armed = {
      username,
      password,
      expiresAt: this.now() + SIGN_IN_CREDENTIAL_MS,
    };
    remember(this.credentials, origin, armed);
    // Credentials no challenge used don't wait in memory past their window.
    const expire = setTimeout(() => {
      if (this.credentials.get(origin) === armed) {
        this.credentials.delete(origin);
      }
    }, SIGN_IN_CREDENTIAL_MS);
    expire.unref?.();
    return true;
  }

  /** Whether credentials are waiting for `origin`'s next challenge. */
  isArmed(origin: string): boolean {
    return this.credentials.has(origin);
  }

  clear(): void {
    this.challenges.clear();
    this.credentials.clear();
  }
}

/** Certificate errors are rejected (Chromium's default) unless the person
 * chose "Continue anyway" for that exact local origin and certificate after
 * seeing it fail. A new certificate for the same origin asks again. */
export class LocalCertificateAllowance {
  private readonly lastErrors = new Map<
    string,
    { fingerprint: string; at: number }
  >();
  private readonly allowed = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Whether to trust this certificate; records the error when not. */
  check(url: string, fingerprint: string): boolean {
    const origin = httpOrigin(url);
    if (!isLocalHttpsOrigin(origin) || !fingerprint) return false;
    if (this.allowed.has(`${origin}\u0000${fingerprint}`)) return true;
    remember(this.lastErrors, origin, { fingerprint, at: this.now() });
    return false;
  }

  /** The person's "Continue anyway" for a local origin that just failed. */
  allow(url: unknown): boolean {
    const origin = typeof url === "string" ? httpOrigin(url) : null;
    if (!isLocalHttpsOrigin(origin)) return false;
    const last = this.lastErrors.get(origin);
    if (!last || this.now() - last.at > CERTIFICATE_ERROR_MS) return false;
    this.lastErrors.delete(origin);
    this.allowed.add(`${origin}\u0000${last.fingerprint}`);
    while (this.allowed.size > MAX_TRACKED_ORIGINS) {
      const oldest = this.allowed.values().next().value as string | undefined;
      if (oldest === undefined) break;
      this.allowed.delete(oldest);
    }
    return true;
  }

  clear(): void {
    this.lastErrors.clear();
    this.allowed.clear();
  }
}

/** At most `limit` reports per `windowMs` for one page, so a page looping on
 * window.open or alert can't flood its tab with cards. */
export class NoticeThrottle {
  private stamps: number[] = [];

  constructor(
    private readonly limit = 5,
    private readonly windowMs = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  take(): boolean {
    const now = this.now();
    this.stamps = this.stamps.filter((stamp) => now - stamp < this.windowMs);
    if (this.stamps.length >= this.limit) return false;
    this.stamps.push(now);
    return true;
  }
}

export type PageDialogKind = "alert" | "confirm" | "prompt";

export function pageDialogToken(): string {
  return `zeros-dialog-${randomBytes(12).toString("hex")}:`;
}

/** Page dialogs are disabled in the agent's browser, so confirm() answers
 * Cancel and prompt() nothing without anyone seeing them. Electron reports
 * no event for a disabled dialog, so a main-world wrapper reports each call
 * on the console under a per-page token. The page can read and forge that
 * report; it can only make its own tab say what it asked, which it could do
 * by calling the dialog anyway. */
export function pageDialogReportScript(token: string): string {
  return `(() => {
  const token = ${JSON.stringify(token)};
  const marker = Symbol.for(token);
  if (window[marker]) return;
  window[marker] = true;
  const debug = console.debug.bind(console);
  for (const kind of ["alert", "confirm", "prompt"]) {
    const original = window[kind];
    if (typeof original !== "function") continue;
    window[kind] = function (message) {
      const answer = original.apply(this, arguments);
      try {
        debug(token + JSON.stringify({ kind, message: String(message ?? "").slice(0, 300) }));
      } catch {}
      return answer;
    };
  }
})();`;
}

export function parsePageDialogReport(
  token: string,
  consoleMessage: unknown,
): { dialog: PageDialogKind; message: string } | null {
  if (typeof consoleMessage !== "string" || !consoleMessage.startsWith(token)) {
    return null;
  }
  try {
    const value = JSON.parse(consoleMessage.slice(token.length)) as unknown;
    if (!value || typeof value !== "object") return null;
    const { kind, message } = value as { kind?: unknown; message?: unknown };
    if (
      (kind !== "alert" && kind !== "confirm" && kind !== "prompt") ||
      typeof message !== "string"
    ) {
      return null;
    }
    return {
      dialog: kind,
      message: message.replace(/\s+/g, " ").trim().slice(0, 300),
    };
  } catch {
    return null;
  }
}

/** A popup's address as the card shows and reopens it: http(s), no
 * credentials, bounded. */
export function popupNoticeUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    return url.href.length <= 2_048 ? url.href : null;
  } catch {
    return null;
  }
}

export function downloadNoticeId(): string {
  return `download-${randomBytes(12).toString("hex")}`;
}
