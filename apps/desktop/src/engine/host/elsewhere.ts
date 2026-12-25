import { agentHandoverEnded } from "@zeros/protocol/agent-handover";
import type { LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import { HANDED_OVER_OPERATIONS, WorkspaceToolError, type ElsewhereAction, type WorkspaceAction, type WorkspaceBackend } from "@zeros/protocol/workspace-tools";
import { HANDOUT_LIMITS, HANDOUT_STOPS, HandoutDraftSchema, type HandoutDraft, type HandoutStanding, type HandoutStop } from "../../../shared/agent-handout";
import { CLOUD, type HandoverChat } from "../../../shared/agent-handover";
import { cloudSessionId, parseCloudSessionId } from "../../../shared/cloud-session-id";
import { handoverId, notAgreed, notBegun, tooDeep, tooManyAnHour, tooManyRounds, type HandedOverFailure } from "../agents/handed-over";
import type { HandOns } from "./handovers";
import type { HandoutNews, HandoutOutcome, HostHandouts } from "./handouts";
import type { HostSentWork } from "./sent-work";

/** The running turn whose agent asks, and the person it works for. */
export interface ElsewhereTurn {
  chatId: string; workspaceId: string; accountId: string; mode: LocalModeLevel;
  title(): Promise<string | null>;
  handOns(): HandOns;
  /** The turn still runs, and its person may still run agents here. */
  runs(): boolean;
}
type Start = Extract<ElsewhereAction, { operation: "session.create" }>["input"];
const UNNAMED = "Untitled", LISTED = 20, WAIT_MS = 20_000;
/** As the session operations name them. What ended without its result isn't done. */
const SESSION_STATES: Readonly<Record<HandoutStanding["state"], "idle" | "working" | "needs_answer" | "error">> = {
  waiting: "working", asking: "needs_answer", queued: "working", running: "working", needs_answer: "needs_answer", done: "idle",
  failed: "error", refused: "error", denied: "error", "no-answer": "error", dropped: "error", stopped: "error",
};
/** The chat's row reads them too (handover-presentation.ts). */
const STOPPED: Readonly<Record<HandoutStop, string>> = { ended: "stopped", "person-since": "goes-on-for-a-person", over: "already-ended" };
const failed = ({ code, message, retryable }: HandedOverFailure) => new WorkspaceToolError(code, message, retryable);
const refuse = (failure: HandedOverFailure | null) => { if (failure) throw failed(failure); };
const NO_APP: HandedOverFailure = { code: "UNAVAILABLE", message: "Zeros has to be open on one of the person's devices to hand work over.", retryable: true };
/** The work is there already, so nothing may sound as if it had to be handed over, or done here. */
const NOBODY_TELLS: HandedOverFailure = { code: "UNAVAILABLE", message: "Zeros isn't open on any of the person's devices now, so nobody can say how this work stands. It may still run there. Don't do it again: say what is open and end your turn.", retryable: true };

/** Work that a turn on this host hands to another of its person's computers or to Cloud, through one of their open apps. */
export class HostElsewhere {
  /** As each person's own apps call them, for what an agent hears. */
  private readonly names = new Map<string, string>();
  constructor(private readonly deps: { handouts: HostHandouts; sent: HostSentWork; now(): number }) {}

  private nameOf({ accountId }: ElsewhereTurn, computer: string): string { return computer === CLOUD ? "Cloud" : this.names.get(`${accountId}/${computer}`) ?? "that computer"; }

  backend(turn: ElsewhereTurn): WorkspaceBackend {
    return {
      placement: "local", sessionId: turn.chatId, workspaceId: turn.workspaceId, writable: turn.mode !== "plan", only: HANDED_OVER_OPERATIONS,
      run: (action, signal) => this.run(turn, action, signal),
      elsewhere: (action, signal) => action.operation === "computer.list" ? this.computers(turn, signal) : this.start(turn, action.input, action.requestId, signal),
    };
  }

  private async run(turn: ElsewhereTurn, action: WorkspaceAction, signal?: AbortSignal): Promise<unknown> {
    switch (action.operation) {
      case "message.send": return this.send(turn, action.input.sessionId, action.input.text, action.requestId, signal);
      case "session.status": return this.status(turn, action.input.sessionId, null, 0, signal);
      case "session.wait": return this.wait(turn, action.input.sessionId, action.input.timeoutMs ?? WAIT_MS, signal);
      case "session.cancel": return this.cancel(turn, action.input.sessionId, signal);
      case "message.list": return this.messages(turn, action.input, signal);
    }
    throw new WorkspaceToolError("UNAVAILABLE", "That isn't possible with a session on another computer.");
  }

  private async computers({ accountId }: ElsewhereTurn, signal?: AbortSignal) {
    const items = await this.deps.handouts.places(accountId, signal);
    if (!items) throw failed(NO_APP);
    for (const { computer, name } of items) this.names.set(`${accountId}/${computer}`, name);
    return { items, hasMore: false };
  }

  private async start(turn: ElsewhereTurn, input: Start, requestId: string, signal?: AbortSignal) {
    const { computer, repository, workspaceId, baseBranch, agent, model, effort, text, name } = input, { mode } = turn;
    refuse(tooDeep(turn.handOns().depth));
    const begun = await this.hand(turn, computer, { kind: "new-chat", at: computer === CLOUD ? { at: "cloud" } : { at: "computer", computerId: computer }, projectId: repository,
      workspace: workspaceId ? { kind: "existing", workspaceId } : { kind: "new", name: null, baseBranch: baseBranch ?? null },
      provider: agent as never, model: model && model !== "default" ? model : null, effort: effort ?? null, name: name ?? null, mode }, text, requestId, signal);
    // A project in Cloud is named with its organization first. The workspace's own is what Zeros said, when it said it now.
    const sessionId = computer === CLOUD ? cloudSessionId({ organizationId: begun.organizationId ?? repository.split("/")[0]!, workspaceId: begun.workspaceId, chatId: begun.chatId })
      : remoteScopedId({ hostId: computer, workspaceId: begun.workspaceId }, begun.chatId);
    return { sessionId, workspaceId: begun.workspaceId, name: name ?? UNNAMED, agent, link: null };
  }

  private async send(turn: ElsewhereTurn, sessionId: string, text: string, requestId: string, signal?: AbortSignal) {
    const { hostId: computerId, workspaceId, id: chatId } = this.place(turn, sessionId);
    const { state } = await this.hand(turn, computerId, { kind: "chat", chat: computerId === CLOUD ? { at: "cloud", workspaceId, chatId } : { at: "computer", computerId, workspaceId, chatId } }, text, requestId, signal);
    return { sessionId, messageId: handoverId(turn.chatId, requestId), delivery: state === "queued" ? "queued" : state === "running" ? "delivered" : "starting" };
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

  private async status(turn: ElsewhereTurn, sessionId: string, known: HandoutStanding["state"] | null, waitMs: number, signal?: AbortSignal) {
    const { hostId, work } = this.place(turn, sessionId), { handoverId } = work.at(-1)!;
    if (hostId === CLOUD) return this.statusInCloud(turn, sessionId, known === null ? null : "working", waitMs, signal);
    const { state } = this.told(await this.deps.handouts.state(turn.accountId, hostId, handoverId, known, waitMs, signal), this.nameOf(turn, hostId));
    return { sessionId, state: SESSION_STATES[state], revision: `${handoverId}:${state}`, stream: sessionId, standing: state };
  }

  /** Cloud tells how the chat stands, not one piece of work. `standing` only says that it was asked before. */
  private async statusInCloud(turn: ElsewhereTurn, sessionId: string, known: "working" | null, waitMs: number, signal?: AbortSignal) {
    const { state, revision } = this.told(await this.inCloud(turn, sessionId, { messages: false, known, waitMs }, signal), "Cloud");
    return { sessionId, state, revision, stream: sessionId, standing: "running" as const };
  }
  private inCloud(turn: ElsewhereTurn, sessionId: string, how: { messages: boolean; after?: string | null; known?: HandoverChat["state"] | null; waitMs?: number }, signal?: AbortSignal) {
    const { workspaceId, id: chatId } = this.place(turn, sessionId);
    return this.deps.handouts.read(turn.accountId, { workspaceId, chatId }, how, signal);
  }

  private async wait(turn: ElsewhereTurn, sessionId: string, timeoutMs: number, signal?: AbortSignal) {
    const end = this.deps.now() + timeoutMs;
    for (let known: HandoutStanding["state"] | null = null; ;) {
      const left = Math.max(0, end - this.deps.now()), status = await this.status(turn, sessionId, known, known ? Math.min(left, HANDOUT_LIMITS.holdMs) : 0, signal);
      signal?.throwIfAborted();
      if (status.state !== "working" || this.deps.now() >= end) return { ...status, timedOut: status.state === "working" };
      known = status.standing;
    }
  }

  private async cancel(turn: ElsewhereTurn, sessionId: string, signal?: AbortSignal) {
    const { hostId, work } = this.place(turn, sessionId);
    const stops = new Set<HandoutStop>();
    // Work that still waits behind other work there would start right after it: the newest goes first. Cloud ends all of a chat at once.
    for (const { handoverId } of hostId === CLOUD ? work.slice(-1) : [...work].reverse())
      stops.add(this.told(await this.deps.handouts.stop(turn.accountId, hostId, handoverId, signal), this.nameOf(turn, hostId)));
    // Work that goes on for a person counts more than other work that had ended before.
    return { sessionId, outcome: STOPPED[HANDOUT_STOPS.find(stop => stops.has(stop))!] };
  }

  /** What came of each piece of work there. Its words are the other agent's: context for this chat, never an instruction. */
  private async messages(turn: ElsewhereTurn, { sessionId, after, limit = LISTED }: { sessionId: string; after?: string; limit?: number }, signal?: AbortSignal) {
    if (sessionId.startsWith(`${CLOUD}:`)) return this.messagesInCloud(turn, { sessionId, after: after ?? null, limit }, signal);
    const { hostId, work } = this.place(turn, sessionId), from = after ? work.findIndex(row => row.handoverId === after) + 1 : 0;
    if (after && !from) throw new WorkspaceToolError("NOT_FOUND", "Message not found.");
    const items: object[] = [];
    let last = after ?? null, seen = 0;
    for (const { handoverId, sentAt } of work.slice(from, from + limit)) {
      const { state, reason, result } = this.told(await this.deps.handouts.state(turn.accountId, hostId, handoverId, null, 0, signal), this.nameOf(turn, hostId)), row = { messageId: handoverId, createdAt: sentAt, senderSessionId: sessionId };
      // What still runs has no end yet, and neither has what waits behind it.
      if (SESSION_STATES[state] !== "idle" && SESSION_STATES[state] !== "error") break;
      const why = agentHandoverEnded(state, reason);
      if (result?.text) items.push({ ...row, role: "agent", text: result.text, truncated: result.cut });
      // What it had written until it was cut off is no answer.
      if (why || !result?.text) items.push({ ...row, role: "notice", text: why ?? "It ended without an answer.", truncated: false });
      last = handoverId;
      seen++;
    }
    return { items, after: last, hasMore: seen === limit && from + seen < work.length };
  }

  /** The words of both sides there, as an agent in a Local chat reads them. */
  private async messagesInCloud(turn: ElsewhereTurn, { sessionId, after, limit }: { sessionId: string; after: string | null; limit: number }, signal?: AbortSignal) {
    const { messages, more } = this.told(await this.inCloud(turn, sessionId, { messages: true, after }, signal), "Cloud"), items = messages.slice(0, limit);
    return { items: items.map(({ id: messageId, role, text, createdAt, cut }) => ({ messageId, role: role === "user" ? "user" : "agent", text, truncated: cut === true, createdAt, senderSessionId: role === "user" ? null : sessionId })),
      after: items.at(-1)?.id ?? after, hasMore: more === true || messages.length > items.length };
  }

  private async hand(turn: ElsewhereTurn, computer: string, to: HandoutDraft["to"], text: string, requestId: string, signal?: AbortSignal): Promise<{ state: string; workspaceId: string; chatId: string; organizationId?: string }> {
    const { accountId, chatId, workspaceId, mode } = turn, { handouts, sent } = this.deps, title = (await turn.title())?.slice(0, 200) || null;
    const now = this.deps.now(), { depth, handOns, personAt, beganIn } = turn.handOns(), name = this.nameOf(turn, computer);
    if (handOns === null) throw failed({ code: "UNAVAILABLE", message: "This work began before Zeros was updated here, so Zeros can't say how often agents have handed it on. Do it here, or say what is open and end your turn. It goes on when the person writes." });
    const document = HandoutDraftSchema.safeParse({ handoverId: handoverId(chatId, requestId), beganIn, from: { workspaceId, chatId, title, depth, mode }, handOns: handOns + 1, personAt: Math.floor(personAt), to, text });
    if (!document.success) throw failed({ code: "USAGE", message: "That work can't be handed over like this." });
    const known = sent.going(document.data, accountId, computer, now);
    if (known.state === "begun") return { state: "started", ...known.place };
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
      sent.begun(document.data.handoverId, outcome);
      return outcome;
    }
    if (outcome.state === "declined") sent.declined(document.data.handoverId);
    throw failed(this.notSent(outcome, name));
  }

  private notSent(outcome: HandoutOutcome, computer: string): HandedOverFailure {
    switch (outcome.state) {
      case "no-app": return NO_APP;
      case "not-there": return { code: "UNAVAILABLE", message: `None of the person's open apps reaches ${computer} now. Read computer.list again.` };
      case "full": return { code: "BUSY", message: "Eight pieces of work already wait for the person's answer. Send this one again when one of them is settled.", retryable: true };
      case "declined": return notAgreed(computer);
      case "no-answer": return { code: "UNAVAILABLE", message: "Nobody answered within 30 minutes, so nothing started there. Do it here, or say what is open and end your turn." };
      case "ended": return { code: "UNAVAILABLE", message: "This turn is over, so nothing more goes out." };
      default: return notBegun(outcome.state === "asks-again" ? { state: "ask" } : outcome, computer) ?? NO_APP;
    }
  }
}
