// The command palette's Run row asks the workspace's mounted ⌘R handler,
// which owns the default action and its start-or-reveal rule.
let target: (() => void) | null = null;

export function setRunShortcutTarget(run: (() => void) | null): () => void {
  target = run;
  return () => {
    if (target === run) target = null;
  };
}

/** Whether the active workspace has a default run action to start or reveal. */
export function canRequestRun(): boolean {
  return target !== null;
}

export function requestRun(): boolean {
  if (!target) return false;
  target();
  return true;
}
