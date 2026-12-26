/** `tried` for every value a field, a color or a key shows live, `settled`
 * once the last one is saved or taken back. */
export type DesignValueChange = "tried" | "settled";

const listeners = new Map<string, Set<(change: DesignValueChange) => void>>();

/** Called by whoever previews a value of the selection. The painted outline
 * tells of a changed place or size, but not of a color or a font. */
export function tellDesignValueChange(workspaceId: string, change: DesignValueChange): void {
  for (const listener of [...listeners.get(workspaceId) ?? []]) listener(change);
}

export function observeDesignValueChange(workspaceId: string, listener: (change: DesignValueChange) => void): () => void {
  const heard = listeners.get(workspaceId) ?? new Set();
  listeners.set(workspaceId, heard.add(listener));
  return () => {
    heard.delete(listener);
    if (heard.size === 0 && listeners.get(workspaceId) === heard) listeners.delete(workspaceId);
  };
}
