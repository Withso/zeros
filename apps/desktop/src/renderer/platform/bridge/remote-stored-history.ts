import type { AgentMessage, AgentUserTurnMessage } from "@zeros/protocol/agent-messages";
import { FILE_DOWNLOAD_MIME_TYPE, fileMediaType } from "@zeros/protocol/file-media";
import {
  answersHistoryPage, type RemoteChatHistory, type RemoteChatHistoryChanges, type RemoteHistoryEvent, type RemoteHistoryPage, type RemoteHistoryParams,
  type RemoteHistoryRow,
} from "@zeros/protocol/remote-history";
import { remoteScopedId } from "@zeros/protocol/remote-host";
import { messageSender, withFiles, type RemoteMessageFiles } from "./remote-message-files";
import type { PanelHost } from "./remote-panel-requests";
import { chatPrefix, interruptionOf, savedReplyPart, stoppedStep, toolContent } from "./remote-transcripts";
import { RemoteRefusedError } from "./remote-unavailable";

const PAGE = 200;
/** Answers read for one change before the newest page is read instead. */
const CHANGE_PAGES = 8;
const MAX_CHATS = 16;
const MAX_ROWS = 5_000;

type Row = { ord: number; message: AgentMessage };
export type RemoteChatWindow = { messages: AgentMessage[]; opening?: AgentUserTurnMessage };

interface Chat {
  rows: Row[];
  /** The same until something in it changes. */
  window: RemoteChatWindow;
  /** What the rows are current to. Undefined before the first page. */
  cursor?: string;
  /** Where the host last said the chat is, since the last read began. */
  told?: string;
  reading?: Promise<void>;
  check?: boolean;
  /** The messages that name files and weren't looked at since the last change, by the operation that sent them. */
  bare: string[];
  dressing?: Promise<void>;
}

/** This host's chats are read as it stored them, not put together from its events. */
export const storesHistory = (host: PanelHost) => host.supports("chats.history", 1);

/**
 * The newest messages of the chats this window has open on hosts that serve
 * them as stored. A host tells one connection which of its chats changed, and
 * answers with what changed since the last cursor or that the window must
 * start over. A new connection starts over too.
 */
export class RemoteStoredHistory {
  private readonly chats = new Map<string, Chat>();

  constructor(private readonly deps: {
    /** The window has the host's stream, so it would hear of a change. */
    follows: (hostId: string) => boolean;
    files: Pick<RemoteMessageFiles, "of">;
  }) {}

  async latest(host: PanelHost, chatId: string): Promise<RemoteChatWindow> {
    const { hostId } = host.target, key = remoteScopedId(host.target, chatId), known = this.chats.get(key);
    const current = known && (known.reading || known.rows.length <= MAX_ROWS || !moved(known));
    const chat: Chat = current ? known : { rows: [], window: { messages: [] }, bare: [] };
    this.chats.delete(key);
    // Set again last, so the chat asked for longest ago is the first let go.
    if (current || this.deps.follows(hostId)) this.chats.set(key, chat);
    for (const oldest of this.chats.keys()) if (this.chats.size > MAX_CHATS) this.chats.delete(oldest);
    // Again only when it changed once more meanwhile. The host's next notice brings the rest.
    for (let attempt = 0; (chat.reading || moved(chat)) && attempt < 3; attempt += 1) {
      chat.reading ??= read(host, chatId, chat).catch(error => {
        if (this.chats.get(key) === chat) this.chats.delete(key);
        throw error;
      }).finally(() => { chat.reading = undefined; });
      await chat.reading;
    }
    // What another reader asks for already can be from before the newest message.
    for (let asked = false; chat.bare.length && !asked;) {
      asked = !chat.dressing;
      await (chat.dressing ??= this.dress(host, chat).finally(() => { chat.dressing = undefined; }));
    }
    return chat.window;
  }

