import type { RemoteChatDrafts } from "../../platform/bridge/remote-chat-drafts";
import type { SentBox } from "../agent/composer-editor";
import { boxContent } from "./remote-box-files";

/** The box that a chat's message goes from. Once the person has left that chat it still answers, until another one is opened there. */
export interface SendingBox {
  /** For the box that is opened next. Undefined: the chat's draft isn't what this one holds. */
  hands(): SentBox | undefined;
  /** `went`: the message is out, so only what came since stays, in the box and in the chat's draft. */
  ends(went: boolean): void;
}

/** The chats whose message is on its way out of the box. `waits`: its files go first, so the box says that it waits. */
const going = new Map<string, { waits: boolean; box: SendingBox }>();
const listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };
export const sendingFrom = (chatKey: string): boolean | undefined => going.get(chatKey)?.waits;
export function subscribeSends(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** What a chat's box begins with that is opened while a message goes from there. */
export const boxInHand = (chatKey: string): SentBox | undefined => going.get(chatKey)?.box.hands();
/** From now on this box answers for the message that goes from there. False: none does. */
export function goesOnFrom(chatKey: string, box: SendingBox): boolean {
  const send = going.get(chatKey);
  if (send) send.box = box;
  return !!send;
}

/** A message that was written elsewhere, before its chat had a box. */
function asWritten(drafts: Pick<RemoteChatDrafts, "get" | "set">, chatKey: string): SendingBox {
  const sent = drafts.get(chatKey), still = () => drafts.get(chatKey) === sent;
  return {
    hands: () => sent && still() ? boxContent(sent.text, sent.files) : undefined,
    ends: went => { if (went && still()) drafts.set(chatKey, ""); },
  };
}

/**
 * Sends what stands in a chat's box, and lets nothing else go from there meanwhile. The person can leave the chat and come
 * back, so what is known of it can't lie with the box on screen. It stands in the box until it is out, and what was
 * written since then stays there. `work`: whether it went.
 */
export async function sendFromBox(drafts: Pick<RemoteChatDrafts, "get" | "set">, chatKey: string, waits: boolean, work: () => Promise<boolean>, box: SendingBox = asWritten(drafts, chatKey)): Promise<boolean> {
  const send = { waits, box };
  let went = false;
  going.set(chatKey, send);
  tell();
  try {
    went = await work();
  } finally {
    going.delete(chatKey);
    send.box.ends(went);
    tell();
  }
  return went;
}
