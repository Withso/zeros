import { useMemo } from "react";

import { resolveTokenValue } from "../../shared/theme/resolve-tokens";
import { useAppThemeRevision } from "../../shared/theme/use-theme-variant";

/** Token values main paints into an agent-owned page: the working glow and
 * cursor (`--accent`) and the waiting glow (`--yellow-text`). A page cannot
 * read the app's CSS variables, so they travel as resolved colours. */
export interface BrowserAgentColors {
  accent: string;
  waiting: string;
}

export function readBrowserAgentColors(
  resolve: (name: string) => string | null = resolveTokenValue,
): BrowserAgentColors | null {
  const accent = resolve("--accent");
  const waiting = resolve("--yellow-text");
  if (!accent || !waiting) return null;
  return {
    accent: accent.replace(/\s+/g, " "),
    waiting: waiting.replace(/\s+/g, " "),
  };
}

/** Re-read on every theme repaint, so a light/dark switch reaches open
 * pages. */
export function useBrowserAgentColors(): BrowserAgentColors | null {
  const revision = useAppThemeRevision();
  const colors = useMemo(() => {
    // Reading the revision re-resolves the tokens after each theme repaint.
    void revision;
    return readBrowserAgentColors();
  }, [revision]);
  const accent = colors?.accent;
  const waiting = colors?.waiting;
  return useMemo(
    () => (accent && waiting ? { accent, waiting } : null),
    [accent, waiting],
  );
}
