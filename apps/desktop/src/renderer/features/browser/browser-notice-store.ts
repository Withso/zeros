// Every notice a Browser tab shows lives here, keyed by its host: the tab
// itself (`browserNoticeTabHost`) or, for an agent tab, its conversation
// (`browserNoticeConversationHost`), so main-process events reach the tab
// even while it isn't mounted. The tab's frame renders one stack of them.

import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import type {
  BrowserBottomCardAction,
  BrowserBottomCardTone,
} from "./browser-bottom-card";

export interface BrowserNotice {
  /** Same id, same notice: showing it again updates it in place. */
  id: string;
  tone: BrowserBottomCardTone;
  icon?: LucideIcon;
  title: string;
  description?: string;
  /** Nothing of the words is cut: they end with a site. */
  whole?: boolean;
  /** Replaces the description, for a card that asks for input. */
  body?: ReactNode;
  actions?:
    | readonly [BrowserBottomCardAction]
    | readonly [BrowserBottomCardAction, BrowserBottomCardAction];
  /** False for a status that ends on its own, such as "Starting…". */
  closable?: boolean;
  /** Feedback leaves after this long; errors and asks stay. */
  autoDismissMs?: number;
  /** Something waits for its answer, so newer cards never push it out. */
  asks?: boolean;
  /** Runs when the person closes the card (not when its owner removes it). */
  onClose?: () => void;
}

export interface StoredBrowserNotice extends BrowserNotice {
  host: string;
  sequence: number;
}

export const BROWSER_FEEDBACK_MS = 4_000;
const MAX_NOTICES_PER_HOST = 20;
const MAX_HOSTS = 64;
const EMPTY: readonly StoredBrowserNotice[] = [];

let sequence = 0;
const hosts = new Map<string, readonly StoredBrowserNotice[]>();
const listeners = new Map<string, Set<() => void>>();
/** Feedback time runs here rather than in its card: a card unmounts while its
 * tab is hidden, and a timer kept by the card would start over when the tab
 * shows again, bringing back feedback whose time already ran out. */
const feedbackTimers = new Map<
  string,
  Map<string, { ms: number; timer: ReturnType<typeof setTimeout> }>
>();

export function browserNoticeTabHost(scope: string, tabId: string): string {
  return JSON.stringify(["tab", scope, tabId]);
}

export function browserNoticeConversationHost(conversationId: string): string {
  return JSON.stringify(["conversation", conversationId]);
}

function notify(host: string): void {
  for (const listener of listeners.get(host) ?? []) listener();
}

function write(host: string, next: readonly StoredBrowserNotice[]): void {
  hosts.delete(host);
  if (next.length > 0) hosts.set(host, next);
  pruneFeedbackTimers(host, next);
  while (hosts.size > MAX_HOSTS) {
    const oldest = [...hosts].find(([, notices]) => !notices.some(({ asks }) => asks))?.[0] ?? hosts.keys().next().value;
    if (oldest === undefined) break;
    hosts.delete(oldest);
    pruneFeedbackTimers(oldest, EMPTY);
    notify(oldest);
  }
  notify(host);
}

/** Stops the time of notices that left, or whose feedback time changed. */
function pruneFeedbackTimers(host: string, notices: readonly StoredBrowserNotice[]): void {
  const timers = feedbackTimers.get(host);
  if (!timers) return;
  for (const [id, entry] of timers) {
    if (notices.some((notice) => notice.id === id && notice.autoDismissMs === entry.ms)) continue;
    clearTimeout(entry.timer);
    timers.delete(id);
  }
  if (timers.size === 0) feedbackTimers.delete(host);
}

/** What the person sees; handlers can change without a re-render. */
function signature(notice: BrowserNotice): string {
  return JSON.stringify([
    notice.tone,
    notice.title,
    notice.description,
    notice.whole,
    notice.closable,
    notice.autoDismissMs,
    notice.actions?.map((action) => [
      action.label,
      action.variant,
      action.loading,
      action.disabled,
    ]),
  ]);
}

/** Adds a notice on top, or updates the one with its id where it is. A
 * notice with a `body` always re-renders, since its content is React's. */
