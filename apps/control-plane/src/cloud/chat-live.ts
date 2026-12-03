import { z } from "zod";

/** live-v1: a conversation's turn state, derived in SQL from its prompt outbox (`cloud_v2_chat_live_state`, 0288) and
 * announced once per committed change on this channel. The payload names identifiers, agent and model only. */
export const CLOUD_V2_LIVE_CHANNEL = "zeros_cloud_v2_live";

export const CLOUD_V2_LIVE_STATES = ["idle", "queued", "working", "waiting", "stopping", "failed"] as const;
export type CloudV2LiveState = typeof CLOUD_V2_LIVE_STATES[number];
const uuid = z.string().uuid();
const counter = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const state = z.enum(CLOUD_V2_LIVE_STATES);
/** Present while a message waits or a turn runs, and on a failure. `startedAt` once the turn began; `reason` on `failed`. */
export const CloudV2LiveTurnSchema = z.object({
  startedAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  agentId: z.string().min(1).max(64).optional(),
  model: z.string().max(256).optional(),
  userId: uuid.optional(),
  reason: z.enum(["failed", "interrupted", "start_failed"]).optional(),
}).strict();
export type CloudV2LiveTurn = z.infer<typeof CloudV2LiveTurnSchema>;
/** `revision` is the conversation's own live revision (not the queue revision), so a waiting change costs receipts
 * clients nothing. `transition` is present when the state changed. */
export const CloudV2LiveNoticeSchema = z.object({
  workspaceId: uuid, chatId: z.string().min(1).max(256), revision: counter, state,
  turn: CloudV2LiveTurnSchema.optional(),
  transition: z.object({ from: state, to: state }).strict().optional(),
}).strict();
export type CloudV2LiveNotice = z.infer<typeof CloudV2LiveNoticeSchema>;

export function parseLiveNotice(payload: string | undefined): CloudV2LiveNotice | null {
  if (!payload || payload.length > 8_000) return null;
  try {
    const parsed = CloudV2LiveNoticeSchema.safeParse(JSON.parse(payload));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}
