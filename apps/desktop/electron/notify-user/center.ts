import { NOTIFY_USER_LIMITS, type NotifyUserKind } from "@zeros/protocol/notify-user";
import { notifyUserBody, notifyUserViewKey, type NotifyUserChat, type NotifyUserTarget } from "../../shared/notify-user";

/** One NotifyUser, from the device channel or an attached app's bridge. */
export interface NotifyUserArrival {
  notificationId: string;
  workspaceId: string;
  organizationId?: string;
  /** The worker's chat id (not the renderer's scoped id). */
  chatId: string;
  workspaceName: string;
  /** Names the chat in the body when it has a title. */
  chatTitle?: string;
  kind: NotifyUserKind;
  turnKey?: string;
  /** Device events carry it; a stale one is dropped. */
  createdAt?: number;
}
const SEEN_LIMIT = 256;

/** Main owns de-duplication and the OS notification: both delivery paths
 * name the same notification id, and only one notification may show. */
export class NotifyUserCenter {
  private readonly seen = new Map<string, number>();
  private inView = new Set<string>();
  constructor(private readonly deps: {
    now(): number;
    /** A focused app window; a chat on screen there needs no notification. */
    focused(): boolean;
    show(target: NotifyUserChat, workspaceName: string, body: string, turnKey?: string): void;
    /** Device arrivals only: the renderer marks the chat unread. */
    attention(arrival: NotifyUserArrival): void;
  }) {}

  setChatsInView(keys: readonly string[]): void { this.inView = new Set(keys); }

  isInFocusedView(target: NotifyUserTarget): boolean {
    return this.deps.focused() && this.inView.has(notifyUserViewKey(target));
  }

  receive(source: "device" | "app", arrival: NotifyUserArrival): boolean {
    const now = this.deps.now();
    for (const [id, expires] of this.seen) if (expires <= now) this.seen.delete(id);
    if (arrival.createdAt !== undefined && now - arrival.createdAt > NOTIFY_USER_LIMITS.lifetimeMs) return false;
    if (this.seen.has(arrival.notificationId)) return false;
    this.seen.set(arrival.notificationId, now + NOTIFY_USER_LIMITS.lifetimeMs);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.keys().next().value!);
    if (source === "device") this.deps.attention(arrival);
    if (this.isInFocusedView(arrival)) return true;
    const { organizationId, workspaceId, chatId } = arrival;
    const target = { workspaceId, chatId, ...(organizationId ? { organizationId } : {}) };
    const message = arrival.kind === "review" ? "Ready for review" : "Has a question";
    this.deps.show(target, arrival.workspaceName, notifyUserBody(message, arrival.chatTitle), arrival.turnKey);
    return true;
  }
}
