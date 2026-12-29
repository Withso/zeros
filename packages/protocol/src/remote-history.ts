import { z } from 'zod';
import {
  REMOTE_AGENT_TODOS_MAX, REMOTE_HISTORY_REPLY_BYTES, REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES, RemoteInterruptionSchema,
  RemoteTodoSchema, RemoteToolContentSchema, RemoteToolLocationSchema, RemoteToolKindSchema, RemoteToolStatusSchema, RemoteTranscriptTextSchema,
} from './remote-agents';
import { RemoteSenderSchema } from './remote-people';

/**
 * Revision 1. An app engine offers both reads through session.operations.
 * Its stored rows replace the messages.window event fold for the entire host.
 * The chat id is the host's public id. Message and turn ids are chat-local.
 */
export const REMOTE_HISTORY_MAX_ROWS = 200;
export const REMOTE_HISTORY_MAX_BYTES = REMOTE_HISTORY_REPLY_BYTES;
const uuid = z.uuid().refine(id => id === id.toLowerCase());
const id = z.string().min(1).max(1024);
const time = z.int().nonnegative();
const cursor = z.string().regex(/^[A-Za-z0-9_-]{32}$/);
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

export const REMOTE_HISTORY_READS = {
  'chats.history': z.strictObject({ chatId: uuid, limit: z.int().positive().max(REMOTE_HISTORY_MAX_ROWS), beforeMsgId: id.optional() }),
  'chats.historyChanges': z.strictObject({ chatId: uuid, since: cursor }),
};
export type RemoteHistoryParams = z.infer<(typeof REMOTE_HISTORY_READS)['chats.history']>;
export type RemoteHistoryChangesParams = z.infer<(typeof REMOTE_HISTORY_READS)['chats.historyChanges']>;

const base = { turnId: id.optional(), parentToolId: id.optional() };
const label = z.string().max(4096);
const questionStamp = z.strictObject({
  outcome: z.enum(['answered', 'declined', 'skipped']), summary: label.optional(),
  answers: z.array(z.strictObject({ prompt: label, value: label })).max(64).optional(),
});
const projectRelative = (path: string) => !path.startsWith('~/') && !/^[a-z][a-z0-9+.-]*:/i.test(path);
const attachment = z.strictObject({
  name: z.string().min(1).max(1024).refine(name => !/[\\/:\p{Cc}]/u.test(name)),
  kind: z.enum(['image', 'text', 'file']),
});
/** Only project-relative file references and attachment labels. Unsupported messages keep their place. */
export const RemoteHistoryMessageSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    ...base, kind: z.literal('text'), role: z.enum(['user', 'agent', 'thought', 'system']), text: RemoteTranscriptTextSchema,
    attachments: z.array(attachment).max(64).optional(), steeredTurnId: id.optional(), phase: z.enum(['commentary', 'partial_answer', 'final_answer']).optional(),
    updatedAt: time.optional(), durationMs: time.optional(), display: z.literal('quiet').optional(),
    redacted: z.boolean().optional(), retracted: z.literal(true).optional(), sender: RemoteSenderSchema.optional(), interruption: RemoteInterruptionSchema,
  }),
  z.strictObject({
    ...base, kind: z.literal('thinking'), text: RemoteTranscriptTextSchema, redacted: z.boolean().optional(), durationMs: time.optional(),
  }),
  z.strictObject({
    ...base, kind: z.literal('tool'), toolCallId: id, title: label, toolKind: RemoteToolKindSchema.optional(),
    status: RemoteToolStatusSchema, updatedAt: time, settledAt: time.optional(), display: z.literal('quiet').optional(),
    content: z.array(RemoteToolContentSchema.refine(item => item.type === 'text' || projectRelative(item.path))).max(16).optional(),
    locations: z.array(RemoteToolLocationSchema.refine(item => projectRelative(item.path))).max(32).optional(),
    todos: z.array(RemoteTodoSchema).max(REMOTE_AGENT_TODOS_MAX).optional(), questionStamp: questionStamp.optional(),
  }),
  z.strictObject({
    ...base, kind: z.literal('mode_switch'), axis: z.enum(['phase', 'permission', 'tier']),
    from: label, to: label, source: z.enum(['user', 'agent']), reason: label.optional(),
  }),
  z.strictObject({
    ...base, kind: z.literal('subagent'), marker: z.enum(['start', 'end']), subagentId: id, parentToolId: id,
    description: label.optional(), summary: label.optional(),
  }),
  z.strictObject({
    ...base, kind: z.literal('error_notice'), severity: z.enum(['warning', 'error']), message: label, recoverable: z.boolean(),
  }),
  z.strictObject({ ...base, kind: z.literal('omitted'), userTurn: z.literal(true).optional(), steeredTurnId: id.optional() }),
]);
export type RemoteHistoryMessage = z.infer<typeof RemoteHistoryMessageSchema>;
export const RemoteHistoryRowSchema = z.strictObject({
  msgId: id, ord: z.int().nonnegative(), createdAt: time, message: RemoteHistoryMessageSchema,
}).refine(row => bytes(row) <= REMOTE_TRANSCRIPT_ENTRY_MAX_BYTES);
export type RemoteHistoryRow = z.infer<typeof RemoteHistoryRowSchema>;

