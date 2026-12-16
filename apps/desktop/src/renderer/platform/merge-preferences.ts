import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import { readPreferenceCache, subscribePreferenceCache, writePreferenceCache } from "./personal-preferences";

/** A personal on/off merge preference from Settings › Git & PR › Merging, off unless explicitly turned on. */
function mergePreference(storageKey: string) {
  const listeners = new Set<() => void>();
  const get = () => readPreferenceCache(storageKey) === "true";
  const emit = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  subscribePreferenceCache(storageKey, emit);
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key === storageKey || event.key === null) emit();
    });
  }
  return {
    get,
    set(value: boolean) {
      if (value === get()) return;
      writePreferenceCache(storageKey, JSON.stringify(value));
      emit();
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}

/** Delete a merged PR's head branch on GitHub after Zeros merges it. */
export const deleteBranchAfterMerge = mergePreference(PERSONAL_PREFERENCE_STORAGE.delete_branch_after_merge);
/** Offer Merge when ready (GitHub auto-merge) while required checks run. */
export const autoMergeWhenReady = mergePreference(PERSONAL_PREFERENCE_STORAGE.auto_merge_when_ready);
