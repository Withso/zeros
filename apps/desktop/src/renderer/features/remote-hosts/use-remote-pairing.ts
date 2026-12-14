// The Devices screens' view of Add a Mac: the active pairing client's
// snapshot (this document's pairings at their latest step, and the pending
// ones), or an empty one while remote workspaces are off. No component reads
// main directly.
import { useCallback, useSyncExternalStore } from "react";
import {
  EMPTY_REMOTE_PAIRING_SNAPSHOT, type RemotePairingClient, type RemotePairingSnapshot,
} from "../../platform/bridge/remote-host-pairing";
import { activeRemotePairing, subscribeActiveRemotePairing } from "./remote-workspaces-sync";

/** The active client and its snapshot; both change only when main reports something, the gate changes, or this window starts or dismisses a pairing. */
export function useRemotePairing(): { client: RemotePairingClient | null; snapshot: RemotePairingSnapshot } {
  const client = useSyncExternalStore(subscribeActiveRemotePairing, activeRemotePairing, () => null);
  const subscribe = useCallback((listener: () => void) => (client ? client.subscribe(listener) : () => {}), [client]);
  const read = useCallback(() => (client ? client.snapshot() : EMPTY_REMOTE_PAIRING_SNAPSHOT), [client]);
  const snapshot = useSyncExternalStore(subscribe, read, () => EMPTY_REMOTE_PAIRING_SNAPSHOT);
  return { client, snapshot };
}
