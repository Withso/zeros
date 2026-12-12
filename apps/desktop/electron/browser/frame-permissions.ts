// Camera and microphone asks from Browser preview frames in the main window
// (ipc/iframe-frame-asks.ts). Chromium's callback waits here until the person
// answers the tab's card, and every exit (Deny, close, timeout, the page
// leaving, the window closing) answers it exactly once. Location and
// notifications are never granted to a page; the tab only says so.

import { randomBytes } from "node:crypto";

import { BROWSER_APPROVAL_TIMEOUT_MS } from "./confirmations";
import { NoticeThrottle } from "./page-notices";

export type FrameMediaKind = "camera" | "microphone";
export type FrameBlockedKind = FrameMediaKind | "location" | "notifications";

const MEDIA_KINDS: readonly FrameMediaKind[] = ["camera", "microphone"];
const MAX_TRACKED_SITES = 64;
const MAX_PENDING_ASKS = 16;
const MAX_CALLBACKS_PER_ASK = 8;
const BLOCKED_NOTICE_INTERVAL_MS = 60_000;

export type ClassifiedFramePermission =
  | { kind: "media"; kinds: FrameMediaKind[] }
  | { kind: "blocked"; blocked: "location" | "notifications" };

/** What a preview frame's request asks for; null for anything a page never
 * gets from a Browser tab (screen capture, devices, clipboard, …). */
export function classifyFramePermission(
  permission: string,
  mediaTypes: unknown,
): ClassifiedFramePermission | null {
  if (permission === "media") {
    if (!Array.isArray(mediaTypes) || mediaTypes.length === 0) return null;
    const asked = new Set<FrameMediaKind>();
    for (const type of mediaTypes) {
      if (type === "video") asked.add("camera");
      else if (type === "audio") asked.add("microphone");
      else return null;
    }
    return { kind: "media", kinds: MEDIA_KINDS.filter((kind) => asked.has(kind)) };
  }
  if (permission === "geolocation" || permission === "geolocation-approximate") {
    return { kind: "blocked", blocked: "location" };
  }
  if (permission === "notifications") return { kind: "blocked", blocked: "notifications" };
  return null;
}

export function isFrameMediaKind(value: unknown): value is FrameMediaKind {
  return value === "camera" || value === "microphone";
}

function bounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_TRACKED_SITES) {
    const oldest = map.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/** Per-site answers, in memory only. An Allow lasts until the app quits or
 * the person clears cookies or cache; a Deny (or no answer) lasts until that
 * site's page loads again, so a page can't ask over and over. */
export class FrameSitePermissions {
  private readonly allowed = new Map<string, Set<FrameMediaKind>>();
  private readonly denied = new Map<string, Set<FrameMediaKind>>();

  allows(origin: string, kinds: readonly FrameMediaKind[]): boolean {
    const allowed = this.allowed.get(origin);
    return kinds.length > 0 && kinds.every((kind) => allowed?.has(kind) === true);
  }

  denies(origin: string, kinds: readonly FrameMediaKind[]): boolean {
    const denied = this.denied.get(origin);
    return kinds.some((kind) => denied?.has(kind) === true);
  }

  allow(origin: string, kinds: readonly FrameMediaKind[]): void {
    bounded(this.allowed, origin, new Set([...(this.allowed.get(origin) ?? []), ...kinds]));
    const denied = this.denied.get(origin);
    for (const kind of kinds) denied?.delete(kind);
  }

  deny(origin: string, kinds: readonly FrameMediaKind[]): void {
    bounded(this.denied, origin, new Set([...(this.denied.get(origin) ?? []), ...kinds]));
  }

  /** The site's page loaded again: it may ask again. */
  pageLoaded(origin: string): void {
    this.denied.delete(origin);
  }

  clear(): void {
    this.allowed.clear();
    this.denied.clear();
  }
}

/** Shared by every main window for the app's lifetime; cleared with the
 * Browser's cookies or cache. */
export const frameSitePermissions = new FrameSitePermissions();

/** macOS privacy settings for Zeros itself. "denied" covers restricted. */
export interface FrameMediaSystemAccess {
  status(kind: FrameMediaKind): "granted" | "denied" | "not-determined";
  /** Shows the system prompt; resolves whether Zeros may use the device. */
  ask(kind: FrameMediaKind): Promise<boolean>;
}

export interface FramePermissionAskEvent {
  id: string;
  origin: string;
  kinds: FrameMediaKind[];
  frameNames: string[];
}

export interface FramePermissionBlockedEvent {
  origin: string;
  kinds: FrameBlockedKind[];
  /** `system`: macOS doesn't let Zeros use the device. `page`: Zeros never
   * gives this to a page. */
  reason: "system" | "page";
  frameNames: string[];
}

interface PendingAsk {
  id: string;
  origin: string;
  kinds: Set<FrameMediaKind>;
  frameNames: string[];
  callbacks: Array<{ kinds: FrameMediaKind[]; callback: (granted: boolean) => void }>;
  timer: ReturnType<typeof setTimeout>;
  answering: boolean;
}

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

/** One window's pending asks: at most one per site, however often the page
 * asks; each Chromium callback is answered exactly once. */
export class FramePermissionAsks {
  private readonly asks = new Map<string, PendingAsk>();
  private readonly throttles = new Map<string, NoticeThrottle>();
  private readonly blockedShownAt = new Map<string, number>();
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly options: {
      sites: FrameSitePermissions;
      system: FrameMediaSystemAccess | null;
      onAsk: (event: FramePermissionAskEvent) => void;
      onSettled: (id: string) => void;
      onBlocked: (event: FramePermissionBlockedEvent) => void;
      timeoutMs?: number;
      now?: () => number;
    },
  ) {
    this.timeoutMs = options.timeoutMs ?? BROWSER_APPROVAL_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** Answers a check: true only for a kind this site was allowed and macOS
   * still lets Zeros use. */
  allows(origin: string, kind: FrameMediaKind): boolean {
    return (
      this.options.system?.status(kind) !== "denied" &&
      this.options.sites.allows(origin, [kind])
    );
  }

  request(input: {
    origin: string;
    kinds: FrameMediaKind[];
    frameNames: string[];
    callback: (granted: boolean) => void;
  }): void {
    const { origin, kinds, frameNames, callback } = input;
    if (kinds.length === 0 || frameNames.length === 0) {
      callback(false);
      return;
    }
    const systemDenied = kinds.filter(
      (kind) => this.options.system?.status(kind) === "denied",
    );
    if (systemDenied.length > 0) {
      callback(false);
      this.blocked({ origin, kinds: systemDenied, reason: "system", frameNames });
      return;
    }
    if (this.options.sites.allows(origin, kinds)) {
      callback(true);
      return;
    }
    if (this.options.sites.denies(origin, kinds)) {
      callback(false);
      return;
    }
    const pending = this.asks.get(origin);
    if (pending) {
      if (pending.callbacks.length >= MAX_CALLBACKS_PER_ASK) {
        callback(false);
        return;
      }
      pending.callbacks.push({ kinds, callback });
      const before = pending.kinds.size;
      for (const kind of kinds) pending.kinds.add(kind);
      const names = [...new Set([...pending.frameNames, ...frameNames])];
      const namesChanged = !sameNames(names, pending.frameNames);
      pending.frameNames = names;
      if (pending.kinds.size !== before || namesChanged) this.options.onAsk(this.snapshot(pending));
      return;
    }
    if (this.asks.size >= MAX_PENDING_ASKS || !this.throttle(origin).take()) {
      callback(false);
      return;
    }
    const ask: PendingAsk = {
      id: `frame-permission-${randomBytes(12).toString("hex")}`,
      origin,
      kinds: new Set(kinds),
      frameNames: [...new Set(frameNames)],
      callbacks: [{ kinds, callback }],
      timer: setTimeout(() => {
        // No answer is a Deny until the page loads again.
        this.options.sites.deny(origin, [...ask.kinds]);
        this.settle(ask, false);
      }, this.timeoutMs),
      answering: false,
    };
    ask.timer.unref?.();
    this.asks.set(origin, ask);
    this.options.onAsk(this.snapshot(ask));
  }

  /** Location or notifications from a page: denied, and the tab says so at
   * most once a minute per site. */
  blocked(event: FramePermissionBlockedEvent): void {
    const key = `${event.reason}\u0000${event.origin}\u0000${event.kinds.join(",")}`;
    const last = this.blockedShownAt.get(key);
    const now = this.now();
    if (last !== undefined && now - last < BLOCKED_NOTICE_INTERVAL_MS) return;
    bounded(this.blockedShownAt, key, now);
    this.options.onBlocked(event);
  }

  /** The person's answer to the card that showed `shown`. Resolves false
   * when the ask is gone (answered elsewhere, timed out, page left). */
  async answer(id: unknown, allow: unknown, shown: unknown): Promise<boolean> {
    if (typeof id !== "string" || typeof allow !== "boolean") return false;
    const ask = [...this.asks.values()].find((candidate) => candidate.id === id);
    if (!ask || ask.answering) return false;
    if (!allow) {
      this.options.sites.deny(ask.origin, [...ask.kinds]);
      this.settle(ask, false);
      return true;
    }
    // Allow grants only what the card said; a kind the page added while the
    // card was on its way is denied.
    if (
      !Array.isArray(shown) ||
      shown.length === 0 ||
      shown.length > MEDIA_KINDS.length ||
      !shown.every((kind) => isFrameMediaKind(kind) && ask.kinds.has(kind))
    ) {
      return false;
    }
    const kinds = MEDIA_KINDS.filter((kind) => shown.includes(kind));
    ask.answering = true;
    const refused: FrameMediaKind[] = [];
    for (const kind of kinds) {
      const system = this.options.system;
      const status = system?.status(kind);
      if (status === "denied") refused.push(kind);
      else if (status === "not-determined" && !(await system!.ask(kind).catch(() => false))) {
        refused.push(kind);
      }
    }
    if (this.asks.get(ask.origin) !== ask) return false;
    if (refused.length > 0) {
      this.settle(ask, false);
      this.blocked({
        origin: ask.origin,
        kinds: refused,
        reason: "system",
        frameNames: ask.frameNames,
      });
      return true;
    }
    this.options.sites.allow(ask.origin, kinds);
    this.settle(ask, (requested) => this.options.sites.allows(ask.origin, requested));
    return true;
  }

  /** Which Browser frames show each pending site now. An ask whose site no
   * frame shows any more (tab closed, page navigated away) is denied. */
  framesChanged(framesShowing: (origin: string) => string[]): void {
    for (const ask of [...this.asks.values()]) {
      const names = [...new Set(framesShowing(ask.origin))];
      if (names.length === 0) {
        this.settle(ask, false);
      } else if (!sameNames(names, ask.frameNames)) {
        ask.frameNames = names;
        this.options.onAsk(this.snapshot(ask));
      }
    }
  }

  pageLoaded(origin: string): void {
    this.options.sites.pageLoaded(origin);
  }

  get pendingCount(): number {
    return this.asks.size;
  }

  /** The window closed: every waiting page hears no. */
  dispose(): void {
    for (const ask of [...this.asks.values()]) this.settle(ask, false);
    this.throttles.clear();
    this.blockedShownAt.clear();
  }

  private throttle(origin: string): NoticeThrottle {
    let throttle = this.throttles.get(origin);
    if (!throttle) {
      // A page reloading itself to ask again gets five cards a minute.
      throttle = new NoticeThrottle(5, 60_000, this.now);
      bounded(this.throttles, origin, throttle);
    }
    return throttle;
  }

  private settle(
    ask: PendingAsk,
    granted: boolean | ((kinds: FrameMediaKind[]) => boolean),
  ): void {
    if (this.asks.get(ask.origin) !== ask) return;
    clearTimeout(ask.timer);
    this.asks.delete(ask.origin);
    const callbacks = ask.callbacks.splice(0);
    for (const { kinds, callback } of callbacks) {
      callback(typeof granted === "function" ? granted(kinds) : granted);
    }
    this.options.onSettled(ask.id);
  }

  private snapshot(ask: PendingAsk): FramePermissionAskEvent {
    return {
      id: ask.id,
      origin: ask.origin,
      kinds: MEDIA_KINDS.filter((kind) => ask.kinds.has(kind)),
      frameNames: [...ask.frameNames],
    };
  }
}
