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
const CHAT_SEEN_MS = 500;

/** Main owns de-duplication and the OS notification: both delivery paths
 * name the same notification id, and only one notification may show. */
export class NotifyUserCenter {
  private readonly seen = new Map<string, number>();
  private inView = new Set<string>();
  private readable = new Set<string>();
  // A completed visit stays until the chat leaves, even if another pane changes.
  private readonly visits = new Map<string, ReturnType<typeof setTimeout> | null>();
  constructor(private readonly deps: {
    now(): number;
    /** A focused app window; a chat on screen there needs no notification. */
    focused(): boolean;
    dismiss?(key: string): void;
    show(target: NotifyUserChat, workspaceName: string, body: string, turnKey?: string): void;
    /** Device arrivals only: the renderer marks the chat unread. */
    attention(arrival: NotifyUserArrival): void;
  }) {}

  setChatsInView(keys: readonly string[], ready: readonly string[] = keys): void {
    this.inView = new Set(keys);
    this.readable = new Set(ready.filter(key => this.inView.has(key)));
    this.refreshFocus();
  }

  // Stop departed panes before checking the shared login. No new visit starts until it is verified.
  retainVisits(keys: readonly string[], ready: readonly string[]): void {
    this.setChatsInView(keys, ready.filter(key => this.visits.has(key)));
  }

  refreshFocus(active = this.readable.size > 0 && this.deps.focused()): void {
    if (!this.deps.dismiss) return;
    for (const [key, timer] of this.visits) {
      if (active && this.readable.has(key)) continue;
      if (timer !== null) clearTimeout(timer);
      this.visits.delete(key);
    }
    if (!active) return;
    for (const key of this.readable) {
      if (this.visits.has(key)) continue;
      const timer = setTimeout(() => {
        if (this.visits.get(key) !== timer) return;
        if (!this.deps.focused()) return this.visits.delete(key);
        this.visits.set(key, null);
        this.deps.dismiss?.(key);
      }, CHAT_SEEN_MS);
      this.visits.set(key, timer);
    }
  }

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
