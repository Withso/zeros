import { REMOTE_QUEUE_TEXT_LENGTH, type RemoteChatQueue, type RemoteSender } from "@zeros/protocol/remote-authority";
import type { RemoteResolvedTarget } from "@zeros/protocol/remote-host";
import type { HostPromptChoice } from "./agent-sessions";

export type HostSender = Pick<RemoteSender, "accountId" | "controllerId" | "operationId">;
type Actor = Omit<HostSender, "operationId">;
export type PromptChat = {
  workspaceId: string;
  chatId: string;
  target: Extract<RemoteResolvedTarget, { kind: "workspace" }>;
};
export type HostPrompt = PromptChat & {
  sender: HostSender;
  grantEpoch: number;
  prompt: string;
  choice: HostPromptChoice;
};
export type RunningPrompt = HostPrompt & { turnId: string };
export type PromptStatus = { sender: HostSender; state: "queued" | "running" | "dropped"; turnId: string | null };
export type QueueState = PromptChat & { active?: RunningPrompt; waiting: HostPrompt[]; pause?: { reason: "stopped"; by: HostSender } | { reason: "away" } };

/** One host owns the profile. Save the ordered backlog, pause and receipt states
 * atomically before any provider call or acknowledgement. Keep status after
 * removing the text, including when the last message leaves a chat. */
export interface HostPromptStore {
  observe?(now: number): boolean;
  name?(accountId: string): string | null;
  load(): QueueState[];
  status(operationId: string): PromptStatus | undefined;
  save(key: string, state: QueueState | null, changes: PromptStatus[]): void;
}

export function sameSender(a: Actor, b: Actor): boolean {
  return a.accountId === null ? b.accountId === null && a.controllerId === b.controllerId : a.accountId === b.accountId;
}

export const promptQueueKey = ({ workspaceId, chatId, target }: PromptChat) =>
  JSON.stringify([workspaceId, target.bindingGeneration, target.repositoryId, target.nativeWorkspaceId, chatId]);
type Change = { message: HostPrompt; state: PromptStatus["state"]; turnId: string | null };
type QueueHooks = {
  allowed(message: HostPrompt): boolean | "waiting";
  start(message: RunningPrompt): Promise<boolean>;
  interrupted(message: RunningPrompt): void;
  publish(change: Change): void;
  now?(): number;
  pauseChanged?(chat: PromptChat, paused: RemoteChatQueue["paused"]): void;
  newId(): string;
};

export class HostPromptQueue {
  private readonly chats = new Map<string, QueueState>();
  private closed = false;
  private readonly stopping = new Set<string>();
  private readonly finishing = new Map<string, boolean>();
  private readonly revoked = new Set<string>();

  constructor(private readonly store: HostPromptStore, private readonly hooks: QueueHooks) {}

  named(sender: HostSender): RemoteSender {
    return { ...sender, name: sender.accountId ? this.store.name?.(sender.accountId) ?? null : null };
  }

  private paused(state: QueueState): RemoteChatQueue["paused"] {
    if (!state.pause) return null;
    if (state.pause.reason === "away") return { reason: "away" };
    const { accountId, controllerId, name } = this.named(state.pause.by);
    return { reason: "stopped", by: { accountId, controllerId, name } };
  }

  view(input: PromptChat): RemoteChatQueue {
    this.observe();
    const chat = this.chats.get(promptQueueKey(input));
    const waiting = (chat?.waiting ?? []).map(({ sender, prompt }) => {
      const text = prompt.slice(0, REMOTE_QUEUE_TEXT_LENGTH).replace(/[\uD800-\uDBFF]$/, "");
      return { sender: this.named(sender), text, cut: text.length !== prompt.length };
    });
    return { chatId: input.chatId, waiting, paused: chat ? this.paused(chat) : null };
  }

  // A provider can report completion on wake before the first timer tick.
  private observe() {
    if (this.closed || !this.store.observe?.(this.hooks.now?.() ?? Date.now())) return;
    for (const chat of this.chats.values()) {
      if (chat.pause || !chat.waiting.length) continue;
      chat.pause = { reason: "away" };
      this.announcePause(chat);
    }
  }

  private announcePause(chat: QueueState) {
    try { this.hooks.pauseChanged?.(chat, this.paused(chat)); }
    catch { /* The next chats.queue read returns the committed pause. */ }
  }

  recover(): void {
    this.observe();
    for (const chat of this.store.load()) {
      const key = promptQueueKey(chat);
      if (this.chats.has(key)) continue;
      if (chat.active) this.hooks.interrupted(chat.active);
      const lost = chat.waiting.filter(message => !this.hooks.allowed(message));
      this.advance({ ...chat, active: undefined, waiting: chat.waiting.filter(message => !lost.includes(message)) },
        lost.map(message => ({ message, state: "dropped", turnId: null })));
    }
  }

  close(): void { this.closed = true; }

  send(message: HostPrompt) {
    if (this.closed) throw new Error("Host stopped");
    this.observe();
    const { workspaceId, chatId, target, sender } = message;
    const chat = this.chats.get(promptQueueKey(message)) ?? { workspaceId, chatId, target, waiting: [] };
    const first = chat.pause?.reason === "stopped" && sameSender(chat.pause.by, sender);
    if (chat.waiting.length >= 32 && (chat.active || this.hooks.allowed(chat.waiting[0]!) === "waiting")) return null;
    const waiting = first ? [message, ...chat.waiting] : [...chat.waiting, message];
    const result = this.advance({ ...chat, waiting, pause: undefined }, [], message);
    if (result.active?.sender.operationId === sender.operationId)
      return { state: "started" as const, turnId: result.active.turnId };
    return { state: "queued" as const, ahead: result.waiting.indexOf(message) };
  }

