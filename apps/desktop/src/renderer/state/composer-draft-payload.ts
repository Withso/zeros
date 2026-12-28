import { hasDesignFrameAttachmentSelection } from "../features/agent/design-frame-selection";
import { appendComposerContent } from "../features/agent/harness-switch";
import { isSubmittedComposerDocument } from "../features/agent/composer-submission";
import type { ComposerDraft, QueuedEdit } from "./store";

export function composerDraftHasPayload(draft: ComposerDraft | null | undefined): boolean {
  return Boolean(draft && (draft.text.trim().length > 0 || draft.attachments.length > 0 || hasDesignFrameAttachmentSelection(draft.designFrame)));
}

/** `first` then `second` as one draft: what the composer held when a parked
 *  turn still sat in it and the next message was typed after it. */
export function joinComposerDrafts(
  first: ComposerDraft | null | undefined,
  second: ComposerDraft | null | undefined,
): ComposerDraft | undefined {
  const a = composerDraftHasPayload(first) ? first! : undefined;
  const b = composerDraftHasPayload(second) ? second! : undefined;
  if (!a || !b) return a ?? b;
  const blocks = (draft: ComposerDraft) => (draft.json as { content?: object[] } | null | undefined)?.content;
  const aBlocks = blocks(a), bBlocks = blocks(b);
  return {
    text: `${a.text}\n\n${b.text}`,
    attachments: [...a.attachments, ...b.attachments],
    // A text-only draft restores from `text`; keep both that way rather than drop one.
    json: aBlocks && bBlocks ? { type: "doc", content: [...aBlocks, { type: "paragraph" }, ...bBlocks] } : null,
  };
}

/** What the composer shows for a draft. */
export function composerDraftContent(draft: ComposerDraft) {
  const words = draft.text ? { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: draft.text }] }] } : null;
  return { json: draft.json ?? words, attachments: draft.attachments };
}

/** The words, chips and files of an edit whose queued message is gone. Null: it changed nothing. */
export function returnedEditDraft(edit: QueuedEdit): ComposerDraft | null {
  const { from, draft } = edit;
  return composerDraftHasPayload(draft) && !(from && isSubmittedComposerDocument(from, draft.json ?? undefined)) ? draft : null;
}

/** An edit whose queued message is gone, above the draft that stands in the composer. */
export function withReturnedEdit(edit: QueuedEdit, below: ComposerDraft | undefined): ComposerDraft | undefined {
  const above = returnedEditDraft(edit);
  if (!above || !composerDraftHasPayload(below)) return above ? { ...below, ...above } : below;
  const { json, attachments } = appendComposerContent(composerDraftContent(above), [composerDraftContent(below!)]);
  return { ...below, text: `${above.text}\n\n${below!.text}`, json, attachments };
}
