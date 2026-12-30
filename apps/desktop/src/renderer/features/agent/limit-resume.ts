// Waiting for a usage limit to reset, then sending the stopped message again.
// The wait belongs to the app, not to a chat's view: it runs while another
// workspace is open and is still there after a restart.
//
// Resuming spends someone's plan while nobody watches, so everything here
// prefers not sending: a wait is claimed before its message goes out, and
// anything unclear leaves the message with a plain Retry.
import { useSyncExternalStore } from "react";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import type { AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { ChatThread } from "../../state/store";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { getSetting, setSetting } from "../../platform/settings";
import { lastUserPrompt, newestUserRow } from "./auth-prompt-recovery";
import { HARNESS_SWITCH_TOOL_KIND } from "./harness-switch";
import { isProviderWorkEvent } from "./transcript-notices";
import type { AgentSessionState } from "./use-agent-session";

/** A provider's clock and this one differ a little. */
const RESET_MARGIN_MS = 5_000;
/** Waiting longer than this after the reset would start work nobody expects any more. */
const EXPIRES_MS = 24 * 60 * 60_000;
/** Between a resume and the reset the setting may wait for next. */
const MIN_BETWEEN_MS = 15 * 60_000;
/** Between two chats that were due together. */
const BETWEEN_CHATS_MS = 10_000;
/** After the app started or the computer slept, workspaces and the network need a moment. */
const SETTLE_MS = 15_000;
/** Getting a chat ready can hang on a lost connection. The other chats mustn't hang with it. */
const PREPARE_MS = 3 * 60_000;
const TRY_AGAIN_MS = 60_000;
const MAX_TRIES = 5;
export const LIMIT_RESUME_TICK_MS = 15_000;

export interface LimitWait {
  /** The stopped message. A newer one in the chat ends the wait. */
  turnId: string;
  resetsAt: number;
  /** Who asked for it: a click, or the setting. */
  by: "person" | "setting";
  agentId: string;
  folder: string;
  /** Cloud: the signed-in account whose message it is. */
  account?: string;
  /** Cloud: when a person had last stopped the workspace, from any device (null: never). A newer Stop ends the wait, and
   * the server refuses its message. */
  lastStop?: string | null;
}

/** A message that Zeros sends again by itself. */
export interface ResumedMessage {
  /** In a cloud workspace the message goes out under this id. */
  id: string;
  lastStop?: string | null;
}

interface SentMessage {
  turnId: string;
  lastStop: string | null;
}

interface Saved {
  waits: Record<string, LimitWait>;
  /** Messages whose wait the person cancelled: the setting doesn't start it again. */
  cancelled: string[];
  /** Each cloud chat's last message sent from this device, and its workspace's last Stop then. */
  sent: Record<string, SentMessage>;
  /** When each chat was last resumed. */
  resumed: Record<string, number>;
  /** When this device first saw the setting on. Chats that stopped before it stay stopped. */
  onSince?: number;
}

const KEY = "limit-resumes-v1";
const KEPT = 200;
const listeners = new Set<() => void>();

const entries = <T,>(value: unknown, valid: (item: unknown) => item is T): Record<string, T> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).filter((entry): entry is [string, T] => valid(entry[1])))
    : {};
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;
const isStop = (value: unknown): value is string | null => value === null || isText(value);
const isSent = (value: unknown): value is SentMessage => {
  const sent = value as Partial<SentMessage> | null;
  return !!sent && typeof sent === "object" && isText(sent.turnId) && isStop(sent.lastStop);
};
const isWait = (value: unknown): value is LimitWait => {
  const wait = value as Partial<LimitWait> | null;
  return !!wait && typeof wait === "object" && isText(wait.turnId) && isTime(wait.resetsAt) && isText(wait.agentId) &&
    isText(wait.folder) && (wait.by === "person" || wait.by === "setting") && (wait.account === undefined || isText(wait.account)) &&
    (isCloudWorkspace(wait.folder) ? isStop(wait.lastStop) : wait.lastStop === undefined);
};

/** Read from storage each time: another window may have changed it. */
function read(): Saved {
  const saved = getSetting<Partial<Saved> | null>(KEY, null);
  return {
    waits: entries(saved?.waits, isWait),
    cancelled: Array.isArray(saved?.cancelled) ? saved.cancelled.filter(isText) : [],
    sent: entries(saved?.sent, isSent),
    resumed: entries(saved?.resumed, isTime),
    ...(isTime(saved?.onSince) ? { onSince: saved.onSince } : {}),
  };
}

const newest = <T,>(record: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(record).slice(-KEPT));

