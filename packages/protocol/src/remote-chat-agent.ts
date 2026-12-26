import { z } from 'zod';

export const REMOTE_CHAT_AGENT_LIMITS = Object.freeze({ commands: 512, name: 128, description: 512, hint: 256, categories: 32 });
const limit = REMOTE_CHAT_AGENT_LIMITS, tokens = z.int().min(0).max(100_000_000);

export const RemoteCompactionSchema = z.enum(['running', 'done', 'failed']);
export type RemoteCompaction = z.infer<typeof RemoteCompactionSchema>;

/** What the message box of a chat needs to know of its agent. As the agent last said it, on the computer it runs on. */
export const RemoteChatAgentSchema = z.strictObject({
  /** What "/" offers. Null: no session of this agent has said it yet since that computer started. */
  commands: z.array(z.strictObject({
    name: z.string().min(1).max(limit.name), description: z.string().max(limit.description), hint: z.string().min(1).max(limit.hint).optional(), kind: z.enum(['command', 'skill']).optional(),
  })).max(limit.commands).nullable(),
  /** How full its context is, as it last said. Null: it hasn't said since that computer started. */
  context: z.strictObject({
    used: tokens, size: tokens, autoCompactAt: tokens.nullable(),
    categories: z.array(z.strictObject({ name: z.string().min(1).max(limit.name), tokens, kind: z.enum(['used', 'free', 'buffer', 'deferred']).optional() })).max(limit.categories).optional(),
  }).nullable(),
  /** The turn that "Compact now" names, for whoever sent it. Null: nothing to compact now, or not for this person. */
  compact: z.strictObject({ turnId: z.uuid() }).nullable(),
  /** It compacts at this moment. */
  compacting: z.boolean(),
  /** What became of "Compact now" since its last turn, only when asked for (`includeCompaction`). Null: nobody pressed it. */
  compaction: RemoteCompactionSchema.nullable().optional(),
});
export type RemoteChatAgent = z.infer<typeof RemoteChatAgentSchema>;
export const REMOTE_CHAT_AGENT_READ = 'chats.agent';
export const RemoteChatAgentParamsSchema = z.strictObject({ chatId: z.uuid(), includeCompaction: z.literal(true).optional() });
