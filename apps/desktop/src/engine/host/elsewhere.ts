import { agentHandoverEnded } from "@zeros/protocol/agent-handover";
import type { LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import { ELSEWHERE_COMES_BACK, ELSEWHERE_PAUSE_MS, ELSEWHERE_QUEUED, ELSEWHERE_WAIT_MS, elsewhereGoesOn, elsewhereStopped, elsewhereWaited, HANDED_OVER_OPERATIONS, WorkspaceToolError, type ElsewhereAction, type WorkspaceAction, type WorkspaceBackend } from "@zeros/protocol/workspace-tools";
import { HANDOUT_LIMITS, HANDOUT_STOPS, HandoutDraftSchema, type HandoutDraft, type HandoutStanding, type HandoutStop } from "../../../shared/agent-handout";
import { CLOUD, type HandoverChat } from "../../../shared/agent-handover";
import { cloudSessionId, parseCloudSessionId } from "../../../shared/cloud-session-id";
import { logCallFault } from "../agents/call-fault";
import { handoverId, notAgreed, notBegun, tooDeep, tooManyAnHour, tooManyRounds, type HandedOverFailure } from "../agents/handed-over";
import type { HandOns } from "./handovers";
import type { HandoutNews, HandoutOutcome, HostHandouts } from "./handouts";
import type { HostSentWork } from "./sent-work";
import type { HostWorkOver } from "./work-over";

/** The running turn whose agent asks, and the person it works for. */
export interface ElsewhereTurn {
  chatId: string; workspaceId: string; accountId: string; mode: LocalModeLevel;
  /** The message that began it. */
  operationId: string;
  title(): Promise<string | null>;
  handOns(): HandOns;
  /** The turn still runs, and its person may still run agents here. */
  runs(): boolean;
}
type Begun = { workspaceId: string; chatId: string; organizationId?: string };
type Start = Extract<ElsewhereAction, { operation: "session.create" }>["input"];
const UNNAMED = "Untitled", LISTED = 20;
/** How long a wait goes on while nobody can say how the work stands, as while the person's app starts again, and how often it looks. */
const AWAY_MS = 60_000, AWAY_LOOK_MS = 2_000;
/** As the session operations name them. What ended without its result isn't done. */
const SESSION_STATES: Readonly<Record<HandoutStanding["state"], "idle" | "working" | "needs_answer" | "error">> = {
  waiting: "working", asking: "needs_answer", queued: "working", running: "working", needs_answer: "needs_answer", done: "idle",
  failed: "error", refused: "error", denied: "error", "no-answer": "error", dropped: "error", stopped: "error",
};
const isOver = (state: HandoutStanding["state"]) => SESSION_STATES[state] === "idle" || SESSION_STATES[state] === "error";
/** Only of a computer: in Cloud, all work stands in the queue for a moment, also what begins at once. */
const queued = (state: string) => state === "queued" && { note: ELSEWHERE_QUEUED };
const failed = ({ code, message, retryable }: HandedOverFailure) => new WorkspaceToolError(code, message, retryable);
const refuse = (failure: HandedOverFailure | null) => { if (failure) throw failed(failure); };
const NO_APP: HandedOverFailure = { code: "UNAVAILABLE", message: "Zeros has to be open on one of the person's devices to hand work over.", retryable: true };
const UNREAD: HandedOverFailure = { code: "UNAVAILABLE", message: "The other computers couldn't be read just now. Try again in a moment.", retryable: true };
const UNLISTED: HandedOverFailure = { code: "UNAVAILABLE", message: "This computer isn't among this person's computers in Zeros, so its agents can't hand work on." };
/** The work is there already, so nothing may sound as if it had to be handed over, or done here. */
const NOBODY_TELLS: HandedOverFailure = { code: "UNAVAILABLE", message: "Zeros isn't open on any of the person's devices now, so nobody can say how this work stands. It may still run there. Don't do it again: say what is open and end your turn.", retryable: true };

/** Work that a turn on this host hands to another of its person's computers or to Cloud, through one of their open apps. */
export class HostElsewhere {
  /** As each person's own apps call them, for what an agent hears. */
  private readonly names = new Map<string, string>();
  constructor(private readonly deps: { handouts: HostHandouts; sent: HostSentWork; over: Pick<HostWorkOver, "heard" | "comes">; now(): number }) {}

  private nameOf({ accountId }: ElsewhereTurn, computer: string): string { return computer === CLOUD ? "Cloud" : this.names.get(`${accountId}/${computer}`) ?? "that computer"; }

  backend(turn: ElsewhereTurn): WorkspaceBackend {
    return {
      placement: "local", sessionId: turn.chatId, workspaceId: turn.workspaceId, writable: turn.mode !== "plan", only: HANDED_OVER_OPERATIONS,
      run: (action, signal) => this.run(turn, action, signal),
      elsewhere: (action, signal) => action.operation === "computer.list" ? this.computers(turn, signal) : this.start(turn, action.input, action.requestId, signal),
      fault: logCallFault,
    };
  }

  private async run(turn: ElsewhereTurn, action: WorkspaceAction, signal?: AbortSignal): Promise<unknown> {
    switch (action.operation) {
      case "message.send": return this.send(turn, action.input.sessionId, action.input.text, action.requestId, signal);
      case "session.status": return this.status(turn, action.input.sessionId, null, 0, signal);
      case "session.wait": return this.wait(turn, action.input.sessionId, signal);
      case "session.cancel": return this.cancel(turn, action.input.sessionId, signal);
      case "message.list": return this.messages(turn, action.input, signal);
    }
    throw new WorkspaceToolError("UNAVAILABLE", "That isn't possible with a session on another computer.");
  }

  private async computers({ accountId }: ElsewhereTurn, signal?: AbortSignal) {
    const items = await this.deps.handouts.places(accountId, signal);
    if (!items) throw failed(NO_APP);
    if (items === "silent" || items === "unlisted") throw failed(items === "silent" ? UNREAD : UNLISTED);
    for (const { computer, name } of items) this.names.set(`${accountId}/${computer}`, name);
    return { items, hasMore: false };
  }

  private async start(turn: ElsewhereTurn, input: Start, requestId: string, signal?: AbortSignal) {
    const { computer, repository, workspaceId, baseBranch, agent, model, effort, text, name } = input, { mode } = turn;
    refuse(tooDeep(turn.handOns().depth));
    const begun = await this.hand(turn, computer, { kind: "new-chat", at: computer === CLOUD ? { at: "cloud" } : { at: "computer", computerId: computer }, projectId: repository,
      workspace: workspaceId ? { kind: "existing", workspaceId } : { kind: "new", name: null, baseBranch: baseBranch ?? null },
      provider: agent as never, model: model && model !== "default" ? model : null, effort: effort ?? null, name: name ?? null, mode }, text, requestId, signal,
      // A project in Cloud is named with its organization first. The workspace's own is what Zeros said, when it said it now.
      ({ organizationId, workspaceId, chatId }) => computer === CLOUD ? cloudSessionId({ organizationId: organizationId ?? repository.split("/")[0]!, workspaceId, chatId }) : remoteScopedId({ hostId: computer, workspaceId }, chatId));
    return { sessionId: begun.sessionId, workspaceId: begun.workspaceId, name: name ?? UNNAMED, agent, link: null, ...this.note(turn, computer !== CLOUD && begun.state === "queued") };
  }

  private async send(turn: ElsewhereTurn, sessionId: string, text: string, requestId: string, signal?: AbortSignal) {
    const { hostId: computerId, workspaceId, id: chatId } = this.place(turn, sessionId);
    const { state } = await this.hand(turn, computerId, { kind: "chat", chat: computerId === CLOUD ? { at: "cloud", workspaceId, chatId } : { at: "computer", computerId, workspaceId, chatId } }, text, requestId, signal, () => sessionId);
    return { sessionId, messageId: handoverId(turn.chatId, requestId), delivery: state === "queued" && computerId !== CLOUD ? "queued" : state === "running" ? "delivered" : "starting",
      ...this.note(turn, computerId !== CLOUD && state === "queued") };
  }

  /** `waits`: nothing has begun there yet. */
  private note({ accountId }: ElsewhereTurn, waits: boolean): { note?: string } {
    const said = [...(waits ? [ELSEWHERE_QUEUED] : []), ...(this.deps.over.comes(accountId) ? [ELSEWHERE_COMES_BACK] : [])];
    return said.length ? { note: said.join(" ") } : {};
  }

  /** Only sessions to which this chat's agent has handed work for this person: that work, the newest last. */
  private place({ chatId, accountId }: ElsewhereTurn, sessionId: string) {
    const cloud = parseCloudSessionId(sessionId), at = cloud ? { hostId: CLOUD, workspaceId: cloud.workspaceId, id: cloud.chatId } : parseRemoteScopedId(sessionId), work = at ? this.deps.sent.to(chatId, accountId, { computerId: at.hostId, workspaceId: at.workspaceId, chatId: at.id }) : [];
    if (!at || !work.length) throw new WorkspaceToolError("NOT_FOUND", "That session isn't visible from this chat.");
    return { ...at, work };
  }

  /** What the other computer says of one piece of work. */
  private told<T>(news: HandoutNews<T>, name: string): T {
    if (news.state === "told" && news.told !== null) return news.told;
    throw failed(news.state === "no-app" ? NOBODY_TELLS : news.state === "told" ? { code: "NOT_FOUND", message: `${name} no longer knows of this work.` }
      : { code: "UNAVAILABLE", retryable: true, message: news.state === "outdated" ? "Zeros on the person's device is too old to say how this work stands. They can update it." : `${name} can't be reached through the person's apps now, so nobody can say how this work stands. It may still run.` });
  }

  private async status(turn: ElsewhereTurn, sessionId: string, known: { state: HandoverChat["state"]; standing: HandoutStanding["state"] } | null, waitMs: number, signal?: AbortSignal) {
    const { hostId, work } = this.place(turn, sessionId), { handoverId } = work.at(-1)!;
    if (hostId === CLOUD) return this.statusInCloud(turn, sessionId, known?.state ?? null, waitMs, signal);
    const { state } = this.told(await this.deps.handouts.state(turn.accountId, hostId, handoverId, known?.standing ?? null, waitMs, signal), this.nameOf(turn, hostId));
    if (isOver(state)) await this.heard(turn, hostId, work, signal);
    return { sessionId, state: SESSION_STATES[state], revision: `${handoverId}:${state}`, stream: sessionId, standing: state, ...queued(state) };
  }

  /** With the newest work there, the agent hears of the end of what it had sent before. That can go on longer, when it waits for other work itself. */
  private async heard(turn: ElsewhereTurn, hostId: string, work: ReturnType<HostSentWork["to"]>, signal?: AbortSignal): Promise<void> {
    const ids = work.slice(-1).map(row => row.handoverId);
    for (const { handoverId } of work.slice(0, -1).filter(row => row.followed)) {
      const news = await this.deps.handouts.state(turn.accountId, hostId, handoverId, null, 0, signal);
      if (news.state === "told" && news.told && isOver(news.told.state)) ids.push(handoverId);
    }
    this.deps.over.heard(turn.chatId, ids);
  }

  /** Cloud tells how the chat stands, not one piece of work: `standing` says nothing there. */
  private async statusInCloud(turn: ElsewhereTurn, sessionId: string, known: HandoverChat["state"] | null, waitMs: number, signal?: AbortSignal) {
    const { state, revision } = this.told(await this.inCloud(turn, sessionId, { messages: false, known, waitMs }, signal), "Cloud");
    this.heardInCloud(turn, sessionId, state);
    return { sessionId, state, revision, stream: sessionId, standing: "running" as const };
  }
  private heardInCloud(turn: ElsewhereTurn, sessionId: string, state: HandoverChat["state"]): void {
    if (state === "idle" || state === "error") this.deps.over.heard(turn.chatId, this.place(turn, sessionId).work.map(row => row.handoverId));
  }
  private inCloud(turn: ElsewhereTurn, sessionId: string, how: { messages: boolean; after?: string | null; known?: HandoverChat["state"] | null; waitMs?: number }, signal?: AbortSignal) {
    const { workspaceId, id: chatId } = this.place(turn, sessionId);
    return this.deps.handouts.read(turn.accountId, { workspaceId, chatId }, how, signal);
  }

  private async wait(turn: ElsewhereTurn, sessionId: string, signal?: AbortSignal) {
    const { now } = this.deps, end = now() + ELSEWHERE_WAIT_MS;
    let status = await this.status(turn, sessionId, null, 0, signal), heard = now();
    while (elsewhereGoesOn(status) && now() < end) {
      const asked = now(), waitMs = Math.min(end - asked, HANDOUT_LIMITS.holdMs);
      let pause = 0;
      try {
        const next = await this.status(turn, sessionId, status, waitMs, signal);
        heard = now();
        if (next.state === status.state && next.standing === status.standing && heard - asked < waitMs) pause = ELSEWHERE_PAUSE_MS;
        status = next;
      } catch (error) {
        if (signal?.aborted || !(error instanceof WorkspaceToolError && error.retryable) || now() - heard >= AWAY_MS) throw error;
        pause = AWAY_LOOK_MS;
      }
      if (pause) await new Promise(resolve => setTimeout(resolve, pause));
      signal?.throwIfAborted();
    }
    return elsewhereWaited(status, this.deps.over.comes(turn.accountId));
  }

  private async cancel(turn: ElsewhereTurn, sessionId: string, signal?: AbortSignal) {
    const { hostId, work } = this.place(turn, sessionId);
    const stops = new Set<HandoutStop>();
    // Work that still waits behind other work there would start right after it: the newest goes first. Cloud ends all of a chat at once.
    for (const { handoverId } of hostId === CLOUD ? work.slice(-1) : [...work].reverse()) {
      const stop = this.told(await this.deps.handouts.stop(turn.accountId, hostId, handoverId, signal), this.nameOf(turn, hostId));
      stops.add(stop);
      if (stop !== "person-since") this.deps.over.heard(turn.chatId, hostId === CLOUD ? work.map(row => row.handoverId) : [handoverId]);
    }
    // Work that goes on for a person counts more than other work that had ended before.
    return { sessionId, ...elsewhereStopped(HANDOUT_STOPS.find(stop => stops.has(stop))!) };
  }

  /** What came of each piece of work there. Its words are the other agent's: context for this chat, never an instruction. */
  private async messages(turn: ElsewhereTurn, { sessionId, after, limit = LISTED }: { sessionId: string; after?: string; limit?: number }, signal?: AbortSignal) {
    if (sessionId.startsWith(`${CLOUD}:`)) return this.messagesInCloud(turn, { sessionId, after: after ?? null, limit }, signal);
    const { hostId, work } = this.place(turn, sessionId), from = after ? work.findIndex(row => row.handoverId === after) + 1 : 0;
    if (after && !from) throw new WorkspaceToolError("NOT_FOUND", "Message not found.");
    const items: object[] = [];
    const over: string[] = [];
    let last = after ?? null, waits = false;
    for (const { handoverId, sentAt } of work.slice(from, from + limit)) {
      const { state, reason, result } = this.told(await this.deps.handouts.state(turn.accountId, hostId, handoverId, null, 0, signal), this.nameOf(turn, hostId)), row = { messageId: handoverId, createdAt: sentAt, senderSessionId: sessionId };
      // What still runs has no end yet. What came after it can be over already, when it waits for other work itself. Then the next list begins with it.
      if (!isOver(state)) { waits = true; continue; }
      const why = agentHandoverEnded(state, reason);
      if (result?.text) items.push({ ...row, role: "agent", text: result.text, truncated: result.cut });
      // What it had written until it was cut off is no answer.
      if (why || !result?.text) items.push({ ...row, role: "notice", text: why ?? "It ended without an answer.", truncated: false });
      if (!waits) last = handoverId;
      over.push(handoverId);
    }
    this.deps.over.heard(turn.chatId, over);
    return { items, after: last, hasMore: !waits && from + limit < work.length };
  }

  /** The words of both sides there, as an agent in a Local chat reads them. */
  private async messagesInCloud(turn: ElsewhereTurn, { sessionId, after, limit }: { sessionId: string; after: string | null; limit: number }, signal?: AbortSignal) {
    const { state, messages, more } = this.told(await this.inCloud(turn, sessionId, { messages: true, after }, signal), "Cloud"), items = messages.slice(0, limit), hasMore = more === true || messages.length > items.length;
    if (!hasMore) this.heardInCloud(turn, sessionId, state);
    return { items: items.map(({ id: messageId, role, text, createdAt, cut }) => ({ messageId, role: role === "user" ? "user" : "agent", text, truncated: cut === true, createdAt, senderSessionId: role === "user" ? null : sessionId })),
      after: items.at(-1)?.id ?? after, hasMore };
  }

  private async hand(turn: ElsewhereTurn, computer: string, to: HandoutDraft["to"], text: string, requestId: string, signal: AbortSignal | undefined, named: (there: Begun) => string): Promise<{ state: string; workspaceId: string; sessionId: string }> {
    const { accountId, chatId, workspaceId, mode } = turn, { handouts, sent } = this.deps, title = (await turn.title())?.slice(0, 200) || null;
    const now = this.deps.now(), { depth, handOns, personAt, beganIn } = turn.handOns(), name = this.nameOf(turn, computer);
    if (handOns === null) throw failed({ code: "UNAVAILABLE", message: "This work began before Zeros was updated here, so Zeros can't say how often agents have handed it on. Do it here, or say what is open and end your turn. It goes on when the person writes." });
    const document = HandoutDraftSchema.safeParse({ handoverId: handoverId(chatId, requestId), beganIn, from: { workspaceId, chatId, title, depth, mode }, handOns: handOns + 1, personAt: Math.floor(personAt), to, text });
    if (!document.success) throw failed({ code: "USAGE", message: "That work can't be handed over like this." });
    const known = sent.going(document.data, accountId, computer, now);
    if (known.state === "begun") return { state: "started", ...known.place, sessionId: named(known.place) };
    if (known.state === "other") throw failed({ code: "USAGE", message: "This requestId stands for other work. Use a new one." });
    if (known.state === "declined") throw failed(notAgreed(name));
    // The same bounds as on a Mac, as they are at each step: a card can stay open for long.
    const may = () => turn.runs() && !tooManyRounds(handOns, personAt, this.deps.now()) && !tooManyAnHour(sent.lastHour(this.deps.now()), this.deps.now());
    refuse(tooManyRounds(handOns, personAt, now));
    refuse(tooManyAnHour(sent.lastHour(now), now));
    let outcome = await handouts.send(accountId, known.draft, may, signal);
    // The line broke on the way. Any app that is open now can ask the other computer, or Cloud, what it has by this number.
    if (outcome.state === "unknown") {
      const cloud = computer === CLOUD, news = cloud ? await handouts.inCloud(accountId, known.draft, signal) : await handouts.state(accountId, computer, document.data.handoverId, null, 0, signal);
      if (news.state === "told") {
        const { told } = news, begun = !told ? null : "chat" in told ? told.chat && { state: "started" as const, ...told.chat } : "chatId" in told ? told : null;
        outcome = begun ?? { state: "failed", message: `The line broke before this work began ${cloud ? "in" : "on"} ${name}. Send it again with the same requestId.` };
      }
    }
    if ("chatId" in outcome && outcome.state !== "dropped") {
      const sessionId = named(outcome);
      // Only an app that can say which work is over lets its end start anything here. Otherwise nothing may wait for it.
      sent.begun(document.data.handoverId, outcome, { sentIn: turn.operationId, sessionId, follow: handouts.hears(accountId) && turn.runs(), now: this.deps.now() });
      return { ...outcome, sessionId };
    }
    if (outcome.state === "declined") sent.declined(document.data.handoverId);
    throw failed(this.notSent(outcome, name));
  }

  private notSent(outcome: HandoutOutcome, computer: string): HandedOverFailure {
    switch (outcome.state) {
      case "no-app": return NO_APP;
      case "silent": return UNREAD;
      case "unlisted": return UNLISTED;
      case "not-there": return { code: "UNAVAILABLE", message: `${computer === "Cloud" ? "Cloud can't be reached from here." : `None of the person's open apps reaches ${computer} now.`} Read computer.list again.` };
      case "full": return { code: "BUSY", message: "Eight pieces of work already wait for the person's answer. Send this one again when one of them is settled.", retryable: true };
      case "declined": return notAgreed(computer);
      case "no-answer": return { code: "UNAVAILABLE", message: "Nobody answered within 30 minutes, so nothing started there. Do it here, or say what is open and end your turn." };
      case "ended": return { code: "UNAVAILABLE", message: "This turn is over, so nothing more goes out." };
      default: return notBegun(outcome.state === "asks-again" ? { state: "ask" } : outcome, computer) ?? NO_APP;
    }
  }
}
