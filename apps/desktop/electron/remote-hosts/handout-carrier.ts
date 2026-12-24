import { HANDED_WORK_READS, HANDOUT_LIMITS, HANDOUT_READS, HandoutFrameSchema, handoutHandover, type HandoutAnswer, type HandoutAsk, type HandoutCard, type HandoutDraft, type HandoutPlaces, type HandoutPressed, type HandoutRead, type HandoutSent } from "../../shared/agent-handout";
import type { HandoverSent } from "../../shared/agent-handover";
import type { AgentHandoverControl, HandoverHosts } from "./agent-handover-control";

export interface HandoutCarrierDeps {
  control: Pick<AgentHandoverControl, "computers" | "deliver">;
  hosts: Pick<HandoverHosts, "list" | "read">;
  person(): { accountId: string } | null;
  /** Whether that computer asks apps to carry work: an older one doesn't. `follows`: also how that work stands, and to stop it. */
  offers(hostId: string): Promise<{ follows: boolean } | null>;
  /** Whose the person's computers are, by Zeros' own list and never by what a computer says: an organization's, or null for their
   * own. One that Zeros doesn't list is missing. */
  owners(): Promise<Owners | undefined>;
  cards: { show(card: HandoutCard): void; over(askId: string): void };
  now?(): number;
}
/** More than that at once from one computer goes unanswered: its agents have no use for it, and somebody may have broken in. */
const AT_ONCE = 16;
/** One answer from Zeros serves every question for a minute. Without an answer, or with one that lacks a computer, it is asked again
 * after ten seconds: a person may ask only so often, and a computer that asks without end must not use that up. */
const OWNERS_MS = 60_000, OWNERS_AGAIN_MS = 10_000;
type Owners = ReadonlyMap<string, string | null>;
type Open = { account: string; follows: boolean; asking: number; places?: Promise<HandoutPlaces>; cards: Map<string, { draft: HandoutDraft; pressed: boolean }> };

/**
 * Carries work between the person's computers for agents on one of them. It takes nothing on the sending computer's word: the
 * person, that computer's id and whose it is come from this app, a yes only from its own card, and it hands on exactly what
 * the card showed.
 */
export class HandoutCarrier {
  private readonly open = new Map<string, Open>();

  constructor(private readonly deps: HandoutCarrierDeps) {}

  /** A line to that computer is up. */
  async connected(hostId: string): Promise<void> {
    this.gone(hostId);
    const account = this.deps.person()?.accountId;
    const offers = account ? await this.deps.offers(hostId) : null;
    if (!account || !offers || this.deps.person()?.accountId !== account) return;
    const open: Open = { account, follows: offers.follows, asking: 0, cards: new Map() };
    this.open.set(hostId, open);
    await this.again(hostId);
  }

  /** What waits there, as when nothing could be shown for a while. */
  async again(hostId: string): Promise<void> {
    const open = this.open.get(hostId);
    if (!open) return;
    const reply = await this.ask(hostId, "handout.open", open.follows ? { follows: true } : {});
    if (this.open.get(hostId) !== open) return;
    if (!reply) return void this.gone(hostId);
    for (const ask of reply.asks) void this.take(hostId, open, ask);
  }

  gone(hostId: string): void {
    const open = this.open.get(hostId);
    this.open.delete(hostId);
    for (const askId of open?.cards.keys() ?? []) this.deps.cards.over(askId);
  }

  frame(hostId: string, raw: unknown): void {
    const frame = HandoutFrameSchema.safeParse(raw).data, open = this.open.get(hostId);
    if (!frame || !open || this.deps.person()?.accountId !== open.account) return;
    if ("ask" in frame) return void this.take(hostId, open, frame.ask);
    if (open.cards.delete(frame.over)) this.deps.cards.over(frame.over);
  }

  /** What the person pressed on the card. */
  async press(askId: string, yes: boolean): Promise<HandoutPressed> {
    const at = [...this.open].find(([, open]) => open.cards.has(askId));
    if (!at) return "over";
    const [hostId, open] = at, card = open.cards.get(askId)!;
    if (card.pressed) return "taken";
    card.pressed = true;
    // That computer looks once more whether the turn still runs, and lets only one app go.
    const reply = await this.ask(hostId, "handout.press", { askId, yes });
    if (!reply) {
      card.pressed = false;
      return "again";
    }
    if (open.cards.delete(askId)) this.deps.cards.over(askId);
    if (yes && reply.go && this.open.get(hostId) === open) void this.send(hostId, open, askId, card.draft, true);
    return yes && !reply.go ? "over" : "taken";
  }

