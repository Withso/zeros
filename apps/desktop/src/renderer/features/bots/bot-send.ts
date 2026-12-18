// One unsent message per Bot, held outside React so it survives navigation.
// A send shows as a bubble at once; if it is refused or its receipt is
// unknown, the text moves to the pending card with the one action that
// resolves it. An unknown receipt is checked by repeating the same key and
// text, so the service can never accept it twice.

import { useSyncExternalStore } from "react";

import { sendBotMessage, type BotQueueItem } from "../../platform/cloud-bots";
import { sendBlocker, type SendBlocker } from "./bots-model";

export interface PendingSend {
  key: string;
  text: string;
  /** Accepted stays shown until history carries the message. */
  state: "sending" | "blocked" | "accepted";
  receiptId?: string;
  blocker: SendBlocker | null;
  /** When the owner sent it, for the bubble's place in the thread. */
  at: number;
}

const pending = new Map<string, PendingSend>();
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };

export function pendingSend(botKey: string): PendingSend | null {
  return pending.get(botKey) ?? null;
}

export function usePendingSend(botKey: string): PendingSend | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    () => pending.get(botKey) ?? null,
    () => null,
  );
}

function set(botKey: string, value: PendingSend | null): void {
  if (value) pending.set(botKey, value);
  else pending.delete(botKey);
  emit();
}

export type SendOutcome =
  | { kind: "accepted"; receiptId: string }
  | { kind: "queued"; item: BotQueueItem }
  | { kind: "blocked"; blocker: SendBlocker };

/** Send `text` (or retry the held message with its own key). The caller
 * refreshes history after an accepted or queued outcome. */
export async function sendToBot(
  org: string,
  botId: string,
  botKey: string,
  text: string,
  options: { retry?: "same-key" | "new-key" } = {},
): Promise<SendOutcome> {
  const held = pending.get(botKey);
  const key = options.retry === "same-key" && held ? held.key : crypto.randomUUID();
  const body = options.retry && held ? held.text : text;
  set(botKey, { key, text: body, state: "sending", blocker: null, at: held?.at ?? Date.now() });
  try {
    const result = await sendBotMessage(org, botId, body, key);
    if (result.queued) {
      set(botKey, null);
      return { kind: "queued", item: result.queued };
    }
    const receiptId = result.receipt?.id ?? key;
    set(botKey, { key, text: body, state: "accepted", receiptId, blocker: null, at: held?.at ?? Date.now() });
    return { kind: "accepted", receiptId };
  } catch (error) {
    const blocker = sendBlocker(error);
    set(botKey, { key, text: body, state: "blocked", blocker, at: held?.at ?? Date.now() });
    return { kind: "blocked", blocker };
  }
}

/** History now carries the accepted message: drop the local bubble. */
export function settlePendingSend(botKey: string, messageIds: ReadonlySet<string>, newestUserText: string | null): void {
  const held = pending.get(botKey);
  if (!held || held.state !== "accepted") return;
  if ((held.receiptId && messageIds.has(held.receiptId)) || newestUserText === held.text) set(botKey, null);
}

/** The owner removed the held message from the card. */
export function discardPendingSend(botKey: string): void {
  set(botKey, null);
}

/** Restore the held message to the composer for editing (a fresh key later). */
export function takePendingSend(botKey: string): string | null {
  const held = pending.get(botKey);
  if (!held || held.state !== "blocked") return null;
  // An unknown receipt may already be accepted; it cannot become an editable draft.
  if (held.blocker?.kind === "unconfirmed") return null;
  set(botKey, null);
  return held.text;
}

export function forgetPendingSends(prefix: string): void {
  let changed = false;
  for (const key of [...pending.keys()]) if (key.startsWith(prefix)) { pending.delete(key); changed = true; }
  if (changed) emit();
}
