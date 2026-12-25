import { HANDED_WORK_READS, HANDOUT_LIMITS, HANDOUT_READS, handoutChat, handoutComputer, HandoutFrameSchema, handoutHandover, type HandoutAnswer, type HandoutAsk, type ComputerHandoutCard, type HandoutDraft, type HandoutPlaces, type HandoutPressed, type HandoutRead, type HandoutSent } from "../../shared/agent-handout";
import { CLOUD, type HandoverSent } from "../../shared/agent-handover";
import type { AgentHandoverControl, Carried, HandoverHosts } from "./agent-handover-control";
import { HandoverRefused } from "./cloud-handovers";

export interface HandoutCarrierDeps {
  control: Pick<AgentHandoverControl, "computers" | "deliver" | "carriedCloud">;
  hosts: Pick<HandoverHosts, "list" | "read">;
  person(): { accountId: string } | null;
  /** Whether that computer asks apps to carry work: null for an older one, which doesn't, and undefined when it can't be read now. `follows`: also how that work stands, and to stop it.
   * `cloud`: its agents know Cloud as a place, and an older one couldn't even read a list with it. */
  offers(hostId: string): Promise<{ follows: boolean; cloud: boolean } | null | undefined>;
  /** Whose the person's computers are, by Zeros' own list and never by what a computer says: an organization's, or null for their
   * own. One that Zeros doesn't list is missing. */
  owners(): Promise<Owners | undefined>;
  cards: { show(card: ComputerHandoutCard): void; over(askId: string): void };
  log?(line: string): void;
  now?(): number;
}
/** More than that at once from one computer goes unanswered: its agents have no use for it, and somebody may have broken in. */
const AT_ONCE = 16;
/** One answer from Zeros serves every question for a minute. Without an answer, or with one that lacks a computer, it is asked again
 * after ten seconds: a person may ask only so often, and a computer that asks without end must not use that up. */
const OWNERS_MS = 60_000, OWNERS_AGAIN_MS = 10_000;
/** How long until a computer is told again that this app carries work. The last one repeats while its line stands. */
const AGAIN_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
type Owners = ReadonlyMap<string, string | null>;
type Listed = Extract<HandoutAnswer, { places: unknown } | { away: true } | { unlisted: true }>;
type Open = { account: string; follows: boolean; cloud: boolean; asking: number; places?: Promise<Listed>; unsaid?: string | undefined; cards: Map<string, { draft: HandoutDraft; pressed: boolean }> };

/**
 * Carries work from one of the person's computers to another or to Cloud, for the agents there. It takes nothing on the sending computer's word: the
 * person, that computer's id and whose it is come from this app, a yes only from its own card, and it hands on exactly what
 * the card showed.
 */
export class HandoutCarrier {
  private readonly open = new Map<string, Open>();
  private readonly lines = new Map<string, symbol>();

  constructor(private readonly deps: HandoutCarrierDeps) {}

  /** A line to that computer is up. One lost answer must not leave its agents without this app for as long as the line stands. */
  async connected(hostId: string): Promise<void> {
    this.gone(hostId);
    const line = Symbol(), stands = () => this.lines.get(hostId) === line;
    this.lines.set(hostId, line);
    for (let tries = 0, said = ""; ; tries++) {
      const why = await this.tell(hostId, stands);
      if (!why || !stands()) return;
      if (why !== said) this.log(hostId, `hears later that this app carries work: ${said = why}.`);
      await new Promise(resolve => { setTimeout(resolve, AGAIN_MS[Math.min(tries, AGAIN_MS.length - 1)]).unref?.(); });
      if (!stands()) return;
    }
  }

  /** Why that computer doesn't know of this app yet. Null: it does, or it is an older one. */
  private async tell(hostId: string, stands: () => boolean): Promise<string | null> {
    const account = this.deps.person()?.accountId;
    if (!account) return "nobody is signed in";
    const offers = await this.deps.offers(hostId).catch(() => undefined);
    if (offers === undefined || this.deps.person()?.accountId !== account) return "what it offers couldn't be read";
    if (!offers || !stands()) return null;
    const open: Open = { account, follows: offers.follows, cloud: offers.cloud, asking: 0, cards: new Map() };
    this.open.set(hostId, open);
    return await this.opened(hostId, open) ? null : "it didn't take it";
  }

