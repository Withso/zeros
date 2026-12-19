import { homedir } from "node:os";
import type {
  ContentBlock, PermissionOption, QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse,
  SessionNotification, StopReason,
} from "@zeros/protocol/agent-events";
import { remoteDecisionOption } from "@zeros/protocol/remote-agents";
import type { HostAgentEvent, HostAnswerResponse } from "./adapter";
import type { HostAgentRuntime } from "./agent-inventory";
import { verifiedExecutable } from "./pinned-executable";
import { permissionText } from "./permission-text";
import { HOST_SESSION_PROVIDERS, REMOTE_PROMPT_LIMITS, boundRemoteText } from "./operation-params";

export type HostSessionProvider = (typeof HOST_SESSION_PROVIDERS)[number];
export const isHostSessionProvider = (value: unknown): value is HostSessionProvider =>
  (HOST_SESSION_PROVIDERS as readonly unknown[]).includes(value);

/**
 * Each provider's ask-before-acting mode, named as its Local adapter reads
 * it. A session never starts in a mode the host account's provider settings
 * picked, because a person on another device answers for this one. OpenCode
 * asks before edits and commands through the permission defaults its Local
 * adapter installs.
 */
const ASK_MODE: Record<HostSessionProvider, string | null> = { claude: "default", codex: "ask", opencode: null };

/** The parts of the Local agent gateway a host's sessions use. */
export interface HostSessionGateway {
  newSession(agentId: string, opts: { cwd: string; workspaceId: string; cliBinary: string; env: Record<string, string> }):
    Promise<{ sessionId: string }>;
  prompt(agentId: string, sessionId: string, prompt: ContentBlock[], turnId?: string): Promise<{ stopReason: StopReason }>;
  cancel(agentId: string, sessionId: string): Promise<void>;
  endSession(agentId: string, sessionId: string): Promise<void>;
  answerPermission(permissionId: string, response: RequestPermissionResponse): boolean;
  answerQuestion(questionId: string, response: QuestionResponse, nativeRequestId?: string): boolean;
  dispose(): Promise<void>;
}

/** What the gateway reports, for the host to route here when it creates the gateway. */
export interface HostSessionEvents {
  onSessionUpdate(agentId: string, notification: SessionNotification): void;
  onPermissionRequest(agentId: string, permissionId: string, request: RequestPermissionRequest): void;
  onQuestionRequest(agentId: string, questionId: string, request: QuestionRequest): void;
}

/** Turns running at once on the host, and for one controller. A chat runs one. */
export const HOST_SESSION_LIMITS = Object.freeze({ host: 4, controller: 2 });
/** The longest a turn runs. */
export const HOST_TURN_BUDGET_MS = 60 * 60_000;
/** Provider sessions kept open between turns; opening one more ends the least recently used idle one. */
export const HOST_IDLE_SESSIONS = 8;
/** How long a cancelled provider has to stop before its session is ended; the chat then opens a new one. */
export const HOST_CANCEL_GRACE_MS = 10_000;
/** Reply text goes out in pieces of at most this many UTF-16 units (each well under a transcript entry), at most this often. */
const TEXT_PIECE = 16_384;
const TEXT_FLUSH_MS = 150;
/** A reply longer than this, in UTF-8 bytes, ends its turn. */
export const HOST_REPLY_MAX_BYTES = 4 * 1024 * 1024;
export const HOST_FAILED_TURN_TEXT = "The agent could not complete this request.";

interface Turn {
  chatId: string;
  turnId: string;
  provider: HostSessionProvider;
  /** The checkout the session runs in, shown as `.` in its prompts. */
  cwd: string;
  controllerId?: string;
  abort: AbortController;
  ended: Promise<void>;
  sessionId?: string;
  /** Set once the turn ends, so ending it is never taken for a cancel. */
  finished: boolean;
  grace?: ReturnType<typeof setTimeout>;
  /** Text not yet published and its timer, the bytes the turn replied, and each provider message's text so far. */
  buffer: string;
  flushTimer?: ReturnType<typeof setTimeout>;
  bytes: number;
  messages: Map<string, string>;
}

type Pending =
  | { turnId: string; kind: "permission"; options: PermissionOption[] }
  | { turnId: string; kind: "question"; request: QuestionRequest };

export type HostSessionStart = {
  chatId: string; turnId: string; provider: HostSessionProvider; cwd: string; nativeWorkspaceId: string; prompt: string;
  controllerId?: string; authorize: () => boolean;
};

/**
 * Real provider sessions for a remote host: one native session per chat,
 * through the Local agent gateway under its host policy, with the host
 * account's own provider logins. A turn starts only on the runtime the
 * inventory pinned, checked again before a session opens, and only while
 * `authorize` holds. Losing it, the run budget or the host stopping cancels
 * the turn, also while it waits on a prompt. Reply text, permission prompts
 * and questions reach the adapter as host agent events; the provider's other
 * activity is not published yet.
 */
