import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import { getStoredAuthUser, onStoredIdentityChange } from "../features/auth/auth-store";
import { readPreferenceCache, subscribePreferenceCache, writePreferenceCache } from "./personal-preferences";

/** A personal on/off merge preference from Settings › Git & PR › Merging, off unless explicitly turned on. */
function mergePreference(storageKey: string, perAccount = false) {
  // Older versions share one device preference. Keep that key for its first owner
  // and store other accounts’ choices separately on this device.
  const ownerKey = `${storageKey}.owner`;
  function key(bind = false) {
    if (!perAccount) return storageKey;
    const user = getStoredAuthUser();
    const account = user?.accountId ?? user?.sub;
    const owner = readPreferenceCache(ownerKey);
    if (!owner && bind && account) writePreferenceCache(ownerKey, account);
    return !owner || owner === account ? storageKey : `${storageKey}.account.${account ?? ""}`;
  }
  const listeners = new Set<() => void>();
  const get = () => readPreferenceCache(key()) === "true";
  const emit = () => {
    if (perAccount && get()) key(true);
    for (const listener of listeners) listener();
  };
  let unsubscribe: (() => void) | undefined;
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (perAccount && listeners.size === 1) {
      unsubscribe = onStoredIdentityChange(emit);
      if (get()) key(true);
    }
    return () => {
      listeners.delete(listener);
      if (!listeners.size) unsubscribe?.();
    };
  };
  subscribePreferenceCache(storageKey, emit);
  if (typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key === key() || event.key === ownerKey || event.key === null) emit();
    });
  }
  return {
    get,
    set(value: boolean) {
      if (value === get()) return;
      writePreferenceCache(key(true), JSON.stringify(value));
      emit();
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}

/** Delete a merged PR's head branch on GitHub after Zeros merges it. */
export const deleteBranchAfterMerge = mergePreference(PERSONAL_PREFERENCE_STORAGE.delete_branch_after_merge);
export const autoMergeWhenReady = mergePreference(PERSONAL_PREFERENCE_STORAGE.auto_merge_when_ready, true);