/** False when it could not be saved. */
function write(next: Saved): boolean {
  const stored = setSetting(KEY, { ...next, cancelled: next.cancelled.slice(-KEPT), sent: newest(next.sent), resumed: newest(next.resumed) });
  waits = stored ? next.waits : read().waits;
  for (const listener of listeners) listener();
  return stored;
}

const without = <T,>(record: Record<string, T>, key: string): Record<string, T> => {
  const { [key]: _removed, ...rest } = record;
  return rest;
};

let waits: Record<string, LimitWait> = read().waits;
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== null && !event.key.endsWith(KEY)) return;
    waits = read().waits;
    for (const listener of listeners) listener();
  });
}

export function subscribeLimitWaits(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useLimitWait(chatId: string): LimitWait | undefined {
  const get = () => waits[chatId];
  return useSyncExternalStore(subscribeLimitWaits, get, get);
}

/** Cloud: only the device that sent a message resumes it by itself, so its Cancel is final and two devices don't both wait.
 * `lastStop` undefined: the server doesn't say, and then nothing resumes by itself. */
export function noteCloudMessageSent(chatId: string, turnId: string, lastStop: string | null | undefined): void {
  const saved = read(), sent = without(saved.sent, chatId);
  if (lastStop === undefined ? !saved.sent[chatId] : saved.sent[chatId]?.turnId === turnId) return;
  write({ ...saved, sent: lastStop === undefined ? sent : { ...sent, [chatId]: { turnId, lastStop } } });
}

export interface LimitStop {
  prompt: AgentTextMessage;
  /** What the turn did before it stopped. */
  events: AgentMessage[];
  resetsAt: number;
  at: number;
}

/** The limit before this row belongs to the agent the chat had then. */
const movedToAnotherAgent = (event: AgentMessage): boolean => event.kind === "tool" && event.toolKind === HARNESS_SWITCH_TOOL_KIND &&
  (event.rawInput as { harnessChanged?: unknown } | null | undefined)?.harnessChanged === true;

/** Whether a saved wait or Cancel is about this message. Earlier versions named the note that had joined its turn. */
const isAbout = (turnId: string, prompt: { id: string }, session: AgentSessionState | undefined): boolean =>
  turnId === prompt.id || turnId === newestUserRow(session?.messages ?? [])?.id;

/** The usage limit this chat's last message stopped at, when its reset is known. */
export function limitStop(session: AgentSessionState | undefined): LimitStop | null {
  if (!session || session.transcriptState !== "resident" || session.transcriptPresentation ||
      session.status === "streaming" || session.lastStopReason === "cancelled") return null;
  const prompt = lastUserPrompt(session.messages, session.leadingPrompt);
  // In a cloud workspace the server has the last word on how the message ended.
  if (!prompt || (isCloudWorkspace(session.cwd) && session.cloudOutbox?.states[prompt.id] !== "failed")) return null;
  const events = session.messages.slice(session.messages.findIndex((message) => message.id === prompt.id) + 1)
    .filter((message) => message.kind !== "text" || message.role !== "user");
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.kind === "error_notice" && !event.parentToolId && event.severity === "error" && !event.recoverable && !isQuietTranscriptNotice(event))
      return event.limitResetsAt ? { prompt, events, resetsAt: event.limitResetsAt, at: event.createdAt } : null;
    if (isProviderWorkEvent(event) || movedToAnotherAgent(event)) return null;
  }
  return null;
}

const RESUMED = /^resume-(\d{1,6})-/;
export const isResumedMessageId = (id: string): boolean => RESUMED.test(id);
/** The same id on every device: the server keeps one message for each id, so two devices can't both resume a turn. */
export function resumedMessageId(turnId: string): string {
  const [prefix, count] = RESUMED.exec(turnId) ?? [];
  return prefix ? `resume-${Number(count) + 1}-${turnId.slice(prefix.length)}` : `resume-1-${turnId}`;
}

export interface LimitResumeHost {
  now(): number;
  settingOn(): boolean;
  localWait?(chat: ChatThread, turnId: string, reset: number): void;
  /** Undefined while this window doesn't know the chat. */
  chat(chatId: string): ChatThread | undefined;
  session(chatId: string): AgentSessionState | undefined;
  sessions(): Record<string, AgentSessionState>;
  /** Nothing runs in the chat and no message waits in it. */
  idle(chatId: string): boolean;
  /** Archived, missing, a teammate's, or on another computer. */
  closed(chat: ChatThread): boolean;
  account(): string | undefined;
  /** Cloud: when a person last stopped the chat's workspace, from any device (null: never). Undefined while the server
   * hasn't said. */
  lastStop(chat: ChatThread): string | null | undefined;
  /** The chat's agent can be reached from here. */
  reachable(chat: ChatThread): boolean;
  /** Load the chat's messages and get its agent ready. False: this message already runs, or has its answer. */
  prepare(chat: ChatThread, turnId: string): Promise<boolean>;
  /** What the message's own Retry does. */
  retry(chatId: string, stop: LimitStop, message: ResumedMessage): Promise<void>;
}

