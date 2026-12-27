import { LOCAL_QUEUE_CAPABILITY } from "@zeros/protocol/messages";
import type { RuntimeClient } from "../../platform/bridge/ws-client";

/** Keep queue contents on the desktop. Older engines and Cloud receive no new frames. */
export function publishLocalQueue(bridge: RuntimeClient | null, chatId: string, pending: boolean): void {
  try {
    if (bridge?.executionIdentity?.kind === "local" && bridge.supportsEngineCapability?.(LOCAL_QUEUE_CAPABILITY))
      bridge.send({ type: "LOCAL_CHAT_QUEUE_STATE", chatId, pending });
  } catch { /* Journal writes must survive a socket closing. ENGINE_READY replays the snapshot. */ }
}

/** A send on a closed socket is dropped. Replay both pending and empty
 * queues from memory at each handshake, including an engine replacement. */
export function replayLocalQueues(
  bridge: RuntimeClient | null,
  read: ReadonlySet<string>,
  queue: ReadonlyMap<string, unknown>,
  publish: (chatId: string) => void,
): (() => void) | undefined {
  const replay = () => {
    for (const chatId of new Set([...read, ...queue.keys()])) publish(chatId);
  };
  const unsubscribe = bridge?.on("ENGINE_READY", replay);
  replay();
  return unsubscribe;
}
