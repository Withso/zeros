import { parseShellTabs, serializeShellTabs } from "./shell-tabs-model";

/** Persisted per active-selection key; the key is a compatibility contract. */
export const SHELL_TABS_STORAGE_PREFIX = "zeros:shell-tabs:v1:";

/** Drops from every saved strip what may not come back any more. */
export function rewriteSavedShellTabs(): void {
  try {
    const keys = Array.from({ length: localStorage.length }, (_, at) => localStorage.key(at)).filter((key) => key?.startsWith(SHELL_TABS_STORAGE_PREFIX));
    for (const key of keys) {
      const raw = localStorage.getItem(key!);
      if (raw?.includes("remote:")) localStorage.setItem(key!, serializeShellTabs(parseShellTabs(raw)));
    }
  } catch {
    /* persistence is best-effort */
  }
}

/** The first saved strip among `from` becomes `to`'s, unless it has its own. */
export function adoptShellTabs(from: readonly string[], to: string): void {
  try {
    if (localStorage.getItem(SHELL_TABS_STORAGE_PREFIX + to) !== null) return;
    for (const key of from) {
      const raw = localStorage.getItem(SHELL_TABS_STORAGE_PREFIX + key);
      if (raw === null) continue;
      localStorage.setItem(SHELL_TABS_STORAGE_PREFIX + to, raw);
      return;
    }
  } catch {
    /* persistence is best-effort */
  }
}
