// ──────────────────────────────────────────────────────────
// composer-live-drafts.ts — module-level live draft snapshots
// ──────────────────────────────────────────────────────────
//
// The workspace-store-backed draft
// state (state.chatComposerDrafts) only writes on parking/unmount —
// saving on every keystroke would re-render all 50+ workspace
// consumers, which is too costly.
//
// But the sidebar's "New Agent" / "+" click handler needs to read
// the user's in-progress draft RIGHT NOW (before navigating away),
// not whatever was last unmount-flushed. Solution: every composer
// also mirrors its live state into this module-level ref. Mutations
// are synchronous and bypass React's render cycle entirely. The
// click handler reads from here.
// Draft persistence also observes these changes and saves a debounced live
// snapshot without publishing keystrokes through the global React store.
//
// On unmount, the composer should call set*Draft(null) to drop its
// entry — the store-backed persistence has already taken over.
// ──────────────────────────────────────────────────────────

import type { ComposerDraft } from "../../state/store";
import { composerDraftHasPayload } from "../../state/composer-draft-payload";

const liveChatDrafts = new Map<string, ComposerDraft>();

/** Read only at persistence boundaries; keystrokes never publish global state. */
export function liveChatDraftEntries(): IterableIterator<[string, ComposerDraft]> {
  return liveChatDrafts.entries();
}

/** Mounted composer owners, keyed exactly by chat. A failed queued send must
 * restore through this owner so the TipTap document and its unmount-persisted
 * live ref change atomically with the module snapshot. */
type LiveChatDraftRestorer = (draft: ComposerDraft, takeBackId?: string) => boolean;
const liveChatDraftRestorers = new Map<string, LiveChatDraftRestorer>();

/** Keystroke observers. Deliberately NOT a store subscription: these fire on
 *  every keystroke, so a listener must do something cheap and must not cause a
 *  render by itself. The one consumer today is the chat view, which uses the
 *  first keystroke as the signal that a deferred session spawn should start —
 *  typing is the earliest honest evidence that the user means to use this
 *  chat, and starting there keeps the admission overlapped with typing instead
 *  of stacked in front of Send. */
type LiveChatDraftListener = (
  chatId: string,
  draft: ComposerDraft | null,
) => void;

const liveChatDraftListeners = new Set<LiveChatDraftListener>();

export function subscribeToLiveChatDrafts(
  listener: LiveChatDraftListener,
): () => void {
  liveChatDraftListeners.add(listener);
  return () => {
    liveChatDraftListeners.delete(listener);
  };
}

export function setLiveChatDraft(
  chatId: string,
  draft: ComposerDraft | null,
): void {
  if (draft === null) {
    liveChatDrafts.delete(chatId);
  } else {
    liveChatDrafts.set(chatId, draft);
  }
  for (const listener of liveChatDraftListeners) {
    // One listener throwing must not stop the others, and must never break the
    // keystroke it rode in on.
    try {
      listener(chatId, draft);
    } catch (error) {
      console.warn("[composer-live-drafts] listener failed:", error);
    }
  }
}

/** Register the one mounted composer that owns a chat's editable document.
 * Identity-checked cleanup prevents an old retained surface from unregistering
 * a replacement that mounted for the same chat first. */
export function registerLiveChatDraftRestorer(
  chatId: string,
  restore: LiveChatDraftRestorer,
): () => void {
  liveChatDraftRestorers.set(chatId, restore);
  return () => {
    if (liveChatDraftRestorers.get(chatId) === restore) {
      liveChatDraftRestorers.delete(chatId);
    }
  };
}

// Until the send is durable the editor still contains its text. Take-back must
// set aside only what is left once the send has released the editor.
const cloudComposerSends = new Map<string, Promise<void>>();

export function beginCloudComposerSend(chatId: string): () => void {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  cloudComposerSends.set(chatId, pending);
  return () => {
    if (cloudComposerSends.get(chatId) === pending) cloudComposerSends.delete(chatId);
    finish();
  };
}

export function pendingCloudComposerSend(chatId: string): Promise<void> | undefined {
  return cloudComposerSends.get(chatId);
}

/** A taken-back message replaces the box, keeping any newer typing for after Send or Escape. */
export function editTakenBackMessage(chatId: string, messageId: string, message: ComposerDraft, saved?: ComposerDraft): ComposerDraft | undefined {
  const current = getLiveChatDraft(chatId) ?? saved;
  const beforeTakeBack = composerDraftHasPayload(current) ? current : current?.beforeTakeBack;
  const draft = beforeTakeBack ? { ...message, beforeTakeBack } : message;
  if (!liveChatDraftRestorers.get(chatId)?.(draft, messageId)) return draft;
  setLiveChatDraft(chatId, draft);
  return undefined;
}

/** Restore a dropped send only when no newer live edit exists. A mounted
 * composer gets first refusal; on success the shared live snapshot is updated
 * synchronously so navigation and later unmount persistence see the same text.
 * An unmounted chat has no editor owner, so its store-backed caller can retain
 * this snapshot until the next mount seeds from persistence. */
export function tryRestoreLiveChatDraft(
  chatId: string,
  draft: ComposerDraft,
): boolean {
  if (composerDraftHasPayload(getLiveChatDraft(chatId))) return false;
  const restorer = liveChatDraftRestorers.get(chatId);
  if (restorer && !restorer(draft)) return false;
  setLiveChatDraft(chatId, draft);
  return true;
}

/** Whether a draft carries anything the user actually typed. */
export function liveChatDraftHasText(draft: ComposerDraft | null): boolean {
  return (draft?.text ?? "").trim().length > 0;
}

/** The composer's CURRENT draft for a chat — the keystroke-fresh mirror,
 *  ahead of the unmount-flushed store copy. Used by handlers that replace a
 *  chat with another (the cross-agent model switch) so the typed prompt
 *  follows the user instead of dying with the old chat id. */
export function getLiveChatDraft(chatId: string): ComposerDraft | null {
  return liveChatDrafts.get(chatId) ?? null;
}
