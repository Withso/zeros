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
  /** The waiting message whose place it took. */
  replaces?: string;
};
export type RunningPrompt = HostPrompt & { turnId: string; stopped?: boolean };
/** `joined`: it began no turn of its own, one that ran already took it. */
export type PromptStatus = { sender: HostSender; state: "queued" | "running" | "dropped"; turnId: string | null; joined?: boolean };
export type QueueState = PromptChat & { active?: RunningPrompt; waiting: HostPrompt[]; pause?: { reason: "stopped"; by: HostSender } | { reason: "away" } };

/** One host owns the profile. Save the ordered backlog, pause and receipt states
 * atomically before any provider call or acknowledgement. Keep status after
 * removing the text, including when the last message leaves a chat. */
export interface HostPromptStore {
  observe?(now: number): boolean;
  name?(accountId: string): string | null;
  load(): QueueState[];
  markStopped?(turnId: string): void;
  status(operationId: string): PromptStatus | undefined;
  save(key: string, state: QueueState | null, changes: PromptStatus[], record?: () => void): void;
}

export function sameSender(a: Actor, b: Actor): boolean {
  return a.accountId === null ? b.accountId === null && a.controllerId === b.controllerId : a.accountId === b.accountId;
}

export const promptQueueKey = ({ workspaceId, chatId, target }: PromptChat) =>
  JSON.stringify([workspaceId, target.bindingGeneration, target.repositoryId, target.nativeWorkspaceId, chatId]);
type Change = { message: HostPrompt } & Omit<PromptStatus, "sender">;
type QueueHooks = {
  allowed(message: HostPrompt): boolean | "waiting";
  /** Saved together with its drop: it may not start any more, and nobody took it out. */
  denied?(message: HostPrompt): void;
  start(message: RunningPrompt, dispatch: (record?: () => void) => boolean): Promise<boolean>;
  /** Whether it can start now. `others`: once other agents on this host are done. The next recheck asks again. */
  available?(message: HostPrompt): boolean | "others";
  interrupted(message: RunningPrompt, cause: "recovered" | "unknown" | "cancelled"): void;
  publish(change: Change): void;
  now?(): number;
  pauseChanged?(chat: PromptChat, paused: RemoteChatQueue["paused"]): void;
  newId(): string;
};

/** Messages that never come leave nothing behind for long. */
const MAX_OVERTAKEN = 256;
/** How long a message is kept back for a change that never comes. */
const KEPT_BACK_MS = 10 * 60_000;

export class HostPromptQueue {
  private readonly chats = new Map<string, QueueState>();
  private closed = false;
  private readonly stopping = new Set<string>();
  private readonly preparing = new Map<string, RunningPrompt>();
  private readonly finishing = new Set<string>();
  private readonly recovering = new Set<string>();
  private readonly revoked = new Set<string>();
  /** Chats whose first message waits for other agents on this host, as last announced. */
  private readonly behind = new Set<string>();
  /** Offered to a turn that runs, which may take them any moment. They start nothing meanwhile. */
  private readonly offered = new Set<string>();
  /** Being changed by their senders, each until its limit. */
  private readonly kept = new Map<string, ReturnType<typeof setTimeout>>();
  /** Messages the host is still checking, in no queue yet. `stopped`: who pressed Stop since they arrived. */
  private readonly arriving = new Map<string, { chatId: string; stopped?: HostSender }>();
  /** Sent before a Stop that overtook them, and in no queue yet. */
  private readonly overtaken = new Map<string, { chatId: string; stopped: HostSender }>();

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

  /** Whether what waits in this chat only waits for other agents on this host. */
  waitsForOthers(input: PromptChat): boolean {
    const key = promptQueueKey(input), chat = this.chats.get(key), first = chat?.waiting[0];
    return !!first && !this.closed && !chat.active && !chat.pause && !this.preparing.has(key) &&
      !this.revoked.has(first.sender.operationId) && !this.kept.has(first.sender.operationId) && this.hooks.allowed(first) === true && this.hooks.available?.(first) === "others";
  }

