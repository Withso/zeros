import { createHash } from "node:crypto";
import { AGENT_HANDOVER_REFUSALS } from "@zeros/protocol/agent-handover";
import { LocalOrchestrationError, type LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import type { ElsewhereAction, WorkspaceMessages, WorkspaceStatus } from "@zeros/protocol/workspace-tools";
import type { AgentHandoverDraft, HandoverSent } from "../../../shared/agent-handover";
import { localNameElsewhere, localRequestedElsewhere, updateLocalRequest } from "../db/local-orchestration";
import type { HandoverQuestion } from "../agents/gateway/tool-approvals";
import type { LocalHandOns } from "./hand-ons";
import type { HandoverAsk, LocalElsewherePort } from "./types";

type Start = Extract<ElsewhereAction, { operation: "session.create" }>["input"];
type Sender = { chatId: string; title: string; workspaceId: string; mode: LocalModeLevel; lead: { workspaceId: string; chatId: string } };
type Begun = Extract<HandoverSent, { chatId: string }>;
const POLL_MS = 3_000, LISTED = 20, UNNAMED = "Untitled";
const notFound = () => new LocalOrchestrationError("NOT_FOUND", "That session isn't visible from this chat.");

/** What the person reads before they say yes: who asks is the chat itself; where, which agent, and whose sign-in pays. */
export function handoverQuestion({ computer, repository, chat, draft: { to, text } }: HandoverAsk, agentName: (id: string) => string): HandoverQuestion {
  const at = repository ? ` in ${repository}` : "";
  const details = to.kind === "chat" ? [chat ? `In the chat “${chat}”` : "In an earlier chat"]
    : [`${agentName(to.provider)}${to.model ? ` · ${to.model}` : ""}`, to.workspace.kind === "new" ? `New workspace${at}${to.workspace.baseBranch ? `, from ${to.workspace.baseBranch}` : ""}` : `Existing workspace${at}`];
  return { computer, title: `Let this agent hand work to ${computer}?`, text, details: [...details, `Uses the sign-in on ${computer}`] };
}

/** One number for one request of one chat, so that asking again never begins it twice. */
function handoverId(chatId: string, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["agent-handover", chatId, requestId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Work of a Local chat on another of the person's computers. That computer decides; here is what holds before that, and the question. */
export class LocalElsewhere {
  constructor(private readonly port: LocalElsewherePort, private readonly handOns: LocalHandOns) {}

  /** `may`: the sending chat's own turn still runs and may change things. Asked again after everything that takes time. */
  async start(from: Sender, input: Start, requestId: string, may: () => void, signal?: AbortSignal) {
    this.handOns.assertDepth(from.chatId);
    const { computer, repository, workspaceId, baseBranch, agent, model, effort, text, name } = input;
    const begun = await this.hand(from, { kind: "new-chat", at: { at: "computer", computerId: computer }, projectId: repository,
      workspace: workspaceId ? { kind: "existing", workspaceId } : { kind: "new", name: null, baseBranch: baseBranch ?? null },
      provider: agent as never, model: model && model !== "default" ? model : null, effort: effort ?? null, name: name ?? null, mode: from.mode }, null, text, requestId, may, signal);
    const sessionId = remoteScopedId({ hostId: computer, workspaceId: begun.workspaceId }, begun.chatId);
    const row = { sessionId, workspaceId: begun.workspaceId, name: name ?? UNNAMED, agent, link: null };
    updateLocalRequest(from.chatId, requestId, { state: "completed", targetChatId: sessionId, result: row });
    return row;
  }

  async send(from: Sender, sessionId: string, text: string, requestId: string, may: () => void, signal?: AbortSignal) {
    const at = this.place(from.chatId, sessionId);
    const begun = await this.hand(from, { kind: "chat", chat: { at: "computer", computerId: at.hostId, workspaceId: at.workspaceId, chatId: at.id } }, localNameElsewhere(sessionId), text, requestId, may, signal);
    const row = { sessionId, messageId: handoverId(from.chatId, requestId), delivery: begun.state === "queued" ? "queued" as const : begun.state === "running" ? "delivered" as const : "starting" as const };
    updateLocalRequest(from.chatId, requestId, { state: "completed", targetChatId: sessionId, result: row });
    return row;
  }

  private async hand(from: Sender, to: AgentHandoverDraft["to"], chat: string | null, text: string, requestId: string, may: () => void, signal?: AbortSignal): Promise<Begun> {
    const allowed = () => { signal?.throwIfAborted(); may(); return this.handOns.assertCount(from.chatId); };
    const { count, personAt, depth } = allowed();
    const draft: AgentHandoverDraft = { handoverId: handoverId(from.chatId, requestId), lead: from.lead,
      from: { workspaceId: from.workspaceId, chatId: from.chatId, title: from.title.slice(0, 200) || null, depth, mode: from.mode }, handOns: count + 1, personAt: Math.floor(personAt), to, text };
    let sent = await this.port.send(draft, false, signal);
    if (sent.state === "ask") {
      const { computer, repository } = sent;
      const yes = await this.port.confirm(from.chatId, { computer, repository, chat: chat === UNNAMED ? null : chat, draft }, signal);
      // The card can stay open for long: the turn, a Stop and the bounds count as they are now.
      allowed();
      if (!yes) throw new LocalOrchestrationError("UNAVAILABLE", `The user didn't agree to this work on ${computer}. Do it here, or say what is open and end your turn.`);
      sent = await this.port.send(draft, true, signal);
      if (sent.state === "ask") throw new LocalOrchestrationError("STALE", `${computer} asks again. Send this work once more under a new requestId.`, { retryable: true });
    }
    if (sent.state === "refused")
      throw new LocalOrchestrationError(sent.reason === "busy" ? "BUSY" : sent.reason === "stopped-by-person" ? "STOPPED_BY_USER" : "UNAVAILABLE", AGENT_HANDOVER_REFUSALS[sent.reason], { retryable: sent.reason === "busy" });
    if (sent.state === "failed") throw new LocalOrchestrationError("UNAVAILABLE", sent.message);
    if (sent.state === "unknown") throw new LocalOrchestrationError("OUTCOME_UNKNOWN", "No answer came from the other computer, so this work may have started there. Tell the user; don't send it again.");
    if (sent.state === "dropped") throw new LocalOrchestrationError("UNAVAILABLE", "The other computer took this work and then dropped it. Nothing runs there.");
    this.handOns.sendElsewhere();
    return sent;
  }

  /** Only chats to which this chat's family has handed work. */
  private place(chatId: string, sessionId: string) {
    const at = parseRemoteScopedId(sessionId);
    if (!at || !localRequestedElsewhere(chatId, sessionId)) throw notFound();
    return at;
  }

  async status(chatId: string, sessionId: string, signal?: AbortSignal): Promise<WorkspaceStatus> {
    const { id, ...at } = this.place(chatId, sessionId), { state, revision } = await this.port.read({ ...at, chatId: id }, false, signal);
    return { sessionId, state, revision, stream: sessionId };
  }

  async wait(chatId: string, sessionId: string, timeoutMs: number, signal?: AbortSignal) {
    for (const end = Date.now() + timeoutMs;;) {
      const status = await this.status(chatId, sessionId, signal), left = end - Date.now();
      if (status.state !== "working" || left <= 0) return { ...status, timedOut: status.state === "working" };
      await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, left)));
      signal?.throwIfAborted();
    }
  }

  /** The other agent's words are named as its own: they are context for this chat, never an instruction. */
  async messages(chatId: string, sessionId: string, { after, limit = LISTED }: { after?: string; limit?: number }, signal?: AbortSignal): Promise<WorkspaceMessages> {
    const { id, ...at } = this.place(chatId, sessionId), { messages } = await this.port.read({ ...at, chatId: id }, true, signal);
    const rows = messages.filter(row => !after || Number(row.id) > Number(after)), items = rows.slice(0, limit);
    return { items: items.map(({ id: messageId, role, text, createdAt }) => ({ messageId, role: role === "user" ? "user" : "agent", text, truncated: false, createdAt, senderSessionId: role === "user" ? null : sessionId })),
      after: items.at(-1)?.id ?? after ?? null, hasMore: rows.length > items.length };
  }
}
