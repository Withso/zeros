import { z } from "zod";
import { RemoteAgentSpeedSchema } from "@zeros/protocol/remote-agents";
import { RemoteResumeQueueResultSchema, type RemoteChatQueue, type RemoteSender } from "@zeros/protocol/remote-authority";
import { MessageFilesSchema, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { askForNotifications } from "../notify-ask";
import { RemoteChatDrafts, type RemoteDraftAction } from "./remote-chat-drafts";
import type { RemoteChatEvent } from "./remote-transcripts";
import { RemoteRefusedError } from "./remote-unavailable";

const id = z.string().min(1), choice = z.string().nullable().optional(), files = MessageFilesSchema.optional();
const DevicePromptsSchema = z.object({
  prompts: z.array(z.object({
    operationId: id, text: z.string(), files, modeId: choice, modelId: choice, effort: choice, speed: RemoteAgentSpeedSchema.optional(),
    state: z.enum(["unsent", "uncertain", "waiting"]), held: z.enum(["pairing-changed", "workspace-changed"]).optional(), replaces: id.optional(), joins: id.optional(),
  }).strict()),
  failed: z.array(z.object({ operationId: id, text: z.string(), files }).strict()),
  problem: z.string().optional(), deviceId: id,
}).strict();
type DevicePrompts = z.infer<typeof DevicePromptsSchema>;

/** As main's `DevicePromptAction`. */
export type RemotePromptAction =
  | { do: "list" }
  | ({ do: "save"; operationId: string; text: string; files?: readonly MessageFile[] } & Partial<SentChoice>)
  | { do: "cancel" | "retry" | "dismiss"; operationId: string }
  /** Other words for one that waits there. They take its place, under a name of their own. `files`: those that are left; without it, all stay. */
  | { do: "change"; operationId: string; text: string; files?: readonly MessageFile[] }
  /** Gives one that waits there to the turn that runs. */
  | { do: "steer"; operationId: string; turnId: string };

/**
 * The permission mode and model a chat's next message runs with, and the model's effort and speed. Null: the host's own
 * default. Without an effort or a speed the model runs as its agent starts it.
 */
export type RemoteChatChoice = NonNullable<RemoteChatQueue["choice"]>;
/** As a computer is told: also what isn't chosen, so that it doesn't keep what the chat had. */
export type SentChoice = Omit<RemoteChatChoice, "effort"> & { effort?: string | null };
/** A mode, or a model with all that goes with it. */
export type RemoteChoiceChange = Pick<SentChoice, "modeId"> | Omit<SentChoice, "modeId">;

const kindOf = (change: RemoteChoiceChange) => "modeId" in change ? "mode" : "model";
/** The choice once `change` counts. */
export function changedChoice({ modeId, modelId, effort, speed }: RemoteChatChoice, change: RemoteChoiceChange): RemoteChatChoice {
  if ("modeId" in change) return { modeId: change.modeId, modelId, ...(effort && { effort }), ...(speed && { speed }) };
  return { modeId, modelId: change.modelId, ...(change.effort && { effort: change.effort }), ...(change.speed && change.speed !== "off" && { speed: change.speed }) };
}

/** What a person picked for a chat that isn't there yet. What is missing they left open. */
export type RemoteChatPicks = Partial<RemoteChatChoice>;
export function withPick(picks: RemoteChatPicks, change: RemoteChoiceChange): RemoteChatPicks {
  if ("modeId" in change) return { ...picks, modeId: change.modeId };
  const { modeId } = picks, { modeId: _, ...model } = changedChoice({ modeId: null, modelId: null }, change);
  return { ...(modeId !== undefined && { modeId }), ...model };
}

export interface RemoteQueuedMessage {
  operationId: string;
  text: string;
  /** The text is longer than what is shown. */
  cut: boolean;
  files?: readonly MessageFile[];
  /** Only its computer knows all of it, and whether this person wrote it. */
  ask?: true;
  /** Null: this device's own. */
  sender: RemoteSender | null;
  /** `starting` runs there, and its row in the chat is still on its way. `waiting` is there too. The others are only on this device. */
  state: "starting" | "waiting" | "unsent" | "uncertain";
  held?: "pairing-changed" | "workspace-changed";
  /** The one whose place it took, changed on this device. */
  replaces?: string;
  /** On its way into the turn that runs. Its agent reads it once its present step has ended. */
  joins?: true;
}

export interface RemoteQueueView {
  /** What goes first is first. */
  messages: readonly RemoteQueuedMessage[];
  /** This device's messages the other computer refused or let go. */
  failed: DevicePrompts["failed"];
  /** Why the rest has not been sent, when that was tried. */
  problem?: string;
  /** Null: it goes on by itself, or nobody can say now. */
  paused: RemoteChatQueue["paused"];
  /** Someone using this device paused it. */
  pausedHere: boolean;
  /** What waits there starts once other agents on that computer are done. */
  waitsForOthers?: true;
  /** What that computer can do with a message that waits there. */
  can?: readonly WaitingChange[];
  /** The turn that runs there. */
  turnId: string | null;
  /** As last known, with what was chosen here since. Undefined where there is nothing to choose. */
  choice?: RemoteChatChoice;
}

export type WaitingChange = "change" | "steer";
/** A message as it is, and not as a list shows it. */
export interface WholeMessage { text: string; files: readonly MessageFile[] }
/** What waits on a computer, and what it can do with it. */
export type HostQueue = RemoteChatQueue & { can?: readonly WaitingChange[] };

/** How long a message whose row never comes stays above the message box. */
const STARTING_MS = 10_000;

interface Chat {
  hostId: string;
  listeners: Set<() => void>;
  device?: DevicePrompts;
  host?: HostQueue;
  /** Those of what waits there. */
  files?: ReadonlyMap<string, readonly MessageFile[]>;
  turnId: string | null;
  choice?: RemoteChatChoice;
  /** Chosen here, and not yet saved there. */
  wanted: Partial<Record<"mode" | "model", RemoteChoiceChange>>;
  choosing: boolean;
  view?: RemoteQueueView;
  starting: Map<string, RemoteQueuedMessage>;
  /** Taken back here, so their end is no start. */
  removed: Set<string>;
  /** Being saved by main, so in no list yet. */
  saving: Set<string>;
  reading?: Promise<void>;
  again: boolean;
  queued?: boolean;
}

/**
 * What waits in each chat someone is looking at: this device's own messages,
 * wherever they are, and everyone's on the host. Events are only sent live, so
 * each one, and each new connection, reads the host's list again.
 */
export class RemoteChatQueues {
  private readonly chats = new Map<string, Chat>();
  readonly drafts = new RemoteChatDrafts((chatKey, action) => this.deps.prompts(chatKey, action), async (chatKey, files) => this.deps.lookUp?.(chatKey, files));

  constructor(private readonly deps: {
    hostOf(chatKey: string): string;
    connected(hostId: string): boolean;
    prompts(chatKey: string, action: RemotePromptAction | RemoteDraftAction): Promise<unknown>;
    /** Before the box shows an earlier start's files. */
    lookUp?(chatKey: string, files: readonly MessageFile[]): Promise<void>;
    /** Null from a host that keeps no queue. */
    waiting(chatKey: string): Promise<HostQueue | null>;
    /** Which files waiting messages came with. This device keeps those of its own. */
    files(chatKey: string, operationIds: readonly string[]): Promise<ReadonlyMap<string, readonly MessageFile[]>>;
    /** All of one that waits there. Null: it no longer waits, or this person didn't write it. */
    whole(chatKey: string, operationId: string): Promise<string | null>;
    /** Whether nothing starts there from it on, while it is changed here. */
    keepBack(chatKey: string, operationId: string, keep: boolean): Promise<boolean>;
    resume(chatKey: string): Promise<unknown>;
    /** The turn the window's stream shows as running. */
    turn(chatKey: string): string | null;
    /** `before`: what this device sent before Stop and may not have left it yet. */
    stop(chatKey: string, turnId: string, before: readonly string[]): Promise<unknown>;
    choose(chatKey: string, change: RemoteChoiceChange): Promise<unknown>;
    /** What a chat had when its computer last answered, also before the app's start. */
    lastChoice?(chatKey: string): RemoteChatChoice | undefined;
    keepChoice?(chatKey: string, choice: RemoteChatChoice | undefined): void;
  }) {}

  subscribe(chatKey: string, listener: () => void): () => void {
    let chat = this.chats.get(chatKey);
    if (!chat) {
      chat = { hostId: this.deps.hostOf(chatKey), listeners: new Set(), again: false, turnId: this.deps.turn(chatKey), choice: this.deps.lastChoice?.(chatKey), wanted: {}, choosing: false, starting: new Map(), removed: new Set(), saving: new Set() };
      this.chats.set(chatKey, chat);
      void this.act(chatKey, { do: "list" }).catch(() => {});
      void this.read(chatKey, chat);
    }
    const { listeners } = chat;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && this.chats.get(chatKey) === chat) this.chats.delete(chatKey);
    };
  }

  /** The same object until something in it changes. Undefined until this device's own messages were read. */
  view(chatKey: string): RemoteQueueView | undefined {
    return this.chats.get(chatKey)?.view;
  }

  /** A disconnected chat can still accept a saved message. While connected,
   * wait for the first host list and for a newly announced queued message. */
  canContinue(chatKey: string): boolean {
    const chat = this.chats.get(chatKey);
    return !!chat?.view && !chat.turnId && !chat.saving.size && !chat.view.messages.length &&
      !chat.queued && (!this.deps.connected(chat.hostId) || !!chat.host);
  }

  /** What was chosen for the chat, as far as this device knows, also before its own messages were read. */
  choice(chatKey: string): RemoteChatChoice | undefined {
    const chat = this.chats.get(chatKey);
    return chat?.view ? chat.view.choice : chat?.choice ?? this.deps.lastChoice?.(chatKey);
  }

  /** The turn that runs there, also before this device's own messages were read. */
  turn(chatKey: string): string | null {
    const chat = this.chats.get(chatKey);
    return chat ? chat.turnId : this.deps.turn(chatKey);
  }

  async act(chatKey: string, action: RemotePromptAction): Promise<void> {
    const removed = action.do === "cancel" || action.do === "dismiss" || action.do === "change" || action.do === "steer" ? this.chats.get(chatKey)?.removed : undefined;
    if (removed) removed.add((action as { operationId: string }).operationId);
    if (action.do === "save") askForNotifications();
    const saving = this.chats.get(chatKey);
    if (action.do === "save" && saving) {
      saving.saving.add(action.operationId);
      for (const listener of [...saving.listeners]) listener();
    }
    try {
      this.device(chatKey, await this.deps.prompts(chatKey, action));
    } catch (error) {
      if (removed) removed.delete((action as { operationId: string }).operationId);
      const chat = this.chats.get(chatKey);
      // It started, or somebody took it out: this list doesn't know that yet.
      if (chat && error instanceof RemoteRefusedError && error.reason === "superseded") await this.read(chatKey, chat);
      throw error;
    } finally {
      if (action.do === "save" && saving?.saving.delete(action.operationId))
        for (const listener of [...saving.listeners]) listener();
    }
  }

  /** All of one that waits there, which stays there until it was changed or left. Null: an agent wrote it. */
  async beginChange(chatKey: string, { operationId, text, files = [], ask }: Pick<RemoteQueuedMessage, "operationId" | "text" | "files" | "ask">): Promise<WholeMessage | null> {
    const own = await this.deps.keepBack(chatKey, operationId, true).catch((error: unknown) => {
      if (error instanceof RemoteRefusedError && error.reason === "turn-not-owned") return null;
      throw error;
    });
    if (own === null) return null;
    const asked = async () => {
      const [words, named] = await Promise.all([this.deps.whole(chatKey, operationId), this.deps.files(chatKey, [operationId])]);
      return words === null ? null : { text: words, files: named.get(operationId) ?? [] };
    };
    const whole = !own ? null : ask ? await asked().catch((error: unknown) => { this.leaveChange(chatKey, operationId); throw error; }) : { text, files };
    if (whole !== null) return whole;
    if (own) this.leaveChange(chatKey, operationId);
    const chat = this.chats.get(chatKey);
    if (chat) void this.read(chatKey, chat);
    throw new RemoteRefusedError("superseded");
  }

  /** It goes on there as it was. Without an answer that computer lets go of it by itself. */
  leaveChange(chatKey: string, operationId: string): void { void this.deps.keepBack(chatKey, operationId, false).catch(() => {}); }

  async resume(chatKey: string): Promise<boolean> {
    const result = RemoteResumeQueueResultSchema.safeParse(await this.deps.resume(chatKey));
    if (!result.success) throw new RemoteRefusedError("invalid-response");
    const chat = this.chats.get(chatKey);
    if (chat) void this.read(chatKey, chat);
    return result.data.resumed;
  }

  /** Stops the running turn, and with it what waits. */
  async stop(chatKey: string): Promise<void> {
    const chat = this.chats.get(chatKey), turnId = chat?.turnId;
    if (!chat || !turnId) return;
    const unsent = (chat.device?.prompts ?? []).filter(({ state, held }) => state === "unsent" && !held).map(({ operationId }) => operationId);
    await this.deps.stop(chatKey, turnId, [...new Set([...chat.saving, ...unsent])]);
    // Also when the host knows no such turn: it ended without an event.
    if (chat.turnId === turnId) this.show(chat, { turnId: null });
    void this.read(chatKey, chat);
  }

  /** Saves the mode or model for the chat's next message. Of several made quickly, only the last is sent. */
  async choose(chatKey: string, change: RemoteChoiceChange): Promise<void> {
    const chat = this.chats.get(chatKey);
    if (!chat?.choice || !this.deps.connected(chat.hostId)) return;
    this.show(chat, { wanted: { ...chat.wanted, [kindOf(change)]: change } });
    if (chat.choosing) return;
    chat.choosing = true;
    const failures: unknown[] = [];
    for (;;) {
      const [next] = Object.values(chat.wanted);
      if (!next) break;
      const kind = kindOf(next);
      let saved = false;
      try {
        await this.deps.choose(chatKey, next);
        saved = true;
      } catch (error) {
        failures.push(error);
      }
      const { [kind]: newest, ...rest } = chat.wanted;
      this.show(chat, {
        wanted: newest === next ? rest : chat.wanted,
        ...(saved && chat.choice && { choice: changedChoice(chat.choice, next) }),
      });
      // Also discards a read that began before this was saved.
      void this.read(chatKey, chat);
    }
    chat.choosing = false;
    if (failures.length) throw failures[0];
  }

  /** What main says this device keeps. */
  device(chatKey: string, value: unknown): void {
    const device = DevicePromptsSchema.safeParse(value);
    const chat = this.chats.get(chatKey);
    if (!device.success) throw new RemoteRefusedError("invalid-response");
    if (!chat) return;
    // The answer to a send can be here before the event that says it runs.
    const { prompts, failed } = device.data, kept = new Set([...prompts, ...failed].map(({ operationId }) => operationId));
    for (const { operationId, sender } of chat.view?.messages ?? [])
      if (!sender && !kept.has(operationId) && !chat.removed.has(operationId)) this.starts(chat, operationId, true);
    this.show(chat, { device: device.data });
  }

  event(chatKey: string, { kind, state, turnId, sender }: Pick<RemoteChatEvent, "kind" | "state" | "turnId" | "sender">): void {
    const chat = this.chats.get(chatKey);
    if (!chat) return;
    if (kind === "message" && state === "queued") {
      chat.queued = true;
      for (const listener of [...chat.listeners]) listener();
    }
    if (kind === "message" && sender) {
      // One that the running turn took begins nothing. An older computer puts it into the chat under another number, so no row there would take it away.
      const joined = state === "running" && !!turnId && turnId === chat.turnId;
      if (joined) chat.removed.add(sender.operationId);
      this.starts(chat, sender.operationId, state === "running" && !joined);
    }
    if (kind === "message" || kind === "queue") void this.read(chatKey, chat);
    if (!turnId || (kind === "message" && state !== "running")) return;
    if (kind !== "done") this.show(chat, { turnId });
    else if (chat.turnId === turnId) this.show(chat, { turnId: null });
  }

  /** Whoever shows the chat takes it away once its row is there, so it is never nowhere. */
  private starts(chat: Chat, operationId: string, running: boolean): void {
    const message = chat.view?.messages.find(message => message.operationId === operationId);
    if (!running || !message) {
      if (chat.starting.delete(operationId)) this.show(chat, {});
      return;
    }
    if (chat.starting.has(operationId)) return;
    const { held: _, ...shown } = message;
    chat.starting.set(operationId, { ...shown, state: "starting" });
    this.show(chat, {});
    setTimeout(() => { if (chat.starting.delete(operationId)) this.show(chat, {}); }, STARTING_MS);
  }

  /** Its connection began or ended. */
  changed(hostId: string): void {
    for (const [chatKey, chat] of this.chats) {
      if (chat.hostId !== hostId) continue;
      this.show(chat, { turnId: this.deps.turn(chatKey) });
      if (!chat.device) void this.act(chatKey, { do: "list" }).catch(() => {});
      void this.read(chatKey, chat);
    }
  }

  private read(chatKey: string, chat: Chat): Promise<void> {
    if (!this.deps.connected(chat.hostId)) {
      if (chat.host?.waiting.length) chat.queued = true;
      this.show(chat, { host: undefined }, true);
      return Promise.resolve();
    }
    chat.again = true;
    return chat.reading ??= (async () => {
      while (chat.again) {
        chat.again = false;
        const host = await this.deps.waiting(chatKey).catch(() => undefined);
        // Without an answer they are shown without their files.
        const files = host?.waiting.length ? await this.deps.files(chatKey, host.waiting.map(message => message.sender.operationId)).catch(() => undefined) : undefined;
        if (chat.again || !this.deps.connected(chat.hostId)) continue;
        // Without an answer nobody knows whether the choice moved.
        const notify = !!chat.host !== !!host || chat.queued;
        chat.queued = false;
        this.show(chat, { host: host ?? undefined, files, ...(host !== undefined && { choice: host?.choice }) }, notify);
        if (host !== undefined) this.deps.keepChoice?.(chatKey, host?.choice);
      }
    })().finally(() => { chat.reading = undefined; });
  }

  private show(chat: Chat, change: Partial<Pick<Chat, "device" | "host" | "files" | "turnId" | "choice" | "wanted">>, notify = false): void {
    Object.assign(chat, change);
    if (!chat.device) return;
    const view: RemoteQueueView = {
      ...merge(chat.device, chat.host, chat.files, chat.turnId, chat.starting), ...(chat.choice && { choice: Object.values(chat.wanted).reduce(changedChoice, chat.choice) }),
    };
    if (JSON.stringify(view) !== JSON.stringify(chat.view)) chat.view = view;
    else if (!notify) return;
    for (const listener of [...chat.listeners]) listener();
  }
}

