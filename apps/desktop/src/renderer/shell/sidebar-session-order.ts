import type { Workspace } from "../platform/git";

// Rows sort by recent activity as of when this window first listed each workspace (at launch, or when a
// row first appears: a create, a workspace arriving from another Mac). While the app is open, transient
// state (a turn starting, a wake or stop, a reconnect, a status change, another Mac's activity) never
// moves a row under the pointer. Archiving removes a row; choosing a sort recomputes the order.
const keys = new Map<string, number>();

/** This session's sort key for a workspace: its live "latest update" the first time it is ranked. */
export function sessionUpdatedAt(workspace: Pick<Workspace, "id">, live: number): number {
  const known = keys.get(workspace.id);
  if (known !== undefined) return known;
  keys.set(workspace.id, live);
  return live;
}

/** An explicit re-sort (the person chose a sort): rank every row by its live activity again. */
export function resortSidebarSession(): void {
  keys.clear();
}