  /** Has everyone who shows this chat read its queue again. */
  announce(input: PromptChat): void {
    const chat = this.chats.get(promptQueueKey(input));
    try { this.hooks.pauseChanged?.(input, chat ? this.paused(chat) : null); }
    catch { /* The change is saved; the next chats.queue read has it. */ }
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

  recover(afterRestart = true): void {
    for (const chat of this.store.load()) {
      const key = promptQueueKey(chat);
      if (this.chats.has(key)) continue;
      this.chats.set(key, chat);
      // When access returns in the same Mac engine, Local still owns the
      // reply. Retire its queue row without inferring how it ended.
      if (afterRestart) this.recovering.add(key);
      else if (chat.active) this.finishing.add(chat.active.turnId);
    }
    this.recheck();
  }

  busy(input: PromptChat) {
    return this.chats.has(promptQueueKey(input));
  }

  /** Whether something runs or waits to in this chat. What a person stopped doesn't. */
  works(chatId: string): boolean {
    return [...this.chats.values()].some(chat => chat.chatId === chatId && (chat.active ? !this.finishing.has(chat.active.turnId) : chat.waiting.length > 0 && !chat.pause));
  }

  /** Every turn that starts or runs, in all chats. */
  open(): RunningPrompt[] {
    const active = [...this.preparing.values()];
    for (const chat of this.chats.values()) if (chat.active && !this.finishing.has(chat.active.turnId)) active.push(chat.active);
    return active;
  }

  private ready(message: HostPrompt) { return (this.hooks.available?.(message) ?? true) === true; }

  close(): void { this.closed = true; }

  arrives(chatId: string, operationId: string, controllerId: string): void {
    const overtaken = this.overtaken.get(operationId);
    const mine = overtaken?.chatId === chatId && overtaken.stopped.controllerId === controllerId;
    this.arriving.set(operationId, { chatId, ...(mine && { stopped: overtaken.stopped }) });
  }
  arrived(operationId: string): void { this.arriving.delete(operationId); }
  /** Only the device that presses Stop knows what it had sent before. */
  expect(chatId: string, operationIds: readonly string[], stopped: HostSender): void {
    for (const operationId of operationIds) this.overtaken.set(operationId, { chatId, stopped });
    for (const operationId of this.overtaken.keys()) {
      if (this.overtaken.size <= MAX_OVERTAKEN) break;
      this.overtaken.delete(operationId);
    }
  }
  /** Stop also holds what was sent before it. Without `by`, somebody goes on. */
  private hold(chatId: string, by?: Actor & { operationId?: string }): void {
    for (const [operationId, message] of this.arriving) if (message.chatId === chatId) message.stopped = by && { operationId, ...by };
    if (!by) for (const [operationId, message] of this.overtaken) if (message.chatId === chatId) this.overtaken.delete(operationId);
  }

  /** `record` is saved together with the message, or not at all. `agent`: from an agent elsewhere, so what a pause holds back stays held. `front`: before what waits. */
  send(message: HostPrompt, record?: () => void, agent = false, front = false) {
    if (this.closed) throw new Error("Host stopped");
    this.observe();
    const { workspaceId, chatId, target, sender } = message;
    const chat = this.chats.get(promptQueueKey(message)) ?? { workspaceId, chatId, target, waiting: [] };
    const stopped = this.arriving.get(sender.operationId)?.stopped;
    const first = front || (!agent && !stopped && chat.pause?.reason === "stopped" && sameSender(chat.pause.by, sender));
    const key = promptQueueKey(chat);
    const head = first ? message : chat.waiting[0] ?? message;
    if (chat.waiting.length >= 32 && (chat.active || this.preparing.has(key) || !this.ready(head) || this.hooks.allowed(head) !== true)) return null;
    const waiting = first ? [message, ...chat.waiting] : [...chat.waiting, message];
    if (!stopped && !agent) this.hold(chatId);
    const result = this.advance({ ...chat, waiting, pause: agent ? chat.pause : stopped && { reason: "stopped", by: stopped } }, [], message, record);
    this.overtaken.delete(sender.operationId);
    const active = this.active(message);
    if (active?.sender.operationId === sender.operationId)
      return { state: "started" as const, turnId: active.turnId };
    return { state: "queued" as const, ahead: Math.max(0, result.waiting.indexOf(message) - (this.preparing.has(key) ? 1 : 0)) };
  }

  active(input: PromptChat) {
    const key = promptQueueKey(input);
    const active = this.preparing.get(key) ?? this.chats.get(key)?.active;
    return active && !this.finishing.has(active.turnId) ? active : undefined;
  }

  stopped(turnId: string) { return this.stopping.has(turnId); }
  /** Its sender ends this turn, also while it starts. Unlike a person's Stop, the chat isn't held: what waits there goes on. */
  halt(turnId: string, halted = true) { if (halted) this.stopping.add(turnId); else this.stopping.delete(turnId); }

  // A turn begun in Local has no active remote prompt. Persist Stop even
  // while the head is binding a provider, before it can commit dispatch.
  ownerAction(chatId: string, action: "stop" | "send", actor: Actor) {
    if (this.closed) return;
    this.hold(chatId, action === "stop" ? actor : undefined);
    for (const chat of this.chats.values()) {
      if (chat.chatId !== chatId || (action === "send" && !chat.pause)) continue;
      // Local Stop has no remote receipt. Anchor the pause to the work
      // it holds, leaving that receipt's sender and delivery state alone.
      const held = chat.waiting[0] ?? chat.active;
      if (!held) continue;
      const by = { ...actor, operationId: held.sender.operationId };
      const paused: QueueState = { ...chat, pause: action === "stop" ? { reason: "stopped", by } : undefined };
      try {
        this.save(paused, []);
      } catch (error) {
        if (action === "stop") this.chats.set(promptQueueKey(chat), paused);
        throw error;
      }
    }
  }

  pause(message: HostPrompt, sender: HostSender): void {
    const chat = this.chats.get(promptQueueKey(message));
    const active = this.active(message);
    if (!chat || !active || active.sender.operationId !== message.sender.operationId || this.stopped(active.turnId)) return;
    this.save({ ...chat, pause: { reason: "stopped", by: sender } }, []);
    this.stopping.add(active.turnId);
    this.hold(chat.chatId, sender);
  }

  failedStop(message: RunningPrompt) {
    this.stopping.delete(message.turnId);
    this.hold(message.chatId);
    const chat = this.chats.get(promptQueueKey(message));
    if (chat?.active === message && chat.pause?.reason === "stopped") this.save({ ...chat, pause: undefined }, []);
  }

  resume(input: PromptChat): boolean {
    this.observe();
    this.hold(input.chatId);
    const chat = this.chats.get(promptQueueKey(input));
    if (!chat?.pause) return false;
    this.advance({ ...chat, pause: undefined });
    return true;
  }

  /** `joined`: the running turn that took it. */
  remove(input: PromptChat, id: string, actor: Actor, owner: boolean, joined?: string): boolean | "denied" {
    const chat = this.chats.get(promptQueueKey(input));
    const message = chat?.waiting.find(item => item.sender.operationId === id);
    // On its way to an agent, nobody can hold it any more.
    if (!chat || !message || this.offered.has(id) || this.preparing.get(promptQueueKey(chat))?.sender.operationId === id) return false;
    if (!owner && !sameSender(message.sender, actor)) return "denied";
    const keptBack = this.kept.has(id);
    this.save({ ...chat, waiting: chat.waiting.filter(item => item !== message) },
      [joined ? { message, state: "running", turnId: joined, joined: true } : { message, state: "dropped", turnId: null }]);
    const rest = this.chats.get(promptQueueKey(chat));
    if (keptBack && rest) this.launch(rest);
    return true;
  }

  /** One's own message that waits, and isn't on its way to an agent. Whoever owns the workspace may take out another's, but not change it. */
  private own(input: PromptChat, id: string, actor: Actor): HostPrompt | "gone" | "denied" {
    const key = promptQueueKey(input), message = this.chats.get(key)?.waiting.find(item => item.sender.operationId === id);
    if (!message || this.offered.has(id) || this.preparing.get(key)?.sender.operationId === id) return "gone";
    return sameSender(message.sender, actor) ? message : "denied";
  }

  /** While its sender changes a message, neither it nor what comes after it starts. Says whether it is kept back now. */
  keepBack(input: PromptChat, id: string, actor: Actor, keep: boolean): boolean | "denied" {
    const own = this.own(input, id, actor);
    if (typeof own === "string") return own === "denied" && own;
    this.letGo(id);
    if (keep) {
      // A device can vanish in the middle of it.
      const limit = setTimeout(() => { this.letGo(id); this.recheck(); }, KEPT_BACK_MS);
      limit.unref?.();
      this.kept.set(id, limit);
    } else this.launch(this.chats.get(promptQueueKey(input))!);
    return keep;
  }

  private letGo(id: string): void {
    clearTimeout(this.kept.get(id));
    this.kept.delete(id);
  }

  waiting(input: PromptChat, id: string, actor: Actor): HostPrompt | null {
    const own = this.own(input, id, actor);
    return typeof own === "string" ? null : own;
  }

  /** Takes the place of the message that it names. A chat that somebody stopped stays so: this isn't sending. `record` is saved with it. */
  replace(message: HostPrompt & { replaces: string }, record?: () => void): { state: "queued"; ahead: number } | "gone" | "denied" {
    if (this.closed) throw new Error("Host stopped");
    const old = this.own(message, message.replaces, message.sender);
    if (typeof old === "string") return old;
    const chat = this.chats.get(promptQueueKey(message))!, at = chat.waiting.indexOf(old);
    this.save({ ...chat, waiting: chat.waiting.map(item => item === old ? message : item) },
      [{ message: old, state: "dropped", turnId: null }, { message, state: "queued", turnId: null }], record);
    // An app from before this shows the new one last, until it reads the queue again.
    this.announce(message);
    this.launch(this.chats.get(promptQueueKey(message))!);
    return { state: "queued", ahead: at };
  }

  /**
   * While turn `turnId` is asked to take one's own waiting message, it doesn't start by itself. The answer says whether it leaves the
   * queue: then that turn has it. An agent may take it only once its command ends, long after an app stopped waiting for the answer.
   */
  async offer<T>(input: PromptChat, id: string, actor: Actor, turnId: string, ask: () => Promise<{ leaves: boolean; result: T }>): Promise<T | "gone" | "denied"> {
    const own = this.own(input, id, actor);
    if (typeof own === "string") return own;
    this.offered.add(id);
    try {
      const { leaves, result } = await ask();
      if (leaves && !this.closed) { this.offered.delete(id); this.remove(input, id, actor, false, turnId); }
      return result;
    } finally {
      this.offered.delete(id);
      const chat = this.chats.get(promptQueueKey(input));
      if (chat) this.launch(chat);
    }
  }

  /** What waits and is named here won't start any more. */
  withdraw(which: (operationId: string) => boolean): void {
    for (const chat of this.chats.values()) for (const { sender: { operationId } } of chat.waiting) if (which(operationId)) this.revoked.add(operationId);
    this.recheck();
  }

  recheck(): void {
    if (this.closed) return;
    try { this.observe(); } catch { return; }
    for (const [key, chat] of [...this.chats]) {
      try {
        if (this.recovering.has(key)) {
          if (chat.active) this.hooks.interrupted(chat.active, chat.active.stopped || chat.pause?.reason === "stopped" ? "cancelled" : "recovered");
          this.recovering.delete(key);
          if (chat.active) this.finishing.add(chat.active.turnId);
        }
        const denied = chat.waiting.filter(item => !this.hooks.allowed(item));
        for (const item of denied) this.revoked.add(item.sender.operationId);
        const lost = chat.waiting.filter(item => this.revoked.has(item.sender.operationId));
        const finished = chat.active && this.finishing.has(chat.active.turnId);
        if (finished || lost.length || (!chat.active && !chat.waiting.length)) {
          this.save({ ...chat, active: finished ? undefined : chat.active, waiting: chat.waiting.filter(m => !lost.includes(m)) },
            lost.map(message => ({ message, state: "dropped", turnId: null })), () => { for (const message of denied) this.hooks.denied?.(message); });
          if (finished) this.finishing.delete(chat.active!.turnId);
        }
        const current = this.chats.get(key);
        if (current) this.launch(current);
        this.tellBehind(key, chat);
      } catch {
        // A failed write in one chat must not block another chat's recovery.
      }
    }
  }

  finish(message: HostPrompt): void {
    const chat = this.chats.get(promptQueueKey(message));
    if (chat?.active?.sender.operationId !== message.sender.operationId) return;
    this.stopping.delete(chat.active.turnId);
    this.finishing.add(chat.active.turnId);
    this.recheck();
  }

  private advance(chat: QueueState, changes: Change[] = [], incoming?: HostPrompt, record?: () => void) {
    if (incoming) changes.push({ message: incoming, state: "queued", turnId: null });
    this.save(chat, changes, record, incoming);
    this.launch(chat, incoming);
    const result = this.chats.get(promptQueueKey(chat)) ?? chat;
    if (incoming && result.waiting.includes(incoming) && this.active(chat)?.sender.operationId !== incoming.sender.operationId)
      this.publish({ message: incoming, state: "queued", turnId: null });
    return result;
  }

  /** What a chat waits for changes with turns elsewhere on the host too, and no event of its own says so. */
  private tellBehind(key: string, chat: PromptChat) {
    const waits = this.waitsForOthers(chat);
    if (waits === this.behind.has(key)) return;
    if (waits) this.behind.add(key); else this.behind.delete(key);
    this.announce(chat);
  }

  private launch(chat: QueueState, incoming?: HostPrompt) {
    const key = promptQueueKey(chat);
    const message = chat.waiting[0];
    if (!message || this.closed || chat.active || chat.pause || this.preparing.has(key) ||
        this.revoked.has(message.sender.operationId) || this.offered.has(message.sender.operationId) || this.kept.has(message.sender.operationId) || this.hooks.allowed(message) !== true || !this.ready(message)) return;
    const turn = { ...message, turnId: this.hooks.newId() };
    this.preparing.set(key, turn);
    const dispatch = (record?: () => void) => {
      const current = this.chats.get(key);
      if (this.closed || this.stopped(turn.turnId) || current?.waiting[0] !== message || current.pause ||
          this.preparing.get(key) !== turn || this.revoked.has(message.sender.operationId) || this.hooks.allowed(message) !== true) return false;
      this.save({ ...current, active: turn, waiting: current.waiting.slice(1) },
        [{ message, state: "running", turnId: turn.turnId }], record);
      this.preparing.delete(key);
      return true;
    };
    void this.hooks.start(turn, dispatch).catch(() => false).then(ok => {
      if (this.preparing.get(key) === turn) {
        this.preparing.delete(key);
        if (this.closed) return;
        if (this.stopping.delete(turn.turnId)) {
          try { this.remove(chat, message.sender.operationId, message.sender, true); } catch { this.revoked.add(message.sender.operationId); }
        } else if (incoming === message && this.chats.get(key)?.waiting.includes(message)) this.publish({ message, state: "queued", turnId: null });
      } else if (!ok && !this.closed) {
        this.hooks.interrupted(turn, "unknown");
        this.finish(turn);
      }
    });
  }

  private publish(change: Change) {
    try { this.hooks.publish(change); }
    catch { /* Status is durable even if a subscriber disconnects. */ }
  }

  private save(chat: QueueState, changes: Change[], record?: () => void, incoming?: HostPrompt) {
    const key = promptQueueKey(chat);
    const keep = chat.active || chat.waiting.length;
    if (!keep) chat.pause = undefined;
    const changed = this.chats.get(key)?.pause !== chat.pause;
    this.store.save(key, keep ? chat : null, changes.map(({ message, state, turnId, joined }) => ({ sender: message.sender, state, turnId, ...(joined && { joined }) })), record);
    if (keep) this.chats.set(key, chat);
    else { this.chats.delete(key); this.behind.delete(key); }
    if (changed) this.announcePause(chat);
    for (const change of changes) {
      this.revoked.delete(change.message.sender.operationId);
      if (change.state !== "queued") this.letGo(change.message.sender.operationId);
      if (change.message !== incoming) this.publish(change);
    }
  }
}