  /** What waits there, as when nothing could be shown for a while. */
  async again(hostId: string): Promise<void> {
    const open = this.open.get(hostId);
    if (open && !await this.opened(hostId, open)) await this.connected(hostId);
  }
  private async opened(hostId: string, open: Open): Promise<boolean> {
    const reply = await this.ask(hostId, "handout.open", open.follows ? { follows: true } : {});
    if (this.open.get(hostId) !== open) return true;
    if (!reply) { this.close(hostId); return false; }
    for (const ask of reply.asks) void this.take(hostId, open, ask);
    return true;
  }

  private log(hostId: string, line: string): void { this.deps.log?.(`${hostId.slice(0, 8)} ${line}`); }

  gone(hostId: string): void { this.lines.delete(hostId); this.close(hostId); }
  private close(hostId: string): void {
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
        const answer = await (ask.kind === "read" ? this.chat(hostId, open, ask) : ask.computerId === CLOUD ? this.stopInCloud(hostId, open, ask.handoverId) : this.about(hostId, open, ask));
        if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId: ask.askId, answer });
        return;
      }
      const answer = await (open.places ??= this.places(hostId, open).finally(() => { open.places = undefined; }));
      if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId: ask.askId, answer });
    } finally { open.asking -= 1; }
  }

  private async card(hostId: string, open: Open, { askId, draft, leftMs }: Extract<HandoutAsk, { kind: "card" }>): Promise<void> {
    const computerId = goalOf(draft), { from, to, text } = draft, until = (this.deps.now ?? Date.now)() + leftMs;
    if (open.cards.size >= HANDOUT_LIMITS.cards) return;
    const reach = await this.reach(hostId, open, computerId);
    if (!reach.may(computerId)) return;
    const names = computerId === CLOUD ? await this.namesInCloud(hostId, open, draft, reach) : this.namesThere(computerId, to);
    if (!names || this.open.get(hostId) !== open || open.cards.has(askId) || open.cards.size >= HANDOUT_LIMITS.cards) return;
    open.cards.set(askId, { draft, pressed: false });
    this.deps.cards.show({ askId, hostId, draft: { from, to, text }, ...names, until });
  }
  private namesThere(computerId: string, to: HandoutDraft["to"]) {
    const there = this.deps.hosts.list().find(row => row.hostId === computerId);
    return there?.online ? { computer: there.name, repository: to.kind === "chat" ? null : there.labels[to.projectId] ?? to.projectId } : null;
  }
  /** Zeros' own words for the project and whose it is, by asking for the same work without a yes once more. It begins nothing. */
  private async namesInCloud(hostId: string, open: Open, draft: HandoutDraft, { own, cloud }: Carried) {
    const handover = handoutHandover(draft, open.account, hostId), asked = handover && await this.deps.control.deliver(handover, false, { own, cloud }).catch(() => null);
    if (asked?.state === "ask") return { computer: asked.computer, repository: asked.repository, ...(asked.owner !== undefined && { owner: asked.owner }) };
    // Without an answer the card says less, and what the person agrees to is decided by Zeros either way.
    return !asked || asked.state === "failed" ? { computer: "Cloud", repository: null } : null;
  }

  private async send(hostId: string, open: Open, askId: string, draft: HandoutDraft, agreed: boolean): Promise<void> {
    const computerId = goalOf(draft), handover = handoutHandover(draft, open.account, hostId), { own, may, cloud } = await this.reach(hostId, open, computerId);
    let sent: HandoutSent;
    if (!may(computerId) || (computerId !== CLOUD && !this.deps.hosts.list().some(row => row.hostId === computerId && row.online))) sent = { state: "elsewhere" };
    else if (!handover) sent = { state: "failed", message: "That work can't be handed over like this." };
    else sent = plain(await this.deps.control.deliver(handover, agreed, { own, ...(computerId === CLOUD && { cloud }) }).catch(() => ({ state: "unknown" as const })));
    if (this.open.get(hostId) === open) await this.ask(hostId, "handout.answer", { askId, answer: { sent } });
  }

  /** How that computer's own work stands on another one, or to stop it. The other one answers only for the sender that this app names. */
  private async about(hostId: string, open: Open, { computerId, handoverId, ...ask }: About): Promise<HandoutAnswer> {
    const { may } = await this.reach(hostId, open, computerId);
    if (!may(computerId) || !this.deps.hosts.list().some(row => row.hostId === computerId && row.online)) return { away: true };
    const from = { handoverId, from: hostId }, [operation, params] = ask.kind === "stop" ? ["agent.handoverStop" as const, from] : ["agent.handoverState" as const, { ...from, known: ask.known, waitMs: ask.waitMs }];
    const reply = await this.deps.hosts.read(computerId, operation, { kind: "host", hostId: computerId }, params).catch(() => null);
    const said = reply?.ok ? HANDED_WORK_READS[operation].result.safeParse(reply.result).data : undefined;
    return said ?? { away: true };
  }

  /** A stop in Cloud ends all that the chat does there for that agent, unless a person has written in it since. */
  private async stopInCloud(hostId: string, open: Open, handoverId: string): Promise<HandoutAnswer> {
    const at = await this.cloud(hostId, open);
    if (!at) return { away: true };
    try { return { stop: (await at.cloud.stop(handoverId, at.by)).result }; }
    catch (error) { return error instanceof HandoverRefused && error.gone ? { stop: null } : { away: true }; }
  }

  /** A chat in Cloud, for the agent that sent work to it. Zeros holds the question while the state is the known one. */
  private async chat(hostId: string, open: Open, { workspaceId, chatId, messages, after, known, waitMs }: Extract<HandoutAsk, { kind: "read" }>): Promise<HandoutAnswer> {
    const at = await this.cloud(hostId, open), holds = known !== null && waitMs > 0, over = AbortSignal.timeout(holds ? waitMs : HANDOUT_LIMITS.holdMs);
    if (!at) return { away: true };
    try { return { chat: handoutChat(await at.cloud.read({ workspaceId, chatId }, messages, at.by, { ...(holds && { known }), after: after ?? undefined, signal: over })) }; }
    catch (error) {
      if (error instanceof HandoverRefused && error.gone) return { chat: null };
      // Nothing new was heard in that time. An empty revision says so, as the read itself does.
      return holds && over.aborted ? { chat: { state: known, revision: "", messages: [] } } : { away: true };
    }
  }
  private async cloud(hostId: string, open: Open) {
    const cloud = this.deps.control.carriedCloud(), reach = cloud && (await this.reach(hostId, open, CLOUD)).cloud;
    return cloud && reach ? { cloud, by: { organization: reach.organization, computer: hostId } } : null;
  }

  /** Everything that this app reaches, but that computer itself. From an organization's computer only its other computers and its
   * own part of Cloud: not even the names of others. */
  private async places(hostId: string, open: Open): Promise<Listed> {
    const unsaid = (why: string) => { if (open.unsaid !== why) this.log(hostId, `can't be told of other computers: ${open.unsaid = why}.`); };
    try {
      const { listed, ...reach } = await this.reach(hostId, open, null);
      if (!listed) unsaid(listed === null ? "Zeros' list couldn't be read" : "Zeros' list doesn't have it");
      if (listed === null) return { away: true };
      if (!listed) return { unlisted: true };
      const places = (await this.deps.control.computers(reach)).slice(0, 200);
      open.unsaid = undefined;
      return { places };
    } catch (error) {
      unsaid(error instanceof Error ? error.name : "unknown error");
      return { away: true };
    }
  }

  /** Where that computer's work may go. Nowhere while Zeros doesn't say whose it is: it could leave an organization. `listed`: whether
   * Zeros' list has it, or null when that couldn't be read. */
  private async reach(hostId: string, open: Open, computerId: string | null): Promise<Carried & { listed: boolean | null }> {
    const owners = await this.owners(open.account, computerId === null || computerId === CLOUD ? [hostId] : [hostId, computerId]), owner = owners?.get(hostId);
    const cloud = open.cloud && owner !== undefined ? { organization: owner } : undefined;
    return { listed: owners ? owner !== undefined : null, own: owner === null, may: to => to === CLOUD ? !!cloud : to !== hostId && owner !== undefined && (owner === null || owners?.get(to) === owner), cloud };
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

type About = Extract<HandoutAsk, { kind: "state" | "stop" }>;
const goalOf = (draft: HandoutDraft) => handoutComputer(draft) ?? CLOUD;
/** Without the names that this app has for that computer. */
function plain(sent: HandoverSent): HandoutSent {
  if (sent.state === "ask") return { state: "ask" };
  if (!("chatId" in sent)) return sent;
  const { state, workspaceId, chatId, organizationId } = sent;
  return { state, workspaceId, chatId, ...(organizationId !== undefined && { organizationId }) };
}
