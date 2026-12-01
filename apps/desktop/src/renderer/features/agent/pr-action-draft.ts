import { useWorkspaceStore, type ChatThread, type ComposerDraft } from "../../state/store";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { loadProjects } from "../../state/projects-store";
import { peekWorkspacesFor } from "../../state/use-projects";
import { findProjectForFolder, findWorkspaceForFolder } from "../../state/workspace-resolution";
import { isPrAutoAction } from "./auto-action";
import { getLiveChatDraft, setLiveChatDraft } from "./composer-live-drafts";
import { textToDoc, type ComposerSerialized } from "./composer-editor/serialize";
import { designFrameAttachmentTargets, type DesignFrameAttachmentSelection } from "./design-frame-attachment";
import { hasDesignFrameAttachmentSelection } from "./design-frame-selection";

interface ComposerOwner {
  read: () => ComposerSerialized | null;
  captureFrame?: () => DesignFrameAttachmentSelection | null;
  clear: (snapshot: ComposerSerialized, frame: DesignFrameAttachmentSelection | null) => boolean;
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

export function capturePrActionDraft(chat: Pick<ChatThread, "id" | "folder" | "composerMode">, autoAction: string | undefined) {
  if (!isPrAutoAction(autoAction)) return null;
  const { id: chatId } = chat;
  const current = currentDraft(chatId);
  const original = current && { ...current };
  const owner = owners.get(chatId);
  const snapshot = owner ? owner.read() : original && parkedDraftSnapshot(original);
  if (!snapshot) return null;
  const parkedFrame = hasDesignFrameAttachmentSelection(original?.designFrame) ? original.designFrame : null;
  let designFrame: DesignFrameAttachmentSelection | null = null;
  if ((autoAction === "create-pr" || autoAction === "create-draft-pr") && !isCloudWorkspace(chat.folder)) {
    if (owner?.captureFrame) {
      designFrame = owner.captureFrame();
    } else if (!owner && parkedFrame) {
      const project = findProjectForFolder(chat.folder, loadProjects());
      const workspace = project && findWorkspaceForFolder(chat.folder, peekWorkspacesFor(project.repoSlug) ?? []);
      const targets = designFrameAttachmentTargets(parkedFrame);
      if (!workspace || targets.some(target => target.workspaceId !== workspace.id ||
        isCloudWorkspace(target.workspaceId) || target.placement === "cloud" ||
        (target.organizationId !== undefined && target.organizationId !== (workspace.organizationId ?? null)))) {
        throw new Error("The attached frame belongs to another workspace. Return to that workspace or remove the frame context before sending.");
      }
      const current = targets.map(target => ({ ...target, intent: chat.composerMode ?? "code" }));
      designFrame = Array.isArray(parkedFrame) ? current : current[0];
    }
  }
  if (snapshot.isEmpty && !designFrame) return null;

  return {
    designFrame,
    snapshot: { ...snapshot, attachments: snapshot.attachments.map(attachment => ({ ...attachment })) },
    isCurrent() {
      if (!sameDraft(original, currentDraft(chatId))) return false;
      const mounted = owners.get(chatId);
      if (!mounted) return true;
      try {
        const live = mounted.read();
        return !!live && (!live.isEmpty || !!designFrame) && JSON.stringify(live.json) === JSON.stringify(snapshot.json);
      } catch {
        return false;
      }
    },
    consume() {
      if (!sameDraft(original, currentDraft(chatId))) return;
      const mounted = owners.get(chatId);
      const submittedFrame = designFrame && (owner === mounted ? designFrame : parkedFrame ?? designFrame);
      if (mounted && !mounted.clear(snapshot, submittedFrame)) return;
      const remaining = !designFrame && parkedFrame
        ? { text: "", attachments: [], json: null, designFrame: parkedFrame }
        : null;
      setLiveChatDraft(chatId, remaining);
      useWorkspaceStore.getState().dispatch(remaining
        ? { type: "SET_CHAT_DRAFT", chatId, draft: remaining }
        : { type: "CLEAR_CHAT_DRAFT", chatId });
    },
  };
}
