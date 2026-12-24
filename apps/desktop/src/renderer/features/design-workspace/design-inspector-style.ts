/** Turns an open full panel to its Style view; false when it shows it already,
 * or when the selection has none. */
type ShowStyle = () => boolean;
const panels = new Map<string, ShowStyle>();

export function registerDesignInspectorStyle(workspaceId: string, show: ShowStyle): () => void {
  panels.set(workspaceId, show);
  return () => { if (panels.get(workspaceId) === show) panels.delete(workspaceId); };
}

export const showDesignInspectorStyle = (workspaceId: string): boolean => panels.get(workspaceId)?.() ?? false;
