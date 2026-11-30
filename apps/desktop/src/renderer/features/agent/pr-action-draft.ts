import { useWorkspaceStore, type ComposerDraft } from "../../state/store";
import { isPrAutoAction } from "./auto-action";
import { getLiveChatDraft, setLiveChatDraft } from "./composer-live-drafts";
import { textToDoc, type ComposerSerialized } from "./composer-editor/serialize";
import { hasDesignFrameAttachmentSelection } from "./design-frame-selection";

interface ComposerOwner {
  read: () => ComposerSerialized | null;
  clear: (snapshot: ComposerSerialized) => boolean;
}

const owners = new Map<string, ComposerOwner>();

export function registerPrActionDraftOwner(chatId: string, owner: ComposerOwner): () => void {
  owners.set(chatId, owner);
  return () => {
    if (owners.get(chatId) === owner) owners.delete(chatId);
  };
}

function parkedDraftSnapshot(draft: ComposerDraft): ComposerSerialized {
  const { attachments, text } = draft;
  return {
    attachments,
    displayText: text,
    json: draft.json ?? textToDoc(text),
    isEmpty: !text.trim() && !attachments.length,
    segments: [
      ...(text.trim() ? [{ type: "text" as const, text }] : []),
      ...attachments.map(attachment => ({
        type: "attachment" as const, attachmentId: attachment.id, name: attachment.name,
        mimeType: attachment.mimeType, kind: attachment.kind,
      })),
    ],
  };
}

function sameDraft(left: ComposerDraft | null, right: ComposerDraft | null) {
  return left === right || !!left && !!right &&
    left.text === right.text &&
    Object.is(left.designFrame, right.designFrame) &&
    left.attachments.length === right.attachments.length &&
    left.attachments.every((attachment, index) => attachment === right.attachments[index]) &&
    JSON.stringify(left.json) === JSON.stringify(right.json);
}

function currentDraft(chatId: string): ComposerDraft | null {
  return getLiveChatDraft(chatId) ?? useWorkspaceStore.getState().chatComposerDrafts[chatId] ?? null;
}

export function capturePrActionDraft(chatId: string, autoAction: string | undefined) {
  if (!isPrAutoAction(autoAction)) return null;
  const original = currentDraft(chatId);
  const owner = owners.get(chatId);
  const snapshot = owner ? owner.read() : original && parkedDraftSnapshot(original);
  if (!snapshot || snapshot.isEmpty) return null;

  return {
    snapshot: { ...snapshot, attachments: snapshot.attachments.map(attachment => ({ ...attachment })) },
    isCurrent() {
      if (!sameDraft(original, currentDraft(chatId))) return false;
      const mounted = owners.get(chatId);
      if (!mounted) return true;
      try {
        const live = mounted.read();
        return !!live && !live.isEmpty && JSON.stringify(live.json) === JSON.stringify(snapshot.json);
      } catch {
        return false;
      }
    },
    consume() {
      if (!sameDraft(original, currentDraft(chatId))) return;
      const mounted = owners.get(chatId);
      if (mounted && !mounted.clear(snapshot)) return;
      const designFrame = original?.designFrame;
      const remaining = hasDesignFrameAttachmentSelection(designFrame)
        ? { text: "", attachments: [], json: null, designFrame }
        : null;
      setLiveChatDraft(chatId, remaining);
      useWorkspaceStore.getState().dispatch(remaining
        ? { type: "SET_CHAT_DRAFT", chatId, draft: remaining }
        : { type: "CLEAR_CHAT_DRAFT", chatId });
    },
  };
}
