import { agentHandoverOver } from "@zeros/protocol/agent-handover-result";
import { HANDOUT_LIMITS } from "../../../shared/agent-handout";
import { roundsPast, tooManyAnHour } from "../agents/handed-over";
import type { HostHandouts, WaitingChat } from "./handouts";
import type { HostHandovers } from "./handovers";
import type { FollowedWork, HostSentWork } from "./sent-work";

const LOOK_MS = 60_000, SWITCH_MS = 5 * 60_000;
/** There and back count as two. Agents of two places may go on for so many rounds without a person. */
export const RESULT_ROUNDS = 50;

/** One chat here and the person for whom its agent sent work. */
export interface AskingChat { chatId: string; workspaceId: string; accountId: string }
export interface WorkOverDeps {
  sent: HostSentWork;
  handouts: HostHandouts;
  handovers: Pick<HostHandovers, "back" | "counts">;
  now(): number;
  newId(): string;
  /** `later`: something runs or waits in that chat, or this host can't tell now who may do what. `never`: this person can't go on there any more.
   * With the message whose turn sent the work also when that came from elsewhere, and nothing from there may start here now. */
  ready(chat: AskingChat & { sentIn?: string }): "now" | "later" | "never";
  /** Starts the chat's next turn with this message, as its person would. `record` is saved together with it, or neither is, and throws if it can't go on any more.
   * False: its agent can't work here now, and the person has to see to that first. */
  start(chat: AskingChat, text: string, operationId: string, record: () => void): Promise<boolean>;
  /** What came of the turns that these messages began may stand differently now. */
  changed(operationIds: readonly string[]): void;
}

/**
 * Tells a chat here that work which its agent sent elsewhere is over, once and only if that agent hasn't heard so. The person's open
 * apps say it, asked once a minute while anything is open. All that is over by the time the chat rests comes as one message.
 */
export class HostWorkOver {
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  private asking: NodeJS.Immediate | undefined;
  private readonly telling = new Set<string>();
  /** What each person's apps last said of the switch that lets results start anything. */
  private readonly switched = new Map<string, { on: boolean; at: number }>();

  constructor(private readonly deps: WorkOverDeps) {}

  /** This host serves again. What its chats wait for is asked as soon as an app opens. */
  start(): void { this.arm(); this.askPeople(); }
  close(): void { this.closed = true; clearTimeout(this.timer); this.timer = undefined; }

  /** One of this person's apps is open: what ended meanwhile, and what couldn't be told. */
  async opened(accountId: string): Promise<void> {
    await this.look(accountId);
    await this.tell(this.deps.sent.followed(["over"]).filter(row => row.accountId === accountId));
  }

  /** A turn of this chat is over. */
  async rests(chatId: string): Promise<void> {
    this.arm();
    await this.tell(this.deps.sent.followed(["over"], chatId));
  }

  /** The chat's agent heard that itself. */
  heard(chatId: string, handoverIds: readonly string[]): void {
    this.end(this.deps.sent.followed(["open", "over", "held"], chatId).filter(row => handoverIds.includes(row.handoverId)));
  }

  /** A person stopped this chat, or its agent's sender did: with `sentIn` only what these turns sent. Nothing of it starts anything any more. */
  stopped(chatId: string, sentIn?: readonly string[]): void {
    this.end(this.deps.sent.followed(["open", "over", "held"], chatId).filter(row => !sentIn || sentIn.includes(row.sentIn)));
  }

  /** This result left the queue before the chat's agent had it. What else it told of than the work of these turns is told anew. */
  untold(chatId: string, operationId: string, sentIn: readonly string[]): void {
    if (this.deps.sent.untold(operationId, sentIn)) void this.rests(chatId).catch(() => {});
  }

  /** A person wrote in this chat, so its agents may go on by themselves again. */
  wrote(chatId: string): void { this.deps.sent.release(chatId); this.askPeople(); }

