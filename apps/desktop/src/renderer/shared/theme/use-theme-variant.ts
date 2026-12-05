// ──────────────────────────────────────────────────────────
// Theme subscriptions for JS-rendered surfaces
// ──────────────────────────────────────────────────────────
//
// useThemeVariant returns resolved dark/light appearance and is appropriate
// for polarity decisions such as code-theme filtering. useAppThemeRevision
// changes whenever painted token values may have changed (mode or a generated
// colour theme); canvas/xterm surfaces that read concrete token VALUES key
// their re-resolve on it. Regular DOM styling should keep using var(--…),
// which re-themes with zero JS.
// ──────────────────────────────────────────────────────────

import { useSyncExternalStore } from "react";
import { getAppThemeRevision, getVariant, subscribe } from "./store";
import type { ThemeVariant } from "./prefs";

export function useThemeVariant(): ThemeVariant {
  return useSyncExternalStore(subscribe, getVariant, getVariant);
}

export function useAppThemeRevision(): number {
  return useSyncExternalStore(subscribe, getAppThemeRevision, getAppThemeRevision);
}