  /** Without an answer the new ones are shown by name, and asked for again. */
  private async dress(host: PanelHost, chat: Chat): Promise<void> {
    const files = await this.deps.files.of(host, chat.bare).catch(() => null);
    if (!files) return;
    const dressed = <M extends AgentMessage>(message: M) => withFiles(message, files.get(messageSender(message) ?? ""));
    chat.bare = chat.bare.filter(id => !files.has(id));
    chat.rows = chat.rows.map(row => ({ ...row, message: dressed(row.message) }));
    const { messages, opening } = chat.window;
    chat.window = { messages: messages.map(dressed), ...(opening && { opening: dressed(opening) }) };
  }

  /** A hidden read may already have consumed the sole notice. Verify the cursor after selection. */
  reveal(hostId: string, before: ReadonlySet<string>, after?: ReadonlySet<string>): void {
    for (const [key, chat] of this.chats) {
      if (key.startsWith(chatPrefix(hostId)) && !before.has(key) && (!after || after.has(key))) chat.check = true;
    }
  }

  holds(hostId: string, { workspaceId, chatId }: Pick<RemoteHistoryEvent, "workspaceId" | "chatId">): boolean {
    return this.chats.has(remoteScopedId({ hostId, workspaceId }, chatId));
  }

  /** What it last read of a chat, without asking. */
  held(chatKey: string): AgentMessage[] | null {
    const chat = this.chats.get(chatKey);
    return chat?.cursor !== undefined && chat.window.messages.length ? chat.window.messages : null;
  }

  /** False when the window already has what it tells of. */
  receive(hostId: string, { workspaceId, chatId, cursor }: RemoteHistoryEvent): boolean {
    const chat = this.chats.get(remoteScopedId({ hostId, workspaceId }, chatId));
    if (!chat) return true;
    chat.told = cursor;
    return moved(chat);
  }

  forgetChat(chatKey: string): void { this.chats.delete(chatKey); }

  forget(hostId?: string, workspaceId?: string): void {
    const prefix = chatPrefix(hostId, workspaceId);
    for (const key of this.chats.keys()) if (key.startsWith(prefix)) this.chats.delete(key);
  }
}

const moved = ({ cursor, told, check }: Chat) => check || cursor === undefined || (told !== undefined && told !== cursor);

async function page(host: PanelHost, request: RemoteHistoryParams): Promise<RemoteChatHistory> {
  const answer = await host.read<RemoteChatHistory>("chats.history", request);
  if (!answersHistoryPage(request, answer)) throw new RemoteRefusedError("invalid-response");
  return answer;
}

async function read(host: PanelHost, chatId: string, chat: Chat): Promise<void> {
  chat.check = false;
  for (let pages = 0; chat.cursor !== undefined && pages < CHANGE_PAGES; pages += 1) {
    chat.told = undefined;
    const answer = await host.read<RemoteChatHistoryChanges>("chats.historyChanges", { chatId, since: chat.cursor });
    if (answer.chatId !== chatId) throw new RemoteRefusedError("invalid-response");
    if ("reset" in answer) break;
    change(chat, answer.rows);
    chat.cursor = answer.cursor;
    if (!answer.more) return;
  }
  chat.told = undefined;
  const { rows, turnOpening, cursor } = await page(host, { chatId, limit: PAGE }) as RemoteHistoryPage;
  chat.rows = rows.map(stored);
  show(chat, turnOpening && messageOf(turnOpening));
  chat.cursor = cursor;
}

/** A change before the window's first row is of no use here: that row is read again with its page. */
function change(chat: Chat, changed: readonly RemoteHistoryRow[]): void {
  const rows = new Map(chat.rows.map(row => [row.message.id, row]));
  const first = chat.rows[0]?.ord ?? 0;
  let { opening } = chat.window, same = true;
  for (const row of changed) {
    if (row.msgId === opening?.id) opening = messageOf(row) as AgentUserTurnMessage;
    else if (row.ord >= first) rows.set(row.msgId, stored(row));
    else continue;
    same = false;
  }
  if (same) return;
  chat.rows = [...rows.values()].sort((a, b) => a.ord - b.ord);
  show(chat, opening);
}