const rows = z.array(RemoteHistoryRowSchema).max(REMOTE_HISTORY_MAX_ROWS)
  .refine(page => new Set(page.map(row => row.msgId)).size === page.length &&
    new Set(page.map(row => row.ord)).size === page.length);
function opening(message: RemoteHistoryMessage) {
  return (message.kind === 'text' && message.role === 'user' || message.kind === 'omitted' && message.userTurn) &&
    message.steeredTurnId === undefined;
}
const fits = (answer: unknown) => bytes(answer) <= REMOTE_HISTORY_MAX_BYTES;
const reset = z.strictObject({ chatId: uuid, reset: z.literal(true) });
/** A missing beforeMsgId resets the window. Older pages never move the live change cursor. */
export const RemoteHistoryPageSchema = z.strictObject({
  chatId: uuid, cursor: cursor.optional(), rows, turnOpening: RemoteHistoryRowSchema.optional(), hasOlder: z.boolean(),
}).refine(page => page.rows.every((row, i) => !i || row.ord > page.rows[i - 1]!.ord) &&
  (!page.hasOlder || page.rows.length > 0) && (!page.turnOpening || (page.hasOlder && opening(page.turnOpening.message) &&
    page.turnOpening.ord < page.rows[0]!.ord && page.rows.every(row => row.msgId !== page.turnOpening!.msgId))))
  .refine(fits);
export type RemoteHistoryPage = z.infer<typeof RemoteHistoryPageSchema>;
export const RemoteHistoryResultSchema = z.union([RemoteHistoryPageSchema, reset]);
export type RemoteChatHistory = z.infer<typeof RemoteHistoryResultSchema>;

/**
 * In change order. The cursor covers only delivered changes when more is true.
 * A forgotten cursor, restart or removal of rows resets the window.
 */
export const RemoteHistoryChangesResultSchema = z.union([
  z.strictObject({ chatId: uuid, cursor, rows, more: z.boolean() })
    .refine(change => !change.more || change.rows.length > 0).refine(fits),
  reset,
]);
export type RemoteChatHistoryChanges = z.infer<typeof RemoteHistoryChangesResultSchema>;

/** Only for connections that opened this chat with chats.history. Cursors only support equality. */
export const RemoteHistoryEventSchema = z.strictObject({ kind: z.literal('history'), workspaceId: uuid, chatId: uuid, cursor });
export type RemoteHistoryEvent = z.infer<typeof RemoteHistoryEventSchema>;

export function answersHistoryPage(request: RemoteHistoryParams, answer: RemoteChatHistory): boolean {
  if (request.chatId !== answer.chatId) return false;
  if ('reset' in answer) return request.beforeMsgId !== undefined;
  return answer.rows.length <= request.limit && (request.beforeMsgId === undefined
    ? answer.cursor !== undefined
    : answer.cursor === undefined && !answer.rows.some(row => row.msgId === request.beforeMsgId));
}
