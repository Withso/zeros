import { useCallback, useRef, useSyncExternalStore } from "react";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { useIsNewRemoteChat } from "../../state/remote-new-chats";

const NOTHING = () => {};

/** Whether a message of a chat on another computer waits above its box, or came back there. True until that is known, false for every other chat. */
export function useRemoteMessagesWait({ id, folder }: { id: string; folder: string }, active: boolean): boolean {
  const isNew = useIsNewRemoteChat(id), kept = isRemoteDestinationValue(folder) && !isNew;
  const queues = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null)?.queues;
  const live = useSyncExternalStore(
    useCallback(listener => kept && active && queues ? queues.subscribe(id, listener) : NOTHING, [active, id, kept, queues]),
    () => kept ? queues?.view(id) : undefined, () => undefined,
  );
  // While the chat is hidden nothing is read. It comes back as it was left.
  const last = useRef(live);
  if (live) last.current = live;
  const view = live ?? last.current;
  return kept && (!view || view.messages.length + view.failed.length > 0);
}