function merge({ prompts, failed, problem, deviceId }: DevicePrompts, host: HostQueue | undefined, files: Chat["files"], turnId: string | null,
  starting: ReadonlyMap<string, RemoteQueuedMessage>): RemoteQueueView {
  const mine = new Map(prompts.map(({ operationId, text, files, state, held, replaces, joins }) =>
    [operationId, { operationId, text, cut: false, ...(files?.length && { files }), sender: null, state, ...(held && { held }), ...(replaces && { replaces }), ...(joins && joins === turnId && { joins: true }) } satisfies RemoteQueuedMessage]));
  const changed = new Map(prompts.flatMap(({ operationId, replaces }) => replaces ? [[replaces, operationId] as const] : []));
  const there: RemoteQueuedMessage[] = (host?.waiting ?? []).map(({ sender, text, cut }) => {
    // Until its list is read again, it still names the one that was changed here.
    const name = changed.get(sender.operationId) ?? sender.operationId, own = mine.get(name), came = files?.get(sender.operationId);
    mine.delete(name);
    // This device's own, also where it no longer keeps it.
    return own ? { ...own, state: "waiting" }
      : { operationId: sender.operationId, text, cut, ...(came?.length && { files: came }), ask: true, sender: sender.controllerId === deviceId ? null : sender, state: "waiting" };
  });
  const paused = host?.paused ?? null;
  return {
    messages: [...starting.values(), ...[...there, ...mine.values()].filter(message => !starting.has(message.operationId))], failed, ...(problem !== undefined && { problem }),
    paused, pausedHere: paused?.reason === "stopped" && paused.by.controllerId === deviceId, turnId,
    ...(host?.waitsForOthers && !turnId && { waitsForOthers: true }), ...(host?.can?.length && { can: host.can }),
  };
}
