import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";

/** How often agents have handed work on since a person wrote, and when that person did. Each message between agents
 * carries it, and Zeros' notes do too: a note starts a turn as well. */
interface HandOns { count: number; personAt: number }

const HOUR_MS = 60 * 60_000, PER_HOUR = 300;
/** Useless rounds take seconds and honest work takes minutes, so the time that has passed allows more. */
const allowed = (minutes: number) => Math.min(500, 20 + minutes);
const times = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const within = (minutes: number) => minutes ? `in ${times(minutes, "minute")}` : "within a minute";

/** Ends rounds between agents that no person is part of. It lives with the engine: whoever starts Zeros again is there. */
export class LocalHandOns {
  private readonly chats = new Map<string, HandOns>();
  /** When agents on this computer sent their messages, within the last hour. */
  private sent: number[] = [];

  /** A person wrote in this chat, also during a turn. */
  person(chatId: string): void {
    this.chats.set(chatId, { count: 0, personAt: Date.now() });
  }

  private of(chatId: string): HandOns {
    if (!this.chats.has(chatId)) this.person(chatId);
    return this.chats.get(chatId)!;
  }

  /** Refuses a message that this chat's agent would send now. */
  assert(senderChatId: string): void {
    const { count, personAt } = this.of(senderChatId), now = Date.now(), minutes = Math.floor((now - personAt) / 60_000);
    if (count + 1 > allowed(minutes)) {
      throw new LocalOrchestrationError("UNAVAILABLE", `Zeros stopped this message: agents have handed work on ${times(count, "time")} ${within(minutes)} without a person. ` +
        "Say what is open and end your turn. It goes on when the person writes.");
    }
    this.sent = this.sent.filter((at) => at > now - HOUR_MS);
    if (this.sent.length >= PER_HOUR) {
      throw new LocalOrchestrationError("UNAVAILABLE", `Zeros stopped this message: agents on this computer have sent ${PER_HOUR} messages within an hour. ` +
        `Say what is open and end your turn. The next one can go out in ${times(Math.ceil((this.sent[0]! + HOUR_MS - now) / 60_000), "minute")}.`);
    }
  }

  /**
   * Work goes from one chat to another. Between two numbers the one with the later person counts: what an agent still sends
   * for the round before must not undo what a person has just written. Of the same person's, a turn that work joins keeps the
   * higher one.
   */
  pass(fromChatId: string, toChatId: string, joins: boolean): void {
    const from = this.of(fromChatId), own = this.chats.get(toChatId), next = { count: from.count + 1, personAt: from.personAt };
    if (own && own.personAt > next.personAt) this.chats.set(toChatId, { count: own.count + 1, personAt: own.personAt });
    else if (!own || !joins || own.personAt < next.personAt || next.count > own.count) this.chats.set(toChatId, next);
  }

  /** The same for an agent's message, which also counts for the hour. */
  send(fromChatId: string, toChatId: string, joins: boolean): void {
    this.sent.push(Date.now());
    this.pass(fromChatId, toChatId, joins);
  }
}
