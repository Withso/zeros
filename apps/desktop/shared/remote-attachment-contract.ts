import { z } from "zod";
import type { AgentMessage, AgentTextMessageAttachment } from "@zeros/protocol/agent-messages";
import { contextAttachmentPath, safeAttachmentFilename, validateAttachmentFile } from "@zeros/protocol/attachment-policy";
import { RemoteCheckoutPathSchema } from "@zeros/protocol/remote-operation-catalog";
import { base64, base64Bytes, MAX_TRANSFER_BYTES } from "./remote-checkout-contract";

/**
 * Files a person adds to a message in a chat on another computer. The app sends
 * a file in pieces, then only its id with the message. It lies in the
 * workspace's own `.context/attachments/`, as in Local and Cloud, so whoever may
 * read that workspace may read it. The computer tells the agent where it is.
 */
export const ATTACHMENT_LIMITS = Object.freeze({
  fileBytes: 100_000_000,
  /** All files of one workspace together. Archiving keeps as much. */
  workspaceBytes: 1_000_000_000,
  perMessage: 50,
  /** Messages one read asks about. */
  messages: 50,
  /** How long a file stays that no message names. */
  unsentMs: 7 * 24 * 60 * 60_000,
});

const uuid = z.uuid().refine(value => value === value.toLowerCase());
export const AttachmentIdSchema = uuid;
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.int().min(0).max(ATTACHMENT_LIMITS.fileBytes);
const distinct = (ids: string[]) => new Set(ids).size === ids.length;
/** One plain file name, as people see it: no folder, no control character, nothing that turns the text around. */
const name = z.string().min(1).max(255).refine(value => value !== "." && value !== ".." &&
  !/[/\\\p{Cc}\p{Cs}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value));
const file = { attachmentId: uuid, name, mimeType: z.string().max(128).regex(/^[\w.+-]+\/[\w.+-]+$/), size };

/** The name on the computer's disk, which every system takes. One Git would read as a rule could undo the rule that keeps these files out of the work. */
export function attachmentFileName(shown: string): string {
  const kept = safeAttachmentFilename(shown).replace(/\.+$/, "") || "attachment";
  return RemoteCheckoutPathSchema.safeParse(kept).success && kept.toLowerCase() !== ".gitignore" ? kept : `_${kept}`;
}

/** What a message keeps of a file: enough to show it and to name it to the computer, never what is in it. */
export const MessageFileSchema = z.strictObject(file);
export type MessageFile = z.infer<typeof MessageFileSchema>;
/** Empty: none is left of those that a message had. */
export const MessageFilesSchema = z.array(MessageFileSchema).max(ATTACHMENT_LIMITS.perMessage).refine(files => distinct(files.map(row => row.attachmentId))).readonly();
/** What a draft keeps of them: as many as a message can have. Of more than that the last pictures are left out, and never the
 * words that belong to them, which stand behind them. */
export function draftFiles(files: MessageFile[], most: number = ATTACHMENT_LIMITS.perMessage): MessageFile[] {
  const over = files.length - most;
  if (over <= 0) return files;
  const left = new Set(files.filter(file => file.mimeType.startsWith("image/")).slice(-over));
  return files.filter(file => !left.has(file)).slice(0, most);
}

/** Where a message's file lies in its workspace. */
export const messageFilePath = ({ attachmentId, name }: Pick<MessageFile, "attachmentId" | "name">) => contextAttachmentPath(attachmentId, attachmentFileName(name));

/** As a message here or in Cloud names its file. */
const shownFile = (file: MessageFile): AgentTextMessageAttachment => ({
  name: file.name, mimeType: file.mimeType, size: file.size, kind: file.mimeType.startsWith("image/") ? "image" : "file",
  delivery: "reference", attachmentId: file.attachmentId, diskPath: messageFilePath(file),
});

/** Where a file stood in the text isn't kept, so they stand in front of it. */
export function withFiles<M extends AgentMessage>(message: M, files: readonly MessageFile[] | undefined): M {
  if (!files?.length || message.kind !== "text") return message;
  const attachments = files.map(shownFile);
  return { ...message, attachments, segments: [
    ...attachments.map(file => ({ ...file, type: "attachment" as const })), ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
  ] };
}

/** A file can go without a word, as in Local and Cloud. Nothing at all can't. */
export const saysSomething = (text: string, files: readonly unknown[] | undefined) => !!text || !!files?.length;

export const AttachmentIdsSchema = z.array(uuid).max(ATTACHMENT_LIMITS.perMessage).refine(distinct);

