import { useCallback, useSyncExternalStore } from "react";
import type { LocalWorkspaceStatus } from "@zeros/protocol/local-orchestration";
import { activeRemoteHostBridge, type RemoteChange } from "../platform/bridge/remote-host-bridge";
import { RemoteRefusedError } from "../platform/bridge/remote-unavailable";
import { NOT_CONNECTED, statusRefusal } from "../features/remote-hosts/remote-chat-words";
import { onRemoteRouterChange } from "../platform/bridge/remote-router";
import { isRemoteDestinationValue } from "./remote-destination";

export { NOT_CONNECTED };

const nothing = () => () => {};
const none = () => null;

/** Hears whatever changes in the list of workspaces on the person's other computers. */
export function followRemoteRows(listener: () => void): () => void {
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
}

/** Whether this person may do that on another computer. Null too for a workspace or chat that is on none, and nothing is followed for it. */
export function useRemoteChange(destination: string, operation: RemoteChange): "yes" | "not-connected" | null {
  const remote = isRemoteDestinationValue(destination);
  const read = useCallback(() => activeRemoteHostBridge()?.mayChange(destination, operation) ?? null, [destination, operation]);
  return useSyncExternalStore(remote ? followRemoteRows : nothing, remote ? read : none, none);
}

/** Says on that computer where the work stands. Every app that shows the workspace hears it from there. */
export async function setRemoteWorkspaceStatus(key: string, status: LocalWorkspaceStatus): Promise<void> {
  const bridge = activeRemoteHostBridge();
  if (!bridge) throw new Error(NOT_CONNECTED);
  try { await bridge.setWorkspaceStatus(key, status); }
  catch (error) { throw error instanceof RemoteRefusedError ? new Error(statusRefusal(error.reason)) : error; }
}
