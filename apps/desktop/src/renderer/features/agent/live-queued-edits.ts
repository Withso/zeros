import type { ComposerDraft, QueuedEdit } from "../../state/store";

// The newest text of a queued message that is being changed on screen. Like the
// other live drafts it skips the store, so a keystroke renders nothing.
const drafts = new Map<string, ComposerDraft>();
const listeners = new Set<() => void>();

export function setLiveQueuedEdit(chatId: string, draft: ComposerDraft | null): void {
  if (draft) drafts.set(chatId, draft);
  else drafts.delete(chatId);
  for (const listener of listeners) listener();
}

export function subscribeToLiveQueuedEdits(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The same edits with what was typed since they were stored. */
export function withLiveQueuedEdits(edits: Record<string, QueuedEdit>): Record<string, QueuedEdit> {
  const typed = [...drafts].filter(([chatId]) => edits[chatId]);
  return typed.length === 0 ? edits
    : { ...edits, ...Object.fromEntries(typed.map(([chatId, draft]) => [chatId, { ...edits[chatId]!, draft }])) };
}
