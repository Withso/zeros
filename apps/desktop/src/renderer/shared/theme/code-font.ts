import { useSyncExternalStore } from "react";
import { codeFontPreferenceSchema, PERSONAL_PREFERENCE_STORAGE } from "@zeros/protocol/personal-preferences";
import { readPreferenceCache, subscribePreferenceCache, writePreferenceCache } from "../../platform/personal-preferences";

const key = PERSONAL_PREFERENCE_STORAGE.code_font;
const listeners = new Set<() => void>();
let family: string | null = null;
let revision = 0;
let available = true;

function followCache() {
  let next: string | null = null;
  try {
    next = codeFontPreferenceSchema.safeParse(JSON.parse(readPreferenceCache(key) ?? "null")).data?.family ?? null;
  } catch {
    // A malformed paint cache is equivalent to the default.
  }
  if (next === family) return;
  family = next;
  available = true;
  apply();
}

// Availability changes during a session. Never persist a missing result
// that could hide a font installed while the app was closed.
const channel = typeof window !== "undefined" && window.BroadcastChannel ? new BroadcastChannel(key) : null;
channel?.addEventListener("message", ({ data }) => updateAvailability(data.family, data.installed));

export function reportCodeFontAvailability(checked: string, installed: boolean) {
  channel?.postMessage({ family: checked, installed });
  updateAvailability(checked, installed);
}

function updateAvailability(checked: string, installed: boolean) {
  if (family !== checked || available === installed) return;
  available = installed;
  apply();
}

function apply() {
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (family && available) {
      root.style.setProperty("--code-family", JSON.stringify(family));
      root.setAttribute("data-code-font", "");
    } else {
      root.style.removeProperty("--code-family");
      root.removeAttribute("data-code-font");
    }
  }
  revision++;
  for (const listener of listeners) listener();
}

export function setCodeFont(value: string | null) {
  const next = value === null ? null : codeFontPreferenceSchema.safeParse({ v: 1, family: value }).data;
  writePreferenceCache(key, next ? JSON.stringify(next) : null);
  followCache();
}

export function getCodeFont() {
  return family;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useCodeFont() {
  useCodeFontRevision();
  return { family, available };
}

const getRevision = () => revision;
export function useCodeFontRevision() {
  return useSyncExternalStore(subscribe, getRevision, getRevision);
}

followCache();
subscribePreferenceCache(key, followCache);
if (typeof window !== "undefined") {
  window.addEventListener("storage", event => {
    if (event.key === key) followCache();
  });
}