  /** Asks people in their apps whether their agents may go on, wherever these went on too often and something waits. Made anew from
   * what waits each time, and only once the change at hand is saved. */
  private askPeople(): void {
    this.asking ??= setImmediate(() => {
      this.asking = undefined;
      try { if (!this.closed) this.deps.handouts.goOn(this.tooOften(), (chat, yes) => this.said(chat, yes)); }
      catch { /* The next minute asks again. */ }
    });
  }
  private tooOften(): WaitingChat[] {
    const { sent, handovers } = this.deps, chats = new Map<string, FollowedWork[]>();
    for (const row of sent.followed(["held"])) if (!this.off(row.accountId)) chats.set(keyOf(row), [...chats.get(keyOf(row)) ?? [], row]);
    return [...chats.values()].flatMap(rows => {
      const { chatId, workspaceId, accountId } = rows[0]!, { handOns } = handovers.back(chatId, accountId, rows.map(row => row.round));
      // Held for another reason, it waits until the person writes there.
      return handOns > 2 * RESULT_ROUNDS ? [{ chatId, workspaceId, accountId, times: Math.floor((handOns - 1) / 2) }] : [];
    });
  }
  /** The person's word on it, which counts once: from the next app nothing waits for it any more. Yes is as if they had written there, and
   * after no nothing that waits comes back to this chat. */
  private said({ chatId, accountId }: AskingChat, yes: boolean): boolean {
    const { sent, handovers, now, changed } = this.deps, theirs = (states: Parameters<typeof sent.followed>[0]) => sent.followed(states, chatId).filter(row => row.accountId === accountId);
    const held = theirs(["held"]);
    if (!held.length) return false;
    if (!yes) this.end(theirs(["open", "over", "held"]));
    else {
      // In this order: should this host stop in between, it asks again.
      sent.release(chatId, accountId);
      handovers.counts(chatId, accountId, now());
      changed(held.map(row => row.sentIn));
      void this.tell(theirs(["over"]));
    }
    this.askPeople();
    return true;
  }

  /** Whether Zeros has switched off that results start anything for this person. */
  off(accountId: string): boolean { return this.switched.get(accountId)?.on === false; }

  /** Whether this person's chats go on by themselves once work that they sent is over. */
  comes(accountId: string): boolean { return this.deps.handouts.hears(accountId) && !this.off(accountId); }

