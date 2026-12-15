import { useEffect, useRef } from "react";
import { hasShortcutPriorityClaim } from "../features/agent/shortcut-priority";
import { useWorkspaceStore } from "../state/store";
import {
  gitShortcutsFor,
  matchGitShortcut,
  runGitShortcut,
  type GitShortcutTarget,
} from "./pr/git-shortcuts";

/** Git keys on the workspace page. They fire from the composer too (the
 *  chords type nothing); an editor or canvas that handles a chord first keeps it. */
export function useGitShortcutKeys(target: GitShortcutTarget | null): void {
  const latest = useRef(target);
  useEffect(() => {
    latest.current = target;
  });
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || hasShortcutPriorityClaim()) return;
      const kind = matchGitShortcut(event);
      if (!kind || useWorkspaceStore.getState().activePage !== "workspace") return;
      const current = latest.current;
      if (!current || !gitShortcutsFor(current).has(kind)) return;
      event.preventDefault();
      runGitShortcut(kind, current);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);
}
