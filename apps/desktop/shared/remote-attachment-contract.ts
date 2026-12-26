import { z } from "zod";
import { safeAttachmentFilename, validateAttachmentFile } from "@zeros/protocol/attachment-policy";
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

/** The name on the computer's disk, which every system takes. */
export function attachmentFileName(shown: string): string {
  const kept = safeAttachmentFilename(shown).replace(/\.+$/, "") || "attachment";
  return RemoteCheckoutPathSchema.safeParse(kept).success ? kept : `_${kept}`;
}

/** What a message keeps of a file: enough to show it and to name it to the computer, never what is in it. */
export const MessageFileSchema = z.strictObject(file);
export type MessageFile = z.infer<typeof MessageFileSchema>;
/** Empty: none is left of those that a message had. */
export const MessageFilesSchema = z.array(MessageFileSchema).max(ATTACHMENT_LIMITS.perMessage).refine(files => distinct(files.map(row => row.attachmentId))).readonly();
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
  "attachments-full": "The files of this workspace would be more than 1 GB together.",
  "attachment-missing": "A file isn't on that computer any more. Attach it again.",
} as const;

export class AttachmentRefused extends Error {
  constructor(readonly code: keyof typeof ATTACHMENT_FAILURES) {
    super(ATTACHMENT_FAILURES[code]);
  }
}
