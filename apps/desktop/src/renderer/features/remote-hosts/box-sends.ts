import type { RemoteChatDrafts } from "../../platform/bridge/remote-chat-drafts";

/** The chats whose message is on its way out of the box. True: its files go first, so the box says that it waits. */
const going = new Map<string, boolean>();
const listeners = new Set<(sent?: string) => void>();
const tell = (sent?: string) => { for (const listener of [...listeners]) listener(sent); };
export const sendingFrom = (chatKey: string): boolean | undefined => going.get(chatKey);
/** `sent`: the chat whose message is out, so its box is empty again. */
export function subscribeSends(listener: (sent?: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Sends what stands in a chat's box, and lets nothing else go from there meanwhile. The person can leave the chat and come
 * back, so what is known of it can't lie with the box on screen. It stands in the box until it is out, and what was
 * written since then stays there. `work`: whether it went.
 */
export async function sendFromBox(drafts: Pick<RemoteChatDrafts, "get" | "set">, chatKey: string, waits: boolean, work: () => Promise<boolean>): Promise<void> {
  const sent = JSON.stringify(drafts.get(chatKey));
  let out = false;
  going.set(chatKey, waits);
  tell();
  try {
    out = await work() && JSON.stringify(drafts.get(chatKey)) === sent;
  } finally {
    going.delete(chatKey);
    if (out) drafts.set(chatKey, "");
    tell(out ? chatKey : undefined);
  }
}
