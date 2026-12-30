import { useRepositoryOrigin } from "../features/repositories/use-repository-remote";
import { useEffect, useRef } from "react";
import { hasShortcutPriorityClaim } from "../features/agent/shortcut-priority";
import { onShortcut } from "../state/shortcuts";
import { useWorkspaceStore } from "../state/store";
import { GIT_SHORTCUTS, gitShortcutsFor, runGitShortcut, type GitShortcut, type GitShortcutTarget } from "./pr/git-shortcuts";

export function useGitShortcutTarget(target: GitShortcutTarget | null, active = true): GitShortcutTarget | null {
  const { remoteUrl } = useRepositoryOrigin(target?.workspace.repoRoot, target?.originUrl ?? null, active);
  return target && remoteUrl !== target.originUrl ? { ...target, originUrl: remoteUrl } : target;
}

/** Git keys on the workspace page. They fire from the composer too (the
 *  chords type nothing); an editor or canvas that handles a chord first keeps it. */
export function useGitShortcutKeys(target: GitShortcutTarget | null): void {
  const latest = useRef(target);
  useEffect(() => {
    latest.current = target;
  });
  useEffect(() => {
    const offs = (Object.keys(GIT_SHORTCUTS) as GitShortcut[]).map((kind) =>
      onShortcut(`git-${kind}`, () => runGitShortcut(kind, latest.current), {
        once: true,
        when: () => !hasShortcutPriorityClaim() && useWorkspaceStore.getState().activePage === "workspace" &&
          gitShortcutsFor(latest.current).has(kind),
      }));
    return () => offs.forEach((off) => off());
  }, []);
}
