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
import { createDrafts } from "./remote-create-drafts";

/** What files here were made from: an issue, so that another one can take its place, a terminal, or words of a chat. And what the
 * box calls those. A message keeps neither. */
const sources = new Map<string, string>(), names = new Map<string, string>();
export const nameSource = (sourceKey: string, name: string): void => { names.set(sourceKey, name); };
/** A copy of a file, under an id of its own. */
export function copyOf<F extends MessageFile>(file: F): F {
  const attachmentId: string = crypto.randomUUID(), source = sources.get(file.attachmentId);
  if (source) sources.set(attachmentId, source);
  return { ...file, attachmentId };
}

/** The files of a message that is written again. The first thing the box does is to look whether its computer has them. */
const inBox = (file: MessageFile): ComposerAttachment => ({
  id: `att-${file.attachmentId}`, contextAttachmentId: file.attachmentId, diskPath: messageFilePath(file), name: file.name, mimeType: file.mimeType, size: file.size,
  kind: file.mimeType.startsWith("image/") ? "image" : "file", delivery: "reference", data: "", validation: { ok: true }, sourceKey: sources.get(file.attachmentId),
});

/** What the box shows for a message. Where its files stood in the text isn't kept, so they stand in front of it, as in the chat. */
export function boxContent(text: string, files: readonly MessageFile[] = []): ComposerInitialContent {
  const attachments = files.map(inBox), json = textToDoc(text) as { content: { content?: object[] }[] }, [line] = json.content;
  line!.content = [...attachments.map(file => { const pill = attachmentNodeContent([file])[0]!; return file.sourceKey ? { ...pill, attrs: { ...pill.attrs, sourceKey: file.sourceKey, label: names.get(file.sourceKey) ?? "" } } : pill; }), ...line!.content ?? []];
  return { json, attachments };
}

/** Each file in the box, as a message names it. The same one can stand there twice. */
export const boxFiles = (attachments: readonly ComposerAttachment[]): MessageFile[] =>
  [...new Map(attachments.filter(file => !file.unavailable && file.validation.ok).map(attachment => {
    const file = messageFile(attachment);
    if (attachment.sourceKey) sources.set(file.attachmentId, attachment.sourceKey);
    return [file.attachmentId, file];
  })).values()];

/** What a draft keeps of them: as many as a message can have. Of more than that the last pictures are left out, and never the
 * words that belong to them, which stand behind them. */
export function draftFiles(attachments: readonly ComposerAttachment[]): MessageFile[] {
  const files = boxFiles(attachments), over = files.length - ATTACHMENT_LIMITS.perMessage;
  if (over <= 0) return files;
  const left = new Set(files.filter(file => file.mimeType.startsWith("image/")).slice(-over));
  return files.filter(file => !left.has(file)).slice(0, ATTACHMENT_LIMITS.perMessage);
}

type Say = (why: string) => void;
const sayError: Say = why => void toast.error(why);
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** The files of a message, or undefined where no computer would take it with them. `say` tells the person why. */
export function filesToSend(attachments: readonly ComposerAttachment[], say = sayError): MessageFile[] | undefined {
  const refused = attachments.filter(file => !file.validation.ok), gone = attachments.find(file => file.unavailable), files = boxFiles(attachments);
  const why = gone ? `The file for "${gone.name}" is unavailable — attach it again before sending`
    : files.length > ATTACHMENT_LIMITS.perMessage ? `A message to another computer can have up to ${ATTACHMENT_LIMITS.perMessage} files.`
      : files.reduce((sum, { size }) => sum + size, 0) > ATTACHMENT_LIMITS.workspaceBytes ? "A workspace on another computer can have up to 1 GB of sent files." : undefined;
  if (why) return void say(why);
  reportSkippedAttachments(refused.map(({ name, validation }) => ({ name, reason: validation.reason ?? "it can’t be attached" })), say);
  return refused.length ? undefined : files;
}

/** What a message with these takes along, once all of it is on its computer. Undefined: it can't go, and the person knows why. */
export async function sentFiles(folder: string, attachments: readonly ComposerAttachment[], say = sayError): Promise<MessageFile[] | undefined> {
  const files = filesToSend(attachments, say);
  try {
    if (files) await Promise.all(attachments.map(file => ensureFileAttachment(folder, file)));
    return files;
  } catch (error) {
    if (!(error instanceof RemoteFileTakenOut)) say(reasonOf(error));
    return undefined;
  }
}

/** The person took it out. A box can still hold it, as a file can be copied from one into another. `except`: the chat whose own box changes just now. */
export function takeAway(folder: string, attachmentId: string, except?: string): void {
  const bridge = activeRemoteHostBridge(), target = parseRemoteWorkspaceKey(folder);
  if (!bridge || !target || bridge.queues.drafts.names(attachmentId, except)) return;
  createDrafts.gone(attachmentId);
  bridge.attachments.remove(target, attachmentId);
}
