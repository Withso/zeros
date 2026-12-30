import { useSyncExternalStore } from "react";

function changesPreference(key: string) {
  const listeners = new Set<() => void>();
  let snapshot = false;
  try {
    snapshot = localStorage.getItem(key) === "1";
  } catch {
    /* Storage unavailable. */
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  const getSnapshot = () => snapshot;
  function usePreference() {
    return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  }

  function set(next: boolean) {
    if (snapshot === next) return;
    snapshot = next;
    try {
      if (next) localStorage.setItem(key, "1");
      else localStorage.removeItem(key);
    } catch {
      /* Keep the in-memory choice for this session. */
    }
    for (const listener of listeners) listener();
  }

  return { usePreference, set };
}

export const { usePreference: useHideWhitespace, set: setHideWhitespace } =
  changesPreference("zeros:changes-hide-whitespace:v1");
export const { usePreference: useHideComments, set: setHideComments } =
  changesPreference("zeros:changes-hide-comments:v1");
