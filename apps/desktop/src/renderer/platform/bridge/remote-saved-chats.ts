import { z } from "zod";
import type { AgentMessage } from "@zeros/protocol/agent-messages";

const PageSchema = z.object({
  messages: z.array(z.object({ id: z.string().min(1), role: z.enum(["user", "agent", "notice"]), text: z.string() }).strict()).max(100),
  before: z.string().nullable(), method: z.literal("history"), shown: z.array(z.object({ msgId: z.string().min(1), createdAt: z.number() }).strict()),
}).strict();
export type RemoteSavedPage = z.infer<typeof PageSchema>;

const MESSAGES = 100;
const MESSAGE_LENGTH = 32_000;
/** Below what one file holds, once it is encrypted. */
const PAGE_BYTES = 500_000;
const SAVE_GAP_MS = 2_000;

/** The newest messages that fit. Only what was said: a tool's work is read again from the host. */
export function savedPage(messages: readonly AgentMessage[]): RemoteSavedPage {
  const kept: RemoteSavedPage["messages"] = [], shown: RemoteSavedPage["shown"] = [];
  const size = new TextEncoder();
  let bytes = 0, all = true, missingPrompt = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    // A missing prompt would merge the following reply into the preceding one.
    if ((message.kind === "text" && message.role === "user" && !message.text && !message.queued) ||
        (message.kind === "unknown" && message.userTurn)) missingPrompt = true;
    if (message.kind !== "text" || message.queued || !message.text) continue;
    const text = message.text.length > MESSAGE_LENGTH ? `${message.text.slice(0, MESSAGE_LENGTH).replace(/[\uD800-\uDBFF]$/, "")}…` : message.text;
    // Old readers use shown for identity and ignore the page-local id. Its
    // suffix keeps a prompt's interruption without changing the strict page shape.
    const summary = message.turnSummary;
    const code = !missingPrompt && message.role === "user" && summary && "remoteInterruption" in summary ? summary.remoteInterruption : null;
    if (message.role === "user" && !message.steeredTurnId) missingPrompt = false;
    const suffix = message.steeredTurnId ? ".steer" : code === "unknown" || code === "restart" || code === "restart-saved" ? "." + code : "";
    const said = { id: suffix, role: message.role === "user" ? "user" as const : "agent" as const, text };
    const row = { msgId: message.id, createdAt: Math.max(0, Math.floor(message.createdAt)) };
    bytes += size.encode(JSON.stringify([said, row])).byteLength + 16;
    if (kept.length === MESSAGES || bytes > PAGE_BYTES) {
      all = false;
      break;
    }
    kept.unshift(said);
    shown.unshift(row);
  }
  return { method: "history", messages: kept.map((said, index) => ({ ...said, id: `${index}${said.id}` })), shown, before: all ? null : "0" };
}

export function savedMessages(value: unknown): AgentMessage[] | null {
  const page = PageSchema.safeParse(value);
  if (!page.success || page.data.shown.length !== page.data.messages.length) return null;
  let opening: string | undefined;
  return page.data.messages.map(({ id: local, role, text }, index) => {
    const { msgId: id, createdAt } = page.data.shown[index]!;
    const code = role === "user" && local.startsWith(index + ".") ? local.slice(String(index).length + 1) : "";
    if (code === "steer" && opening) return { id, kind: "text", role: "user", text, createdAt, steeredTurnId: opening };
    if (role === "user") opening = id;
    if (code === "unknown" || code === "restart" || code === "restart-saved") {
      return { id, kind: "text", role: "user", text, createdAt, turnSummary: {
        remoteInterruption: code, agentId: null, ord: 0, summary: null, startedAt: createdAt,
        endedAt: null, stopReason: null, status: "failed", files: [],
      } };
    }
    return { id, kind: "text", role: role === "user" ? "user" : "agent", text, createdAt };
  });
}

interface Saving {
  /** What was saved last, and what is saved next. */
  last?: readonly AgentMessage[];
  next?: readonly AgentMessage[];
  busy?: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

/** Hands what this window read of a chat to this device's saved copy: the newest state, no more than one at a time and not on every update of a turn. */
export class RemoteSavedChats {
  private readonly chats = new Map<string, Saving>();

  constructor(private readonly save: (chatKey: string, page: RemoteSavedPage) => Promise<boolean>) {}

  keep(chatKey: string, messages: readonly AgentMessage[]): void {
    const chat = this.chats.get(chatKey) ?? {};
    this.chats.set(chatKey, chat);
    chat.next = messages;
    if (!chat.busy && !chat.timer) void this.run(chatKey, chat);
  }

  /** What was read before no longer counts. */
  forget(prefix = ""): void {
    for (const [key, chat] of this.chats) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(chat.timer);
      chat.next = undefined;
      this.chats.delete(key);
    }
  }

  private async run(chatKey: string, chat: Saving): Promise<void> {
    const { next } = chat;
    chat.next = undefined;
    if (!next || next === chat.last) return;
    chat.busy = true;
    const saved = await this.save(chatKey, savedPage(next)).catch(() => false);
    chat.busy = false;
    chat.last = saved ? next : undefined;
    if (this.chats.get(chatKey) !== chat) return;
    chat.timer = setTimeout(() => {
      chat.timer = undefined;
      void this.run(chatKey, chat);
    }, SAVE_GAP_MS);
  }
}
