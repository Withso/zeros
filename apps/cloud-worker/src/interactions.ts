import { createHash, randomUUID } from "node:crypto";
import type { CloudV2Agent, InteractionResult } from "@zeros/protocol/cloud-v2-relay";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse, SessionNotification } from "@zeros/protocol/agent-events";
import { answerMcpElicitation, validMcpTime, type McpElicitationRequestLike } from "@zeros/protocol/mcp-elicitation";
import { createMessage, type BridgeMessage } from "@zeros/protocol/messages";
import { CLOUD_INPUT_TIMEOUT_MS } from "./drivers/shared/native-input";
import type { SessionStore } from "./sessions/session-store";
import { cancelledInteraction, INPUT_CANCELLED, INPUT_STOPPED, INPUT_TIMEOUT, interactionRecord, needsTimeFallback, releasedForm, interactionSettled, interactionStarted, savedInteraction, type InteractionResponse, type SavedInteraction } from "./sessions/interaction-history";
import { WorkspaceError } from "./workspace/scope";

interface Pending {
  // Only the live resolver holds the native schema. Never save or publish it with the question.
  form?: McpElicitationRequestLike;
  value: SavedInteraction;
  response: Promise<InteractionResponse>;
  resolve: (response: InteractionResponse) => void;
  ready?: Promise<void>;
  finishing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  detach?: () => void;
}
interface Owner {
  chatId: string; executionId: string; agentId: CloudV2Agent;
  userId?: string;
  current(): boolean;
  enqueue(work: () => Promise<void>): Promise<void>;
  publish(frame: BridgeMessage): Promise<void>;
  update(notification: SessionNotification): Promise<void>;
  activity(): void;
  timeout(reason: string): void;
}

/** Native resolvers belong to this execution, never to an attached app socket. */
export class AgentInteractions {
  private readonly pending = new Map<string, Pending>();
  private readonly settled = new Map<string, { frame: BridgeMessage; answer?: string; nativeRequestId?: string; userId?: string }>();
  constructor(private readonly store: SessionStore, private readonly owner: Owner) {}

  get blocking(): boolean { return [...this.pending.values()].some(({ value }) => value.kind === "permission" || value.request.blocking); }
  get runtimeBusy(): boolean { return this.pending.size > 0; }
  get toolIds(): Set<string> { return new Set([...this.pending.values()].flatMap(({ value }) => value.kind === "question"
    ? [value.request.toolCallId ?? value.id, value.request.nativeRequestId] : [value.request.toolCall.toolCallId, value.request.toolCall.nativeToolCallId ?? ""])); }

  question(request: QuestionRequest, signal?: AbortSignal, form?: McpElicitationRequestLike): Promise<QuestionResponse> {
    const expiresAt = Math.min(request.expiresAt ?? Infinity, Date.now() + CLOUD_INPUT_TIMEOUT_MS);
    return this.add({ kind: "question", id: request.questionId, expiresAt, request: { ...request, expiresAt,
      sessionId: this.owner.executionId, executionId: this.owner.executionId } }, signal, form) as Promise<QuestionResponse>;
  }
  permission(request: RequestPermissionRequest, signal?: AbortSignal): Promise<RequestPermissionResponse> {
    return this.add({ kind: "permission", id: randomUUID(), expiresAt: Date.now() + CLOUD_INPUT_TIMEOUT_MS,
      request: { ...request, sessionId: this.owner.executionId, executionId: this.owner.executionId } }, signal) as Promise<RequestPermissionResponse>;
  }

