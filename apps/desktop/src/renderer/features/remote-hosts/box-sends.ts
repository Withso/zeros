import type { RemoteChatDrafts, RemoteDraft } from "../../platform/bridge/remote-chat-drafts";

/** The chats whose message is on its way out of the box. True: its files go first, so the box says that it waits. */
const going = new Map<string, boolean>();
const listeners = new Set<(sent?: string) => void>();
const tell = (sent?: string) => { for (const listener of [...listeners]) listener(sent); };
export const sendingFrom = (chatKey: string): boolean | undefined => going.get(chatKey);
/** `sent`: the chat whose message is out, so its box holds only what came since. */
export function subscribeSends(listener: (sent?: string) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** What stays in a box once `sent` is out: what was written and added since. All of it, where that isn't whole in it any more. */
function since(sent: RemoteDraft | undefined, now: RemoteDraft | undefined): RemoteDraft {
  const { text = "", files = [] } = now ?? {}, was = sent?.text ?? "", at = text.indexOf(was);
  if (at < 0) return { text, files };
  const before = text.slice(0, at), after = text.slice(at + was.length);
  return {
    text: `${before}${/\S$/.test(before) && /^\S/.test(after) ? " " : ""}${after}`.trimStart(),
    files: files.filter(({ attachmentId }) => !sent?.files?.some(file => file.attachmentId === attachmentId)),
  };
}

/**
 * Sends what stands in a chat's box, and lets nothing else go from there meanwhile. The person can leave the chat and come
 * back, so what is known of it can't lie with the box on screen. It stands in the box until it is out, and what was
 * written since then stays there. `work`: whether it went. `beside`: a message of its own, so what stands in the box stays.
 */
export async function sendFromBox(drafts: Pick<RemoteChatDrafts, "get" | "set">, chatKey: string, waits: boolean, work: () => Promise<boolean>, beside = false): Promise<boolean> {
  const sent = drafts.get(chatKey);
  let went = false;
  going.set(chatKey, waits);
  tell();
  try {
    went = await work();
  } finally {
    const out = went && !beside, left = out && since(sent, drafts.get(chatKey));
    going.delete(chatKey);
    if (left) drafts.set(chatKey, left.text, left.files);
    tell(out ? chatKey : undefined);
  }
  return went;
}
