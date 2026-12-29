import { useSyncExternalStore } from "react";
import { PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import { isMacPlatform } from "../../platform/mac";
import {
  readPreferenceCache,
  subscribePreferenceCache,
  writePreferenceCache,
} from "../../platform/personal-preferences";

export type SendKey = "enter" | "mod-enter";

const storageKey = PERSONAL_PREFERENCE_STORAGE.send_key;
const listeners = new Set<() => void>();

/** Enter is also the fallback for older settings files and invalid caches. */
export function getSendKey(): SendKey {
  return readPreferenceCache(storageKey) === '"mod-enter"' ? "mod-enter" : "enter";
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function setSendKey(value: SendKey): void {
  if (value === getSendKey()) return;
  writePreferenceCache(storageKey, JSON.stringify(value));
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useSendKey(): SendKey {
  return useSyncExternalStore(subscribe, getSendKey, getSendKey);
}

/** Whether Enter with these modifiers sends from a box of several lines. False: it adds a line. */
export function enterSends({ metaKey, ctrlKey }: Pick<KeyboardEvent, "metaKey" | "ctrlKey">): boolean {
  return metaKey || ctrlKey || getSendKey() === "enter";
}

/** What the key is called in a list of choices, on a key chip, in the shortcuts list, and for assistive tech. */
export function sendKeyNames(sendKey: SendKey): { label: string; glyph: string; written: string; aria: string } {
  if (sendKey === "enter") return { label: "Enter", glyph: "↵", written: "↵", aria: "Enter" };
  return isMacPlatform() ? { label: "⌘Enter", glyph: "⌘↵", written: "⌘↵", aria: "Meta+Enter" }
    : { label: "Ctrl+Enter", glyph: "Ctrl ↵", written: "⌃↵", aria: "Control+Enter" };
}

export const useSendKeyNames = () => sendKeyNames(useSendKey());

subscribePreferenceCache(storageKey, emit);
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === storageKey || event.key === null) emit();
  });
}
