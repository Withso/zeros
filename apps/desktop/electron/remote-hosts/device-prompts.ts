import type { RemoteAgentSpeed } from "@zeros/protocol/remote-agents";
import type { DevicePrompt } from "@zeros/protocol/workspace-client";
import type { MessageFile } from "../../shared/remote-attachment-contract";
import type { RemoteCallResult, RemoteHostEventView, RemoteScope } from "./controller";
import { isRefused } from "./prompt-uploads";
import { WorkspaceStorageError, type StoredPromptQueue } from "./workspace-storage";

export interface DevicePromptChat { hostId: string; workspaceId: string; chatId: string }
export type DevicePromptAction =
  | { do: "list" }
  /** A new prompt, or another text for one not sent yet. */
  | { do: "save"; operationId: string; text: string; files?: readonly MessageFile[]; modeId?: string | null; modelId?: string | null; effort?: string | null; speed?: RemoteAgentSpeed }
  /** Takes back one not sent yet, or one that waits on the host. */
  | { do: "cancel"; operationId: string }
  /** Sends one again that the host says it never got. */
  | { do: "retry"; operationId: string }
  /** Lets go of one that may have run, or that came back. */
  | { do: "dismiss"; operationId: string }
  /** Other words for one that waits on the host. They take its place, under a name of their own. `files`: those that are left; without it, all stay. */
  | { do: "change"; operationId: string; text: string; files?: readonly MessageFile[] }
  /** Gives one that waits on the host to the turn that runs there. */
  | { do: "steer"; operationId: string; turnId: string };

/** What is written in the chat's message box and not sent. Without a text and a file it is removed. */
export type DeviceDraftAction = { do: "draft" } | { do: "keep-draft"; text: string; files?: readonly MessageFile[] };

export interface DevicePromptsView {
  /** `joins`: the turn that was asked to take it. Its agent reads it once its present step has ended. */
  prompts: (DevicePrompt & { joins?: string })[];
  /** Refused or dropped by the host. Only the text and the names of its files are left. */
  failed: { operationId: string; text: string; files?: readonly MessageFile[] }[];
  /** Why what is left was not sent, when something was tried. */
  problem?: string;
  /** Names this device where the host names a sender's device. */
  deviceId: string;
}

interface ChatState {
  chat: DevicePromptChat;
  /** The host queued prompts whose end this connection has not asked for yet. */
  follow: boolean;
  retry?: string;
  problem?: string;
  /** Taken back by the person, so the host's word that it was dropped is no news. */
  removing: Set<string>;
  /** Being changed or given to a turn here: the answer says what becomes of it. */
  handing: Set<string>;
  /** Given to this turn, and not known to have been taken. Pressed again, the host has it on its way already. */
  joins: Map<string, string>;
  running?: Promise<void>;
  again: boolean;
}

export interface DevicePromptsDeps {
  /** Changes with the window or account the feature is on for: work begun before then ends unseen. */
  admission(): unknown;
  /** Connected or not. Null for a workspace this app has not opened, or a host no longer paired. */
  scope(chat: DevicePromptChat): RemoteScope | null;
  queue(): StoredPromptQueue | undefined;
  /** The chats on this host that have saved prompts, after opening their workspaces. */
  saved(hostId: string): Promise<DevicePromptChat[]>;
  connected(hostId: string): boolean;
  attach(chat: DevicePromptChat): Promise<{ follow(): Promise<RemoteCallResult>; deliver(retryId?: string, there?: ReadonlySet<string>): Promise<RemoteCallResult> } | null>;
  /** Resolves once these files are on their computer, as far as they have a copy here. */
  bring(chat: DevicePromptChat, files: readonly MessageFile[]): Promise<RemoteCallResult>;
  /** A message named them, and no longer does. */
  letGo(chat: DevicePromptChat, files: readonly MessageFile[]): void;
  /** Whether one of them has no copy here. */
  missing(chat: DevicePromptChat, files: readonly MessageFile[]): boolean;
  unqueue(chat: DevicePromptChat, operationId: string): Promise<RemoteCallResult>;
  /** Answers with the name of the message it sent. */
  change(chat: DevicePromptChat, replaces: string, text: string, files?: readonly MessageFile[]): Promise<RemoteCallResult & { operationId?: string }>;
  steer(chat: DevicePromptChat, replaces: string, turnId: string): Promise<RemoteCallResult>;
  changed(chat: DevicePromptChat, view: DevicePromptsView): void;
}

