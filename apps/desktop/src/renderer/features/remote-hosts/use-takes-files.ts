import { useEffect, useState } from "react";
import type { RemoteHostBridge } from "../../platform/bridge/remote-host-bridge";

/** How long until one that gave no answer is asked again: twice as long each time. */
const FIRST_RETRY_MS = 500, LAST_RETRY_MS = 60_000;

/** Whether a computer takes files with a message, as it says now. Undefined until it has answered. */
export function useFilesAnswer(bridge: RemoteHostBridge | null, hostId: string, asks: boolean): boolean | undefined {
  const [said, setSaid] = useState<boolean>();
  useEffect(() => {
    if (!asks || !bridge) return;
    let shown = true, again: ReturnType<typeof setTimeout> | undefined;
    const ask = (wait: number) => void bridge.readTakesFiles(hostId).then(files => { if (shown) setSaid(files); }, () => {
      if (!shown) return;
      setSaid(undefined);
      again = setTimeout(ask, wait, Math.min(wait * 2, LAST_RETRY_MS));
    });
    ask(FIRST_RETRY_MS);
    return () => { shown = false; clearTimeout(again); };
  }, [asks, bridge, hostId]);
  return said;
}

/** The same, and until it has answered as it said last. */
export function useTakesFiles(bridge: RemoteHostBridge | null, hostId: string, asks: boolean): boolean {
  return useFilesAnswer(bridge, hostId, asks) ?? bridge?.takesFiles(hostId) ?? false;
}