  active(input: PromptChat) {
    const active = this.chats.get(promptQueueKey(input))?.active;
    return active && !this.finishing.has(active.turnId) ? active : undefined;
  }

  stopped(turnId: string) { return this.stopping.has(turnId); }

  pause(message: HostPrompt, sender: HostSender): void {
    const chat = this.chats.get(promptQueueKey(message));
    if (chat?.active?.sender.operationId !== message.sender.operationId || this.stopped(chat.active.turnId)) return;
    this.save({ ...chat, pause: { reason: "stopped", by: sender } }, []);
    this.stopping.add(chat.active.turnId);
  }

  resume(input: PromptChat): boolean {
    this.observe();
    const chat = this.chats.get(promptQueueKey(input));
    if (!chat?.pause) return false;
    this.advance({ ...chat, pause: undefined });
    return true;
  }

  remove(input: PromptChat, id: string, actor: Actor, owner: boolean): boolean | "denied" {
    const chat = this.chats.get(promptQueueKey(input));
    const message = chat?.waiting.find(item => item.sender.operationId === id);
    if (!chat || !message) return false;
    if (!owner && !sameSender(message.sender, actor)) return "denied";
    this.save({ ...chat, waiting: chat.waiting.filter(item => item !== message) },
      [{ message, state: "dropped", turnId: null }]);
    return true;
  }

  recheck(): void {
    this.observe();
    for (const chat of [...this.chats.values()]) {
      for (const item of chat.waiting)
        if (!this.hooks.allowed(item)) this.revoked.add(item.sender.operationId);
      const lost = chat.waiting.filter(item => this.revoked.has(item.sender.operationId));
      if (lost.length) {
        try {
          this.save({ ...chat, waiting: chat.waiting.filter(item => !lost.includes(item)) },
            lost.map(message => ({ message, state: "dropped", turnId: null })));
        } catch {
          // A failed write cannot restore authority or block revocation in another chat.
          continue;
        }
      }
      if (chat.active && this.finishing.has(chat.active.turnId))
        this.finish(chat.active, this.finishing.get(chat.active.turnId));
      const current = this.chats.get(promptQueueKey(chat));
      if (current && !current.active && !current.pause && current.waiting.length &&
          this.hooks.allowed(current.waiting[0]!) !== "waiting") this.advance(current);
    }
  }

  finish(message: HostPrompt, dropped = false): void {
    try { this.observe(); }
    catch {
      const active = this.chats.get(promptQueueKey(message))?.active;
      if (active?.sender.operationId === message.sender.operationId) this.finishing.set(active.turnId, dropped);
      return;
    }
    const chat = this.chats.get(promptQueueKey(message));
    if (chat?.active?.sender.operationId !== message.sender.operationId) return;
    const { turnId } = chat.active;
    this.stopping.delete(turnId);
    try {
      this.advance({ ...chat, active: undefined }, dropped ? [{ message, state: "dropped", turnId: null }] : []);
      this.finishing.delete(turnId);
    } catch {
      // No caller is waiting for completion. Retry the transaction at the
      // next access check, without restarting the provider or accepting Stop.
      this.finishing.set(turnId, dropped);
    }
  }

  private advance(chat: QueueState, changes: Change[] = [], incoming?: HostPrompt) {
    let started: RunningPrompt | undefined;
    if (!this.closed && !chat.active && !chat.pause) {
      const waiting = [...chat.waiting];
      while (waiting.length) {
        const message = waiting[0]!;
        const allowed = !this.revoked.has(message.sender.operationId) && this.hooks.allowed(message);
        if (allowed === "waiting") break;
        waiting.shift();
        if (allowed) {
          started = { ...message, turnId: this.hooks.newId() };
          changes.push({ message, state: "running", turnId: started.turnId });
          break;
        }
        changes.push({ message, state: "dropped", turnId: null });
      }
      chat = { ...chat, active: started, waiting };
    }
    if (incoming && chat.waiting.includes(incoming)) changes.push({ message: incoming, state: "queued", turnId: null });
    this.save(chat, changes);
    if (started) {
      const turn = started;
      void this.hooks.start(turn).catch(() => false).then(ok => {
        if (!ok) this.finish(turn, true);
      });
    }
    return chat;
  }

  private save(chat: QueueState, changes: Change[]) {
    const key = promptQueueKey(chat);
    const keep = chat.active || chat.waiting.length;
    if (!keep) chat.pause = undefined;
    const changed = this.chats.get(key)?.pause !== chat.pause;
    this.store.save(key, keep ? chat : null, changes.map(({ message, state, turnId }) => ({ sender: message.sender, state, turnId })));
    if (keep) this.chats.set(key, chat);
    else this.chats.delete(key);
    if (changed) this.announcePause(chat);
    for (const change of changes) {
      this.revoked.delete(change.message.sender.operationId);
      try {
        this.hooks.publish(change);
      } catch {
        // Status is durable. Failure to notify a subscriber cannot revoke acceptance.
      }
    }
  }
}
