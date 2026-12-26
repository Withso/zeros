import { randomUUID } from "node:crypto";
import { CLOUD, type HandoverChat } from "../../../shared/agent-handover";
import { HANDOUT_LIMITS, type HandoutAnswer, type HandoutAsk, type HandoutDraft, type HandoutEnd, type HandoutFrame, type HandoutPlaces, type HandoutSent, type HandoutStanding, type HandoutStop } from "../../../shared/agent-handout";

/** One connection of a person's app that can carry work. `goOn`: it also asks whether agents may go on, in the workspaces where its device may run them. */
export interface HandoutApp { accountId: string; follows?: boolean; ends?: boolean; goOn?(workspaceId: string): boolean; send(frame: HandoutFrame): void }
/** One chat here that waits for its person's word, after its agents have gone on `times` without it. */
export interface WaitingChat { chatId: string; workspaceId: string; accountId: string; times: number }
type SaysGoOn = (chat: WaitingChat, yes: boolean) => boolean;
/** What an agent hears of work that it sent. `outdated`: an older Zeros on the person's device can't say. */
export type HandoutNews<T> = { state: "told"; told: T | null } | Says<"no-app" | "not-there" | "outdated" | "unknown">;
type Says<S extends string> = S extends string ? { state: S } : never;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type HandoutOutcome =
  | Exclude<HandoutSent, { state: "ask" | "elsewhere" }>
  /** `no-app`: none is open. `silent`: none could say what it reaches. `unlisted`: Zeros doesn't list this computer for that person. `not-there`: none of them reaches that computer. `full`: too many questions wait already. */
  | Says<"no-app" | "silent" | "unlisted" | "not-there" | "full" | "declined" | "no-answer" | "ended" | "asks-again">;
type Known = HandoutApp & { reaches: ReadonlySet<string> };
type Card = { accountId: string; draft: HandoutDraft; until: number; press(app: Known, yes: boolean): boolean };

/**
 * What this host's agents ask of their person's open apps (agent-handout.ts). An app is a connection: when its line breaks, what
 * it was asked goes to the next one that reaches the same computer. Each piece of work has one number, so that the other
 * computer begins it once, whichever apps carry it.
 */
export class HostHandouts {
  private readonly apps = new Map<HandoutApp, Known>();
  private readonly cards = new Map<string, Card>();
  private readonly goOns = new Map<string, WaitingChat>();
  private goOnSaid: SaysGoOn = () => false;
  /** Questions to one app: `null` when its line broke. */
  private readonly asked = new Map<string, { app: Known; end(answer: HandoutAnswer | null): void }>();

  /** Pieces of work on their way or waiting for an answer, by person. */
  private readonly sending = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Asked again on the same line, it only says what waits: what this app carries goes on. */
  open(app: HandoutApp): HandoutAsk[] {
    if (!this.apps.has(app)) this.apps.set(app, { ...app, reaches: new Set() });
    return [...[...this.cards].filter(([, card]) => card.accountId === app.accountId && card.until > this.now())
      .map(([askId, { draft, until }]): HandoutAsk => ({ askId, kind: "card", draft, leftMs: Math.min(HANDOUT_LIMITS.cardMs, until - this.now()) })),
      ...[...this.goOns].flatMap(([askId, chat]) => asksHere(app, chat) ? [goOnAsk(askId, chat)] : [])];
  }

  gone(app: HandoutApp): void {
    const known = this.apps.get(app);
    this.apps.delete(app);
    for (const asked of [...this.asked.values()]) if (asked.app === known) asked.end(null);
  }

  answer(app: HandoutApp, askId: string, answer: HandoutAnswer): boolean {
    const asked = this.asked.get(askId);
    if (!asked || asked.app !== this.apps.get(app)) return false;
    asked.end(answer);
    return true;
  }

  /** Whether this chat's agent waits for its person's yes. */
  asks(chatId: string): boolean { return [...this.cards.values()].some(({ draft }) => draft.from.chatId === chatId); }

