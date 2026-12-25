import { z } from "zod";
import { RemoteSenderSchema } from "./remote-people";

// ── Going on from an earlier point of a chat on a connected host ────────────
//
// A host's record of a chat only grows. What a person took back is left out of everything that is read from it, and "Undo"
// brings it back while nothing was written since. A session hears of it once it announced `chat-rewinds`. Every other one
// still gets the whole record.

const seq = z.int().positive();
const uuid = z.uuid().refine(value => value === value.toLowerCase(), "Use the lowercase form of this id");

/**
 * From this message on, which began a turn. `lastPrompt`: the newest message of the chat that the app knows, so that nobody
 * takes back one that they never saw.
 */
export const RemoteRewindRequestSchema = z.strictObject({ from: seq, lastPrompt: seq })
  .refine(({ from, lastPrompt }) => lastPrompt >= from, "The newest message is no older than the one to go back to");
export type RemoteRewindRequest = z.infer<typeof RemoteRewindRequestSchema>;

/** The first and the last entry that was taken back, by their numbers in the chat's record. */
export const RemoteRewoundRangeSchema = z.strictObject({ from: seq, to: seq });
export type RemoteRewoundRange = z.infer<typeof RemoteRewoundRangeSchema>;

export const RemoteUndoableRewindSchema = z.strictObject({
  rewindId: uuid, by: z.strictObject({ accountId: uuid.nullable(), controllerId: uuid }),
});
export type RemoteUndoableRewind = z.infer<typeof RemoteUndoableRewindSchema>;

/** With a page of the chat, to a session that knows of it. `undo` only with the newest page. */
export const RemoteRewoundSchema = z.strictObject({
  /** `by`: who took back what somebody else had written. */
  ranges: z.array(RemoteRewoundRangeSchema.extend({ by: RemoteSenderSchema.omit({ operationId: true }).optional() })), undo: RemoteUndoableRewindSchema.optional(),
});
export type RemoteRewound = z.infer<typeof RemoteRewoundSchema>;

/** `gone`: the chat isn't as the app knew it, so it has to read it again. `working`: the agent has to be stopped first. */
export const RemoteRewindResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("rewound"), rewindId: uuid, ...RemoteRewoundRangeSchema.shape }),
  z.strictObject({ state: z.enum(["gone", "working"]) }),
]);
export const RemoteUndoRewindResultSchema = z.strictObject({ state: z.enum(["undone", "gone", "working"]) });

/** What was taken back, or came back: a session that shows the chat reads it again. */
export const RemoteRewoundEventSchema = z.strictObject({
  kind: z.literal("rewound"), workspaceId: uuid, chatId: uuid, ...RemoteRewoundRangeSchema.shape, undone: z.boolean(),
});
