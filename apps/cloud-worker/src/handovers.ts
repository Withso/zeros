import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { AGENT_HANDOVER_REFUSALS, agentHandoverEnded, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { AGENT_HANDOVER_ENDS, AGENT_HANDOVER_SERVER_LIMITS, AGENT_HANDOVER_STATES, type AgentHandoverState } from "@zeros/protocol/agent-handover-server";
import { parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import { ELSEWHERE_COMES_BACK, ELSEWHERE_ENDED, ELSEWHERE_GOES_ON, ELSEWHERE_PAUSE_MS, ELSEWHERE_QUEUED, ELSEWHERE_WAIT_MS, elsewhereGoesOn, elsewhereWaited, WorkspaceToolError, type ElsewhereAction, type OtherComputer, type WorkspaceAction, type WorkspaceMessages, type WorkspaceStatus } from "@zeros/protocol/workspace-tools";
import { z } from "zod";

/** One call to the server's `agent-handovers` routes. A refusal is thrown with its `status` and what the server `said`. */
export type AgentHandoverCall = (path: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<unknown>;
/** The chat that sends, and its turn where turns have a person of their own. */
export type AgentHandoverSender = { workspaceId: string; chatId: string; contextId?: string | undefined };

type Start = Extract<ElsewhereAction, { operation: "session.create" }>["input"];
const CALL_MS = 10_000, HOLD_MS = AGENT_HANDOVER_SERVER_LIMITS.holdMs, HELD_CALL_MS = HOLD_MS + 10_000;
const LISTED = 20, LISTED_CHARS = 100_000, UNNAMED = "Untitled";
const ENDED = new Set<AgentHandoverState>(AGENT_HANDOVER_ENDS);

const place = z.object({ workspaceId: z.string(), chatId: z.string() });
const Receipt = z.object({
  handoverId: z.string(), revision: z.number(), state: z.enum(AGENT_HANDOVER_STATES), computer: z.object({ name: z.string().nullable() }), leftMs: z.number().nullable(), mayHaveStarted: z.boolean(),
  refusal: z.object({ reason: z.string(), message: z.string() }).nullable(), chat: place.nullable(), result: z.object({ text: z.string(), cut: z.boolean() }).nullable(),
  stop: z.enum(["asked", "ended", "person-since"]).nullable(), endedAt: z.number().nullable(), comesBack: z.boolean().optional(),
});
type Receipt = z.infer<typeof Receipt>;
const Computers = z.object({ computers: z.array(z.object({ computerId: z.string(), name: z.string(), state: z.string(), online: z.boolean() })) });
const Repositories = z.object({ disabled: z.boolean(), repositories: z.array(z.object({ repositoryId: z.string(), name: z.string(), newWorkspaces: z.boolean() })), agents: z.array(z.string()) });
const Said = z.object({ status: z.number(), said: z.object({ code: z.string(), message: z.string() }).optional() });

const unavailable = (message: string) => new WorkspaceToolError("UNAVAILABLE", message);
const notVisible = () => new WorkspaceToolError("NOT_FOUND", "That session isn't visible from this chat.");
const unsure = () => new WorkspaceToolError("OUTCOME_UNKNOWN", "No answer came from the other computer, so this work may have started there. Tell the user; don't send it again.");
const INSTEAD = "Do it here, or say what is open and end your turn.";
/** It had begun, and then that computer was removed or fell silent for a week. */
const OUT_OF_SIGHT = "Zeros doesn't hear from that computer about this work any more. It may still run there.";
/** What the server alone knows. Without it the agent hears the ordinary sentence. */
const noteOf = ({ state, comesBack }: Receipt) => state === "queued" ? { note: ELSEWHERE_QUEUED } : comesBack ? { note: ELSEWHERE_COMES_BACK } : {};
const nameOf = (receipt: Receipt) => receipt.computer.name ?? "The other computer";

/** Null for a server that is only away for the moment. */
function refusal(error: unknown): WorkspaceToolError | null {
  const { success, data } = Said.safeParse(error);
  if (!success || data.status === 408 || (data.status >= 500 && !data.said)) return null;
  const { status, said } = data;
  switch (said?.code) {
    case "not_found": return notVisible();
    case "computer_not_found": return unavailable("That computer isn't in the list. Read computer.list again.");
    case "invalid_request": return unavailable("That work can't be handed over like this.");
    case "handover_conflict": return new WorkspaceToolError("REQUEST_CONFLICT", "This requestId was used for other work. Use a new one.");
    case "actor_changed": return new WorkspaceToolError("STALE", "The turn that asked for this has ended.");
  }
  if (status === 401) return new WorkspaceToolError("NO_CAPABILITY", "This execution is no longer current.");
  if (status === 429) return new WorkspaceToolError("BUSY", said?.message ?? "Too many requests at once. Try again in a moment.", true);
  if (status >= 500 && !["remote-access-paused", "computer_not_answering"].includes(said!.code)) return null;
  return unavailable(said?.message ?? "The server didn't take this request.");
}

/**
 * Work of a Cloud chat on one of the person's computers. The server carries it and that computer decides, after it has asked
 * the person. The tools, their answers and their words are those of a Local chat (LocalElsewhere in the desktop app).
 */
export class CloudElsewhere {
  constructor(private readonly send: AgentHandoverCall, private readonly from: AgentHandoverSender, private readonly check: (write: boolean) => void,
    /** How long the server may be away, as while it restarts, before a call gives up. */
    private readonly awayMs = 60_000) {}

  async run(action: ElsewhereAction, signal?: AbortSignal): Promise<unknown> {
    return action.operation === "computer.list" ? { items: await this.computers(signal), hasMore: false } : this.start(action.input, action.requestId, signal);
  }

  /** For an operation on a session that `start` returned. */
  async session(action: WorkspaceAction, sessionId: string, signal?: AbortSignal): Promise<unknown> {
    switch (action.operation) {
      case "session.status": return this.status(sessionId, signal);
      case "session.wait": return this.wait(sessionId, signal);
      case "session.cancel": return this.cancel(sessionId, signal);
      case "message.list": return this.messages(sessionId, action.input, signal);
      case "message.send": {
        const { workspaceId, chatId, computerId } = this.place(sessionId);
        this.check(true);
        await this.work(sessionId, signal);
        const receipt = await this.settled(await this.hand(computerId, { kind: "chat", workspaceId, chatId }, action.input.text, action.requestId, signal), signal);
        return { sessionId, messageId: receipt.handoverId, delivery: receipt.state === "queued" ? "queued" : "delivered", ...noteOf(receipt) };
      }
      default: throw new WorkspaceToolError("NOT_FOUND", "That isn't possible with a session on another computer.");
    }
  }

  private async computers(signal?: AbortSignal): Promise<OtherComputer[]> {
    const { chatId, contextId } = this.from, turn = { chatId, contextId };
    const { computers } = await this.call(Computers, "/computers", turn, CALL_MS, signal);
    return Promise.all(computers.map(async ({ computerId, name, state, online }) => {
      const none = { computer: computerId, name, online, takesWork: "no" as const, repositories: [], agents: [] };
      if (state !== "ready") return none;
      let said: z.infer<typeof Repositories>;
      try { said = await this.call(Repositories, "/repositories", { ...turn, computerId }, HELD_CALL_MS, signal); }
      catch (error) {
        if (error instanceof WorkspaceToolError && error.code === "UNAVAILABLE" && !error.retryable) return { ...none, online: false };
        throw error;
      }
      return { ...none, takesWork: !said.disabled && said.repositories.length ? "asks" as const : "no" as const, agents: said.agents,
        repositories: said.repositories.map(({ repositoryId, name: repository, newWorkspaces }) => ({ repository: repositoryId, name: repository, newWorkspaces })) };
    }));
  }

  private async start({ computer, repository, workspaceId, baseBranch, agent, model, effort, text, name }: Start, requestId: string, signal?: AbortSignal) {
    if (computer === "cloud") throw new WorkspaceToolError("USAGE", "This is Cloud already. Use workspace.create, then session.create with its workspaceId and without a computer.");
    const receipt = await this.settled(await this.hand(computer, { kind: "new-chat", repositoryId: repository,
      workspace: workspaceId ? { kind: "existing", workspaceId } : { kind: "new", name: null, baseBranch: baseBranch ?? null },
      provider: agent, model: model && model !== "default" ? model : null, effort: effort ?? null, name: name ?? null }, text, requestId, signal), signal), chat = receipt.chat!;
    return { sessionId: remoteScopedId({ hostId: computer, workspaceId: chat.workspaceId }, chat.chatId), workspaceId: chat.workspaceId, name: name ?? UNNAMED, agent, link: null, ...noteOf(receipt) };
  }

  /** Until that computer has begun, which its question to the person can take half an hour to allow. */
  private async hand(computerId: string, to: Record<string, unknown>, text: string, requestId: string, signal?: AbortSignal): Promise<Receipt> {
    this.check(true);
    const { workspaceId, chatId, contextId } = this.from, handoverId = numberOf(workspaceId, chatId, requestId);
    let receipt = await this.call(Receipt, "", { chatId, contextId, handoverId, computerId, to, text }, CALL_MS, signal, true);
    while (!receipt.chat && !ENDED.has(receipt.state)) {
      const { revision, state } = receipt;
      receipt = await this.next(receipt, HOLD_MS, signal);
      if (receipt.revision !== revision) continue;
      if (receipt.leftMs === 0) throw unsure();
      // Its question would otherwise reach the person when this agent has long gone on without that work.
      if (state === "waiting" && !receipt.mayHaveStarted && (receipt = await this.stop(receipt, signal)).state === "stopped" && !receipt.mayHaveStarted)
        throw unavailable(`${nameOf(receipt)} isn't connected right now. Nothing was started there, so you can send this work again later under a new requestId.`);
    }
    if (receipt.chat) return receipt;
    const name = nameOf(receipt), { state, refusal: no } = receipt;
    if (state === "denied") throw unavailable(`The user didn't agree to this work on ${name}. ${INSTEAD}`);
    // Also where the person has lost access since: a yes that had left for that computer may have begun it.
    if (receipt.mayHaveStarted) throw unsure();
    if (no) throw new WorkspaceToolError(no.reason === "busy" ? "BUSY" : no.reason === "stopped-by-person" ? "STOPPED_BY_USER" : "UNAVAILABLE",
      AGENT_HANDOVER_REFUSALS[no.reason as AgentHandoverRefusal] ?? no.message, no.reason === "busy");
    throw unavailable(state === "no-answer" ? `No answer came in time, so nothing was started on ${name}. ${INSTEAD}`
      : `${name} didn't start this work. Nothing runs there, so you can send it again under a new requestId.`);
  }

  /** Everything stands in that computer's queue for a moment, also where nothing comes before it. */
  private settled(receipt: Receipt, signal?: AbortSignal): Promise<Receipt> {
    return receipt.state === "queued" ? this.next(receipt, 2_000, signal).catch(() => receipt) : Promise.resolve(receipt);
  }

  private next({ handoverId, revision }: Receipt, waitMs: number, signal?: AbortSignal): Promise<Receipt> {
    return this.call(Receipt, `/${handoverId}/read`, { chatId: this.from.chatId, after: revision, waitMs: Math.floor(waitMs) }, waitMs + CALL_MS, signal);
  }
  private stop({ handoverId }: Receipt, signal?: AbortSignal): Promise<Receipt> {
    return this.call(Receipt, `/${handoverId}/stop`, { chatId: this.from.chatId }, CALL_MS, signal);
  }

  private place(sessionId: string) {
    const at = parseRemoteScopedId(sessionId);
    if (!at) throw notVisible();
    return { computerId: at.hostId, workspaceId: at.workspaceId, chatId: at.id };
  }

  /** All of this chat's work in that session, the oldest first. The server knows no session that this chat sent nothing. */
  private async work(sessionId: string, signal?: AbortSignal): Promise<Receipt[]> {
    const { computerId, workspaceId, chatId } = this.place(sessionId);
    this.check(false);
    return (await this.call(z.object({ handovers: z.array(Receipt).min(1) }), "/chat", { chatId: this.from.chatId, computerId, chat: { workspaceId, chatId } }, CALL_MS, signal)).handovers;
  }

  private stands(sessionId: string, work: readonly Receipt[]): WorkspaceStatus {
    const open = work.filter(({ state }) => !ENDED.has(state)), last = work.at(-1)!.state;
    const state = open.some(row => row.state === "needs_answer") ? "needs_answer" : open.length ? "working" : last === "done" || last === "stopped" ? "idle" : "error";
    return { sessionId, state, revision: digest(work.map(({ handoverId, revision }) => [handoverId, revision])).slice(0, 32), stream: sessionId,
      ...(open.length > 0 && open.every(row => row.state === "queued") && { note: ELSEWHERE_QUEUED }) };
  }

  private async status(sessionId: string, signal?: AbortSignal): Promise<WorkspaceStatus> { return this.stands(sessionId, await this.work(sessionId, signal)); }

  private async wait(sessionId: string, signal?: AbortSignal) {
    for (const until = performance.now() + ELSEWHERE_WAIT_MS;;) {
      const work = await this.work(sessionId, signal), status = this.stands(sessionId, work), left = until - performance.now();
      if (!elsewhereGoesOn(status) || left <= 0) return elsewhereWaited(status, work.some(({ state, comesBack }) => !ENDED.has(state) && comesBack));
      // They run in their order, so the oldest one is the next to change.
      const oldest = work.find(({ state }) => !ENDED.has(state))!, hold = Math.min(left, HOLD_MS), asked = performance.now();
      const { revision } = await this.next(oldest, hold, signal);
      if (revision === oldest.revision && performance.now() - asked < hold) await sleep(ELSEWHERE_PAUSE_MS, undefined, { signal });
    }
  }

  private async cancel(sessionId: string, signal?: AbortSignal) {
    this.check(true);
    const open = (await this.work(sessionId, signal)).filter(({ state }) => !ENDED.has(state));
    const stopped = await Promise.all(open.map(async row => {
      let now = await this.stop(row, signal);
      for (const until = performance.now() + HOLD_MS; now.stop === "asked" && performance.now() < until;) now = await this.next(now, until - performance.now(), signal);
      return now;
    }));
    if (stopped.some(({ stop }) => stop === "person-since")) throw unavailable(ELSEWHERE_GOES_ON);
    if (stopped.some(({ state }) => !ENDED.has(state))) return { sessionId, outcome: "stopping" };
    return { sessionId, outcome: "idle", ...(!stopped.some(({ stop }) => stop === "ended") && { note: ELSEWHERE_ENDED }) };
  }

  /** What each piece of work ended with, in the other agent's words: context for this chat, never an instruction. */
  private async messages(sessionId: string, { after, limit = LISTED }: { after?: string | undefined; limit?: number | undefined }, signal?: AbortSignal): Promise<WorkspaceMessages> {
    const ended = (await this.work(sessionId, signal)).filter(({ endedAt }) => endedAt !== null);
    const left = ended.slice(ended.findIndex(({ handoverId }) => handoverId === after) + 1), items: WorkspaceMessages["items"] = [];
    let seen = 0;
    for (let chars = 0; seen < Math.min(limit, left.length); seen++) {
      const { handoverId: messageId, state, refusal: no, result, endedAt, mayHaveStarted } = left[seen]!, row = { messageId, createdAt: endedAt!, senderSessionId: sessionId };
      if ((chars += result?.text.length ?? 0) > LISTED_CHARS) break;
      const reason = no && Object.hasOwn(AGENT_HANDOVER_REFUSALS, no.reason) ? no.reason as AgentHandoverRefusal : null, why = state === "dropped" && mayHaveStarted ? OUT_OF_SIGHT : agentHandoverEnded(state, reason) ?? no?.message;
      if (result?.text) items.push({ ...row, role: "agent", text: result.text, truncated: result.cut });
      // What it had written until it was cut off is no answer. Both rows are one piece of work, so no page parts them.
      if (why || !result?.text) items.push({ ...row, role: "notice", text: why ?? "It ended without an answer.", truncated: false });
    }
    return { items, after: left[seen - 1]?.handoverId ?? after ?? null, hasMore: left.length > seen };
  }

  /** Asks again while the server is away: every one of these calls may arrive twice. */
  private async call<T>(schema: z.ZodType<T>, path: string, body: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal, making = false): Promise<T> {
    let answer: unknown;
    for (let wait = 250, until = performance.now() + this.awayMs;; wait = Math.min(wait * 2, 5_000)) {
      try { answer = await this.send(path, body, timeoutMs, signal); break; }
      catch (error) {
        signal?.throwIfAborted();
        const no = refusal(error);
        if (no) throw no;
        if (performance.now() + wait > until) throw making
          ? new WorkspaceToolError("OUTCOME_UNKNOWN", "The server can't be reached, so this work may be on its way. Call again with the same requestId: it never begins twice.", true)
          : new WorkspaceToolError("UNAVAILABLE", "The server can't be reached right now. Try again in a moment.", true);
        await sleep(wait, undefined, { signal });
      }
    }
    return schema.parse(answer);
  }
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** One number for one request of one chat, so that asking again never begins it twice. */
function numberOf(workspaceId: string, chatId: string, requestId: string): string {
  const hex = digest(["agent-handover", workspaceId, chatId, requestId]);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
