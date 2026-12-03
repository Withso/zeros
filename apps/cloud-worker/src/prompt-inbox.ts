import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { CLOUD_V2_PROMPT_POLL_MS, CLOUD_V2_PROMPT_PUSH_POLL_MS, CloudV2PromptPullReplySchema, CloudV2PromptStateSchema, CloudV2PromptStopReplySchema,
  type CloudV2PromptDelivery, type CloudV2PromptState } from "@zeros/protocol/cloud-v2-prompts";
import { CloudV2BeginActiveReplySchema } from "@zeros/protocol/cloud-v2-relay";

/** N−1 rollback: after an older control plane refuses the negotiated 60 s pull (400), pull 25 s for this long, then
 * offer 60 s again. Only the wait changes; prompt authority and the push-signals setting are untouched. */
export const PUSH_POLL_FALLBACK_MS = 15 * 60_000;
import type { Agents, OutboxAssignment } from "./agents";
import type { InboxEntry, SessionStore } from "./sessions/session-store";
import type { PromptOperation, PromptRequest } from "./transport";
import { WorkspaceError } from "./workspace/scope";

const ack = z.object({ state: CloudV2PromptStateSchema }).strict();
const begin = ack.extend({ dispatch: z.boolean() });
const terminal = (entry: InboxEntry) => entry.state !== "queued" && entry.state !== "running";
const httpStatus = (error: unknown) => error && typeof error === "object" && "status" in error ? error.status : undefined;

/** One process-owned outbound inbox. App sockets carry no delivery authority.
 * Only explicit sends exist here; polling never reports activity or wakes a VM.
 * Persist/ACK and provider dispatch are separate, durable checkpoints. */
export class PromptInbox {
  private readonly lifetime = new AbortController();
  private readonly held = new Set<string>();
  private polling?: AbortController;
  private hinted = true;
  /** push-signals-v1 accepted: the long poll lasts 60 s (the relay's hint still wakes it at once). */
  pushSignals = false;
  /** begin-inbox-v1 offered: a delivery that begins at once (its chat idle, nothing queued before it) skips its ack;
   * its begin inboxes it. Off for this process once a control plane refuses such a begin. */
  beginInbox = false;
  private inboxRefused = false;
  /** Deliveries persisted here but not acknowledged to the control plane: user message id → chat and delivery. */
  private readonly unacknowledged = new Map<string, { chatId: string; deliveryId: string }>();
  private longPollRefusedUntil = 0;
  private task?: Promise<void>;
  private unsubscribe?: () => void;
  private receiving = false;
  private calls = 0;
  /** Reasons prompt claims are paused (a recovery freeze, a post-recovery setup hold); no pull runs while any is set. */
  private readonly pauses = new Set<string>();
  private unpaused?: () => void;
  /** recovery-quiesce-v1: the control plane's hint, sent with no prompts. */
  onRecovery?: (hint: { id: string }) => void;

  get runtimeBusy(): boolean {
    return this.lifetime.signal.aborted || this.receiving || this.calls > 0 || this.held.size > 0 || this.store.outboxEntries().some(({ entry }) =>
      !terminal(entry) || entry.outbox?.reported !== entry.state);
  }

  constructor(private readonly store: SessionStore, private readonly agents: Agents, private readonly request: PromptRequest,
    /** chat-edit-v1: acknowledged in history with the chat's row, never on the pull. */
    private readonly acknowledgeChatEdit?: (chatId: string, version: string) => void) {
    agents.setOutboxDispatch((entry, reuseContextId) => this.dispatch(entry, reuseContextId), async (chatId, throughEpoch) => {
      const reply = CloudV2PromptStopReplySchema.parse(await this.call("stop", { chatId, throughEpoch }));
      if (reply.chatId !== chatId) throw new Error("Invalid conversation Stop receipt.");
      return reply.epoch;
    });
  }