const refuse = (reason: string): RemoteCallResult => ({ ok: false, reason });
const keyOf = ({ hostId, workspaceId, chatId }: DevicePromptChat) => `${hostId}/${workspaceId}/${chatId}`;
const filesOf = async (queue: StoredPromptQueue, scope: RemoteScope, operationId: string): Promise<readonly MessageFile[]> =>
  (await queue.list(scope)).find(message => message.operationId === operationId)?.files ?? [];

/**
 * The prompts this device keeps for chats on other computers: saved, edited
 * and taken back without a connection, and sent in order whenever there is one.
 */
export class DevicePrompts {
  private readonly chats = new Map<string, ChatState>();

  constructor(private readonly deps: DevicePromptsDeps) {}

  async act(chat: DevicePromptChat, action: DevicePromptAction): Promise<RemoteCallResult> {
    const admission = this.deps.admission();
    const live = () => this.deps.admission() === admission;
    const scope = this.deps.scope(chat), queue = this.deps.queue();
    if (!scope || !queue) return refuse("not-connected");
    const known = this.chats.has(keyOf(chat));
    const state = this.stateOf(chat);
    try {
      let done: boolean | string = true;
      if (action.do === "save") {
        const { do: _, ...prompt } = action, had = await filesOf(queue, scope, action.operationId);
        await queue.putUnsent(scope, prompt, live);
        this.deps.letGo(chat, had);
      } else if (action.do === "cancel") done = await this.cancel(state, scope, queue, action.operationId, live);
      else if (action.do === "change" || action.do === "steer") done = await this.handOver(state, scope, queue, action);
      else if (action.do === "dismiss") {
        done = await queue.removeUncertain(scope, action.operationId, live) || await queue.dismissFailedDraft(scope, action.operationId, live);
        // The reason goes with the last one that came back. The next message can wait for its files for minutes.
        if (done && !(await queue.failedDrafts(scope)).length) state.problem = undefined;
      } else if (action.do === "retry") state.retry = action.operationId;
      if (!live()) return refuse("host-changed");
      if (done !== true) return refuse(done || "superseded");
      if (action.do !== "list" || !known) void this.send(state);
      const view = await this.view(state, scope, queue);
      if (!live()) return refuse("host-changed");
      if (action.do !== "list") this.deps.changed(chat, view);
      return { ok: true, result: view };
    } catch (error) {
      const code = error instanceof WorkspaceStorageError ? error.code : "unavailable";
      return refuse(!live() ? "host-changed" : code === "locked" ? "storage-locked" : code);
    }
  }

  /** Resolves once everything that could be sent over the present connection was. */
  async idle(): Promise<void> {
    await Promise.all([...this.chats.values()].map(state => state.running));
  }

  async connected(hostId: string): Promise<void> {
    const admission = this.deps.admission();
    const begin = (state: ChatState) => {
      state.follow = true;
      state.joins.clear();
      void this.send(state);
    };
    const known = [...this.chats.values()].filter(({ chat }) => chat.hostId === hostId);
    known.forEach(begin);
    // Prompts from before the app was opened: nobody has to open their workspace first.
    const saved = await this.deps.saved(hostId).catch(() => []);
    if (this.deps.admission() !== admission) return;
    for (const chat of saved) if (!this.chats.has(keyOf(chat))) begin(this.stateOf(chat));
  }

  async receive(hostId: string, event: RemoteHostEventView): Promise<void> {
    if (event.kind === "done") {
      const state = this.chats.get(keyOf({ hostId, workspaceId: event.workspaceId, chatId: event.chatId }));
      const left = [...state?.joins ?? []].filter(([, turnId]) => turnId === event.turnId);
      for (const [operationId] of left) state!.joins.delete(operationId);
      if (left.length) await this.publish(state!);
    }
    if (event.kind !== "message" || event.state === "queued") return;
    const state = this.chats.get(keyOf({ hostId, workspaceId: event.workspaceId, chatId: event.chatId }));
    state?.joins.delete(event.operationId);
    const scope = state && this.deps.scope(state.chat), queue = this.deps.queue();
    // Anyone's message leaving makes room there.
    if (state?.problem === "queue-full") void this.send(state);
    if (!state || !scope || !queue || event.sender.controllerId !== scope.deviceId) return;
    const { operationId } = event;
    if (state.handing.has(operationId)) return;
    try {
      await queue.noteReceipt(scope, operationId);
      if (event.state === "running" || state.removing.has(operationId)) await queue.settle(scope, operationId);
      else await queue.retainFailedDraft(scope, operationId);
    } catch {
      // Kept as it was. The next connection asks the host again.
      state.follow = true;
    }
    await this.publish(state);
  }

