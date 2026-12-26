import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import {
  readPreferenceCache,
  subscribePreferenceCache,
  writePreferenceCache,
} from "../../platform/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.resume_at_limit_reset;
const listeners = new Set<() => void>();

/** Off unless explicitly turned on: resuming spends the plan with nobody there. */
export function getResumeAtLimitReset(): boolean {
  return readPreferenceCache(storageKey) === "true";
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setResumeAtLimitReset(value: boolean): void {
  if (value === getResumeAtLimitReset()) return;
  writePreferenceCache(storageKey, JSON.stringify(value));
  emit();
}

export function subscribeResumeAtLimitReset(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useResumeAtLimitReset(): boolean {
  return useSyncExternalStore(subscribeResumeAtLimitReset, getResumeAtLimitReset, getResumeAtLimitReset);
}

subscribePreferenceCache(storageKey, emit);
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) emit();
  });
}
