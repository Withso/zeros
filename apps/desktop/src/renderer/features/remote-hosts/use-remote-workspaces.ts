// The remote workspace screens' view of each connected host: its content from
// the host's stream and its uncertain sends, or an empty view while remote
// workspaces are off. No component reads main directly.
import { useCallback, useSyncExternalStore } from "react";
import { EMPTY_REMOTE_WORKSPACE_SNAPSHOT, type RemoteWorkspaceSnapshot, type RemoteWorkspaceStore } from "./remote-workspace-store";
import { activeRemoteWorkspaceStore, subscribeActiveRemoteWorkspaceStore } from "./remote-workspaces-sync";

/** The active store and its snapshot; both change only when main reports something or the gate changes. */
export function useRemoteWorkspaces(): { store: RemoteWorkspaceStore | null; snapshot: RemoteWorkspaceSnapshot } {
  const store = useSyncExternalStore(subscribeActiveRemoteWorkspaceStore, activeRemoteWorkspaceStore, () => null);
  const subscribe = useCallback((listener: () => void) => (store ? store.subscribe(listener) : () => {}), [store]);
  const read = useCallback(() => (store ? store.getSnapshot() : EMPTY_REMOTE_WORKSPACE_SNAPSHOT), [store]);
  const snapshot = useSyncExternalStore(subscribe, read, () => EMPTY_REMOTE_WORKSPACE_SNAPSHOT);
  return { store, snapshot };
}
