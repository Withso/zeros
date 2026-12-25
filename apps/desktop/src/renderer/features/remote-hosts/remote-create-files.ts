import { toast } from "@/renderer/shared/ui/primitives/elements";
import { ATTACHMENT_LIMITS } from "../../../../shared/remote-attachment-contract";
import { messageFile } from "../../platform/bridge/remote-message-files";
import type { CreateComposerDraft } from "../../state/create-composer-drafts";
import { prepareAttachmentSource } from "../agent/attachment-sources";
import type { ComposerAttachment } from "../agent/composer-attachments";
import type { ComposerInitialContent } from "../agent/composer-editor";
import { boxContent, boxFiles, filesToSend } from "./remote-box-files";
import type { KeptFile, RemoteCreateDraft } from "./remote-create-drafts";

const NOT_KEPT = "Couldn't save an attachment on this device. Attach it again.";
/** Its bytes, on this device: no workspace is there yet that could have them. */
const keep = (attachment: ComposerAttachment) => prepareAttachmentSource(Object.assign(attachment, { sourcePortable: true }), true);

/** What Create's box shows for what was written for a computer. */
export function createContent({ text, files = [] }: RemoteCreateDraft): ComposerInitialContent {
  const content = boxContent(text, files);
  for (const [n, { sourceRecoveryId }] of files.entries()) Object.assign(content.attachments[n]!, { sourceRecoveryId, sourcePortable: true });
  return content;
}

/** The files in Create's box. From here on each of them is kept. */
export function keptFiles(attachments: readonly ComposerAttachment[]): KeptFile[] {
  return boxFiles(attachments).map(file => {
    const attachment = attachments.find(row => messageFile(row).attachmentId === file.attachmentId)!;
    keep(attachment).catch(() => toast.error(NOT_KEPT, { id: "create-file-not-kept" }));
    return { ...file, sourceRecoveryId: attachment.sourceRecoveryId! };
  });
}

/** Whether a computer can take what stands in Create's box, asked before a workspace is made for it. False: the person knows why. */
export async function filesAreReady(attachments: readonly ComposerAttachment[]): Promise<boolean> {
  if (!filesToSend(attachments)) return false;
  try {
    await Promise.all(attachments.map(keep));
    return true;
  } catch {
    toast.error(NOT_KEPT, { id: "create-file-not-kept" });
    return false;
  }
}

/** A copy for a computer of what is written on Create for this Mac or Cloud. Both name the same bytes. Folders stay: they are paths on this Mac. */
export function copyForComputer({ text, attachments }: Pick<CreateComposerDraft, "text" | "attachments">): RemoteCreateDraft {
  const files = boxFiles(attachments.filter(file => file.sourceRecoveryId).map(file => ({ ...file, contextAttachmentId: file.sourceRecoveryId })))
    .map(file => ({ ...file, attachmentId: crypto.randomUUID() as string, sourceRecoveryId: file.attachmentId }));
  const small = files.filter(file => file.size <= ATTACHMENT_LIMITS.fileBytes);
  if (small.length < files.length) toast.info("Files over 100 MB can’t go to another computer, so they stayed behind.");
  return { text: text.trim() && text, ...(small.length && { files: small }) };
}