  press(app: HandoutApp, askId: string, yes: boolean): boolean {
    const known = this.apps.get(app), card = this.cards.get(askId), goOn = this.goOns.get(askId);
    if (known && goOn) return asksHere(app, goOn) && this.goOnSaid(goOn, yes) && yes;
    return !!known && !!card && card.accountId === app.accountId && card.press(known, yes);
  }

  /** All chats here that wait for their person's word now. The person's apps ask it in each of them, until it isn't among these any more. */
  goOn(chats: readonly WaitingChat[], said: SaysGoOn): void {
    const same = (one: WaitingChat) => (other: WaitingChat) => one.chatId === other.chatId && one.accountId === other.accountId;
    this.goOnSaid = said;
    for (const [askId, chat] of this.goOns) if (!chats.some(same(chat))) {
      this.goOns.delete(askId);
      this.settled(chat.accountId, askId);
    }
    for (const chat of chats) {
      const asked = [...this.goOns.values()].filter(({ accountId }) => accountId === chat.accountId);
      // The next one comes once one of these is settled.
      if (asked.some(same(chat)) || asked.length >= HANDOUT_LIMITS.goOns) continue;
      const askId = randomUUID();
      this.goOns.set(askId, chat);
      for (const app of this.of(chat.accountId)) if (asksHere(app, chat)) app.send({ type: "handout", ask: goOnAsk(askId, chat) });
    }
  }

  /** Every place that one of the person's open apps reaches. Null: no app is open. `silent`: none is known, and an app that is open
   * couldn't say, so there may be some. `unlisted`: nothing goes out from here for that person. */
  async places(accountId: string, signal?: AbortSignal): Promise<HandoutPlaces | null | "silent" | "unlisted"> {
    const apps = this.of(accountId);
    if (!apps.length) return null;
    const rest = new AbortController(), stop = signal ? AbortSignal.any([signal, rest.signal]) : rest.signal, from = this.now();
    let timer: NodeJS.Timeout | undefined;
    const lists = await Promise.all(apps.map(async app => {
      const answer = await this.ask(app, { kind: "places" }, HANDOUT_LIMITS.placesMs, stop);
      if (!answer || !("places" in answer)) return answer && "unlisted" in answer ? "unlisted" : null;
      app.reaches = new Set(answer.places.filter(row => row.online).map(row => row.computer));
      timer ??= setTimeout(() => rest.abort(), Math.max(0, HANDOUT_LIMITS.restMs - (this.now() - from)));
      return answer.places;
    }));
    clearTimeout(timer);
    const known = new Map<string, HandoutPlaces[number]>();
    for (const row of lists.flatMap(list => Array.isArray(list) ? list : [])) if (!known.get(row.computer)?.online) known.set(row.computer, row);
    return known.size ? [...known.values()] : lists.includes(null) ? "silent" : lists.includes("unlisted") ? "unlisted" : [];
  }

  /** `may`: the turn that asks still runs and may hand work on. Asked again right before the person's yes goes out. */
  async send(accountId: string, draft: HandoutDraft, may: () => boolean, signal?: AbortSignal): Promise<HandoutOutcome> {
    const open = this.sending.get(accountId) ?? 0;
    if (open >= HANDOUT_LIMITS.cards) return { state: "full" };
    this.sending.set(accountId, open + 1);
    try { return await this.carry(accountId, draft, may, signal); }
    finally { this.sending.set(accountId, this.sending.get(accountId)! - 1); }
  }

  private async carry(accountId: string, draft: HandoutDraft, may: () => boolean, signal?: AbortSignal): Promise<HandoutOutcome> {
    const { to } = draft, goal = to.kind === "chat" ? to.chat : to.at, computer = goal.at === "computer" ? goal.computerId : CLOUD;
    const tried = new Set<HandoutApp>();
    // One that got the work and never answered: it may have begun there.
    let lost = false;
    for (;;) {
      let app = this.reaching(accountId, computer, tried), places: Awaited<ReturnType<typeof this.places>> = [];
      if (!app) {
        places = await this.places(accountId, signal);
        if (places === null && !lost) return { state: "no-app" };
        app = this.reaching(accountId, computer, tried);
      }
      if (signal?.aborted || !may()) return { state: "ended" };
      if (!app) return { state: lost ? "unknown" : places === "silent" || places === "unlisted" ? places : "not-there" };
      tried.add(app);
      const reply = await this.ask(app, { kind: "send", draft }, HANDOUT_LIMITS.sendMs, signal);
      if (signal?.aborted) return { state: "ended" };
      // Its line broke, or it doesn't reach that computer after all. The next app sends the same number.
      if (!reply || !("sent" in reply)) { lost = true; continue; }
      if (reply.sent.state === "elsewhere") continue;
      return reply.sent.state === "ask" ? this.person(accountId, computer, draft, may, signal) : reply.sent as HandoutOutcome;
    }
  }

