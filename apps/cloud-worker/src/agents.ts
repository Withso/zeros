import { isConversationReplayPreamble, synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import { isNativeCommand } from "@zeros/protocol/workspace-read-tools";
import { BotParentTools, validBotPrompt, type BotParent } from "./bot-parent";
import { WorkspaceToolError } from "@zeros/protocol/workspace-tools";
import { expandVisualize } from "@zeros/protocol/visualize-tools";
import { CLAUDE_OUTPUT_STYLE_ENV_VAR, DEFAULT_CLAUDE_OUTPUT_STYLE, isClaudeOutputStyle, type ClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { claudeAutoCompactWindowFromEnv, type ClaudeAutoCompactWindow } from "@zeros/protocol/context-usage";
import { cursorCommitCreditFromEnv } from "@zeros/protocol/cursor-commit-credit";
import type { SessionToolQuery, SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import { chatSpeed, codexSpeedFromEnv, type ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import { cleanTurnRun } from "@zeros/protocol/turns";
import { AgentInteractions } from "./interactions";
import { INPUT_CANCELLED, INPUT_STOPPED, INPUT_TIMEOUT } from "./sessions/interaction-history";
import { randomUUID } from "node:crypto";
import { cloudModeId, cloudPermissionMode, cloudSessionModes, type CloudPermissionMode, type AttentionUpdate, type BackgroundTasksUpdate, type InitializeResponse, type PromptResponse, type SessionNotification } from "@zeros/protocol/agent-events";
import { createMessage, type AgentCompactMessage, type AgentLoadSessionMessage, type AgentNewSessionMessage, type AgentPromptMessage, type AgentSteerMessage, type BridgeAgentFailure, type BridgeMessage, type SteerOutcome } from "@zeros/protocol/messages";
import { cloudFailureMessage, type CloudV2TurnFailure, type CloudMcpFailure, type CloudV2Actor, type CloudV2Agent, type CloudV2ContextReason, type CloudV2TurnLease, type RuntimeMcpServer } from "@zeros/protocol/cloud-v2-relay";
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import type { Driver, CodexCatalog } from "./drivers/driver";
import { agentTiming, type TimingObserver, type TimingSpan } from "./agent-timings";
import { recordUser, userMessage, type CutGuard, type InboxEntry, type SessionStore, type SteerReceipt } from "./sessions/session-store";
import { CommandOutput } from "./command-output";
import { boundToolNotification } from "./sessions/tool-output";
import { WorkspaceError, type WorkerConfig, type WorkspaceScope } from "./workspace/scope";
import { CodexModelAvailability, creatorModelMetadata, type ModelDiscoveryOptions } from "./credentials/model-availability";
import { distinctProviderLog, isQuietProviderUpdate } from "@zeros/protocol/provider-notice-policy";
import { redactLogSecrets, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { preparePromptFiles } from "./prompt-files";
import { driverMcpKey, type DriverMcpServers, type McpConnectionOutcome, type McpFailureDuring } from "./mcp/gateway";
import { mcpFailureNotice } from "./mcp/failure";
import { mcpCallServerId, mcpKeyName } from "./mcp/removed-calls";
import { withCloudMcp } from "./mcp/session-inventory";
import { withMcpFormSource } from "./mcp/elicitation-source";
import { mcpToolDecision, mcpToolPermissionRequest, type McpToolApprovalRequest, type McpToolDecision } from "./mcp/tool-permissions";
import type { WorkspaceToolFactory, WorkspaceToolGrant } from "./mcp/workspace-tools";
import { TurnService } from "./workspace/turns";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { authoredPathsFromMessages, backgroundWritePathsFromShellCommand } from "@zeros/protocol/turn-attribution";
import { isModelOverload, nativeFailure, programError, providerAvailability, providerFailure, type NativeFailure } from "./provider-failure";
import { ApplicationEnvironment } from "./credentials/application-environment";
import { parseEnv } from "node:util";
import type { WorkspaceApiEnvironment } from "./credentials/workspace-api";
import type { ExecutionContexts } from "./sharing/execution-contexts";
import { gitIdentityEnvironment } from "./sharing/identity";
import { unexportedLine, unexportedSummary, type PersonalEnvironments, type Unexported } from "./sharing/personal-env";
import { retireContext } from "./sharing/retire";
import { ClosedFailure, classOf, errorCode, failingAs, failureLine, tagged } from "./sharing/closed-failure";
import { turnFailureFields, turnFailureOf, type TurnFailureDiagnostics } from "./drivers/shared/turn-failure-reason";
import { WORKSPACE_IDLE_KEEP_AWAKE_MS } from "./activity";

/** Where an activated turn stopped (journal only); a step's own class (no_person, personal_env_failed, context_not_live,
 * lease_person_mismatch, environment_invalid) takes precedence. */
type TurnFailureClass = "begin_failed" | "lease_refused" | "driver_failed" | "prompt_failed";

export type DriverFactories = Partial<Record<CloudV2Agent, () => Driver>>;
export interface AppClient { id: string; mcpFormFields?: boolean; contextCompact?: boolean; userId?: string; send(frame: BridgeMessage): Promise<void> }
interface Waiter { client: AppClient; requestId: string; receivedAt: number }
interface Runtime {
  id: string; chatId: string; agentId: CloudV2Agent; model?: string; effort?: string; fast?: boolean; speed?: ChatSpeed;
  /** Claude's output style (ZEROS_CLAUDE_OUTPUT_STYLE) when this chat's route opened; not persisted. */
  outputStyle?: ClaudeOutputStyle;
  /** Claude's auto-compact window (ZEROS_CLAUDE_AUTO_COMPACT_WINDOW); carried by every open and update, not persisted. */
  autoCompactWindow?: ClaudeAutoCompactWindow;
  /** The model's context size (ZEROS_MODEL_CONTEXT); carried by every open and update, not persisted. */
  modelContext?: string;
  /** Cursor's commit credit (ZEROS_CURSOR_COMMIT_CREDIT), as the app last sent it. */
  commitCredit?: boolean;
  driver?: Driver; unsubscribe?: () => void; login?: string; opening?: Promise<void>;
  commands?: readonly { name: string }[];
  commandOutput?: CommandOutput;
  configRevision?: number;
  deferredConfig?: boolean;
  stopInFlight?: number; idleInputStop?: boolean; blockedInputTools?: Set<string>;
  permissionMode?: CloudPermissionMode; activePermissionMode?: CloudPermissionMode; modeRevision?: number;
  modeChanges?: Promise<void>;
  interactions?: AgentInteractions; tools?: Map<string, { nativeId?: string; parentId?: string; active: boolean; question?: boolean }>;
  preparing?: Promise<void>;
  retiring?: Promise<void>; pendingNative?: string; admitting: number;
  /** The native session was not on disk and a fresh one opened: the client replays the
   * conversation to it (resumedFresh), once, on the load reply or the next binding update. */
  resumedFresh?: boolean;
  /** Survives delivery of the one-shot notice until this provider session has accepted a turn. */
  needsCompactHistory?: boolean;
  cancelling?: Promise<"succeeded" | "failed" | "cancelled">;
  lastProgress?: { deliveryId: string; at: number };
  active?: InboxEntry; activeSpeed?: ChatSpeed; nativeRunning?: boolean; background?: BackgroundTasksUpdate;
  workflowRunning?: boolean;
  /** A user's Compact now, from the provider's acceptance until it settles. Holds turns and keeps the machine awake. */
  compacting?: Promise<void>;
  pumping?: Promise<void>; events: Promise<void>; stopping: number; closed: boolean;
  settling?: Promise<void>; steers: Map<string, Promise<SteerReceipt>>;
  waiters: Map<string, Waiter[]>;
  turnTiming?: TimingSpan;
  turnFailureNotice?: BridgeAgentFailure;
  /** The agent wrote, thought or used a tool in the running turn. */
  answered?: boolean;
  outboxSteering?: Promise<void>;
  checkpointTurnId?: string;
  backgroundCheckpointTurnId?: string;
  backgroundPaths?: Set<string>;
  observeBackgroundChanges?: boolean;
  backgroundRefresh?: Promise<void>;
  mcpExecutionId?: string;
  mcpFailures?: Set<string>;
  /** Organization servers this execution's driver received, by provider name, and the latest connection outcome of each. */
  mcpServers?: Map<string, { id: string; name: string }>;
  /** Always allow (mcp-always-allow-v1) answered during this turn's context, by server ID and tool: its later calls run
   * without asking. From the next turn the saved rule decides, so a rule made stricter since then asks again. */
  mcpAlwaysAllowed?: { contextId: string; tools: Set<string> };
  mcpConnections?: Map<string, McpConnectionOutcome>;
  /** This execution's calls to Zeros servers, by tool call: the server's id and a name from its native key. */
  mcpCalls?: Map<string, { serverId: string; keyName?: string }>;
  workspaceTools?: WorkspaceToolGrant;
  botTools?: BotParentTools;
  /** Team sharing (activated): the person this turn runs as, from its lease. The driver lives only as long as it. */
  context?: { id: string; lease: CloudV2TurnLease; speed?: InboxEntry["speed"]; env?: { directory: string; variables: Record<string, string>; unexported?: Unexported }; ended?: CloudV2ContextReason; backgroundHeld?: true };
  contextRetirement?: Promise<void>;
  /** Non-activated Codex: when the route last needed its driver (idleCodexDriver), and whether an idle close parked it. */
  usedAt?: number; idleClosed?: boolean;
  /** The idle close still under way: the next open waits for that app-server to exit before resuming its thread. */
  idleClosing?: Promise<unknown>;
}

/** An activated begin: the person the control plane chose for this dispatch and its context. */
/** lease: begin-lease-v1, the new turn's lease from the begin reply (used once, instead of a turn-lease request). */
export interface OutboxAssignment { actingUser: CloudV2Actor; contextId: string; mode: "prompt" | "steer" | "follow-up"; lease?: CloudV2TurnLease }
type OutboxStop = (chatId: string, throughEpoch: string, byPerson: boolean, expectedSequence?: string) => Promise<string>;
type OutboxDispatch = (entry: InboxEntry, reuseContextId?: string) => Promise<boolean | OutboxAssignment>;
const matchesSpeed = (route: Runtime, entry: InboxEntry) => entry.speed === undefined || entry.speed === chatSpeed(route.speed, route.fast);
const contextCode = (error: unknown) => error && typeof error === "object" && "contextCode" in error ? error.contextCode : undefined;

const VERSIONS = { codex: "0.180.0", claude: "0.3.356", cursor: "1.7.0" };
const NAMES = { codex: "Codex", claude: "Claude", cursor: "Cursor" };
const MODEL_ENV = { codex: "OPENAI_MODEL", claude: "ANTHROPIC_MODEL", cursor: "CURSOR_MODEL" };
const initialized = (agentId: CloudV2Agent): InitializeResponse => ({
  protocolVersion: 1, agentInfo: { name: NAMES[agentId], version: VERSIONS[agentId] },
  authMethods: [], agentCapabilities: { loadSession: true, steering: true, promptCapabilities: { image: true } },
});

/** Executions are worker-owned routes; provider resume ids never select a
 * live process. Client disconnects do not change a conversation's lifetime. */
/** §14.5: waits before re-requesting a turn lease refused with 503 agent_credentials_unavailable (each jittered down
 * to half); about 15 s in total before the turn fails. Mutable for tests only. */
export const turnLeaseRetry = { delaysMs: [1_000, 2_000, 4_000, 8_000] };

/** Non-activated Codex: a driver stays open between turns for as long as the worker runs, and an idle app-server can call
 * the proxy by itself (about every 4.5 min in Run 13), which a login that needs reconnecting answers 401 each time. A
 * driver idle this long closes; the next turn, load or setting that needs it reopens it with the current login. The
 * sweep checks every sweepMs, so a driver closes within closeAfterMs + sweepMs. Mutable for tests only. */
export const idleCodexDriver = { closeAfterMs: 3 * 60_000, sweepMs: 30_000 };

export const WORKSPACE_STARTING_MESSAGE = "The workspace is getting ready. Try again shortly.";

export class Agents {
  readonly turns: TurnService;
  private readonly routes = new Map<string, Runtime>();
  private readonly chats = new Map<string, Runtime>();
  private readonly providerLogs = new WeakMap<Runtime, (message: string) => void>();
  private config: WorkerConfig;
  private codexCatalog?: CodexCatalog;
  private reviewConfig: WorkerConfig["codeReview"];
  private reviewConfiguration = 0;
  private readonly models: CodexModelAvailability;
  /** Set by the worker (creator-commit-identity-v1): a turn context's Git author env, following the Creator rule. */
  commitIdentity?: (contextId: string, identity: Parameters<typeof gitIdentityEnvironment>[0]) => Record<string, string>;
  /** Set by the worker (mcp-always-allow-v1): saves Always allow through the control plane as the turn's person. */
  mcpAlwaysAllow?: (request: { contextId: string; serverId: string; tool: string; readOnly: boolean }) => Promise<void>;
  /** Set by the worker: a recovery replacement holds new turns until its restored setup succeeds. */
  turnsHeld?: () => boolean;
  /** Set by the worker: the workspace's first-turn instructions for a driver that opens. */
  instructions?: () => Promise<string | undefined>;
  firstWords?: (deliveryId: string) => void;
  reportAgentProgress?: (deliveryId: string) => void;
  setupNotice?: (previous: readonly string[], first: boolean) => Promise<import("./workspace/setup-notices").SetupNotice | undefined>;
  reportPlanUsage?: (reading: import("@zeros/protocol/cloud-v2-relay").CloudPlanObservation) => void;
  private outboxDispatch?: OutboxDispatch;
  private contexts?: ExecutionContexts;
  private personal?: PersonalEnvironments;
  private outboxStop?: OutboxStop;
  private commitCutStop?: OutboxStop;
  private outboxDeclined?: (chatId: string, entry: InboxEntry) => Promise<void>;
  /** Declined steers that the control plane has not answered for yet, by message. Only such a message waits for its answer:
   * it is not claimed before, so neither the turn's end nor another message ever does. */
  private readonly outboxDeclining = new Set<string>();
  private readonly chatMutations = new Map<string, Promise<unknown>>();
  private readonly mutationEpochs = new Map<string, number>();
  private readonly outboxOpenings = new Map<string, Promise<void>>();
  private readonly provisionalPlanModes = new WeakSet<Runtime>();
  private readonly waitingOpens = new Map<string, Set<{ cancelled: boolean }>>();
  private readonly lifetime = new AbortController();
  private idleSweep?: ReturnType<typeof setInterval>;
  private readonly idleClosings = new Set<Promise<unknown>>();
  private disposed = false;
  private disposal?: Promise<void>;

  constructor(
    private readonly store: SessionStore,
    private readonly scope: WorkspaceScope,
    private readonly factories: DriverFactories,
    config: WorkerConfig,
    private readonly broadcast: (message: BridgeMessage) => Promise<void>,
    private readonly activity: () => void,
    private readonly onTiming?: TimingObserver,
    modelDiscovery?: ModelDiscoveryOptions,
    private readonly mcpProviders?: (executionId: string, context?: { contextId: string; servers: readonly RuntimeMcpServer[] }) => Promise<DriverMcpServers>,
    private readonly workspaceToolFactory?: WorkspaceToolFactory,
    private readonly application?: ApplicationEnvironment,
    private readonly resumeIdleExecutions = false,
    private readonly zeros?: WorkspaceApiEnvironment,
    private readonly botParent?: BotParent,
  ) { this.config = config; this.reviewConfig = config.codeReview; this.models = new CodexModelAvailability(modelDiscovery); this.models.configure(config); this.turns = new TurnService(store, scope); }

  private noteProgress(route: Runtime, deliveryId: string): void {
    if (!this.reportAgentProgress) return;
    const at = performance.now();
    if (route.lastProgress?.deliveryId === deliveryId && at - route.lastProgress.at < 60_000) return;
    route.lastProgress = { deliveryId, at };
    try { this.reportAgentProgress(deliveryId); } catch { /* Reporting never blocks the turn. */ }
  }

  programTurn(chatId: string): string | undefined {
    const route = this.chats.get(chatId);
    return route?.nativeRunning && !route.closed && !route.active?.cancelRequested ? route.active?.outbox?.deliveryId : undefined;
  }

  busyCommand(chatId: string, delivery: string): void {
    const route = this.chats.get(chatId);
    if (!route || this.programTurn(chatId) !== delivery || route.interactions?.blocking) return;
    if ([...(route.tools?.values() ?? [])].some(tool => tool.active && !tool.question)) this.noteProgress(route, delivery);
  }

  fenceReviewConfiguration(review: WorkerConfig["codeReview"]): boolean {
    if (JSON.stringify(this.reviewConfig) === JSON.stringify(review)) return false;
    this.reviewConfig = review;
    this.reviewConfiguration++;
    for (const route of this.routes.values()) void this.retireWorkspaceTools(route);
    return true;
  }
  configure(config: WorkerConfig): void {
    this.rememberMcpNames(config.mcpServers);
    this.fenceReviewConfiguration(config.codeReview);
    if (this.config.loginRevision !== config.loginRevision || this.config.actingUser !== config.actingUser || !config.agents.codex) this.codexCatalog = undefined;
    this.config = config; this.models.configure(config);
  }
  async dismissCreatorPlans(): Promise<void> {
    await this.store.dismissCreatorPlans(async (chatId, notification) => {
      const route = this.chats.get(chatId);
      if (route) await this.update(route, notification);
    });
  }
  /** The chat a native execution (route) belongs to, if it is still open. */
  /** NotifyUser: the turn an execution is running now. */
  activeTurn(executionId: string): { chatId: string; turnId: string; executionId: string; contextId?: string } | undefined {
    const route = this.notifyRoute(executionId);
    return route?.active ? { chatId: route.chatId, turnId: route.active.userMessageId, executionId: route.id, ...(route.context ? { contextId: route.context.id } : {}) } : undefined;
  }
  /** notify-user-v1: live only, to every attached app; never stored in the transcript. */
  async attention(executionId: string, update: Omit<AttentionUpdate, "sessionUpdate">): Promise<void> {
    const route = this.notifyRoute(executionId);
    // Outside SessionUpdate by design (protocol agent-events AttentionUpdate).
    if (route) await this.update(route, { sessionId: route.id, update: { sessionUpdate: "attention", ...update } as unknown as SessionNotification["update"] });
  }
  private notifyRoute(executionId: string): Runtime | undefined {
    const route = this.routes.get(executionId) ?? [...this.routes.values()].find(value => value.mcpExecutionId === executionId);
    return route && !route.closed && this.chats.get(route.chatId) === route ? route : undefined;
  }
  chatForExecution(executionId: string): string | undefined {
    const route = this.routes.get(executionId);
    return route && !route.closed ? route.chatId : undefined;
  }
  mcpFailure(executionId: string, cloud: CloudMcpFailure, during?: McpFailureDuring): void {
    const route = [...this.routes.values()].find(value => value.mcpExecutionId === executionId);
    if (!route || route.closed || this.chats.get(route.chatId) !== route) return;
    const ownsFailure = () => !route.closed && route.mcpExecutionId === executionId && this.chats.get(route.chatId) === route;
    const { key, notification } = mcpFailureNotice(route.id, cloud, this.mcpServerName(route, cloud.serverId), during);
    route.mcpFailures ??= new Set();
    if (route.mcpFailures.has(key)) return;
    route.mcpFailures.add(key);
    route.events = route.events.then(async () => {
      if (!ownsFailure()) return;
      await this.store.fold(route.chatId, notification, ownsFailure);
      if (ownsFailure()) await this.update(route, notification);
    }).catch(() => { if (ownsFailure()) this.cancelForInput(route, INPUT_CANCELLED); });
  }
  /** Asks the chat whose execution called a tool set to Ask (B16). Without a
   * live chat that takes answers, the tool does not run. */
  async mcpApproval(executionId: string, request: McpToolApprovalRequest, signal: AbortSignal): Promise<McpToolDecision> {
    const route = [...this.routes.values()].find(value => value.mcpExecutionId === executionId);
    if (!route || route.closed || this.chats.get(route.chatId) !== route || !route.interactions) return "deny";
    const context = route.context, key = JSON.stringify([request.serverId, request.tool]);
    if (context && route.mcpAlwaysAllowed?.contextId === context.id && route.mcpAlwaysAllowed.tools.has(key)) return "allow";
    // Always allow (Cust-MCP-Chat #1), only where the control plane says the turn's person may change this server's
    // rules; it checks again when saving. Without acting users there is nobody to save it as.
    const alwaysAllow = Boolean(this.acting && this.mcpAlwaysAllow && context && !context.ended && context.lease.mcpEditable?.includes(request.serverId));
    const answer = mcpToolDecision(await route.interactions.permission(mcpToolPermissionRequest(request, route.id, { alwaysAllow }), signal), { alwaysAllow });
    if (answer !== "allow_always") return answer;
    // The person allowed this call, so it runs even if saving fails; then nothing was saved, and the next call asks again.
    if (context && route.context === context && !context.ended) {
      const allowed = route.mcpAlwaysAllowed?.contextId === context.id ? route.mcpAlwaysAllowed : route.mcpAlwaysAllowed = { contextId: context.id, tools: new Set() };
      allowed.tools.add(key);
      void Promise.resolve().then(() => this.mcpAlwaysAllow!({ contextId: context.id, serverId: request.serverId, tool: request.tool, readOnly: request.readOnly }))
        .catch((error: unknown) => {
          allowed.tools.delete(key);
          // Names only the server's ID and the failure's status: never arguments, headers or the server's URL.
          const status = error && typeof error === "object" && "status" in error && typeof error.status === "number" ? ` (${error.status})` : "";
          console.warn(`[mcp] could not save Always allow for server ${request.serverId.slice(0, 8)}${status}; the next call asks again`);
        });
    }
    return "allow";
  }
  /** The name the server was configured with, for the chat's note. */
  private mcpServerName(route: Runtime, serverId: string): string | undefined {
    for (const server of route.mcpServers?.values() ?? []) if (server.id === serverId) return server.name;
    return (route.context?.lease.mcpServers ?? this.config.mcpServers ?? []).find(server => server.id === serverId)?.name
      ?? this.mcpNames.get(serverId);
  }
  /** Names of servers this worker delivered, so a chat can still name one removed since (D39). */
  private readonly mcpNames = new Map<string, string>();
  private rememberMcpNames(servers: readonly { id: string; name: string }[] | undefined): void {
    for (const server of servers ?? []) { this.mcpNames.delete(server.id); this.mcpNames.set(server.id, server.name); }
    for (const id of [...this.mcpNames.keys()].slice(0, Math.max(0, this.mcpNames.size - 512))) this.mcpNames.delete(id);
  }
  /** D39: the agent called a Zeros server this execution doesn't have, as it
   * may after the server was removed in Customize. Its failed call earns the
   * chat's Add back toast, once per server. */
  private noteRemovedMcpCall(route: Runtime, update: { toolCallId: string; status?: string | null; title?: unknown; rawInput?: unknown }): void {
    const calls = route.mcpCalls ??= new Map();
    let call = calls.get(update.toolCallId);
    if (!call) {
      const serverId = mcpCallServerId(update);
      if (!serverId) return;
      call = { serverId, ...(mcpKeyName(update, serverId) ? { keyName: mcpKeyName(update, serverId) } : {}) };
      if (calls.size >= 1024) calls.delete(calls.keys().next().value!);
      calls.set(update.toolCallId, call);
    }
    if (update.status !== "failed" || !route.mcpExecutionId) return;
    calls.delete(update.toolCallId);
    if ([...route.mcpServers?.values() ?? []].some(server => server.id === call.serverId)) return;
    if (!this.mcpServerName(route, call.serverId) && call.keyName) this.rememberMcpNames([{ id: call.serverId, name: call.keyName }]);
    this.mcpFailure(route.mcpExecutionId, { source: "mcp", serverId: call.serverId, reason: "removed" }, "tool-call");
  }
  mcpConnection(executionId: string, serverId: string, outcome: McpConnectionOutcome): void {
    const route = [...this.routes.values()].find(value => value.mcpExecutionId === executionId);
    if (route && !route.closed && this.chats.get(route.chatId) === route) route.mcpConnections?.set(serverId, outcome);
  }
  /** The memory watchdog stopped a process this chat's agent started. */
  processStopped(chatId: string, message: string): void {
    const route = this.chats.get(chatId);
    if (!route || route.closed) return;
    const owns = () => !route.closed && this.chats.get(chatId) === route;
    const notification: SessionNotification = { sessionId: route.id, update: { sessionUpdate: "error_notice", noticeId: `memory:${randomUUID()}`,
      severity: "warning", recoverable: true, message, at: Date.now() } };
    route.events = route.events.then(async () => {
      if (!owns()) return;
      await this.store.fold(route.chatId, notification, owns);
      if (owns()) await this.update(route, notification);
    }).catch(() => { if (owns()) this.cancelForInput(route, INPUT_CANCELLED); });
  }
  private initialized(agentId: CloudV2Agent): InitializeResponse {
    const meta = creatorModelMetadata(agentId, this.config) ?? this.models.metadata(agentId === "codex");
    const key = agentId === "codex" ? "models" : "cloudCodexModels";
    const models = meta[key];
    if (models && this.codexCatalog && !this.acting) {
      meta[key] = models.map(model => {
        const capabilities = this.codexCatalog?.get(model.value);
        return capabilities ? { ...model, ...capabilities, runtimeAdvertised: true } : model;
      });
    }
    return { ...initialized(agentId), _meta: meta };
  }
  /** live-waiting-v1: chats whose running turn waits for a person (a permission, a blocking question, or input). */
  waitingChats(): string[] {
    return [...this.chats.values()].filter(route => !route.closed && !!route.active && this.waitingForInput(route)).map(route => route.chatId);
  }
  get busy(): boolean {
    return [...this.routes.values()].some(route =>
      route.workflowRunning || !!route.compacting || (this.waitingForInput(route) ? this.hasIndependentWork(route) : !!route.active || this.hasBackground(route)));
  }
  /** D87: the agent sessions whose turn, or its background work, runs now and may still call the MCP servers the session
   * opened with. A session opened later never has a server a configuration left out before it opened. */
  mcpSessions(): Set<object> {
    return new Set([...this.routes.values()].filter(route => this.mcpRunning(route)).map(route => route.driver!));
  }
  /** Whether any of `sessions` (mcpSessions) still runs a turn or background work. */
  mcpSessionsRunning(sessions: ReadonlySet<object>): boolean {
    return [...this.routes.values()].some(route => sessions.has(route.driver!) && this.mcpRunning(route));
  }
  private mcpRunning(route: Runtime): boolean {
    return !!route.driver && !route.driver.closed && (!!route.active || !!route.workflowRunning || this.hasBackgroundOrPending(route));
  }
  get runtimeBusy(): boolean {
    return this.disposed || this.chatMutations.size > 0 || this.outboxOpenings.size > 0 || this.waitingOpens.size > 0 ||
      [...this.chats.values()].some(route => Boolean(route.admitting || route.opening || route.preparing || route.retiring || route.active || route.compacting ||
        route.nativeRunning || route.pumping || route.settling || route.cancelling || route.outboxSteering || route.steers.size ||
        route.interactions?.runtimeBusy || this.hasBackgroundOrPending(route) || [...(route.tools?.values() ?? [])].some(tool => tool.active)));
  }

  /** Team sharing slice B: where an activated turn's lease comes from. */
  setExecutionContexts(contexts?: ExecutionContexts, personal?: PersonalEnvironments, log?: (line: string) => void,
    onTurnFailure?: (failure: CloudV2TurnFailure) => void): void { this.contexts = contexts; this.personal = personal; this.log = log; this.onTurnFailure = onTurnFailure; }
  private onTurnFailure?: (failure: CloudV2TurnFailure) => void;
  /** Worker journal: closed classes and codes only. */
  private log?: (line: string) => void;
  /** An activated workspace: every turn runs as the person the control plane names, never as the config's login. */
  private get acting(): boolean { return this.config.actingUser === 1; }
  /** Between an activated chat's turns no driver exists; selections apply at the next open. */
  private idle(route: Runtime): boolean { return this.acting && !route.context; }

  setOutboxDispatch(dispatch?: OutboxDispatch, stop?: OutboxStop, commitCutStop?: OutboxStop, declined?: (chatId: string, entry: InboxEntry) => Promise<void>): void {
    this.outboxDispatch = dispatch; this.outboxStop = stop; this.commitCutStop = commitCutStop; this.outboxDeclined = declined;
  }

  private assertAdmission(signal?: AbortSignal): void {
    if (this.disposed || signal?.aborted) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "The workspace is stopping.");
  }

  private async afterMutation(chatId: string, cancelled?: AbortSignal): Promise<void> {
    const signal = cancelled ? AbortSignal.any([this.lifetime.signal, cancelled]) : this.lifetime.signal;
    this.assertAdmission(signal);
    while (this.chatMutations.has(chatId)) {
      const pending = this.chatMutations.get(chatId)!;
      await new Promise<void>((resolve, reject) => {
        const abort = () => { signal.removeEventListener("abort", abort); reject(new WorkspaceError("WORKSPACE_UNAVAILABLE", "The workspace is stopping.")); };
        const settled = () => { signal.removeEventListener("abort", abort); resolve(); };
        if (signal.aborted) abort(); else signal.addEventListener("abort", abort, { once: true });
        void pending.then(settled, settled);
      });
      this.assertAdmission(signal);
    }
  }

  private async waitToOpen(chatId: string, signal?: AbortSignal): Promise<void> {
    const waiting = this.waitingOpens.get(chatId) ?? new Set<{ cancelled: boolean }>();
    const admission = { cancelled: false };
    waiting.add(admission); this.waitingOpens.set(chatId, waiting);
    try {
      await this.afterMutation(chatId, signal);
      if (admission.cancelled) throw new WorkspaceError("session-expired", "This session was stopped before it could open.");
    } finally {
      waiting.delete(admission);
      if (!waiting.size) this.waitingOpens.delete(chatId);
    }
  }

  private cancelWaitingOpens(chatId: string): void {
    for (const admission of this.waitingOpens.get(chatId) ?? []) admission.cancelled = true;
  }

  switchIdleChatAgent(chatId: string, action: () => Promise<boolean>): Promise<boolean> {
    const route = this.chats.get(chatId);
    if (this.chatMutations.has(chatId) || this.outboxOpenings.has(chatId) || (route && (
      route.admitting || route.active || route.pumping || route.settling || route.stopInFlight ||
      route.preparing || route.opening || route.cancelling || route.outboxSteering || route.steers.size ||
      route.interactions?.runtimeBusy || route.workflowRunning || route.compacting || this.hasBackgroundOrPending(route)
    ))) throw new WorkspaceError("VALIDATION_FAILED", "Wait for this conversation to finish before switching agent.");

    // Fence new admissions before retiring the idle provider without a Stop.
    const operation = Promise.resolve().then(async () => {
      if (route) {
        try { await this.retire(route); }
        finally { if (this.chats.get(chatId) === route) this.chats.delete(chatId); }
      }
      this.assertAdmission();
      return action();
    });
    this.chatMutations.set(chatId, operation);
    void operation.finally(() => {
      if (this.chatMutations.get(chatId) === operation) this.chatMutations.delete(chatId);
      this.activity();
    }).catch(() => {});
    return operation;
  }

  mutateChat<T>(chatId: string, _resetContext: boolean, action: () => Promise<T>, guard?: CutGuard): Promise<T> {
    if (this.disposed || !this.store.metadata(chatId)?.chat)
      return Promise.reject(new WorkspaceError("WORKSPACE_NOT_FOUND", "This conversation is unavailable."));
    const previous = this.chatMutations.get(chatId), route = this.chats.get(chatId);
    this.mutationEpochs.set(chatId, (this.mutationEpochs.get(chatId) ?? 0) + 1);
    // Legacy resets retire synchronously. A guarded reset must win the
    // conditional Stop before touching the driver, inbox or working tree.
    let retiring = route && !guard ? this.retire(route) : undefined;
    void retiring?.catch(() => {});
    const operation = (async () => {
      await previous?.catch(() => {});
      let epoch: string | undefined;
      if (guard) {
        if (!await this.store.prepareCut(chatId, guard)) return action();
        const through = this.store.deliveryEpoch(chatId), commit = this.commitCutStop;
        if (this.outboxStop) epoch = await this.outboxStop(chatId, through, false, guard.expected.sequence);
        else if (this.config.promptOutbox || !guard.preserveQueue && guard.expected.sequence !== "0")
          throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Cannot verify the send queue.");
        // The provider may have emitted another row during the queue check.
        await route?.events;
        if (!await this.store.prepareCut(chatId, guard, async () => {
          if (commit && !guard.preserveQueue) epoch = await commit(chatId, through, false, guard.expected.sequence);
          if (route) retiring = this.retire(route);
          void retiring?.catch(() => {});
        })) return action();
      }
      try {
        await this.store.stop(chatId);
        if (!guard && this.outboxStop) epoch = await this.outboxStop(chatId, this.store.deliveryEpoch(chatId), false);
        if (epoch !== undefined && !guard?.preserveQueue) await this.store.stopOutbox(chatId, epoch);
      } finally {
        await retiring;
        if (this.chats.get(chatId) === route) this.chats.delete(chatId);
      }
      if (!guard?.preserveQueue) await this.store.update(chatId, draft => {
        for (const entry of draft.inbox) if (!entry.outbox && entry.state === "queued") { entry.state = "cancelled"; entry.cancelRequested = true; }
      });
      if (this.disposed) throw new WorkspaceError("WORKSPACE_UNAVAILABLE", "The workspace is stopping.");
      return action();
    })();
    if (guard) void operation.finally(() => this.store.finishCut(chatId)).catch(() => {});
    this.chatMutations.set(chatId, operation);
    // Retiring the last route ends its MCP use without a driver callback.
    void operation.finally(() => { if (this.chatMutations.get(chatId) === operation) this.chatMutations.delete(chatId); this.activity(); }).catch(() => {});
    return operation;
  }

  acceptEdit?: (item: CloudV2PromptDelivery) => Promise<InboxEntry>;

  async receiveOutbox(item: CloudV2PromptDelivery, signal?: AbortSignal): Promise<InboxEntry> {
    const { payload, receipt } = item;
    if (receipt.workspaceId !== this.scope.workspace.id || receipt.chatId !== payload.chatId || receipt.userMessageId !== payload.userMessageId)
      throw new WorkspaceError("WORKSPACE_NOT_FOUND", "This message belongs to another workspace.");
    if (payload.userMessageId.startsWith("edit-v1-") && !this.store.receipt(payload.chatId, `outbox:${payload.userMessageId}`)) {
      this.assertAdmission(signal);
      if (!this.acceptEdit || this.config.botParent || payload.planReview || payload.mode === "steer" ||
          this.store.metadata(payload.chatId)?.chat?.agentId !== payload.agentId)
        throw new WorkspaceError("VALIDATION_FAILED", "This message is no longer available.");
      return this.acceptEdit(item);
    }
    for (;;) {
      await this.afterMutation(payload.chatId, signal);
      const epoch = this.mutationEpochs.get(payload.chatId) ?? 0;
      try { this.assertAdmission(signal); return await this.admitOutbox(item, signal); }
      catch (error) {
        if (epoch === (this.mutationEpochs.get(payload.chatId) ?? 0)) throw error;
      }
    }
  }

  private async admitOutbox(item: CloudV2PromptDelivery, signal?: AbortSignal): Promise<InboxEntry> {
    const { payload } = item;
    if (this.config.botParent && (!this.botParent || payload.planReview || payload.speed !== undefined || payload.bubble?.attachments?.length ||
        !validBotPrompt(this.config, payload.chatId, payload.agentId, payload.prompt, payload)))
      throw new WorkspaceError("invalid-params", "Invalid Bot parent delivery.");
    const reviewer = this.acting ? item.senderUserId : undefined;
    if (payload.planReview) {
      if (this.config.agentInteractions !== 1 || payload.agentId !== "claude" || payload.mode !== "prompt" ||
          payload.permissionMode !== undefined || payload.model !== undefined || payload.effort !== undefined || payload.speed !== undefined ||
          payload.prompt.length !== 1 || payload.prompt[0]?.type !== "text")
        throw new WorkspaceError("invalid-params", "Invalid Cloud plan review action.");
      if (this.acting && !reviewer) throw new WorkspaceError("session-expired", "This plan is no longer waiting for your review.");
      const prior = this.store.receipt(payload.chatId, `outbox:${payload.userMessageId}`);
      if (prior) {
        if (prior.planReview?.id !== payload.planReview.id || prior.planReview.decision !== payload.planReview.decision)
          throw new WorkspaceError("invalid-params", "This plan review delivery has different content.");
        return this.store.receiveOutbox(item, () => this.assertAdmission(signal), reviewer);
      }
      this.store.parkedPlanText(payload.chatId, payload.planReview.id, reviewer);
    }
    // Waking preserves the execution the app holds, as well as its native
    // conversation. Re-adopt only the current persisted execution (M069).
    const metadata = this.store.metadata(payload.chatId);
    if (metadata?.executionId) this.readopt(metadata.executionId, payload.agentId, payload.chatId);
    await this.open({ id: "outbox", send: async () => {} }, createMessage({ type: "AGENT_NEW_SESSION", source: "browser",
      chatId: payload.chatId, agentId: payload.agentId, cwd: this.scope.root, workspaceId: this.scope.workspace.id,
      env: { ...(this.config.botParent ? { ZEROS_PERMISSION_MODE: "plan", ZEROS_FAST_MODE: this.config.botParent.fast ? "1" : "0" } : {}),
        ...(payload.speed !== undefined ? { ZEROS_FAST_MODE: payload.speed === "fast" ? "1" : "0" } : {}),
        ...(payload.model ? { [MODEL_ENV[payload.agentId]]: payload.model } : {}), ...(payload.effort ? { ZEROS_THINKING_EFFORT: payload.effort } : {}) },
    }), true, signal, { ...(item.sessionName?.trim() ? { title: item.sessionName.trim() } : {}) });
    const route = this.chats.get(payload.chatId)!;
    route.admitting++;
    const ownsAdmission = () => { this.assertAdmission(signal); this.assertCurrent(route); };
    try { await route.cancelling; ownsAdmission(); return await this.store.receiveOutbox(item, ownsAdmission, reviewer); }
    finally { route.admitting--; }
  }

  resumeOutbox(chatId: string): void {
    if (this.disposed) return;
    const route = this.chats.get(chatId);
    if ((!route || route.closed || this.chatMutations.has(chatId)) && !this.outboxOpenings.has(chatId) &&
        this.store.outboxEntries(chatId).some(({ entry }) => entry.state === "queued" && entry.outbox?.acknowledged)) {
      const opening = this.afterMutation(chatId).then(async () => {
        const chat = this.store.metadata(chatId)?.chat;
        if (!chat?.agentId) return;
        await this.open({ id: "outbox", send: async () => {} }, createMessage({ type: "AGENT_NEW_SESSION", source: "browser",
          chatId, agentId: chat.agentId, cwd: this.scope.root, workspaceId: this.scope.workspace.id }), true);
      });
      this.outboxOpenings.set(chatId, opening);
      void opening.then(() => { this.outboxOpenings.delete(chatId); this.resumeOutbox(chatId); }, () => { this.outboxOpenings.delete(chatId); });
      return;
    }
    if (!route || route.closed || route.cancelling || route.stopInFlight || route.outboxSteering) return;
    const next = this.store.outboxEntries(chatId).find(({ entry }) => entry.state === "queued" && entry.outbox?.acknowledged)?.entry;
    const matchesActiveSettings = () => !!next?.outbox && next.outbox.model === route.model && next.outbox.effort === route.effort &&
      (next.speed === undefined || next.speed === route.active?.speed && next.speed === route.activeSpeed && matchesSpeed(route, next)) &&
      (next.outbox.permissionMode === undefined || next.outbox.permissionMode === route.activePermissionMode);
    if (!this.config.botParent && route.active && route.nativeRunning && next?.outbox?.mode === "steer" && !next.outbox.steerDeclined &&
        matchesActiveSettings() && !route.interactions?.blocking) {
      const active = route.active, stopping = route.stopping;
      route.outboxSteering = (async () => {
        const content = await preparePromptFiles(this.scope, next.prompt);
        const entry = await this.store.prepareOutboxDispatch(chatId, next.requestId, true);
        if (!entry) return;
        let outcome: SteerOutcome = "interrupted";
        let assigned: boolean | OutboxAssignment | undefined, revoked = false;
        try { assigned = await this.outboxDispatch?.(entry); }
        catch (error) {
          // Activated: the sender lost access (cancelled), or another person's turn still owns the chat (waits as an ordinary turn).
          if (this.acting && contextCode(error) === "member_access_revoked") revoked = true;
          else if (!this.acting || contextCode(error) !== "actor_busy") throw error;
          else outcome = "queued";
          assigned = undefined;
        }
        if (assigned) {
          const joined = !this.acting || await this.leaseSteer(route, entry, assigned);
          if (route.closed || stopping !== route.stopping) outcome = "interrupted";
          else if (!joined || route.active !== active || !route.nativeRunning || !matchesActiveSettings() || route.interactions?.blocking) outcome = "queued";
          else outcome = await route.driver!.steer(this.withSender(entry, expandVisualize(content)), { sendNow: true });
        }
        await this.store.finishOutboxSteer(chatId, entry.requestId, outcome, active.userMessageId, revoked);
        if (outcome === "queued" && this.acting && this.outboxDeclined) {
          this.outboxDeclining.add(entry.userMessageId);
          void this.outboxDeclined(chatId, entry).finally(() => { this.outboxDeclining.delete(entry.userMessageId); this.resumeOutbox(chatId); });
        }
        if (outcome === "delivered") await this.update(route, { sessionId: route.id,
          update: { sessionUpdate: "user_message_recorded", message: userMessage(entry, active.userMessageId) } });
      })().catch(async () => {
        await this.store.finishOutboxSteer(chatId, next.requestId, "interrupted", active.userMessageId);
      }).finally(() => { route.outboxSteering = undefined; this.resumeOutbox(chatId); });
    } else this.pump(route);
  }

  /** `epoch`: the number the control plane gave this Stop. Null when it no longer accepts this process: all it holds ends, unnumbered. */
  async stopOutbox(chatId: string, epoch: string | null): Promise<void> {
    const route = this.chats.get(chatId), active = route?.active;
    const freshEpoch = epoch === null || BigInt(this.store.deliveryEpoch(chatId)) < BigInt(epoch);
    if (freshEpoch) this.cancelWaitingOpens(chatId);
    const interrupt = !!route && (active ? (active.outbox
      ? epoch === null || BigInt(active.outbox.epoch) < BigInt(epoch)
      : active.cancelRequested || freshEpoch) : this.hasBackgroundOrPending(route) && freshEpoch);
    const running = !!route?.nativeRunning;
    if (!interrupt || !route) {
      let tools: Promise<void> | undefined;
      if (route && freshEpoch && !active && this.workspaceToolFactory) {
        route.stopping++;
        tools = this.stopWorkspaceTools(route);
      }
      await this.store.stopOutbox(chatId, epoch);
      await tools;
      return;
    }
    route.stopping++; route.stopInFlight = (route.stopInFlight ?? 0) + 1;
    if (active) active.cancelRequested = true;
    const tools = this.stopWorkspaceTools(route);
    const stopped = Promise.all([route.commandOutput?.flush(), route.interactions?.dismiss(INPUT_CANCELLED),
      route.driver?.stopRoute ? route.driver.stopRoute() : route.driver?.interrupt(), tools]);
    void stopped.catch(() => {});
    try {
      await this.store.stopOutbox(chatId, epoch);
      if (!active?.outbox) await this.store.stop(chatId);
      await stopped;
      if (running) await route.pumping;
      await this.drainOutput(route);
    } finally { route.stopInFlight--; }
    this.resumeOutbox(chatId);
  }

  async fenceOutbox(): Promise<void> {
    await Promise.all([...new Set(this.store.outboxEntries().map(({ chatId }) => chatId))].map(chatId => this.stopOutbox(chatId, null)));
  }

  async handle(client: AppClient, message: BridgeMessage): Promise<void> {
    if (this.config.botParent) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Bot sessions are private.");
    if (this.turnsHeld?.() && (message.type === "AGENT_NEW_SESSION" || message.type === "AGENT_LOAD_SESSION" ||
        message.type === "AGENT_PROMPT" || message.type === "AGENT_STEER")) {
      // Retryable admission refusal (the desktop's session-admission path), never auth or session expiry.
      const agentId = message.agentId === "claude" || message.agentId === "codex" || message.agentId === "cursor" ? message.agentId : undefined;
      const stage = message.type === "AGENT_NEW_SESSION" ? "newSession" as const : message.type === "AGENT_LOAD_SESSION" ? "loadSession" as const : "prompt" as const;
      const failure = { kind: "transport-closed" as const, stage, ...(agentId ? { agentId } : {}), message: WORKSPACE_STARTING_MESSAGE };
      await client.send(createMessage({ type: "AGENT_ERROR", source: "engine", requestId: message.id, ...(agentId ? { agentId } : {}),
        code: "WORKSPACE_STARTING", message: WORKSPACE_STARTING_MESSAGE, failure }));
      return;
    }
    try {
      switch (message.type) {
        case "AGENT_LIST_AGENTS":
          await client.send(createMessage({ type: "AGENT_AGENTS_LIST", source: "engine", requestId: message.id,
            agents: (Object.keys(VERSIONS) as CloudV2Agent[]).map((id) => {
              const cloud = providerAvailability(id, this.config, !!this.factories[id]);
              return { id, name: NAMES[id], version: VERSIONS[id], description: `${NAMES[id]} cloud agent`,
                installed: !!this.factories[id],
                installedVersion: VERSIONS[id], versionCompatible: true, authenticated: !cloud, ...(cloud ? { cloud } : {}) };
            }) }));
          return;
        case "AGENT_INIT_AGENT":
          await this.models.refresh();
          await client.send(createMessage({ type: "AGENT_AGENT_INITIALIZED", source: "engine", requestId: message.id, agentId: message.agentId, initialize: this.initialized(this.agent(message.agentId)) }));
          return;
        case "AGENT_NEW_SESSION": case "AGENT_LOAD_SESSION": return await this.open(client, message);
        case "AGENT_PROMPT": return await this.prompt(client, message);
        case "AGENT_STEER": return await this.steer(client, message);
        case "AGENT_CANCEL": {
          const route = this.route(message);
          route.cancelling ??= this.cancel(route, INPUT_CANCELLED, true);
          try {
            const state = await route.cancelling;
            await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: message.id,
              op: "AGENT_CANCEL", result: { conversationId: message.chatId ?? route.chatId, state } }));
          } finally { route.cancelling = undefined; }
          return;
        }
        case "AGENT_QUESTION_RESPONSE": case "AGENT_PERMISSION_RESPONSE": {
          const route = message.executionId ? this.routes.get(message.executionId) : undefined;
          if (!route || route.closed || !message.chatId || route.chatId !== message.chatId || this.chats.get(message.chatId) !== route || !route.interactions)
            throw new WorkspaceError("session-expired", "This request belongs to an expired execution.");
          const userId = this.acting ? client.userId : undefined;
          if (this.acting && (!userId || userId !== route.context?.lease.userId || route.context.ended || !this.contexts?.live(route.context.id)))
            throw new WorkspaceError("session-expired", "This request is no longer waiting for your answer.");
          if (message.type === "AGENT_QUESTION_RESPONSE") await route.interactions.reply("question", message.questionId, message.response, message.nativeRequestId, userId, message.id, client.mcpFormFields);
          else await route.interactions.reply("permission", message.permissionId, message.response, undefined, userId, message.id);
          await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: message.id,
            op: message.type, result: { accepted: true } }));
          return;
        }
        case "AGENT_SET_MODE": {
          const route = this.route(message);
          if (this.config.agentInteractions !== 1) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This cloud worker does not support Plan mode yet.");
          const mode = cloudPermissionMode(route.agentId, message.modeId);
          if (!mode) throw new WorkspaceError("invalid-params", "Choose Plan or Full access for a cloud workspace.");
          // Between turns nothing else checks the choice, so an open driver's
          // managed policy does. A busy route's ensured driver refuses in setMode.
          if (this.idle(route) && route.driver?.effectiveMode && route.driver.effectiveMode(message.modeId) !== message.modeId)
            throw new WorkspaceError("invalid-params", "Your organization's Codex policy does not allow this permission mode. Choose another mode.");
          // Some providers apply modes on the next turn. A changed selection
          // invalidates the running turn's match instead of relabelling it.
          const runningMode = route.activePermissionMode;
          if (route.activePermissionMode !== mode) route.activePermissionMode = undefined;
          const revision = route.modeRevision = (route.modeRevision ?? 0) + 1;
          // Awaited so a refused setMode reaches the AGENT_ERROR reply below. A
          // refusal changed nothing: the running turn keeps its mode for steering.
          await this.withModeChange(route, async () => {
            if (!this.idle(route)) {
              await this.ensureDriver(route); this.assertCurrent(route);
              if (route.modeRevision !== revision) return;
              if (!route.driver!.setMode) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot change mode.");
              await route.driver!.setMode(message.modeId); this.assertCurrent(route);
            }
            if (route.modeRevision !== revision) return;
            const dismissed = await this.saveMode(route, mode, true);
            if (mode === "bypass") await route.interactions?.allowPending();
            await this.update(route, { sessionId: route.id, update: { sessionUpdate: "current_mode_update", currentModeId: message.modeId } });
            if (dismissed) await this.update(route, dismissed);
            await client.send(createMessage({ type: "AGENT_MODE_CHANGED", source: "engine", requestId: message.id, agentId: route.agentId,
              sessionId: route.id, executionId: route.id, modeId: message.modeId }));
          }).catch((error: unknown) => {
            if (route.modeRevision === revision && route.nativeRunning && route.activePermissionMode === undefined) {
              route.activePermissionMode = runningMode;
              // A follow-up that arrived while the switch was pending could not
              // steer then; let it steer into the running turn now.
              this.resumeOutbox(route.chatId);
            }
            throw error;
          });
          return;
        }
        case "AGENT_SET_MODEL": {
          const route = this.route(message);
          const revision = route.configRevision = (route.configRevision ?? 0) + 1;
          if (!this.idle(route)) {
            await this.ensureDriver(route);
            this.assertCurrent(route);
            if (route.configRevision !== revision) return;
            await route.driver!.setModel(message.model);
            this.assertCurrent(route);
          }
          // The renderer sends model selection and complete config without
          // awaiting either. An older native ACK cannot erase newer knobs.
          if (route.configRevision !== revision) return;
          if (route.model !== message.model) {
            route.model = message.model; route.effort = undefined;
            // Keep a credential refresh or VM restart from restoring the old
            // model's effort. The native driver clears its live override too.
            await this.store.update(route.chatId, draft => {
              this.assertCurrent(route);
              draft.chat!.model = message.model; draft.chat!.effort = "";
            });
          }
          return;
        }
        case "AGENT_UPDATE_CONFIG": {
          const route = this.route(message);
          const model = message.env[MODEL_ENV[route.agentId]]?.trim() || undefined;
          if (model && (model.length > 200 || /\s/.test(model))) throw new WorkspaceError("invalid-params", "Invalid agent model.");
          const revision = route.configRevision = (route.configRevision ?? 0) + 1;
          await route.preparing;
          this.assertCurrent(route);
          if (route.configRevision !== revision) return;
          const effort = message.env.ZEROS_THINKING_EFFORT || undefined;
          const speed = route.agentId === "codex" ? codexSpeedFromEnv(message.env.ZEROS_FAST_MODE, message.env.ZEROS_SPEED) : message.env.ZEROS_FAST_MODE === "1" ? "fast" : "off";
          const fast = speed !== "off";
          if (model) route.model = model;
          route.effort = effort; route.fast = fast; route.speed = speed; route.modelContext = modelContext(message.env);
          if (route.agentId === "claude") route.autoCompactWindow = claudeAutoCompactWindowFromEnv(message.env);
          route.commitCredit = cursorCommitCreditFromEnv(message.env) ?? route.commitCredit;
          await this.store.update(route.chatId, draft => {
            this.assertCurrent(route);
            if (model) draft.chat!.model = model;
            draft.chat!.effort = effort ?? ""; draft.chat!.fast = fast; draft.chat!.speed = speed;
          });
          while (route.opening) await route.opening;
          this.assertCurrent(route);
          if (route.configRevision !== revision) return;
          // The picker is already saved for the next message. Keep the current
          // driver unchanged through begin, adapter startup and native retries.
          if (route.active?.speed !== undefined) { route.deferredConfig = true; return; }
          // Apply the latest snapshot after any opening driver is ready.
          // Only typed selections cross; credentials and arbitrary caller
          // environment never replace worker configuration. Each driver owns
          // its provider's live-versus-next-prompt application boundary.
          await route.driver?.updateConfig?.({ ...(route.model ? { model: route.model } : {}), effort: route.effort, ...(route.speed === "ultrafast" ? { speed: route.speed } : {}), fast: route.fast === true,
            ...(route.modelContext ? { context: route.modelContext } : {}),
            ...(route.commitCredit !== undefined ? { commitCredit: route.commitCredit } : {}),
            ...(route.autoCompactWindow !== undefined ? { autoCompactWindow: route.autoCompactWindow } : {}) });
          return;
        }
        case "AGENT_COMPACT": return await this.compact(message, client);
        case "AGENT_STOP_BACKGROUND_TASK": {
          const route = this.route(message);
          // Background tasks live in the driver's process; without one none remain.
          const driver = route.driver;
          if (!driver) throw new WorkspaceError("VALIDATION_FAILED", "That background task is no longer running.");
          if (!driver.stopBackgroundTask) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot stop background tasks in cloud workspaces.");
          await driver.stopBackgroundTask(message.taskId);
          await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: message.id,
            op: "AGENT_STOP_BACKGROUND_TASK", result: { taskId: message.taskId, accepted: true } }));
          return;
        }
        case "AGENT_BACKGROUND_TASK_OUTPUT": {
          const driver = this.route(message).driver;
          if (!driver) throw new WorkspaceError("VALIDATION_FAILED", "This task's output is no longer available.");
          if (!driver.readBackgroundTaskOutput) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot show background task output in cloud workspaces.");
          const result = await driver.readBackgroundTaskOutput(message.taskId);
          await client.send(createMessage({ type: "WORKSPACE_RESPONSE", source: "engine", requestId: message.id,
            op: "AGENT_BACKGROUND_TASK_OUTPUT", result }));
          return;
        }
        case "AGENT_CLOSE_SESSION": {
          const id = message.executionId ?? message.sessionId;
          const route = id ? this.routes.get(id) : message.chatId ? this.chats.get(message.chatId) : undefined;
          if (route && (route.agentId !== message.agentId || (message.chatId && route.chatId !== message.chatId))) throw new WorkspaceError("session-expired", "The execution does not belong to this conversation.");
          // Closing a view is not Stop in a shared headless workspace. The
          // explicit userStop flag also covers Stop before creation replied.
          if (route && message.userStop) await this.closeChat(route.chatId, false, true);
          else if (!id && !route && message.chatId && message.userStop && this.store.metadata(message.chatId)?.chat?.agentId === message.agentId) {
            this.cancelWaitingOpens(message.chatId);
            await this.store.stop(message.chatId);
          }
          await client.send(createMessage({ type: "AGENT_SESSION_CLOSED", source: "engine", requestId: message.id, agentId: message.agentId,
            ...(id ? { sessionId: id, executionId: id } : {}), ...(message.chatId ? { chatId: message.chatId } : {}) }));
          return;
        }
        default: throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent operation is not available in cloud workspaces yet.");
      }
    } catch (error) {
      const agentId = "agentId" in message && (message.agentId === "claude" || message.agentId === "codex" || message.agentId === "cursor") ? message.agentId : undefined;
      const stage = message.type === "AGENT_NEW_SESSION" ? "newSession" : message.type === "AGENT_LOAD_SESSION" ? "loadSession"
        : message.type === "AGENT_PROMPT" ? "prompt" : message.type === "AGENT_INIT_AGENT" ? "initialize" : undefined;
      const failure = agentId ? providerFailure(agentId, error, stage) : undefined;
      await client.send(createMessage({ type: "AGENT_ERROR", source: "engine", requestId: message.id,
        ...("agentId" in message ? { agentId: message.agentId } : {}), code: error instanceof WorkspaceError ? error.code : "AGENT_ERROR",
        message: error instanceof WorkspaceError && !failure?.cloud ? error.message : failure?.message ?? "The agent could not complete this request.", ...(failure ? { failure } : {}) }));
    }
  }

  /** Shutdown keeps each chat's execution for the next worker to re-adopt. */
  async closeChat(chatId: string, shutdown = false, byPerson = false): Promise<void> {
    this.cancelWaitingOpens(chatId);
    const route = this.chats.get(chatId);
    if (!route) return;
    const tools = this.retireWorkspaceTools(route);
    if (!shutdown && this.outboxStop) await this.stop(route, INPUT_CANCELLED, false, byPerson);
    await this.retire(route, shutdown ? INPUT_STOPPED : INPUT_CANCELLED);
    if (!shutdown) await this.store.retireExecution(chatId, route.id);
    if (this.store.metadata(chatId)?.chat) await this.store.stop(chatId, () => this.chats.get(chatId) === route, shutdown);
    if (this.chats.get(chatId) === route) this.chats.delete(chatId);
    await tools;
    this.activity();
  }

  /** Grants that can mutate other work retire on Stop. Read-only tools may stay with the driver. */
  private stopWorkspaceTools(route: Runtime): Promise<void> {
    if (!this.config.botParent && route.workspaceTools?.review === false && !route.workspaceTools.coordination) { route.workspaceTools.cancel(); return Promise.resolve(); }
    return this.retireWorkspaceTools(route);
  }

  private retireWorkspaceTools(route: Runtime): Promise<void> {
    const tools = route.workspaceTools;
    route.workspaceTools = undefined;
    if (tools) route.login = undefined;
    tools?.revoke();
    return tools?.dispose() ?? Promise.resolve();
  }

  private retire(route: Runtime, reason = INPUT_CANCELLED): Promise<void> {
    if (route.retiring) return route.retiring;
    route.closed = true; route.stopping++; route.unsubscribe?.();
    const tools = this.retireWorkspaceTools(route);
    this.routes.delete(route.id);
    return route.retiring = (async () => {
      // Native abort cannot wait for a held input receipt to become durable.
      await Promise.all([route.commandOutput?.flush(), route.interactions?.dismiss(reason), route.driver?.dispose()]);
      await route.preparing?.catch(() => {});
      await route.opening?.catch(() => {});
      await route.pumping;
      await this.drainOutput(route);
      await tools;
    })();
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.chatMutations.values(), ...this.outboxOpenings.values()]);
    await Promise.all([...this.routes.values()].map(async (route) => { await route.events; await route.settling; }));
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.disposed = true; this.lifetime.abort(); this.models.dispose();
    clearInterval(this.idleSweep); this.idleSweep = undefined;
    const tools = [...this.chats.values()].map(route => this.retireWorkspaceTools(route));
    return this.disposal = (async () => {
      await Promise.all([...this.chats.keys()].map(id => this.closeChat(id, true)));
      await Promise.all(tools);
      await Promise.allSettled([...this.chatMutations.values(), ...this.outboxOpenings.values(), ...this.idleClosings]);
    })();
  }

  private agent(id: string): CloudV2Agent {
    if (id !== "codex" && id !== "claude" && id !== "cursor") throw new WorkspaceError("agent-not-found", "Unknown cloud agent.");
    return id;
  }

  async toolsInventory(query: SessionToolQuery): Promise<SessionToolsInventorySnapshot> {
    this.scope.assertId(query.workspaceId);
    const route = this.route(query);
    // An idle close (idleCodexDriver) keeps the inventory a live driver gave before it.
    if (route.idleClosed && !route.driver && !this.acting) { await this.ensureDriver(route); this.assertCurrent(route); }
    const driver = route.driver;
    if (!driver?.toolsInventory) return { state: "unsupported", entries: [] };
    const result = await driver.toolsInventory();
    this.assertCurrent(route);
    if (driver !== route.driver) throw new WorkspaceError("session-expired", "Tool inventory changed. Refresh to retry.");
    if (route.agentId === "codex") return result;
    return withCloudMcp(result, [...route.mcpServers ?? []].map(([key, server]) => ({ key, name: server.name, connection: route.mcpConnections?.get(server.id) })),
      new Set(Object.keys(route.workspaceTools?.servers ?? {})));
  }

  private route(message: { agentId: string; sessionId: string; executionId?: string; chatId?: string }): Runtime {
    const id = message.executionId ?? message.sessionId;
    const route = this.routes.get(id) ?? this.readopt(id, message.agentId, message.chatId);
    if (!route || route.closed || route.agentId !== message.agentId || (message.chatId && route.chatId !== message.chatId))
      throw new WorkspaceError("session-expired", "This execution has ended. Reopen the conversation to continue.");
    if (message.executionId && message.sessionId !== message.executionId) throw new WorkspaceError("session-expired", "Conflicting execution routes.");
    return route;
  }

  /** A worker restart ends its routes, not the app's executions. Only a
   * chat's persisted execution comes back; replaced or closed ones stay fenced. */
  private readopt(id: string, agentId: string, requestedChat?: string): Runtime | undefined {
    const chatId = requestedChat ?? this.store.chatForExecution(id);
    if (this.disposed || chatId && this.chatMutations.has(chatId)) return undefined;
    const metadata = chatId && !this.chats.has(chatId) ? this.store.metadata(chatId) : undefined;
    if (!chatId || !metadata?.chat || metadata.executionId !== id || metadata.chat.agentId !== agentId) return undefined;
    this.scope.folder(metadata.chat.folder);
    const route: Runtime = { id, chatId, agentId: this.agent(agentId), model: metadata.chat.model ?? undefined, effort: metadata.chat.effort || undefined, fast: metadata.chat.fast, speed: metadata.chat.speed,
      admitting: 0, events: Promise.resolve(), stopping: 0, closed: false, waiters: new Map(), steers: new Map() };
    route.permissionMode = metadata.chat.permissionMode === "plan" ? "plan" : "bypass";
    this.chats.set(chatId, route); this.routes.set(id, route);
    return route;
  }

  private assertCurrent(route: Runtime): void {
    if (this.chatMutations.has(route.chatId)) throw new WorkspaceError("CONVERSATION_MUTATING", "This conversation is being reset. Retry after it completes.");
    if (route.closed || this.chats.get(route.chatId) !== route) throw new WorkspaceError("session-expired", "This execution has ended. Reopen the conversation to continue.");
  }

  private async open(client: AppClient, message: AgentNewSessionMessage | AgentLoadSessionMessage, deferDriver = false, signal?: AbortSignal,
    /** Applies only if this open creates the chat; an existing chat keeps its title. */
    creation: { title?: string } = {}): Promise<void> {
    this.scope.folder(message.cwd, true); this.scope.assertId(message.workspaceId);
    if (message.type === "AGENT_NEW_SESSION" && message.agentRole === "design") throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Design is not available in cloud workspaces.");
    const agentId = this.agent(message.agentId);
    const requested = message.type === "AGENT_LOAD_SESSION" ? message.executionId ?? message.sessionId : undefined;
    // A quiet runtime handoff preserves exact persisted executions. Ordinary
    // restart probes still require an explicit reopen after interrupted work.
    const persisted = this.resumeIdleExecutions && message.chatId ? this.store.metadata(message.chatId)?.executionId : undefined;
    const target = requested ?? persisted;
    const found = target ? this.routes.get(target) ?? (message.type === "AGENT_LOAD_SESSION" && (!message.adoptOnly || this.resumeIdleExecutions)
      ? this.readopt(target, agentId, message.chatId) : undefined) : undefined;
    const chatId = message.chatId ?? found?.chatId;
    if (!chatId) throw new WorkspaceError("WORKSPACE_NOT_FOUND", "A conversation is required.");
    if (this.chatMutations.has(chatId)) await this.waitToOpen(chatId, signal);
    this.assertAdmission(signal);
    const timing = agentTiming(agentId, chatId, "open", this.onTiming);
    if (found && found.chatId !== chatId) throw new WorkspaceError("session-expired", "The execution belongs to a different conversation.");
    let route = this.chats.get(chatId);
    if (message.type === "AGENT_LOAD_SESSION" && message.adoptOnly &&
        (!route || route.closed || route.agentId !== agentId || (requested && route.id !== requested)))
      throw new WorkspaceError("session-expired", "No live execution for this conversation.");
    const metadata = this.store.metadata(chatId);
    // A first-tab/reconnect probe can beat the renderer's chats.upsert. With
    // no durable locator this is an ordinary adoption miss: the renderer may
    // issue NEW_SESSION for the same chat. Deleted chats and explicit missing
    // bindings remain refusals, and an in-flight creation is adopted below.
    if (!metadata && !route && message.type === "AGENT_LOAD_SESSION" && !requested && !message.providerBinding) {
      const failure = { kind: "session-expired" as const, stage: "loadSession" as const, agentId,
        message: "No live execution for this conversation." };
      await client.send(createMessage({ type: "AGENT_ERROR", source: "engine", requestId: message.id,
        agentId, code: failure.kind, message: failure.message, failure }));
      return;
    }
    if (metadata?.chat === null || (!metadata && message.type !== "AGENT_NEW_SESSION" && !route?.preparing))
      throw new WorkspaceError("WORKSPACE_NOT_FOUND", "Cloud conversation is unavailable.");
    if (metadata?.chat) {
      this.scope.folder(metadata.chat.folder);
    }
    if ((metadata?.chat?.agentId && metadata.chat.agentId !== agentId) || (route && route.agentId !== agentId)) {
      if (!this.store.canRebind(chatId) || (route && (route.admitting || route.active || route.nativeRunning || route.steers.size || route.cancelling || this.hasBackgroundOrPending(route))))
        throw new WorkspaceError("session-expired", "This conversation belongs to another agent.");
    }
    if (!route || route.closed || route.agentId !== agentId) {
      const retiring = route ? this.retire(route) : undefined;
      // Publish the route before any durable write yields. Stop by chatId
      // must find a creation even before its initial metadata is on disk.
      route = { id: randomUUID(), chatId, agentId, admitting: 0,
        events: Promise.resolve(), stopping: 0, closed: false, waiters: new Map(), steers: new Map() };
      this.chats.set(chatId, route); this.routes.set(route.id, route);
      const selected = route;
      selected.preparing = (async () => {
        await retiring;
        const mode = message.env?.ZEROS_FAST_MODE;
        const speed = agentId === "codex" ? codexSpeedFromEnv(mode, message.env?.ZEROS_SPEED) : mode === "1" ? "fast" : "off";
        const chat = await this.store.selectAgent({ id: chatId, folder: this.scope.root, agentId, agentName: NAMES[agentId], executionId: selected.id, ...creation,
          // These existing open couriers carry selections only. Credentials
          // always come from the control plane, never the caller's env.
          model: message.env?.[MODEL_ENV[agentId]] || undefined, effort: message.env?.ZEROS_THINKING_EFFORT || undefined,
          ...(mode !== undefined ? { fast: speed !== "off", speed } : {}),
        }, () => this.assertCurrent(selected));
        selected.model = chat.model ?? undefined; selected.effort = chat.effort || undefined; selected.fast = chat.fast; selected.speed = chat.speed;
        selected.modelContext = modelContext(message.env);
        selected.outputStyle = agentId === "claude" ? claudeOutputStyle(message.env) : undefined;
        selected.autoCompactWindow = agentId === "claude" ? claudeAutoCompactWindowFromEnv(message.env) : undefined;
        selected.commitCredit = cursorCommitCreditFromEnv(message.env);
        selected.permissionMode = (message.env?.ZEROS_PERMISSION_MODE ?? chat.permissionMode) === "plan" ? "plan" : "bypass";
      })();
    }
    try { await route.preparing; }
    catch (error) {
      await this.retire(route);
      if (this.chats.get(chatId) === route) this.chats.delete(chatId);
      throw error;
    }
    route.preparing = undefined;
    if (deferDriver) return;
    // Activated: a driver opens only for a leased turn, as that turn's person.
    if (!this.acting) { await this.ensureDriver(route, timing); this.assertCurrent(route); }
    timing.mark("driver_ready");
    const chat = this.store.metadata(chatId)!.chat!;
    const session = { sessionId: route.id, executionId: route.id, ...(this.config.agentInteractions === 1 ? { modes: cloudSessionModes(agentId, route.permissionMode ?? "bypass") } : {}), ...(chat.providerBinding ? { providerBinding: chat.providerBinding } : {}), ...(route.background ? { backgroundTasks: route.background } : {}),
      ...(route.resumedFresh && message.type !== "AGENT_NEW_SESSION" ? { resumedFresh: true } : {}) };
    const compact = client.contextCompact ? { canCompact: !this.acting && !!route.driver?.compact && !route.compacting &&
      !route.interactions?.runtimeBusy && !this.store.hasQueued(route.chatId) && !this.compactBusy(route) && this.hasCompactSession(route) &&
      this.store.history(route.chatId).some(row => row.kind === "text") } : {};
    if (message.type === "AGENT_NEW_SESSION") await client.send(createMessage({ type: "AGENT_SESSION_CREATED", source: "engine", requestId: message.id, agentId, session, ...compact, initialize: this.initialized(agentId) }));
    else await client.send(createMessage({ type: "AGENT_SESSION_LOADED", source: "engine", requestId: message.id, agentId,
      sessionId: route.id, executionId: route.id, response: session, ...compact, promptActive: !!route.active,
      ...(route.active && this.acting && route.context && !route.context.ended && this.contexts?.live(route.context.id)
        ? { actingUserId: route.context.lease.userId } : {}),
      ...(route.active ? { activeTurnStartedAt: route.active.startedAt, promptId: route.active.promptId } : {}) }));
    // Delivered once: a later binding update must not ask for the replay again.
    if ("resumedFresh" in session) route.resumedFresh = false;
    await route.interactions?.replay(frame => client.send(frame));
    if (route.active) await this.turnState(route, route.active, "running");
  }

  private async ensureDriver(route: Runtime, openingTiming?: TimingSpan): Promise<void> {
    this.assertCurrent(route);
    this.markUsed(route);
    if (route.permissionMode === "plan" && this.config.agentInteractions !== 1)
      throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This cloud worker does not support Plan mode yet. Update it before sending this Plan request.");
    if (route.driver && (route.nativeRunning || route.compacting || this.hasBackground(route) || route.context && route.driver.backgroundWorkPending)) return;
    const context = this.acting ? route.context : undefined;
    if (this.acting && (!context || !this.contexts?.live(context.id)))
      throw tagged(new WorkspaceError("session-expired", "This turn's person is no longer current. Send the message again."), "context_not_live");
    // The lease is the turn's authority; agentLogins only presents the Creator's agents and never gates a leased turn.
    const { agentLogins: _presentation, ...leased } = this.config;
    const config = context ? { ...leased, agents: context.lease.agents } : this.config;
    const unavailable = providerAvailability(route.agentId, config, !!this.factories[route.agentId]);
    if (unavailable) throw Object.assign(new Error(cloudFailureMessage(unavailable)), { cloud: unavailable });
    if (route.opening) return route.opening;
    const login = config.agents[route.agentId];
    // Reopen idle drivers on revision changes. Personal MCP readiness can also change without changing the login.
    const pinRevision = route.agentId === "claude" || route.agentId === "codex" || this.config.mcpServers?.length;
    const shared = [login, this.config.mcpServers ?? [], pinRevision ? config.loginRevision : undefined, this.config.agentInteractions, this.config.codeReview];
    const key = JSON.stringify(context ? [...shared, context.id] : shared);
    if (!this.config.botParent && route.driver && route.login === key && !route.driver.closed) return;
    if (!login) throw new WorkspaceError("auth-required", "Connect this agent before sending a message.");
    const factory = this.factories[route.agentId];
    if (!factory) throw new WorkspaceError("agent-unavailable", "This agent is not installed in the worker.");
    route.opening = (async () => {
      const openingStop = route.stopping;
      const openingReview = this.reviewConfiguration;
      const tools = this.retireWorkspaceTools(route);
      await route.interactions?.dismiss(INPUT_CANCELLED);
      await tools;
      route.unsubscribe?.();
      await route.commandOutput?.flush();
      route.commandOutput = undefined;
      route.mcpExecutionId = undefined;
      await route.driver?.dispose();
      // An idle close detached its driver at once; its app-server must exit before another resumes the same thread.
      await route.idleClosing;
      this.assertCurrent(route);
      const driver = factory();
      route.driver = driver; route.login = key; route.pendingNative = undefined;
      route.commands = undefined;
      route.tools = new Map();
      route.interactions = this.config.agentInteractions === 1 ? new AgentInteractions(this.store, {
        chatId: route.chatId, executionId: route.id, agentId: route.agentId,
        userId: route.context?.lease.userId,
        current: () => !route.closed && this.chats.get(route.chatId) === route && route.driver === driver,
        enqueue: work => {
          const task = route.events.then(work);
          route.events = task.catch(() => { this.cancelForInput(route, INPUT_CANCELLED); });
          return task;
        },
        publish: frame => this.broadcast(frame), update: event => this.update(route, event),
        activity: () => {
          this.activity();
          // Claude reads a message that came while the person was asked after the answer, not after the turn.
          if (route.agentId === "claude" && route.active && !route.closed && !this.chatMutations.has(route.chatId) && !route.interactions?.blocking)
            this.resumeOutbox(route.chatId);
        },
        timeout: reason => this.cancelForInput(route, reason),
      }) : undefined;
      route.mcpExecutionId = randomUUID(); route.mcpFailures = new Set(); route.mcpServers = undefined; route.mcpConnections = new Map(); route.mcpCalls = new Map();
      route.unsubscribe = driver.onEvent((event) => {
        if (route.closed || route.driver !== driver) return;
        if (event.update.sessionUpdate === "available_commands_update") route.commands = event.update.availableCommands;
        if (event.update.sessionUpdate === "current_mode_update" && this.provisionalPlanModes.has(route)) return;
        if (event.update.sessionUpdate === "current_mode_update" &&
            cloudPermissionMode(route.agentId, event.update.currentModeId) !== route.activePermissionMode) route.activePermissionMode = undefined;
        const notification = { ...(this.application?.value(event) ?? event), sessionId: route.id };
        if (notification.update.sessionUpdate === "error_notice" && notification.update.rawMessage !== undefined) {
          // Worker logs own provider diagnostics. History and relay share the display notice.
          const { rawMessage, ...update } = notification.update;
          this.providerLogs.get(route)?.(`[${route.agentId}] ${redactLogSecrets(rawMessage)}`);
          notification.update = update;
        }
        if (isQuietProviderUpdate(notification.update)) {
          route.events = route.events.then(async () => {
            if (this.chats.get(route.chatId) !== route) return;
            if (await this.store.fold(route.chatId, notification) !== false) await this.update(route, notification);
          }).catch(() => { if (!route.closed) this.cancelForInput(route, INPUT_CANCELLED); });
          return;
        }
        const active = route.active;
        // Controls, command lists and automatic wake-ups can arrive after a user
        // prompt starts. None proves that prompt was accepted; native size hints
        // and the existing provider events still do.
        const advisory = event.update.sessionUpdate === "wakeup_notice" || event.update.sessionUpdate === "available_commands_update" ||
          event.update.sessionUpdate === "available_subagents_update" ||
          (route.agentId === "claude" && event.update.sessionUpdate === "usage_update" && event.update.categories !== undefined);
        if (!advisory && route.nativeRunning && active?.outbox && !active.outbox.accepted) {
          active.outbox.accepted = true;
          void this.store.acceptOutbox(route.chatId, active.requestId).catch(() => this.stop(route));
        }
        const update = notification.update;
        if (this.reportAgentProgress && route.nativeRunning && active?.outbox && !active.cancelRequested) {
          const words = (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")
            && update.content.type === "text" && update.content.text.trim();
          const tool = (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            && update.kind !== "question" && !route.tools?.get(update.toolCallId)?.question;
          if (words || tool) this.noteProgress(route, active.outbox.deliveryId);
        }
        if (this.firstWords && route.nativeRunning && active?.outbox && !active.cancelRequested &&
            update.sessionUpdate === "agent_message_chunk" && !update.parentToolId &&
            update.content.type === "text" && update.content.text.trim()) {
          try { this.firstWords(active.outbox.deliveryId); } catch { /* An observation never interrupts the turn. */ }
        }
        let noticeCode: string | undefined;
        if (["agent_message_chunk", "agent_thought_chunk", "tool_call"].includes(notification.update.sessionUpdate)) route.answered = true;
        if (notification.update.sessionUpdate === "error_notice" && notification.update.severity === "error" && !notification.update.recoverable) {
          const update = notification.update;
          const failure = providerFailure(route.agentId, { code: update.code, message: update.message, cloud: update.cloud, limitResetsAt: update.limitResetsAt }, "prompt", update.turnFailure?.kind ?? update.failureKind);
          noticeCode = failure.providerCode;
          const code = update.code === "claude-background-failed" || update.code === "claude-background-transport-closed" ? update.code : failure.cloud ? failure.kind : failure.providerCode ?? failure.kind;
          notification.update = { ...update, message: sanitizeProviderDisplayText(failure.message) || "The turn failed.", code, failureKind: failure.kind,
            ...(failure.cloud ? { cloud: failure.cloud } : {}),
            ...(active && !update.parentToolId && !update.turnFailure ? { turnFailure: { turnId: active.userMessageId, kind: failure.kind } } : {}) };
        }
        if (notification.update.sessionUpdate === "tool_call" || notification.update.sessionUpdate === "tool_call_update") {
          const tool = notification.update, prior = route.tools?.get(tool.toolCallId);
          route.tools?.set(tool.toolCallId, { question: tool.kind === "question" || prior?.question === true,
            nativeId: tool.nativeToolCallId ?? prior?.nativeId, parentId: ("parentToolId" in tool ? tool.parentToolId : undefined) ?? prior?.parentId,
            active: tool.status ? tool.status === "pending" || tool.status === "in_progress" : prior?.active ?? true });
          this.noteRemovedMcpCall(route, tool);
          this.activity();
        }
        if (active && notification.update.sessionUpdate === "error_notice" && !notification.update.parentToolId &&
            !notification.update.recoverable && notification.update.severity === "error" &&
            (!notification.update.turnFailure || notification.update.turnFailure.turnId === active.userMessageId)) route.turnFailureNotice = {
          ...providerFailure(route.agentId, { code: notification.update.code, message: notification.update.message, cloud: notification.update.cloud, limitResetsAt: notification.update.limitResetsAt }, "prompt", notification.update.failureKind),
          ...(noticeCode ? { providerCode: noticeCode } : {}) };
        let backgroundTurnId: string | undefined;
        if (notification.update.sessionUpdate === "workflow_progress_update") {
          route.workflowRunning = notification.update.workflows.some(workflow => workflow.status === "running");
          this.activity();
        }
        if (notification.update.sessionUpdate === "background_tasks_update") {
          const hadBackground = this.hasBackground(route);
          const previousTasks = route.background?.tasks;
          route.background = notification.update; this.activity();
          const hasBackground = this.hasBackground(route);
          if (!hadBackground && hasBackground) route.backgroundCheckpointTurnId = route.checkpointTurnId;
          const checkpoint = route.checkpointTurnId;
          const legacy = !!this.acting || !!route.context;
          const ended = legacy ? [] : (previousTasks ?? []).filter(task =>
            !route.background?.tasks.some(next => next.taskId === task.taskId));
          if (checkpoint && ended.length) {
            route.observeBackgroundChanges = (route.observeBackgroundChanges ?? true) && !this.hasOtherWorkspaceWriter(route);
            const paths = route.backgroundPaths ??= new Set();
            for (const task of ended) {
              if (task.taskType !== "local_bash" || !task.command) continue;
              for (const file of backgroundWritePathsFromShellCommand(task.command, this.scope.root, this.scope.root)) paths.add(file.path);
            }
          }
          if ((ended.length || hadBackground && !hasBackground) && !route.nativeRunning &&
              (!legacy || (!active || active.userMessageId === checkpoint) && route.backgroundCheckpointTurnId === checkpoint)) {
            backgroundTurnId = checkpoint;
          }
          if (hadBackground && !hasBackground) {
            route.backgroundCheckpointTurnId = undefined;
          }
        }
        const backgroundPaths = route.backgroundPaths;
        const inferPaths = route.observeBackgroundChanges;
        route.events = route.events.then(async () => {
          // A replacement must not inherit queued events from the old agent.
          // Stop of this same execution still saves everything already received.
          if (this.chats.get(route.chatId) !== route) return;
          if (notification.update.sessionUpdate === "provider_binding_update") {
            const binding = notification.update.providerBinding;
            if (binding.providerId !== route.agentId || binding.kind !== "native") throw new Error("Invalid native provider binding.");
            if (this.store.canRebind(route.chatId)) { route.pendingNative = binding.resumeId; return; }
            await this.store.bind(route.chatId, route.agentId, binding.resumeId);
            if (route.resumedFresh) { route.resumedFresh = false; notification.update = { ...notification.update, resumedFresh: true }; }
          }
          if (notification.update.sessionUpdate === "current_mode_update") {
            const mode = cloudPermissionMode(route.agentId, notification.update.currentModeId);
            if (mode) await this.saveMode(route, mode);
          }
          if (await this.store.fold(route.chatId, notification) !== false) await this.update(route, notification);
          if (backgroundTurnId) {
            const paths = new Set(backgroundPaths);
            // The inbox can persist the next user message before its Git
            // checkpoint. Tool events in that gap still belong to this turn.
            if (active && active.userMessageId !== backgroundTurnId) {
              const messages = this.store.messagesForTurn(route.chatId, active.userMessageId);
              for (const file of authoredPathsFromMessages(messages, this.scope.root)) paths.add(file.path);
            }
            const prompt = await this.turns.finish(route.chatId, backgroundTurnId, undefined, paths,
              inferPaths && !this.hasOtherWorkspaceWriter(route));
            await this.publishRecordedTurn(route, prompt);
          }
        }).catch(() => { if (!route.closed) this.cancelForInput(route, INPUT_CANCELLED); });
        if (backgroundTurnId && !this.acting && !route.context) route.backgroundRefresh = route.events;
        if (!route.active) this.pump(route);
      });
      try {
        const parent = this.config.botParent;
        const mcpServers = parent ? undefined : await (context ? this.mcpProviders?.(route.mcpExecutionId, { contextId: context.id, servers: context.lease.mcpServers ?? [] })
          : this.mcpProviders?.(route.mcpExecutionId));
        const executionId = route.mcpExecutionId;
        route.mcpServers = new Map(((context ? context.lease.mcpServers : this.config.mcpServers) ?? [])
          .map(server => [driverMcpKey(server), { id: server.id, name: server.name }] as const).filter(([key]) => mcpServers?.[key]));
        if (context) this.rememberMcpNames(context.lease.mcpServers);
        const assertExecutionCurrent = () => {
          this.assertCurrent(route);
          if (route.driver !== driver || route.mcpExecutionId !== executionId) throw new WorkspaceError("session-expired", "This execution's tools have been retired.");
        };
        const assertToolsCurrent = () => {
          assertExecutionCurrent();
          if (route.stopping !== openingStop || this.reviewConfiguration !== openingReview)
            throw new WorkspaceError("session-expired", "This execution's tools have been retired.");
        };
        // An acting user's execution may only use that lease, even when the VM has a creator token.
        const environment = () => context ? this.actingVariables(route.chatId, context) : this.zeros?.variables(route.chatId);
        const env = parent ? undefined : environment();
        const coordination = env?.ZEROS_API_TOKEN && env.ZEROS_API_URL ? () => {
          const turn = route.active;
          const writable = () => !!turn && route.active === turn && route.nativeRunning === true && !turn.cancelRequested &&
            route.activePermissionMode === "bypass" && !route.cancelling;
          return { env, writable: writable(), ...((context ? context.lease : this.config).agentHandovers === 1 ? { elsewhere: context ? { contextId: context.id } : {} } : {}), check: (write: boolean) => {
            assertToolsCurrent();
            if (context && (context !== route.context || context.ended || !this.contexts?.live(context.id)) ||
                environment()?.ZEROS_API_TOKEN !== env.ZEROS_API_TOKEN || route.active !== turn)
              throw new WorkspaceToolError("NO_CAPABILITY", "This execution is no longer current.");
            if (write && !writable()) throw new WorkspaceToolError("MODE_FORBIDS", "A running writable turn is required.");
          } };
        } : undefined;
        if (parent) {
          const active = route.active;
          if (!this.botParent || context || route.chatId !== parent.chatId || !active?.outbox || route.permissionMode !== "plan" || route.agentId === "codex")
            throw new WorkspaceError("invalid-params", "Invalid Bot turn.");
          const turn = { chatId: route.chatId, userMessageId: active.userMessageId, deliveryId: active.outbox.deliveryId };
          route.botTools = new BotParentTools(this.botParent, turn, assertToolsCurrent, () => {
            assertToolsCurrent();
            const current = route.active;
            if (!route.nativeRunning || route.activePermissionMode !== "plan" || route.cancelling || current?.cancelRequested ||
                current?.userMessageId !== turn.userMessageId || current.outbox?.deliveryId !== turn.deliveryId ||
                !current.outbox.dispatchId || current.outbox.epoch !== this.store.deliveryEpoch(turn.chatId))
              throw new WorkspaceError("session-expired", "Bot delivery ended.");
          });
          route.workspaceTools = await this.botParent.mcp.admit(executionId, route.botTools);
        } else route.workspaceTools = await this.workspaceToolFactory?.({ coordination, agentId: route.agentId, conversationId: route.chatId, executionId, nativeExecutionId: route.id,
          assertCurrent: assertToolsCurrent, assertExecutionCurrent, assertDriveWrite: () => {
            assertToolsCurrent();
            if (!route.active || route.active.cancelRequested || !route.nativeRunning || route.cancelling ||
              route.activePermissionMode !== "bypass" || (context && (context !== route.context || context.ended || !this.contexts?.live(context.id))))
              throw new WorkspaceToolError("MODE_FORBIDS", "A running writable turn is required.");
          } });
        assertToolsCurrent();
        this.assertCurrent(route);
        const interactions = route.interactions;
        const onLog = this.providerLogs.get(route) ?? distinctProviderLog((message) => console.warn(message));
        this.providerLogs.set(route, onLog);
        const catalogRevision = this.config.loginRevision;
        const instructions = parent ? undefined : [await this.instructions?.().catch(() => undefined), route.workspaceTools?.brief].filter(Boolean).join("\n\n");
        this.assertCurrent(route);
        const native = await driver.open({ ...(parent ? {
          botParent: parent.projectless ? "projectless" : true, cwd: this.botParent!.directory, sessionId: route.id, model: route.model, effort: route.effort,
          fast: parent.fast, modeId: "plan", mcpServers: route.workspaceTools!.servers,
          ...(route.agentId === "claude" ? { botReplyReminder: () =>
            route.driver === driver && !this.lifetime.signal.aborted && !route.turnFailureNotice
              ? route.botTools?.takeReminder() : undefined } : {}),
        } : { ...(instructions ? { instructions } : {}), reviewModel: this.config.workspace.behavior?.review,
          ...reviewOptions(this.config.workspace.behavior), sessionId: route.id, cwd: this.scope.root, model: route.model, effort: route.effort, fast: route.active?.speed ? route.active.speed === "fast" : route.fast, speed: route.active?.speed ?? route.speed, ...(route.modelContext ? { context: route.modelContext } : {}), ...(route.outputStyle ? { outputStyle: route.outputStyle } : {}), ...(route.autoCompactWindow !== undefined ? { autoCompactWindow: route.autoCompactWindow } : {}),
          ...(route.commitCredit !== undefined ? { commitCredit: route.commitCredit } : {}),
          onLog,
          onPlanUsage: reading => {
            if (route.closed || route.driver !== driver || reading.provider !== route.agentId || context?.ended) return;
            // A shared lease pins its own credential. The server checks its context against
            // the current payer and connection, even if another provider changed the revision.
            if (context && (!this.acting || route.context !== context || !this.contexts?.live(context.id))) return;
            const current = this.config.agents.claude;
            const samePrivateLogin = !this.acting && "oauthToken" in login && current &&
              "oauthToken" in current && current.oauthToken === login.oauthToken;
            const loginRevision = context || samePrivateLogin ? this.config.loginRevision : config.loginRevision;
            this.reportPlanUsage?.({ ...reading, loginRevision, ...(context && { contextId: context.id }) });
          },
          onCodexCatalog: models => {
            if (!context && !this.acting && catalogRevision === this.config.loginRevision && !route.closed && route.driver === driver)
              this.codexCatalog = models;
          },
          onBackgroundWorkChange: () => {
            if (route.closed || route.driver !== driver) return;
            this.activity();
            if (!route.active) this.pump(route);
          },
          ...(this.application ? { application: context?.lease.environment ? this.personalApplication(context.lease.environment, context.env) : this.application } : {}),
          ...(context ? { zerosEnvironment: this.actingVariables(route.chatId, context), gitEnvironment: this.commitIdentity?.(context.lease.contextId, context.lease.gitIdentity) ?? gitIdentityEnvironment(context.lease.gitIdentity) }
            : this.zeros ? { zerosEnvironment: this.zeros.variables(route.chatId) } : {}),
          ...(mcpServers || route.workspaceTools ? { mcpServers: { ...mcpServers, ...route.workspaceTools?.servers } } : {}),
          ...(this.config.agentInteractions === 1 ? { modeId: cloudModeId(route.agentId, route.permissionMode ?? "bypass"),
            onQuestion: (request, signal, form) => interactions!.question(withMcpFormSource(request, route.mcpServers,
              (context ? context.lease.mcpServers : this.config.mcpServers) ?? []), signal, form),
            onPermission: (request, signal) => interactions!.permission(request, signal) } : {}),
          onTiming: stage => {
            if (!route.closed && this.chats.get(route.chatId) === route && route.driver === driver)
              (route.turnTiming ?? openingTiming)?.mark(stage);
          },
          }),
          nativeSessionId: this.store.metadata(route.chatId)?.nativeSessionId ?? this.store.metadata(route.chatId)?.chat?.providerBinding?.resumeId,
          ...("oauthToken" in login ? { oauthToken: login.oauthToken } : "apiKey" in login
            ? { apiKey: login.apiKey } : { proxy: { baseUrl: login.baseUrl, token: login.token } }) });
        if (route.closed) { await driver.dispose(); throw new WorkspaceError("session-expired", "This execution has ended."); }
        // Only the control plane can tell whether a Codex proxy uses an API key. Opening it supplies no numbers.
        if (!parent && (route.agentId === "codex" || (route.agentId === "claude" && "apiKey" in login))) {
          this.reportPlanUsage?.({ provider: route.agentId, loginRevision: config.loginRevision, ...(context && { contextId: context.id }),
            observedAt: Date.now(), plan: null, windows: null });
        }
        if (native.resumedFresh) { route.resumedFresh = true; route.needsCompactHistory = true; }
        route.idleClosed = false;
        this.markUsed(route);
        // Codex and Cursor can reserve a native session during open. Until a
        // user turn exists it must not pin an otherwise empty chat to an agent.
        if (!native.provisional) {
          if (this.store.canRebind(route.chatId)) route.pendingNative = native.nativeSessionId;
          else await this.store.bind(route.chatId, route.agentId, native.nativeSessionId);
        }
      } catch (error) {
        const tools = this.retireWorkspaceTools(route);
        route.mcpExecutionId = undefined;
        route.unsubscribe?.();
        await driver.dispose();
        await tools;
        route.driver = undefined;
        await this.clearDriverBackground(route);
        throw error;
      }
    })();
    try { await route.opening; } finally { route.opening = undefined; }
  }

  private async prompt(client: AppClient, message: AgentPromptMessage): Promise<void> {
    const receivedAt = performance.now();
    const route = this.route(message);
    // A new Send resumes the paused inbox only after the pending Stop has a
    // terminal receipt; it must not prolong or be interrupted by that Stop.
    route.admitting++;
    try {
      await route.cancelling;
      const { entry } = await this.store.enqueue(route.chatId, {
        requestId: message.id, userMessageId: message.userMessageId ?? message.id, prompt: message.prompt, bubble: message.bubble,
        startedAt: message.startedAt ?? Date.now(), promptId: message.promptId,
      }, () => {
        this.assertCurrent(route);
        if (this.store.metadata(route.chatId)?.chat?.agentId !== route.agentId)
          throw new WorkspaceError("session-expired", "Reopen the conversation with its selected agent before sending.");
      });
      this.assertCurrent(route);
      const waiter = { client, requestId: message.id, receivedAt };
      if (entry.state !== "queued" && entry.state !== "running") return this.receipt(route, entry, waiter);
      const waiters = route.waiters.get(entry.requestId) ?? [];
      if (!waiters.some((value) => value.client === client && value.requestId === message.id)) waiters.push(waiter);
      route.waiters.set(entry.requestId, waiters);
      this.pump(route);
    } finally { route.admitting--; }
  }

  private compactBusy(route: Runtime): boolean {
    return !!(route.admitting || route.active || route.pumping || route.nativeRunning || route.cancelling || route.stopInFlight ||
      route.outboxSteering || route.steers.size || route.workflowRunning || this.hasBackgroundOrPending(route));
  }

  private hasCompactSession(route: Runtime): boolean {
    if (route.needsCompactHistory) return false;
    const metadata = this.store.metadata(route.chatId);
    return !!(metadata?.nativeSessionId || metadata?.chat?.providerBinding?.resumeId);
  }

  /** Compact now between turns. The reply is only an AGENT_ERROR; the compaction
   * row reaches every device as ordinary history. */
  private async compact(message: AgentCompactMessage, client: AppClient): Promise<void> {
    const route = this.route(message);
    // Activated: no driver or credential exists between leased turns.
    if (this.acting) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "Compact now is not available in shared cloud workspaces yet.");
    if (route.compacting) return;
    if (client.contextCompact && (route.interactions?.runtimeBusy || this.store.hasQueued(route.chatId)))
      throw new WorkspaceError("VALIDATION_FAILED", "Wait for this conversation to finish before compacting.");
    if (this.compactBusy(route)) throw new WorkspaceError("VALIDATION_FAILED", "Wait for this conversation to finish before compacting.");
    if (!this.hasCompactSession(route)) throw new WorkspaceError("VALIDATION_FAILED", "There is nothing to compact yet.");
    if (route.agentId === "cursor" && !client.contextCompact)
      throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot compact its context in cloud workspaces.");
    await this.ensureDriver(route);
    this.assertCurrent(route);
    if (route.compacting) return;
    if (!this.hasCompactSession(route)) throw new WorkspaceError("VALIDATION_FAILED", "There is nothing to compact yet.");
    if (this.compactBusy(route)) throw new WorkspaceError("VALIDATION_FAILED", "Wait for this conversation to finish before compacting.");
    const driver = route.driver;
    if (!driver?.compact) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot compact its context in cloud workspaces.");
    const accepted = driver.compact();
    const compacting = accepted.then(({ settled }) => settled).catch(() => {});
    route.compacting = compacting;
    this.activity();
    void compacting.finally(() => {
      if (route.compacting !== compacting) return;
      route.compacting = undefined;
      this.activity();
      this.pump(route);
    });
    await accepted;
  }

  /** Activated begin: while a previous person's cleanup still holds the chat the control plane answers actor_busy;
   * that is a wait (same dispatch, backed off), never a failed turn. Stop or close ends the wait. */
  private async beginWhenFree(route: Runtime, entry: InboxEntry, stopping: number, reuse: Runtime["context"]): Promise<boolean | OutboxAssignment | undefined> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.outboxDispatch?.(entry, reuse?.id); }
      catch (error) {
        // The sender no longer has access (phase 3): their message is cancelled, never a failed turn.
        if (contextCode(error) === "member_access_revoked") return false;
        if (contextCode(error) !== "actor_busy" || route.closed || stopping !== route.stopping || this.lifetime.signal.aborted) throw error;
        // Each refusal costs the control plane several transactions: back off to 30 s, so a busy workspace (or ten) stays cheap.
        await new Promise(resolve => setTimeout(resolve, Math.min(reuse ? 1000 : 30_000, 500 * 2 ** Math.min(attempt, 6))));
        if (route.closed || stopping !== route.stopping || this.lifetime.signal.aborted) return false;
        // A legacy control plane ignores the context hint. Once the task drains, retire and retry normally.
        if (reuse && (!this.hasBackgroundOrPending(route) || reuse.ended)) {
          if (route.context === reuse) await this.retireContext(route);
          reuse = undefined;
          if (route.closed || stopping !== route.stopping || this.lifetime.signal.aborted || entry.cancelRequested) return false;
        }
      }
    }
  }

  /** Activated: the begin must name this turn's person; the lease supplies only that person's material. Fails closed. */
  private async leaseTurn(route: Runtime, entry: InboxEntry, assigned: boolean | OutboxAssignment): Promise<void> {
    if (assigned === true || assigned === false || assigned.mode === "steer" || assigned.actingUser.userMessageId !== entry.userMessageId ||
        entry.senderUserId && assigned.actingUser.userId !== entry.senderUserId)
      throw tagged(new WorkspaceError("session-expired", "The control plane named no person for this turn."), "no_person");
    if (assigned.mode === "follow-up") {
      const context = route.context;
      if (!context || !this.canReuseTurnContext(route, entry) || assigned.contextId !== context.id ||
          assigned.actingUser.userId !== context.lease.userId || assigned.actingUser.generation !== context.lease.generation)
        throw tagged(new WorkspaceError("session-expired", "This follow-up's execution is no longer current."), "context_not_live");
      this.contexts?.startBackgroundFollowUp(assigned.contextId);
      return;
    }
    if (route.context) throw tagged(new WorkspaceError("session-expired", "The preceding turn is still retiring."), "context_not_live");
    const context: NonNullable<Runtime["context"]> = { id: assigned.contextId, lease: await this.lease(route, entry, assigned), speed: entry.speed };
    route.context = context;
    // Revoked, refused at renewal or expired: the person's turn stops now; the settled turn then retires the context.
    this.contexts?.onEnd(context.id, reason => {
      if (route.context !== context) return;
      context.ended = reason;
      // An inboxed follow-up awaiting begin can still run under a fresh lease.
      if (route.active && (!context.backgroundHeld || route.nativeRunning)) route.active.cancelRequested = true;
      void route.driver?.interrupt().catch(() => {});
      // After its turn: only that person's background work is left; it ends with their context.
      if (!route.active) void this.retireContext(route).then(() => this.pump(route), () => {});
    });
    // The person's env files: private to this context, never in the checkout; retirement erases them.
    if (context.lease.environment && this.personal) {
      context.env = await failingAs("personal_env_failed", () => this.personal!.materialize(context.id, context.lease.environment!));
      const line = unexportedLine(context.env.unexported!);
      if (line) this.log?.(line);
    }
  }

  /** Activated steer: only into the active turn's own context, after the control plane checks this message's link to it. */
  private async leaseSteer(route: Runtime, entry: InboxEntry, assigned: boolean | OutboxAssignment): Promise<boolean> {
    if (assigned === true || assigned === false) throw new WorkspaceError("session-expired", "The control plane named no person for this steer.");
    if (assigned.mode !== "steer") return false;
    if (!route.context || assigned.contextId !== route.context.id) throw new WorkspaceError("session-expired", "This steer belongs to another turn.");
    const lease = await this.lease(route, entry, assigned);
    return lease.userId === route.context.lease.userId;
  }

  private async lease(route: Runtime, entry: InboxEntry, assigned: OutboxAssignment): Promise<CloudV2TurnLease> {
    if (!this.contexts) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This cloud worker cannot run turns as their person.");
    let lease: CloudV2TurnLease;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          // An embedded lease answers the first attempt only; a retry asks turn-lease.
          if (attempt === 0 && assigned.lease) { lease = await this.contexts.acceptTurnLease(assigned.lease, assigned.contextId); break; }
          lease = await this.contexts.turnLease({ chatId: route.chatId, userMessageId: entry.userMessageId, dispatchId: entry.outbox!.dispatchId!,
            generation: assigned.actingUser.generation, contextId: assigned.contextId });
          break;
        } catch (error) {
          // §14.5: the payer's credential is temporarily undeliverable (nothing was granted): retry the same lease
          // quietly, with jitter, before the turn fails. Stop or close ends the wait.
          const delay = turnLeaseRetry.delaysMs[attempt];
          if (contextCode(error) !== "agent_credentials_unavailable" || delay === undefined || route.closed || this.lifetime.signal.aborted) throw error;
          await new Promise(resolve => setTimeout(resolve, Math.round(delay / 2 + Math.random() * delay / 2)));
          if (route.closed || this.lifetime.signal.aborted) throw error;
        }
      }
    } catch (error) {
      const code = contextCode(error);
      const reason = code === "agent_login_required" ? "auth-required" as const : code === "agent_credentials_unavailable" ? "credentials-unavailable" as const
        : code === "workspace_creator_required" ? "creator-required" as const : undefined;
      if (!reason) throw error;
      // Creator pays: whose login is missing, when the control plane says (an older one does not).
      const from = (error as { loginRequiredFrom?: unknown }).loginRequiredFrom;
      const cloud = { source: "provider" as const, provider: route.agentId, reason,
        ...(code === "agent_login_required" && (from === "self" || from === "creator") ? { loginRequiredFrom: from as "self" | "creator" } : {}) };
      throw Object.assign(new Error(cloudFailureMessage(cloud)), { cloud });
    }
    if (lease.userId !== assigned.actingUser.userId || lease.generation !== assigned.actingUser.generation)
      throw tagged(new WorkspaceError("session-expired", "The control plane answered for another person."), "lease_person_mismatch");
    return lease;
  }

  /** The person's own variables over the workspace's, for this context's processes only. Their values (and env-file
   * contents, which are never planted in the shared checkout) are redacted from everything the chat mirrors. */
  private personalApplication(environment: NonNullable<CloudV2TurnLease["environment"]>, env?: { variables: Record<string, string> }): ApplicationEnvironment {
    const shared = this.application!;
    const secrets = [...Object.values(environment.variables), ...environment.files.flatMap(file => [file.content, ...Object.values(parseEnv(file.content))])];
    shared.protect(secrets);
    const personal = new ApplicationEnvironment({ variables: { ...shared.variables, ...(env?.variables ?? environment.variables) }, files: [] });
    personal.protect(secrets);
    return personal;
  }

  /** Activated: names a shared workspace's sender to the agent. Recorded and mirrored messages stay as sent. */
  private withSender<T extends { type: string }>(entry: Pick<InboxEntry, "senderName">, content: T[]): Array<T | { type: "text"; text: string }> {
    const name = entry.senderName?.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
    return this.acting && name ? [{ type: "text", text: `Message from ${name}:` }, ...content] : content;
  }

  /** Wire "Personal env files in shared mode": one line, for the driver only, naming where the repository's expected env files are. */
  private withEnvNotice<T extends { type: string }>(route: Runtime, content: T[]): Array<T | { type: "text"; text: string }> {
    content = expandVisualize(content);
    const files = route.context?.env ? route.context.lease.environment?.files ?? [] : [];
    if (!files.length) return content;
    const names = files.map(file => file.path).join(", ");
    // Counts by class only: never a name or value that was left out.
    const skipped = route.context?.env?.unexported ? unexportedSummary(route.context.env.unexported) : undefined;
    return [{ type: "text", text: `Personal env files for this turn (${names}) are in $ZEROS_PERSONAL_ENV_DIR, not in the checkout.${skipped ? ` ${skipped}; they stay in the files.` : ""}` }, ...content];
  }

  private actingVariables(chatId: string, context: NonNullable<Runtime["context"]>): Record<string, string> {
    const { ZEROS_API_URL: _url, ZEROS_API_TOKEN: _token, ...shared } = this.zeros?.variables(chatId) ?? {};
    const api = context.lease.api;
    return { ...shared, ...(api ? { ZEROS_API_URL: api.url, ZEROS_API_TOKEN: api.token } : {}), ZEROS_EXECUTION_CONTEXT: context.id,
      ...(context.env ? { ZEROS_PERSONAL_ENV_DIR: context.env.directory } : {}) };
  }

  /** Ends the person's turn: their driver and tools go first, then the receipt. A lost receipt is retried; the control plane keeps the chat until it lands. */
  private async retireContext(route: Runtime): Promise<void> {
    if (route.contextRetirement) return route.contextRetirement;
    const context = route.context;
    if (!context) return;
    route.context = undefined;
    const retirement = route.contextRetirement = (async () => {
      route.unsubscribe?.(); route.unsubscribe = undefined;
      const tools = this.retireWorkspaceTools(route);
      await route.interactions?.dismiss(INPUT_CANCELLED);
      await route.driver?.dispose().catch(() => {});
      await tools;
      route.driver = undefined; route.login = undefined; route.mcpExecutionId = undefined; route.interactions = undefined;
      await this.clearDriverBackground(route);
      if (this.contexts) await retireContext(this.contexts, context.id, context.ended === "expired" ? "expired" : context.ended ? "revoked" : "outcome", { personal: this.personal, signal: this.lifetime.signal });
    })();
    try { await retirement; } finally { route.contextRetirement = undefined; }
  }

  private async clearDriverBackground(route: Runtime): Promise<void> {
    const hadBackground = this.hasBackground(route);
    route.workflowRunning = undefined;
    route.background = undefined;
    if (hadBackground) await this.update(route, { sessionId: route.id, update: { sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null } }).catch(() => {});
  }

  /** idleCodexDriver: restarts the route's idle time and keeps one sweep running while any such driver is open. */
  private markUsed(route: Runtime): void {
    if (this.acting || route.agentId !== "codex" || route.closed) return;
    route.usedAt = Date.now();
    if (this.idleSweep || this.disposed) return;
    this.idleSweep = setInterval(() => this.closeIdleDrivers(), idleCodexDriver.sweepMs);
    this.idleSweep.unref?.();
  }

  private closeIdleDrivers(): void {
    const open = (route: Runtime) => !this.acting && route.agentId === "codex" && !route.closed && !!route.driver && !route.driver.closed;
    for (const route of this.chats.values()) {
      const driver = route.driver;
      if (!open(route) || !driver) continue;
      if (!this.driverIdle(route)) { route.usedAt = Date.now(); continue; }
      if (Date.now() - (route.usedAt ?? Date.now()) < idleCodexDriver.closeAfterMs) continue;
      // Detached synchronously, so a turn admitted now opens a new driver instead of using this one.
      route.unsubscribe?.(); route.unsubscribe = undefined;
      const tools = this.retireWorkspaceTools(route), interactions = route.interactions;
      route.driver = undefined; route.login = undefined; route.mcpExecutionId = undefined; route.interactions = undefined;
      route.idleClosed = true;
      const closing = Promise.all([interactions?.dismiss(INPUT_CANCELLED), driver.dispose(), tools]).catch(() => {});
      route.idleClosing = closing;
      this.idleClosings.add(closing);
      void closing.finally(() => { this.idleClosings.delete(closing); if (route.idleClosing === closing) route.idleClosing = undefined; });
    }
    if (![...this.chats.values()].some(open)) { clearInterval(this.idleSweep); this.idleSweep = undefined; }
  }

  /** Nothing runs, waits, opens or changes in the route, so closing its driver loses nothing the next open cannot restore. */
  private driverIdle(route: Runtime): boolean {
    return !(route.admitting || route.active || route.pumping || route.settling || route.nativeRunning || route.compacting || route.opening ||
      route.preparing || route.retiring || route.cancelling || route.stopInFlight || route.outboxSteering || route.steers.size ||
      route.workflowRunning || route.interactions?.runtimeBusy || this.hasBackgroundOrPending(route) ||
      this.chatMutations.has(route.chatId) || this.outboxOpenings.has(route.chatId) || this.waitingOpens.has(route.chatId) ||
      this.store.hasQueued(route.chatId));
  }

  private pump(route: Runtime): void {
    if (route.pumping || route.closed || route.cancelling || route.stopInFlight || route.outboxSteering || route.contextRetirement || route.compacting || this.backgroundBlocksPrompt(route)) return;
    const canClaim = (entry: InboxEntry) => !this.outboxDeclining.has(entry.userMessageId) && !this.backgroundBlocksPrompt(route, entry);
    route.pumping = (async () => {
      while (!route.closed && !route.cancelling && !route.stopInFlight && !this.backgroundBlocksPrompt(route)) {
        await route.events;
        if (route.closed || route.cancelling || route.stopInFlight || this.backgroundBlocksPrompt(route)) break;
        const stopping = route.stopping;
        const modeRevision = route.modeRevision;
        let entry = await this.store.claim(route.chatId, canClaim);
        if (!entry) break;
        route.turnTiming = agentTiming(route.agentId, route.chatId, "turn", this.onTiming, route.waiters.get(entry.requestId)?.[0]?.receivedAt);
        route.idleInputStop = false; route.blockedInputTools = undefined;
        route.active = entry; route.turnFailureNotice = undefined; route.answered = false; this.activity(); this.markUsed(route);
        if (!entry.outbox) {
          await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: userMessage(entry) } });
          await this.turnState(route, entry, "running");
        }
        let response: PromptResponse | undefined, failure: BridgeAgentFailure | undefined, failedUsage: PromptResponse["usage"];
        let failedAt: TurnFailureDiagnostics | undefined, failedClass: ClosedFailure | undefined, native: NativeFailure | undefined, reason = "provider_error";
        // The step a failed turn stopped at, for one journal line (closed classes only).
        let stage: TurnFailureClass | undefined;
        // Activated: the context begin created for this turn, retired below if the turn settles without running in it.
        let begun: string | undefined;
        let reusedContext: Runtime["context"];
        let reusedDriver: Runtime["driver"];
        try {
          // Hold the background lease through begin. A drain during admission must not replace its driver.
          if (route.context && !this.hasBackgroundOrPending(route)) await this.retireContext(route);
          if (this.config.botParent && (entry.planReview || entry.speed !== undefined || !validBotPrompt(this.config, route.chatId, route.agentId, entry.prompt, entry.outbox)))
            throw new WorkspaceError("invalid-params", "Invalid persisted Bot turn.");
          const review = entry.planReview;
          const requestId = entry.requestId;
          if (review) this.store.parkedPlanText(route.chatId, review.id, entry.reviewerUserId);
          const content = entry.outbox && !review ? await preparePromptFiles(this.scope, entry.prompt) : entry.prompt;
          if (!review && entry.outbox && (route.model !== entry.outbox.model || route.effort !== entry.outbox.effort ||
              entry.speed !== undefined && entry.speed !== route.speed)) {
            if (route.model !== entry.outbox.model || route.effort !== entry.outbox.effort || !matchesSpeed(route, entry)) route.login = undefined;
            route.model = entry.outbox.model; route.effort = entry.outbox.effort;
            const speed = entry.speed;
            if (speed !== undefined) { route.speed = speed; route.fast = speed === "fast"; }
            await this.store.update(route.chatId, draft => {
              draft.chat!.model = route.model ?? null; draft.chat!.effort = route.effort ?? "";
              if (speed !== undefined) { draft.chat!.speed = speed; draft.chat!.fast = speed === "fast"; }
            });
          }
          if (!review && entry.outbox?.permissionMode !== undefined) {
            const mode = entry.outbox.permissionMode;
            if (mode === "plan" && this.config.agentInteractions !== 1) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This cloud worker does not support Plan mode yet. Update it before sending this Plan request.");
            await this.withModeChange(route, async () => { if (mode !== route.permissionMode) await this.saveMode(route, mode); });
          }
          // Activated: begin names the person before any driver or credential exists.
          const acting = this.acting && !!entry.outbox;
          if (acting) {
            // §10a: nothing is begun for anyone until this boot's clean start is accepted.
            await this.contexts?.ready();
            const prepared = await this.store.prepareOutboxDispatch(route.chatId, entry.requestId);
            if (!prepared) response = { stopReason: "cancelled" };
            else {
              entry = prepared; route.active = entry;
              stage = "begin_failed";
              const offeredDriver = route.context ? route.driver : undefined;
              const assigned = await this.beginWhenFree(route, entry, stopping, route.context);
              if (assigned && assigned !== true && assigned.mode === "prompt") begun = assigned.contextId;
              if (!assigned || route.closed || stopping !== route.stopping) response = { stopReason: "cancelled" };
              else {
                // The lease first, so the running turn names its person.
                stage = "lease_refused";
                await this.leaseTurn(route, entry, assigned);
                if (assigned !== true && assigned.mode === "follow-up") {
                  reusedContext = route.context; reusedDriver = offeredDriver;
                }
                if (!review) await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: userMessage(entry) } });
                await this.turnState(route, entry, "running");
              }
            }
          }
          if (!response) {
            stage = "driver_failed";
            if (!reusedContext) await this.ensureDriver(route);
            route.turnTiming.mark("driver_ready");
            stage = "prompt_failed";
          }
          if (response) { /* settled before any driver */ }
          else if (route.closed || stopping !== route.stopping) response = { stopReason: "cancelled" };
          else {
            if (entry.outbox && !acting) {
              const prepared = await this.store.prepareOutboxDispatch(route.chatId, entry.requestId);
              if (!prepared) response = { stopReason: "cancelled" };
              else {
                entry = prepared; route.active = entry;
                const dispatched = await this.outboxDispatch?.(entry);
                if (this.config.botParent && dispatched && dispatched !== true)
                  throw new WorkspaceError("session-expired", "Unexpected shared Bot execution.");
                if (!dispatched) response = { stopReason: "cancelled" };
                if (!response && !route.closed && stopping === route.stopping) {
                  if (!review) await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: userMessage(entry) } });
                  await this.turnState(route, entry, "running");
                }
              }
            }
            if (route.pendingNative) {
              await this.store.bind(route.chatId, route.agentId, route.pendingNative);
              route.pendingNative = undefined;
              const resumedFresh = route.resumedFresh === true; route.resumedFresh = false;
              await this.update(route, { sessionId: route.id, update: { sessionUpdate: "provider_binding_update", providerBinding: this.store.metadata(route.chatId)!.chat!.providerBinding!,
                ...(resumedFresh ? { resumedFresh: true } : {}) } });
            }
            if (route.closed || stopping !== route.stopping) response = { stopReason: "cancelled" };
            else if (!response) {
              await route.events;
              const turnId = entry.userMessageId;
              if (!this.config.botParent) await this.turns.begin(route.chatId, entry, route.agentId, () => route.backgroundRefresh, () => {
                route.checkpointTurnId = turnId;
                route.backgroundPaths = undefined;
                route.observeBackgroundChanges = undefined;
                route.backgroundRefresh = undefined;
              });
              const readNotice = () => this.setupNotice?.(this.store.setupNotices(route.chatId),
                !review && this.store.firstPrompt(route.chatId, turnId));
              let notice = review ? await readNotice() : undefined;
              // Only the driver's input gets the note. History, replay and handovers use the original entry.
              const forDriver = <T extends { type: string }>(blocks: T[]) => {
                if (!notice) return blocks;
                const command = isNativeCommand(content, route.agentId, route.commands);
                // An opening command records pending runs across driver changes, but
                // never acknowledges an outcome the agent hasn't received.
                const keys = command ? notice.waiting : notice.keys;
                if (keys) void this.store.update(route.chatId, draft => { draft.setupNotices = keys; }).catch(() => {});
                return !command && notice.text ? [{ type: "text" as const, text: notice.text }, ...blocks] : blocks;
              };
              // Stop can arrive while the pre-turn snapshot is being captured.
              if (route.closed || stopping !== route.stopping) response = { stopReason: "cancelled" };
              else {
                const admittedEntry = entry;
                const mode = review ? (review.decision === "approve" ? "bypass" : "plan") : entry.outbox?.permissionMode;
                const admission = await this.withModeChange(route, async () => {
                  if (!reusedContext && !route.closed && stopping === route.stopping && mode !== undefined) {
                    if (mode === "plan" && this.config.agentInteractions !== 1) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This cloud worker does not support Plan mode yet.");
                    if (!route.driver!.setMode) throw new WorkspaceError("CLOUD_V2_UNSUPPORTED", "This agent cannot change mode.");
                    // Managed policy may bound the frozen mode to a stricter one.
                    // Apply and record the mode the turn really runs in, so
                    // steering matches follow-ups against it.
                    const requested = cloudModeId(route.agentId, mode);
                    const effective = route.driver!.effectiveMode ? route.driver!.effectiveMode(requested) : requested;
                    if (effective === null || (review || this.config.botParent) && effective !== requested)
                      throw new WorkspaceError("invalid-params", review
                        ? "Your organization's policy does not allow this permission mode. Choose another mode."
                        : "Your organization's Codex policy does not allow this permission mode. Choose another mode.");
                    if (!review) {
                      await route.driver!.setMode(effective);
                      this.assertCurrent(route);
                      await this.saveMode(route, cloudPermissionMode(route.agentId, effective) ?? mode);
                    } else {
                      const driver = route.driver!;
                      const context = route.context;
                      const current = () => this.config.agentInteractions === 1 && !route.closed && route.driver === driver && stopping === route.stopping &&
                        this.chats.get(route.chatId) === route && route.active?.requestId === requestId &&
                        route.modeRevision === modeRevision && admittedEntry.outbox?.epoch === this.store.deliveryEpoch(route.chatId) &&
                        this.acting === acting && (!acting || !!context && route.context === context &&
                          !context.ended && !!this.contexts?.live(context.id));
                      const reviewer = context?.lease.userId;
                      if (!current()) throw new WorkspaceError("session-expired", "This plan review is no longer current.");
                      const plan = this.store.parkedPlanText(route.chatId, review.id, reviewer);
                      const prompt = [{ type: "text" as const, text: review.decision === "approve"
                        ? `The user approved this plan. Implement it:\n\n${plan}`
                        : "The user rejected the previous plan. Stay in Plan mode and ask what should change." }];
                      const priorMode = route.permissionMode ?? "plan";
                      const priorModeId = cloudModeId(route.agentId, priorMode);
                      this.provisionalPlanModes.add(route);
                      let settled: SessionNotification;
                      let completion!: Promise<PromptResponse>;
                      try {
                        await driver.setMode!(effective);
                        settled = await this.store.settleParkedPlan(route.chatId, route.id, requestId, mode, current, reviewer, () => {
                          completion = driver.prompt(forDriver(this.withEnvNotice(route, prompt)));
                          void completion.catch(() => {});
                          route.permissionMode = mode;
                          route.nativeRunning = true; route.activePermissionMode = mode; route.activeSpeed = chatSpeed(route.speed, route.fast);
                        });
                      } catch (error) {
                        if (priorModeId !== effective && route.driver === driver && !route.closed)
                          await driver.setMode!(priorModeId).catch(() => { route.login = undefined; });
                        throw error;
                      } finally { this.provisionalPlanModes.delete(route); }
                      await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: userMessage(admittedEntry) } });
                      await this.update(route, { sessionId: route.id, update: { sessionUpdate: "current_mode_update", currentModeId: effective } });
                      await this.update(route, settled);
                      return { completion };
                    }
                  }
                  if (!review) notice = await readNotice();
                  if (route.closed || stopping !== route.stopping || reusedContext && (route.context !== reusedContext ||
                      route.driver !== reusedDriver || route.modeRevision !== modeRevision || !this.canReuseTurnContext(route, admittedEntry)))
                    return { completion: Promise.resolve<PromptResponse>({ stopReason: "cancelled" }) };
                  route.nativeRunning = true; route.activePermissionMode = route.permissionMode ?? "bypass";
                  route.activeSpeed = admittedEntry.speed ?? chatSpeed(route.speed, route.fast);
                  const history = !this.config.botParent && this.store.replay(route.chatId, admittedEntry.userMessageId);
                  const replay = history && synthesizeReplayPrompt(history).text;
                  const first = content[0];
                  const input = history && first?.type === "text" && isConversationReplayPreamble(first.text) && content.length > 1
                    ? content.slice(1) : content;
                  const prompt = replay ? [{ type: "text" as const, text: replay }, ...input] : input;
                  const completion = route.driver!.prompt(this.config.botParent ? content : forDriver(this.withEnvNotice(route, this.withSender(admittedEntry, prompt))), admittedEntry.speed);
                  void completion.catch(() => {});
                  // Release mode admission immediately; a live turn still accepts mode controls.
                  return { completion, replay: !!history };
                });
                const prompted = route.driver;
                try { response = await admission.completion; }
                finally {
                  const completed = response?.stopReason === "end_turn" || response?.stopReason === "max_tokens" ||
                    response?.stopReason === "max_turn_requests";
                  if (route.driver === prompted && completed) route.needsCompactHistory = false;
                  if ("replay" in admission && admission.replay && (route.answered || completed && !route.turnFailureNotice))
                    await this.store.update(route.chatId, draft => { delete draft.replayPending; });
                }
              }
            }
          }
        } catch (error) {
          failure = providerFailure(route.agentId, error, "prompt");
          // A driver may attach the usage of model calls a failed turn completed.
          const usage = error && typeof error === "object" ? (error as { usage?: unknown }).usage : undefined;
          if (usage && typeof usage === "object" && !Array.isArray(usage)) failedUsage = usage as PromptResponse["usage"];
          const raw = error instanceof Error && "rawMessage" in error ? error.rawMessage : undefined;
          // Only provider drivers can identify which detail came from a native failure.
          if (typeof raw === "string") this.providerLogs.get(route)?.(`[${route.agentId}] ${redactLogSecrets(raw)}`);
          // Where a driver says the native turn failed (closed classes), for the notice and the journal.
          failedAt = turnFailureOf(error);
          failedClass = classOf(error) ?? new ClosedFailure(stage ?? "prompt_failed", errorCode(error));
          native = nativeFailure(route.agentId, error);
          // A fault of ours says so, with its kind: nobody should look for it at the provider.
          if (programError(error)) reason = `own_${/^[A-Za-z]{1,40}$/.test(error.name) ? error.name.toLowerCase() : "error"}`;
        }
        finally {
          route.nativeRunning = false;
          if (this.config.botParent) {
            await this.retireWorkspaceTools(route);
            const line = BotParentTools.missingReplyLog(route.botTools);
            if (line) this.log?.(line);
            route.botTools = undefined;
          }
        }
        const endedAt = Date.now();
        // Cancelled after begin, or its lease refused or rejected: no one will retire that context through route.context,
        // and the control plane keeps the chat busy until it is retired.
        if (begun && route.context?.id !== begun && this.contexts)
          void retireContext(this.contexts, begun, failure ? "revoked" : "stop", { personal: this.personal, signal: this.lifetime.signal });
        route.settling = (async () => {
          if (route.interactions?.blocking) await route.interactions.dismiss(INPUT_CANCELLED);
          await this.drainOutput(route);
          await Promise.all([...route.steers.values()]);
          await route.outboxSteering;
          failure = route.turnFailureNotice ?? failure;
          if (failure && !entry.cancelRequested && response?.stopReason !== "cancelled") {
            // One line for each failed turn, of closed words only: the agent's own text never enters this machine's log.
            const code = failedAt?.code ?? native?.code ?? failure.providerCode, status = failedAt?.status ?? native?.status;
            const step = failedClass ?? new ClosedFailure("reported_by_agent"), cloud = failure.cloud?.source === "provider" ? failure.cloud.reason : undefined;
            const at = { ...(failedAt ?? { reason: route.turnFailureNotice ? "provider_error" : reason }), ...(code ? { code } : {}), ...(status !== undefined ? { status } : {}) };
            this.log?.([failureLine("turn", step), `agent=${route.agentId}`, `kind=${failure.kind}`, cloud && `cloud=${cloud}`, turnFailureFields(at),
              `answer=${route.answered ? "after" : "before"}`].filter(Boolean).join(" "));
            this.onTurnFailure?.({ agent: route.agentId, kind: failure.kind, step: step.failure, reason: at.reason, ...(cloud ? { cloud } : {}),
              ...(code ?? step.code ? { code: code ?? step.code } : {}), ...(status !== undefined ? { status } : {}), answered: !!route.answered });
          }
          const error = failure ? sanitizeProviderDisplayText(failure.message) || "The turn failed." : undefined;
          const notice: SessionNotification | undefined = failure && !route.turnFailureNotice && !entry.cancelRequested && response?.stopReason !== "cancelled"
            ? { sessionId: route.id, update: { sessionUpdate: "error_notice", noticeId: `failure:${entry.userMessageId}`,
                severity: "error", message: error ?? failure.message, ...(failure.providerCode ? { code: failure.providerCode } : {}),
                ...(failure.cloud ? { cloud: failure.cloud } : {}), ...(failure.limitResetsAt ? { limitResetsAt: failure.limitResetsAt } : {}), ...(failedAt ? { failureReason: turnFailureFields(failedAt) } : {}),
                turnFailure: { turnId: entry.userMessageId, kind: failure.kind }, at: Date.now() } }
            : undefined;
          await this.store.finish(route.chatId, entry.requestId, response ? { ...response, userMessageId: entry.userMessageId } : undefined, error, notice,
            failure && error ? { ...failure, message: error } : failure, isModelOverload(failure, native));
          const receipt = this.store.receipt(route.chatId, entry.requestId)!;
          const context = route.context;
          if (context && (context === reusedContext || context.id === begun &&
              (receipt.state === "completed" || receipt.state === "cancelled" && this.hasBackgroundOrPending(route)))) {
            context.backgroundHeld = true;
            // The worker can also see settings changes and driver limits absent from the saved prompt.
            this.contexts?.retainBackground(context.id, endedAt + WORKSPACE_IDLE_KEEP_AWAKE_MS, () =>
              route.context === context && !route.active && !route.pumping && !route.closed && this.hasBackgroundOrPending(route) &&
              this.store.hasQueued(route.chatId, entry => !!entry.outbox && !entry.cancelRequested && !this.canReuseTurnContext(route, entry)));
          }
          const ended = receipt.state === "cancelled" ? "cancelled" : receipt.state === "failed" || receipt.state === "interrupted" ? "failed" : "completed";
          // The driver calls the turn it had to end cancelled; nobody stopped it.
          const stopReason = receipt.state === "interrupted" ? null : receipt.response?.stopReason ?? null;
          const recordedPrompt = this.config.botParent ? undefined : await this.turns.finish(route.chatId, entry.userMessageId, {
            status: ended,
            stopReason,
            // Rides turnSummary on the mirrored prompt row; the control plane totals it per workspace.
            ...(receipt.response?.usage ? { usage: receipt.response.usage } : failedUsage ? { usage: failedUsage } : {}),
            ...(() => {
              const run = cleanTurnRun({ model: receipt.response?.effectiveModel ?? route.model, effort: route.effort,
                apiDurationMs: receipt.response?.apiDurationMs });
              return run ? { run } : {};
            })(),
          }, route.backgroundPaths, route.observeBackgroundChanges && !this.hasOtherWorkspaceWriter(route));
          await this.publishRecordedTurn(route, recordedPrompt);
          if (notice && receipt.state === "failed") await this.update(route, notice);
          route.turnTiming?.mark("turn_done"); route.turnTiming = undefined;
          await this.turnState(route, entry, ended, stopReason ?? undefined);
          for (const waiter of route.waiters.get(entry.requestId) ?? []) await this.receipt(route, receipt, waiter);
          if (route.deferredConfig) { route.login = undefined; route.deferredConfig = false; }
          route.waiters.delete(entry.requestId); route.active = undefined; this.activity();
        })();
        await route.settling; route.settling = undefined;
      }
    })().catch(async () => {
      route.turnTiming?.mark("turn_done"); route.turnTiming = undefined;
      // A failed durable write must stop dispatch; never continue a queue that
      // cannot establish whether the provider consumed the last input.
      if (route.context) await this.retireContext(route);
      else {
        route.unsubscribe?.();
        const tools = this.retireWorkspaceTools(route);
        await route.driver?.dispose().catch(() => {});
        await tools;
      }
      if (route.active) await this.turnState(route, route.active, "failed");
      for (const waiters of route.waiters.values()) for (const waiter of waiters) {
        await waiter.client.send(createMessage({ type: "AGENT_PROMPT_FAILED", source: "engine", requestId: waiter.requestId,
          agentId: route.agentId, sessionId: route.id, executionId: route.id, error: "The turn could not be saved. Its last confirmed history has been retained." }));
      }
      route.waiters.clear();
      route.active = undefined; route.closed = true; this.activity();
    }).finally(() => {
      route.pumping = undefined; this.markUsed(route);
      if (route.context && !route.active && (!this.hasBackgroundOrPending(route) || route.context.ended) && !route.cancelling && !route.stopInFlight)
        void this.retireContext(route).finally(() => { if (this.store.hasQueued(route.chatId, canClaim)) this.pump(route); });
      else if (this.store.hasQueued(route.chatId, canClaim)) this.pump(route);
    });
  }

  private async receipt(route: Runtime, entry: InboxEntry, waiter: Waiter): Promise<void> {
    const common = { source: "engine" as const, requestId: waiter.requestId, agentId: route.agentId, sessionId: route.id, executionId: route.id };
    if (entry.state === "failed" || entry.state === "interrupted") await waiter.client.send(createMessage({ type: "AGENT_PROMPT_FAILED", ...common, error: entry.error ?? "The turn was interrupted before completion.", ...(entry.failure ? { failure: entry.failure } : {}) }));
    else {
      const response = entry.response ?? { stopReason: "cancelled" as const };
      await waiter.client.send(createMessage({ type: "AGENT_PROMPT_COMPLETE", ...common, stopReason: response.stopReason, response }));
    }
  }

  private async cancel(route: Runtime, reason: string, byPerson = false): Promise<"succeeded" | "failed" | "cancelled"> {
    const pumping = route.pumping;
    const running = !!route.nativeRunning || this.hasBackground(route);
    await this.stop(route, reason, byPerson, byPerson);
    // Preparation is fenced by stopping/paused; no native turn was admitted.
    // A live turn, however, must retire and persist before its Stop is confirmed.
    if (running) { await pumping; await this.drainOutput(route); }
    const receipt = this.store.latestReceipt(route.chatId);
    return receipt?.state === "completed" ? "succeeded"
      : receipt?.state === "failed" || receipt?.state === "interrupted" ? "failed" : "cancelled";
  }

  /** Only a person's Stop closes the chat to other agents, not one the machine makes by itself. */
  private async stop(route: Runtime, reason = INPUT_CANCELLED, stopBackground = false, byPerson = false): Promise<void> {
    this.cancelWaitingOpens(route.chatId);
    route.stopping++; route.stopInFlight = (route.stopInFlight ?? 0) + 1;
    if (route.active) route.active.cancelRequested = true;
    const tools = this.stopWorkspaceTools(route);
    // Claim the dismissal first, then interrupt before any provider callback
    // can continue while the control-plane Stop receipt is in flight.
    const dismissed = Promise.all([route.commandOutput?.flush(), route.interactions?.dismiss(reason, byPerson)]);
    const interrupted = stopBackground && route.driver?.stopRoute ? route.driver.stopRoute() : route.driver?.interrupt();
    void interrupted?.catch(() => {});
    try {
      await dismissed;
      await route.preparing; this.assertCurrent(route);
      const preservePlan = reason === INPUT_TIMEOUT && this.store.hasParkedPlan(route.chatId);
      await this.store.stop(route.chatId, () => !route.closed && this.chats.get(route.chatId) === route, preservePlan);
      if (this.outboxStop && !preservePlan) {
        const epoch = await this.outboxStop(route.chatId, this.store.deliveryEpoch(route.chatId), byPerson);
        await this.store.stopOutbox(route.chatId, epoch);
      }
      await interrupted;
      await tools;
    } finally { route.stopInFlight--; }
  }

  private async steer(client: AppClient, message: AgentSteerMessage): Promise<void> {
    const route = this.routes.get(message.executionId ?? message.sessionId);
    const attemptId = message.attemptId ?? message.userMessageId ?? message.id;
    let receipt: Pick<SteerReceipt, "outcome" | "turnId"> = { outcome: "interrupted" };
    if (route && !route.closed && route.agentId === message.agentId && (!message.executionId || message.executionId === message.sessionId)) {
      const saved = this.store.steerReceipt(route.chatId, route.id, attemptId);
      if (saved && (JSON.stringify(saved.prompt) !== JSON.stringify(message.prompt) || JSON.stringify(saved.bubble) !== JSON.stringify(message.bubble)))
        throw new WorkspaceError("VALIDATION_FAILED", "This steering attempt has different content.");
      let pending = route.steers.get(attemptId);
      if (saved && saved.outcome !== "pending") receipt = saved;
      else {
        if (!pending) {
          const accepting = route.active, stopping = route.stopping;
          pending = (async () => {
            const result: SteerReceipt = { requestId: message.id, attemptId, executionId: route.id,
              userMessageId: message.userMessageId ?? attemptId, prompt: message.prompt, bubble: message.bubble,
              createdAt: Date.now(), turnId: accepting?.userMessageId, outcome: "pending" };
            await this.store.update(route.chatId, (draft) => { this.assertCurrent(route); draft.steers.push(result); });
            let outcome: SteerOutcome = "queued";
            if (route.closed) outcome = "interrupted";
            else if (accepting && route.active === accepting && route.stopping === stopping && route.driver) {
              try { outcome = await route.driver.steer(expandVisualize(message.prompt), { sendNow: message.sendNow === true }); } catch { outcome = "interrupted"; }
            }
            await this.store.update(route.chatId, (draft) => {
              draft.steers.find((value) => value.executionId === route.id && value.attemptId === attemptId)!.outcome = outcome;
              if (outcome !== "queued") recordUser(draft, { ...result, startedAt: result.createdAt }, result.turnId);
            });
            if (outcome !== "queued") await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: userMessage({ ...result, startedAt: result.createdAt }, result.turnId) } });
            return { ...result, outcome };
          })();
          route.steers.set(attemptId, pending);
          void pending.catch(() => {}).finally(() => { route.steers.delete(attemptId); });
        }
        const completed = await pending;
        if (JSON.stringify(completed.prompt) !== JSON.stringify(message.prompt) || JSON.stringify(completed.bubble) !== JSON.stringify(message.bubble))
          throw new WorkspaceError("VALIDATION_FAILED", "This steering attempt has different content.");
        receipt = completed;
      }
    }
    if (!message.attemptId && receipt.outcome !== "delivered") throw new WorkspaceError("STEER_NOT_DELIVERED", receipt.outcome === "queued" ? "This instruction was not delivered and remains queued." : "Delivery could not be confirmed. Review the turn before sending again.");
    await client.send(createMessage({ type: "AGENT_STEERED", source: "engine", requestId: message.id, agentId: message.agentId,
      sessionId: message.sessionId, executionId: message.executionId ?? message.sessionId, outcome: receipt.outcome as SteerOutcome,
      ...(receipt.turnId ? { turnId: receipt.turnId } : {}) }));
  }

  private withModeChange<T>(route: Runtime, work: () => Promise<T>): Promise<T> {
    const pending = (route.modeChanges ?? Promise.resolve()).then(work);
    route.modeChanges = pending.then(() => {}, () => {});
    return pending;
  }

  private async saveMode(route: Runtime, mode: CloudPermissionMode, dismissPlan = false): Promise<SessionNotification | undefined> {
    const dismissed = await this.store.setPermissionMode(route.chatId, mode, cloudModeId(route.agentId, mode),
      () => this.assertCurrent(route), dismissPlan);
    route.permissionMode = mode;
    return dismissed;
  }

  private cancelForInput(route: Runtime, reason: string): void {
    if (route.closed || route.cancelling) return;
    // Publish the Stop fence before releasing callbacks: a completed native
    // question must not admit a queued HTTP successor in the same microtask.
    if (reason === INPUT_TIMEOUT) { route.idleInputStop = true; route.blockedInputTools = route.interactions?.toolIds; }
    route.cancelling = this.cancel(route, reason);
    const pending = route.cancelling;
    void pending.finally(() => { if (route.cancelling === pending) route.cancelling = undefined; }).catch(() => {});
  }

  private waitingForInput(route: Runtime): boolean { return !!route.interactions?.blocking || !!route.idleInputStop && !!route.active; }
  private hasIndependentWork(route: Runtime): boolean {
    if (route.driver?.backgroundWork || route.background?.tasks.length) return true;
    const blocked = new Set([...(route.interactions?.toolIds ?? []), ...(route.blockedInputTools ?? [])]);
    const tools = route.tools ?? new Map();
    // Ancestor agent tools wait for their child too. Sibling tools and native
    // background tasks continue to count as activity.
    for (let changed = true; changed;) {
      changed = false;
      for (const [id, tool] of tools) if ((blocked.has(id) || !!tool.nativeId && blocked.has(tool.nativeId)) && tool.parentId && !blocked.has(tool.parentId)) {
        blocked.add(tool.parentId); changed = true;
      }
    }
    return [...tools].some(([id, tool]) => tool.active && !blocked.has(id) && (!tool.nativeId || !blocked.has(tool.nativeId)));
  }

  private hasBackground(route: Runtime): boolean {
    return !!route.driver?.backgroundWork || !!route.background && (route.background.tasks.length > 0 || (!!route.background.activity && route.background.activity.state !== "idle"));
  }

  private hasBackgroundOrPending(route: Runtime): boolean {
    return this.hasBackground(route) || route.driver?.backgroundWorkPending === true;
  }

  private canReuseTurnContext(route: Runtime, entry?: InboxEntry): boolean {
    const context = route.context;
    if (!this.acting || !context || context.ended || !this.contexts?.live(context.id) || !route.driver || route.driver.closed || route.driver.promptRequiresRestart ||
        route.workflowRunning || route.background?.activity && route.background.activity.state !== "idle") return false;
    return !entry || !!entry.outbox && !entry.planReview && entry.senderUserId === context.lease.userId &&
      entry.outbox.model === route.model && entry.outbox.effort === route.effort &&
      (entry.speed === undefined ? !!route.login && !route.deferredConfig : entry.speed === context.speed && (route.active === entry || matchesSpeed(route, entry))) &&
      (entry.outbox.permissionMode === undefined || entry.outbox.permissionMode === (route.permissionMode ?? "bypass"));
  }

  private backgroundBlocksPrompt(route: Runtime, entry?: InboxEntry): boolean {
    if (this.acting || route.context) return this.hasBackgroundOrPending(route) && !this.canReuseTurnContext(route, entry);
    if (route.workflowRunning) return true;
    const background = route.background;
    return !!background && (
      (!!background.activity && background.activity.state !== "idle") ||
      (background.tasks.length > 0 && (
        route.driver?.promptRequiresRestart === true ||
        (!!entry?.outbox && (
          entry.outbox.model !== route.model || entry.outbox.effort !== route.effort || !matchesSpeed(route, entry) ||
          (entry.outbox.permissionMode !== undefined && entry.outbox.permissionMode !== (route.permissionMode ?? "bypass"))
        ))
      ))
    );
  }
  // Stop interrupts immediately. Snapshots already received can still be queued
  // behind earlier writes, so drain those as well before acknowledging the stop.
  private async drainOutput(route: Runtime): Promise<void> {
    await route.events;
    await route.commandOutput?.flush();
  }
  private update(route: Runtime, notification: SessionNotification): Promise<void> {
    if (route.agentId !== "codex") return this.broadcastUpdate(route, notification);
    route.commandOutput ??= new CommandOutput(event => this.broadcastUpdate(route, event), work => {
      route.events = route.events.then(async () => {
        if (this.chats.get(route.chatId) === route) await work();
      }).catch(() => { if (!route.closed) this.cancelForInput(route, INPUT_CANCELLED); });
    });
    return route.commandOutput.update(notification);
  }
  private broadcastUpdate(route: Runtime, notification: SessionNotification): Promise<void> {
    return this.broadcast(createMessage({ type: "AGENT_SESSION_UPDATE", source: "engine", agentId: route.agentId, executionId: route.id, chatId: route.chatId,
      notification: boundToolNotification(notification) }));
  }
  private async publishRecordedTurn(route: Runtime, prompt: AgentTextMessage | undefined): Promise<void> {
    if (!prompt) return;
    await this.update(route, { sessionId: route.id, update: { sessionUpdate: "user_message_recorded", message: prompt } });
    // The file watcher can fire before this record is ready. Every device,
    // including one without the chat open, needs the completed history now.
    await this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["workspaces"], workspaceIds: [this.scope.workspace.id] }));
  }

  private hasOtherWorkspaceWriter(route: Runtime): boolean {
    return [...this.chats.values()].some(other =>
      other !== route && !other.closed && (!!other.active || this.hasBackground(other) || other.workflowRunning));
  }

  private turnState(route: Runtime, entry: InboxEntry, state: "running" | "completed" | "failed" | "cancelled", stopReason?: PromptResponse["stopReason"]): Promise<void> {
    const actingUserId = state === "running" && this.acting ? route.context?.lease.userId : undefined;
    return this.update(route, { sessionId: route.id, update: { sessionUpdate: "turn_state", turnId: entry.userMessageId, state, startedAt: entry.startedAt,
      ...(stopReason ? { stopReason } : {}), ...(actingUserId ? { actingUserId } : {}) } });
  }
}

/** A context-size selection: the provider's own short value, validated by
 *  the driver against the model's advertised values. */
/** A valid non-Default style; Default sends nothing so the user's own Claude config applies, as on Local. */
function claudeOutputStyle(env: Readonly<Record<string, string>> | undefined): ClaudeOutputStyle | undefined {
  const style = env?.[CLAUDE_OUTPUT_STYLE_ENV_VAR];
  return isClaudeOutputStyle(style) && style !== DEFAULT_CLAUDE_OUTPUT_STYLE ? style : undefined;
}

function modelContext(env: Readonly<Record<string, string>> | undefined): string | undefined {
  const value = env?.ZEROS_MODEL_CONTEXT?.trim();
  return value && value.length <= 64 && !/\s/.test(value) ? value : undefined;
}

/** The review effort and Fast travel only with a review model. */
function reviewOptions(behavior: { review?: string; review_effort?: string; review_fast?: boolean } | undefined) {
  if (!behavior?.review) return {};
  return { ...(behavior.review_effort ? { reviewEffort: behavior.review_effort } : {}), ...(behavior.review_fast ? { reviewFast: true } : {}) };
}