export class LimitResumes {
  private lastTick: number;
  private notBefore: number;
  private busy = false;
  private readonly tries = new Map<string, { turnId: string; count: number; next: number }>();

  /** `spread`: a cloud chat's extra delay, so that devices waiting for the same reset don't all start in the same second. */
  constructor(private readonly host: LimitResumeHost, private readonly spread = Math.floor(Math.random() * 20_000)) {
    this.lastTick = host.now();
    this.notBefore = this.lastTick + SETTLE_MS;
  }

  /** A click on "Resume at …". */
  wait(chatId: string): boolean {
    const stop = limitStop(this.host.session(chatId)), chat = this.host.chat(chatId);
    return !!stop && !!chat && this.host.idle(chatId) && this.add(chat, stop, "person");
  }

  cancel(chatId: string): void {
    const saved = read(), wait = saved.waits[chatId];
    if (wait) write({ ...saved, waits: without(saved.waits, chatId), cancelled: [...saved.cancelled, wait.turnId] });
  }

  private drop(chatId: string): void {
    const saved = read();
    if (saved.waits[chatId]) write({ ...saved, waits: without(saved.waits, chatId) });
    this.tries.delete(chatId);
  }

  private add(chat: ChatThread, stop: LimitStop, by: LimitWait["by"]): boolean {
    const account = this.host.account(), cloud = isCloudWorkspace(chat.folder), lastStop = cloud ? this.host.lastStop(chat) : undefined;
    if (!chat.agentId || stop.resetsAt <= this.host.now() || this.host.closed(chat) || (cloud && (!account || lastStop === undefined))) return false;
    const saved = read();
    const stored = write({ ...saved, waits: { ...saved.waits, [chat.id]: { turnId: stop.prompt.id, resetsAt: stop.resetsAt, by,
      agentId: chat.agentId, folder: chat.folder, ...(cloud ? { account, lastStop } : {}) } } });
    if (stored && !cloud) this.host.localWait?.(chat, stop.prompt.steeredTurnId ?? stop.prompt.id, stop.resetsAt);
    return stored;
  }

  /** The setting changed, or the app started. */
  settingChanged(): void {
    const saved = read(), on = this.host.settingOn();
    if (on === (saved.onSince !== undefined)) return;
    const { onSince: _since, ...rest } = saved;
    write(on ? { ...rest, onSince: this.host.now() }
      : { ...rest, waits: Object.fromEntries(Object.entries(saved.waits).filter(([, wait]) => wait.by === "person")) });
  }

  /** Workspaces changed: one of them may have been stopped. */
  workspacesChanged(): void { this.changed(Object.keys(waits)); }

  /** These chats changed: end the waits they outdated, and with the setting on wait for the ones that stopped at a limit. */
  changed(chatIds: Iterable<string>): void {
    for (const chatId of chatIds) {
      const wait = waits[chatId];
      // Stop in the chat counts like Cancel, also after a restart.
      if (wait && this.host.session(chatId)?.lastStopReason === "cancelled") this.cancel(chatId);
      else if (wait && !this.owned(chatId, wait)) this.drop(chatId);
      if (!waits[chatId] && this.host.settingOn()) this.waitBySetting(chatId);
    }
  }

  private waitBySetting(chatId: string): void {
    const session = this.host.session(chatId), stop = limitStop(session), chat = stop && this.host.chat(chatId);
    if (!stop || !chat || !this.host.idle(chatId)) return;
    const saved = read(), resumed = saved.resumed[chatId], sent = saved.sent[chatId];
    if (saved.onSince === undefined || stop.at < saved.onSince || saved.cancelled.some((id) => isAbout(id, stop.prompt, session)) ||
        // Not if a person stopped the workspace since the message was sent.
        (isCloudWorkspace(chat.folder) && (sent?.turnId !== stop.prompt.id || sent.lastStop !== this.host.lastStop(chat))) ||
        // Resumed and stopped again at once: only a later limit is worth another wait.
        (resumed !== undefined && stop.resetsAt < resumed + MIN_BETWEEN_MS)) return;
    this.add(chat, stop, "setting");
  }

