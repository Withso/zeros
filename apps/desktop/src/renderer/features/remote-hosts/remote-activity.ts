import { useSyncExternalStore } from "react";
import { activeRemoteHostBridge, watchRemoteActivity } from "../../platform/bridge/remote-host-bridge";
import type { RemoteActivity } from "../../platform/bridge/remote-host-stream";
import { isRemoteDestinationValue } from "../../state/remote-destination";

/** What agents do now in a workspace on another computer. Null for every other folder, and while its computer is offline. */
export function useRemoteActivity(folder: string): RemoteActivity {
  return useSyncExternalStore(watchRemoteActivity, () => isRemoteDestinationValue(folder) ? activeRemoteHostBridge()?.activity(folder) ?? null : null);
}
