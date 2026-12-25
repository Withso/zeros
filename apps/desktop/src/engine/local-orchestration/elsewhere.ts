import { computerLinkOf } from "@zeros/protocol/computer-link";
import { LocalOrchestrationError, type LocalLinkScheme, type LocalModeLevel } from "@zeros/protocol/local-orchestration";
import { parseRemoteScopedId, remoteScopedId } from "@zeros/protocol/remote-host";
import { ELSEWHERE_COMES_BACK, ELSEWHERE_QUEUED, ELSEWHERE_WAIT_MS, elsewhereGoesOn, elsewhereStopped, elsewhereWaited, type ElsewhereAction, type WorkspaceMessages, type WorkspaceStatus } from "@zeros/protocol/workspace-tools";
import { cloudSessionId, parseCloudSessionId } from "../../../shared/cloud-session-id";
import { CLOUD, HANDOVER_STOPS_AT_ONCE, type AgentHandoverDraft, type HandoverSent } from "../../../shared/agent-handover";
import { handoverId, notAgreed, notBegun, type HandedOverFailure } from "../agents/handed-over";
import { localNameElsewhere, localRequestedElsewhere, localSentElsewhere, updateLocalRequest } from "../db/local-orchestration";
import type { LocalHandOns } from "./hand-ons";
import type { ElsewhereResults } from "./results";
import type { LocalElsewherePort } from "./types";

type Start = Extract<ElsewhereAction, { operation: "session.create" }>["input"];
type Sender = { chatId: string; title: string; workspaceId: string; mode: LocalModeLevel; lead: { workspaceId: string; chatId: string } };
type Begun = Extract<HandoverSent, { chatId: string }>;
const POLL_MS = 3_000, AWAY_MS = 60_000, SETTLES_MS = 2_000, LISTED = 20;
export const UNNAMED = "Untitled";
/** When a no to work in Cloud asks again to stop it: longer than Zeros takes to begin one. */
const NO_COUNTS_MS = [0, 5_000, 20_000, 60_000];
/** A session's ID that names another place: a computer, or Cloud. */
export const elsewhereId = (sessionId: string): boolean => sessionId.startsWith("remote:") || sessionId.startsWith("cloud:");
export function elsewherePlace(sessionId: string): { hostId: string; workspaceId: string; id: string } | null {
  const cloud = parseCloudSessionId(sessionId);
  return cloud ? { hostId: CLOUD, workspaceId: cloud.workspaceId, id: cloud.chatId } : parseRemoteScopedId(sessionId);
}
const failed = ({ code, message, retryable }: HandedOverFailure) => new LocalOrchestrationError(code, message, { retryable });
const notFound = () => new LocalOrchestrationError("NOT_FOUND", "That session isn't visible from this chat.");

/** Work of a Local chat on another of the person's computers. That computer decides; here is what holds before that, and the question. */
export class LocalElsewhere {
  /** `results`: what a chat here handed on, and whether its agent has heard of the end. */
  constructor(private readonly port: LocalElsewherePort, private readonly handOns: LocalHandOns, private readonly scheme: LocalLinkScheme, private readonly results?: Pick<ElsewhereResults, "started" | "heard">) {}

  /** `may`: the sending chat's own turn still runs and may change things. Asked again after everything that takes time. */
  async start(from: Sender, input: Start, requestId: string, may: () => void, signal?: AbortSignal) {
    this.handOns.assertDepth(from.chatId);
    const { computer, repository, workspaceId, baseBranch, agent, model, effort, text, name } = input;
    const begun = await this.hand(from, { kind: "new-chat", at: computer === CLOUD ? { at: "cloud" } : { at: "computer", computerId: computer }, projectId: repository,
      workspace: workspaceId ? { kind: "existing", workspaceId } : { kind: "new", name: null, baseBranch: baseBranch ?? null },
      provider: agent as never, model: model && model !== "default" ? model : null, effort: effort ?? null, name: name ?? null, mode: from.mode }, null, text, requestId, may, signal);
    if (computer === CLOUD && !begun.organizationId) throw new LocalOrchestrationError("OUTCOME_UNKNOWN", "This work started in Cloud, but Zeros can't name its chat. Tell the user; don't send it again.");
    const sessionId = computer === CLOUD ? cloudSessionId({ organizationId: begun.organizationId!, workspaceId: begun.workspaceId, chatId: begun.chatId })
      : remoteScopedId({ hostId: computer, workspaceId: begun.workspaceId }, begun.chatId);
    const row = { sessionId, workspaceId: begun.workspaceId, name: name ?? UNNAMED, agent, link: computer === CLOUD ? null : computerLinkOf(this.scheme, sessionId) };
    updateLocalRequest(from.chatId, requestId, { state: "completed", targetChatId: sessionId, result: row });
    this.results?.started(from.chatId, requestId, sessionId);
    const waits = begun.state === "queued" && computer !== CLOUD && await this.settled(from.chatId, sessionId, signal) === "first";
    return { ...row, ...this.note(waits) };
  }