  private async take(hostId: string, open: Open, ask: HandoutAsk): Promise<void> {
    if (ask.kind === "card") return this.card(hostId, open, ask);
    if (open.asking >= AT_ONCE) return;
    open.asking += 1;
    try {
      if (ask.kind === "send") return await this.send(hostId, open, ask.askId, ask.draft, false);
      if (ask.kind !== "places") {
        const answer = await this.about(hostId, open, ask);
        if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId: ask.askId, answer });
        return;
      }
      const places = await (open.places ??= this.places(hostId, open).finally(() => { open.places = undefined; }));
      if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId: ask.askId, answer: { places } });
    } finally { open.asking -= 1; }
  }

  private async card(hostId: string, open: Open, { askId, draft, leftMs }: Extract<HandoutAsk, { kind: "card" }>): Promise<void> {
    const computerId = goalOf(draft), { from, to, text } = draft;
    if (!computerId || open.cards.size >= HANDOUT_LIMITS.cards || !(await this.reach(hostId, open, computerId)).may(computerId)) return;
    const there = this.deps.hosts.list().find(row => row.hostId === computerId);
    if (!there?.online || this.open.get(hostId) !== open || open.cards.has(askId)) return;
    open.cards.set(askId, { draft, pressed: false });
    this.deps.cards.show({ askId, hostId, draft: { from, to, text }, computer: there.name, repository: to.kind === "chat" ? null : there.labels[to.projectId] ?? to.projectId, until: (this.deps.now ?? Date.now)() + leftMs });
  }

  private async send(hostId: string, open: Open, askId: string, draft: HandoutDraft, agreed: boolean): Promise<void> {
    const computerId = goalOf(draft), handover = handoutHandover(draft, open.account, hostId), { own, may } = await this.reach(hostId, open, computerId);
    let sent: HandoutSent;
    if (!computerId || !may(computerId) || !this.deps.hosts.list().some(row => row.hostId === computerId && row.online)) sent = { state: "elsewhere" };
    else if (!handover) sent = { state: "failed", message: "That work can't be handed over like this." };
    else sent = plain(await this.deps.control.deliver(handover, agreed, { own }).catch(() => ({ state: "unknown" as const })));
    if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId, answer: { sent } });
  }

  /** How that computer's own work stands on another one, or to stop it. The other one answers only for the sender that this app names. */
  private async about(hostId: string, open: Open, { computerId, handoverId, ...ask }: Extract<HandoutAsk, { kind: "state" | "stop" }>): Promise<HandoutAnswer> {
    const { may } = await this.reach(hostId, open, computerId);
    if (!may(computerId) || !this.deps.hosts.list().some(row => row.hostId === computerId && row.online)) return { away: true };
    const from = { handoverId, from: hostId }, [operation, params] = ask.kind === "stop" ? ["agent.handoverStop" as const, from] : ["agent.handoverState" as const, { ...from, known: ask.known, waitMs: ask.waitMs }];
    const reply = await this.deps.hosts.read(computerId, operation, { kind: "host", hostId: computerId }, params).catch(() => null);
    const said = reply?.ok ? HANDED_WORK_READS[operation].result.safeParse(reply.result).data : undefined;
    return said ?? { away: true };
  }

  /** Everything that this app reaches, but that computer itself. From an organization's computer only its other computers: not even the names of others. */
  private async places(hostId: string, open: Open): Promise<HandoutPlaces> {
    return (await this.deps.control.computers(await this.reach(hostId, open, null))).slice(0, 200);
  }

  /** Where that computer's work may go. Nowhere while Zeros doesn't say whose it is: it could leave an organization. */
  private async reach(hostId: string, open: Open, computerId: string | null): Promise<{ own: boolean; may(computerId: string): boolean }> {
    const owners = await this.owners(open.account, computerId === null ? [hostId] : [hostId, computerId]), owner = owners?.get(hostId);
    return { own: owner === null, may: to => to !== hostId && owner !== undefined && (owner === null || owners?.get(to) === owner) };
  }

  private zeros?: { account: string; at: number; owners: Promise<Owners | undefined> };
  private async owners(account: string, needed: readonly string[]): Promise<Owners | undefined> {
    const now = (this.deps.now ?? Date.now)(), held = this.zeros?.account === account ? this.zeros : undefined, age = held ? now - held.at : Infinity;
    if (held && age < OWNERS_MS) {
      const owners = await held.owners;
      if (age < OWNERS_AGAIN_MS || (owners && needed.every(hostId => owners.has(hostId)))) return owners;
      // Asked anew meanwhile for another question.
      if (this.zeros !== held) return this.zeros?.account === account ? this.zeros.owners : undefined;
    }
    this.zeros = { account, at: now, owners: this.deps.owners().catch(() => undefined) };
    return this.zeros.owners;
  }

  private async ask<R extends HandoutRead>(hostId: string, operation: R, params: Record<string, unknown>) {
    const reply = await this.deps.hosts.read(hostId, operation, { kind: "host", hostId }, params).catch(() => null);
    type Result = ReturnType<(typeof HANDOUT_READS)[R]["result"]["parse"]>;
    return reply?.ok ? HANDOUT_READS[operation].result.safeParse(reply.result).data as Result | undefined : undefined;
  }
}

const goalOf = ({ to }: HandoutDraft) => { const goal = to.kind === "chat" ? to.chat : to.at; return goal.at === "computer" ? goal.computerId : null; };
/** Without the names that this app has for that computer. */
function plain(sent: HandoverSent): HandoutSent {
  if (sent.state === "ask") return { state: "ask" };
  if (!("chatId" in sent)) return sent;
  const { state, workspaceId, chatId } = sent;
  return { state, workspaceId, chatId };
}
