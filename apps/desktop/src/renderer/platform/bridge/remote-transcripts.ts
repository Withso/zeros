import { remoteTurnNoticeText } from "../../../../shared/remote-turn-notice";
import type { z } from "zod";
import { RELAY_ALLOWANCE } from "@zeros/protocol/relay/allowance";
import { AGENT_HANDOVER_OVER_ACTION, AGENT_HANDOVER_OVER_LABEL, agentHandoverOver, readAgentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { applyUpdate, type AgentMessage, type AgentTextMessage } from "@zeros/protocol/agent-messages";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { remoteTranscriptPrefix, type RemoteAgentUpdate, type RemoteToolContentSchema } from "@zeros/protocol/remote-agents";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import type { RemoteSender } from "@zeros/protocol/remote-authority";
import type { RemoteRewound, RemoteRewoundRange } from "@zeros/protocol/remote-rewinds";
import { messageSender, withFiles, type RemoteMessageFiles } from "./remote-message-files";
import type { PanelHost } from "./remote-panel-requests";
import { RemoteTranscriptEntrySchema, type RemoteTranscriptEntry } from "./remote-host-stream";
import { RemoteRefusedError } from "./remote-unavailable";

const PAGE = 200;
// A warm chat already knows its last entry. Probe just the tail, then size
// any earlier reads to the remaining gap.
const WARM_PAGE = RELAY_ALLOWANCE.warmHistoryEntries;
/** Pages asked for at once. */
const PAGES = 4;
/** How far back one transcript page goes to find a prompt to begin with. */
const TURN_PAGES = 60;
const MAX_CHATS = 16;
const MAX_WAITING = 1_000;
const MAX_MESSAGES = 5_000;

type Window = { chatId: string; entries: RemoteTranscriptEntry[]; hasOlder: boolean; rewound?: RemoteRewound };
/** Entries in order, and what somebody took back of the chat, which its computer leaves out between them. */
type Read = { entries: RemoteTranscriptEntry[]; left: RemoteRewound["ranges"]; hasOlder: boolean };
/** What becomes a chat's rows: its entries, and where somebody else took back what a person wrote. */
type Step = RemoteTranscriptEntry | { kind: "taken-back"; seq: number; by: string | null };
type TurnEvent = { workspaceId: string; chatId: string; turnId: string; kind: string };
/** Already checked by the stream. A message that waits, and a queue, have no turn. */
export type RemoteChatEvent = Omit<TurnEvent, "turnId"> & { turnId?: string | null; state?: string; text?: string; interruption?: string; update?: RemoteAgentUpdate; sender?: RemoteSender };
export type RemoteInterruption = "restart-saved" | "restart" | "unknown";
/** A prompt as its computer recorded it, with who wrote it where that computer keeps it. */
/** `fromDevice`: a shared Mac's history says only whether a device opened the turn that runs. */
export type RemotePrompt = AgentTextMessage & { sender?: RemoteSender; fromDevice?: true };
export type RemoteHostNotice = AgentTextMessage & { hostNotice?: true };
/** The line that says who took back what somebody else had written. */
export type RemoteWentBack = AgentTextMessage & { wentBack?: true };

interface Chat {
  claude: boolean;
  prefix: string;
  messages: AgentMessage[];
  /** The host's number for the last entry `messages` holds. */
  last: number;
  at: number;
  /** The turn whose next event continues `messages`. */
  turn: string | null;
  /** Events `messages` doesn't hold: they began, or may have begun, with a prompt only the history has. */
  waiting: TurnEvent[];
  unread: boolean;
  omissions?: number;
  /** The messages whose files aren't known yet, by the operation that sent them. */
  bare: string[];
  dressing?: Promise<void>;
  /** Its next event can be older than this moment, and only the history says when it was. */
  replayed?: true;
  reading?: Promise<void>;
}

/**
 * The chats this window has read, kept current by the events of the host's
 * stream. A host records one entry for each event as it publishes it, so an
 * event continues what is held, under the number the host gave it. Where a
 * prompt had no event, or a turn ended without one, a new turn takes one read
 * of what came after the last entry.
 */
export class RemoteTranscripts {
  private readonly chats = new Map<string, Chat>();

  constructor(private readonly deps: {
    /** The window has the host's stream, so it would hear of anything it missed. */
    follows: (hostId: string) => boolean;
    hidden?: (hostId: string, key: string) => boolean;
    now: () => number;
    files: Pick<RemoteMessageFiles, "of">;
  }) {}

  async latest(host: PanelHost, chatId: string): Promise<AgentMessage[]> {
    const { target } = host;
    const prefix = await transcriptPrefix(host, chatId);
    const key = remoteScopedId(target, chatId);
    const known = this.chats.get(key);
    const claude = host.chatAgentId?.(chatId) === "claude";
    const hidden = () => this.deps.hidden?.(target.hostId, key);
    // A pane can mount before its selection is acknowledged. Keep its confirmed page until the
    // acknowledgement invalidates it, so a gap is filled only once, after live delivery resumes.
    if (known?.prefix === prefix && known.claude === claude && known.unread && known.messages.length && hidden()) return known.messages;
    const current = known?.prefix === prefix && known.claude === claude && (!known.unread || !!known.reading || known.messages.length <= MAX_MESSAGES);
    const held: Chat = current ? known! : { prefix, claude, messages: [], last: 0, at: 0, turn: null, waiting: [], unread: true, bare: [] };
    this.chats.delete(key);
    // Set again last, so the chat asked for longest ago is the first let go.
    if (current || this.deps.follows(target.hostId)) this.chats.set(key, held);
    for (const oldest of this.chats.keys()) if (this.chats.size > MAX_CHATS) this.chats.delete(oldest);
    const drop = () => { if (this.chats.get(key) === held) this.chats.delete(key); };
    // Again only when yet another turn began meanwhile.
    for (let attempt = 0; held.unread && attempt < 3; attempt += 1) {
      const openingHidden = hidden();
      held.reading ??= this.catchUp(host, chatId, held, drop).catch(error => { drop(); throw error; }).finally(() => { held.reading = undefined; });
      await held.reading;
      // A cold read while hidden can be followed by more silent chunks of this very turn.
      if (openingHidden && held.turn) {
        held.unread = true;
        if (hidden()) break;
      }
    }
    // What another reader asks for already can be from before the newest message.
    for (let asked = false; held.bare.length && !asked;) {
      asked = !held.dressing;
      await (held.dressing ??= this.dress(host, held).finally(() => { held.dressing = undefined; }));
    }
    return held.messages;
  }

  /** Without an answer they are shown without their files, and asked for again. */
  private async dress(host: PanelHost, chat: Chat): Promise<void> {
    const files = await this.deps.files.of(host, chat.bare).catch(() => null);
    if (!files) return;
    chat.bare = chat.bare.filter(id => !files.has(id));
    chat.messages = chat.messages.map(message => withFiles(message, files.get(messageSender(message) ?? "")));
  }

  /** What it last read of a chat, without asking. */
  held(chatKey: string): AgentMessage[] | null {
    const messages = this.chats.get(chatKey)?.messages;
    return messages?.length ? messages : null;
  }

  receive(hostId: string, received: RemoteChatEvent): void {
    const key = remoteScopedId({ hostId, workspaceId: received.workspaceId }, received.chatId);
    const chat = this.chats.get(key);
    // What it held isn't the chat any more.
    if (received.kind === "rewound") return void this.chats.delete(key);
    if (received.kind === "deferred") {
      if (chat) {
        chat.omissions = (chat.omissions ?? 0) + 1;
        // A marker carries no overlapping text. Catch up from the confirmed
        // entry and hold any later live events until that read completes.
        chat.replayed = undefined;
        chat.unread = true;
        chat.waiting = [];
      }
      return;
    }
    const event = recordedEvent(received);
    if (!chat || !event) return;
    if (chat.replayed) return void this.chats.delete(key);
    if (!chat.unread && continues(chat, event)) return this.append(chat, event);
    chat.unread = true;
    chat.waiting.push(event);
    if (chat.waiting.length > MAX_WAITING) this.chats.delete(key);
  }

  /** The host sends again what this window missed. */
  replayed(hostId: string): void {
    for (const [key, chat] of this.chats) if (key.startsWith(`remote:${hostId}:`)) chat.replayed = true;
  }

  /** What the window holds of this host may no longer be all of it. */
  forget(hostId?: string, workspaceId?: string): void {
    const prefix = chatPrefix(hostId, workspaceId);
    for (const key of this.chats.keys()) if (key.startsWith(prefix)) this.chats.delete(key);
  }

  private async catchUp(host: PanelHost, chatId: string, chat: Chat, drop: () => void): Promise<void> {
    const { omissions } = chat;
    const before = chat.waiting.length;
    const newest = await readWindow(host, chatId, undefined, chat.last ? WARM_PAGE : PAGE);
    const arrived = chat.waiting.length;
    const { entries, steps } = chat.last ? await entriesAfter(host, chatId, newest, chat.last) : await entriesFromPrompt(host, chatId, newest);
    if (chat.omissions !== omissions) return;
    const recorded = countRecorded(entries, chat.waiting, before, arrived);
    for (const step of steps) this.add(chat, step);
    // The next entry is numbered after what was taken back.
    chat.last = Math.max(chat.last, newest.rewound?.ranges.at(-1)?.to ?? 0);
    chat.unread = false;
    // Without the exact place the events continue from, the next request reads again.
    if (recorded === undefined) return drop();
    const rest = chat.waiting.splice(0).slice(recorded);
    let next = 0;
    for (; next < rest.length && continues(chat, rest[next]!); next += 1) this.append(chat, rest[next]!);
    chat.waiting = rest.slice(next);
    chat.unread = chat.waiting.length > 0;
    if (!chat.unread) chat.replayed = undefined;
  }

  private append(chat: Chat, event: TurnEvent): void {
    this.add(chat, entryOf(event, chat.last + 1, Math.max(chat.at, this.deps.now())));
  }

  private add(chat: Chat, entry: Step): void {
    if (entry.kind === "taken-back") return void (chat.messages = foldStep(chat.messages, entry, chat.prefix, chat.claude));
    // This computer's clock dates what arrives live, so the host's may be behind it.
    chat.at = Math.max(chat.at, entry.recordedAt);
    chat.messages = foldEntry(chat.messages, { ...entry, recordedAt: chat.at }, chat.prefix, chat.claude);
    if (entry.kind === "user" && entry.sender) chat.bare.push(entry.sender.operationId);
    chat.last = entry.seq;
    chat.turn = entry.kind === "done" ? null : entry.turnId;
  }
}

/** What the keys of a host's, a workspace's or all chats begin with. */
export const chatPrefix = (hostId?: string, workspaceId?: string) =>
  hostId === undefined ? "" : `remote:${hostId}:${workspaceId === undefined ? "" : `${workspaceId}:`}`;

/** The event as the host recorded it, or undefined for one it keeps no entry for. */
function recordedEvent(event: RemoteChatEvent): TurnEvent | undefined {
  const { workspaceId, chatId, turnId, kind, text, sender } = event;
  if (!turnId || kind === "permission" || kind === "question" || kind === "queue") return undefined;
  if (kind !== "message") return { ...event, turnId };
  // Recorded as it is given to an agent, whether it starts a turn or joins one.
  return event.state === "running" ? { workspaceId, chatId, turnId, kind: "user", text, sender } as TurnEvent : undefined;
}

const continues = (chat: Chat, event: TurnEvent) => event.turnId === chat.turn || (chat.turn === null && event.kind === "user");

function entryOf({ workspaceId: _, chatId: _chat, ...event }: TurnEvent, seq: number, recordedAt: number): RemoteTranscriptEntry {
  return RemoteTranscriptEntrySchema.parse({ ...event, seq, recordedAt });
}

/**
 * How many of the waiting events the history already holds: at least those
 * here before it was asked for, at most those here when it answered. It ends
 * with exactly that many of them. Undefined when no number fits, or several.
 */
function countRecorded(entries: readonly RemoteTranscriptEntry[], events: readonly TurnEvent[], least: number, most: number): number | undefined {
  const same = (value: RemoteTranscriptEntry) => JSON.stringify({ ...value, seq: 0, recordedAt: 0, sender: undefined });
  const expected = events.slice(0, most).map(event => same(entryOf(event, 0, 0)));
  const held = entries.slice(Math.max(0, entries.length - most)).map(same);
  const fits: number[] = [];
  for (let count = least; count <= Math.min(most, held.length); count += 1)
    if (expected.slice(0, count).every((event, index) => event === held[held.length - count + index])) fits.push(count);
  return fits.length === 1 ? fits[0] : undefined;
}

export async function transcriptPrefix({ target, bindingGeneration }: PanelHost, chatId: string): Promise<string> {
  return remoteTranscriptPrefix(target.hostId, target.workspaceId, await bindingGeneration(), chatId);
}

async function readWindow(host: PanelHost, chatId: string, before?: number, limit = PAGE): Promise<Window> {
  const window = await host.read<Window>("messages.window", { chatId, limit, ...(before === undefined ? {} : { before }) });
  if (window.chatId !== chatId) throw new RemoteRefusedError("invalid-response");
  return window;
}

/** Whether nothing but what was taken back lies between two entries. */
const meets = (left: readonly RemoteRewoundRange[], older: number, newer: number) => {
  let next = older + 1;
  for (const { from, to } of [...left].sort((a, b) => a.from - b.from)) if (from <= next) next = Math.max(next, to + 1);
  return next >= newer;
};

/** Goes back from `newest` until `enough`. A host numbers a chat's entries in order, so several pages can be asked for at once. */
async function readBack(host: PanelHost, chatId: string, newest: Window, enough: (read: Read) => boolean, after = 0): Promise<Read> {
  let { entries, hasOlder } = newest;
  const left = [...newest.rewound?.ranges ?? []];
  let full = entries.length === PAGE;
  for (let pages = 1; pages < TURN_PAGES && hasOlder && entries.length && !enough({ entries, left, hasOlder });) {
    const first = entries[0]!.seq;
    const starts = Array.from({ length: full ? PAGES : 1 }, (_, n) => first - n * PAGE).filter(before => before > after + 1);
    if (!starts.length) break;
    pages += starts.length;
    for (const window of await Promise.all(starts.map(before => readWindow(host, chatId, before, after ? Math.min(PAGE, before - after - 1) : PAGE)))) {
      left.push(...window.rewound?.ranges ?? []);
      // A page of long entries ends early, and the one asked for after it doesn't meet it. Where something was taken back, one overlaps the next.
      if (!hasOlder || (window.entries.length && (window.entries.at(-1)!.seq >= entries[0]!.seq || !meets(left, window.entries.at(-1)!.seq, entries[0]!.seq)))) break;
      hasOlder = window.hasOlder && window.entries.length > 0;
      full = window.entries.length === PAGE;
      entries = [...window.entries, ...entries];
    }
  }
  return { entries, left, hasOlder };
}

/** Begins with the prompt that opened a turn, so a row keeps its id, its turn and its whole content on every page. */
async function entriesFromPrompt(host: PanelHost, chatId: string, newest: Window) {
  // A chat that went on from its beginning no longer starts with number 1.
  const opening = ({ entries, hasOlder }: Read) => entries.findIndex(({ kind, turnId }, index) =>
    kind === "user" && (index > 0 ? entries[index - 1]!.turnId !== turnId : !hasOlder));
  const read = await readBack(host, chatId, newest, now => opening(now) >= 0), first = opening(read);
  const entries = read.entries.slice(Math.max(0, first < 0 ? read.entries.findIndex(entry => entry.kind === "user") : first));
  // What lies before the first of these comes with the page before it.
  return { entries, steps: withTakenBack(entries, read.left, !read.hasOlder && entries[0] === read.entries[0] ? 0 : entries[0]?.seq ?? 0) };
}

async function entriesAfter(host: PanelHost, chatId: string, newest: Window, last: number) {
  const reaches = ({ entries, left }: Read) => meets(left, last, entries[0]!.seq);
  const read = await readBack(host, chatId, newest, reaches, last), { entries } = read;
  if (entries.length && !reaches(read)) throw new RemoteRefusedError("invalid-response");
  const after = entries.filter(entry => entry.seq > last);
  return { entries: after, steps: withTakenBack(after, read.left, last) };
}

function withTakenBack(entries: readonly RemoteTranscriptEntry[], left: Read["left"], after: number): Step[] {
  const found = new Map(left.flatMap(({ from, by }) => by && from > after ? [[from, { kind: "taken-back" as const, seq: from, by: by.name }]] : []));
  return [...entries, ...found.values()].sort((a, b) => a.seq - b.seq);
}

export async function olderMessages(host: PanelHost, chatId: string, beforeMsgId: string): Promise<AgentMessage[]> {
  const prefix = await transcriptPrefix(host, chatId);
  const seq = beforeMsgId.startsWith(prefix) ? beforeMsgId.slice(prefix.length) : "";
  if (!/^[1-9]\d{0,15}$/.test(seq)) throw new RemoteRefusedError("stale-cursor");
  if (seq === "1") return [];
  const { steps } = await entriesFromPrompt(host, chatId, await readWindow(host, chatId, Number(seq)));
  const claude = host.chatAgentId?.(chatId) === "claude";
  return steps.reduce<AgentMessage[]>((messages, step) => foldStep(messages, step, prefix, claude), []);
}

function foldStep(messages: AgentMessage[], step: Step, prefix: string, claude: boolean): AgentMessage[] {
  if (step.kind !== "taken-back") return foldEntry(messages, step, prefix, claude);
  const last = messages.at(-1), turnId = last?.kind === "text" && last.role === "user" ? last.steeredTurnId ?? last.id : last?.turnId;
  const line: RemoteWentBack = { id: prefix + step.seq, kind: "text", role: "system", wentBack: true, text: `${step.by ?? "The workspace’s owner"} went back to an earlier message.`,
    createdAt: last?.createdAt ?? 0, ...(turnId && { turnId }) };
  return [...messages, line];
}

/** By the same code as a Local chat's updates. There, a turn has the id of the message that opened it. */
function foldEntry(messages: AgentMessage[], entry: RemoteTranscriptEntry, prefix: string, claude: boolean): AgentMessage[] {
  const at = entry.recordedAt;
  const id = prefix + entry.seq;
  const opened = openedBy(messages, entry.turnId);
  if (entry.kind === "user") {
    const prompt: RemotePrompt = { id, turnId: entry.turnId, createdAt: at, kind: "text", role: "user", text: entry.text, ...workOverWords(entry.text), ...(opened && { steeredTurnId: opened }), ...(entry.sender && { sender: entry.sender }) };
    return [...messages, prompt];
  }
  const turnId = opened ?? entry.turnId;
  const row = { id, turnId, createdAt: at };
  if (entry.kind === "gap") {
    // A following unkeyed chunk must never coalesce with this removable row.
    const gap = { ...row, kind: "text", role: "agent", phase: "commentary", messageId: id, remoteGap: true,
      text: "Part of this turn wasn't recorded on the other computer." } as const;
    return [...messages, gap];
  }
  if (entry.kind === "done") return opened ? endTurn(messages, opened, entry, claude) : messages;
  if (entry.kind !== "text" && entry.kind !== "update") return messages;
  const update = entry.kind === "text" ? { sessionUpdate: "agent_message_chunk" as const, text: entry.text } : entry.update;
  const notice = remoteTurnNoticeText(entry.turnId, update);
  if (notice !== null) {
    const line: RemoteHostNotice = { ...row, kind: "text", role: "system", hostNotice: true, text: notice };
    return [...messages, line];
  }
  return applyUpdate(messages, { turnId, update: localUpdate(update, at) } as SessionNotification).map((message, index) => {
    if (message === messages[index]) return message;
    return index < messages.length ? { ...message, updatedAt: at } : { ...message, ...row };
  });
}

export function savedReplyPart(message: AgentMessage) {
  return message.kind === "tool" || message.kind === "thinking" ||
    (message.kind === "text" && message.role === "agent" && !!message.text.trim());
}

export function interruptionOf(reason: string, saved: boolean): RemoteInterruption {
  if (reason === "restart") return saved ? "restart-saved" : "restart";
  return reason === "recovered" ? "restart" : "unknown";
}

/** What the end says stands on the message that opened the turn, as Cloud keeps it. A step that Stop or a failure cut off has no other end. */
function endTurn(messages: AgentMessage[], opened: string, { stopReason, recordedAt, interruption }: Extract<RemoteTranscriptEntry, { kind: "done" }>, claude: boolean): AgentMessage[] {
  let remoteInterruption: RemoteInterruption | undefined;
  if (stopReason === "interrupted" && interruption) {
    const kept = messages.filter(message => message.turnId !== opened || !("remoteGap" in message));
    const saved = kept.length === messages.length && kept.some(message => message.turnId === opened && savedReplyPart(message));
    messages = kept;
    remoteInterruption = interruptionOf(interruption, saved);
  }
  const status = stopReason === "end_turn" ? "completed" : stopReason === "cancelled" || (claude && stopReason === "interrupted") ? "cancelled" : "failed";
  return messages.map(message => {
    if (message.kind === "text" && message.id === opened) return { ...message, turnSummary: {
      ...(remoteInterruption && { remoteInterruption }),
      agentId: null, ord: 0, summary: null, startedAt: message.createdAt, endedAt: recordedAt, stopReason: status === "failed" ? null : stopReason, status, files: [] } };
    if (status === "completed" || message.kind !== "tool" || message.turnId !== opened ||
        (message.status !== "pending" && message.status !== "in_progress")) return message;
    if (!claude || message.toolKind !== "execute" || status === "failed") return { ...message, status: "failed" };
    return { ...message, ...stoppedStep(message.title, message.toolKind) };
  });
}

/** The host shares a projected title, never the original command input. */
export function stoppedStep(title: string, kind?: string) {
  const command = kind === "execute" && title !== "Running shell command" &&
    title.startsWith("Running ") && title.slice("Running ".length);
  return { title, status: "completed" as const, ...(command && { rawInput: { command } }),
    rawOutput: { _zerosToolCompletion: "stopped", output: "" }, content: [] };
}

export const toolContent = (content: readonly z.infer<typeof RemoteToolContentSchema>[]) =>
  content.map(item => item.type === "text" ? { type: "content" as const, content: item } : item);

/** That computer's own message to its agent, shown as a row. Only the exact words: nothing else that was sent may be hidden. */
export function workOverWords(text: string): Pick<AgentTextMessage, "text" | "retryText" | "autoAction"> | null {
  const work = readAgentHandoverOver(text);
  return work && agentHandoverOver(work) === text ? { text: AGENT_HANDOVER_OVER_LABEL, retryText: text, autoAction: AGENT_HANDOVER_OVER_ACTION } : null;
}

function openedBy(messages: AgentMessage[], turnId: string): string | undefined {
  const prompt = messages.filter(message => message.kind === "text" && message.role === "user" && message.turnId === turnId).at(-1);
  return prompt?.kind === "text" ? prompt.steeredTurnId ?? prompt.id : undefined;
}

/** The plan that a tool shows for approval. Its computer sends it as the tool's text, under this name. */
function finishedPlan({ title, status, content }: Extract<RemoteAgentUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>): string | null {
  const [plan] = content ?? [];
  const shows = title === "ExitPlanMode" ? status !== "completed" && status !== "failed" : title === "Creating plan";
  return shows && plan?.type === "text" ? plan.text : null;
}

function localUpdate(update: RemoteAgentUpdate, at: number): unknown {
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const { text, ...rest } = update;
      return { ...rest, content: { type: "text", text } };
    }
    case "tool_call":
    case "tool_call_update": {
      const { todos, content, ...rest } = update;
      const [file, another] = rest.kind === "read" ? rest.locations ?? [] : [], plan = finishedPlan(update);
      return {
        ...rest, at, ...(plan !== null ? { rawInput: { plan } } : todos ? { rawInput: { todos } } : file && !another && { rawInput: { file_path: file.path } }),
        ...(content && plan === null && { content: toolContent(content) }),
      };
    }
    default: return update;
  }
}
