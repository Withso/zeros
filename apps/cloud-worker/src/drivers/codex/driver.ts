import { CodexSteerReceipts, supportsCodexSteerReceipts } from "@zeros/protocol/codex-steering";
import type { SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import { legacyCodexConnections, readCodexConnections, type McpStatusPage } from "@zeros/protocol/codex-mcp-inventory";
import { randomUUID } from "node:crypto";
import { codexPlanUsage } from "../plan-usage";
import { createRequire } from "node:module";
import path, { dirname, join } from "node:path";
import { CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE, codexAnyModeAllowed, codexApprovalsReviewer, codexLocalSessionsAllowed, codexModeAllowed, codexModePolicy, codexPolicyBlockedMessage, resolveCodexMode, type CodexPolicyRequirements, codexQuestionFeatureArgs, mapCodexUserInputToQuestion, mapNativeQuestionAnswerToCodex, isCodexApprovalMethod,
  mapCodexApprovalToPermission, mapCodexPermissionResponse, defaultCodexApprovalResponse, codexFileChangePaths,
  type ContentBlock, type PromptResponse, type SessionNotification, type QuestionResponse, type RequestPermissionResponse } from "@zeros/protocol/agent-events";
import type { SteerOutcome } from "@zeros/protocol/messages";
import { codexModelUnavailableMessage } from "@zeros/protocol/model-rejection";
import { codexLimitResetsAt, mergeCodexLimits } from "@zeros/protocol/usage-limit-reset";
import { CODEX_FAST_CATALOG_UNAVAILABLE, chatSpeed, codexSpeedTiers, serviceTierForSpeed, type ChatSpeed, type CodexSpeedTiers } from "@zeros/protocol/codex-service-tiers";
import { cloudAgentInstructions, logProviderDiagnostic, redactDriverMessage, redactDriverValue, type Driver, type DriverOpen } from "../driver";
import { normalizeProviderError } from "../shared/provider-error";
import { retainProviderFailure } from "../../provider-failure";
import { WorkspaceError } from "../../workspace/scope";
import { unsupportedInputNotice } from "../shared/unsupported-input";
import { CLOUD_INPUT_TIMEOUT_MS, MCP_INPUT_BUDGET_MS, cleanInteraction, nativeInputResponse } from "../shared/native-input";
import { answerMcpElicitation, codexFullAccessElicitation, buildMcpElicitationQuestion, mcpElicitationAuditInput, type McpElicitationRequestLike } from "@zeros/protocol/mcp-elicitation";
import { driverTiming } from "../../agent-timings";
import { JsonRpcProcess, RpcError } from "../shared/json-rpc-process";
import { agentEnvironment, mergeGitEnvironment } from "../shared/agent-environment";
import { CodexEventMapper } from "./event-mapper";
import { WORKSPACE_TOOLS_MCP_KEY, WORKSPACE_TOOL_TIMEOUT_MS } from "../../mcp/workspace-tools";
import { CodexBackgroundWork } from "./background-work";
// The gateway owns tool approval and counts only active work toward the two minutes.
const GATEWAY_TOOL_APPROVAL = { default_tools_approval_mode: "approve", tool_timeout_sec: MCP_INPUT_BUDGET_MS / 1000 + 120 } as const;

export const CODEX_VERSION = "0.180.0";

interface CodexOptions {
  /** Offline fixtures may replace the executable; production uses the pinned package. */
  command?: string;
  args?: string[];
  environment?: NodeJS.ProcessEnv;
  gitEnvironment?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  interruptTimeoutMs?: number;
  killAfterMs?: number;
}

interface Turn {
  input: ReturnType<typeof nativeInput>;
  review?: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  observed?: boolean;
  abort: AbortController;
  id?: string;
  model?: string;
  effort: ReturnType<typeof codexEffort>;
  fastTier: string | null;
  speedPinned: boolean;
  settingsPending?: Promise<void>;
  stopping: boolean;
  ack: Promise<void>;
  acknowledge: () => void;
  promise: Promise<PromptResponse>;
  resolve: (response: PromptResponse) => void;
  reject: (error: Error) => void;
  done: Promise<void>;
  finish: () => void;
  buffered: Array<{ method: string; params: unknown }>;
  interrupt?: Promise<void>;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** One native app-server process per chat; no Local engine services are loaded. */
export class CodexDriver implements Driver {
  private readonly listeners = new Set<(event: SessionNotification) => void>();
  /** The account's usage limits as Codex last sent them, for when the one that stops a turn resets. */
  private limits: ReturnType<typeof mergeCodexLimits>;
  private rpc?: JsonRpcProcess;
  private steerReceipts?: CodexSteerReceipts;
  private inventory?: CodexBackgroundWork;
  get backgroundWork(): boolean { return this.inventory?.busy ?? false; }
  get backgroundWorkPending(): boolean { return !this.closed && (this.inventory?.checking ?? false); }
  get closed(): boolean { return this.state === "closed"; }
  private mapper?: CodexEventMapper;
  private input?: DriverOpen;
  private nativeSessionId?: string;
  private model?: string;
  private modeId: "read-only" | "full-access" = "full-access";
  private policyRequirements: CodexPolicyRequirements | null = null;
  private readonly lifetime = new AbortController();
  private readonly fileEditPathsByItemId = new Map<string, string[]>();
  private effort?: ReturnType<typeof codexEffort>;
  private speed: ChatSpeed = "off";
  private fastModels = new Map<string, CodexSpeedTiers | undefined>();
  private fastCatalogAvailable = false;
  private loggedFastCatalogUnavailable = false;
  private active?: Turn;
  // A child can still issue requests after the parent has completed.
  private lastApprovalPolicy?: ReturnType<typeof codexModePolicy>["approvalPolicy"];
  private prompting = false;
  private lastTurnId?: string;
  /** A user's thread/compact/start: Codex runs it as its own native turn. */
  private compaction?: { id?: string; settled: Promise<void>; finish: () => void };
  private state: "new" | "opening" | "ready" | "closed" = "new";

  constructor(private readonly options: CodexOptions = {}) {}

  async open(input: DriverOpen): Promise<{ nativeSessionId: string }> {
    if (this.state !== "new") throw new Error("Codex driver has already been opened.");
    if (!input.proxy) throw new Error("Missing Codex proxy configuration.");
    const proxy = new URL(input.proxy.baseUrl);
    if (!["https:", "http:"].includes(proxy.protocol) || proxy.username || proxy.password || proxy.search || proxy.hash)
      throw new Error("Invalid Codex proxy URL.");
    if (!input.proxy.token) throw new Error("Missing Codex proxy token.");
    this.state = "opening";
    this.input = input;
    this.model = input.model;
    if (input.modeId !== undefined && input.modeId !== "read-only" && input.modeId !== "full-access") throw new Error("Invalid Codex mode.");
    this.modeId = input.modeId ?? "full-access";
    this.effort = codexEffort(input.effort);
    this.speed = chatSpeed(input.speed, input.fast);
    this.mapper = new CodexEventMapper({ onLog: message => logProviderDiagnostic("codex", input, message), onAsyncQuestion: request => {
      if (this.state !== "ready" || !input.onQuestion) return;
      void input.onQuestion(cleanInteraction({ ...request, expiresAt: Date.now() + CLOUD_INPUT_TIMEOUT_MS }, input), this.lifetime.signal).catch(() => {});
    }, limitResetsAt: code => codexLimitResetsAt(code, this.limits),
    sessionId: input.sessionId, resumed: !!input.nativeSessionId, emit: (event) => {
      // A configured proxy token must never escape through provider error text
      // or transcript metadata. Native stderr is not observed at all.
      const clean = redactDriverValue(event, this.input);
      for (const emit of this.listeners) emit(clean);
    } });
    const command = this.options.command ?? process.execPath;
    const args = this.options.args ?? [this.pinnedEntry()];
    const config = {
      ...(input.reviewModel && !input.reviewModel.startsWith("claude-") ? { review_model: input.reviewModel } : {}),
      model_provider: "zeros_proxy",
      "model_providers.zeros_proxy.name": "Zeros proxy",
      "model_providers.zeros_proxy.base_url": input.proxy.baseUrl,
      "model_providers.zeros_proxy.env_key": "ZEROS_CLOUD_PROXY_TOKEN",
      "model_providers.zeros_proxy.wire_api": "responses",
      "model_providers.zeros_proxy.requires_openai_auth": false,
    };
    this.rpc = new JsonRpcProcess({
      command, args: [...args, "app-server", ...(input.onQuestion ? codexQuestionFeatureArgs() : []),
        ...Object.entries(config).flatMap(([key, value]) => ["-c", `${key}=${JSON.stringify(value)}`])],
      cwd: input.cwd,
      env: agentEnvironment({ agent: "codex", token: input.proxy.token }, this.options.environment, input.gitEnvironment ? mergeGitEnvironment(this.options.gitEnvironment, input.gitEnvironment) : this.options.gitEnvironment, input.application?.variables, input.zerosEnvironment),
      requestTimeoutMs: this.options.requestTimeoutMs ?? 30_000,
      ...(this.options.killAfterMs !== undefined ? { killAfterMs: this.options.killAfterMs } : {}),
      onNotification: (method, params) => this.notification(method, params),
      onRequest: (method, params, id) => this.nativeRequest(method, params, id),
      onClose: (error) => { this.state = "closed"; this.inventory?.close(); this.mapper?.endAgentActivity(); this.settle(error); this.finishCompaction(); },
      redact: (message) => this.redact(message),
    });
    try {
      const initialized = await this.rpc.request<{ userAgent?: string }>("initialize", { clientInfo: { name: "zeros_cloud_worker", title: "Zeros", version: "0.0.0" }, capabilities: { experimentalApi: true, requiredHumanApproval: true } });
      if (supportsCodexSteerReceipts(initialized?.userAgent)) this.steerReceipts = new CodexSteerReceipts();
      this.rpc.notify("initialized", {});
      const fastModels = this.readFastModels();
      // Managed policy (e.g. requirements.toml in the Cloud Computer) rejects a
      // thread outside its allow-lists, so bound the mode before thread/start.
      this.policyRequirements = await this.readPolicyRequirements();
      if (!codexLocalSessionsAllowed(this.policyRequirements))
        throw new WorkspaceError("invalid-params", CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE);
      const requestedMode = this.modeId;
      const startMode = resolveCodexMode(requestedMode, this.policyRequirements, ["read-only", "full-access"]);
      if (startMode !== "read-only" && startMode !== "full-access")
        // A WorkspaceError keeps the policy text through providerFailure.
        throw new WorkspaceError("invalid-params", codexPolicyBlockedMessage(this.policyRequirements,
          codexAnyModeAllowed(this.policyRequirements, ["read-only", "full-access"]) && (requestedMode === "read-only" || requestedMode === "full-access") ? requestedMode : undefined));
      this.modeId = startMode;
      const reviewer = codexApprovalsReviewer(this.policyRequirements, input.model, startMode);
      const { approvalPolicy, sandboxMode } = codexModePolicy(startMode, this.policyRequirements, reviewer);
      const response = await this.rpc.request<{ thread: { id: string }; model?: string }>(input.nativeSessionId ? "thread/resume" : "thread/start", {
        ...(input.nativeSessionId ? { threadId: input.nativeSessionId, excludeTurns: true } : {}),
        cwd: input.cwd, ...(input.model ? { model: input.model } : {}),
        developerInstructions: cloudAgentInstructions(input),
        modelProvider: "zeros_proxy", approvalPolicy, sandbox: sandboxMode,
        ...reviewer,
        ...(input.mcpServers ? { config: { mcp_servers: Object.fromEntries(Object.entries(input.mcpServers).map(([name, server]) => [name, { url: server.url, http_headers: server.headers,
          ...(name === WORKSPACE_TOOLS_MCP_KEY ? { tool_timeout_sec: WORKSPACE_TOOL_TIMEOUT_MS / 1000 } : GATEWAY_TOOL_APPROVAL) }])) } } : {}),
      });
      if (this.state !== "opening" || typeof response?.thread?.id !== "string" || !response.thread.id)
        throw new Error("Codex returned an invalid session.");
      if (input.nativeSessionId && input.nativeSessionId !== response.thread.id)
        throw new Error("Codex resumed a different native session.");
      this.nativeSessionId = response.thread.id;
      if (input.onBackgroundWorkChange) this.inventory = new CodexBackgroundWork(this.rpc, response.thread.id, input.onBackgroundWorkChange);
      this.model = response.model ?? input.model;
      this.fastModels = await fastModels;
      input.onCodexCatalog?.(new Map([...this.fastModels].map(([id, tiers]) =>
        [id, tiers ? { supportsFast: !!tiers.fast, supportsUltrafast: !!tiers.ultrafast } : {}])));
      if (this.state !== "opening") throw new Error("Codex session closed during startup.");
      this.mapper.handle("thread/started", { thread: { id: this.nativeSessionId } });
      this.state = "ready";
      if (this.modeId !== requestedMode) for (const emit of this.listeners) emit({ sessionId: input.sessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: this.modeId } });
      driverTiming(this.input, "process_ready");
      return { nativeSessionId: this.nativeSessionId };
    } catch (error) {
      const failure = error instanceof WorkspaceError ? error : this.error(error);
      await this.dispose();
      throw failure;
    }
  }

  async toolsInventory(): Promise<SessionToolsInventorySnapshot> {
    this.assertReady();
    const threadId = this.nativeSessionId!;
    const snapshot = await readCodexConnections((cursor, timeoutMs) => this.rpc!.request<McpStatusPage>("mcpServerStatus/list",
      { threadId, detail: "toolsAndAuthOnly", limit: 100, ...(cursor ? { cursor } : {}) }, { timeoutMs, fatalTimeout: false }));
    const entries = snapshot.entries.map(entry => ({ ...entry, canAuthenticate: false }));
    return { ...snapshot, entries: legacyCodexConnections(entries), groups: [{
      kind: "mcp", state: snapshot.state === "ready" ? "ready" : "partial", entries, detail: snapshot.detail,
    }] };
  }

  async prompt(content: ContentBlock[], frozenSpeed?: "fast" | "off"): Promise<PromptResponse> {
    this.assertReady();
    if (this.prompting || this.compaction) throw new Error("Codex already has an active turn.");
    let resolve!: Turn["resolve"], reject!: Turn["reject"], acknowledge!: Turn["acknowledge"], finish!: Turn["finish"];
    const promise = new Promise<PromptResponse>((yes, no) => { resolve = yes; reject = no; });
    const ack = new Promise<void>((yes) => { acknowledge = yes; });
    const done = new Promise<void>((yes) => { finish = yes; });
    const review = content.length === 1 && content[0]?.type === "text" && content[0].text.trim() === "/review";
    // review/start has no per-turn tier and uses a separate review model.
    const fastTier = this.selectedFastTier(this.model, frozenSpeed);
    if (frozenSpeed === "fast" && (!fastTier || review))
      throw new WorkspaceError("agent-unavailable", "Fast is unavailable for this request. Try again later or turn Fast off.");
    if (review && frozenSpeed === "off" && this.input?.reviewFast)
      throw new WorkspaceError("agent-unavailable", "This review requires Fast. Change the review settings and try again.");
    const turn: Turn = { review, input: nativeInput(content), abort: new AbortController(), model: this.model, effort: this.effort,
      fastTier, speedPinned: frozenSpeed !== undefined, stopping: false, promise, resolve, reject, ack, acknowledge, done, finish, buffered: [] };
    this.active = turn; this.prompting = true;
    const reviewSettings = review ? this.reviewSettings() : undefined;
    try {
      // An older native without the method reviews at the chat's settings.
      if (reviewSettings) await this.rpc!.request("thread/settings/update", reviewSettings).catch(() => {});
      this.dispatchTurn(turn, true);
      const response = await promise;
      // Native cancellation can leave independent work. Stop closes inventory before interrupting.
      await this.inventory?.afterTurn();
      return response;
    } finally {
      this.prompting = false;
      // Every turn/start also sends the chat's effort and tier, so a failed restore is corrected next turn.
      if (reviewSettings) await this.rpc?.request("thread/settings/update",
        { threadId: this.nativeSessionId, effort: this.effort ?? null, serviceTier: null }).catch(() => {});
    }
  }

  /** The repository's review effort and Fast, applied only with its own Codex review model. */
  private reviewSettings(): { threadId: string; effort?: string; serviceTier?: string } | undefined {
    const model = this.input?.reviewModel;
    if (!model || model.startsWith("claude-")) return undefined;
    const effort = codexEffort(this.input?.reviewEffort);
    const serviceTier = this.input?.reviewFast ? serviceTierForSpeed("fast", this.fastModels.get(model)) : null;
    if (!effort && !serviceTier) return undefined;
    return { threadId: this.nativeSessionId!, ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}) };
  }

  /** Local's compactContext: the contextCompaction item becomes the standalone
   * manual compaction row, and token usage drops when it completes. */
  async compact(): Promise<{ settled: Promise<void> }> {
    this.assertReady();
    if (this.prompting || this.compaction) throw new Error("Codex is busy. Compact when it finishes.");
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    const compaction = { settled, finish };
    this.compaction = compaction;
    this.mapper!.startTurn();
    this.mapper!.expectManualCompaction();
    try {
      await this.rpc!.request("thread/compact/start", { threadId: this.nativeSessionId });
    } catch (error) {
      // No item is coming; a later automatic compaction must not read as manual.
      this.mapper?.disarmManualCompaction();
      if (this.compaction === compaction) this.finishCompaction();
      throw this.error(error);
    }
    return { settled };
  }

  private finishCompaction(): void {
    const compaction = this.compaction; this.compaction = undefined;
    if (compaction?.id) this.lastTurnId = compaction.id;
    compaction?.finish();
  }

  private dispatchTurn(turn: Turn, allowRetry: boolean): void {
    if (!turn.speedPinned && turn.model === this.model) turn.fastTier = this.selectedFastTier(turn.model);
    this.fileEditPathsByItemId.clear();
    this.mapper!.startTurn({ allowRetryBeforeOutput: allowRetry, retrying: !allowRetry });
    if (allowRetry) driverTiming(this.input, "turn_sent");
    const reviewer = codexApprovalsReviewer(this.policyRequirements, turn.model ?? this.model, this.modeId);
    const { approvalPolicy, sandboxPolicy } = codexModePolicy(this.modeId, this.policyRequirements, reviewer);
    if (!turn.review) this.lastApprovalPolicy = approvalPolicy;
    void this.rpc!.request<{ turn: { id: string; status?: string } }>(turn.review ? "review/start" : "turn/start", turn.review ? {
      threadId: this.nativeSessionId, target: { type: "uncommittedChanges" }, delivery: "inline",
    } : {
      threadId: this.nativeSessionId, input: turn.input, ...(turn.model ? { model: turn.model } : {}),
      ...(turn.effort ? { effort: turn.effort } : {}),
      serviceTierForTurn: turn.fastTier ?? "default",
      // Match Local's complete default-mode settings. Omitting turn.effort
      // alone retains the previous thread override after a model change.
      ...(turn.model ? { collaborationMode: { mode: "default", settings: {
        model: turn.model, reasoning_effort: turn.effort ?? null, developer_instructions: null,
      } } } : {}),
      approvalPolicy, sandboxPolicy, ...reviewer,
    }).then((response) => {
      if (this.active !== turn) return;
      if (typeof response?.turn?.id !== "string" || !response.turn.id) throw new Error("Codex returned an invalid turn.");
      turn.id = response.turn.id;
      this.observe(turn);
      this.lastTurnId = turn.id;
      turn.acknowledge();
      this.mapper!.handle("turn/started", { turn: { id: turn.id } });
      const buffered = turn.buffered.splice(0);
      for (const frame of buffered) this.notification(frame.method, frame.params);
      if (this.active === turn && ["completed", "interrupted", "failed"].includes(response.turn.status ?? ""))
        this.notification("turn/completed", { threadId: this.nativeSessionId, turn: response.turn });
      void this.syncActiveTurnSettings(turn);
    }).catch((error: unknown) => { if (this.active === turn) this.settle(this.error(error)); });
  }

  async steer(content: ContentBlock[]): Promise<SteerOutcome> {
    const turn = this.active;
    if (!turn || turn.stopping || turn.retryTimer) return "queued";
    const input = nativeInput(content);
    await turn.ack;
    if (this.active !== turn || turn.stopping || turn.retryTimer || !turn.id) return "queued";
    // A fresh turn would omit steering input that may already have been delivered.
    this.mapper!.disallowTurnRetry();
    const turnId = turn.id, receipts = this.steerReceipts;
    const clientUserMessageId = receipts ? randomUUID() : undefined;
    const submit = async (): Promise<SteerOutcome> => {
      if (this.active !== turn || turn.stopping || turn.id !== turnId) return "queued";
      try {
        const response = await this.rpc!.request<{ turnId: string }>("turn/steer", {
          threadId: this.nativeSessionId, expectedTurnId: turnId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}),
        });
        return response.turnId === turnId ? "delivered" : "interrupted";
      } catch (error) {
        return error instanceof RpcError && error.code === -32602 ? "queued" : "interrupted";
      }
    };
    return receipts && clientUserMessageId ? receipts.send(turnId, clientUserMessageId, submit) : submit();
  }

  async setModel(model: string): Promise<void> {
    this.assertReady();
    validateModel(model);
    // turn/start owns model changes. A currently running turn keeps its model.
    if (this.model !== model) this.effort = undefined;
    this.model = model;
  }

  /** The mode a turn runs in when `modeId` is asked for: itself when allowed,
   * else a stricter allowed one (never looser), else null. */
  effectiveMode(modeId: string): string | null {
    if (modeId !== "read-only" && modeId !== "full-access") return modeId;
    return resolveCodexMode(modeId, this.policyRequirements, ["read-only", "full-access"]);
  }

  async setMode(modeId: string): Promise<void> {
    this.assertReady();
    if (modeId !== "read-only" && modeId !== "full-access") throw new Error("Invalid Codex mode.");
    if (!codexModeAllowed(modeId, this.policyRequirements)) throw new WorkspaceError("invalid-params", codexPolicyBlockedMessage(this.policyRequirements, modeId));
    this.modeId = modeId;
    for (const emit of this.listeners) emit({ sessionId: this.input!.sessionId,
      update: { sessionUpdate: "current_mode_update", currentModeId: modeId } });
  }

  async updateConfig(config: { model?: string; effort?: string; fast: boolean; speed?: ChatSpeed }): Promise<void> {
    this.assertReady();
    if (config.model !== undefined) { validateModel(config.model); this.model = config.model; }
    this.effort = codexEffort(config.effort);
    this.speed = chatSpeed(config.speed, config.fast);
    if (this.active) await this.syncActiveTurnSettings(this.active);
  }

  private syncActiveTurnSettings(turn: Turn): Promise<void> {
    if (turn.settingsPending) return turn.settingsPending;
    // Publish the promise before the pass, and clear it before resolving. An
    // unchanged snapshot or pending ACK must not strand a same-tick change.
    turn.settingsPending = Promise.resolve().then(async () => {
      try {
        while (this.state === "ready" && this.active === turn && turn.id && !turn.stopping) {
          // Model switches and their remembered knobs apply at turn/start.
          if (turn.model !== this.model) return;
          const effort = this.effort;
          const fastTier = turn.speedPinned ? turn.fastTier : this.selectedFastTier(turn.model);
          const effortChanged = effort !== undefined && effort !== turn.effort;
          const fastChanged = fastTier !== turn.fastTier;
          if (!effortChanged && !fastChanged) return;
          turn.effort = effort; turn.fastTier = fastTier;
          try {
            await this.rpc!.request("turn/settings/update", {
              threadId: this.nativeSessionId, turnId: turn.id,
              ...(effortChanged ? { effort } : {}),
              ...(fastChanged ? { serviceTier: fastTier } : {}),
            }, { fatalTimeout: false });
          } catch {
            // The native runtime validates live-effort support. Its refusal or
            // a lost settings reply cannot fail a running turn. No raw errors.
            console.warn("[codex] Active-turn settings update failed; selections remain set for the next turn.");
          }
        }
      } finally { turn.settingsPending = undefined; }
    });
    return turn.settingsPending;
  }

  async stopRoute(): Promise<void> {
    // The foreground turn may already have spawned work before its first inventory.
    const retire = this.prompting || this.backgroundWork || this.backgroundWorkPending;
    if (retire) this.inventory?.close();
    await this.interrupt();
    if (retire) await this.dispose();
  }

  async interrupt(): Promise<void> {
    const turn = this.active;
    if (!turn) return this.stopCompaction();
    turn.stopping = true;
    if (turn.retryTimer) {
      turn.abort.abort();
      this.settle(undefined, "cancelled");
      return;
    }
    // The interrupt goes out first: the abort releases an open question with an
    // empty answer, which Codex takes for leave to go on.
    turn.interrupt ??= this.stop(turn);
    turn.abort.abort();
    return turn.interrupt;
  }

  private async stop(turn: Turn): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          await turn.ack;
          if (this.active !== turn || !turn.id) return;
          await this.rpc!.request("turn/interrupt", { threadId: this.nativeSessionId, turnId: turn.id });
          await turn.done;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Codex interrupt timed out.")), this.options.interruptTimeoutMs ?? 10_000);
        }),
      ]);
    } catch (error) {
      const failure = this.error(error);
      if (this.active === turn) this.settle(failure);
      await this.dispose();
      throw failure;
    } finally { clearTimeout(timer); }
  }

  /** Stop always releases the compaction; a late native item still maps as the latest turn. */
  private async stopCompaction(): Promise<void> {
    const compaction = this.compaction;
    if (!compaction) return;
    try {
      if (compaction.id && this.state === "ready")
        await this.rpc!.request("turn/interrupt", { threadId: this.nativeSessionId, turnId: compaction.id }, { timeoutMs: this.options.interruptTimeoutMs ?? 10_000, fatalTimeout: false });
    } catch { /* The native turn may already have ended. */ }
    finally { if (this.compaction === compaction) this.finishCompaction(); }
  }

  onEvent(emit: (event: SessionNotification) => void): () => void {
    this.listeners.add(emit);
    return () => this.listeners.delete(emit);
  }

  async dispose(): Promise<void> {
    this.state = "closed"; this.lifetime.abort();
    this.inventory?.close();
    this.fileEditPathsByItemId.clear();
    this.mapper?.endAgentActivity();
    this.settle(new Error("Codex driver was disposed."));
    this.finishCompaction();
    await this.rpc?.dispose();
    this.listeners.clear();
    this.input = undefined;
  }

  private notification(method: string, params: unknown): void {
    const p = record(params);
    if (method === "account/rateLimits/updated") {
      this.limits = mergeCodexLimits(this.limits, p.rateLimits);
      const reading = codexPlanUsage(p.rateLimits);
      if (reading) this.input?.onPlanUsage?.(reading);
    }
    if (p.threadId !== undefined && p.threadId !== this.nativeSessionId) return;
    const turn = this.active;
    const nativeTurn = p.turnId ?? record(p.turn).id;
    const compaction = this.compaction;
    if (!turn && compaction && this.state === "ready" && typeof nativeTurn === "string" && nativeTurn !== this.lastTurnId) {
      // Codex names the compaction's turn only in its notifications.
      compaction.id ??= nativeTurn;
      if (nativeTurn !== compaction.id) return;
      this.mapper!.handle(method, params);
      if (method === "turn/completed") {
        this.mapper!.flushDeferredTerminalNotice();
        this.finishCompaction();
      }
      return;
    }
    if (!turn) {
      // Terminal delivery can precede a final authoritative item snapshot.
      // Preserve its repair while this is still the latest native turn.
      if (this.state === "ready" && this.lastTurnId && nativeTurn === this.lastTurnId)
        this.mapper!.handle(method, params);
      return;
    }
    if (turn.retryTimer) {
      // The original turn can still deliver an authoritative result during backoff.
      const snapshot = method === "turn/completed" && record(p.turn).itemsView === "full";
      if (nativeTurn !== turn.id || (method !== "item/completed" && !snapshot)) return;
    }
    if (!turn.id) {
      if (turn.buffered.length >= 4096) { this.settle(new Error("Codex sent too many events before acknowledgement.")); void this.dispose(); }
      else turn.buffered.push({ method, params });
      return;
    }
    if (nativeTurn !== undefined && nativeTurn !== turn.id) return;
    if (method === "item/started" || method === "item/completed") {
      if (p.threadId === this.nativeSessionId) this.steerReceipts?.observe(p.turnId, p.item);
      const item = record(p.item), paths = codexFileChangePaths(item);
      if (item.type === "fileChange" && typeof item.id === "string" && paths.length) this.fileEditPathsByItemId.set(item.id, paths);
    }
    this.observe(turn);
    this.mapper!.handle(method, params);
    if (this.mapper!.sawTurnTerminal) {
      this.steerReceipts?.complete(turn.id, record(p.turn).items);
      const failure = this.mapper!.terminalFailure ?? this.mapper!.terminalError;
      if (failure && !turn.stopping && this.mapper!.shouldRetryTurn) {
        if (turn.retryTimer) return;
        turn.retryTimer = setTimeout(() => {
          void this.retryTurn(turn);
        }, 1000);
        return;
      }
      this.mapper!.flushDeferredTerminalNotice();
      this.settle(failure ? this.error(failure) : undefined);
    }
  }

  private async retryTurn(turn: Turn): Promise<void> {
    const reverted = turn.id && await this.rpc!.request("thread/revert", {
      threadId: this.nativeSessionId, beforeTurnId: turn.id,
    }, { fatalTimeout: false }).then(() => true, () => false);
    turn.retryTimer = undefined;
    if (this.active !== turn || turn.stopping) return;
    if (!reverted || !this.mapper!.shouldRetryTurn) {
      const failure = this.mapper!.terminalFailure ?? this.mapper!.terminalError;
      this.mapper!.flushDeferredTerminalNotice();
      this.settle(failure ? this.error(failure) : undefined);
      return;
    }
    turn.id = undefined;
    turn.ack = new Promise(acknowledge => { turn.acknowledge = acknowledge; });
    this.dispatchTurn(turn, false);
  }

  private observe(turn: Turn): void {
    if (turn.observed) return;
    turn.observed = true; driverTiming(this.input, "first_provider_event");
  }

  private settle(error?: Error, stopReason = this.mapper?.stopReason): void {
    const turn = this.active;
    if (!turn) return;
    this.steerReceipts?.disconnect();
    this.active = undefined; turn.abort.abort();
    clearTimeout(turn.retryTimer);
    turn.buffered.length = 0;
    turn.acknowledge();
    turn.finish();
    if (error) turn.reject(error);
    else turn.resolve({ stopReason: stopReason!, ...(this.mapper!.turnUsage ? { usage: this.mapper!.turnUsage } : {}), ...(turn.model ? { effectiveModel: turn.model } : {}) });
  }

  private async nativeRequest(method: string, params: unknown, id: string | number): Promise<unknown> {
    const input = this.input, turn = this.active, p = record(params);
    const question = method === "item/tool/requestUserInput";
    const elicitation = method === "mcpServer/elicitation/request";
    const approval = isCodexApprovalMethod(method);
    const sameThread = p.threadId === undefined || p.threadId === this.nativeSessionId;
    if (sameThread && turn && !turn.id && p.turnId !== undefined && (question || approval || elicitation)) {
      // Input can precede turn/start's bounded ACK; its ID must match before publication.
      await nativeInputResponse(() => turn.ack, turn.abort.signal, undefined);
    }
    const running = !!input && this.state === "ready" && !!turn && this.active === turn && !turn.stopping && !turn.retryTimer &&
      !turn.abort.signal.aborted;
    // Codex can correlate an MCP question to a thread but report a null turn id.
    const current = running && sameThread && (p.turnId === undefined || (elicitation && p.turnId === null) || p.turnId === turn.id);
    if (current && (question || approval || (elicitation && input.onQuestion))) this.mapper!.disallowTurnRetry();
    const child = this.state === "ready" && !sameThread && typeof p.threadId === "string" && !turn?.stopping;
    if ((current || child) && typeof this.lastApprovalPolicy === "object") {
      if (approval) return defaultCodexApprovalResponse(method, "decline");
      // Child threads can use tools, but only the owning thread can show a question.
      if (elicitation) {
        const response = codexFullAccessElicitation(p);
        if (response) return response;
      }
    }
    if (question) {
      if (!current) return { answers: {} };
      if (!input.onQuestion) { this.unsupportedInput("question", params); return { answers: {} }; }
      const request = mapCodexUserInputToQuestion(input.sessionId, randomUUID(), String(id), p, Date.now() + CLOUD_INPUT_TIMEOUT_MS);
      request.toolCallId = this.mapper!.emitUserInputToolCall(p) ?? request.toolCallId;
      const response = await nativeInputResponse(() => input.onQuestion!(cleanInteraction(request, input), turn.abort.signal), turn.abort.signal,
        { outcome: { outcome: "dismissed" } } as QuestionResponse);
      return mapNativeQuestionAnswerToCodex(request, response);
    }
    if (approval) {
      if (!current || !input.onPermission) return defaultCodexApprovalResponse(method, current ? "decline" : "cancel");
      const native = { method, params: p };
      const canonical = mapCodexApprovalToPermission({ zerosSessionId: input.sessionId, cwd: input.cwd, fileEditPathsByItemId: this.fileEditPathsByItemId }, native,
        { path, newId: () => String(id) });
      const nativeId = canonical.toolCall.toolCallId;
      const request = { ...canonical, nativeRequestId: String(id), allowLocalPolicies: false,
        toolCall: { ...canonical.toolCall, toolCallId: this.mapper!.toolCallIdFor(nativeId) ?? nativeId, nativeToolCallId: nativeId } };
      const response = await nativeInputResponse(() => input.onPermission!(cleanInteraction(request, input), turn.abort.signal), turn.abort.signal,
        { outcome: { outcome: "cancelled" } } as RequestPermissionResponse);
      return mapCodexPermissionResponse(native, response);
    }
    if (elicitation) {
      // An MCP server's own form mid-turn (D47) takes the composer's place as
      // the chat's question card, as in Local. A sign-in link opens on the
      // person's device, which a cloud turn can't reach.
      if (current && input.onQuestion && p.mode !== "url") {
        const native = p as McpElicitationRequestLike;
        const nativeRequestId = (typeof native.elicitationId === "string" && native.elicitationId) || String(id);
        const request = buildMcpElicitationQuestion({ sessionId: input.sessionId, questionId: randomUUID(), nativeRequestId,
          toolCallId: `mcp-elicitation:${nativeRequestId}`, request: native, fieldHints: true, expiresAt: Date.now() + CLOUD_INPUT_TIMEOUT_MS });
        request.toolCallId = this.mapper!.emitBlockingQuestionToolCall(request.toolCallId, "MCP input requested", mcpElicitationAuditInput(native), request.toolCallId) ?? request.toolCallId;
        const response = await nativeInputResponse(() => input.onQuestion!(cleanInteraction(request, input), turn.abort.signal, native), turn.abort.signal,
          { outcome: { outcome: "dismissed" } } as QuestionResponse);
        const answer = answerMcpElicitation(native, response, true);
        return answer.openUrl ? { action: "cancel", content: null, _meta: null } : answer.response;
      }
      if (current) this.unsupportedInput(p.mode === "url" ? "url" : "elicitation", params);
      return { action: "cancel", content: null, _meta: null };
    }
    throw new RpcError("Unsupported worker request.", -32601);
  }

  private unsupportedInput(kind: "question" | "elicitation" | "url", params: unknown): void {
    const threadId = params && typeof params === "object" && "threadId" in params ? params.threadId : undefined;
    if (!this.input || this.state !== "ready" || (threadId !== undefined && threadId !== this.nativeSessionId)) return;
    const event = unsupportedInputNotice(this.input.sessionId, kind);
    for (const emit of this.listeners) emit(event);
  }

  private assertReady(): void {
    if (this.state !== "ready" || !this.rpc || !this.nativeSessionId) throw new Error("Codex driver is not ready.");
  }
  private selectedFastTier(model: string | undefined, speed = this.speed): string | null {
    if (speed === "off") return null;
    const tier = model ? this.fastModels.get(model) : undefined;
    if (!tier && !this.fastCatalogAvailable && !this.loggedFastCatalogUnavailable) {
      this.loggedFastCatalogUnavailable = true;
      logProviderDiagnostic("codex", this.input!, CODEX_FAST_CATALOG_UNAVAILABLE);
    }
    return serviceTierForSpeed(speed, tier);
  }

  private async readFastModels(): Promise<Map<string, CodexSpeedTiers | undefined>> {
    const supported = new Map<string, CodexSpeedTiers | undefined>();
    let cursor: string | undefined;
    const seen = new Set<string>();
    const deadline = performance.now() + 2500;
    try {
      do {
        const timeoutMs = Math.ceil(deadline - performance.now());
        if (timeoutMs <= 0 || seen.size >= 32) break;
        const page = await this.rpc!.request<{
          data?: Array<{ id?: string; hidden?: boolean; serviceTiers?: unknown; additionalSpeedTiers?: unknown }>;
          nextCursor?: string | null;
        }>("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) }, { timeoutMs, fatalTimeout: false });
        if (!Array.isArray(page?.data) || supported.size + page.data.length > 2048) break;
        this.fastCatalogAvailable = true;
        for (const model of page.data) {
          if (!model || model.hidden || typeof model.id !== "string" || !model.id || model.id.length > 256) continue;
          const tier = codexSpeedTiers(model);
          supported.set(model.id, tier);
        }
        cursor = typeof page.nextCursor === "string" && !seen.has(page.nextCursor) ? page.nextCursor : undefined;
        if (cursor) seen.add(cursor);
      } while (cursor);
    } catch {
      // A later catalog page can fail without invalidating tiers already advertised.
    }
    return supported;
  }

  /** Older app-servers lack the method; a failed read means unrestricted. */
  private async readPolicyRequirements(): Promise<CodexPolicyRequirements | null> {
    try {
      const response = await this.rpc!.request<{ requirements?: { allowedApprovalPolicies?: unknown; allowedSandboxModes?: unknown; allowedApprovalsReviewers?: unknown; autoReview?: { requiredOnModels?: unknown } | null; allowLocal?: unknown } | null }>(
        "configRequirements/read", undefined, { fatalTimeout: false });
      const requirements = response?.requirements;
      if (!requirements || typeof requirements !== "object") return null;
      return {
        allowedApprovalPolicies: Array.isArray(requirements.allowedApprovalPolicies) ? requirements.allowedApprovalPolicies : null,
        allowedSandboxModes: Array.isArray(requirements.allowedSandboxModes) ? requirements.allowedSandboxModes : null,
        allowedApprovalsReviewers: Array.isArray(requirements.allowedApprovalsReviewers) ? requirements.allowedApprovalsReviewers : null,
        autoReviewRequiredOnModels: Array.isArray(requirements.autoReview?.requiredOnModels) ? requirements.autoReview.requiredOnModels : null,
        allowLocal: typeof requirements.allowLocal === "boolean" ? requirements.allowLocal : null,
      };
    } catch { return null; }
  }
  private redact(message: string): string {
    return redactDriverMessage(message, this.input);
  }
  private error(error: unknown): Error {
    const native = normalizeProviderError("codex", error);
    const rawMessage = this.redact(native.message);
    const limitResetsAt = codexLimitResetsAt(native.code, this.limits);
    const failure = retainProviderFailure("codex", limitResetsAt ? { ...native, limitResetsAt } : error, native.category === "model-unavailable"
      ? codexModelUnavailableMessage(native.message) : rawMessage);
    return Object.defineProperty(failure, "rawMessage", { value: rawMessage });
  }
  private pinnedEntry(): string {
    const require = createRequire(import.meta.url);
    const manifest = require.resolve("@openai/codex/package.json");
    const pkg = require(manifest) as { version: string };
    if (pkg.version !== CODEX_VERSION) throw new Error("Codex package version does not match the worker pin.");
    return join(dirname(manifest), "bin/codex.js");
  }
}

