import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import {
  terminalScrollbackBytes,
  type TerminalScrollbackBytes,
} from "@zeros/protocol/terminal-scrollback";
import {
  readPreferenceCache,
  subscribePreferenceCache,
  writePreferenceCache,
} from "../../platform/personal-preferences";

const storageKey = PERSONAL_PREFERENCE_STORAGE.terminal_scrollback_bytes;
const listeners = new Set<() => void>();

/** Older settings files and unknown sizes read as the default. */
export function getTerminalScrollbackBytes(): TerminalScrollbackBytes {
  const raw = readPreferenceCache(storageKey);
  return terminalScrollbackBytes(raw === null ? undefined : Number(raw));
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setTerminalScrollbackBytes(value: TerminalScrollbackBytes): void {
  if (value === getTerminalScrollbackBytes()) return;
  writePreferenceCache(storageKey, JSON.stringify(value));
  emit();
}

export function subscribeTerminalScrollbackBytes(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useTerminalScrollbackBytes(): TerminalScrollbackBytes {
  return useSyncExternalStore(subscribeTerminalScrollbackBytes, getTerminalScrollbackBytes, getTerminalScrollbackBytes);
}

subscribePreferenceCache(storageKey, emit);
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === storageKey || event.key === null) emit();
  });
}