export class HostAgentSessions {
  private readonly turns = new Map<string, Turn>();
  private readonly bySession = new Map<string, Turn>();
  private readonly sessions = new Map<string, { provider: HostSessionProvider; sessionId: string; nativeWorkspaceId: string }>();
  private readonly pending = new Map<string, Pending>();
  private stopped = false;
  private gateway: HostSessionGateway | null = null;

  /** The gateway's events, for the host to pass when it creates the gateway. */
  readonly events: HostSessionEvents = {
    onSessionUpdate: (_agentId, notification) => this.onUpdate(notification),
    onPermissionRequest: (_agentId, permissionId, request) => this.onPermission(permissionId, request),
    onQuestionRequest: (_agentId, questionId, request) => this.onQuestion(questionId, request),
  };

  /** The gateway is created with the first turn, so a host whose controllers never run an agent starts none. */
  constructor(
    private readonly createGateway: (events: HostSessionEvents) => HostSessionGateway,
    private readonly runtime: (provider: HostSessionProvider) => HostAgentRuntime | undefined,
    private readonly emit: (event: HostAgentEvent) => void,
    private readonly verify: (file: { executable: string; sha256: string }) => void = file => { verifiedExecutable(file); },
    private readonly home: string = homedir(),
  ) {}

  /**
   * Starts the turn when every check here passes and `authorize`, which must
   * not run Git, holds after them. The session opens in the background: a
   * failure there ends the turn with a fixed message.
   */
  start(input: HostSessionStart): boolean {
    const { chatId, turnId, provider, controllerId } = input;
    if (this.stopped || this.turns.has(chatId) || this.turns.size >= HOST_SESSION_LIMITS.host) return false;
    if (controllerId && [...this.turns.values()].filter(turn => turn.controllerId === controllerId).length >= HOST_SESSION_LIMITS.controller)
      return false;
    const runtime = this.runtime(provider);
    if (!runtime || !input.authorize()) return false;
    const turn: Turn = {
      chatId, turnId, provider, cwd: input.cwd, ...(controllerId ? { controllerId } : {}), abort: new AbortController(), ended: Promise.resolve(), finished: false,
      buffer: "", bytes: 0, messages: new Map(),
    };
    this.turns.set(chatId, turn);
    turn.ended = this.run(turn, input, runtime).finally(() => {
      if (this.turns.get(chatId) === turn) this.turns.delete(chatId);
      if (turn.sessionId && this.bySession.get(turn.sessionId) === turn) this.bySession.delete(turn.sessionId);
      for (const [id, pending] of this.pending) if (pending.turnId === turnId) this.pending.delete(id);
    });
    return true;
  }

  /** Cancels exactly this turn of the chat. False when it isn't running or is already ending. */
  cancel(chatId: string, turnId: string): boolean {
    const turn = this.turns.get(chatId);
    if (!turn || turn.turnId !== turnId || turn.abort.signal.aborted) return false;
    turn.abort.abort();
    return true;
  }

  /** Whether a prompt from these sessions waits on this provider request id. */
  owns(providerRequestId: string): boolean {
    return this.pending.has(providerRequestId);
  }