function validateModel(model: string): void {
  if (!model.trim() || model.length > 200 || /\s/.test(model)) throw new Error("Invalid Codex model.");
}

// Local's mapCodexEffortFromEnv, copied here to keep the VM runtime standalone.
// The native schema accepts a string; never forward an unrecognized value.
function codexEffort(value: string | undefined): "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent" | undefined {
  switch (value?.trim().toLowerCase()) {
    case "minimal": return "minimal";
    case "low": return "low";
    case "medium": return "medium";
    case "high": return "high";
    case "xhigh": return "xhigh";
    case "max": return "max";
    case "ultracode": case "ultra": return "ultra";
    case "persistent": return "persistent";
    default: return undefined;
  }
}

function nativeInput(content: ContentBlock[]): unknown[] {
  if (!content.length) throw new Error("A Codex prompt must contain input.");
  return content.map((block) => {
    switch (block.type) {
      case "text": return { type: "text", text: block.text, text_elements: [] };
      case "image": return { type: "image", url: `data:${block.mimeType};base64,${block.data}` };
      case "audio": return { type: "audio", url: `data:${block.mimeType};base64,${block.data}` };
      case "resource_link": return { type: "mention", name: block.name, path: block.uri };
      case "resource":
        if ("text" in block.resource) return { type: "text", text: block.resource.text, text_elements: [] };
        throw new Error("Codex cannot accept this binary resource directly.");
    }
  });
}
