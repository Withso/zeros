import type { BotReply, BotSource } from "./bot-parent";
import { BOT_FAILURE_REASON_HEADER, MODEL_OVERLOADED_HEADER, CLOUD_V2_PROMPT_POLL_MS, CLOUD_V2_PROMPT_PUSH_POLL_MS } from "@zeros/protocol/cloud-v2-prompts";
import { NotifyUserWorkerRequestSchema, type NotifyUserWorkerRequest } from "@zeros/protocol/notify-user";
import type { NotifyUserDelivery } from "./notify-user/service";
import { randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CommandTarget, LocalCommandInput } from "@zeros/protocol/local-commands";
import { requestLocalCommand, requestLocalCommandTargets, type LocalCommandCall } from "./local-commands/client";
import type { AgentHandoverCall } from "./handovers";
import { activityBody, helloBody, WORKER_FEATURES_HEADER, WorkerConfigReplySchema } from "./control-plane-contract";
import { type CloudPlanObservation, CLOUD_V2_HISTORY_GZIP_MAX_RATIO, CLOUD_V2_MAX_FRAME_BYTES, CloudV2ControlFrameSchema, CloudV2WorkerActivityReplySchema,
  CloudV2WorkerFrameSchema, CloudV2WorkerTimingSchema, type CloudV2WorkerTiming, CloudV2WorkerBootTimingSchema, type CloudV2WorkerBootTiming, CloudV2WorkerTimingRequestSchema, type CloudV2ControlFrame, type CloudV2WorkerFrame, CloudV2ContextErrorCodeSchema, CLOUD_V2_MAX_TURN_EVENTS, CloudV2WorkerHistoryBatchReplySchema, CloudV2TurnEventSchema, type CloudV2TurnEvent, type CloudV2TurnFailure, CloudV2TurnFailureSchema } from "@zeros/protocol/cloud-v2-relay";
import { InboundBridge, type SyncContexts, type SyncLayout } from "./inbound-bridge";
import { readWorkerToken, WORKER_TOKEN_FILE } from "./worker-token";
import type { PromptOperation, Transport, TransportHandlers } from "./transport";
import type { McpAuthorization } from "./mcp/gateway";
import { CloudGithubCheckoutSchema, type CloudGithubCheckout } from "@zeros/protocol/cloud-github-pr";
import { mcpFailure, mcpFailureError } from "./mcp/failure";
import { CloudGithubUnavailableReasonSchema, type CloudGithubUnavailableReason } from "@zeros/protocol/cloud-github-connection";
import { GITHUB_HTTP_TIMEOUT_MS } from "./credentials/github-failure";
import { CloudEnvironmentReportSchema, CloudRepositoryEnvironmentReportSchema, CloudV2SetupStatusSchema, CloudV2RepositorySetupStatusSchema, EnvironmentReloadReplySchema, type CloudEnvironmentReport, type CloudV2SetupStatus } from "@zeros/protocol/cloud-v2-relay";
import { CloudRecoveryReplySchema, CloudRecoveryRequestSchema, CloudRuntimeUpdateReplySchema, type CloudRecoveryReply, type CloudRecoveryRequest, type CloudRuntimeUpdateRequest, type CloudRuntimeUpdateReply } from "@zeros/protocol/cloud-v2-relay";
import { CloudV2CheckoutFailureSchema, PUSH_SIGNALS_REPORT_MS, SHARED_TURN_CONTEXT_HEADER, STOPPED_BY_PERSON_HEADER, type CloudV2CheckoutFailure } from "@zeros/protocol/cloud-v2-relay";
import { joinBasePath } from "./base-url";
import { equalJitter } from "./retry-jitter";

type ConfigFrame = Extract<CloudV2ControlFrame, { t: "config" }>;
export type HybridStatus = "connected" | "disconnected" | "credential-unavailable" | "unauthorized" | "stopped" | "protocol-error";
interface Options {
  apiUrl: string; workspaceId: string; runtimeSha256: string; tokenFile?: string;
  runtimeHandoff?: { id: string; bootId: string };
  publicKeys?: readonly string[]; publicKeysFile?: string; port?: number; fetch?: typeof fetch;
  retryBaseMs?: number; retryMaxMs?: number; onStatus?: (status: HybridStatus) => void;
  wakeSample?: () => Promise<{ loadedMs: number }>;
  /** The reconnect jitter's [0, 1) source; Math.random by default. */
  random?: () => number;
  /** The safety heartbeat's phase (epoch ms); random per boot by default. Tests pin it so no heartbeat lands mid-test. */
  heartbeatPhase?: number;
  /** Worker journal lines from the inbound bridge (sync sockets): short ids and codes only. */
  log?: (line: string) => void;
}
class HttpFailure extends Error {
  constructor(readonly status: number, readonly code?: "mcp_auth_required", readonly githubReason?: CloudGithubUnavailableReason,
    /** Slice B context routes: the closed refusal code (actor_changed, agent_login_required, …) and its agent. */
    readonly contextCode?: string, readonly agent?: string,
    /** Creator pays: whose agent login a 409 agent_login_required names (closed). */
    readonly loginRequiredFrom?: "self" | "creator",
    /** agent-handovers only: what the server says to the agent that asked. */
    readonly said?: { code: string; message: string }) { super("Worker control request failed."); }
}
/** settled: answered (or abandoned by its caller); a later delivery of the same event is harmless (every event is idempotent). */
type QueuedTurnEvent = { event: CloudV2TurnEvent; settled: boolean; resolve(value: Record<string, unknown>): void; reject(error: unknown): void;
  /** Removes the caller's abort listener once settled (the inbox passes one long-lived signal for every outcome). */
  release?: () => void };
/** A turn's outcome and its retirement arrive within milliseconds; one short window batches them (Conductor: 500 ms). */
const TURN_EVENTS_COALESCE_MS = 50;
/** How long events queued behind a batch already on the wire wait for it before they take their own routes. Batches
 * took up to 2 s on a saturated database; detaching sooner only added requests to it (Alpha load, 2026-11-17). */
const TURN_EVENTS_WAIT_MS = 3_000;
const BEGIN_TIMEOUT_MS = 30_000;
const gzipAsync = promisify(gzip);
function settleEvent(queued: QueuedTurnEvent, value: Record<string, unknown> | undefined, error?: unknown): void {
  if (queued.settled) return;
  queued.settled = true; queued.release?.();
  if (error === undefined) queued.resolve(value!); else queued.reject(error);
}
/** An acknowledgement without one result per event: a control plane that ignored them. */
class EventsRefused extends Error { constructor() { super("Turn events were not applied."); } }
const AGENT_HANDOVERS = "agent-handovers";
const isContextPath = (path: string) => /^(turn|terminal|client|bootstrap)-lease$|^execution-leases\//.test(path);
/** Routes whose refusals carry the closed context codes: the context routes, and an activated begin (actor_busy while a previous person's cleanup holds the chat). */
const decodesContext = (path: string) => isContextPath(path) || path === "prompts/begin";

/** Live frames use authenticated loopback sockets. Durable control traffic
 * uses HTTPS independently, so it survives the final app disconnect. */