function show(chat: Chat, opening?: AgentMessage): void {
  const messages = chat.rows.map(row => row.message);
  if (opening) {
    const [prompt, ...rest] = withInterruptions([opening, ...messages]);
    chat.window = { messages: rest, opening: prompt as AgentUserTurnMessage };
  } else chat.window = { messages: withInterruptions(messages) };
  chat.bare = [...(opening ? [opening] : []), ...messages].flatMap(message => messageSender(message) ?? []);
}

/** Whole, unless the chat begins before it is: the window takes a short page for the end. */
export async function olderStoredMessages(host: PanelHost, chatId: string, beforeMsgId: string, limit: number): Promise<AgentMessage[]> {
  const messages: AgentMessage[] = [];
  for (let before = beforeMsgId; messages.length < limit;) {
    const older = await page(host, { chatId, limit: Math.min(limit - messages.length, PAGE), beforeMsgId: before });
    if ("reset" in older) throw new RemoteRefusedError("stale-cursor");
    messages.unshift(...older.rows.map(messageOf));
    if (!older.hasOlder) break;
    before = older.rows[0]!.msgId;
  }
  return withInterruptions(messages);
}

/** Only the opening prompt carries the Mac's reason. Its saved replies use the
 * prompt's message id, even while the live events have a different turn id. */
function withInterruptions(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some(row => "interruption" in row)) return messages;
  const saved = new Set(messages.filter(savedReplyPart).map(row => row.turnId));
  return messages.map(row => {
    if (row.kind !== "text" || row.role !== "user" || !("interruption" in row) || typeof row.interruption !== "string") return row;
    const { interruption, ...prompt } = row;
    return { ...prompt, turnSummary: {
      remoteInterruption: interruptionOf(interruption, saved.has(row.id)), agentId: null, ord: 0, summary: null,
      startedAt: row.createdAt, endedAt: null, stopReason: null, status: "failed", files: [],
    } };
  });
}

const stored = (row: RemoteHistoryRow): Row => ({ ord: row.ord, message: messageOf(row) });

/** As this app would have stored it itself. */
function messageOf({ msgId: id, createdAt, message }: RemoteHistoryRow): AgentMessage {
  const row = { id, createdAt };
  switch (message.kind) {
    case "text": {
      const { sender, attachments, ...rest } = message;
      return {
        ...rest, ...row, ...(sender && { fromDevice: true }),
        ...(attachments && { attachments: attachments.map(file => ({ ...file, mimeType: fileMediaType(file.name)?.mimeType ?? FILE_DOWNLOAD_MIME_TYPE })) }),
      };
    }
    case "tool": {
      const { todos, questionStamp, content, toolKind, ...rest } = message;
      if (toolKind === "execute" && rest.status === "completed" && rest.title === "Stopped" &&
          content?.length === 1 && content[0]?.type === "text" && content[0].text.startsWith("Running ")) {
        return { ...rest, ...row, toolKind, ...stoppedStep(content[0].text, toolKind) };
      }
      return {
        ...rest, ...row, toolKind, ...(content && { content: toolContent(content) }),
        ...(todos && { rawInput: { todos } }), ...(questionStamp && { rawOutput: { zerosQuestion: questionStamp } }),
      };
    }
    case "omitted": {
      const { turnId, parentToolId, steeredTurnId } = message, of = { ...(turnId && { turnId }), ...(parentToolId && { parentToolId }) };
      if (!message.userTurn) return { ...row, ...of, kind: "text", role: "agent", phase: "commentary", text: "This part can't be shown from the other computer." };
      // Without its text, this is how a prompt that can't be read is stored.
      return { ...row, ...of, kind: "unknown", rawPayload: { id, kind: "text", role: "user", steeredTurnId }, userTurn: steeredTurnId ? { steeredTurnId } : {} };
    }
    default: return { ...message, ...row };
  }
}