  /** Whether this wait still stands for the chat's last message, sent to the same agent in the same place, which no person
   * has stopped since. */
  private owned(chatId: string, wait: LimitWait): boolean {
    const chat = this.host.chat(chatId), session = this.host.session(chatId);
    const lastStop = chat && isCloudWorkspace(wait.folder) ? this.host.lastStop(chat) : undefined;
    if (lastStop !== undefined && lastStop !== wait.lastStop) return false;
    if (chat && (chat.agentId !== wait.agentId || chat.folder !== wait.folder || this.host.closed(chat))) return false;
    if (session?.transcriptState !== "resident" || session.transcriptPresentation) return true;
    const prompt = lastUserPrompt(session.messages, session.leadingPrompt) ?? session.leadingPrompt;
    return !prompt || isAbout(wait.turnId, prompt, session);
  }

  /** Called every few seconds. Computers sleep and hidden windows' timers run late, so only the clock decides. */
  async tick(): Promise<void> {
    const now = this.host.now();
    if (now < this.lastTick || now - this.lastTick > 4 * LIMIT_RESUME_TICK_MS) this.notBefore = now + SETTLE_MS;
    this.lastTick = now;
    this.changed(new Set([...Object.keys(waits), ...(this.host.settingOn() ? Object.keys(this.host.sessions()) : [])]));
    for (const [chatId, wait] of Object.entries(waits)) if (now > wait.resetsAt + EXPIRES_MS) this.drop(chatId);
    if (this.busy || now < this.notBefore) return;
    const due = Object.entries(waits).sort(([, a], [, b]) => a.resetsAt - b.resetsAt).find(([chatId, wait]) => {
      const chat = this.host.chat(chatId), cloud = isCloudWorkspace(wait.folder), tries = this.tries.get(chatId);
      return now >= wait.resetsAt + RESET_MARGIN_MS + (cloud ? this.spread : 0) && !!chat && this.host.reachable(chat) &&
        // Background work, or a message that waits in the chat: it ends, or the wait expires.
        this.host.idle(chatId) &&
        (!cloud || (this.host.account() === wait.account && this.host.lastStop(chat) === wait.lastStop)) && !(tries?.turnId === wait.turnId && now < tries.next);
    });
    if (!due) return;
    this.busy = true;
    try { await this.resume(...due); } finally { this.busy = false; }
  }

  private async resume(chatId: string, wait: LimitWait): Promise<void> {
    const chat = this.host.chat(chatId)!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("The chat took too long.")), PREPARE_MS); });
      if (!await Promise.race([this.host.prepare(chat, wait.turnId), late])) { this.drop(chatId); return; }
      const session = this.host.session(chatId), stop = limitStop(session);
      if (stop && !isAbout(wait.turnId, stop.prompt, session)) { this.drop(chatId); return; }
      if (!stop || !this.host.idle(chatId)) throw new Error("The chat isn't ready.");
      if (!this.claim(chatId, wait)) return;
      this.notBefore = this.host.now() + BETWEEN_CHATS_MS;
      // Resolves when a Local turn ends, so the next chat doesn't wait for it. A turn that fails says so in the chat;
      // a message that never went out keeps its Retry there.
      const { lastStop } = wait, message = { id: resumedMessageId(wait.turnId), ...(lastStop === undefined ? {} : { lastStop }) };
      void this.host.retry(chatId, stop, message).catch((error) => console.warn("[Zeros] Couldn't resume a chat after its usage limit reset:", error));
    } catch {
      const earlier = this.tries.get(chatId), count = earlier?.turnId === wait.turnId ? earlier.count + 1 : 1;
      if (count >= MAX_TRIES) this.drop(chatId);
      else this.tries.set(chatId, { turnId: wait.turnId, count, next: this.host.now() + TRY_AGAIN_MS });
    } finally { clearTimeout(timer); }
  }

  /** Ends the wait in storage before anything is sent. False: cancelled or taken meanwhile, or it can't be saved, and then
   * the message could go out twice. */
  private claim(chatId: string, wait: LimitWait): boolean {
    const saved = read(), current = saved.waits[chatId], chat = this.host.chat(chatId);
    if (current?.turnId !== wait.turnId || !chat || !this.owned(chatId, wait)) return false;
    this.tries.delete(chatId);
    return write({ ...saved, waits: without(saved.waits, chatId), resumed: { ...without(saved.resumed, chatId), [chatId]: this.host.now() } });
  }
}

let active: LimitResumes | null = null;
export const getLimitResumes = (): LimitResumes | null => active;
export function setLimitResumes(next: LimitResumes | null): void { active = next; }
