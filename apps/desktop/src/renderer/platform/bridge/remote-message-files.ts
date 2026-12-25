import type { AgentMessage, AgentTextMessageAttachment } from "@zeros/protocol/agent-messages";
import { contextAttachmentPath } from "@zeros/protocol/attachment-policy";
import { FILE_DOWNLOAD_MIME_TYPE } from "@zeros/protocol/file-media";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { ATTACHMENT_LIMITS, attachmentFileName, type MessageAttachments, type MessageFile } from "../../../../shared/remote-attachment-contract";
import type { PanelHost } from "./remote-panel-requests";
import type { RemotePrompt } from "./remote-transcripts";

type Files = readonly MessageFile[];
const NONE: Files = [];
const MAX_MESSAGES = 5_000;

/** Where a message's file lies in its workspace. */
export const messageFilePath = ({ attachmentId, name }: Pick<MessageFile, "attachmentId" | "name">) => contextAttachmentPath(attachmentId, attachmentFileName(name));

const UNSAFE = /[/\\\p{Cc}\p{Cs}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
/** A file from the box, as its computer takes it: by the id at the end of its own, and with a name and a type that nothing refuses. */
export function messageFile({ id, contextAttachmentId = id, name, mimeType, size }: { id: string; contextAttachmentId?: string; name: string; mimeType: string; size: number }): MessageFile {
  const shown = name.replace(UNSAFE, "_"), [type = ""] = mimeType.split(";");
  return {
    attachmentId: contextAttachmentId.slice(-36), name: /^\.{0,2}$/.test(shown) ? "attachment" : shown.length > 255 ? shown.slice(0, 200) + shown.slice(-55) : shown,
    mimeType: /^[\w.+-]{1,60}\/[\w.+-]{1,60}$/.test(type.trim()) ? type.trim() : FILE_DOWNLOAD_MIME_TYPE, size,
  };
}

/** As a message here or in Cloud names its file. */
const shownFile = (file: MessageFile): AgentTextMessageAttachment => ({
  name: file.name, mimeType: file.mimeType, size: file.size, kind: file.mimeType.startsWith("image/") ? "image" : "file",
  delivery: "reference", attachmentId: file.attachmentId, diskPath: messageFilePath(file),
});

/** Where a file stood in the text isn't kept, so they stand in front of it. */
export function withFiles<M extends AgentMessage>(message: M, files: Files | undefined): M {
  if (!files?.length || message.kind !== "text") return message;
  const attachments = files.map(shownFile);
  return { ...message, attachments, segments: [
    ...attachments.map(file => ({ ...file, type: "attachment" as const })), ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
  ] };
}

/** The operation that sent it. */
export const messageSender = (message: AgentMessage) => message.kind === "text" && message.role === "user" ? (message as RemotePrompt).sender?.operationId : undefined;

/** Which files each message came with, by the operation that sent it. That never changes, so a computer is asked once for each. */
export class RemoteMessageFiles {
  private readonly known = new Map<string, Files>();

  /** What this device sent, it knows. */
  know(target: PanelHost["target"], operationId: string, files: Files = NONE): void {
    this.known.set(remoteScopedId(target, operationId), files);
    for (const oldest of this.known.keys()) if (this.known.size > MAX_MESSAGES) this.known.delete(oldest); else break;
  }

  /** Those of a computer that takes no files, and those it doesn't tell of, have none. */
  async of(host: PanelHost, operationIds: readonly string[]): Promise<ReadonlyMap<string, Files>> {
    const key = (id: string) => remoteScopedId(host.target, id), asked = [...new Set(operationIds)];
    const unknown = asked.filter(id => !this.known.has(key(id)));
    if (unknown.length && await host.supports("chats.attachments", 1))
      for (let at = 0; at < unknown.length; at += ATTACHMENT_LIMITS.messages) {
        const ids = unknown.slice(at, at + ATTACHMENT_LIMITS.messages);
        const told = new Map((await host.read<MessageAttachments>("chats.attachments", { operationIds: ids })).messages.map(message => [message.operationId, message.files]));
        for (const id of ids) this.know(host.target, id, told.get(id));
      }
    return new Map(asked.map(id => [id, this.known.get(key(id)) ?? NONE]));
  }

  /** The same messages, each with its files. */
  async on(host: PanelHost, messages: AgentMessage[]): Promise<AgentMessage[]> {
    const files = await this.of(host, messages.flatMap(message => messageSender(message) ?? []));
    return messages.map(message => withFiles(message, files.get(messageSender(message) ?? "")));
  }

  forget(hostId = ""): void {
    for (const key of this.known.keys()) if (key.startsWith(hostId && `remote:${hostId}:`)) this.known.delete(key);
  }
}
