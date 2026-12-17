import { z } from "zod";
import { CLOUD_V2_LIVE_CHANNEL, parseLiveNotice } from "../chat-live.js";
import { CLOUD_V2_HISTORY_CHANNEL } from "../history-notices.js";
import { CloudV2PromptIdSchema } from "../prompt-contract.js";
import type { CloudV2PromptSignals } from "../prompt-signals.js";

const noticeSchema = z.object({ workspaceId: z.uuid(), chatId: CloudV2PromptIdSchema });
export const SESSION_RECORD_CHANNEL = "zeros_cloud_v2_session_record";
export const activityChannels = [CLOUD_V2_LIVE_CHANNEL, CLOUD_V2_HISTORY_CHANNEL, SESSION_RECORD_CHANNEL];
export const ActivityQuerySchema = z.strictObject({
  timeoutMs: z.coerce.number().int().min(0).max(25000).default(0),
  revision: z.string().max(512).optional(),
  after: CloudV2PromptIdSchema.optional(),
  sequence: z.coerce.number().int().min(0).max(400).default(0),
});
export type ActivityQuery = z.infer<typeof ActivityQuerySchema>;

export function activityKey(workspaceId: string, chatId: string, events: boolean) {
  return JSON.stringify([workspaceId, chatId, events]);
}

export function signalActivity(observer: CloudV2PromptSignals, channel: string, payload: string | undefined) {
  if (!observer.hasWaiters || !payload || payload.length > 8000) return;
  if (channel === CLOUD_V2_LIVE_CHANNEL) {
    const live = parseLiveNotice(payload);
    if (!live) return;
    if (live.state === "idle" || live.state === "waiting" || live.state === "failed")
      observer.wake(activityKey(live.workspaceId, live.chatId, false));
    observer.wake(activityKey(live.workspaceId, live.chatId, true));
  } else if (channel === CLOUD_V2_HISTORY_CHANNEL || channel === SESSION_RECORD_CHANNEL) {
    let notice: unknown;
    try { notice = JSON.parse(payload); } catch { return; }
    const identifiers = noticeSchema.safeParse(notice);
    if (identifiers.success) observer.wake(activityKey(identifiers.data.workspaceId, identifiers.data.chatId, true));
  }
}
