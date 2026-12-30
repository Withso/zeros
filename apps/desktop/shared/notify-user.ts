/** Main -> renderer: a device-channel NotifyUser; mark the chat unread. */
export const NOTIFY_USER_ATTENTION_EVENT = "notify-user:attention";
/** Main -> renderer: consume the latest notification click. */
export const NOTIFY_USER_OPEN_EVENT = "notify-user:open";
/** Main -> renderer: take the toasts that wait. */
export const NOTIFY_USER_TOAST_EVENT = "notify-user:toast";

export type NotifyUserChat = { chatId: string } & (
  | { workspaceId?: undefined; organizationId?: undefined }
  | { workspaceId: string; organizationId?: string }
);

/** What a notification is about: a chat, or a whole Local workspace. */
export type NotifyUserTarget = NotifyUserChat | { localWorkspaceId: string };

export type AgentNotificationKind = "approval" | "answer" | "finished" | "failed";
export type MacNotificationPermission = "not-determined" | "denied" | "authorized" | "unknown";

export function notifyUserViewKey(target: NotifyUserTarget): string {
  if ("localWorkspaceId" in target) return `workspace:${target.localWorkspaceId}`;
  const { workspaceId, chatId } = target;
  return workspaceId ? `${workspaceId}/${chatId}` : `local:${chatId}`;
}

/** Titles a chat carries before it is named, as the renderer's isNamedChatTitle reads them. */
const UNNAMED_CHAT_TITLES: ReadonlySet<string> = new Set(["", "Untitled", "New chat"]);

/** The longest chat title a notification body carries before an ellipsis. */
export const NOTIFY_USER_CHAT_TITLE_CHARS = 80;

/** `<chat title> · Agent finished`, so a workspace with several chats says
 * which one; an untitled chat keeps the bare message. */
export function notifyUserBody(message: string, chatTitle?: string | null): string {
  const title = (chatTitle ?? "").replace(/\s+/g, " ").trim();
  if (UNNAMED_CHAT_TITLES.has(title)) return message;
  const shown = title.length > NOTIFY_USER_CHAT_TITLE_CHARS ? `${title.slice(0, NOTIFY_USER_CHAT_TITLE_CHARS - 1).trimEnd()}…` : title;
  return `${shown} · ${message}`;
}
