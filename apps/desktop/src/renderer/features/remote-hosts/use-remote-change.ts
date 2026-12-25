import { useCallback, useSyncExternalStore } from "react";
import { activeRemoteHostBridge, type RemoteChange } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { isRemoteDestinationValue } from "../../state/remote-destination";

const nothing = () => () => {};
const none = () => null;

/** Whether this person may do that on another computer. Null too for a workspace or chat that is on none, and nothing is followed for it. */
export function useRemoteChange(destination: string, operation: RemoteChange): "yes" | "not-connected" | null {
  const remote = isRemoteDestinationValue(destination);
  const subscribe = useCallback((listener: () => void) => {
    let bridge = activeRemoteHostBridge(), unlist = bridge?.rows.subscribe(listener);
    const stop = onRemoteRouterChange(() => {
      if (activeRemoteHostBridge() !== bridge) {
        unlist?.();
        bridge = activeRemoteHostBridge();
        unlist = bridge?.rows.subscribe(listener);
      }
      listener();
    });
    return () => { stop(); unlist?.(); };
  }, []);
  const read = useCallback(() => activeRemoteHostBridge()?.mayChange(destination, operation) ?? null, [destination, operation]);
  return useSyncExternalStore(remote ? subscribe : nothing, remote ? read : none, none);
}