export class HybridTransport implements Transport {
  readonly bootId: string;
  private runtimeReady = false;
  private readonly listener: InboundBridge;
  private handlers?: TransportHandlers;
  private listening = false;
  private registered = false;
  private stopped = false;
  private recovering?: Promise<void>;
  private recoverRequested = false;
  private bootstrapped = false;
  private checkoutFailed = false;
  private pendingEnvironment?: CloudEnvironmentReport;
  private environmentFailed = false;
  private initialControls = 0;
  private releaseInitial!: () => void;
  private readonly initial = new Promise<void>(resolve => { this.releaseInitial = resolve; });
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setTimeout>;
  private busyTimer?: ReturnType<typeof setTimeout>;
  private attempt = 0;
  private idle = true;
  private pendingCompletionAt?: number;
  private lastBusy = -Infinity;
  /** The server may have heard "nothing is going on" and no work since. It then counts five minutes, not fifteen. */
  private toldIdle = false;
  private applied?: ConfigFrame;
  /** The configuration being applied now: an activity reply naming its revision needs no second read. */
  private pendingConfig?: ConfigFrame;
  private configAt = 0;
  private applying: Promise<void> = Promise.resolve();
  private activityFlight?: Promise<void>;
  private activityRequested = false;
  private readonly pulsePhase: number;
  /** push-signals-v1 accepted: the safety pulse and the busy repeat run every 5 min instead of every minute / 30 s. */
  private pulseMs = 60_000;
  private busyRepeatMs = 30_000;
  private readonly promptPolls = new Set<AbortController>();
  private historySequence = 0;
  private pendingHistory?: { sequence: number; frame: Extract<CloudV2WorkerFrame, { t: "history" }> }
    | { sequence: number; frames: Array<Extract<CloudV2WorkerFrame, { t: "history" }>>; events?: QueuedTurnEvent[] };
  /** turn-events-v1: outcomes and retirements waiting for the next history batch (Conductor's session notifications). */
  private turnEvents = false;
  /** live-waiting-v1: the current set and its seq (this boot's count of changes), the seq last sent and the one the
   * control plane last confirmed since the latest (re)connect. An unconfirmed set rides only on ordinary reports. */
  private liveWaiting = false;
  private waiting: readonly string[] = [];
  private waitingSeq = 0;
  private waitingSent: number | null = null;
  private waitingConfirmed: number | null = null;
  private planUsageEnabled = false;
  private readonly planUsage = new Map<string, CloudPlanObservation>();
  private readonly queuedEvents: QueuedTurnEvent[] = [];
  private eventsTimer: ReturnType<typeof setTimeout> | undefined;
  /** A control plane refused a batch carrying events (an N-1 schema, a withdrawn offer): no more events this boot. */
  private eventsRefused = false;
  /** A history batch request is on the wire (as opposed to pending after a failure). */
  private historyRequestActive = false;
  private historyFlight: Promise<boolean> = Promise.resolve(true);
  /** history-batch-v1 answered 404 (a rolled-back control plane): batches stop for the rest of this boot. */
  historyBatchRefused = false;
  /** history-gzip-v1: config.historyGzip offered; refused once (400, 413 or 415 to a gzip batch), plain for this boot. */
  private historyGzip = false;
  private historyGzipRefused = false;
  private requests = new Set<AbortController>();
  private readonly reportedTimings = new Set<CloudV2WorkerTiming["phase"]>();