  /** Asked by itself only while something is open. */
  private arm(): void {
    if (this.timer || this.closed || !this.deps.sent.followed(["open", "over", "held"]).length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().catch(() => {}).finally(() => this.arm());
    }, LOOK_MS);
    this.timer.unref?.();
  }
  private async tick(): Promise<void> {
    const { sent, now, ready } = this.deps, open = sent.followed(["open", "over", "held"]);
    this.end(sent.stale(now()));
    this.end(open.filter(row => ready(row) === "never"));
    await Promise.all([...new Set(open.map(row => row.accountId))].map(accountId => this.look(accountId)));
    // Also what couldn't be told before: no turn may ever end in that chat again to try it once more.
    await this.tell(sent.followed(["over"]));
    this.askPeople();
  }

  /** What has ended since the last look. */
  private async look(accountId: string): Promise<void> {
    const { sent, handouts, now } = this.deps, open = sent.followed(["open"]).filter(row => row.accountId === accountId);
    // What waits for the person's word is asked only once that is on again.
    if (!open.length && this.off(accountId)) await this.ask(accountId, []);
    for (let from = 0; from < open.length && handouts.hears(accountId); from += HANDOUT_LIMITS.looks) {
      const said = await this.ask(accountId, open.slice(from, from + HANDOUT_LIMITS.looks));
      // Switched off, it stays open: once it's on again within the day, its chat is told.
      if (!said?.on || this.closed) break;
      for (const { handoverId, ended, endedAt } of said.ends) {
        const row = open.find(row => row.handoverId === handoverId);
        if (!row) continue;
        if (ended === null) sent.goesOn(handoverId, now());
        else if (ended === "nothing") this.end([row]);
        // Without a time it ended after the last word that it goes on, so within the day.
        else sent.ended(handoverId, ended, endedAt ?? now());
      }
    }
    this.end(sent.stale(now()));
  }
  private async ask(accountId: string, work: readonly FollowedWork[]) {
    const said = await this.deps.handouts.over(accountId, work.map(({ handoverId, there }) => ({ handoverId, ...there })));
    if (!said) return null;
    const was = this.off(accountId);
    this.switched.set(accountId, { on: said.on, at: this.deps.now() });
    // While it's off, nothing waits for a result.
    if (was === said.on) this.deps.changed(this.deps.sent.followed(["open", "over"]).filter(row => row.accountId === accountId).map(row => row.sentIn));
    this.askPeople();
    return said;
  }

  private async tell(rows: readonly FollowedWork[]): Promise<void> {
    const chats = new Map(rows.map(row => [keyOf(row), { chatId: row.chatId, workspaceId: row.workspaceId, accountId: row.accountId }]));
    for (const [key, chat] of chats) {
      // One at a time: what ends meanwhile comes with the next turn.
      if (this.telling.has(key)) continue;
      this.telling.add(key);
      try { await this.tellChat(chat); }
      catch { /* Nothing began, and it is still over: the next minute tries again. */ }
      finally { this.telling.delete(key); }
    }
  }
  private async tellChat(chat: AskingChat): Promise<void> {
    const { sent, handouts, handovers, now, ready } = this.deps, { chatId, accountId } = chat;
    const over = () => {
      const rows = sent.followed(["over"], chatId).filter(row => row.accountId === accountId), never = rows.filter(row => ready(row) === "never");
      this.end(never);
      return rows.filter(row => !never.includes(row));
    };
    this.end(sent.stale(now()).filter(row => row.chatId === chatId));
    // The agent couldn't read any result without an app.
    if (this.closed || !over().length || !handouts.hears(accountId) || ready(chat) !== "now") return;
    const last = this.switched.get(accountId);
    if (!last || now() - last.at > SWITCH_MS ? !(await this.ask(accountId, []))?.on : !last.on) return;
    const rows = over();
    if (this.closed || !rows.length || ready(chat) !== "now") return;
    const round = handovers.back(chatId, accountId, rows.map(row => row.round)), count = round.handOns - 1;
    const hold = () => { for (const { handoverId } of rows) sent.hold(handoverId, now()); this.deps.changed(rows.map(row => row.sentIn)); this.askPeople(); };
    if (round.handOns > 2 * RESULT_ROUNDS) return hold();
    // Only too soon: it goes on once enough time has passed, as in Cloud.
    if (roundsPast(count, round.personAt, now()) || tooManyAnHour(sent.lastHour(now()), now())) return;
    const operationId = this.deps.newId(), ends = new Map(rows.map(row => [row.sessionId, { sessionId: row.sessionId, ended: row.ended! }]));
    const record = () => {
      // Asked once more in the moment it is saved: what took a while until here can have changed all of it.
      if (rows.some(row => ready(row) !== "now")) throw new Error("This chat can't go on now");
      sent.told(operationId, chat, rows.map(row => row.handoverId), round, now());
    };
    if (!await this.deps.start(chat, agentHandoverOver([...ends.values()]), operationId, record)) hold();
  }

  /** Nobody will be told of these. */
  private end(rows: readonly FollowedWork[]): void {
    const { sent, now, changed } = this.deps, ended = rows.filter(row => sent.close(row.handoverId, now()));
    if (ended.length) { changed(ended.map(row => row.sentIn)); this.askPeople(); }
  }
}
const keyOf = ({ chatId, accountId }: AskingChat) => `${chatId} ${accountId}`;
