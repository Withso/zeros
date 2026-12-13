import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import {
  readPreferenceCache,
  subscribePreferenceCache,
  writePreferenceCache,
} from "../../platform/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.show_all_steps;
const listeners = new Set<() => void>();

/** Off unless explicitly turned on, including for older settings files. */
export function getShowAllSteps(): boolean {
  return readPreferenceCache(storageKey) === "true";
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setShowAllSteps(value: boolean): void {
  if (value === getShowAllSteps()) return;
  writePreferenceCache(storageKey, JSON.stringify(value));
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useShowAllSteps(): boolean {
  return useSyncExternalStore(subscribe, getShowAllSteps, getShowAllSteps);
}

subscribePreferenceCache(storageKey, emit);
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) emit();
  });
}
