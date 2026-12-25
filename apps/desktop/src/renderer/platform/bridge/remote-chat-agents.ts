import type { RemoteChatAgent } from "@zeros/protocol/remote-chat-agent";
import type { RemoteChatEvent } from "./remote-transcripts";

/** While an agent works its context fills without a word about it. */
const WORKING_MS = 10_000;
/** Chats that aren't shown whose answer is kept for the next time. */
const KEPT = 64;

interface Chat {
  listeners: Set<() => void>;
  reading?: Promise<void>;
  again: boolean;
  next?: ReturnType<typeof setTimeout>;
}

/**
 * What the message box of a chat knows of its agent there: its commands, and how
 * full its context is. The computer says it only when asked, so it is asked
 * while somebody looks at the chat.
 */
export class RemoteChatAgents {
  private readonly chats = new Map<string, Chat>();
  private readonly known = new Map<string, RemoteChatAgent | null>();

  constructor(private readonly deps: {
    hostOf(chatKey: string): string;
    connected(hostId: string): boolean;
    /** Null from a computer that can't say it, or not to this person. */
    read(chatKey: string): Promise<RemoteChatAgent | null>;
  }) {}

  subscribe(chatKey: string, listener: () => void): () => void {
    let chat = this.chats.get(chatKey);
    if (!chat) {
      this.chats.set(chatKey, chat = { listeners: new Set(), again: false });
      void this.read(chatKey, chat);
    }
    const { listeners } = chat;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size || this.chats.get(chatKey) !== chat) return;
      clearTimeout(chat.next);
      this.chats.delete(chatKey);
      for (const key of [...this.known.keys()].filter(key => !this.chats.has(key)).slice(0, -KEPT)) this.known.delete(key);
    };
  }

  /** Undefined until it answered, null where it can't say. */
  view(chatKey: string): RemoteChatAgent | null | undefined { return this.known.get(chatKey); }

  event(chatKey: string, kind: RemoteChatEvent["kind"]): void {
    const chat = this.chats.get(chatKey);
    if (!chat) return;
    if (kind === "message" || kind === "done") void this.read(chatKey, chat);
    else chat.next ??= setTimeout(() => { chat.next = undefined; void this.read(chatKey, chat); }, WORKING_MS);
  }

  /** Its connection or what it allows changed. */
  changed(hostId: string): void {
    for (const [chatKey, chat] of this.chats) if (this.deps.hostOf(chatKey) === hostId) void this.read(chatKey, chat);
  }

  forget(hostId: string): void {
    for (const chatKey of [...this.known.keys()]) if (this.deps.hostOf(chatKey) === hostId) this.show(chatKey, undefined);
  }

  private read(chatKey: string, chat: Chat): Promise<void> {
    if (!this.deps.connected(this.deps.hostOf(chatKey))) return Promise.resolve();
    chat.again = true;
    return chat.reading ??= (async () => {
      while (chat.again && this.chats.get(chatKey) === chat) {
        chat.again = false;
        clearTimeout(chat.next);
        chat.next = undefined;
        const answer = await this.deps.read(chatKey).catch(() => undefined);
        if (this.chats.get(chatKey) !== chat || chat.again) continue;
        if (answer !== undefined) this.show(chatKey, answer);
      }
    })().finally(() => { chat.reading = undefined; });
  }

  private show(chatKey: string, answer: RemoteChatAgent | null | undefined): void {
    if (JSON.stringify(answer) === JSON.stringify(this.known.get(chatKey))) return;
    this.known.delete(chatKey);
    if (answer !== undefined) this.known.set(chatKey, answer);
    for (const listener of [...this.chats.get(chatKey)?.listeners ?? []]) listener();
  }
}
