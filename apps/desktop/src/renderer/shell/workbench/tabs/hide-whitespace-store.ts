// Changes' Hide whitespace is one app-wide view preference, like unified/split.

import { useSyncExternalStore } from "react";

const STORAGE_KEY = "zeros:changes-hide-whitespace:v1";
const listeners = new Set<() => void>();

function readPersisted(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return localStorage.getItem(STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let snapshot = readPersisted();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getHideWhitespace(): boolean {
  return snapshot;
}

export function useHideWhitespace(): boolean {
  return useSyncExternalStore(subscribe, getHideWhitespace, getHideWhitespace);
}

export function setHideWhitespace(next: boolean): void {
  if (snapshot === next) return;
  snapshot = next;
  try {
    if (next) localStorage.setItem(STORAGE_KEY, "1");
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* quota / private mode */
  }
  for (const listener of listeners) listener();
}

/** Test-only reset; also useful after replacing localStorage in a test realm. */
export function _resetHideWhitespaceForTests(): void {
  snapshot = readPersisted();
  listeners.clear();
}
