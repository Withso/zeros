/** Persisted per active-selection key; the key is a compatibility contract. */
export const SHELL_TABS_STORAGE_PREFIX = "zeros:shell-tabs:v1:";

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