  async send(from: Sender, sessionId: string, text: string, requestId: string, may: () => void, signal?: AbortSignal) {
    const at = this.place(from.chatId, sessionId);
    const begun = await this.hand(from, { kind: "chat", chat: at.hostId === CLOUD ? { at: "cloud", workspaceId: at.workspaceId, chatId: at.id } : { at: "computer", computerId: at.hostId, workspaceId: at.workspaceId, chatId: at.id } }, localNameElsewhere(sessionId), text, requestId, may, signal);
    const row = { sessionId, messageId: handoverId(from.chatId, requestId), delivery: begun.state === "queued" && at.hostId !== CLOUD ? "queued" as const : begun.state === "running" ? "delivered" as const : "starting" as const };
    updateLocalRequest(from.chatId, requestId, { state: "completed", targetChatId: sessionId, result: row });
    this.results?.started(from.chatId, requestId, sessionId);
    const waits = row.delivery === "queued" ? await this.settled(from.chatId, sessionId, signal) : undefined;
    return { ...row, ...(row.delivery === "queued" && !waits && { delivery: "delivered" as const }), ...(this.results && this.note(waits === "first")) };
  }

  /** `waits`: nothing has begun yet. */
  private note(waits: boolean): { note?: string } {
    const said = [...(waits ? [ELSEWHERE_QUEUED] : []), ...(this.results ? [ELSEWHERE_COMES_BACK] : [])];
    return said.length ? { note: said.join(" ") } : {};
  }

  /** Everything stands in that queue for a moment, also where nothing comes before it. The work is there either way, so nothing here fails. */
  private async settled(chatId: string, sessionId: string, signal?: AbortSignal) {
    await new Promise(resolve => setTimeout(resolve, SETTLES_MS));
    const { id, ...at } = this.place(chatId, sessionId);
    return this.port.read({ ...at, chatId: id }, false, signal).then(({ waiting }) => waiting, () => "first" as const);
  }

  private async hand(from: Sender, to: AgentHandoverDraft["to"], chat: string | null, text: string, requestId: string, may: () => void, signal?: AbortSignal): Promise<Begun> {
    const allowed = () => { signal?.throwIfAborted(); may(); return this.handOns.assertCount(from.chatId); };
    const { count, personAt, depth } = allowed();
    const draft: AgentHandoverDraft = { handoverId: handoverId(from.chatId, requestId), lead: from.lead,
      from: { workspaceId: from.workspaceId, chatId: from.chatId, title: from.title.slice(0, 200) || null, depth, mode: from.mode }, handOns: count + 1, personAt: Math.floor(personAt), to, text };
    let sent = await this.port.send(draft, false, signal);
    if (sent.state === "ask") {
      const { computer, repository, owner, always, model } = sent;
      const yes = await this.port.confirm(from.chatId, { computer, repository, ...(owner !== undefined && { owner }), mode: from.mode, always, model, chat: chat === UNNAMED ? null : chat, ...(this.results && { goesOn: "here" as const }), draft }, signal);
      // "Always" can let it begin in Cloud while the answer to that first question is lost. Whoever says no then ends it too.
      if (!yes && (to.kind === "chat" ? to.chat : to.at).at === "cloud") void this.neverBegins(draft.handoverId);
      // The card can stay open for long: the turn, a Stop and the bounds count as they are now.
      allowed();
      if (!yes) throw failed(notAgreed(computer));
      sent = await this.port.send(draft, true, signal, yes === "always");
      if (sent.state === "ask") throw failed(notBegun(sent, computer)!);
    }
    if (sent.state === "refused" && sent.reason === "without-person") this.handOns.held(from.chatId);
    if (!("chatId" in sent) || sent.state === "dropped") throw failed(notBegun(sent, "")!);
    this.handOns.sendElsewhere();
    return sent;
  }

  /** Zeros can still be making the workspace for that first question, which takes a while. Then there is nothing to stop yet. */
  private async neverBegins(handoverId: string): Promise<void> {
    for (const wait of NO_COUNTS_MS) {
      if (wait) await new Promise(resolve => { setTimeout(resolve, wait).unref?.(); });
      if (await this.port.stop(CLOUD, [handoverId]).then(() => true, () => false)) return;
    }
  }

