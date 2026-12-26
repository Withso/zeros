// ──────────────────────────────────────────────────────────
// Settings back/forward — the Settings pages visited since Settings opened
// ──────────────────────────────────────────────────────────
//
// Shell decision 8 (Arun, 16 Dec): the title bar keeps Back and Forward on
// Settings. They step through the Settings pages opened this visit; Back on
// the first one leaves Settings for the page it came from, as "Back to app"
// does. The stack starts over each time Settings opens.

import { useSyncExternalStore } from "react";

export interface SettingsHistory {
  readonly entries: readonly string[];
  readonly index: number;
}

const EMPTY: SettingsHistory = { entries: [], index: -1 };
const LIMIT = 50;

/** Push a newly shown page, dropping forward entries; the same page is a no-op. */
export function recordSettingsPage(history: SettingsHistory, page: string): SettingsHistory {
  if (history.entries[history.index] === page) return history;
  const entries = [...history.entries.slice(0, history.index + 1), page].slice(-LIMIT);
  return { entries, index: entries.length - 1 };
}

let history = EMPTY;
const listeners = new Set<() => void>();
let open: ((page: string) => void) | null = null;
let leave: (() => void) | null = null;
let stepping = false;

function publish(next: SettingsHistory): void {
  if (next === history) return;
  history = next;
  for (const listener of [...listeners]) listener();
}

/** Settings opened on `page`: a new visit, so a new stack. */
export function startSettingsHistory(page: string): void {
  publish({ entries: [page], index: 0 });
}

/** Settings now shows `page`. A step's own update lands on its entry. */
export function showSettingsPage(page: string): void {
  if (stepping) return;
  publish(recordSettingsPage(history, page));
}

/** `gone` no longer exists and Settings shows `page` for it: Back must not land on it again. */
export function replaceSettingsPage(gone: string, page: string): void {
  if (!history.entries.includes(gone)) return;
  const entries = history.entries.slice(0, history.index + 1).filter(entry => entry !== gone);
  publish(recordSettingsPage({ entries, index: entries.length - 1 }, page));
}

/** The open Settings page registers how to show a page and how to leave. */
export function connectSettingsHistory(handlers: {
  open: (page: string) => void;
  leave: () => void;
}): () => void {
  open = handlers.open;
  leave = handlers.leave;
  return () => {
    if (open === handlers.open) open = null;
    if (leave === handlers.leave) leave = null;
  };
}

/** Back (-1) or forward (+1). Back from the first page leaves Settings. */
export function stepSettingsHistory(direction: -1 | 1): boolean {
  const index = history.index + direction;
  if (direction === -1 && index < 0) {
    if (!leave) return false;
    leave();
    return true;
  }
  const page = history.entries[index];
  if (page === undefined || !open) return false;
  stepping = true;
  try {
    open(page);
  } finally {
    stepping = false;
  }
  publish({ entries: history.entries, index });
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): SettingsHistory {
  return history;
}

export function useSettingsHistory(): SettingsHistory {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
