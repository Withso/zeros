import { hasDesignFrameAttachmentSelection } from "../features/agent/design-frame-selection";
import type { ComposerDraft } from "./store";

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