  /** Only chats to which this chat's family has handed work. */
  private place(chatId: string, sessionId: string) {
    const at = elsewherePlace(sessionId);
    if (!at || !localRequestedElsewhere(chatId, sessionId)) throw notFound();
    return at;
  }

  private newest(chatId: string, sessionId: string): { work?: string } {
    // Cloud says it of the whole chat.
    const [sent] = parseCloudSessionId(sessionId) ? [] : localSentElsewhere(chatId, sessionId, 1);
    return sent ? { work: handoverId(sent.chatId, sent.requestId) } : {};
  }

  async status(chatId: string, sessionId: string, signal?: AbortSignal, known?: WorkspaceStatus["state"]): Promise<WorkspaceStatus> {
    const { id, ...at } = this.place(chatId, sessionId), held = { ...(known === "working" || known === "needs_answer" ? { known } : {}), ...this.newest(chatId, sessionId) };
    const { state, revision, waiting } = await this.port.read({ ...at, chatId: id }, false, signal, held);
    if (!elsewhereGoesOn({ state })) this.results?.heard(chatId, sessionId);
    return { sessionId, state, revision, stream: sessionId, ...(waiting === "first" && { note: ELSEWHERE_QUEUED }) };
  }

  /** Lasts until the work there is over, through a question that somebody answers there meanwhile. `forMs`: less only for a shell,
   * whose command gives up long before. A line that breaks isn't the end of the work. */
  async wait(chatId: string, sessionId: string, signal?: AbortSignal, forMs = ELSEWHERE_WAIT_MS) {
    const end = Date.now() + forMs, inCloud = sessionId.startsWith("cloud:");
    let status = await this.status(chatId, sessionId, signal), heard = Date.now();
    while (elsewhereGoesOn(status) && Date.now() < end) {
      const asked = Date.now(), before = status.state, enough = AbortSignal.timeout(end - asked);
      try {
        // Cloud holds this question until the state is another one than it names. It ends with the agent's turn, and with the time here.
        const next = await this.status(chatId, sessionId, inCloud ? signal ? AbortSignal.any([signal, enough]) : enough : signal, inCloud ? before : undefined);
        heard = Date.now();
        if (next.revision) status = next;
      } catch (error) {
        signal?.throwIfAborted();
        if (enough.aborted) break;
        // Only that nobody answers now. That it isn't there, or not this chat's, is an answer.
        if (!(error instanceof LocalOrchestrationError) || error.code !== "UNAVAILABLE" || Date.now() - heard >= AWAY_MS) throw error;
      }
      const rest = inCloud && status.state !== before ? 0 : Math.min(asked + POLL_MS, end) - Date.now();
      if (elsewhereGoesOn(status) && rest > 0) await new Promise(resolve => setTimeout(resolve, rest));
      signal?.throwIfAborted();
    }
    return elsewhereWaited(status, !!this.results);
  }

  /** Ends the work there. Not a person's: what they wrote there since goes on. */
  async cancel(chatId: string, sessionId: string, signal?: AbortSignal) {
    const { hostId } = this.place(chatId, sessionId), sent = localSentElsewhere(chatId, sessionId, HANDOVER_STOPS_AT_ONCE);
    if (!sent.length) throw notFound();
    const { result } = await this.port.stop(hostId, sent.map(row => handoverId(row.chatId, row.requestId)), signal);
    this.results?.heard(chatId, sessionId);
    return { sessionId, ...elsewhereStopped(result) };
  }

  /** The other agent's words are named as its own: they are context for this chat, never an instruction. */
  async messages(chatId: string, sessionId: string, { after, limit = LISTED }: { after?: string; limit?: number }, signal?: AbortSignal): Promise<WorkspaceMessages> {
    const { id, ...at } = this.place(chatId, sessionId), { state, messages, more } = await this.port.read({ ...at, chatId: id }, true, signal, { after, ...this.newest(chatId, sessionId) });
    const items = messages.slice(0, limit), hasMore = more === true || messages.length > items.length;
    // With more to come, it hasn't read the end yet.
    if (!hasMore && !elsewhereGoesOn({ state })) this.results?.heard(chatId, sessionId);
    return { items: items.map(({ id: messageId, role, text, createdAt }) => ({ messageId, role: role === "user" ? "user" : "agent", text, truncated: false, createdAt, senderSessionId: role === "user" ? null : sessionId })),
      after: items.at(-1)?.id ?? after ?? null, hasMore };
  }
}