  /** How work stands that an agent here sent there. With `known` only once that is another state, or after `waitMs`. */
  state(accountId: string, computerId: string, handoverId: string, known: HandoutStanding["state"] | null, waitMs: number, signal?: AbortSignal): Promise<HandoutNews<HandoutStanding>> {
    return this.about(accountId, computerId, { kind: "state", computerId, handoverId, known, waitMs }, answer => "standing" in answer ? { told: answer.standing } : null, signal);
  }
  stop(accountId: string, computerId: string, handoverId: string, signal?: AbortSignal): Promise<HandoutNews<HandoutStop>> {
    return this.about(accountId, computerId, { kind: "stop", computerId, handoverId }, answer => "stop" in answer ? { told: answer.stop } : null, signal);
  }

  /** A chat in Cloud to which an agent here sent work: how it stands, and with `messages` its words after `after`. */
  read(accountId: string, at: { workspaceId: string; chatId: string }, { messages, after = null, known = null, waitMs = 0 }: { messages: boolean; after?: string | null; known?: HandoverChat["state"] | null; waitMs?: number }, signal?: AbortSignal): Promise<HandoutNews<HandoverChat>> {
    return this.about(accountId, CLOUD, { kind: "read", ...at, messages, after, known, waitMs }, answer => "chat" in answer ? { told: answer.chat } : null, signal);
  }

  /** What became of work for Cloud whose answer was lost: sent once more without a yes, which begins nothing there, Cloud says it by its number. */
  inCloud(accountId: string, draft: HandoutDraft, signal?: AbortSignal): Promise<HandoutNews<Extract<HandoutSent, { chatId: string } | { state: "ask" }>>> {
    return this.about(accountId, CLOUD, { kind: "send", draft }, answer => "sent" in answer && ("chatId" in answer.sent || answer.sent.state === "ask") ? { told: answer.sent } : null, signal);
  }

  /** Whether an app of this person is open that can say which work is over. Without one, a chat here couldn't read a result either. */
  hears(accountId: string): boolean { return this.of(accountId).some(app => app.ends); }

  /** Which of this work is over, as far as any open app can say it. `on`: false while Zeros has switched off that results start
   * anything. Null: nobody could say it. */
  async over(accountId: string, work: Extract<HandoutAsk, { kind: "over" }>["work"]): Promise<{ on: boolean; ends: HandoutEnd[] } | null> {
    const left = new Map(work.map(row => [row.handoverId, row])), ends: HandoutEnd[] = [];
    let heard = false;
    for (const app of this.of(accountId).filter(app => app.ends).reverse()) {
      if (heard && !left.size) break;
      const answer = await this.ask(app, { kind: "over", work: [...left.values()] }, HANDOUT_LIMITS.aboutMs);
      if (!answer || !("over" in answer)) continue;
      if (answer.results === false) return { on: false, ends: [] };
      heard = true;
      for (const end of answer.over) if (left.delete(end.handoverId)) ends.push(end);
    }
    return heard ? { on: true, ends } : null;
  }