export const ATTACHMENT_CHANGES = {
  /**
   * One piece. Its first one fixes the file, and a piece may come again. With no
   * bytes it only asks whether there is room, and how far the file got.
   * `restart`: the computer has none of it, so begin at 0.
   */
  "chats.attach": {
    params: z.strictObject({ ...file, digest, offset: size, encoding: z.literal("base64"), base64 })
      .refine(piece => piece.offset + base64Bytes(piece.base64) <= piece.size && validateAttachmentFile(piece).ok),
    result: z.discriminatedUnion("state", [
      z.strictObject({ attachmentId: uuid, state: z.literal("receiving"), received: size }),
      z.strictObject({ attachmentId: uuid, state: z.literal("restart") }),
      z.strictObject({ attachmentId: uuid, state: z.literal("attached") }),
    ]),
  },
  /** Takes a file away again. Not one that a message names, nor somebody else's. */
  "chats.detach": {
    params: z.strictObject({ attachmentId: uuid }),
    result: z.strictObject({ attachmentId: uuid, detached: z.boolean() }),
  },
} as const;

export const ATTACHMENT_READS = {
  /** Which files each message came with, by the operation that sent it. A message without one is left out. */
  "chats.attachments": {
    params: z.strictObject({ operationIds: z.array(uuid).min(1).max(ATTACHMENT_LIMITS.messages).refine(distinct) }),
    result: z.strictObject({ messages: z.array(z.strictObject({
      operationId: uuid, files: z.array(MessageFileSchema).min(1).max(ATTACHMENT_LIMITS.perMessage),
    })).max(ATTACHMENT_LIMITS.messages) }),
  },
  /** One piece of a file that is still as it was attached. */
  "chats.attachment": {
    params: z.strictObject({ attachmentId: uuid, offset: size, maxBytes: z.int().positive().max(MAX_TRANSFER_BYTES) }),
    result: z.strictObject({ attachmentId: uuid, digest, size, offset: size, encoding: z.literal("base64"), base64 }),
  },
} as const;

export type AttachmentPiece = z.infer<(typeof ATTACHMENT_CHANGES)["chats.attach"]["params"]>;
export type AttachmentProgress = z.infer<(typeof ATTACHMENT_CHANGES)["chats.attach"]["result"]>;
export type AttachmentRead = z.infer<(typeof ATTACHMENT_READS)["chats.attachment"]["params"]>;
export type MessageAttachments = z.infer<(typeof ATTACHMENT_READS)["chats.attachments"]["result"]>;

/** What a text in the box was made from, and what the box calls it. Its message keeps neither, so an older app still reads that. */
export const MAX_LABEL = 1_000;
export const FileSourceSchema = z.strictObject({ key: z.string().min(1).max(1_000), label: z.string().max(MAX_LABEL) });
export type FileSource = z.infer<typeof FileSourceSchema>;

/**
 * What a window has main do with a file of a message box. `begin`, then `write` for each part and `finish`: from there on it
 * lies sealed on this device, and main brings it to its computer. `have`: the same for one that lies here already.
 */
export type DeviceFileAction =
  | { do: "begin"; file: MessageFile; source?: FileSource }
  | { do: "write"; attachmentId: string; base64: string }
  | { do: "finish" | "have"; attachmentId: string }
  | { do: "read"; attachmentId: string; offset: number; maxBytes: number }
  /** Answers once they are on their computer. */
  | { do: "bring"; files: readonly MessageFile[] }
  /** The person took it out of the box. */
  | { do: "remove"; attachmentId: string };

/** Whether an answer is the one to this request. */
export const answersAttachment = {
  piece(params: unknown, result: unknown): boolean {
    const piece = params as AttachmentPiece, answer = result as AttachmentProgress;
    return answer.attachmentId === piece.attachmentId && (answer.state !== "receiving" ||
      (answer.received >= piece.offset + base64Bytes(piece.base64) && answer.received < piece.size));
  },
  files(params: unknown, result: unknown): boolean {
    const asked = new Set((params as { operationIds: string[] }).operationIds), ids = (result as MessageAttachments).messages.map(message => message.operationId);
    return distinct(ids) && ids.every(id => asked.has(id));
  },
  read(params: unknown, result: unknown): boolean {
    const asked = params as AttachmentRead, part = result as { attachmentId: string; size: number; offset: number; base64: string };
    return part.attachmentId === asked.attachmentId && part.offset === asked.offset && part.offset <= part.size &&
      base64Bytes(part.base64) === Math.min(asked.maxBytes, part.size - part.offset);
  },
};

/** Why the computer took no file, or no message with one. */
export const ATTACHMENT_FAILURES = {
  "uploads-full": "Other files are on their way to this computer. This one can come after them.",
  "attachments-full": "The files of this workspace would be more than 1 GB together.",
  "attachment-missing": "A file isn't on that computer any more. Attach it again.",
} as const;

export class AttachmentRefused extends Error {
  constructor(readonly code: keyof typeof ATTACHMENT_FAILURES) {
    super(ATTACHMENT_FAILURES[code]);
  }
}