  private stateOf(chat: DevicePromptChat): ChatState {
    const key = keyOf(chat);
    const state = this.chats.get(key) ?? { chat: { ...chat }, follow: true, removing: new Set<string>(), handing: new Set<string>(), joins: new Map<string, string>(), again: false };
    this.chats.set(key, state);
    return state;
  }

  private async cancel(state: ChatState, scope: RemoteScope, queue: StoredPromptQueue, operationId: string, live: () => boolean): Promise<boolean | string> {
    const files = await filesOf(queue, scope, operationId);
    if (await queue.cancelUnsent(scope, operationId, live)) {
      this.deps.letGo(state.chat, files);
      return true;
    }
    // Also one that this device doesn't know: sent from another one, or forgotten here.
    if (!live()) return false;
    state.removing.add(operationId);
    try {
      const reply = await this.deps.unqueue(state.chat, operationId);
      if (!reply.ok || !(reply.result as { removed: boolean }).removed) {
        // It started meanwhile, or nobody knows: the host's own word decides.
        state.follow = true;
        void this.send(state);
        return !reply.ok && reply.reason !== "failed" && reply.reason || false;
      }
      await queue.settle(scope, operationId);
      return true;
    } finally { state.removing.delete(operationId); }
  }

  /** The host lets go of the message itself, for the new words or for the turn. Its word that it dropped it is no news then. */
  private async handOver(state: ChatState, scope: RemoteScope, queue: StoredPromptQueue, action: Extract<DevicePromptAction, { do: "change" | "steer" }>): Promise<true | string> {
    const { chat } = state, { operationId } = action;
    let unanswered = false;
    state.handing.add(operationId);
    try {
      if (action.do === "steer") {
        state.joins.set(operationId, action.turnId);
        await this.publish(state);
      }
      const brought = action.do === "change" && action.files?.length ? await this.deps.bring(chat, action.files) : undefined;
      if (brought && !brought.ok) return brought.reason ?? "failed";
      const reply = action.do === "change" ? await this.deps.change(chat, operationId, action.text, action.files) : await this.deps.steer(chat, operationId, action.turnId);
      // An agent takes it only once its command has ended. The host says then what became of it.
      unanswered = action.do === "steer" && !reply.ok && (reply.reason === "uncertain" || reply.reason === "outcome-unknown");
      if (unanswered) return true;
      if (!reply.ok) return reply.reason === "failed" ? reply.error?.code ?? "failed" : reply.reason ?? "failed";
      const { state: became } = reply.result as { state: string }, next = "operationId" in reply ? reply.operationId as string : undefined;
      if (became === "gone") return "superseded";
      if (became === "turn-ended") return became;
      if (action.do === "change" && next) await queue.changeWaiting(scope, { operationId: next, text: action.text, ...(action.files && { files: action.files }), replaces: operationId });
      else await queue.settle(scope, operationId);
      return true;
    } finally {
      state.handing.delete(operationId);
      if (!unanswered) state.joins.delete(operationId);
      // It can have started before it was noted here.
      state.follow = true;
      void this.send(state);
    }
  }

  private send(state: ChatState): Promise<void> {
    state.again = true;
    return state.running ??= (async () => {
      while (state.again) {
        state.again = false;
        await this.deliver(state);
      }
    })().catch(() => {}).finally(() => { state.running = undefined; });
  }