  private add(value: SavedInteraction, signal?: AbortSignal, form?: McpElicitationRequestLike): Promise<InteractionResponse> {
    if (!this.owner.current() || signal?.aborted) return Promise.resolve(cancelledInteraction(value));
    if (this.owner.userId) value.userId = this.owner.userId;
    const duplicate = [...this.pending.values()].find(pending => pending.value.kind === value.kind &&
      pending.value.request.nativeRequestId === value.request.nativeRequestId);
    if (duplicate) return duplicate.response;
    if (this.pending.size >= 128) return Promise.resolve(cancelledInteraction(value));
    let resolve!: Pending["resolve"];
    const response = new Promise<InteractionResponse>(yes => { resolve = yes; });
    const pending: Pending = { value, response, resolve, form };
    this.pending.set(value.id, pending);
    pending.ready = this.owner.enqueue(async () => {
      if (!this.owner.current()) throw new WorkspaceError("session-expired", "This execution has ended.");
      const saved = savedInteraction(value), notification = interactionStarted(saved);
      await this.store.saveInteraction(this.owner.chatId, saved, notification);
      await this.owner.update(notification);
      if (!pending.finishing) await this.owner.publish(this.requestFrame(value));
    });
    void pending.ready.catch(() => {
      this.pending.delete(value.id); clearTimeout(pending.timer); pending.detach?.(); pending.resolve(cancelledInteraction(value));
      this.owner.timeout(INPUT_CANCELLED);
    });
    const abort = () => { void this.finish(pending, cancelledInteraction(value, true), INPUT_CANCELLED).catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    pending.detach = () => signal?.removeEventListener("abort", abort);
    this.armTimeout(pending);
    void pending.ready.then(() => this.owner.activity(), () => {});
    return response;
  }

  private armTimeout(pending: Pending): void {
    const { value } = pending;
    pending.timer = setTimeout(() => {
      if (pending.finishing) return;
      if (value.kind === "question" && !value.request.blocking) void this.finish(pending, cancelledInteraction(value), INPUT_TIMEOUT).catch(() => {});
      else this.owner.timeout(INPUT_TIMEOUT);
    }, Math.max(0, value.expiresAt - Date.now()));
    pending.timer.unref?.();
  }

  async replay(send: (message: BridgeMessage) => Promise<void>): Promise<void> {
    for (const pending of this.pending.values()) {
      await pending.ready;
      if (!pending.finishing) await send(this.requestFrame(pending.value));
    }
  }

  async reply(kind: SavedInteraction["kind"], id: string, response: InteractionResponse, nativeRequestId?: string, userId?: string, replyId?: string, fieldHints = false): Promise<void> {
    const key = `${kind}:${id}`;
    const pending = this.pending.get(id);
    const matchesRequest = (native: string | undefined) => nativeRequestId === undefined || nativeRequestId === native;
    const matchesUser = (owner: string | undefined) => owner === userId;
    if (pending?.value.kind === kind && matchesRequest(pending.value.request.nativeRequestId) && matchesUser(pending.value.userId)) {
      const value = pending.value;
      const fallback = !fieldHints && value.kind === "question" && needsTimeFallback(value.request);
      const presented = fallback ? { ...value, request: releasedForm(value.request) } : value;
      if (!validResponse(presented, response, pending.form)) throw new WorkspaceError("invalid-params", "This answer is not one of the requested choices.");
      await this.finish(pending, response, undefined, false, { reason: "answered",
        ...(replyId && replyId.length <= 256 ? { replyId } : {}) }, { presented, cancelChoice: fallback && response.outcome.outcome === "answered" });
    }
    const receipt = this.settled.get(key);
    if (!receipt || !matchesRequest(receipt.nativeRequestId) || !matchesUser(receipt.userId) || receipt.answer !== answerDigest(response))
      throw new WorkspaceError("session-expired", "This request is no longer waiting for that answer.");
    if (!pending) await this.owner.publish(receipt.frame);
  }

  async allowPending(): Promise<void> {
    await Promise.all([...this.pending.values()].map(pending => {
      // D51: an MCP tool set to Ask asks even in full access.
      // A plan waits for its own yes.
      if (pending.value.kind !== "permission" || pending.value.request.requiresExplicitApproval || pending.value.request.mcpTool ||
          pending.value.request.toolCall.kind === "switch_mode") return;
      const option = pending.value.request.options.find(option => option.kind === "allow_once");
      if (option) return this.finish(pending, { outcome: { outcome: "selected", optionId: option.optionId } });
    }));
  }

  async dismiss(reason: string, byPerson = false): Promise<void> {
    const parkPlan = this.owner.agentId === "claude" && (reason === INPUT_STOPPED || reason === INPUT_TIMEOUT);
    const result: InteractionResult = { reason: byPerson || reason === INPUT_STOPPED ? "stopped" : reason === INPUT_TIMEOUT ? "expired" : "turn-ended" };
    await Promise.all([...this.pending.values()].map(pending => this.finish(pending, cancelledInteraction(pending.value, true), reason, parkPlan, result)));
  }

  private finish(pending: Pending, response: InteractionResponse, reason?: string, parkPlan = false,
    result: InteractionResult = { reason: !reason ? "rule" : reason === INPUT_TIMEOUT ? "expired" : "turn-ended" },
    directReply?: { presented: SavedInteraction; cancelChoice: boolean }): Promise<void> {
    if (pending.finishing) return reason
      ? pending.finishing.catch(() => {
        if (this.pending.get(pending.value.id) === pending) return this.finish(pending, response, reason, parkPlan, result, directReply);
      })
      : pending.finishing;
    clearTimeout(pending.timer);
    const value = directReply?.presented ?? pending.value;
    let committed = false;
    const retry = { error: undefined as unknown };
    const task = this.owner.enqueue(async () => {
      if (parkPlan) {
        const parked = await this.store.parkInteraction(this.owner.chatId, value);
        if (parked) {
          await this.owner.update(parked);
          await this.owner.publish(createMessage({ type: "AGENT_PERMISSION_SETTLED", source: "engine",
            agentId: this.owner.agentId, chatId: this.owner.chatId, permissionId: value.id, result: { reason: "parked" },
            sessionId: this.owner.executionId, executionId: this.owner.executionId }));
          return;
        }
      }
      const notification = interactionSettled(value, response, reason);
      const record = interactionRecord(value, response, result);
      try {
        await this.store.finishInteraction(this.owner.chatId, value, notification, record);
      } catch (error) {
        if (result.reason !== "answered" || !this.owner.current() || this.pending.get(value.id) !== pending) throw error;
        retry.error = error instanceof Error ? error : new Error("Cannot save the answer.");
        return;
      }
      committed = true;
      const frame = value.kind === "question" ? createMessage({ type: "AGENT_QUESTION_SETTLED", source: "engine", agentId: this.owner.agentId,
        chatId: this.owner.chatId, questionId: value.id, result, outcome: publicQuestionResponse(value.request, response as QuestionResponse).outcome })
        : createMessage({ type: "AGENT_PERMISSION_SETTLED", source: "engine", agentId: this.owner.agentId, chatId: this.owner.chatId,
            permissionId: value.id, ...record, sessionId: this.owner.executionId, executionId: this.owner.executionId });
      this.settled.set(`${value.kind}:${value.id}`, { frame, userId: value.userId, nativeRequestId: value.request.nativeRequestId,
        ...(reason ? {} : { answer: answerDigest(response) }) });
      if (this.settled.size > 256) this.settled.delete(this.settled.keys().next().value!);
      await this.owner.update(notification);
      await this.owner.publish(frame);
    }).catch(error => { this.owner.timeout(INPUT_CANCELLED); throw error; });
    pending.finishing = task.then(() => {
      if (retry.error) throw retry.error;
    }).finally(() => {
      if (retry.error) {
        pending.finishing = undefined;
        this.armTimeout(pending);
        return;
      }
      pending.detach?.();
      this.pending.delete(value.id);
      // Keep the legacy choice for receipts and history. Sending it as a field answer
      // could make an all-optional form look like a successful empty submission.
      pending.resolve(committed && !directReply?.cancelChoice ? response : cancelledInteraction(value));
      this.owner.activity();
    });
    return pending.finishing;
  }

  private requestFrame(value: SavedInteraction): BridgeMessage {
    return value.kind === "question" ? createMessage({ type: "AGENT_QUESTION_REQUEST", source: "engine", agentId: this.owner.agentId,
      chatId: this.owner.chatId, questionId: value.id, ...(value.userId ? { actingUserId: value.userId } : {}), request: value.request }) : createMessage({ type: "AGENT_PERMISSION_REQUEST", source: "engine",
      agentId: this.owner.agentId, chatId: this.owner.chatId, permissionId: value.id, ...(value.userId ? { actingUserId: value.userId } : {}), request: value.request });
  }
}

function answerDigest(response: InteractionResponse): string {
  return createHash("sha256").update(JSON.stringify(response)).digest("hex");
}

function validResponse(value: SavedInteraction, response: InteractionResponse, form?: McpElicitationRequestLike): boolean {
  if (value.kind === "permission") {
    const outcome = (response as RequestPermissionResponse).outcome;
    return outcome.outcome === "cancelled" || outcome.outcome === "selected" && value.request.options.some(option => option.optionId === outcome.optionId);
  }
  const outcome = (response as QuestionResponse).outcome;
  if (outcome.outcome !== "answered") return outcome.outcome === "dismissed" || outcome.outcome === "declined";
  const questions = value.request.questions;
  if (outcome.answers.length !== questions.length || new Set(outcome.answers.map(answer => answer.questionId)).size !== questions.length) return false;
  const validChoices = outcome.answers.every(answer => {
    const question = questions.find(question => question.id === answer.questionId);
    if (!form && question?.mcpField?.format === "time") {
      const text = answer.freeText ?? "", { minLength, maxLength } = question.mcpField;
      if (answer.selectedOptionIds.length ? !!text : !validMcpTime(text) ||
          text.length < (minLength ?? 0) || text.length > (maxLength ?? Infinity)) return false;
    }
    return !!question && (question.multiSelect || answer.selectedOptionIds.length <= 1) &&
      answer.selectedOptionIds.every(id => question.options.some(option => option.id === id)) &&
      (answer.freeText === undefined || question.allowOther) &&
      (answer.selectedOptionIds.length > 0 || !!answer.freeText || question.allowEmptyFreeText === true && answer.freeText === "");
  });
  if (!validChoices || !form || !value.request.mcpForm) return validChoices;
  // Use the driver's full constraints, including patterns and bounds omitted from display hints.
  return answerMcpElicitation(form, { outcome }, true).response.action === "accept";
}
function publicQuestionResponse(request: QuestionRequest, response: QuestionResponse): QuestionResponse {
  return response.outcome.outcome !== "answered" ? response : { outcome: { outcome: "answered", answers: response.outcome.answers.map(answer =>
    request.questions.find(question => question.id === answer.questionId)?.secret
      ? { questionId: answer.questionId, selectedOptionIds: [], freeText: "(secret answer hidden)" } : answer) } };
}