export function showBrowserNotice(host: string, notice: BrowserNotice): void {
  const current = hosts.get(host) ?? EMPTY;
  const index = current.findIndex((entry) => entry.id === notice.id);
  if (index >= 0) {
    const existing = current[index]!;
    const unchanged =
      notice.body === undefined &&
      existing.body === undefined &&
      signature(existing) === signature(notice);
    const updated: StoredBrowserNotice = {
      ...notice,
      host,
      sequence: existing.sequence,
    };
    if (unchanged) {
      // Keep the snapshot stable; only the latest handlers matter.
      (current as StoredBrowserNotice[])[index] = updated;
      return;
    }
    const next = [...current];
    next[index] = updated;
    write(host, next);
    return;
  }
  const next = [...current, { ...notice, host, sequence: ++sequence }];
  while (next.length > MAX_NOTICES_PER_HOST) next.splice(Math.max(0, next.findIndex(({ asks }) => !asks)), 1);
  write(host, next);
}

export function dismissBrowserNotice(host: string, id: string): void {
  const current = hosts.get(host);
  if (!current?.some((entry) => entry.id === id)) return;
  write(
    host,
    current.filter((entry) => entry.id !== id),
  );
}

/** Removes every notice of a host whose id matches. */
export function dismissBrowserNotices(
  host: string,
  matches: (id: string) => boolean,
): void {
  const current = hosts.get(host);
  if (!current?.some((entry) => matches(entry.id))) return;
  write(
    host,
    current.filter((entry) => !matches(entry.id)),
  );
}

export function browserNotices(host: string): readonly StoredBrowserNotice[] {
  return hosts.get(host) ?? EMPTY;
}

function latest(host: string, id: string): StoredBrowserNotice | undefined {
  return hosts.get(host)?.find((entry) => entry.id === id);
}

/** Runs the newest handler of a shown notice's action. */
export function runBrowserNoticeAction(
  host: string,
  id: string,
  index: number,
): void {
  latest(host, id)?.actions?.[index]?.onClick();
}

/** The person closed a card: its owner hears it, then it goes. */
export function closeBrowserNotice(host: string, id: string): void {
  const notice = latest(host, id);
  if (!notice) return;
  dismissBrowserNotice(host, id);
  notice.onClose?.();
}

/** Starts a shown feedback notice's time, unless it is already running: it
 * keeps running while the card is off screen, then the notice closes. */
export function startBrowserNoticeTimer(host: string, id: string): void {
  const ms = latest(host, id)?.autoDismissMs;
  if (!ms) return;
  let timers = feedbackTimers.get(host);
  if (timers?.get(id)?.ms === ms) return;
  if (!timers) {
    timers = new Map();
    feedbackTimers.set(host, timers);
  }
  const timer = setTimeout(() => {
    feedbackTimers.get(host)?.delete(id);
    closeBrowserNotice(host, id);
  }, ms);
  timers.set(id, { ms, timer });
}

/** Holds a feedback notice while the person is on it; its next start gives
 * it its whole time again. */
export function holdBrowserNoticeTimer(host: string, id: string): void {
  const timers = feedbackTimers.get(host);
  const entry = timers?.get(id);
  if (!timers || !entry) return;
  clearTimeout(entry.timer);
  timers.delete(id);
  if (timers.size === 0) feedbackTimers.delete(host);
}

