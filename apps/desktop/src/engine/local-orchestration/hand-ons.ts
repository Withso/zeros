import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";
import { WORKSPACE_CHAIN_LIMITS, type WorkspaceStartedBy } from "@zeros/protocol/workspace-tools";
import { roundsPast, roundsSince, tooDeep, tooManyAnHour, tooManyRounds, withinTheHour, type HandedOverFailure } from "../agents/handed-over";
import { getLocalLink } from "../db/local-orchestration";

/** What each message between agents carries, and Zeros' notes too, since a note starts a turn as well: how often agents
 * have handed work on since a person wrote, when that was, and in which chat. `depth` stays with the chat itself: how far
 * below a chat of the person's it was made. */
interface HandOns { count: number; personAt: number; chainId: string; depth: number }

/** Refuses with what the agent hears. */
function refuse(failure: HandedOverFailure | null): void {
  if (failure) throw new LocalOrchestrationError(failure.code, failure.message, { retryable: failure.retryable });
}

/** Ends rounds between agents that no person is part of, and keeps what they start within bounds. It lives with the engine:
 * whoever starts Zeros again is there. */
export class LocalHandOns {
  private readonly chats = new Map<string, HandOns>();
  /** When agents on this computer sent their messages, within the last hour. */
  private sent: number[] = [];
  /** Turns on their way, by their chat, or by nothing while their workspace is made. */
  private readonly places = new Set<{ chainId: string; chatId?: string }>();

  /** `limit`: an agent was held back after `passed`, by the chain of the chat in which the person wrote. */
  constructor(private readonly works: (chatId: string) => boolean, private readonly limit?: (chatId: string, chainId: string, passed: string) => void) {}

  /** A person wrote in this chat, also during a turn. It's theirs from then on, whoever made it. */
  person(chatId: string): void {
    this.chats.set(chatId, { count: 0, personAt: Date.now(), chainId: chatId, depth: 0 });
  }

  /** The person let the agents of this chain go on. It counts like a message of theirs, and every chat stays whose it is. */
  goOn(chainId: string): void {
    const personAt = Date.now();
    for (const [chatId, chat] of this.chats) if (chat.chainId === chainId) this.chats.set(chatId, { ...chat, count: 0, personAt });
  }

  private of(chatId: string): HandOns {
    if (!this.chats.has(chatId)) this.chats.set(chatId, { count: 0, personAt: Date.now(), chainId: chatId, depth: this.madeAt(chatId) });
    return this.chats.get(chatId)!;
  }

  /** By the lasting record of who made it. A chat that a person made below another one has no request. Older ones can be deeper. */
  private madeAt(chatId: string): number {
    const link = getLocalLink(chatId);
    return link?.createdRequestId ? Math.min(this.depth(link.parentChatId) + 1, WORKSPACE_CHAIN_LIMITS.depth) : 0;
  }

  /** Asked about a destination before anything is sent there: it must stay unknown, or its first message would find a person's. */
  depth(chatId: string): number { return this.chats.get(chatId)?.depth ?? this.madeAt(chatId); }

  /** Null: the person writes in this chat themselves. Local Personal has no account to name. */
  startedBy(chatId: string): WorkspaceStartedBy | null {
    const chainId = this.chats.get(chatId)?.chainId ?? chatId;
    return chainId === chatId ? null : { accountId: null, name: null, chainId };
  }

  /** Refuses a new chat that this chat's agent would make. */
  assertDepth(chatId: string): void {
    refuse(tooDeep(this.of(chatId).depth));
  }

  /** Refuses the next message of this chat's agent, wherever it goes. */
  assertCount(senderChatId: string): Readonly<HandOns> {
    const chat = this.of(senderChatId), { count, personAt } = chat, now = Date.now();
    if (roundsPast(count, personAt, now)) this.held(senderChatId);
    refuse(tooManyRounds(count, personAt, now));
    this.sent = this.sent.filter(withinTheHour(now));
    refuse(tooManyAnHour(this.sent, now));
    return chat;
  }

  /** This chat's agent may not hand work on without a person, by the count here or by that of another place, whose clock can
   * differ. The person is asked once. */
  held(senderChatId: string): void {
    const { count, personAt, chainId } = this.of(senderChatId);
    this.limit?.(senderChatId, chainId, roundsSince(count, personAt, Date.now()));
  }

  /** A message to another computer went out. It counts here for the hour, and there for what works at once. */
  sendElsewhere(): void { this.sent.push(Date.now()); }

  /** Refuses a message that this chat's agent would send now, to a chat or for a new one. */
  assert(senderChatId: string, toChatId?: string): void {
    const { chainId } = this.assertCount(senderChatId);
    const places = [...this.places].filter((place) => place.chainId === chainId), starting = new Set(places.map((place) => place.chatId));
    const working = (chatId: string) => starting.has(chatId) || this.works(chatId);
    // What works already only hears more. The person's own chat always hears from its agents, and so does the chat that made
    // this one: eight whose lead waits for them could never answer it.
    if (toChatId && (toChatId === chainId || working(toChatId) || toChatId === getLocalLink(senderChatId)?.parentChatId)) return;
    const running = [...this.chats].filter(([chatId, chat]) => chat.chainId === chainId && chatId !== chainId && working(chatId)).length + places.filter((place) => !place.chatId).length;
    if (running >= WORKSPACE_CHAIN_LIMITS.running) {
      throw new LocalOrchestrationError("BUSY", `Zeros stopped this message: ${WORKSPACE_CHAIN_LIMITS.running} chats of this work are already working, the most at once. ` +
        "Do the work here, or wait until one has finished and send it again.", { retryable: true });
    }
  }

  /**
   * Work goes from one chat to another. Between two numbers the one with the later person counts: what an agent still sends
   * for the round before must not undo what a person has just written. Of the same person's, a turn that work joins keeps the
   * higher one.
   */
  pass(fromChatId: string, toChatId: string, joins: boolean): void {
    const { count, personAt, chainId } = this.of(fromChatId), known = this.chats.has(toChatId), own = this.of(toChatId);
    if (known && own.personAt > personAt) this.chats.set(toChatId, { ...own, count: own.count + 1 });
    else if (!known || !joins || own.personAt < personAt || count + 1 > own.count) this.chats.set(toChatId, { ...own, count: count + 1, personAt, chainId });
  }

  /** A result from another place starts a turn here. There and back are two. */
  back(chatId: string): void {
    const own = this.of(chatId);
    this.chats.set(chatId, { ...own, count: own.count + 2 });
  }

  /** The same for an agent's message, which also counts for the hour. */
  send(fromChatId: string, toChatId: string, joins: boolean): void {
    this.sent.push(Date.now());
    this.pass(fromChatId, toChatId, joins);
  }

  /** Counts as working until `begun` settles: a turn takes time to begin, and several may be asked for at once. */
  async hold<T>(fromChatId: string, chatId: string | undefined, begun: Promise<T>): Promise<T> {
    const place = { chainId: this.of(fromChatId).chainId, ...(chatId && { chatId }) };
    this.places.add(place);
    try { return await begun; } finally { this.places.delete(place); }
  }
}
