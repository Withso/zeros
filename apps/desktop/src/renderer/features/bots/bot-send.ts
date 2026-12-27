// One unsent message per Bot, held outside React so it survives navigation.
// A send shows as a bubble at once; if it is refused or its receipt is
// unknown, the text moves to the pending card with the one action that
// resolves it. An unknown receipt is checked by repeating the same key, text
// and model, so the service can never accept it twice.

import { useSyncExternalStore } from "react";
import { z } from "zod";

import { sendBotMessage, type BotQueueItem } from "../../platform/cloud-bots";
import { sendBlocker, type ModelChoice, type SendBlocker } from "./bots-model";

export interface PendingSend {
  key: string;
  text: string;
  /** The model it was sent with. None with a service that takes none. */
  choice?: ModelChoice;
  /** Accepted stays shown until history carries the message. */
  state: "sending" | "blocked" | "accepted";
  receiptId?: string;
  blocker: SendBlocker | null;
  /** When the owner sent it, for the bubble's place in the thread. */
  at: number;
}

const storageKey = "zeros.bots.pending.v1";
const maxCards = 32;
const savedCard = z.object({
  bot: z.string().max(256), key: z.uuid(), text: z.string(), at: z.number(),
  kind: z.enum(["offline", "unconfirmed", "unavailable", "reconnect", "project", "failed"]),
  agent: z.string().max(64).nullable().optional(),
  choice: z.object({ agent: z.enum(["claude", "cursor"]), model: z.string(), effort: z.string().nullable(), fast: z.boolean() }).optional(),
});

function restoreCards() {
  const cards = new Map<string, PendingSend>();
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(saved)) return cards;
    for (const entry of saved.slice(-maxCards)) {
      const parsed = savedCard.safeParse(entry);
      if (!parsed.success) continue;
      const { bot, key, text, at, kind, agent, choice } = parsed.data;
      const blocker: SendBlocker = kind === "reconnect" ? { kind, agent: agent ?? null }
        : kind === "unavailable" ? { kind, message: "Delivery isn’t available" }
        : kind === "failed" ? { kind, message: "Couldn’t send" } : { kind };
      cards.set(bot, { key, text, choice, at, state: "blocked", blocker });
    }
  } catch {
    // Storage may be unavailable or contain an older shape.
  }
  return cards;
}

const pending = restoreCards();

// Only this window needs the unsent text across reload. Never save server error details.
function saveCards() {
  try {
    const cards = [...pending].flatMap(([bot, { key, text, choice, at, state, blocker }]) => {
      const reason = state === "sending" ? { kind: "unconfirmed" as const } : blocker;
      if (!reason) return [];
      return [{ bot, key, text, choice, at, kind: reason.kind, ...(reason.kind === "reconnect" ? { agent: reason.agent } : {}) }];
    }).slice(-maxCards);
    if (cards.length) sessionStorage.setItem(storageKey, JSON.stringify(cards));
    else sessionStorage.removeItem(storageKey);
  } catch {
    // Keep the live card in memory even if the window has no storage quota.
  }
}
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
  pending.delete(botKey);
  if (value) pending.set(botKey, value);
  saveCards();
  emit();
}

export type SendOutcome =
  | { kind: "accepted"; receiptId: string; choice?: ModelChoice }
  | { kind: "queued"; item: BotQueueItem; choice?: ModelChoice }
  | { kind: "blocked"; blocker: SendBlocker };

/** Send `text` with a model (or retry the held message: its own key repeats
 * its own model, a new key takes this one). The caller refreshes history
 * after an accepted or queued outcome. */
export async function sendToBot(
  org: string,
  botId: string,
  botKey: string,
  text: string,
  options: { retry?: "same-key" | "new-key"; choice?: ModelChoice } = {},
): Promise<SendOutcome> {
  const held = pending.get(botKey);
  const repeats = options.retry === "same-key" && held ? held : null;
  const key = repeats?.key ?? crypto.randomUUID();
  const body = options.retry && held ? held.text : text;
  const choice = repeats ? repeats.choice : options.choice;
  const sending: PendingSend = { key, text: body, choice, state: "sending", blocker: null, at: held?.at ?? Date.now() };
  set(botKey, sending);
  const finish = (value: PendingSend | null) => {
    if (pending.get(botKey) === sending) set(botKey, value);
  };
  try {
    const result = await sendBotMessage(org, botId, body, key, ...(choice ? [choice] as const : []));
    if (result.queued) {
      finish(null);
      return { kind: "queued", item: result.queued, choice };
    }
    const receiptId = result.receipt?.id ?? key;
    finish({ key, text: body, choice, state: "accepted", receiptId, blocker: null, at: held?.at ?? Date.now() });
    return { kind: "accepted", receiptId, choice };
  } catch (error) {
    const blocker = sendBlocker(error);
    finish({ key, text: body, choice, state: "blocked", blocker, at: held?.at ?? Date.now() });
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

export function forgetPendingSends(prefix: string, keep?: ReadonlySet<string>): void {
  let changed = false;
  for (const key of [...pending.keys()]) if (key.startsWith(prefix) && !keep?.has(key)) { pending.delete(key); changed = true; }
  if (changed) { saveCards(); emit(); }
}
