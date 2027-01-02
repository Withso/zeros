// Agent session type definitions and pure utilities: `applyUpdate()` (the pure
// SessionNotification → message folder) and `BLANK_USAGE`. The lifecycle lives
// in sessions-store.ts, sessions-provider.tsx and sessions-hooks.ts.

import type {
  AvailableCommand,
  AgentGoal,
  AgentSessionConfigOption,
  BackgroundTask,
  ContentBlock,
  ContextUsageCategory,
  InitializeResponse,
  NewSessionResponse,
  QuestionRequest,
  QuestionResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionMode,
  StopReason,
  WorkflowProgress,
} from "../../platform/bridge/agent-events";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { CloudTranscriptCachePresentation } from "../../state/local-transcript-cache";
import type {
  ProviderBinding,
  ProviderMetadata,
} from "@zeros/protocol/identities";
import type {
  ExecutionBoundaryPortsSnapshot,
  ExecutionBoundaryStatus,
} from "@zeros/protocol/containment";

// The agent message model + the pure SessionNotification→message folder moved to
// @zeros/protocol so the engine can run the same coalescer it does. Re-
// exported here so every existing `use-agent-session` import site is unchanged;
// imported below for this module's own session-state types.
export * from "@zeros/protocol/agent-messages";
import type {
  AgentMessage,
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "@zeros/protocol/agent-messages";
import type { QueuePauseReason } from "./send-queue";
import type { LeadingPrompt } from "./transcript-leading-prompt";

export interface PendingPermission {
  permissionId: string;
  agentId: string;
  request: RequestPermissionRequest;
}

export interface PendingQuestion {
  questionId: string;
  agentId: string;
  request: QuestionRequest;
}

export type SessionStatus =
  | "idle" // no agent bound yet
  | "warming" // agent initialize / newSession in flight, within budget
  | "ready" // session created, no prompt running
  | "streaming" // prompt turn in progress
  | "reconnecting" // transient loss; engine's respawn pool is reviving
  | "auth-required" // agent needs sign-in before we can connect
  | "failed"; // terminal error; user action needed

/** Token accounting accumulated from agent session notifications + turn
 *  completion. `size`/`used` come from `usage_update` notifications
 *  (context window view); `inputTokens`/`outputTokens` come from the
 *  PromptResponse.usage at turn end. */
export interface AgentUsage {
  /** Provider-reported context window, independent of turn billing. */
  size: number;
  /** Current context occupancy. May exceed size; only the ring is clamped. */
  used: number;
  /** Lifetime input tokens sent to the agent this session. */
  inputTokens: number;
  /** Lifetime output tokens emitted by the agent this session. */
  outputTokens: number;
  /** Cached token counts reported by the agent, when available. */
  cachedReadTokens: number;
  cachedWriteTokens: number;
  /** Tokens spent on reasoning / thought traces, when reported. */
  thoughtTokens: number;
  /** Cost in USD for the most recent turn, when the adapter reports
   *  it (Claude `result.total_cost_usd`). The UI surfaces this
   *  alongside the token count so users on metered plans see the
   *  per-turn dollar impact directly. */
  costUsd?: number;
  /** Per-category context breakdown for the gauge popover.
   *  Claude only (getContextUsage); absent for Codex → Used/Free rows. */
  categories?: ContextUsageCategory[];
  /** Provider's automatic compaction point, when below `size` (Claude). */
  autoCompactAt?: number;
}

export interface AgentSessionState {
  /** Cloud HTTP receipts, kept outside native reducers until the worker records the user row. */
  cloudOutbox?: import("./cloud-prompt-presentation").CloudPromptView;
  /** Exact-turn UI endings; cancellation/receipt ownership remains separate. */
  cloudTurnPresentations?: Record<string, import("./cloud-turn-presentation").CloudTurnPresentation>;
  /** The newest cloud message the worker reported running, which may precede its receipt saying so. */
  cloudBegunTurnId?: string;
  /** Renderer-owned cloud FIFO readiness; Local sessions never set it. */
  cloudSendWait?: { state: "waiting" | "failed"; phase?: "sending" | "starting-workspace"; message?: string; turnId?: string; startedAt?: number };
  /** Native dispatch is pending; only an exact accepted turn starts its clock. */
  cloudPromptPending?: boolean;
  /** Explicit cloud Stop remains owned until the exact command has a terminal
   * receipt. Transport loss and a paused queue acknowledgement cannot clear it. */
  cloudStop?: { operationId: string; turnId: string | null; state: "pending" | "unconfirmed" | "failed"; requestedAt?: number; preparing?: boolean };
  /** Stop preserves follow-ups until the next explicit send resumes FIFO. */
  queuePaused?: boolean;
  /** Why the queue paused; cleared with queuePaused on resume. */
  queuePauseReason?: QueuePauseReason;
  /** The provider resumed into an empty conversation; carry visible context on
   * the next actual send, and retain the marker across failed authentication. */
  needsConversationReplay?: boolean;
  agentId: string | null;
  agentName: string | null;
  /** Immutable engine execution actor. Recovery must recreate Design sessions
   * with the same scoped document instead of silently widening them to Code. */
  agentRole: "code" | "design";
  designDocumentId: string | null;
  /** Canonical Zeros-owned ephemeral route. */
  executionId: string | null;
  /** @deprecated Compatibility alias for executionId. */
  sessionId: string | null;
  /** Durable provider resume identity; persisted on ChatThread, never used as
   * the live routing/cache key. */
  providerBinding: ProviderBinding | null;
  providerMetadata: ProviderMetadata | null;
  /** Engine-authoritative, redacted preflight/admission health. */
  boundary: ExecutionBoundaryStatus | null;
  /** Exact live listener state for this execution. Never persisted across an
   * execution replacement. */
  boundaryPorts: ExecutionBoundaryPortsSnapshot | null;
  /** The chat's folder, captured on the first ensureSession and restored on
   *  rebuilds, so a silent-retry rebuild lands in the same folder instead of
   *  failing with "chat has no project folder bound". */
  cwd: string | null;
  initialize: InitializeResponse | null;
  session: NewSessionResponse | null;
  status: SessionStatus;
  /** Whether this chat's heavyweight transcript window is currently held in
   *  renderer memory. The bounded retained-view deck keeps recent chats
   *  `resident`; older chats become `cold` while their lightweight live
   *  session shell (routing, turn state, gates and background work) remains.
   *  `loading` is an explicit cold-read state so an empty array can never be
   *  mistaken for a genuinely new chat while SQLite is being rehydrated. */
  transcriptState: "resident" | "cold" | "loading";
  /** A rejected history read, separate from provider/session failure. Only
   * used for recovery presentation; never persisted or execution authority. */
  transcriptReadError?: string | null;
  transcriptRetryAt?: number;
  /** A cached window may paint while authoritative hydration is
   * pending. It never grants admission, completes a turn or drains a queue.
   * `empty`: a Local chat known to be empty paints its empty state. */
  transcriptPresentation: { source: "cache"; empty?: true; cloudCache?: CloudTranscriptCachePresentation } | null;
  /** Renderer-only provenance for mirror catch-up; never execution authority. */
  transcriptSource?: "worker" | "control-plane";
  transcriptHistoryState?: import("@zeros/protocol/cloud-v2-relay").CloudV2HistoryState;
  /** A reset notification needs a fresh window before old rows can authorize actions. */
  transcriptReplacementPending?: boolean;
  /** Original content signatures for shortened provisional worker rows. */
  transcriptContentSignatures?: Record<string, string>;
  /** A durable transcript update arrived while the payload was cold/loading.
   *  Raw streaming deltas are deliberately not folded into an empty array;
   *  reopening performs an exact SQLite window read instead. */
  transcriptDirty: boolean;
  /** Durable-history hint retained after the message array is evicted. Used by
   *  close/discard and empty-state UI without keeping message objects alive. */
  hasTranscript: boolean;
  messages: AgentMessage[];
  /** Local only: the opening user prompt of the turn `messages[0]` belongs
   *  to, when the resident window begins inside that turn (one turn can be
   *  longer than the window). Presentation only — never a paging cursor or
   *  an edit baseline. See transcript-leading-prompt.ts. */
  leadingPrompt?: LeadingPrompt | null;
  /** True while the user has paged older history into memory (scroll-up
   *  auto-load). Suspends the live-append MAX_MESSAGES_PER_CHAT trim so a
   *  streaming event can't yank loaded history out from under the reader;
   *  cleared (and the trim re-applied) when they return to the bottom. */
  historyExpanded?: boolean;
  pendingPermission: PendingPermission | null;
  /** Concurrent provider/helper gates in arrival order. The UI deliberately
   * still renders ONE existing PermissionCard: `pendingPermission` is the head
   * mirror, and settling it advances to the next queue item. */
  pendingPermissions: PendingPermission[];
  /** Blocking user-input questions awaiting an answer, in arrival order. Only
   *  the head ([0]) renders; the rest surface one-by-one as it's answered. A
   *  queue (not a single slot) so a second question can't clobber the first. */
  pendingQuestions: PendingQuestion[];
  stderrLog: string[];
  /** Legacy free-form error message. Populated for `failed` state only —
   *  kept for backwards-compat with log viewers. Structured classification
   *  lives in `failure` and is the source of truth for UI routing. */
  error: string | null;
  /** Structured classification of the last failure. Drives the composer
   *  state chip, banner, and Sign-in button deterministically. Null
   *  whenever the session is warming/ready/streaming. */
  failure: import("../../platform/bridge/failure").AgentFailure | null;
  lastStopReason: StopReason | null;
  /** The engine said that the last turn failed. A turn that this window didn't send tells it in no other way. */
  turnFailed?: boolean;
  agentStarted?: boolean;
  reportsToAgent?: boolean;
  /** Only the result survives a background update to an evicted transcript. */
  coldTurnOutcome?: { turnId: string; executionId: string; outcome: "failed" | "recovered" };
  /** Latest foreground turn for this exact execution. Retained after it settles
   * so a delayed older receipt cannot settle or clear the successor's state.
   * This is live renderer identity, never a persisted history authority. */
  foregroundTurnId: string | null;
  /** Engine-owned active-turn start. Restored by loadSession after a renderer
   * reload so an empty live tail does not restart its elapsed clock at 0s. */
  activeTurnStartedAt: number | null;
  /** Team sharing: the person the running cloud turn acts as (its worker names it); null otherwise. */
  actingUserId?: string | null;
  /** Modes advertised by the agent at session creation, if any. */
  availableModes: SessionMode[];
  configOptions?: AgentSessionConfigOption[];
  configRevision?: number;
  pendingConfigOption?: string;
  rejectedConfigOption?: string;
  followUpPolicy?: "queue" | "steer";
  /** Currently active mode id (echoed back by session/set_mode and
   *  current_mode_update notifications). */
  currentModeId: string | null;
  /** Token accounting for the context pill + usage popover. */
  usage: AgentUsage;
  /** Slash-command palette advertised by the agent via
   *  `available_commands_update`. Used by the composer "/" picker. */
  availableCommands: AvailableCommand[];
  /** Subagent (custom-agent) catalog discovered on first prompt.
   *  Used by the composer subagent pill so users can delegate the
   *  turn to a specific child agent (e.g. Claude Task). */
  availableSubagents: import("../../platform/bridge/agent-events").AvailableSubagent[];
  /** Active background work owned by this exact session. Engine snapshots
   * replace the set; completed tasks move into persisted tool-call history. */
  backgroundTasks: BackgroundTask[];
  backgroundActivity: import("@zeros/protocol/agent-events").BackgroundTasksUpdate["activity"];
  /** Codex terminals that left the live snapshot, newest first and bounded.
   * In-memory only: Codex keeps their output only while the engine runs. */
  endedCodexTerminals?: readonly import("./codex-terminal-history").EndedCodexTerminal[];
  /** Foreground multi-agent workflows owned by this exact session. Full
   * engine snapshots replace this ephemeral list; narrator lines live in the
   * ordinary tool-call transcript instead. */
  workflows: WorkflowProgress[];
  /** Harness-native goal projected into Zeros session state. */
  goal: AgentGoal | null;
  /** Live engine-only safety actions keyed by their durable audit row. Opaque
   * ids are never written into the transcript. */
  safetyReviewRetries: Record<string, string>;
  /** Parent session is parked and waiting for the active task set to wake it. */
  waitingForBackgroundTasks: boolean;
  /** Original request start while parked. Session-owned so waiting/resuming
   * and retained-view remounts cannot restart the visible timer. */
  backgroundTasksWaitingSince: number | null;
  /** Settings-drift guard: JSON of the chat-derived env (model, effort, fast,
   *  dirs) this session was created with or last live-applied. sendPrompt compares
   *  it with the chat's current env before every prompt and respawns on mismatch,
   *  so a model picked while the session warmed (when live setModel/updateConfig
   *  no-op) never runs a turn on the stale model. Undefined = unknown legacy slot,
   *  which reconcile skips. */
  appliedChatEnvKey?: string;
  /** Local revisions avoid comparing renderer and remote-engine wall clocks. */
  modelSelectionRevision?: number;
  modelSelectionRevisionAtRequest?: number;
}

export interface StartSessionOptions {
  /** Display name to show in the chat header while the session is live. */
  agentName?: string;
  /** Env passed to the agent subprocess at spawn time (e.g. ANTHROPIC_API_KEY).
   *  When provided (e.g. from the AuthModal first-time setup), these wins
   *  over the Settings → Providers preset; otherwise the hook derives env
   *  from `provider-prefs.ts` for this agent. */
  env?: Record<string, string>;
  /** Optional CLI binary path override (Settings → Providers → Advanced).
   *  When omitted, the hook reads the saved preference for `agentId`. */
  cliBinary?: string;
}

export interface AgentSessionControls {
  /** Fetch the registry. Force=true refetches from CDN. */
  listAgents(force?: boolean): Promise<BridgeRegistryAgent[]>;
  /** Spawn the agent (if needed) and return its initialize response so the
   *  auth screen can render the advertised auth methods. Lets the UI honour
   *  whatever the agent tells us without hardcoding per-vendor methods. */
  initAgent(agentId: string): Promise<InitializeResponse>;
  refreshModelCatalog?(): void;
  /** Create a new session with the given agent id. */
  startSession(agentId: string, options?: StartSessionOptions): Promise<void>;
  /** Send a user prompt. Enqueues a user message immediately.
   *  `displayText` is what the UI shows (may contain @tokens); `text` is
   *  what goes over the wire (with mentions expanded). When omitted,
   *  `text` is used for both. Optional `attachments` are protocol ContentBlocks
   *  (e.g. images) appended to the prompt after the text block.
   *  Optional `bubbleAttachments` carry the chip-row metadata that
   *  the user-bubble renderer paints above the message text. */
  sendPrompt(
    text: string,
    displayText?: string,
    attachments?: ContentBlock[],
    bubbleAttachments?: AgentTextMessageAttachment[],
    /** Ordered composer content (text + inline pills) for the sent bubble. */
    segments?: MessageContentSegment[],
    /** Called once the session provider owns this pending submission. */
    onAccepted?: (sequence?: string) => void,
    cloudQueue?: import("./sessions-context").CloudQueuedPrompt,
    wakeIntent?: import("../../state/cloud-workspace-wake").CloudWorkspaceWakeIntent,
    followUpBehavior?: import("../settings/follow-up-behavior").FollowUpBehavior,
    /** Durable cloud journal committed and its bubble published; not HTTPS acceptance. */
    onCommitted?: () => void,
    admitEdit?: () => Promise<string>,
  ): Promise<void>;
  /** Cancel the in-flight prompt (if any). */
  cancel(): Promise<void>;
  /** Stop one background task without cancelling the foreground turn. */
  stopBackgroundTask(taskId: string): Promise<void>;
  /** Exchange one redacted live-port id for an ephemeral browser admission.
   * The caller must keep `admissionUrl` out of persisted state. */
  openBoundaryPort?(
    portId: string,
  ): Promise<{ url: string; admissionUrl: string; expiresAt: number }>;
  /** Resolve a pending permission request: the one named, if it still waits, else the first. */
  respondToPermission(response: RequestPermissionResponse, onAccepted?: () => void, permissionId?: string): void;
  /** Answer the head pending question (queue front), or nothing when that is no longer the one named. */
  respondToQuestion(response: QuestionResponse, questionId?: string): void;
  /** Change the agent session mode (calls `session/set_mode`). */
  setMode?(modeId: string): Promise<void>;
  /** Change the model of the live session without rebuilding it
   *  (fire-and-forget; Claude SDK → query.setModel). */
  setModel?(model: string): void;
  /** Run a real context compaction on the live session through
   *  Codex thread/compact/start; fire-and-forget, progress streams back
   *  as the two-state compaction row). */
  compactContext?(): void;
  /** Apply a config change (effort / fast / ultracode / additionalDirectories /
   *  allow-deny / maxTurns) to the live session without rebuilding it
   *  (fire-and-forget; carries the full composer env). */
  updateConfig?(): void;
  setConfigOption?(configId: string, value: string | boolean): Promise<void>;
  setGoal?(update: {
    objective?: string;
    status?: AgentGoal["status"];
    tokenBudget?: number | null;
  }): Promise<AgentGoal>;
  clearGoal?(): Promise<void>;
  retrySafetyReview?(retryId: string): Promise<void>;
  /** Remove a still-pending QUEUED send (by its placeholder message id)
   *  before it flushes — the user changed their mind. */
  removeQueued?(messageId: string): boolean;
  /** Move a waiting QUEUED send before `beforeId` (null = last). */
  reorderQueued?(messageId: string, beforeId: string | null): boolean;
  takeBackQueued?(messageId: string, edit: boolean): void;
  getQueuedDraft?(messageId: string): import("./sessions-context").CloudQueuedDraft | undefined;
  /** Replace a still-pending QUEUED send's full payload in place (by its
   *  placeholder message id) before it flushes. The payload rides the same
   *  send pipeline as a fresh prompt (wire text, display text, attachments,
   *  bubble segments). */
  editQueued?(
    messageId: string,
    payload: import("./sessions-context").QueuedEditPayload,
  ): boolean;
  /** "Send now" for a queued message: steers it into the RUNNING turn
   *  (adapters advertising `agentCapabilities.steering`) or flushes it
   *  immediately when the chat is idle. Resolves false when refused —
   *  the message stays queued. */
  steerQueued?(messageId: string, prepareAttachments?: (payload: import("./refresh-prompt-attachments").PromptAttachments) => Promise<import("./refresh-prompt-attachments").PromptAttachments>): Promise<boolean>;
  /** Keep the send queue when a turn fails while a queued message is open for
   *  editing on screen. */
  holdQueue?(): void;
  /** Undo holdQueue; drains the queue if the chat is idle+ready. */
  releaseQueue?(): void;
  /** Clear the session and return to idle. Does not kill the agent subprocess. */
  reset(): void;
}

export const BLANK_USAGE: AgentUsage = {
  size: 0,
  used: 0,
  inputTokens: 0,
  outputTokens: 0,
  cachedReadTokens: 0,
  cachedWriteTokens: 0,
  thoughtTokens: 0,
};
