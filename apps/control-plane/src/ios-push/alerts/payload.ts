import { createHash } from "node:crypto";

export const IOS_ALERT_STATES = { turn_finished: "completed", needs_input: "waiting", turn_failed: "failed", workspace_start_failed: "start_failed" } as const;
export type IosAlertKind = keyof typeof IOS_ALERT_STATES;
export type IosTurnAlert = {
  workspaceId: string; chatId: string; userMessageId: string; kind: IosAlertKind;
  state: typeof IOS_ALERT_STATES[IosAlertKind]; occurredAt: number;
};
export const IOS_ALERT_LIFETIME_SECONDS = 600;

export function alertNotification({ workspaceId, chatId, userMessageId, kind, state, occurredAt }: IosTurnAlert) {
  return {
    collapseId: createHash("sha256").update(JSON.stringify([chatId, kind])).digest("base64url"),
    body: { aps: { alert: { "loc-key": kind }, "thread-id": chatId }, workspaceId, chatId, userMessageId, kind, state, occurredAt },
  };
}
