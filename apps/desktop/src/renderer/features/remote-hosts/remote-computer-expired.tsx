import { useSyncExternalStore } from "react";
import { ServerOff } from "lucide-react";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import { remoteTargetForValue } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useRemoteChatsKnown } from "../../state/remote-workspace-catalog";
import { EmptyState } from "../../shared/ui/layout/empty-state";

function expiredComputer(folder: string | null | undefined): string | null {
  try {
    const target = folder ? remoteTargetForValue(folder) : null;
    const host = target && activeRemoteHostBridge()?.host(target.hostId);
    return host?.expired ? host.name : null;
  } catch {
    return null;
  }
}

/** The name of the folder's computer while nothing of it may be shown. */
export function useRemoteComputerExpired(folder: string | null | undefined): string | null {
  const read = () => expiredComputer(folder);
  return useSyncExternalStore(onRemoteRouterChange, read, read);
}

/** Nothing of the folder's chats is on this device, and its computer isn't connected. */
export function useRemoteChatsOffline(folder: string | null | undefined): boolean {
  const known = useRemoteChatsKnown(folder);
  const connected = useSyncExternalStore(onRemoteRouterChange, () => !!folder && !!activeRemoteHostBridge()?.connected(folder), () => false);
  return !known && !connected;
}

/** In place of the workspace's chats and tools. */
export function RemoteComputerExpired({ name }: { name: string }) {
  return (
    <EmptyState icon={ServerOff} title={`Work on ${name} is hidden`} role="status" data-remote-computer-expired="">
      {REMOTE_AUTHORITY_REFUSALS["directory-expired"]} Your drafts are kept.
    </EmptyState>
  );
}
