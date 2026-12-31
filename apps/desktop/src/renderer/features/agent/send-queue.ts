import type { AgentMessage } from "@zeros/protocol/agent-messages";

/** Reorder only the placeholders owned by this queue. */
export function queuedMessagesInSendOrder(
  messages: AgentMessage[],
  entries: readonly { bubbleId: string }[],
): AgentMessage[] {
  const queued = new Map(messages.filter(message => message.kind === "text" && message.queued)
    .map(message => [message.id, message]));
  const ordered = entries.flatMap(entry => {
    const message = queued.get(entry.bubbleId);
    return message ? [message] : [];
  });
  const ids = new Set(ordered.map(message => message.id));
  let index = 0;
  const next = messages.map(message => ids.has(message.id) ? ordered[index++]! : message);
  return next.some((message, i) => message !== messages[i]) ? next : messages;
}

/** Why a chat's follow-ups stopped flowing. Persisted with the Local queue,
 * so values are a compatibility contract. */
export const QUEUE_PAUSE_REASONS = ["stop", "reload", "reconnect", "send-failed", "turn-failed", "unconfirmed"] as const;
export type QueuePauseReason = (typeof QUEUE_PAUSE_REASONS)[number];
export function isQueuePauseReason(value: unknown): value is QueuePauseReason {
  return (QUEUE_PAUSE_REASONS as readonly unknown[]).includes(value);
}

/** Chat-owned follow-ups. Stop pauses dispatch without changing payloads or
 * order. An explicit send resumes it; editing and delivery callbacks do not. */
export class SendQueue<T extends { bubbleId: string; sendWhilePaused?: boolean }> extends Map<
  string,
  T[]
> {
  private readonly paused = new Map<string, { reason?: QueuePauseReason; failedSend?: symbol }>();
  private readonly sending = new Map<string, Set<string>>();
  /** Called after a chat's entries, in-flight claims or pause change, so a durable
   * copy can follow the queue without every caller remembering to save. */
  onChange?: (chatId: string) => void;

  override set(chatId: string, entries: T[]): this {
    super.set(chatId, entries);
    this.onChange?.(chatId);
    return this;
  }

  pause(chatId: string, reason?: QueuePauseReason, failedSend?: symbol): void {
    // A second Stop also stops an edit still waiting for its session.
    for (const entry of this.get(chatId) ?? []) delete entry.sendWhilePaused;
    const current = this.paused.get(chatId);
    if (current && current.reason === reason && current.failedSend === failedSend) return;
    this.paused.set(chatId, { reason, failedSend });
    this.onChange?.(chatId);
  }
  resume(chatId: string): boolean {
    if (!this.paused.delete(chatId)) return false;
    this.onChange?.(chatId);
    return true;
  }
  pauseReason(chatId: string): QueuePauseReason | undefined {
    return this.paused.get(chatId)?.reason;
  }
  pausedBy(chatId: string, send: symbol): boolean {
    return this.paused.get(chatId)?.failedSend === send;
  }
  isPaused(chatId: string): boolean {
    return this.paused.has(chatId);
  }
  pauseState(chatId: string) {
    return { queuePaused: this.isPaused(chatId), queuePauseReason: this.pauseReason(chatId) };
  }
  isSending(chatId: string, messageId?: string): boolean {
    const ids = this.sending.get(chatId);
    return messageId ? ids?.has(messageId) === true : !!ids?.size;
  }
  canDispatch(chatId: string, messageId?: string): boolean {
    const first = this.get(chatId)?.[0];
    return !this.isPaused(chatId) || !!first?.sendWhilePaused && (!messageId || first.bubbleId === messageId);
  }
  canDrain(chatId: string): boolean {
    return this.canDispatch(chatId) && !this.isSending(chatId);
  }
  claim(chatId: string, messageId: string): boolean {
    if (this.isSending(chatId, messageId)) return false;
    const ids = this.sending.get(chatId) ?? new Set<string>();
    ids.add(messageId);
    this.sending.set(chatId, ids);
    this.onChange?.(chatId);
    return true;
  }
  release(chatId: string, messageId: string): void {
    const ids = this.sending.get(chatId);
    ids?.delete(messageId);
    if (!ids?.size) this.sending.delete(chatId);
    this.onChange?.(chatId);
  }
  prioritize(chatId: string, messageId: string): void {
    const entries = this.get(chatId);
    const entry = entries?.find((item) => item.bubbleId === messageId);
    if (entries && entry && entries[0] !== entry)
      this.set(chatId, [entry, ...entries.filter((item) => item !== entry)]);
  }
  /** Moves one entry before `beforeId`, or to the end when it is null. */
  move(chatId: string, messageId: string, beforeId: string | null): boolean {
    const entries = this.get(chatId);
    const entry = entries?.find((item) => item.bubbleId === messageId);
    if (!entries || !entry || beforeId === messageId) return false;
    const next = entries.filter((item) => item !== entry);
    const at = beforeId === null ? next.length : next.findIndex((item) => item.bubbleId === beforeId);
    if (at < 0) return false;
    next.splice(at, 0, entry);
    if (next.every((item, index) => item === entries[index])) return false;
    this.set(chatId, next);
    return true;
  }
  override delete(chatId: string): boolean {
    this.paused.delete(chatId);
    this.sending.delete(chatId);
    const deleted = super.delete(chatId);
    if (deleted) this.onChange?.(chatId);
    return deleted;
  }
  override clear(): void {
    const chats = [...this.keys()];
    this.paused.clear();
    this.sending.clear();
    super.clear();
    for (const chatId of chats) this.onChange?.(chatId);
  }
}

type QueueHolder = "edit" | "restart";

/** Chats where someone has an edit of a queued message open on screen, or whose
 * agent restarts. Each holder lets go on its own; no holder named lets go of all. */
export class QueueHolds {
  private readonly holders: Record<QueueHolder, Set<string>> = { edit: new Set(), restart: new Set() };
  /** `edited` names the message being changed in a chat, on screen or not. */
  constructor(private readonly edited: (chatId: string) => string | undefined = () => undefined) {}

  /** Whether this message may not go out yet. An edit holds its own message and, by their order, those after it. */
  waits(chatId: string, messageId: string): boolean {
    return this.holders.restart.has(chatId) || this.edited(chatId) === messageId;
  }

  has(chatId: string, holder?: QueueHolder): boolean {
    if (holder) return this.holders[holder].has(chatId);
    return this.holders.edit.has(chatId) || this.holders.restart.has(chatId);
  }
  add(chatId: string, holder: QueueHolder = "edit"): void {
    this.holders[holder].add(chatId);
  }
  delete(chatId: string, holder?: QueueHolder): void {
    if (holder) this.holders[holder].delete(chatId);
    else for (const chats of Object.values(this.holders)) chats.delete(chatId);
  }
}
