import { useEffect, useState } from "react";
import type { RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";

/** Whether a computer takes files with a message, as it says now. Undefined until it has answered. */
export function useFilesAnswer(bridge: RemoteHostBridge | null, hostId: string, asks: boolean): boolean | undefined {
  const [said, setSaid] = useState<boolean>();
  useEffect(() => {
    if (!asks || !bridge) return;
    let shown = true;
    void bridge.readTakesFiles(hostId).then(files => { if (shown) setSaid(files); }, () => {});
    return () => { shown = false; };
  }, [asks, bridge, hostId]);
  return said;
}

/** The same, and until it has answered as it said last. */
export function useTakesFiles(bridge: RemoteHostBridge | null, hostId: string, asks: boolean): boolean {
  return useFilesAnswer(bridge, hostId, asks) ?? bridge?.takesFiles(hostId) ?? false;
}
