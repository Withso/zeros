import { useMemo } from "react";
import type { ComposerDraft, QueuedEdit } from "../../state/store";
import { composerDraftHasPayload, returnedEditDraft, withReturnedEdit } from "../../state/composer-draft-payload";
import { useWorkspaceStore } from "../../state/workspace-store";
import { setLiveQueuedEdit, withLiveQueuedEdits } from "./live-queued-edits";
import type { KeptQueuedEdit } from "./use-queued-edit";

// The queued message being changed in each Local or Cloud chat. Its record in
// the store is what holds that message back: nothing else has to be let go when
// the edit ends, so the queue can never wait for an edit that is gone.

export function queuedEdit(chatId: string): QueuedEdit | undefined {
  return withLiveQueuedEdits(useWorkspaceStore.getState().queuedEdits)[chatId];
}

export function beginQueuedEdit(chatId: string, edit: QueuedEdit): void {
  setLiveQueuedEdit(chatId, null);
  useWorkspaceStore.getState().dispatch({ type: "SET_QUEUED_EDIT", chatId, edit });
}

export function endQueuedEdit(chatId: string): void {
  setLiveQueuedEdit(chatId, null);
  useWorkspaceStore.getState().dispatch({ type: "CLEAR_QUEUED_EDIT", chatId });
}

/** The composer leaves the screen: what was typed moves into the store. An edit that ended meanwhile stays ended. */
export function parkQueuedEdit(chatId: string): void {
  const edit = queuedEdit(chatId);
  if (edit && edit !== useWorkspaceStore.getState().queuedEdits[chatId])
    useWorkspaceStore.getState().dispatch({ type: "SET_QUEUED_EDIT", chatId, edit });
  setLiveQueuedEdit(chatId, null);
}

/** Puts an edit back above what stands in the composer. False: the composer isn't ready for it. */
type ReturnToComposer = (draft: ComposerDraft | null) => boolean;
const composers = new Map<string, ReturnToComposer>();

/** Called by the composer a chat has mounted, on screen or not. */
export function registerQueuedEditComposer(chatId: string, back: ReturnToComposer): () => void {
  composers.set(chatId, back);
  return () => { if (composers.get(chatId) === back) composers.delete(chatId); };
}

/** The message is gone from the queue: ends its edit and puts what was written into the composer, or into the saved
 *  draft of a chat without one. True: there was something to put back. `whole`: nobody sent or removed the message, so
 *  its own words come back even if nothing was written. */
export function returnQueuedEdit(chatId: string, whole = false): boolean {
  const edit = queuedEdit(chatId);
  if (!edit) return false;
  const written = returnedEditDraft(edit) ??
    (!whole ? null : composerDraftHasPayload(edit.draft) ? edit.draft : { text: edit.said, attachments: [], json: null });
  returnToComposer(chatId, written);
  endQueuedEdit(chatId);
  return written !== null;
}

export function returnToComposer(chatId: string, written: ComposerDraft | null): void {
  if (!composers.get(chatId)?.(written) && written) {
    const { dispatch, chatComposerDrafts } = useWorkspaceStore.getState();
    dispatch({ type: "SET_CHAT_DRAFT", chatId, draft: withReturnedEdit(written, chatComposerDrafts[chatId])! });
  }
}

/** What a chat's composer keeps of an edit. `editable` is false while the chat only shows its history. */
export function useKeptQueuedEdit(chatId: string | undefined, editable: boolean): KeptQueuedEdit | undefined {
  const edit = useWorkspaceStore((state) => chatId ? state.queuedEdits[chatId] : undefined);
  const keep = useMemo(() => chatId ? {
    begin: (next: QueuedEdit) => beginQueuedEdit(chatId, next),
    type: (draft: ComposerDraft) => setLiveQueuedEdit(chatId, draft),
    park: () => parkQueuedEdit(chatId),
    end: () => endQueuedEdit(chatId),
    onReturn: (back: ReturnToComposer) => registerQueuedEditComposer(chatId, back),
  } : undefined, [chatId]);
  return keep && { ...keep, edit, editable };
}

/** Whether a queued message is being changed in one of these chats, on screen or not. */
export function useAnyQueuedEdit(chatIds: readonly string[]): boolean {
  return useWorkspaceStore((state) => chatIds.some((id) => state.queuedEdits[id] !== undefined));
}