function subscribe(host: string, listener: () => void): () => void {
  let set = listeners.get(host);
  if (!set) {
    set = new Set();
    listeners.set(host, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(host);
  };
}

function useHostNotices(host: string | null): readonly StoredBrowserNotice[] {
  return useSyncExternalStore(
    (listener) => (host ? subscribe(host, listener) : () => undefined),
    () => (host ? (hosts.get(host) ?? EMPTY) : EMPTY),
    () => EMPTY,
  );
}

/** The notices of up to two hosts, newest first. */
export function useBrowserNotices(
  host: string,
  secondHost: string | null = null,
): StoredBrowserNotice[] {
  const first = useHostNotices(host);
  const second = useHostNotices(secondHost);
  const merged = useRef<{
    first: readonly StoredBrowserNotice[];
    second: readonly StoredBrowserNotice[];
    value: StoredBrowserNotice[];
  } | null>(null);
  if (
    !merged.current ||
    merged.current.first !== first ||
    merged.current.second !== second
  ) {
    merged.current = {
      first,
      second,
      value: [...first, ...second].sort(
        (left, right) => right.sequence - left.sequence,
      ),
    };
  }
  return merged.current.value;
}

/** Shows `notice` while it is non-null and the caller is mounted. Once the
 * person closes it, it stays closed until its id changes. */
export function useBrowserNotice(
  host: string | null,
  notice: BrowserNotice | null,
): void {
  const id = notice?.id ?? null;
  const closed = useRef<string | null>(null);
  useLayoutEffect(() => {
    closed.current = null;
    if (!host || !id) return;
    return () => dismissBrowserNotice(host, id);
  }, [host, id]);
  useLayoutEffect(() => {
    if (!host || !notice) return;
    const key = `${host}\u0000${notice.id}`;
    if (closed.current === key) return;
    showBrowserNotice(host, {
      ...notice,
      onClose: () => {
        closed.current = key;
        notice.onClose?.();
      },
    });
  });
}

/** Collapsed stack height and whether it is spread, per tab host, so an
 * agent tab can make room for the cards over its native page. */
export interface BrowserNoticeLayout {
  height: number;
  spread: boolean;
}

const NO_LAYOUT: BrowserNoticeLayout = { height: 0, spread: false };
const layouts = new Map<string, BrowserNoticeLayout>();
const layoutListeners = new Map<string, Set<() => void>>();

export function publishBrowserNoticeLayout(
  host: string,
  layout: BrowserNoticeLayout,
): void {
  const current = layouts.get(host) ?? NO_LAYOUT;
  if (current.height === layout.height && current.spread === layout.spread) {
    return;
  }
  layouts.delete(host);
  if (layout.height > 0 || layout.spread) layouts.set(host, layout);
  while (layouts.size > MAX_HOSTS) {
    const oldest = layouts.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    layouts.delete(oldest);
  }
  for (const listener of layoutListeners.get(host) ?? []) listener();
}

export function useBrowserNoticeLayout(host: string): BrowserNoticeLayout {
  return useSyncExternalStore(
    (listener) => {
      let set = layoutListeners.get(host);
      if (!set) {
        set = new Set();
        layoutListeners.set(host, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) layoutListeners.delete(host);
      };
    },
    () => layouts.get(host) ?? NO_LAYOUT,
    () => NO_LAYOUT,
  );
}

/** Room something else of the tab keeps at the bottom edge (an agent's pill
 * drawn in the page area): the stack sits that far up, cards 8px above it.
 * The largest inset of a host wins. */
const insets = new Map<string, Map<symbol, number>>();
const insetListeners = new Map<string, Set<() => void>>();

function browserNoticeInset(host: string): number {
  let inset = 0;
  for (const value of insets.get(host)?.values() ?? []) {
    inset = Math.max(inset, value);
  }
  return inset;
}

function setInset(host: string, key: symbol, px: number | null): void {
  const before = browserNoticeInset(host);
  let entries = insets.get(host);
  if (px === null || px <= 0) {
    entries?.delete(key);
    if (entries?.size === 0) insets.delete(host);
  } else {
    if (!entries) {
      entries = new Map();
      insets.set(host, entries);
    }
    entries.set(key, Math.ceil(px));
  }
  if (browserNoticeInset(host) === before) return;
  for (const listener of insetListeners.get(host) ?? []) listener();
}

/** Keeps `px` (the owner's height plus the 8px gap) clear under the tab's
 * cards while mounted and non-null. */
export function useBrowserNoticeInset(host: string | null, px: number | null): void {
  const key = useRef<symbol | null>(null);
  key.current ??= Symbol("browser-notice-inset");
  useLayoutEffect(() => {
    if (!host) return;
    const token = key.current!;
    setInset(host, token, px);
    return () => setInset(host, token, null);
  }, [host, px]);
}

export function useBrowserNoticeStackInset(host: string): number {
  return useSyncExternalStore(
    (listener) => {
      let set = insetListeners.get(host);
      if (!set) {
        set = new Set();
        insetListeners.set(host, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) insetListeners.delete(host);
      };
    },
    () => browserNoticeInset(host),
    () => 0,
  );
}

/** Tests only. */
export function resetBrowserNoticesForTests(): void {
  for (const timers of feedbackTimers.values()) {
    for (const { timer } of timers.values()) clearTimeout(timer);
  }
  feedbackTimers.clear();
  hosts.clear();
  layouts.clear();
  insets.clear();
  sequence = 0;
}