  /** Any app that reaches that place can say it, so the next one does when a line breaks. */
  private async about<T>(accountId: string, computer: string, what: DistributiveOmit<Extract<HandoutAsk, { kind: "state" | "stop" | "read" | "send" }>, "askId">, of: (answer: HandoutAnswer) => { told: T | null } | null, signal?: AbortSignal): Promise<HandoutNews<T>> {
    const tried = new Set<HandoutApp>();
    for (let looked = false; ;) {
      const apps = this.of(accountId).filter(app => app.reaches.has(computer)), app = apps.filter(app => app.follows && !tried.has(app)).at(-1);
      if (app) {
        tried.add(app);
        const answer = await this.ask(app, what, HANDOUT_LIMITS.aboutMs, signal), told = answer && of(answer);
        if (told) return { state: "told", ...told };
        if (signal?.aborted) return { state: "unknown" };
        continue;
      }
      if (!looked) {
        looked = true;
        if (await this.places(accountId, signal) === null) return { state: "no-app" };
        continue;
      }
      return { state: tried.size ? "unknown" : apps.length ? "outdated" : "not-there" };
    }
  }

  /** The other computer asks the person: each app that reaches it shows a card, also one that opens only now. */
  private person(accountId: string, computer: string, draft: HandoutDraft, may: () => boolean, signal?: AbortSignal): Promise<HandoutOutcome> {
    const askId = randomUUID(), until = this.now() + HANDOUT_LIMITS.cardMs;
    return new Promise(resolve => {
      const over = (outcome: HandoutOutcome | Promise<HandoutOutcome>) => {
        this.cards.delete(askId); clearTimeout(timer); signal?.removeEventListener("abort", stop);
        this.settled(accountId, askId);
        resolve(outcome);
      };
      const stop = () => over({ state: "ended" });
      const timer = setTimeout(() => over({ state: "no-answer" }), HANDOUT_LIMITS.cardMs);
      timer.unref?.();
      signal?.addEventListener("abort", stop, { once: true });
      this.cards.set(askId, { accountId, draft, until, press: (app, yes) => {
        if (!yes) { over({ state: "declined" }); return false; }
        // A card can stay open for long: the turn, a Stop and the bounds count as they are now.
        if (!may()) { over({ state: "ended" }); return false; }
        // From here on the yes may be on its way, so a line that breaks leaves it open whether the work began.
        over(this.wait(app, askId, HANDOUT_LIMITS.sendMs).then(reply => !reply || !("sent" in reply) || reply.sent.state === "elsewhere" ? { state: "unknown" }
          : reply.sent.state === "ask" ? { state: "asks-again" } : reply.sent as HandoutOutcome));
        return true;
      } });
      for (const app of this.of(accountId)) if (app.reaches.has(computer)) app.send({ type: "handout", ask: { askId, kind: "card", draft, leftMs: HANDOUT_LIMITS.cardMs } });
    });
  }

  private settled(accountId: string, askId: string): void { for (const app of this.of(accountId)) app.send({ type: "handout", over: askId }); }
  private of(accountId: string): Known[] { return [...this.apps.values()].filter(app => app.accountId === accountId); }
  /** The one that connected last is the one that the person uses. */
  private reaching(accountId: string, computer: string, tried: ReadonlySet<HandoutApp>): Known | undefined {
    return this.of(accountId).filter(app => app.reaches.has(computer) && !tried.has(app)).at(-1);
  }

  private ask(app: Known, what: DistributiveOmit<HandoutAsk, "askId">, ms: number, signal?: AbortSignal) {
    const askId = randomUUID(), answer = this.wait(app, askId, ms, signal);
    app.send({ type: "handout", ask: { askId, ...what } });
    return answer;
  }

  private wait(app: Known, askId: string, ms: number, signal?: AbortSignal): Promise<HandoutAnswer | null> {
    return new Promise(resolve => {
      const end = (answer: HandoutAnswer | null) => {
        this.asked.delete(askId); clearTimeout(timer); signal?.removeEventListener("abort", stop);
        resolve(answer);
      };
      const stop = () => end(null), timer = setTimeout(stop, ms);
      timer.unref?.();
      signal?.addEventListener("abort", stop, { once: true });
      this.asked.set(askId, { app, end });
    });
  }
}
/** Only the person for whom these agents work, on a device that may run them there. */
const asksHere = (app: HandoutApp, { accountId, workspaceId }: WaitingChat) => app.accountId === accountId && app.goOn?.(workspaceId) === true;
const goOnAsk = (askId: string, { workspaceId, chatId, times }: WaitingChat): HandoutAsk => ({ askId, kind: "goOn", workspaceId, chatId, times });