  private async deliver(state: ChatState): Promise<void> {
    const { hostId } = state.chat;
    if (!this.deps.connected(hostId)) return;
    const stop = (reply: RemoteCallResult) => {
      state.problem = reply.reason === "failed" ? reply.error?.code ?? "failed" : reply.reason;
      return this.publish(state);
    };
    const attached = await this.deps.attach(state.chat);
    if (!attached) return this.deps.connected(hostId) ? stop(refuse("not-available")) : undefined;
    if (state.follow) {
      const followed = await attached.follow();
      if (!followed.ok) return stop(followed);
      state.follow = false;
      await this.publish(state);
    }
    for (const operationId of await this.removedOf(state)) {
      const reply = await this.deps.unqueue(state.chat, operationId);
      // Whether it waited there, had begun or never arrived: that computer knows now.
      if (reply.ok || reply.reason === "failed") await this.settleRemoved(state, operationId);
    }
    for (;;) {
      const { retry } = state;
      state.retry = undefined;
      const files = await this.filesOfNext(state, retry), brought = files.length ? await this.deps.bring(state.chat, files) : undefined;
      // Taken out or taken back meanwhile.
      if (brought?.reason === "superseded") continue;
      if (brought && !brought.ok) {
        if (!this.deps.connected(hostId)) return;
        if (isRefused(brought.reason)) await this.comesBack(state, files);
        return stop(brought);
      }
      const there = new Set(files.map(file => file.attachmentId)), reply = await attached.deliver(retry, there);
      if (reply.reason === "files-first") {
        // It was given another one meanwhile. Otherwise nothing more is known of it here, as once its workspace is taken away.
        if ((await this.filesOfNext(state, retry)).some(file => !there.has(file.attachmentId))) continue;
        return stop(refuse("not-available"));
      }
      if (reply.reason === "unknown-operation" && retry === undefined) break;
      if (!reply.ok) return stop(reply);
      state.problem = undefined;
      await this.publish(state);
      if ((reply.result as { state?: string }).state === "unconfirmed") return;
    }
    state.problem = undefined;
    await this.publish(state);
  }

  /** Of the message that goes next. They go before it. */
  private async filesOfNext({ chat }: ChatState, retry: string | undefined): Promise<readonly MessageFile[]> {
    const next = await this.next(chat);
    return next && !next.held && (next.state === "unsent" || next.operationId === retry) && next.files || [];
  }

  /** The person changes it, sends it again or lets go of it. */
  private async comesBack({ chat }: ChatState, files: readonly MessageFile[]): Promise<void> {
    const scope = this.deps.scope(chat), next = await this.next(chat);
    if (scope && next && String(next.files?.map(file => file.attachmentId)) === String(files.map(file => file.attachmentId))) await this.deps.queue()?.returnUnsent(scope, next.operationId);
  }

  private async next(chat: DevicePromptChat) {
    const scope = this.deps.scope(chat);
    return scope && (await this.deps.queue()?.list(scope))?.find(message => message.state !== "waiting");
  }

  private async removedOf({ chat }: ChatState): Promise<readonly string[]> {
    const scope = this.deps.scope(chat);
    return scope && await this.deps.queue()?.removed(scope) || [];
  }

  private async settleRemoved({ chat }: ChatState, operationId: string): Promise<void> {
    const scope = this.deps.scope(chat);
    if (scope) await this.deps.queue()?.settleRemoved(scope, operationId);
  }

  private async view(state: ChatState, scope: RemoteScope, queue: StoredPromptQueue): Promise<DevicePromptsView> {
    const [prompts, failed] = [await queue.list(scope), await queue.failedDrafts(scope)], { chat } = state;
    // While its computer isn't there nobody else could say so.
    const problem = state.problem ?? (!this.deps.connected(chat.hostId) && prompts.some(({ state, files }) => state === "unsent" && files && this.deps.missing(chat, files)) ? "file-gone" : undefined);
    return {
      prompts: prompts.map(({ receiptHeld: _, ...prompt }) => {
        const joins = state.joins.get(prompt.operationId);
        return { ...prompt, ...(joins && { joins }) };
      }), failed: [...failed], deviceId: scope.deviceId,
      ...(problem === undefined ? {} : { problem }),
    };
  }

  private async publish(state: ChatState): Promise<void> {
    const admission = this.deps.admission();
    const scope = this.deps.scope(state.chat), queue = this.deps.queue();
    if (!scope || !queue) return;
    try {
      const view = await this.view(state, scope, queue);
      if (this.deps.admission() === admission) this.deps.changed(state.chat, view);
    } catch { /* The window reads it again when it needs it. */ }
  }
}