  /** Delivers the turn owner's answer to the provider. False when nothing waits for it. */
  answer(providerRequestId: string, kind: "permission" | "question", response: HostAnswerResponse): boolean {
    const pending = this.pending.get(providerRequestId);
    if (!pending || pending.kind !== kind || !this.gateway) return false;
    if (pending.kind === "permission") {
      if (!("decision" in response)) return false;
      this.pending.delete(providerRequestId);
      // Only a once-only choice is ever selected. A provider that offered none for this answer is told no.
      const optionId = remoteDecisionOption(pending.options, response.decision);
      return this.gateway.answerPermission(providerRequestId,
        optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } });
    }
    if (!("text" in response)) return false;
    this.pending.delete(providerRequestId);
    return this.gateway.answerQuestion(providerRequestId, questionAnswer(pending.request, response.text), pending.request.nativeRequestId);
  }

  /** Cancels every turn and ends every session; nothing starts afterwards. */
  async stop(): Promise<void> {
    this.stopped = true;
    const turns = [...this.turns.values()];
    for (const turn of turns) turn.abort.abort();
    await Promise.allSettled(turns.map(turn => turn.ended));
    const gateway = this.gateway;
    if (!gateway) return;
    await Promise.allSettled([...this.sessions.values()].map(session => gateway.endSession(session.provider, session.sessionId)));
    this.sessions.clear();
    await gateway.dispose();
  }

  private async run(turn: Turn, input: HostSessionStart, runtime: HostAgentRuntime): Promise<void> {
    const { signal } = turn.abort;
    const allowed = () => {
      if (signal.aborted) return false;
      try {
        if (input.authorize()) return true;
      } catch {
        // A grant store that fails ends the turn like a lost grant.
      }
      turn.abort.abort();
      return false;
    };
    const monitor = setInterval(allowed, 1_000);
    const budget = setTimeout(() => turn.abort.abort(), HOST_TURN_BUDGET_MS);
    let complete = false;
    let failed = false;
    try {
      const gateway = (this.gateway ??= this.createGateway(this.events));
      const sessionId = await this.openSession(gateway, turn, input, runtime);
      if (!allowed()) return;
      turn.sessionId = sessionId;
      this.bySession.set(sessionId, turn);
      const prompt = gateway.prompt(turn.provider, sessionId, [{ type: "text", text: input.prompt }], turn.turnId);
      // A provider that outlives its grace period settles after the turn has ended.
      prompt.catch(() => undefined);
      const response = await Promise.race([prompt, this.cancelled(gateway, turn, sessionId)]);
      complete = response?.stopReason === "end_turn" && allowed();
    } catch {
      failed = !signal.aborted;
    } finally {
      turn.finished = true;
      clearInterval(monitor);
      clearTimeout(budget);
      if (turn.grace) clearTimeout(turn.grace);
      turn.abort.abort();
      this.flush(turn);
      if (failed) this.publish(turn, { kind: "text", turnId: turn.turnId, text: HOST_FAILED_TURN_TEXT });
      this.publish(turn, { kind: "done", turnId: turn.turnId, stopReason: complete ? "end_turn" : "cancelled" });
    }
  }

  /** The chat's session, opened on the pinned runtime once the file is proven to still be the one pinned. */
  private async openSession(gateway: HostSessionGateway, turn: Turn, input: HostSessionStart, runtime: HostAgentRuntime): Promise<string> {
    const existing = this.sessions.get(turn.chatId);
    if (existing) {
      this.sessions.delete(turn.chatId);
      if (existing.provider === turn.provider && existing.nativeWorkspaceId === input.nativeWorkspaceId) {
        // Most recently used last.
        this.sessions.set(turn.chatId, existing);
        return existing.sessionId;
      }
      void gateway.endSession(existing.provider, existing.sessionId).catch(() => undefined);
    }
    this.endIdleBeyond(gateway, HOST_IDLE_SESSIONS - 1);
    this.verify(runtime);
    const mode = ASK_MODE[turn.provider];
    const { sessionId } = await gateway.newSession(turn.provider, {
      cwd: input.cwd, workspaceId: input.nativeWorkspaceId, cliBinary: runtime.executable,
      env: mode ? { ZEROS_PERMISSION_MODE: mode } : {},
    });
    if (this.stopped) {
      await gateway.endSession(turn.provider, sessionId).catch(() => undefined);
      throw new Error("The host is stopping.");
    }
    this.sessions.set(turn.chatId, { provider: turn.provider, sessionId, nativeWorkspaceId: input.nativeWorkspaceId });
    return sessionId;
  }

  /** Ends the least recently used sessions with no running turn until at most `keep` remain. */
  private endIdleBeyond(gateway: HostSessionGateway, keep: number): void {
    for (const [chatId, session] of this.sessions) {
      if (this.sessions.size <= keep) return;
      if (this.turns.has(chatId)) continue;
      this.sessions.delete(chatId);
      void gateway.endSession(session.provider, session.sessionId).catch(() => undefined);
    }
  }

  /**
   * Settles once the turn is cancelled and its provider has not stopped within
   * the grace period. The session is then ended, and the chat's next turn opens a new one.
   */
  private cancelled(gateway: HostSessionGateway, turn: Turn, sessionId: string): Promise<undefined> {
    return new Promise(resolve => {
      const onAbort = () => {
        if (turn.finished) return;
        void gateway.cancel(turn.provider, sessionId).catch(() => undefined);
        turn.grace = setTimeout(() => {
          if (this.sessions.get(turn.chatId)?.sessionId === sessionId) this.sessions.delete(turn.chatId);
          void gateway.endSession(turn.provider, sessionId).catch(() => undefined);
          resolve(undefined);
        }, HOST_CANCEL_GRACE_MS);
      };
      if (turn.abort.signal.aborted) onAbort();
      else turn.abort.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private publish(turn: Turn, event: HostAgentEvent): void {
    try {
      this.emit(event);
    } catch {
      // Delivery may already have recorded the event: stop the provider without retrying it.
      turn.abort.abort();
    }
  }

  private flush(turn: Turn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer);
    turn.flushTimer = undefined;
    while (turn.buffer) {
      let piece = turn.buffer.slice(0, TEXT_PIECE);
      // A piece never ends in half a surrogate pair.
      if (piece.length < turn.buffer.length && /[\uD800-\uDBFF]$/.test(piece)) piece = piece.slice(0, -1);
      turn.buffer = turn.buffer.slice(piece.length);
      this.publish(turn, { kind: "text", turnId: turn.turnId, text: piece });
    }
  }

  /** The running turn this session's activity belongs to. Late activity of an earlier or cancelled turn belongs to none. */
  private activeTurn(sessionId: string, turnId?: string): Turn | undefined {
    const turn = this.bySession.get(sessionId);
    return turn && !turn.abort.signal.aborted && (!turnId || turnId === turn.turnId) ? turn : undefined;
  }

  private onUpdate({ sessionId, turnId, update }: SessionNotification): void {
    // A subagent's text belongs to its task, which the host doesn't publish yet.
    if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text" || update.parentToolId) return;
    const turn = this.activeTurn(sessionId, turnId);
    if (!turn) return;
    let text = update.content.text;
    const id = update.messageId;
    if (id) {
      const before = turn.messages.get(id) ?? "";
      if (update.textMode === "replace") {
        // Published text can't be taken back: only a replacement that extends it adds anything.
        if (!text.startsWith(before)) return;
        turn.messages.set(id, text);
        text = text.slice(before.length);
      } else turn.messages.set(id, before + text);
    }
    if (!text) return;
    turn.bytes += Buffer.byteLength(text, "utf8");
    if (turn.bytes > HOST_REPLY_MAX_BYTES) {
      turn.abort.abort();
      return;
    }
    turn.buffer += text;
    if (turn.buffer.length >= TEXT_PIECE) this.flush(turn);
    else turn.flushTimer ??= setTimeout(() => this.flush(turn), TEXT_FLUSH_MS);
  }

  private onPermission(permissionId: string, request: RequestPermissionRequest): void {
    // Already decided by the provider's own rules: nothing to ask.
    if (request.autoResolution) return;
    const turn = this.activeTurn(request.sessionId);
    if (!turn) {
      this.gateway?.answerPermission(permissionId, { outcome: { outcome: "cancelled" } });
      return;
    }
    this.flush(turn);
    this.pending.set(permissionId, { turnId: turn.turnId, kind: "permission", options: request.options });
    // What the person approves is the action itself, not the model's account of it.
    const title = permissionText(request, { checkout: turn.cwd, home: this.home }, REMOTE_PROMPT_LIMITS.title);
    this.publish(turn, {
      kind: "permission", turnId: turn.turnId, providerRequestId: permissionId, title,
    });
  }

  private onQuestion(questionId: string, request: QuestionRequest): void {
    // A question answered with the next prompt has nothing waiting for an answer here.
    if (!request.blocking) return;
    const turn = this.activeTurn(request.sessionId);
    const [question] = request.questions;
    // One question at a time, answered with text. Anything else is dismissed and the provider goes on without it.
    if (!turn || request.questions.length !== 1 || !question || question.secret) {
      this.gateway?.answerQuestion(questionId, { outcome: { outcome: "dismissed" } }, request.nativeRequestId);
      return;
    }
    this.flush(turn);
    this.pending.set(questionId, { turnId: turn.turnId, kind: "question", request });
    const choices = question.options.map(option => option.label.trim()).filter(Boolean);
    const prompt = [question.prompt.trim(), ...(choices.length ? [`Choices: ${choices.join(", ")}`] : [])].join("\n");
    this.publish(turn, {
      kind: "question", turnId: turn.turnId, providerRequestId: questionId, prompt: boundRemoteText(prompt, REMOTE_PROMPT_LIMITS.prompt),
      ...(request.expiresAt !== undefined ? { deadline: request.expiresAt } : {}),
    });
  }
}

/** A text answer to a one-question request: the choice it names, else free text where the question takes it, else dismissed. */
export function questionAnswer(request: QuestionRequest, text: string): QuestionResponse {
  const question = request.questions[0];
  if (!question) return { outcome: { outcome: "dismissed" } };
  const wanted = text.trim().toLowerCase();
  const option = question.options.find(choice => choice.label.trim().toLowerCase() === wanted);
  if (option) return { outcome: { outcome: "answered", answers: [{ questionId: question.id, selectedOptionIds: [option.id] }] } };
  if ((question.allowOther || !question.options.length) && wanted)
    return { outcome: { outcome: "answered", answers: [{ questionId: question.id, selectedOptionIds: [], freeText: text.trim() }] } };
  return { outcome: { outcome: "dismissed" } };
}
