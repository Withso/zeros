// ──────────────────────────────────────────────────────────
// Local workspaces pinned to the top of the sidebar
// ──────────────────────────────────────────────────────────
//
// Kept on this Mac by workspace id, which rename, restart, archive and restore
// all keep; deleting the workspace or removing its repository drops the pin.
// The list is bounded and validated on read, and an id that names no listed
// workspace is ignored. A cloud workspace's pin lives on the server instead
// (cloud-workspace-creators.ts), one per person, so other computers show it.

import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "../platform/settings";

const KEY = "sidebar-pinned-workspaces-v1";
const LIMIT = 256;
const MAX_ID_LENGTH = 512;
const EMPTY: ReadonlySet<string> = new Set();

const listeners = new Set<() => void>();
let snapshot: ReadonlySet<string> | null = null;

function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;
}

/** Referentially stable until a write changes the set. */
export function pinnedWorkspaceIds(): ReadonlySet<string> {
  if (snapshot) return snapshot;
  const stored = getSetting<unknown>(KEY, []);
  const ids = Array.isArray(stored) ? stored.filter(validId).slice(-LIMIT) : [];
  return (snapshot = ids.length ? new Set(ids) : EMPTY);
}

/** False when the change could not be saved: the set then stays as it was. */
function write(ids: readonly string[]): boolean {
  const bounded = ids.slice(-LIMIT);
  if (!setSetting(KEY, bounded)) return false;
  snapshot = bounded.length ? new Set(bounded) : EMPTY;
  for (const listener of listeners) listener();
  return true;
}

export function setLocalWorkspacePinned(id: string, pinned: boolean): boolean {
  if (!validId(id)) return false;
  const ids = pinnedWorkspaceIds();
  if (ids.has(id) === pinned) return true;
  return write(pinned ? [...ids, id] : [...ids].filter((value) => value !== id));
}

/** Deleted workspaces. Archiving keeps the pin for a later restore. */
export function forgetPinnedWorkspaces(ids: Iterable<string>): void {
  const forgotten = new Set(ids);
  const kept = [...pinnedWorkspaceIds()].filter((id) => !forgotten.has(id));
  if (kept.length !== pinnedWorkspaceIds().size) write(kept);
}

export function subscribePinnedWorkspaces(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function usePinnedWorkspaceIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribePinnedWorkspaces, pinnedWorkspaceIds, () => EMPTY);
}

/** Test-only reset for the module snapshot. */
export function resetPinnedWorkspacesForTests(): void {
  snapshot = null;
  listeners.clear();
}
