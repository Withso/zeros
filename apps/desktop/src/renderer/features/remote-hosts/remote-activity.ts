import { useSyncExternalStore } from "react";
import { activeRemoteHostBridge, watchRemoteActivity } from "../../platform/bridge/remote-host-bridge";
import type { RemoteActivity } from "../../platform/bridge/remote-host-stream";
import { isRemoteDestinationValue } from "../../state/remote-destination";

/** What agents do now in a workspace on another computer, or in one chat there by its id. Null for everything else, and while its computer is offline. */
export function useRemoteActivity(folder: string): RemoteActivity {
  const read = () => isRemoteDestinationValue(folder) ? activeRemoteHostBridge()?.activity(folder) ?? null : null;
  return useSyncExternalStore(watchRemoteActivity, read, read);
}
