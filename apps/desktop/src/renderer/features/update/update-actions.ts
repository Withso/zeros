// The app menu's Check for Updates arrives as a native event; other surfaces
// (the command palette) ask the same mounted handler through this signal.
const checkListeners = new Set<() => void>();

export function onUpdateCheckRequest(listener: () => void): () => void {
  checkListeners.add(listener);
  return () => {
    checkListeners.delete(listener);
  };
}

/** False when no update handler is mounted (no native updater). */
export function requestUpdateCheck(): boolean {
  if (checkListeners.size === 0) return false;
  for (const listener of checkListeners) listener();
  return true;
}

export function canRequestUpdateCheck(): boolean {
  return checkListeners.size > 0;
}