  start(): void {
    if (this.task || this.lifetime.signal.aborted) return;
    // A turn's own store edits (accept, report, finish) need their outcomes reported, not another pull: pulls follow the
    // control plane's push signal (hint), the long poll's end and recovery, as Conductor reads its inbox only when told.
    this.unsubscribe = this.store.onChange(change => { if (change.flush) this.reportSoon(); });
    this.task = this.run();
  }
  /** The relay's push hint. While the relay is up, HybridTransport parks a long poll on the VM (it never reaches the
   * control plane), so the hint alone can end it: abort and pull at once. */
  hint(): void { this.hinted = true; this.polling?.abort(); }
  pause(reason: string): void { this.pauses.add(reason); this.polling?.abort(); }
  resume(reason: string): void {
    if (!this.pauses.delete(reason) || this.pauses.size) return;
    this.hinted = true; this.unpaused?.(); this.unpaused = undefined;
  }
  get paused(): boolean { return this.pauses.size > 0; }
  private async whilePaused(): Promise<void> {
    while (this.pauses.size && !this.lifetime.signal.aborted) {
      await new Promise<void>(resolve => {
        this.unpaused = resolve;
        this.lifetime.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    }
  }
  async dispose(): Promise<void> {
    this.unsubscribe?.(); this.lifetime.abort(); this.polling?.abort();
    this.agents.setOutboxDispatch();
    await this.task;
    await this.reporting?.catch(() => {});
  }

  private async call(operation: PromptOperation, body: unknown, reuseContextId?: string): Promise<unknown> {
    this.calls++;
    try { return await this.callUntilSettled(operation, body, reuseContextId); } finally { this.calls--; }
  }

  private async callUntilSettled(operation: PromptOperation, body: unknown, reuseContextId?: string): Promise<unknown> {
    let attempt = 0;
    while (!this.lifetime.signal.aborted) {
      try { return await this.request(operation, body, this.lifetime.signal, reuseContextId); }
      catch (error) {
        if (httpStatus(error) === 401) { this.fence(); throw error; }
        if ([400, 403, 404, 409].includes(Number(httpStatus(error)))) throw error;
        await delay(Math.min(2_000, 100 * 2 ** Math.min(attempt++, 5)), undefined, { signal: this.lifetime.signal, ref: false });
      }
    }
    throw new Error("Prompt delivery stopped.");
  }

  private fence(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort(); this.polling?.abort(); this.unsubscribe?.();
    this.agents.setOutboxDispatch();
    // Do not await a route from its own begin() stack. The local Stop fence is
    // applied synchronously and its durable completion follows independently.
    void this.agents.fenceOutbox().catch(() => {});
  }

  /** true/false: today's begin. An assignment: an activated dispatch's person and context (team sharing slice B). */
  private async dispatch(entry: InboxEntry, reuseContextId?: string): Promise<boolean | OutboxAssignment> {
    const input = entry.outbox;
    if (!input?.acknowledged || !input.dispatchId) throw new Error("Prompt has no durable dispatch intent.");
    const request = { userMessageId: entry.userMessageId, deliveryId: input.deliveryId, dispatchId: input.dispatchId };
    let body: unknown;
    try { body = await this.call("begin", request, reuseContextId); }
    catch (error) {
      const pending = this.unacknowledged.get(entry.userMessageId);
      if (!pending || httpStatus(error) !== 409 || (error as { code?: unknown }).code !== "prompt_inbox_required") throw error;
      // A control plane without begin-inbox (a rollback): ack as before, then begin this message once more.
      this.inboxRefused = true;
      const reply = ack.parse(await this.call("ack", { userMessageId: entry.userMessageId, deliveryId: pending.deliveryId }));
      this.unacknowledged.delete(entry.userMessageId);
      await this.store.acknowledgeOutbox(pending.chatId, entry.requestId, reply.state);
      if (["completed", "failed", "cancelled", "interrupted"].includes(reply.state)) return false;
      body = await this.call("begin", request, reuseContextId);
    }
    this.unacknowledged.delete(entry.userMessageId);
    if (body && typeof body === "object" && "actingUser" in body) {
      const reply = CloudV2BeginActiveReplySchema.parse(body);
      return { actingUser: reply.actingUser, contextId: reply.contextId, mode: reply.mode, ...(reply.lease ? { lease: reply.lease } : {}) };
    }
    return begin.parse(body).dispatch;
  }

  private reporting?: Promise<void>;
  private reportingToken?: object;
  private reportAgain = false;
  /** Single-flight: the pull loop and store edits share one reporter; a report failure is retried by the loop. */
  private reportNow(): Promise<void> {
    if (this.reporting) { this.reportAgain = true; return this.reporting; }
    const token = {};
    this.reportingToken = token;
    const run = (async () => {
      try { do { this.reportAgain = false; await this.report(); } while (this.reportAgain && !this.lifetime.signal.aborted); }
      // Cleared in the same turn the loop decides to stop, so a later edit always starts a new pass.
      finally { if (this.reportingToken === token) { this.reporting = undefined; this.reportingToken = undefined; } }
    })();
    if (this.reportingToken === token) this.reporting = run;
    return run;
  }
  private reportSoon(): void {
    if (this.lifetime.signal.aborted) return;
    // A failed report wakes the loop, which reports again before its next pull.
    this.reportNow().catch(() => this.hint());
  }
  private async report(): Promise<void> {
    for (const { chatId, entry } of this.store.outboxEntries()) {
      const outbox = entry.outbox!;
      const state: CloudV2PromptState | undefined = terminal(entry) ? entry.state as CloudV2PromptState
        : outbox.accepted && outbox.dispatchId ? "accepted" : undefined;
      if (!state || outbox.reported === state) continue;
      try {
        await this.call("outcome", { userMessageId: entry.userMessageId,
          ...(outbox.dispatchId ? { dispatchId: outbox.dispatchId } : { deliveryId: outbox.deliveryId }), state });
      } catch (error) {
        // Chat erasure and already-fenced receipts need no further repair. A
        // new boot never invents a new dispatch just to clear an old receipt.
        if (![404, 409].includes(Number(httpStatus(error)))) throw error;
      }
      await this.store.reportOutbox(chatId, entry.requestId, state);
      if (terminal(entry)) this.held.delete(entry.userMessageId);
    }
  }

  private async receive(item: CloudV2PromptDelivery): Promise<void> {
    let entry: InboxEntry;
    try { entry = await this.agents.receiveOutbox(item, this.lifetime.signal); }
    catch (error) {
      if (this.lifetime.signal.aborted) return;
      if (!(error instanceof WorkspaceError)) throw error;
      // A refused provider/chat selection must unblock later messages, while
      // the CP retains this exact payload for a visible failure and explicit retry.
      await this.call("outcome", { userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, state: "failed" });
      return;
    }
    const chatId = item.payload.chatId;
    const immediate = this.beginInbox && !this.inboxRefused && !this.store.running(chatId) &&
      !this.store.outboxEntries(chatId).some(({ entry: other }) => other.userMessageId !== entry.userMessageId && other.state === "queued");
    if (immediate) {
      this.unacknowledged.set(entry.userMessageId, { chatId, deliveryId: item.deliveryId });
      await this.store.acknowledgeOutbox(chatId, entry.requestId, "inboxed");
    } else {
      const reply = ack.parse(await this.call("ack", { userMessageId: entry.userMessageId, deliveryId: item.deliveryId }));
      await this.store.acknowledgeOutbox(chatId, entry.requestId, reply.state);
    }
    this.held.add(entry.userMessageId);
    this.agents.resumeOutbox(item.payload.chatId);
  }

  private async run(): Promise<void> {
    let attempt = 0;
    while (!this.lifetime.signal.aborted) {
      const started = Date.now();
      let hintAbortedPoll = false, lastWait = 0;
      try {
        await this.whilePaused();
        if (this.lifetime.signal.aborted) break;
        await this.reportNow();
        const controller = new AbortController(); this.polling = controller;
        const signal = AbortSignal.any([controller.signal, this.lifetime.signal]);
        const longPoll = this.pushSignals && Date.now() >= this.longPollRefusedUntil;
        const waitMs = this.hinted ? 0 : longPoll ? CLOUD_V2_PROMPT_PUSH_POLL_MS : CLOUD_V2_PROMPT_POLL_MS; this.hinted = false;
        lastWait = waitMs;
        let batch;
        try { batch = CloudV2PromptPullReplySchema.parse(await this.request("pull", { waitMs, held: [...this.held] }, signal)); }
        catch (error) { hintAbortedPoll = controller.signal.aborted; throw error; }
        finally { this.polling = undefined; }
        if (batch.recovery) this.onRecovery?.(batch.recovery);
        this.receiving = batch.stops.length > 0 || batch.prompts.length > 0;
        await Promise.all(batch.stops.map(async stop => {
          await this.agents.stopOutbox(stop.chatId, stop.epoch);
          await this.call("stop-ack", stop);
        }));
        for (const item of batch.prompts) await this.receive(item);
        // After the deliveries, which may create the chats these edits name.
        let edited = false;
        for (const edit of batch.chatEdits ?? []) {
          const result = await this.store.applyChatEdit(edit);
          if (result === "unknown") continue;
          edited ||= result === "applied";
          this.acknowledgeChatEdit?.(edit.chatId, edit.version);
        }
        attempt = 0;
        // A proxy that prematurely ends an empty poll cannot create a hot loop,
        // nor can edits that are offered again but change nothing here.
        if (!batch.prompts.length && !batch.stops.length && !edited && Date.now() - started < 250)
          await delay(250, undefined, { signal: this.lifetime.signal, ref: false });
      } catch (error) {
        if (this.lifetime.signal.aborted) break;
        if (httpStatus(error) === 401) { this.fence(); break; }
        // An older control plane's schema caps the wait at 25 s: fall back for a bounded time and retry at once.
        if (httpStatus(error) === 400 && lastWait > CLOUD_V2_PROMPT_POLL_MS) { this.longPollRefusedUntil = Date.now() + PUSH_POLL_FALLBACK_MS; continue; }
        if (hintAbortedPoll && (this.hinted || this.pauses.size)) continue;
        try { await delay(Math.min(5_000, 250 * 2 ** Math.min(attempt++, 5)), undefined, { signal: this.lifetime.signal, ref: false }); }
        catch { break; }
      } finally { this.receiving = false; }
    }
  }
}