  constructor(private readonly options: Options) {
    this.pulsePhase = options.heartbeatPhase ?? randomInt(60_000);
    this.bootId = options.runtimeHandoff?.bootId ?? randomUUID();
    let url: URL;
    try { url = new URL(options.apiUrl); } catch { throw new Error("Invalid worker API URL"); }
    if ((url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
        url.username || url.password || url.search || url.hash) throw new Error("Invalid worker API URL");
    if (!/^[a-f0-9]{64}$/.test(options.runtimeSha256)) throw new Error("Invalid worker runtime pin");
    this.listener = new InboundBridge({ workspaceId: options.workspaceId, bootId: this.bootId,
      design: async (frame, live, signal) => {
        if (!this.design) throw new Error("Design unavailable.");
        return this.design(frame, live, signal);
      },
      designEngine: {
        handle: async (request, live, signal, connection) => {
          if (!this.designEngine) throw new Error("Design unavailable.");
          return this.designEngine.handle(request, live, signal, connection);
        },
        retire: connectionId => this.designEngine?.retire(connectionId),
        organizationId: () => this.designEngine?.organizationId(),
        capabilities: () => this.designEngine?.capabilities() ?? [],
      },
      // Until the worker sets its execution contexts nothing is required or admitted.
      syncContexts: {
        required: () => this.syncContexts?.required() ?? false,
        admit: (contextId, userId) => this.syncContexts ? this.syncContexts.admit(contextId, userId) : Promise.resolve(false),
        ended: (contextId, listener) => this.syncContexts?.ended(contextId, listener) ?? (() => {}),
        release: contextId => { this.syncContexts?.release(contextId); },
        live: contextId => this.syncContexts?.live(contextId) ?? false,
      },
      syncLayout: () => this.syncLayout,
      onRuntimeUpdate: () => this.handlers?.runtimeUpdate?.(),
      onPushChange: () => {
        for (const controller of this.promptPolls) controller.abort();
        // Reconcile once after subscribing, and on loss of the last carrier.
        void this.handlers?.frame({ t: "prompts" }).catch(() => {});
      },
      ...(options.publicKeys ? { publicKeys: options.publicKeys } : {}), ...(options.publicKeysFile ? { publicKeysFile: options.publicKeysFile } : {}),
      ...(options.port === undefined ? {} : { port: options.port }), ...(options.log ? { log: options.log } : {}),
      onInbound: status => this.inbound(status) });
  }

  private bootTimings = false;
  private checkoutFailureCause = false;
  private checkoutCause?: CloudV2CheckoutFailure;
  private helloSequence = 0;
  private inboundSeen = false;
  private firstInboundStatus?: 101 | 400 | 401 | 404 | 429 | 503;
  private refusedInbound = 0;
  private readonly bootMarks: CloudV2WorkerBootTiming[] = [];
  private readonly sentBootMarks = new Set<CloudV2WorkerBootTiming["phase"]>();
  private appliedReady = false;
  private sendQueued = false;
  private readonly pendingTimings: Array<CloudV2WorkerTiming | CloudV2WorkerBootTiming> = [];
  /** Startup records wait for applied-ready and go as one batch; later ones coalesce per burst. Diagnostics only: a
   * failed batch is dropped and never reconnects, retries or re-registers. */
  private enqueueTiming(record: CloudV2WorkerTiming | CloudV2WorkerBootTiming): void {
    this.pendingTimings.push(record);
    if (!this.appliedReady || this.sendQueued) return;
    this.sendQueued = true;
    queueMicrotask(() => { this.sendQueued = false; this.sendTimings(); });
  }
  private sendTimings(): void {
    if (this.stopped) { this.pendingTimings.length = 0; return; }
    while (this.pendingTimings.length) {
      const batch = this.pendingTimings.splice(0, 32);
      const parsed = CloudV2WorkerTimingRequestSchema.safeParse({ records: batch });
      if (parsed.success) void this.request("timing", parsed.data, undefined, 2000).catch(() => {});
    }
  }
  /** Record a mark on the worker's own clocks and write its journal line; sent once the control plane opts in. */
  private mark(phase: CloudV2WorkerBootTiming["phase"], extra: Partial<CloudV2WorkerBootTiming> = {}): void {
    if (this.bootMarks.some(mark => mark.phase === phase)) return;
    const record = { phase, uptimeMs: Math.round(process.uptime() * 1000), atMs: Date.now(), bootId: this.bootId,
      helloSequence: Math.max(1, this.helloSequence), ...extra } as CloudV2WorkerBootTiming;
    this.bootMarks.push(record);
    const detail = phase === "worker_first_inbound" ? ` status=${record.firstStatus} refused=${record.refusedBefore}` : ` seq=${record.helloSequence}`;
    this.options.log?.(`boot ${phase.replace("worker_", "").replace(/_/g, "-")} uptime=${record.uptimeMs} boot=${this.bootId}${detail}`);
    this.flushBootMarks();
  }
  /** Only to a control plane that opted in (config.bootTimings), after registration. */
  private flushBootMarks(): void {
    if (!this.bootTimings || !this.registered || this.stopped) return;
    for (const record of this.bootMarks) {
      if (this.sentBootMarks.has(record.phase)) continue;
      this.sentBootMarks.add(record.phase);
      if (CloudV2WorkerBootTimingSchema.safeParse(record).success) this.enqueueTiming(record);
    }
  }
  private inbound(status: 101 | 400 | 401 | 404 | 429 | 503): void {
    if (!this.inboundSeen) { this.inboundSeen = true; this.firstInboundStatus = status; }
    if (status !== 101) { this.refusedInbound++; return; }
    this.mark("worker_first_inbound", { firstStatus: this.firstInboundStatus!, refusedBefore: this.refusedInbound });
  }
  setPushSignals(on: boolean): void {
    const pulseMs = on ? PUSH_SIGNALS_REPORT_MS : 60_000;
    this.busyRepeatMs = on ? PUSH_SIGNALS_REPORT_MS : 30_000;
    if (pulseMs === this.pulseMs) return;
    this.pulseMs = pulseMs;
    if (this.heartbeat) this.scheduleHeartbeat();
  }
  start(handlers: TransportHandlers): void {
    if (this.handlers || this.stopped) return;
    this.handlers = handlers; this.recover();
  }
  async send(frame: CloudV2WorkerFrame, options?: { timeoutMs: number }): Promise<boolean> {
    if (this.stopped || !this.registered || !CloudV2WorkerFrameSchema.safeParse(frame).success) return false;
    if (frame.t === "frame" || frame.t === "stop-ack") return this.listener.send(frame);
    // CloudWorker's internal hello hook carries capabilities for its fake
    // transports; this carrier already registered the process by HTTP.
    if (frame.t === "hello") return true;
    if (frame.t === "history") {
      this.historyFlight = this.historyFlight.catch(() => false).then(async () => {
        if (this.pendingHistory) return false;
        this.pendingHistory = { sequence: this.historySequence + 1, frame: structuredClone(frame) };
        try { await this.commitHistory(); return true; }
        catch (error) { this.failed(error); return false; }
      });
      return this.historyFlight;
    }
    if (frame.t === "idle") {
      if (frame.idle && !this.idle) {
        // The final busy pulse starts the idle clock at completion even when the next periodic report is minutes away.
        this.pendingCompletionAt = Date.now();
        clearTimeout(this.busyTimer);
        this.busyTimer = undefined;
      } else if (!frame.idle && this.idle) {
        this.pendingCompletionAt = undefined;
        clearTimeout(this.busyTimer);
        this.busyTimer = undefined;
      }
      this.idle = frame.idle;
      if (!frame.idle && !this.toldIdle && Date.now() - this.lastBusy < this.busyRepeatMs && !this.waitingNew()) {
        this.busyTimer ??= setTimeout(() => { this.busyTimer = undefined; if (!this.idle) void this.activity(); }, this.busyRepeatMs - (Date.now() - this.lastBusy));
        this.busyTimer.unref?.(); return true;
      }
      // Configuration can emit idle while its own HTTP response is being
      // applied. Do not make that application wait on a second config read.
      void this.activity(); return true;
    }
    if (frame.t === "request") {
      // Do not await delivery into a configuring worker: checkout preparation
      // may already be waiting on this very credential request.
      // Activated: the context names whose credential this is; without it the control plane can answer for nobody.
      void this.request("github-token", { ...(frame.purpose ? { purpose: frame.purpose } : {}),
        ...(frame.failedTokenSha256 ? { failedTokenSha256: frame.failedTokenSha256 } : {}), ...(frame.contextId ? { contextId: frame.contextId } : {}),
        ...(frame.repository ? { repository: frame.repository } : {}) }, undefined,
        Math.min(GITHUB_HTTP_TIMEOUT_MS, options?.timeoutMs ?? GITHUB_HTTP_TIMEOUT_MS)).then(value => {
        const reply = CloudV2ControlFrameSchema.safeParse({ t: "reply", id: frame.id, ...value });
        return this.handlers!.frame(reply.success ? reply.data : { t: "refusal", id: frame.id, code: "github_token_unavailable" });
      }).catch(async error => {
        if (error instanceof HttpFailure && error.status === 401) this.failed(error);
        await this.handlers!.frame({ t: "refusal", id: frame.id, code: error instanceof HttpFailure ? error.githubReason ?? "unavailable" : "unavailable" });
      });
      return true;
    }
    return false;
  }
  async dispose(): Promise<void> {
    if (this.stopped && !this.listening) return;
    this.stopped = true; clearTimeout(this.retry); clearTimeout(this.heartbeat); clearTimeout(this.busyTimer); clearTimeout(this.eventsTimer);
    const stopped = new Error("Worker stopped.");
    for (const queued of [...this.queuedEvents.splice(0), ...(this.pendingHistory && "frames" in this.pendingHistory ? this.pendingHistory.events ?? [] : [])])
      settleEvent(queued, undefined, stopped);
    this.releaseInitial();
    for (const controller of this.requests) controller.abort();
    await this.recovering;
    if (this.listening) { await this.listener.dispose(); this.listening = false; }
    this.handlers?.close();
  }
  private localCommandsInFlight = 0;
  get localCommandsPending(): number { return this.localCommandsInFlight; }
  async localCommand(request: { chatId: string; executionId: string; input: LocalCommandInput; contextId?: string }, signal: AbortSignal) {
    this.localCommandsInFlight++;
    try {
      return await requestLocalCommand((method, path, body, timeoutMs, callSignal) =>
        this.request(path, method === "POST" ? body ?? {} : undefined, callSignal, timeoutMs), request, signal);
    } finally { this.localCommandsInFlight--; }
  }
  localCommandTargets(request: { chatId: string; contextId?: string }, signal: AbortSignal): Promise<readonly CommandTarget[]> {
    return requestLocalCommandTargets((method, path, body, timeoutMs, callSignal) =>
      this.request(path, method === "POST" ? body ?? {} : undefined, callSignal, timeoutMs), request, signal);
  }
  readonly workspaceCommand: LocalCommandCall = (method, path, body, timeoutMs, signal) => this.request(path, method === "POST" ? body ?? {} : undefined, signal, timeoutMs);
  readonly agentHandover: AgentHandoverCall = (path, body, timeoutMs, signal) => this.request(`${AGENT_HANDOVERS}${path}`, body, signal, timeoutMs);
  async retireLocalCommandSender(request: { chatId: string; executionId: string }): Promise<void> {
    await this.request("local-commands/retire-sender", request, undefined, 5_000);
  }
  botSource(body: BotSource, signal: AbortSignal): Promise<unknown> {
    return this.request("bot-source", body, signal, 60_000);
  }
  async botReply(body: BotReply, signal: AbortSignal): Promise<void> {
    const response = await this.request("bot-reply", body, signal);
    if (response.ok !== true) throw new Error("Bot delivery not confirmed.");
  }

  reportProgramActivity?: () => void;
  reportAgentProgress?: (deliveryId: string) => void;
  firstWordsUntil?: number;
  reportFirstWords(deliveryId: string): void {
    if (this.firstWordsUntil === undefined) return;
    this.firstWordsUntil = undefined;
    void this.request("first-words", { deliveryId }, undefined, 3000).catch(() => {});
  }

  async promptRequest(operation: PromptOperation, body: unknown, signal?: AbortSignal, reuseContextId?: string): Promise<unknown> {
    // turn-events-v1: an outcome rides in the next history batch (401 is handled where the batch settles).
    const report = operation === "outcome" ? body as { state?: string; modelOverloaded?: unknown; botFailureReason?: unknown } : undefined;
    const separate = report && (report.modelOverloaded === true || report.botFailureReason !== undefined);
    if (operation === "outcome" && !separate && this.eventsEnabled()) {
      const event = CloudV2TurnEventSchema.safeParse({ t: "outcome", outcome: body });
      if (event.success) return this.enqueueEvent(event.data, signal);
    }
    const controller = new AbortController();
    const lifetime = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    if (operation === "pull") this.promptPolls.add(controller);
    try {
      if (operation === "pull" && (body as { waitMs?: unknown } | null)?.waitMs !== 0)
        await this.listener.waitForPromptFallback(lifetime);
      // A pull's HTTP deadline follows its own long-poll wait (25 s or a negotiated 60 s), plus 10 s for the reply.
      const waitMs = (body as { waitMs?: unknown } | null)?.waitMs;
      const pullMs = Math.min(CLOUD_V2_PROMPT_PUSH_POLL_MS, typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.max(0, waitMs) : CLOUD_V2_PROMPT_POLL_MS) + 10_000;
      // begin (with its lease) runs several transactions: on a saturated database a 10 s deadline turned into a retry
      // that cost them all again (Alpha load, 2026-11-17). A retry is still safe; it is just rarer.
      if (separate) {
        // Old servers require the original body. A batch header would affect unrelated turns.
        const { modelOverloaded, botFailureReason, ...outcome } = report;
        const headers: Record<string, string> = {};
        if (modelOverloaded === true) headers[MODEL_OVERLOADED_HEADER] = "1";
        if (outcome.state === "failed" && botFailureReason === "auth-required") headers[BOT_FAILURE_REASON_HEADER] = botFailureReason;
        return await this.request("prompts/outcome", outcome, lifetime, 10_000, undefined, false, headers);
      }
      if (operation === "stop") {
        const { byPerson, ...stop } = body as { byPerson?: boolean };
        return await this.request("prompts/stop", stop, lifetime, 10_000, undefined, false, byPerson ? { [STOPPED_BY_PERSON_HEADER]: "1" } : undefined);
      }
      return await this.request(`prompts/${operation}`, body, lifetime, operation === "pull" ? pullMs : operation === "begin" ? BEGIN_TIMEOUT_MS : 10_000,
        operation === "begin" ? reuseContextId : undefined);
    }
    catch (error) { if (error instanceof HttpFailure && error.status === 401) this.failed(error); throw error; }
    finally { this.promptPolls.delete(controller); }
  }
  async runtimeUpdate(input: CloudRuntimeUpdateRequest, signal?: AbortSignal): Promise<CloudRuntimeUpdateReply> {
    return CloudRuntimeUpdateReplySchema.parse(await this.request("runtime", input, signal, input.op === "prepare" ? 310_000 : input.op === "ready" ? 30_000 : 10_000));
  }
  /** recovery-quiesce-v1: seal or confirm a recovery binding. A 409 recovery_binding_changed rejects (the worker stays frozen). */
  async recovery(input: CloudRecoveryRequest, signal?: AbortSignal): Promise<CloudRecoveryReply> {
    return CloudRecoveryReplySchema.parse(await this.request("recovery", CloudRecoveryRequestSchema.parse(input), signal, 10_000));
  }
  /** history-digest-v1: one read of each chat's stored digest, authenticated like the history POST. */
  async historyDigests(): Promise<unknown> {
    return this.request("history/digests", {}, undefined, 10_000);
  }
  async readyRuntime(): Promise<void> {
    if (!this.options.runtimeHandoff || this.runtimeReady) return;
    const reply = await this.runtimeUpdate({ op: "ready", id: this.options.runtimeHandoff.id });
    if (reply.status !== "completed" || reply.id !== this.options.runtimeHandoff.id) throw new Error("Runtime readiness is unsettled.");
    this.runtimeReady = true;
  }
  async reportGithubCheckout(value: CloudGithubCheckout): Promise<void> {
    const input = CloudGithubCheckoutSchema.parse(value);
    const reply = await this.request("github-checkout", input);
    if (reply.sequence !== input.sequence) throw new Error("Invalid GitHub checkout acknowledgement.");
  }
  async reportGithubPullRequest(value: { repository?: string; contextId?: string }): Promise<"delivered" | "retry" | "refused"> {
    try { await this.request("github-pull-request", value); return "delivered"; }
    catch (error) {
      return error instanceof HttpFailure && error.status !== 408 && error.status !== 429 && error.status < 500 ? "refused" : "retry";
    }
  }
  async reportEnvironment(value: CloudEnvironmentReport, signal?: AbortSignal): Promise<void> {
    const report = CloudEnvironmentReportSchema.parse(value);
    if (this.pendingEnvironment && JSON.stringify(report) !== JSON.stringify(this.pendingEnvironment)) throw new Error("Environment status is unsettled.");
    this.pendingEnvironment = report;
    try {
      const reply = await this.request("environment", report, signal);
      if (reply.sequence !== report.sequence) throw new Error("Invalid environment acknowledgement.");
      this.pendingEnvironment = undefined;
      this.environmentFailed = report.state === "failed";
      if (this.environmentFailed) this.options.onStatus?.("stopped");
    } catch (error) {
      if (signal?.aborted) this.pendingEnvironment = undefined;
      throw error;
    }
  }
  async environmentUpdates(known: readonly string[], waitMs: number, signal: AbortSignal) {
    const reply = await this.request("environment-reload", { known, waitMs }, signal, waitMs + 10_000);
    return EnvironmentReloadReplySchema.parse(reply).updates;
  }
  async reportRepositoryEnvironment(repository: string, value: CloudEnvironmentReport, signal?: AbortSignal): Promise<void> {
    const input = CloudRepositoryEnvironmentReportSchema.parse({ repository, report: value });
    const reply = await this.request("repository-environment", input, signal);
    if (reply.sequence !== input.report.sequence) throw new Error("Invalid environment acknowledgement.");
  }
  /** Slice B: leases, renew and retirement (worker bearer + boot, like every control request). */
  contextRequest(path: string, body: unknown): Promise<unknown> {
    if (!isContextPath(path)) return Promise.reject(new Error("Not a context route."));
    const retired = /^execution-leases\/([0-9a-f-]{36})\/retired$/.exec(path);
    const event = retired && this.eventsEnabled() ? CloudV2TurnEventSchema.safeParse({ t: "retired", contextId: retired[1], retired: body }) : undefined;
    if (event?.success) return this.enqueueEvent(event.data);
    return this.request(path, body);
  }

  reportPlanUsage(reading: CloudPlanObservation): void {
    if (!this.planUsageEnabled || this.stopped) return;
    // A sparse Codex update can omit the plan or a sibling window. Give each its own timestamp.
    const queue = (field: string, value: CloudPlanObservation) => {
      const key = reading.provider + "/" + field;
      const prior = this.planUsage.get(key);
      if (prior && (prior.loginRevision === reading.loginRevision ? prior.observedAt > reading.observedAt
        : BigInt(prior.loginRevision) > BigInt(reading.loginRevision))) return;
      if (!prior && this.planUsage.size >= 8) this.planUsage.delete(this.planUsage.keys().next().value!);
      this.planUsage.set(key, value);
    };
    if (reading.plan) queue("plan", { ...reading, windows: null });
    else if (!reading.windows) queue("login", reading);
    for (const window of reading.windows ?? []) queue("window/" + window.id, { ...reading, plan: null, windows: [window] });
  }

  setLiveWaiting(on: boolean): void {
    if (on === this.liveWaiting) return;
    this.liveWaiting = on; this.waitingSent = this.waitingConfirmed = null;
    this.reportWaiting();
  }
  setWaiting(chats: readonly string[], report = true): void {
    const next = [...new Set(chats)].sort().slice(0, 128);
    if (next.length === this.waiting.length && next.every((chat, i) => chat === this.waiting[i])) return;
    this.waiting = next; this.waitingSeq++;
    if (report) this.reportWaiting();
  }
  private waitingDue(): boolean { return this.liveWaiting && this.waitingConfirmed !== this.waitingSeq; }
  private waitingNew(): boolean { return this.waitingDue() && this.waitingSent !== this.waitingSeq; }
  private reportWaiting(): void {
    if (!this.waitingNew() || !this.registered || this.stopped) return;
    if (this.activityFlight) this.activityRequested = true; else void this.activity();
  }
  setHistoryGzip(on: boolean): void { this.historyGzip = on; }
  setTurnEvents(on: boolean): void {
    this.turnEvents = on;
    if (!on) this.detachEvents(this.queuedEvents.splice(0));
  }
  private eventsEnabled(): boolean { return this.turnEvents && !this.eventsRefused && !this.historyBatchRefused && !this.stopped; }
  private enqueueEvent(event: CloudV2TurnEvent, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const queued: QueuedTurnEvent = { event, settled: false, resolve, reject };
      if (signal?.aborted) { reject(new Error("Worker request cancelled.")); return; }
      // The caller stops waiting; the event may still be delivered, which is harmless.
      const abort = () => {
        const index = this.queuedEvents.indexOf(queued);
        if (index >= 0) this.queuedEvents.splice(index, 1);
        settleEvent(queued, undefined, new Error("Worker request cancelled."));
      };
      if (signal) { signal.addEventListener("abort", abort, { once: true }); queued.release = () => signal.removeEventListener("abort", abort); }
      this.queuedEvents.push(queued);
      this.scheduleEvents();
    });
  }
  /** Coalesces a turn's end (its outcome, then its retirement) into one batch, or rides on the history batch now on
   * the wire. Events never wait behind a failed batch: that one goes alone, they go through their own routes. */
  private scheduleEvents(): void {
    if (this.eventsTimer || !this.queuedEvents.length) return;
    this.eventsTimer = setTimeout(() => {
      this.eventsTimer = undefined;
      if (!this.queuedEvents.length) return;
      if (this.pendingHistory && !this.historyRequestActive) { this.detachEvents(this.queuedEvents.splice(0)); return; }
      // A batch on the wire: these follow it, but not for longer than a short bound (its own timeout is 10 s).
      if (this.historyRequestActive) {
        const waiting = [...this.queuedEvents];
        setTimeout(() => {
          const late = waiting.filter(queued => !queued.settled && this.queuedEvents.includes(queued));
          for (const queued of late) this.queuedEvents.splice(this.queuedEvents.indexOf(queued), 1);
          this.detachEvents(late);
        }, TURN_EVENTS_WAIT_MS).unref?.();
      }
      this.historyFlight = this.historyFlight.catch(() => false).then(async () => {
        if (this.pendingHistory) { this.detachEvents(this.queuedEvents.splice(0)); return false; }
        if (!this.queuedEvents.length) return true;
        this.pendingHistory = { sequence: this.historySequence + 1, frames: [] };
        try { await this.commitHistory(); return true; }
        catch (error) { this.failed(error); return false; }
      });
    }, TURN_EVENTS_COALESCE_MS);
    this.eventsTimer.unref?.();
  }
  /** Each event answers as its own route would have: a reply, or the HttpFailure of its refusal. */
  private settleEvents(events: readonly QueuedTurnEvent[], results: ReadonlyArray<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; code?: string | undefined }>): void {
    for (const [index, queued] of events.entries()) {
      const result = results[index]!;
      if (result.ok) { settleEvent(queued, result.value); continue; }
      const code = CloudV2ContextErrorCodeSchema.safeParse(result.code);
      const failure = new HttpFailure(result.status, undefined, undefined, code.success ? code.data : undefined);
      if (result.status === 401) this.failed(failure);
      settleEvent(queued, undefined, failure);
    }
  }
  /** Each event through its own route, as before turn-events-v1; the caller's own retries take over from there. */
  private detachEvents(events: readonly QueuedTurnEvent[]): void {
    const open = events.filter(queued => !queued.settled);
    if (open.length) void this.sendEventsAlone(open);
  }
  /** Concurrently, as each had its own request before turn events. */
  private async sendEventsAlone(events: readonly QueuedTurnEvent[]): Promise<void> {
    await Promise.all(events.filter(queued => !queued.settled).map(async queued => {
      try {
        settleEvent(queued, queued.event.t === "outcome" ? await this.request("prompts/outcome", queued.event.outcome)
          : await this.request(`execution-leases/${queued.event.contextId}/retired`, queued.event.retired));
      } catch (error) {
        if (error instanceof HttpFailure && error.status === 401) this.failed(error);
        settleEvent(queued, undefined, error);
      }
    }));
  }

  readonly driveTicket: import("./drive").RequestTicket = async (binding, signal) => {
    try {
      return await this.request("drive/ticket", { projects: [{ project: binding.project, kind: binding.private ? "both" : "project" }] }, signal);
    } catch (error) {
      if (error instanceof HttpFailure && [401, 403, 404].includes(error.status)) return { refused: error.status };
      throw error;
    }
  };

  async notifyUser(request: NotifyUserWorkerRequest, signal?: AbortSignal): Promise<NotifyUserDelivery> {
    const body = NotifyUserWorkerRequestSchema.parse(request);
    // The same id and body on every try: a replay is inert on the server.
    for (let attempt = 0; ; attempt++) {
      try { await this.request("notifications", body, signal, 10_000); return "sent"; }
      catch (error) {
        if (error instanceof HttpFailure) {
          if (error.status === 409) return "already_notified";
          if (error.status === 429) return "rate_limited";
          if (error.status >= 400 && error.status < 500 && error.status !== 408) throw error;
        }
        if (attempt >= 2 || signal?.aborted) throw error;
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, 500 * 2 ** attempt); timer.unref?.(); });
      }
    }
  }
  async reportSetup(status: CloudV2SetupStatus): Promise<void> {
    await this.request("setup", CloudV2SetupStatusSchema.parse(status), undefined, 10_000);
  }
  async reportRepositorySetup(repository: string, status: CloudV2SetupStatus): Promise<void> {
    await this.request("repository-setup", CloudV2RepositorySetupStatusSchema.parse({ repository, status }), undefined, 10_000);
  }
  async reportCheckoutFailure(cause?: CloudV2CheckoutFailure): Promise<void> {
    this.checkoutFailed = true;
    this.checkoutCause = cause ?? this.checkoutCause;
    try {
      // An older control plane refuses any field here: the cause goes only where config.checkoutFailureCause offered it.
      const reply = await this.request("checkout-failed", this.checkoutFailureCause && this.checkoutCause ? CloudV2CheckoutFailureSchema.parse(this.checkoutCause) : {});
      if (reply.ok !== true) throw new Error("Invalid checkout failure acknowledgement.");
    } catch (error) {
      if (error instanceof HttpFailure && error.status === 404) { this.checkoutFailed = false; return; }
      throw error;
    }
    this.options.onStatus?.("stopped");
  }
  /** One small request, no retries or recovery side effects, like a timing. */
  reportTurnFailure(failure: CloudV2TurnFailure): void {
    const parsed = CloudV2TurnFailureSchema.safeParse(failure);
    if (this.stopped || !this.registered || !parsed.success) return;
    void this.request("turn-failed", parsed.data, undefined, 2000).catch(() => {});
  }
  reportTiming(record: CloudV2WorkerTiming): void {
    if (this.stopped || !this.registered || this.reportedTimings.has(record.phase)) return;
    const parsed = CloudV2WorkerTimingSchema.safeParse(record);
    if (!parsed.success) return;
    this.reportedTimings.add(record.phase);
    // boot-timings-v1: batched with the startup marks (or the next burst); an older control plane keeps single posts.
    if (this.bootTimings) { this.enqueueTiming(parsed.data); return; }
    // At most one small request per startup phase, no retries or recovery side
    // effects. Older control planes return 404 without affecting the worker.
    void this.request("timing", parsed.data, undefined, 2000).catch(() => {});
  }
  /** Team sharing 3A: the sync socket's handle goes through the worker's execution contexts. */
  private design?: import("./design").DesignHandler;
  setDesignHandler(handler: import("./design").DesignHandler): void { this.design = handler; }
  private designEngine?: import("./inbound-bridge").DesignEngineHost;
  setDesignEngine(engine: import("./inbound-bridge").DesignEngineHost): void { this.designEngine = engine; }
  setSyncContexts(contexts: SyncContexts): void { this.syncContexts = contexts; }
  private syncContexts?: SyncContexts;
  setSyncLayout(layout: SyncLayout): void { this.syncLayout = layout; this.listener.syncLayoutChanged(); }
  private syncLayout?: SyncLayout;

  async mcpAuthorization(id: string, force = false, signal?: AbortSignal, contextId?: string): Promise<McpAuthorization> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new Error("Invalid MCP server identity.");
    let reply: Record<string, unknown>;
    // Team sharing: an activated context's server is authorized as that context's person.
    try { reply = await this.request(`mcp/${id}/authorization`, contextId ? { force, contextId } : { force }, signal, 35_000); }
    catch (error) {
      // This 401 authenticates the worker, not the user's MCP account.
      if (error instanceof HttpFailure && error.status === 401) {
        this.failed(error);
        throw mcpFailureError({ source: "mcp", serverId: id, reason: "unreachable" });
      }
      throw mcpFailureError(mcpFailure(id, error));
    }
    if (!reply.headers || typeof reply.headers !== "object" || Array.isArray(reply.headers) ||
      Object.keys(reply.headers).length > 128 || Object.entries(reply.headers).some(([key, value]) =>
        !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || typeof value !== "string" || value.length > 16384 || /[\r\n\0]/.test(value)) ||
      (reply.expiresAt !== undefined && (typeof reply.expiresAt !== "number" || !Number.isSafeInteger(reply.expiresAt) || reply.expiresAt <= 0)))
      throw new Error("Invalid MCP authorization response.");
    return { headers: reply.headers as Record<string, string>, ...(reply.expiresAt === undefined ? {} : { expiresAt: reply.expiresAt as number }) };
  }
  /** Always allow (mcp-always-allow-v1): the control plane saves it as the turn's person, if they may still change the
   * server's rules. Only success resolves; the reply carries nothing the worker keeps. */
  async mcpAlwaysAllow(request: { contextId: string; serverId: string; tool: string; readOnly: boolean }, signal?: AbortSignal): Promise<void> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.serverId)) throw new Error("Invalid MCP server identity.");
    try { await this.request(`mcp/${request.serverId}/always-allow`, { contextId: request.contextId, tool: request.tool, readOnly: request.readOnly }, signal, 15_000); }
    catch (error) {
      // This 401 authenticates the worker, not the person.
      if (error instanceof HttpFailure && error.status === 401) this.failed(error);
      throw error;
    }
  }
  private recover(): void {
    if (this.stopped) return;
    if (this.recovering) { this.recoverRequested = true; return; }
    // live-waiting-v1: the first report after every (re)connect carries the set again.
    this.waitingSent = this.waitingConfirmed = null;
    this.recovering = (async () => {
      if (this.pendingEnvironment) await this.reportEnvironment(this.pendingEnvironment);
      if (this.environmentFailed) return;
      if (this.checkoutFailed) {
        await this.reportCheckoutFailure();
        if (this.checkoutFailed) return;
      }
      if (!this.listening) {
        try {
          await this.listener.start(async frame => {
          // Hold early viewers until local services are published. Stop must
          // reach the owner that can cancel an in-flight configuration.
          if (!this.bootstrapped && frame.t !== "stop") {
            if (this.initialControls >= 64) throw new Error("Worker is initializing.");
            this.initialControls++;
            try { await this.initial; } finally { this.initialControls--; }
          }
          await this.control(frame);
        });
        } catch (error) {
          // A late bind is visible, not inferred: name why the listener could not start.
          const code = (error as NodeJS.ErrnoException)?.code;
          const reason = code === "ENOENT" ? "missing" : code === "EADDRINUSE" || code === "EACCES" ? "bind" : "invalid";
          this.options.log?.(`boot listener-failed reason=${reason} uptime=${Math.round(process.uptime() * 1000)} boot=${this.bootId}`);
          throw error;
        }
        this.listening = true;
        this.mark("worker_listening");
      }
      if (!this.registered) {
        this.helloSequence++; this.mark("worker_hello_sent");
        const reply = await this.request("hello", helloBody(this.options.runtimeSha256, this.bootId), undefined, 30_000);
        if (reply.programActivity === true) this.reportProgramActivity = () => {
          void this.request("program-activity", {}, undefined, 3000).catch(() => {});
        };
        if (reply.agentProgress === true) this.reportAgentProgress = (deliveryId) => {
          void this.request("agent-progress", { deliveryId }, undefined, 3000).catch(() => {});
        };
        if (typeof reply.firstWordsUntil === "number" && Number.isSafeInteger(reply.firstWordsUntil)) this.firstWordsUntil = reply.firstWordsUntil;
        this.mark("worker_hello_acked");
        this.registered = true;
        await this.handlers!.open();
        await this.configuration(reply);
      } else {
        // A committed POST may have lost its response. Complete that exact
        // request before taking a new snapshot or advancing its sequence.
        await this.historyFlight;
        await this.commitHistory();
        await this.configuration(await this.request("config"));
      }
      this.bootstrapped = true; this.releaseInitial();
      if (!this.appliedReady) {
        // Initial configuration and its control barrier are done: a diagnostic hint, never authority.
        this.mark("worker_applied_ready"); this.appliedReady = true;
        if (this.bootTimings) this.sendTimings(); else this.pendingTimings.length = 0;
        const report = this.options.wakeSample;
        if (report) void Promise.resolve().then(report).then(sample => this.request("wake-sample", sample, undefined, 2000)).catch(() => {});
      }
      this.attempt = 0; this.options.onStatus?.("connected"); this.scheduleHeartbeat();
      // A busy worker's reports were lost while it was away, and the control plane stops a workspace whose worker goes
      // silent with a turn pending: report busy now, not at the next pulse (an unchanged configuration reports nothing).
      if (!this.idle || this.pendingCompletionAt !== undefined) void this.activity(); else this.reportWaiting();
    })().catch(error => this.failed(error)).finally(() => {
      this.recovering = undefined;
      if (this.recoverRequested) { this.recoverRequested = false; this.recover(); }
    });
  }
  /** history-batch-v1: frames from any chats in one request (sequences first..first+n-1), one control-plane transaction. */
  async sendHistoryBatch(frames: Array<Extract<CloudV2WorkerFrame, { t: "history" }>>): Promise<boolean> {
    if (this.stopped || !this.registered || !frames.length || frames.some(frame => !CloudV2WorkerFrameSchema.safeParse(frame).success)) return false;
    this.historyFlight = this.historyFlight.catch(() => false).then(async () => {
      if (this.pendingHistory) return false;
      this.pendingHistory = { sequence: this.historySequence + 1, frames: structuredClone(frames) };
      try { await this.commitHistory(); return true; }
      catch (error) { this.failed(error); return false; }
    });
    return this.historyFlight;
  }
  private async commitHistory(): Promise<void> {
    const pending = this.pendingHistory;
    if (!pending) return;
    if ("frames" in pending) {
      const last = pending.sequence + pending.frames.length - 1;
      // Taken once: a replay after a lost reply resends exactly these (each event is idempotent).
      pending.events ??= this.eventsEnabled() ? this.queuedEvents.splice(0, CLOUD_V2_MAX_TURN_EVENTS) : [];
      let gzip = false;
      while (!this.historyBatchRefused) {
        const events = pending.events;
        if (!pending.frames.length && !events.length) { this.pendingHistory = undefined; return; }
        try {
          this.historyRequestActive = true;
          let raw: Record<string, unknown>;
          gzip = this.historyGzip && !this.historyGzipRefused;
          try {
            raw = await this.request("history/batch", { bootId: this.bootId, sequence: pending.sequence,
              frames: pending.frames.map(({ t: _t, ...frame }) => frame), ...(events.length ? { events: events.map(queued => queued.event) } : {}) },
              undefined, undefined, undefined, gzip);
          } finally { this.historyRequestActive = false; }
          const reply = CloudV2WorkerHistoryBatchReplySchema.safeParse(raw);
          if (!reply.success || reply.data.sequence !== last) throw new Error("Invalid history acknowledgement.");
          if ((reply.data.events?.length ?? 0) !== events.length) throw new EventsRefused();
          this.historySequence = last; this.pendingHistory = undefined;
          this.settleEvents(events, reply.data.events ?? []);
          this.scheduleEvents();
          return;
        } catch (error) {
          // A control plane (or a proxy) that does not take the encoding: the same batch again as plain JSON, and no
          // gzip for the rest of this boot. The plain retry meets every other refusal below as before.
          if (gzip && error instanceof HttpFailure && (error.status === 400 || error.status === 413 || error.status === 415)) {
            this.historyGzipRefused = true; continue;
          }
          if (error instanceof HttpFailure && error.status === 404) {
            // A control plane rolled back past history-batch-v1: no more batches (or batched events) this boot, and
            // the events must not wait for the per-frame fallback below to succeed.
            this.historyBatchRefused = true;
            pending.events = [];
            this.detachEvents([...events, ...this.queuedEvents.splice(0)]);
            break;
          }
          if (error instanceof HttpFailure && error.status === 401) {
            for (const queued of [...events, ...this.queuedEvents.splice(0)]) settleEvent(queued, undefined, error);
            throw error;
          }
          // The events leave this batch whatever went wrong, with any left beyond its cap: they never wait for it.
          const rest = this.queuedEvents.splice(0);
          if (!events.length) { this.detachEvents(rest); throw error; }
          pending.events = [];
          this.detachEvents([...events, ...rest]);
          // An N-1 control plane (its strict schema answers 400) or one that ignored the events: frames again alone, no
          // more events this boot. Another refusal (a 409 gap, a 429) keeps events on.
          const refused = error instanceof EventsRefused || error instanceof HttpFailure && error.status === 400;
          if (refused) { this.eventsRefused = true; continue; }
          if (!pending.frames.length) { this.pendingHistory = undefined; return; }
          throw error;
        }
      }
      const events = pending.events;
      // The same frames at the same sequences, one request each: the server applies exactly this per frame.
      for (const [index, frame] of pending.frames.entries()) {
        const sequence = pending.sequence + index;
        if (sequence <= this.historySequence) continue;
        const reply = await this.request("history", { ...frame, bootId: this.bootId, sequence });
        if (reply.sequence !== sequence) throw new Error("Invalid history acknowledgement.");
        this.historySequence = sequence;
      }
      this.pendingHistory = undefined;
      this.detachEvents([...events, ...this.queuedEvents.splice(0)]);
      return;
    }
    const reply = await this.request("history", { ...pending.frame, bootId: this.bootId, sequence: pending.sequence });
    if (reply.sequence !== pending.sequence) throw new Error("Invalid history acknowledgement.");
    this.historySequence = pending.sequence; this.pendingHistory = undefined;
    this.scheduleEvents();
  }
  private async configuration(value: Record<string, unknown>): Promise<void> {
    const frame = WorkerConfigReplySchema.parse(value).config;
    if (frame.t !== "config") throw new Error("Invalid worker configuration.");
    this.planUsageEnabled = frame.planUsage === 1;
    if (!this.planUsageEnabled) this.planUsage.clear();
    this.bootTimings = frame.bootTimings === 1; this.flushBootMarks();
    await this.control(frame);
  }
  private async control(frame: CloudV2ControlFrame): Promise<void> {
    if (this.stopped) return;
    if (frame.t === "stop") { await this.handlers!.frame(frame); return; }
    if (frame.t !== "config") { await this.applying; if (!this.stopped) await this.handlers!.frame(frame); return; }
    this.checkoutFailureCause = frame.checkoutFailureCause === 1;
    // Before it queues behind a configuration being applied (github-token-hold-v2).
    this.handlers!.loginRevision?.(frame.loginRevision);
    this.applying =this.applying.catch(() => {}).then(async () => {
      if (frame.workspace.id !== this.options.workspaceId) throw new Error("Invalid worker scope.");
      if (this.applied && BigInt(frame.loginRevision) < BigInt(this.applied.loginRevision)) return;
      if (this.applied?.loginRevision === frame.loginRevision && frame.agents.codex && this.applied.agents.codex &&
          frame.agents.codex.expiresAt < this.applied.agents.codex.expiresAt) return;
      this.pendingConfig = frame;
      try { await this.handlers!.frame(frame); }
      finally { if (this.pendingConfig === frame) this.pendingConfig = undefined; }
      this.applied = frame; this.configAt = Date.now();
    });
    await this.applying;
  }
  private async activity(): Promise<void> {
    if (this.stopped || !this.registered) return;
    this.activityRequested = true;
    if (this.activityFlight) return this.activityFlight;
    this.activityFlight = (async () => {
      do {
        this.activityRequested = false;
        const completedAt = this.pendingCompletionAt;
        const idle = this.idle && completedAt === undefined;
        // A busy report that fails does not count: the next one is not held back behind it.
        const reported = this.lastBusy;
        if (idle) this.toldIdle = true; else this.lastBusy = Date.now();
        const waiting = this.waitingDue() ? { seq: this.waitingSeq, chats: this.waiting } : undefined;
        if (waiting) this.waitingSent = waiting.seq;
        const reply = await (async () => {
          // Only the private HTTP route carries readings. Keep them until its reply confirms this exact batch.
          const pending = [...this.planUsage];
          if (!pending.length) {
            const pushed = await this.listener.activity(idle, waiting);
            if (pushed) return pushed;
          }
          let response;
          try { response = await this.request("activity", activityBody(idle, waiting, pending.map(([, reading]) => reading))); }
          catch (error) {
            if (!pending.length || !(error instanceof HttpFailure) || error.status !== 400) throw error;
            this.planUsageEnabled = false;
            this.planUsage.clear();
            response = await this.request("activity", activityBody(idle, waiting));
          }
          const reply = CloudV2WorkerActivityReplySchema.parse(response);
          for (const [key, reading] of pending) if (this.planUsage.get(key) === reading) this.planUsage.delete(key);
          return reply;
        })().catch(error => { if (!idle) this.lastBusy = reported; throw error; });
        if (!idle) this.toldIdle = false;
        if (waiting && reply.waiting === waiting.seq) this.waitingConfirmed = waiting.seq;
        if (this.pendingCompletionAt === completedAt) this.pendingCompletionAt = undefined;
        if (reply.prompts) await this.handlers!.frame({ t: "prompts" });
        if (["stopped", "failed", "deleting", "deleted"].includes(reply.state)) { this.options.onStatus?.("stopped"); return; }
        // Even when the configuration read below fails, a new revision has been seen (github-token-hold-v2).
        this.handlers!.loginRevision?.(reply.loginRevision);
        if (this.configurationStale(reply.loginRevision)) await this.configuration(await this.request("config"));
      } while (this.activityRequested && !this.stopped);
    })().catch(error => this.failed(error)).finally(() => { this.activityFlight = undefined; this.scheduleHeartbeat(); });
    return this.activityFlight;
  }
  /** A boot's first configuration takes a while to apply and the worker reports activity meanwhile: the revision being
   * applied is not stale. If that application fails, the reconnect (hello's) or the next report reads it again. */
  private configurationStale(revision: string): boolean {
    if (this.pendingConfig?.loginRevision === revision) return false;
    return revision !== this.applied?.loginRevision || Date.now() - this.configAt >= 12 * 60 * 60_000;
  }
  private scheduleHeartbeat(): void {
    clearTimeout(this.heartbeat);
    if (this.stopped) return;
    // A random boot phase spreads safety reads without extending the minute
    // repair bound or turning the socket's ping cadence into database work.
    const elapsed = ((Date.now() - this.pulsePhase) % this.pulseMs + this.pulseMs) % this.pulseMs;
    this.heartbeat = setTimeout(() => { void this.activity(); }, this.pulseMs - elapsed);
    this.heartbeat.unref();
  }
  private failed(error: unknown): void {
    if (this.stopped) return;
    if (this.registered && error instanceof HttpFailure && error.status === 401) { this.options.onStatus?.("unauthorized"); return; }
    this.options.onStatus?.(this.registered ? "disconnected" : "credential-unavailable");
    // An unregistered boot keeps retrying rather than exiting: hello records the boot before it configures, and a
    // recorded boot blocks token re-delivery, the only path that restarts a unit past systemd's start limit.
    if (this.retry) return;
    // Jittered: every VM loses the control plane at once on a deploy, an outage or a database failover.
    const delay = equalJitter(Math.min(this.options.retryMaxMs ?? 30_000, (this.options.retryBaseMs ?? 1000) * 2 ** Math.min(this.attempt++, 5)), this.options.random);
    this.retry = setTimeout(() => { this.retry = undefined; this.recover(); }, delay);
    this.retry.unref();
  }
  private async request(path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 10_000, reuseContextId?: string, gzip = false, headers?: Record<string, string>): Promise<Record<string, unknown>> {
    const deadline = Date.now() + timeoutMs;
    if (this.stopped) throw new Error("Worker stopped.");
    const controller = new AbortController(); this.requests.add(controller);
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeoutMs); timer.unref();
    try {
      const token = await new Promise<string>((resolve, reject) => {
        const cancelled = () => { controller.signal.removeEventListener("abort", cancelled); reject(new Error("Worker request cancelled.")); };
        if (controller.signal.aborted) { cancelled(); return; }
        controller.signal.addEventListener("abort", cancelled, { once: true });
        void readWorkerToken(this.options.tokenFile ?? WORKER_TOKEN_FILE).then(value => {
          controller.signal.removeEventListener("abort", cancelled); resolve(value);
        }, error => { controller.signal.removeEventListener("abort", cancelled); reject(error); });
      });
      controller.signal.throwIfAborted();
      if (this.stopped) throw new Error("Worker stopped.");
      if (deadline <= Date.now()) throw new Error("Worker request timed out.");
      const payload = body === undefined ? undefined : JSON.stringify(body);
      if (payload && Buffer.byteLength(payload) > CLOUD_V2_MAX_FRAME_BYTES) throw new Error("Worker payload too large.");
      const compressed = payload !== undefined && gzip ? await gzipAsync(payload) : undefined;
      // Past the shared ratio the control plane would refuse it (413): this one batch goes plain, gzip stays on.
      const encoded = compressed && Buffer.byteLength(payload!) <= compressed.byteLength * CLOUD_V2_HISTORY_GZIP_MAX_RATIO ? compressed : payload;
      const response = await (this.options.fetch ?? fetch)(joinBasePath(this.options.apiUrl, `/v2/cloud/worker/${path}`), {
        method: payload === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "X-Zeros-Worker-Boot": this.bootId, ...headers,
          ...(encoded instanceof Uint8Array ? { "Content-Encoding": "gzip" } : {}),
          // An HTTP header is ignored by older control planes; adding a JSON
          // field would break their strict hello schema before configuration.
          ...WORKER_FEATURES_HEADER,
          ...(reuseContextId ? { [SHARED_TURN_CONTEXT_HEADER]: reuseContextId } : {}),
          ...(this.options.runtimeHandoff ? { "X-Zeros-Runtime-Handoff": this.options.runtimeHandoff.id } : {}) },
        ...(encoded === undefined ? {} : { body: encoded }), redirect: "error", signal: controller.signal,
      });
      if (!response.ok || ((path === "bot-reply" || path === "bot-source") && response.status !== 200)) {
        let code: "mcp_auth_required" | undefined, githubReason: CloudGithubUnavailableReason | undefined, contextCode: string | undefined, agent: string | undefined,
          loginRequiredFrom: "self" | "creator" | undefined, said: { code: string; message: string } | undefined;
        if ((path.startsWith("mcp/") && response.status === 409) || path === "github-token" || path.startsWith(AGENT_HANDOVERS) || decodesContext(path)) {
          const reader = response.body?.getReader();
          const chunks: Uint8Array[] = []; let bytes = 0;
          try {
            while (reader) {
              const chunk = await reader.read(); if (chunk.done) break;
              bytes += chunk.value.byteLength; if (bytes > 8192) break;
              chunks.push(chunk.value);
            }
            if (bytes <= 8192) {
              const error = JSON.parse(Buffer.concat(chunks).toString("utf8"))?.error;
              if (path.startsWith("mcp/") && error?.code === "mcp_auth_required") code = "mcp_auth_required";
              if (path.startsWith(AGENT_HANDOVERS) && typeof error?.code === "string" && typeof error.message === "string") said = { code: error.code, message: error.message };
              const parsed = CloudV2ContextErrorCodeSchema.safeParse(error?.code);
              if (decodesContext(path) && parsed.success) {
                contextCode = parsed.data;
                if (error?.agent === "codex" || error?.agent === "claude" || error?.agent === "cursor") agent = error.agent;
                if (error?.loginRequiredFrom === "self" || error?.loginRequiredFrom === "creator") loginRequiredFrom = error.loginRequiredFrom;
              }
              if (path === "github-token" && error?.code === "github_token_unavailable") {
                const reason = CloudGithubUnavailableReasonSchema.safeParse(error.reason);
                if (reason.success) githubReason = reason.data;
              }
            }
          } catch { /* Only the confirmed code can name a provider sign-in problem. */ }
          finally { await reader?.cancel(); }
        } else await response.body?.cancel();
        throw new HttpFailure(response.status, code, githubReason, contextCode, agent, loginRequiredFrom, said);
      }
      if (response.status === 204) { await response.body?.cancel(); return {}; }
      const reader = response.body?.getReader();
      // An accepted (202) answer may carry no body, as notify-user-v1's does.
      if (!reader) { if (response.status === 202) return {}; throw new Error("Empty worker control response."); }
      const chunks: Uint8Array[] = []; let bytes = 0;
      for (;;) {
        const chunk = await reader.read(); if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > CLOUD_V2_MAX_FRAME_BYTES) { await reader.cancel(); throw new Error("Worker control response too large."); }
        chunks.push(chunk.value);
      }
      if (response.status === 202 && bytes === 0) return {};
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid worker control response.");
      return value as Record<string, unknown>;
    } finally { clearTimeout(timer); signal?.removeEventListener("abort", abort); this.requests.delete(controller); }
  }
}
