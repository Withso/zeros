/** Main -> renderer: a device-channel NotifyUser; mark the chat unread. */
export const NOTIFY_USER_ATTENTION_EVENT = "notify-user:attention";
/** Main -> renderer: consume the latest notification click. */
export const NOTIFY_USER_OPEN_EVENT = "notify-user:open";

export type NotifyUserChat = { chatId: string } & (
  | { workspaceId?: undefined; organizationId?: undefined }
  | { workspaceId: string; organizationId?: string }
);

export type AgentNotificationKind = "approval" | "answer" | "finished" | "failed";
export type MacNotificationPermission = "not-determined" | "denied" | "authorized" | "unknown";

export function notifyUserViewKey({ workspaceId, chatId }: NotifyUserChat): string {
  return workspaceId ? `${workspaceId}/${chatId}` : `local:${chatId}`;
}
