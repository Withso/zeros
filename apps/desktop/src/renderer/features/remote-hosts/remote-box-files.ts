import { parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { ATTACHMENT_LIMITS, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { RemoteFileTakenOut } from "../../platform/bridge/remote-attachments";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { messageFile, messageFilePath } from "../../platform/bridge/remote-message-files";
import type { ComposerAttachment } from "../agent/composer-attachments";
import { textToDoc, type ComposerInitialContent } from "../agent/composer-editor";
import { attachmentNodeContent } from "../agent/composer-editor/attachment-group";
import { reportSkippedAttachments } from "../agent/encode-attachments";
import { ensureFileAttachment } from "../agent/file-attachment-transfer";

/** The files of a message that is written again. The first thing the box does is to look whether its computer has them. */
const inBox = (file: MessageFile): ComposerAttachment => ({
  id: `att-${file.attachmentId}`, contextAttachmentId: file.attachmentId, diskPath: messageFilePath(file), name: file.name, mimeType: file.mimeType, size: file.size,
  kind: file.mimeType.startsWith("image/") ? "image" : "file", delivery: "reference", data: "", validation: { ok: true },
});

/** What the box shows for a message. Where its files stood in the text isn't kept, so they stand in front of it, as in the chat. */
export function boxContent(text: string, files: readonly MessageFile[] = []): ComposerInitialContent {
  const attachments = files.map(inBox), json = textToDoc(text) as { content: { content?: object[] }[] }, [line] = json.content;
  line!.content = [...attachments.map(file => attachmentNodeContent([file])[0]!), ...line!.content ?? []];
  return { json, attachments };
}

/** Each file in the box, as a message names it. The same one can stand there twice. */
export const boxFiles = (attachments: readonly ComposerAttachment[]): MessageFile[] =>
  [...new Map(attachments.filter(file => !file.unavailable && file.validation.ok).map(messageFile).map(file => [file.attachmentId, file])).values()];

/** What a message with these takes along, once all of it is on its computer. Undefined: it can't go, and the person knows why. */
export async function sentFiles(folder: string, attachments: readonly ComposerAttachment[]): Promise<MessageFile[] | undefined> {
  const refused = attachments.filter(file => !file.validation.ok), gone = attachments.find(file => file.unavailable), files = boxFiles(attachments);
  try {
    if (gone) throw new Error(`The file for "${gone.name}" is unavailable — attach it again before sending`);
    if (files.length > ATTACHMENT_LIMITS.perMessage) throw new Error(`A message to another computer can have up to ${ATTACHMENT_LIMITS.perMessage} files.`);
    reportSkippedAttachments(refused.map(({ name, validation }) => ({ name, reason: validation.reason ?? "it can’t be attached" })), toast.error);
    if (refused.length) return undefined;
    await Promise.all(attachments.map(file => ensureFileAttachment(folder, file)));
    return files;
  } catch (error) {
    if (!(error instanceof RemoteFileTakenOut)) toast.error(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

/** The person took it out. A box can still hold it, as a file can be copied from one into another. `except`: the chat whose own box changes just now. */
export function takeAway(folder: string, attachmentId: string, except?: string): void {
  const bridge = activeRemoteHostBridge(), target = parseRemoteWorkspaceKey(folder);
  if (bridge && target && !bridge.queues.drafts.names(attachmentId, except)) bridge.attachments.remove(target, attachmentId);
}
