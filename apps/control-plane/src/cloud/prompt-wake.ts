import { z } from "zod";
import type { Context } from "hono";
import type { Tx } from "../db.js";
import { HttpError } from "../authz.js";
import { CloudV2PromptIdSchema } from "./prompt-contract.js";

export const PROMPT_WAKE_FEATURE = "prompt-wake-v1";
const count = z.string().max(64).regex(/^\d+\.\d+\.\d+$/);
const guard = z.object({ chatId: CloudV2PromptIdSchema, expectedStopCount: count }).strict();
export type PromptWakeGuard = z.infer<typeof guard>;
export const requestsPromptWake = (c: Context) => c.req.header("X-Zeros-Client-Features")?.split(",").some(value => value.trim() === PROMPT_WAKE_FEATURE);
const invalid = () => new HttpError(400, "invalid_request", "Invalid message wake request");

export async function wakeOptions(c: Context) {
  const parsed = guard.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) throw invalid();
  return { wakeGuard: parsed.data };
}

export async function readSend(c: Context) {
  const raw: unknown = await c.req.json().catch(() => null);
  if (!requestsPromptWake(c)) return { prompt: raw };
  const parsed = z.object({ expectedStopCount: count }).passthrough().safeParse(raw);
  if (!parsed.success) throw invalid();
  const { expectedStopCount, ...prompt } = parsed.data;
  return { prompt, expectedStopCount };
}

// One opaque comparison value per chat. An idle or silent stop advances the workspace
// generation even with an empty queue. Stop while already asleep only sets person_stopped_at.
export const STOP_COUNT_SQL = `concat_ws('.',coalesce(c.epoch,0),w.stop_generation,
  coalesce((extract(epoch FROM w.person_stopped_at)*1000)::bigint,0))`;

/** Both callers hold the workspace lock that serializes Stop and enqueue. */
export async function assertPromptWake(tx: Tx, workspaceId: string, guard: PromptWakeGuard) {
  const { rows } = await tx.query<{ count: string }>(`SELECT ${STOP_COUNT_SQL} AS count
    FROM cloud_v2_workspaces w LEFT JOIN cloud_v2_prompt_chats c ON c.workspace_id=w.id AND c.chat_id=$2
    WHERE w.id=$1`, [workspaceId, guard.chatId]);
  if (rows[0]?.count !== guard.expectedStopCount)
    throw new HttpError(409, "workspace_stopped", "The chat or workspace was stopped while this message was waiting");
}
