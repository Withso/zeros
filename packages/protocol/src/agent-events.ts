// The native event vocabulary the engine and renderer share over the bridge:
// content blocks, tool calls, plan/mode/usage updates and the permission
// flow. The shapes mirror what the engine adapters (Claude, Codex, Cursor)
// already emit; there is no external protocol dependency.

import type {
  ExecutionId,
  ProviderBinding,
  ProviderMetadata,
} from "./identities";
import type {
  ExecutionBoundaryPortsSnapshot,
  ExecutionBoundaryStatus,
} from "./containment";
import type { AgentTextMessage } from "./agent-messages";

/** @deprecated Agent "session" on the Zeros wire is an execution route. */
export type SessionId = ExecutionId;
export type ToolCallId = string;
export type SessionModeId = string;
export type SessionModelId = string;

// The basic unit of content inside a message chunk or tool-call payload.

export type ContentBlock =
  | TextContent
  | ImageContent
  | AudioContent
  | ResourceLinkContent
  | EmbeddedResourceContent;

export interface TextContent {
  type: "text";
  text: string;
  annotations?: ContentAnnotations;
}

export interface ImageContent {
  type: "image";
  data: string; // base64
  mimeType: string;
  uri?: string;
  annotations?: ContentAnnotations;
}

export interface AudioContent {
  type: "audio";
  data: string;
  mimeType: string;
  annotations?: ContentAnnotations;
}

export interface ResourceLinkContent {
  type: "resource_link";
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
  size?: number;
  title?: string;
  annotations?: ContentAnnotations;
}

export interface EmbeddedResourceContent {
  type: "resource";
  resource: TextResourceContents | BlobResourceContents;
  annotations?: ContentAnnotations;
}

export interface TextResourceContents {
  uri: string;
  text: string;
  mimeType?: string;
}

export interface BlobResourceContents {
  uri: string;
  blob: string;
  mimeType?: string;
}

export interface ContentAnnotations {
  audience?: Array<"user" | "assistant">;
  lastModified?: string;
  priority?: number;
}

/** Canonical tool category. Adapters set this so the renderer can
 *  pick the right card without guessing from `title`.
 *
 *  `web_search`, `mcp`, `subagent`, and `question` let the
 *  registry's `toolByKind` dispatch covers Plan / Question / MCP /
 *  Subagent without falling back to the title-based matchers. */
export type ToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "list"
  | "web_search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "subagent"
  // A Cursor `task` (subagent delegation) rendered as a RAW task card — its
  // Input/Output JSON plus the child's tool calls streamed live — distinct from
  // the Claude-style `subagent` SubagentCard. Cursor and Claude both name the
  // arg `subagent_type`, so the (translator-set) kind is the only reliable
  // discriminator between the two renderings.
  | "task"
  | "mcp"
  | "question"
  // Claude's Skill tool (slash-command execution) and ToolSearch (loading a
  // deferred tool's schema before calling it). Both are routine harness
  // mechanics — without their own kinds they render as "other" with raw
  // JSON, which reads as a failure to users.
  | "skill"
  | "tool_search"
  // Claude's durable task-list tools. These describe planned work and status;
  // they are distinct from provider-native background execution.
  | "task_create"
  | "task_update"
  // A Claude command, watcher, helper, workflow, or wake-up that continued
  // outside the foreground turn. Active instances live in the
  // session-level BackgroundTask snapshot below; this kind is the durable,
  // settled transcript record.
  | "background_task"
  // Context compaction — a first-class two-state row ("Compacting.."
  // → "Context compacted · Done"). Codex streams it from the
  // contextCompaction item lifecycle; Claude emits a settled row from
  // compact_boundary.
  | "compaction"
  // The turn continued on a fallback model (primary overloaded /
  // unavailable / refused). A durable, expandable transcript record — the
  // "Model switched · FALLBACK" card — dropped inline wherever the swap
  // happened, since a fallback can fire mid-turn.
  | "model_switch"
  // The per-turn budget cap ended the turn cleanly. Renders as the
  // "Turn stopped · BUDGET" card right above the footer; it replaces a footer
  // status pill (the card already names the ending).
  | "budget_stop"
  // Zeros-authored record of a user-applied agent/model switch: one static
  // "Switched to <model>" row that stays visible wherever it lands.
  | "harness_switch"
  | "other";

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

/** Optional fields use `T | null | undefined` rather than `T | undefined`
 *  because the wire format carries `null` for cleared values (e.g. a
 *  tool-call update that resets `title` to nothing). Renderers/consumers
 *  treat both as absent. */
export interface ToolCall {
  childSessionId?: string;
  toolCallId: ToolCallId;
  display?: "quiet";
  /** The vendor's own id for this call (Claude `toolu_…` tool_use id, Codex
   *  itemId). Translators mint their own `toolCallId` uuids, but blocking
   *  interaction requests (QuestionRequest / permission toolCall) carry the
   *  NATIVE id — this field is how the renderer correlates a request back to
   *  its timeline row (the question card's AWAITING/ANSWERED/SKIPPED states).
   *  Absent when the vendor id IS the toolCallId or none exists. */
  nativeToolCallId?: string | null;
  title: string;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Optional grouping key. Tool calls sharing a mergeKey collapse
   *  in the renderer — the most recent renders normally, predecessors
   *  surface as "+N more changes" history under it. Currently used
   *  for `edit:<path>` so multiple Edit/Write calls to the same file
   *  collapse into one card per file. */
  mergeKey?: string | null;
  /** Set by adapters when this tool was invoked from
   *  inside a subagent context (Claude Task/Agent). The renderer renders
   *  these inside the parent SubagentCard's nested transcript instead of
   *  at the top level. */
  parentToolId?: string | null;
  /** Original event time (epoch ms). Set by transcript REPLAY so the
   *  renderer's durations/relative-times reflect when the turn actually
   *  ran, not when it was replayed. Live turns omit it and the reducer
   *  stamps Date.now(). */
  at?: number | null;
}

export interface ToolCallUpdate {
  childSessionId?: string;
  toolCallId: ToolCallId;
  display?: "quiet";
  /** Late artifacts enrich an existing result without replacing its content.
   * Additive: older peers ignore these links and retain their captured output. */
  resourceLinks?: ResourceLinkContent[];
  /** A native id can arrive after a completed callback created the local row. */
  nativeToolCallId?: string | null;
  title?: string | null;
  kind?: ToolKind | null;
  status?: ToolCallStatus | null;
  content?: ToolCallContent[] | null;
  locations?: ToolCallLocation[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  mergeKey?: string | null;
  /** Original completion time (epoch ms), set by transcript replay — see
   *  ToolCall.at. Omitted on live turns (reducer stamps Date.now()). */
  at?: number | null;
}

export interface ToolCallLocation {
  path: string;
  line?: number;
}

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText?: string; newText: string }
  | { type: "terminal"; terminalId: string };

export interface SessionConfigChoice {
  value: string;
  name: string;
  description?: string;
  group?: string;
}

export type AgentSessionConfigOption = {
  id: string;
  name: string;
  description?: string;
  category?: string;
} & (
  | { type: "select"; currentValue: string; options: SessionConfigChoice[] }
  | { type: "boolean"; currentValue: boolean }
);

export interface SessionMode {
  id: SessionModeId;
  name: string;
  description?: string;
}

export interface SessionModeState {
  currentModeId: SessionModeId;
  availableModes: SessionMode[];
}

export interface ModelInfo {
  modelId: SessionModelId;
  name: string;
  description?: string;
}

export interface SessionModelState {
  currentModelId: SessionModelId;
  availableModels: ModelInfo[];
}

/** A model an adapter advertises to the renderer under `InitializeResponse.
 *  _meta.models`. This does NOT replace the curated `catalogs/models-v1.json`:
 *  the catalog drives WHICH models the picker shows AND WHAT THEY ARE CALLED,
 *  and these advertised models only OVERLAY per-model capabilities (effort
 *  ladder + fast + selectability) onto it — live for Claude/Codex/Cursor, a
 *  small constant for cold-start. `label` is advisory (see below).
 *  `effortLevels` are plain strings (the renderer's ChatEffort values) so this
 *  core type stays free of renderer types; the renderer validates/coerces them.
 *  Companion `_meta` keys: `modelEnvVar` (env var the chosen model is written
 *  to) and `modelsDynamic: true` (this adapter fills `models` asynchronously
 *  after a runtime boots — the gateway re-polls `initialize` until present). */
export interface AdvertisedModel {
  group?: string;
  value: string;
  /** The provider's own display name. ADVISORY: it does NOT name a curated
   *  row. Every provider brands the same wire id differently (the Claude CLI
   *  calls `claude-opus-5[1m]` "Opus (1M context)") and rebrands on CLI/account
   *  updates, so a curated model's name comes from `catalogs/models-v1.json`
   *  alone. This label only surfaces for a family with NO curated entries (an
   *  unmapped/3rd-party agent), and in `pnpm models:verify` output. */
  label: string;
  badge?: string;
  /** Provider copy. Fills in a curated row that has no `description`; never
   *  overwrites one the catalog defines. */
  description?: string;
  aliases?: string[];
  parameters?: AdvertisedModelParameter[];
  variants?: AdvertisedModelVariant[];
  /** False when a provider catalog advertises an account-level alias that the
   * active Zeros execution mode cannot actually send. Conditional curated
   * rows require explicit true. */
  selectable?: boolean;
  /** Ordered reasoning-effort ladder (low→high). An explicit empty array means
   *  the live runtime says this model has no effort knob. Omit only when the
   *  adapter has no capability answer and the renderer may use its fallback. */
  effortLevels?: string[];
  /** Whether this model supports Fast mode. Explicit
   *  false is authoritative; omit only when capability is unknown. */
  supportsFast?: boolean;
  supportsUltrafast?: boolean;
  runtimeAdvertised?: boolean;
}

export interface AdvertisedModelParameterValue {
  value: string;
  label?: string;
}

export interface AdvertisedModelParameter {
  id: string;
  label?: string;
  values: AdvertisedModelParameterValue[];
}

export interface AdvertisedModelVariant {
  label: string;
  description?: string;
  parameters: Array<{ id: string; value: string }>;
  isDefault?: boolean;
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string };
  /** Whether this entry is an agent slash command or a skill (a SKILL.md /
   *  agent skill surfaced via the `/` syntax). Drives the composer picker's
   *  All / Commands / Skills tabs and the "skill" badge. ABSENT ⇒ treated as
   *  a command (the conservative default for any source that predates this
   *  field). */
  kind?: "command" | "skill";
  /** Zeros runs this command itself because the agent doesn't offer it here.
   *  Never set on an entry that came from an agent, a project or a person. */
  runsIn?: "zeros";
}

// Curated built-in command tables + merge helpers. Re-exported here so the
// existing `@zeros/protocol/agent-events` + `../bridge/agent-events` import
// sites (engine and renderer) reach them with no new path wiring.
export {
  getBuiltinCommands,
  mergeCommands,
  composerCommandsFor,
  claudeAvailableCommands,
  claudeAvailableSubagents,
  slashCommandKind,
  zerosRunsCommand,
  bareInlineSlashCommand,
} from "./builtin-commands";
export type { SlashCommandKind } from "./builtin-commands";

/** Subagent entries surfaced by the custom-agent picker.
 *  Agents use markdown-frontmatter formats for custom agents
 *  (e.g. Claude `.claude/agents/*.md`). Discovery happens on
 *  first prompt; the renderer surfaces these as a composer pill so
 *  the user can delegate the turn to a specific subagent. */
export interface AvailableSubagent {
  /** Human / CLI-facing name (frontmatter `name` or basename). */
  name: string;
  /** One-line description (frontmatter `description` or first body
   *  line). Surfaces in the picker. */
  description: string;
  /** Optional restricted tool list. */
  tools?: string[];
  /** Optional preferred model id (per-subagent override). */
  model?: string;
}

export interface UsageCost {
  inputCostUsd?: number;
  outputCostUsd?: number;
  totalCostUsd?: number;
}

export interface UsageStats {
  size: number;
  used: number;
  cost?: UsageCost;
}

/** One task in the engine-authoritative set of background work owned by a
 * session. The set contains active tasks only. Providers can enrich fields as
 * lifecycle events arrive, but `taskId`, `name`, and `startedAt` are always
 * present so the renderer can key rows and tick elapsed time immediately. */
export interface BackgroundTask {
  /** Opaque task identity scoped by the owning agent session. It may map to a
   * provider-native process internally, but renderer clients never parse it. */
  taskId: string;
  /** Human-readable row label (description, command, condition, or reason). */
  name: string;
  /** Provider-native task category, intentionally open for forward compat. */
  taskType?: string;
  /** Omit for the existing provider defaults. False hides an unavailable action. */
  canStop?: boolean;
  canOpen?: boolean;
  /** Native agent role, when this background task runs a subagent. */
  subagentType?: string;
  /** Epoch milliseconds. Preserved across metadata refreshes. */
  startedAt: number;
  /** Epoch milliseconds of the latest provider observation. */
  updatedAt: number;
  /** Raw command when the provider exposes it. Shown only in expanded history. */
  command?: string;
  /** Latest progress summary. Not rendered in the compact live card. */
  summary?: string;
  /** Latest tool name (Claude progress heartbeat), retained for inspection. */
  lastToolName?: string;
  /** Exact epoch milliseconds for a provider-scheduled one-shot wake-up. */
  scheduledFor?: number;
}

/** Compact, provider-neutral progress for one phase of a foreground workflow.
 * The renderer deliberately receives counts only — never token/cost telemetry
 * or helper transcripts — so the hover surface stays a simple progress view. */
export interface WorkflowPhaseProgress {
  index: number;
  title: string;
  completed: number;
  total: number;
  status: "queued" | "running" | "completed" | "failed";
}

/** One foreground workflow owned by an exact agent session. These snapshots
 * are ephemeral session state; narration that belongs in history is emitted as
 * ordinary completed tool calls instead. */
export interface WorkflowProgress {
  taskId: string;
  name: string;
  status: "running" | "paused" | "completed" | "failed" | "killed";
  startedAt: number;
  updatedAt: number;
  phases: WorkflowPhaseProgress[];
}

/** Provider-neutral projection of harness-owned local memory settings.
 * Settings are global to one provider installation, not one chat. */
export interface AgentMemorySettings {
  providerId: string;
  localMemoriesEnabled: boolean;
  /** Some harnesses distinguish memory generation from memory use. */
  toolAssistedGenerationEnabled?: boolean;
  canReset: boolean;
}

/** One provider configuration layer projected onto a safe Zeros-owned
 * diagnostic. `loaded` means the harness loader was enabled for that layer;
 * it is not a claim that a particular file existed or contributed keys.
 * Native paths, values, commands, and credentials never cross this boundary. */
export interface AgentConfigurationSource {
  id: string;
  label: string;
  status: "loaded" | "suppressed" | "unavailable" | "injected";
  /** Short engine-authored explanation. Never provider config content. */
  reason?: string;
}

/** Read-only configuration provenance for one provider/workspace context. */
export interface AgentConfigurationProvenance {
  providerId: string;
  sources: AgentConfigurationSource[];
  protectedTerritory: boolean;
}

/** A normalized provider usage-limit window. Percent is clamped to 0..100;
 * `resetsAt` is epoch milliseconds regardless of the native protocol unit. */
export interface AgentQuotaWindow {
  usedPercent: number;
  resetsAt?: number;
  windowDurationMinutes?: number;
}

/** Read-only account quota projection. Per-turn token/cost usage continues to
 * use PromptResponse/usage_update and is deliberately not duplicated here. */
export interface AgentProviderQuota {
  providerId: string;
  /** Local Settings can consume a live snapshot once its subscription owner is confirmed. */
  settingsUsageOwner?: { method: "account" | "cli"; accountId?: string; identity: string };
  /** Provider-confirmed permission for ordinary included usage. Null is
   * unknown, never evidence of recovery. Older peers may omit this field. */
  ordinaryUsageAllowed?: boolean | null;
  /** Normal model behind a quota alias; informational, not model selection. */
  normalModelSlug?: string | null;
  primary?: AgentQuotaWindow;
  secondary?: AgentQuotaWindow;
  credits?: {
    available: boolean;
    unlimited?: boolean;
    /** Provider-formatted balance; retained as text to avoid money rounding. */
    balance?: string;
  };
  plan?: string;
  fetchedAt: number;
}

export type AgentGoalStatus =
  | "active"
  | "paused"
  | "blocked"
  | "usageLimited"
  | "budgetLimited"
  | "complete";

/** Zeros-owned view of a harness-native goal. */
export interface AgentGoal {
  objective: string;
  status: AgentGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

// Adapters emit these over the bridge as the chat unfolds; each variant carries
// enough to drive its renderer.

export type SessionUpdate =
  | UserMessageChunkUpdate
  | AgentMessageChunkUpdate
  | AgentThoughtChunkUpdate
  | ToolCallStartUpdate
  | ToolCallChangeUpdate
  | MessageParentUpdate
  | MessageRetractionUpdate
  | ToolResultRetractionUpdate
  | ModelFallbackUpdate
  | WakeupNoticeUpdate
  | CurrentModelUpdate
  | AvailableCommandsUpdate
  | AvailableSubagentsUpdate
  | BackgroundTasksUpdate
  | WorkflowProgressUpdate
  | CurrentModeUpdate
  | { sessionUpdate: "session_config_options_update"; configOptions: AgentSessionConfigOption[]; configRevision?: number }
  | CurrentEffortUpdate
  | ModeSwitchUpdate
  | ErrorNoticeUpdate
  | UsageUpdateNotification
  | TurnUsageUpdate
  | SessionInfoUpdateNotification
  | ProviderBindingUpdateNotification
  | ProviderBindingDetachedNotification
  | GoalUpdate
  | SafetyReviewRetryAvailabilityUpdate
  | TurnStateUpdateNotification
  | UserMessageRecordedUpdate;

/** notify-user-v1: the agent asked for the person (NotifyUser). Live only, on
 * AGENT_SESSION_UPDATE: apps mark the chat unread and may raise an OS
 * notification; the transcript already holds the tool call. Older apps ignore
 * an unknown update. Deliberately outside SessionUpdate: no adapter emits it,
 * and every reducer and switch over SessionUpdate stays unchanged. */
export interface AttentionUpdate {
  sessionUpdate: "attention";
  notificationId: string;
  turnId?: string;
  kind: "review" | "blocked";
  title: string;
  message: string;
}
export function isAttentionUpdate(update: unknown): update is AttentionUpdate {
  const value = update as Partial<AttentionUpdate> | null;
  return !!value && value.sessionUpdate === "attention" && typeof value.notificationId === "string" && /^[0-9a-f-]{36}$/i.test(value.notificationId)
    && (value.kind === "review" || value.kind === "blocked") && typeof value.title === "string" && value.title.length > 0 && value.title.length <= 80
    && typeof value.message === "string" && value.message.length <= 280
    && (value.turnId === undefined || typeof value.turnId === "string" && value.turnId.length >= 1 && value.turnId.length <= 256 && !/[\u0000-\u001f]/.test(value.turnId));
}

/** Engine-only: a complete user message the engine recorded on its own — an
 * agent's message or a note the Zeros Local CLI delivered — so every open
 * view shows it live, mid-turn included. Renderers insert it by `id`
 * (replacing an existing row) and never coalesce it into a neighbour. */
export interface UserMessageRecordedUpdate {
  sessionUpdate: "user_message_recorded";
  message: AgentTextMessage;
}

/** Full replacement snapshot for the goal attached to this exact session. */
export interface GoalUpdate {
  sessionUpdate: "goal_update";
  goal: AgentGoal | null;
}

/** Ephemeral capability for one live safety-review row. The engine's shared
 * transcript reducer deliberately ignores this update, so an opaque retry id
 * cannot outlive the engine-only denied action it resolves. */
export interface SafetyReviewRetryAvailabilityUpdate {
  sessionUpdate: "safety_review_retry_available";
  toolCallId: string;
  /** Null revokes a previously advertised action after bounded eviction. */
  retryId: string | null;
}

/** Engine-authored lifecycle notification for a provider turn. Unlike the
 * AGENT_PROMPT RPC response, this survives renderer reload/re-adoption because
 * it is routed as a session-scoped push to the current client.
 *
 * The update remains additive for older clients; the identity model also
 * standardizes the enclosing execution route without a protocol bump. */
export interface TurnStateUpdateNotification {
  sessionUpdate: "turn_state";
  /** A Local agent created the chat. Absent on older engines and person-created chats. */
  agentStarted?: boolean;
  /** A Local follower receives this result. */
  reportsToAgent?: boolean;
  /** Opening user-message id; identical to the durable turn-row key. */
  turnId: string;
  state: "running" | "completed" | "failed" | "cancelled";
  /** Epoch ms for restoring the live elapsed clock after renderer reload. */
  startedAt: number;
  /** Present on terminal states when the adapter supplied one. */
  stopReason?: StopReason | null;
  /** Team sharing (activated): on a running turn, the person it runs as. */
  actingUserId?: string;
}

export interface UserMessageChunkUpdate {
  sessionUpdate: "user_message_chunk";
  content: ContentBlock;
  messageId?: string | null;
}

export type AgentMessagePhase = "commentary" | "partial_answer" | "final_answer";

export interface AgentMessageChunkUpdate {
  moderation?: import("./codex-chat").CodexModeration;
  codexPlanReady?: true;
  sessionUpdate: "agent_message_chunk";
  content: ContentBlock;
  messageId?: string | null;
  /** Authoritative replacement for this exact message id. Omitted updates
   * remain append-only, preserving older providers and persisted streams. */
  textMode?: "replace";
  /** Provider-declared role for assistant prose. Commentary is working content;
   * partial_answer and final_answer are readable reports in source order.
   * Message phase never completes a turn. Absent preserves legacy behavior. */
  phase?: AgentMessagePhase | null;
  /** When a subagent emits text through this stream,
   *  the parent Task's toolCallId. Renderer hides the message from
   *  the top-level timeline and routes it into the SubagentCard. */
  parentToolId?: string | null;
}

export interface AgentThoughtChunkUpdate {
  sessionUpdate: "agent_thought_chunk";
  content: ContentBlock;
  messageId?: string | null;
  /** Same exact-message snapshot semantics as AgentMessageChunkUpdate. */
  textMode?: "replace";
  /** Provider-reported reasoning duration. Adapters normally attach this to
   * the final chunk (or emit an empty final chunk with the same messageId), so
   * the shared reducer can enrich one existing Thinking row without creating
   * a provider-specific lifecycle surface. */
  durationMs?: number | null;
  /** Anthropic's `redacted_thinking` content blocks
   *  carry encrypted reasoning the model produced but won't surface
   *  in plaintext. The renderer shows a distinct "redacted" stub
   *  with no expandable body. Defaults to false / undefined for
   *  ordinary thinking chunks. */
  redacted?: boolean | null;
  /** See the same field on AgentMessageChunkUpdate. */
  parentToolId?: string | null;
}

export interface ToolCallStartUpdate extends ToolCall {
  sessionUpdate: "tool_call";
}

export interface ToolCallChangeUpdate extends ToolCallUpdate {
  sessionUpdate: "tool_call_update";
}

export interface AvailableCommandsUpdate {
  sessionUpdate: "available_commands_update";
  availableCommands: AvailableCommand[];
}

export interface AvailableSubagentsUpdate {
  sessionUpdate: "available_subagents_update";
  availableSubagents: AvailableSubagent[];
}

/** Full REPLACE snapshot of active background work for one exact session.
 * Empty is authoritative. Live activity is execution-owned. Cloud may restore
 * a durable task snapshot only after validating its exact live execution lease;
 * historical records never resurrect work after execution retirement. */
export interface BackgroundTasksUpdate {
  sessionUpdate: "background_tasks_update";
  tasks: BackgroundTask[];
  /** Commands removed from this snapshot by an explicit Stop, for providers without transcript records. */
  stoppedTaskIds?: string[];
  /** True only when the parent session reports idle while work remains. */
  waiting: boolean;
  /** Claude's parent can resume after prompt() has settled. Keep that activity
   * separate from turn settlement and retain its clock across quiet waits.
   * null explicitly releases process ownership on cancellation/disconnect. */
  activity?: {
    state: "running" | "idle" | "requires_action";
    startedAt: number;
  } | null;
}

/** Full REPLACE snapshot of foreground workflows for one exact session. */
export interface WorkflowProgressUpdate {
  sessionUpdate: "workflow_progress_update";
  workflows: WorkflowProgress[];
}

export interface CurrentModeUpdate {
  sessionUpdate: "current_mode_update";
  currentModeId: SessionModeId;
}

/** Provider-originated effort drift (for example Codex autonomously moving to
 * Ultra). The renderer persists this into the owning chat so the existing
 * composer picker and the next turn stay in sync. */
export interface CurrentEffortUpdate {
  sessionUpdate: "current_effort_update";
  effort: string;
}

/** The composer-controlled settings a model selection runs. `null` leaves the
 *  setting to the provider's defaults. */
export interface ModelSettingsSummary {
  effort?: string | null;
  fast?: boolean | null;
}

export interface ModelFallbackInfo {
  provider: "claude" | "codex" | "cursor";
  fromModel: string | null;
  toModel: string;
  scope: "local" | "session";
  /** `unavailable`: the provider refused the selected model for this account,
   *  so a curated fallback ran. `settings`: the same model ran with other
   *  provider-advertised settings after the selected ones were refused. */
  reason: "refusal" | "overloaded" | "cybersecurity" | "unavailable" | "settings" | "unknown";
  /** Present with `reason: "settings"`: what was selected and what ran. */
  fromSettings?: ModelSettingsSummary;
  toSettings?: ModelSettingsSummary;
}

/** Provider facts displayed as ordinary in-between prose, never tool calls. */
export interface ModelFallbackUpdate extends ModelFallbackInfo {
  sessionUpdate: "model_fallback";
  noticeId: string;
  display?: "quiet";
  parentToolId?: string;
  /** Originating request clock when the provider can correlate a late notice. */
  turnStartedAt?: number;
}

export interface WakeupNoticeInfo {
  source: "loop_wakeup" | "schedule_wakeup" | "provider_activity";
  turnId?: string;
  /** A matched task's short label, never the hook's unrecognized prompt. */
  reason?: string;
  /** Provider due time in epoch milliseconds. The renderer owns timezone formatting. */
  scheduledFor?: number;
}

/** Automatic work continues the existing user turn; this is status, not input. */
export interface WakeupNoticeUpdate extends WakeupNoticeInfo {
  sessionUpdate: "wakeup_notice";
  noticeId: string;
}

/** Emitted only after adopting a main-session fallback for subsequent sends. */
export interface CurrentModelUpdate {
  sessionUpdate: "current_model_update";
  model: string;
  previousModel: string | null;
  turnStartedAt: number;
}

/** Timeline-visible record of a mode change, distinct from CurrentModeUpdate
 *  (which patches session state). Sources are "user" (the PermissionsPill) and
 *  "agent" (e.g. Claude's ExitPlanMode after approval). `axis` separates phase
 *  (plan / execute / explore) from permission (manual / accept-edits / auto /
 *  bypass) and the reserved tier, so the renderer picks the right verb. */
export interface ModeSwitchUpdate {
  sessionUpdate: "mode_switch";
  source: "user" | "agent";
  axis: "phase" | "permission" | "tier";
  /** Mode id you switched FROM. Optional because some agents only know
   *  the new state, not the previous one. */
  from?: string;
  /** Mode id you switched TO. Required. */
  to: string;
  /** Optional rationale (e.g. Claude ExitPlanMode plan summary).
   *  Rendered as a secondary line under the banner. */
  reason?: string;
  /** Wallclock ms — adapter sets this so the banner shows when the
   *  switch actually happened, not when our store ingested it. Defaults
   *  to Date.now() in the reducer if absent. */
  at?: number;
}

/** Free-standing adapter-level notice (transient retry, transport warning,
 *  API rejection) — folds into AgentErrorNoticeMessage so it renders as ONE
 *  compact timeline row per event (like Claude's per-attempt retry rows),
 *  never as prose glued into the agent's answer. `noticeId` keys the message
 *  so replay/persist stays deterministic; adapters mint one per event. */
export interface ErrorNoticeUpdate {
  cloud?: import("./cloud-failure").CloudFailure;
  sessionUpdate: "error_notice";
  noticeId: string;
  parentToolId?: string;
  severity: "warning" | "error";
  message: string;
  /** Retained for full transcript export, without contributing UI or turn activity. */
  display?: "quiet";
  /** Original provider detail, with credentials redacted before persistence. */
  rawMessage?: string;
  /** Engine-confirmed terminal failure. Optional for older transcripts and
   * provider retry notices; turn identity prevents late errors crossing turns. */
  turnFailure?: { turnId: string; kind: string };
  /** Epoch ms when the provider's rate limit resets. The renderer shows it in
   *  local time and holds Retry until then. */
  retryAt?: number;
  /** Epoch ms when the person's own usage limit resets (Claude and Codex). The
   *  chat can resume by itself then. */
  limitResetsAt?: number;
  /** Classified provider failure, including autonomous work with no prompt
   * receipt. Does not establish turn ownership or automatic recoverability. */
  failureKind?: string;
  /** Diagnostics only: where a cloud worker's native turn failed, as closed
   * classes (`reason=<class>[ name=…][ native_code=…][ status=…][ signal=…][ exit=…][ method=…]`).
   * Never provider text; not shown, and not a failure classification. */
  failureReason?: string;
  /** True for transient/retryable notices where the active turn is expected
   *  to continue. These should never be treated as terminal failures. */
  recoverable?: boolean;
  /** Adapter-side error code for click-through/docs, when known. */
  code?: string;
  /** Local terminal failure of a turn that ran the Settings executable path. */
  providerBinary?: import("./provider-notice-policy").ProviderBinaryOverride;
  /** Wallclock ms — replay carries the original time; live omits and the
   *  reducer stamps Date.now(). */
  at?: number;
}

/** Late native correlation may identify a subagent's parent after its first
 * output. Reparent exact existing records without replaying their contents. */
export interface MessageParentUpdate {
  sessionUpdate: "message_parent_update";
  messageIds: string[];
  parentToolId: string;
}

/** Exact translated identities withdrawn by the provider. Persist empty
 * tombstones so a stale history window cannot restore withdrawn content. */
export interface MessageRetractionUpdate {
  sessionUpdate: "message_retraction";
  messageIds: string[];
}

/** Withdraw only a tool's result, retaining the actual invocation. */
export interface ToolResultRetractionUpdate {
  sessionUpdate: "tool_result_retraction";
  toolCallIds: string[];
}

export const CONTEXT_USAGE_CATEGORY_IDS = [
  "system_prompt", "system_tools", "mcp_tools", "mcp_instructions",
  "mcp_tools_deferred", "system_tools_deferred", "custom_agents", "memory_files",
  "skills", "messages", "autocompact_buffer", "compact_buffer", "free_space",
] as const;
export type ContextUsageCategoryId = (typeof CONTEXT_USAGE_CATEGORY_IDS)[number];

export interface ContextUsageMcpServer {
  /** Tools use the provider-normalized name; instructions retain the original
   * name. Join only when normalization identifies one unambiguous server. */
  serverName: string;
  tokens: number;
}

export interface ContextUsageCategory {
  /** Stable native identity. Unknown future IDs are treated as absent. */
  id?: ContextUsageCategoryId;
  name: string;
  tokens: number;
  /** Optional estimates within the MCP tools/instructions row. The category
   * total remains authoritative; older snapshots omit this breakdown. */
  mcpServers?: ContextUsageMcpServer[];
  /** Native semantics, independent of the display name. Optional for older
   * peers/snapshots. Deferred schemas are outside the context window; buffer
   * is compaction reserve, not used content or available free space. */
  kind?: "used" | "free" | "buffer" | "deferred";
}

export interface UsageUpdateNotification {
  sessionUpdate: "usage_update";
  size?: number;
  used?: number;
  cost?: UsageCost;
  /** Per-category context-window breakdown for the composer gauge's
   *  popover — Claude fills it from the SDK's
   *  getContextUsage() (Messages, MCP tools, System prompt, …); agents
   *  whose protocol has no breakdown (Codex) omit it and the popover
   *  shows Used/Free only. Ordered as received; tokens are absolute. */
  categories?: ContextUsageCategory[];
  /** Token count at which the provider compacts automatically, when below
   *  `size`. Omitted = unchanged (partial update); null = no automatic
   *  compaction point to show. The provider may tune it per account. */
  autoCompactAt?: number | null;
}

/** Absolute accounting snapshot for an exact user turn, including late native
 * background/billing updates. Never render this as a transcript message. */
export interface TurnUsageUpdate {
  sessionUpdate: "turn_usage_update";
  turnId: string;
  usage: TurnUsage;
}

export interface SessionInfoUpdateNotification {
  sessionUpdate: "session_info_update";
  title?: string;
  updatedAt?: string;
}

/** The adapter learned or replaced its durable native resume identity. This is
 * conversation metadata, not an execution-route change. Claude emits it after
 * the SDK's init frame reveals session_id; degraded resumes may emit a native
 * replacement too. */
export interface ProviderBindingUpdateNotification {
  sessionUpdate: "provider_binding_update";
  providerBinding: ProviderBinding;
  providerMetadata?: ProviderMetadata;
  /** The replacement thread has no history. Retain this optional replay
   * request through load/re-adoption until a provider prompt completes. */
  resumedFresh?: boolean;
}

/** A provider confirmed that one exact durable reference no longer exists.
 * This never deletes, archives, renames, or unpins the Zeros conversation; the
 * engine compare-and-clears only the matching opaque binding. */
export interface ProviderBindingDetachedNotification {
  sessionUpdate: "provider_binding_detached";
  providerBinding: ProviderBinding;
  reason: "provider_deleted";
}

/** Top-level notification carried by AGENT_SESSION_UPDATE bridge
 *  messages. Maps `sessionId` to the session state it mutates. */
export interface SessionNotification {
  /** Originating foreground turn for provider activity that may arrive later. */
  turnId?: string;
  /** Canonical Zeros-owned live route. */
  executionId?: ExecutionId;
  /** @deprecated Compatibility alias for executionId. */
  sessionId: SessionId;
  update: SessionUpdate;
}

export type PermissionOptionKind =
  | "allow_once"
  | "allow_always"
  // Persist the always-allow to the PROJECT (Claude → `.claude/settings.local.json`
  // via the SDK's `updatedPermissions`), as opposed to `allow_always` which is a
  // Zeros chat-scoped rule. Claude-only today; other adapters never emit it.
  | "allow_always_project"
  | "reject_once"
  | "reject_always";

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionOptionKind;
}

export interface McpToolApproval {
  /** The server's name as the person sees it. */
  server: string;
  /** The tool's name, or its title when the server gives one. */
  tool: string;
  /** The server marks this tool read-only; otherwise it can make changes. */
  readOnly: boolean;
  /** The server's origin (scheme, host and port), for its logo. Older engines
   * omit it and the card shows the server's letter. */
  origin?: string;
  /** The account the call runs as, by its address or name, when the engine
   * knows it: "· as ada@acme.example" (Cust-MCP-Chat #1). At most 128
   * characters. Older engines omit it. */
  account?: string;
}

export interface PermissionRule { toolName: string; ruleContent?: string }

export interface HostPermissionFacts {
  /** What "for this project" would save. */
  rules?: PermissionRule[];
  /** Whether the action stays in the agent's own sandbox, for an agent that has one and says so. */
  contained?: boolean;
  /** The agent itself reads the command as one that only shows files. */
  reads?: true;
  /** "Always" stands for a rule of the agent's own that would outlast the chat. */
  outlastsChat?: true;
}

export interface RequestPermissionRequest {
  sessionId: SessionId;
  /** Exact native resolver owner, preserved across cloud conversation aliases. */
  executionId?: ExecutionId;
  toolCall: ToolCall;
  options: PermissionOption[];
  /** The adapter already resolved this gate without user input. The renderer
   * records the privacy-safe decision metadata but must not render a card or
   * send a second response. */
  autoResolution?: PermissionOptionKind;
  /** Optional provider-authored question copy. This changes only the title of
   * the existing PermissionCard; it never selects a different renderer. */
  title?: string;
  /** What is approved, in full. The existing card shows it in a well that wraps
   * and scrolls, instead of the detail row, which cuts. */
  text?: string;
  /** Optional compact context pills inside the existing card (workflow phases
   * today). Their presence replaces the ordinary icon/target detail row. */
  contextItems?: string[];
  /** Render the engine-supplied option names verbatim while retaining the
   * existing PermissionCard rows, shortcuts, colors, and response semantics. */
  useOptionNames?: boolean;
  /** Whether an allow-always/reject-always choice may create or consume a
   * Zeros-side tool-title policy. Defaults to true for compatibility. Native
   * provider policy/amendment decisions set false so a broader local rule can
   * neither replace nor replay a provider-owned decision. */
  allowLocalPolicies?: boolean;
  /** This action requires a deliberate once-only decision. The existing card
   * shows Yes/No, starts on No and has no global approval shortcut. Saved
   * policies and broader approval options must not bypass this request. */
  requiresExplicitApproval?: boolean;
  /** With `requiresExplicitApproval`, the allow choice covers this one call
   * and grants nothing further, so the card labels it "Approve once". Older
   * clients ignore it and show their explicit Yes/No gate. */
  approveOnce?: boolean;
  /** A question of Zeros' own that takes `requiresExplicitApproval`: its two answers keep their names. Only Zeros sets it. */
  ownAnswers?: boolean;
  /** With `requiresExplicitApproval`: Zeros keeps an "Always allow" of its own for this card, under the option's name. Only Zeros
   * sets it. Older clients don't show that choice. */
  offersAlways?: boolean;
  /** A tool set to Ask in Customize, asked by Zeros rather than the agent.
   * The card names the server and tool and shows the call's arguments
   * (`toolCall.rawInput`). Older clients show the ordinary card. */
  mcpTool?: McpToolApproval;
  /** Only for a remote host, which keeps what a person allows for longer and never sends this on. */
  host?: HostPermissionFacts;
  /** Vendor correlation id (SDK control request_id / Codex RequestId).
   *  Used by the renderer to dedupe a replayed request on reconnect — the
   *  SDK re-arms in-flight requests on initialize and the adapter mints a
   *  NEW permissionId for the SAME underlying request. Optional for
   *  back-compat; falls back to permissionId when absent. */
  nativeRequestId?: string;
}

/** Outcome of a permission prompt. Discriminator is the inner
 *  `outcome` string — read as `response.outcome.outcome`. The
 *  shape is awkward but matches the existing wire format the
 *  engine adapters already produce. */
export type RequestPermissionOutcome =
  | { outcome: "cancelled" }
  | { outcome: "selected"; optionId: string };

export interface RequestPermissionResponse {
  outcome: RequestPermissionOutcome;
}

// A blocking interaction, twin of the permission flow. One card handles
// single-select, multi-select, free text and several questions; it always
// emits QuestionAnswer[], and each adapter reshapes that into its provider's
// native answer format.

export interface QuestionOption {
  /** Stable id. Claude: synth `o${i}`. Codex: MUST equal `label` (the vendor
   *  answer is a label array, so labels ARE the ids). */
  id: string;
  label: string;
  description?: string;
  preview?: string;
  /** Selecting this option clears every sibling selection; selecting a normal
   *  option clears any exclusive sibling. Used by MCP None/Skip sentinels. */
  exclusive?: boolean;
  /** Trusted-client action performed only after this exact option is selected.
   *  The engine never opens the URL itself: a local or cloud renderer hands it
   *  to its native/browser shell, keeping Apple Events and desktop browser
   *  authority outside every agent process and remote engine. */
  externalAction?: {
    kind: "open-url";
    url: string;
  };
}

export interface QuestionSpec {
  /** Per-question id (Codex has real ids; Claude synth = `q${i}`). */
  id: string;
  prompt: string;
  header?: string;
  /** Per-vendor-derived. Claude: from the SDK boolean. Codex: no such flag →
   *  undefined (the card applies its per-vendor default). */
  multiSelect?: boolean;
  /** May be empty ONLY for a pure free-text ask (Codex options:null); never
   *  empty for Claude (schema guarantees ≥2). */
  options: QuestionOption[];
  /** Render the "0  Type something…" free-text last row. */
  allowOther: boolean;
  /** Provider-supplied initial selections. MCP form defaults use these so the
   *  user can review/modify the complete payload before submitting. */
  defaultOptionIds?: string[];
  /** Provider-supplied initial free-text value (never used for secrets). */
  defaultFreeText?: string;
  /** An explicitly active empty text field is a valid answer. Used only when
   * the provider schema permits a zero-length string. */
  allowEmptyFreeText?: boolean;
  /** Preserve leading/trailing whitespace instead of applying the legacy
   * human-answer trim. JSON Schema string length/pattern rules can make that
   * whitespace semantically significant. */
  preserveFreeText?: boolean;
  /** Codex isSecret → masked input; value never logged. */
  secret?: boolean;
  /** Direct, provider-native approval affordance. Each option submits in one
   * click; the ordinary selectable rows and separate Submit button are not
   * rendered. */
  presentation?: "one_click_approval";
  /** Concise approval copy shown above the direct buttons. The full prompt is
   * retained for durable transcript/audit context. */
  approvalPrompt?: string;
  /** Lets the renderer name persistence scope accurately without inferring it
   * from provider-private option ids. */
  approvalKind?: "browser_origin" | "tool";
  /** Sanitized HTTP(S) origin for browser-origin approval favicon/copy. */
  approvalTarget?: string;
  /** What the connected tool is called with, in order. A long value is cut and
   * ends in "…". Only for the card of an open question: never save it. */
  approvalArguments?: Array<{ name: string; value: unknown }>;
  /** How many more there are than `approvalArguments` holds. */
  approvalArgumentsLeft?: number;
  /** One field of an MCP server's form (D47): its own label, so the card can
   * show the whole form as labelled fields. `prompt` keeps the full copy for
   * the transcript and for clients that predate it. */
  mcpField?: {
    label: string;
    description?: string;
    /** mcp-form-fields-v1. Display only. The original schema still validates the answer. */
    type?: "string" | "integer" | "number" | "array" | "boolean";
    format?: "email" | "uri" | "date" | "date-time" | "time";
    minimum?: number;
    maximum?: number;
    minLength?: number;
    maxLength?: number;
    minItems?: number;
    maxItems?: number;
  };
}

export interface QuestionRequest {
  /** Earliest Local notification time in epoch ms while a follower can answer. */
  localAlertAt?: number;
  sessionId: SessionId;
  executionId?: ExecutionId;
  /** Adapter-minted uuid — the UI resolver key. */
  questionId: string;
  /** Vendor correlation id for replay dedup: Claude → SDK control request_id /
   *  toolUseID; Codex → JSON-RPC RequestId; else the questionId. */
  nativeRequestId: string;
  /** Native tool_use id / Codex itemId — co-locate/dedupe with the timeline. */
  toolCallId?: string;
  source: "native_dialog" | "native_rpc" | "inferred_from_text";
  /** true = a resolver is parked on the engine (block-and-resume); false =
   *  non-blocking fallback (answer delivered as the next prompt). */
  blocking: boolean;
  /** Show distinct Decline and Cancel actions. MCP elicitation needs both:
   *  decline is an explicit refusal, while cancel is dismissal/abandonment. */
  allowDecline?: boolean;
  /** Epoch ms when the engine's response timeout fires and the question is
   *  auto-skipped (the agent proceeds with its default). Stamped by the
   *  adapter when it arms the timer; the card shows a countdown near expiry.
   *  Absent on adapters/versions that don't time out. */
  expiresAt?: number;
  /** 1..N — drives the carousel. */
  questions: QuestionSpec[];
  /** An MCP server's form asked mid-turn (D47, Cust-MCP-Chat #4): every
   * question is one of its fields (`mcpField`), answered at once. `host` is
   * the server's public site, from its configured address (never from the
   * request); absent for command servers and private addresses. */
  mcpForm?: { server?: string; host?: string; message?: string };
}

export interface QuestionAnswer {
  /** Matches QuestionSpec.id. */
  questionId: string;
  /** Chosen option ids (multi → many; single → one; may be empty when only
   *  free-text was given). */
  selectedOptionIds: string[];
  /** "Other" / free-text value, if any. */
  freeText?: string;
}

export type QuestionOutcome =
  | { outcome: "answered"; answers: QuestionAnswer[] }
  | { outcome: "declined" }
  /** `unanswerable`: nobody could be shown the question, so asking again is no use.
   *  `stopped`: the turn was stopped with the question open, so the agent doesn't go on. */
  | { outcome: "dismissed"; unanswerable?: true; stopped?: true };

export interface QuestionResponse {
  outcome: QuestionOutcome;
}

export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  // Distinct terminal endings, mapped from the Claude SDK's
  // result subtype + terminal_reason so a truncated/limited answer never
  // masquerades as a finished one. budget_exhausted = the user's own spend
  // cap (recoverable via Continue); blocking_limit = the provider's
  // usage limit blocked the turn; prompt_too_long = the conversation no
  // longer fits the model's window.
  | "budget_exhausted"
  | "blocking_limit"
  | "prompt_too_long";

/** One model's share of a turn's bill (SDK `result.modelUsage`); a Claude turn
 *  can span models (Haiku subagents, an overload fallback). Kept for
 *  accounting; the footer shows one total. There is no reasoning-token field:
 *  Anthropic folds thinking into outputTokens, so it would read inconsistently
 *  across agents. */
export interface TurnModelUsage {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
}

export interface TurnUsage {
  /** Version 1 input includes cache reads/writes; cache fields are subsets.
   * Older stored records retain their original provider-specific semantics. */
  accountingVersion?: 1;
  /** Monotonic within one Zeros turn; late snapshots replace, never add. */
  revision?: number;
  costKind?: "estimated" | "reported";
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  totalCostUsd?: number;
  /** Per-model breakdown when the agent reports one (Claude `modelUsage`).
   *  Absent for agents that bill as a single lump. */
  perModel?: TurnModelUsage[];
}

export interface PromptResponse {
  stopReason: StopReason;
  usage?: TurnUsage;
  /** Model the adapter actually sent/observed for this turn. May differ from
   * the requested composer model after a provider fallback or variant
   * resolution. Metadata only; adapters omit it when the protocol is silent. */
  effectiveModel?: string;
  /** The provider's own request time for this turn, without tool runs. */
  apiDurationMs?: number;
  userMessageId?: string;
}

export interface SessionInfo {
  sessionId: SessionId;
  providerBinding?: ProviderBinding;
  cwd: string;
  title?: string;
  updatedAt?: string;
  additionalDirectories?: string[];
}

export interface NewSessionResponse {
  configOptions?: AgentSessionConfigOption[];
  configRevision?: number;
  followUpPolicy?: "queue" | "steer";
  /** Exact live task snapshot when attaching to an existing execution. */
  backgroundTasks?: BackgroundTasksUpdate;
  /** Canonical Zeros-owned live route, never persisted as provider identity. */
  executionId: ExecutionId;
  /** @deprecated Compatibility alias for executionId. */
  sessionId: SessionId;
  providerBinding?: ProviderBinding;
  providerMetadata?: ProviderMetadata;
  modes?: SessionModeState;
  models?: SessionModelState;
  /** Redacted engine-authoritative containment state for this execution. */
  boundary?: ExecutionBoundaryStatus;
  /** Exact initial listener snapshot. Later changes arrive as
   * AGENT_BOUNDARY_PORTS_CHANGED. */
  boundaryPorts?: ExecutionBoundaryPortsSnapshot;
}

export interface LoadSessionResponse {
  configOptions?: AgentSessionConfigOption[];
  configRevision?: number;
  followUpPolicy?: "queue" | "steer";
  executionId?: ExecutionId;
  providerBinding?: ProviderBinding;
  providerMetadata?: ProviderMetadata;
  modes?: SessionModeState;
  models?: SessionModelState;
  /** Exact live execution snapshot when adopting an existing process. */
  backgroundTasks?: BackgroundTasksUpdate;
  /** Redacted engine-authoritative containment state for this execution. */
  boundary?: ExecutionBoundaryStatus;
  /** Exact initial listener snapshot. Later changes arrive as
   * AGENT_BOUNDARY_PORTS_CHANGED. */
  boundaryPorts?: ExecutionBoundaryPortsSnapshot;
  /** The adapter could NOT resume a prior transcript and started a FRESH
   *  thread/agent instead (Codex stale rollout → `startThread`; Cursor "agent
   *  not found" → `Agent.create`; Claude with no persisted session id). The
   *  gateway reads this to RE-arm the one-shot first-turn `<system_instruction>`
   *  (a true resume already carries it in history; a fresh thread does not, so
   *  it must be re-injected on the next prompt). Engine-internal; the renderer
   *  ignores it. */
  resumedFresh?: boolean;
  /** Protocol-v8 downgrade compatibility: a degraded resume created a new
   * provider-native locator. Identity-aware renderers persist providerBinding;
   * older clients still read this field to avoid retrying the stale locator. */
  replacementSessionId?: SessionId;
}

export interface ListSessionsResponse {
  sessions: SessionInfo[];
  nextCursor?: string | null;
}

export interface AuthEnvVar {
  name: string;
  label?: string;
  optional?: boolean;
  secret?: boolean;
}

export type AuthMethod =
  | {
      type: "env_var";
      id: string;
      name: string;
      description?: string;
      link?: string;
      vars: AuthEnvVar[];
    }
  | {
      type: "terminal";
      id: string;
      name: string;
      description?: string;
    }
  | {
      type: "agent";
      id: string;
      name: string;
      description?: string;
    };

export interface PromptCapabilities {
  audio?: boolean;
  embeddedContext?: boolean;
  image?: boolean;
}

export interface AgentAuthCapabilities {
  terminal?: boolean;
}

/** Where a product capability is implemented. Harness-native means the
 * provider's own supported protocol/SDK is used behind an engine adapter;
 * Zeros-native means the platform provides the behavior independently of a
 * harness. `unavailable` is explicit so method absence is never mistaken for
 * an implementation claim. */
export type AgentCapabilityImplementation =
  | "harness-native"
  | "zeros-native"
  | "unavailable";

export type AgentCapabilityRequirement =
  | "authentication"
  | "provider-binding"
  | "live-runtime"
  | "live-session"
  | "active-turn";

export type AgentCapabilityDescriptor =
  | {
      implementation: Exclude<AgentCapabilityImplementation, "unavailable">;
      /** Runtime-dependent capabilities are implemented but cannot return
       * authoritative data until a provider runtime has been started. */
      availability: "available" | "runtime-dependent";
      requirements?: AgentCapabilityRequirement[];
    }
  | {
      implementation: "unavailable";
      availability: "unavailable";
      reason: string;
    };

/** Engine-owned product semantics. These descriptors are intentionally data,
 * not a generic RPC catalogue: a renderer can decide whether to show a Zeros
 * action, but cannot invoke an arbitrary harness method through this object. */
export interface AgentDomainCapabilities {
  conversation: {
    resume: AgentCapabilityDescriptor;
    fork: AgentCapabilityDescriptor;
  };
  turn: {
    steering: AgentCapabilityDescriptor;
    modeSwitch: AgentCapabilityDescriptor;
    contextCompaction: AgentCapabilityDescriptor;
  };
  backgroundWork: {
    stopTask: AgentCapabilityDescriptor;
  };
  interaction: {
    permissionResponse: AgentCapabilityDescriptor;
    questionResponse: AgentCapabilityDescriptor;
  };
  models: {
    catalog: AgentCapabilityDescriptor;
    liveSwitch: AgentCapabilityDescriptor;
    liveConfiguration: AgentCapabilityDescriptor;
  };
  account: {
    read: AgentCapabilityDescriptor;
    validateApiKey: AgentCapabilityDescriptor;
    quota: AgentCapabilityDescriptor;
  };
  generation: {
    oneShotText: AgentCapabilityDescriptor;
  };
  browser: {
    nativeSession: AgentCapabilityDescriptor;
  };
  goal: {
    lifecycle: AgentCapabilityDescriptor;
  };
  memory: {
    settings: AgentCapabilityDescriptor;
    reset: AgentCapabilityDescriptor;
  };
  configuration: {
    provenance: AgentCapabilityDescriptor;
  };
  safety: {
    retryDeniedAction: AgentCapabilityDescriptor;
  };
}

export interface AgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: PromptCapabilities;
  auth?: AgentAuthCapabilities;
  /** The adapter can inject a user message into a RUNNING turn (mid-turn
   *  "steering") without cancelling it — claude-sdk pushes into the SDK's
   *  streaming input queue; codex calls `turn/steer`. Absent/false → the
   *  queued-messages card disables its "Send now" action for this agent. */
  steering?: boolean;
  followUpPolicy?: "queue" | "steer";
  /** Provider-neutral, engine-derived product capability descriptors. */
  domains?: AgentDomainCapabilities;
}

export interface AgentInfo {
  name?: string;
  version?: string;
}

export interface AgentInitializeMetadata {
  selectedModelIds?: string[];
  models?: AdvertisedModel[];
  modelEnvVar?: string;
  modelsDynamic?: boolean;
  /** The complete live account list, including an authoritative empty answer.
   * Absent retains the legacy capability-overlay behavior. This is discovery
   * metadata only; it never grants provider or cloud execution authority. */
  modelsAccountScoped?: boolean;
  /** Cloud discovery's workspace/login revision. Unknown on a replacement
   * credential must not retain the previous credential's eligibility list. */
  cloudModelScope?: string;
  /** Complete Codex account list for the unified menu when another cloud
   * agent is selected. Missing means unknown; it is never that agent's list. */
  cloudCodexModels?: AdvertisedModel[];
  /** `models` is what another computer lists: all of it, by its own ids and names. Nothing of this app's catalog is mixed in. */
  modelsElsewhere?: boolean;
  /** Compatibility for existing agent-owned metadata. Known product keys stay
   * explicitly typed above; new keys should become typed before consumers use
   * them for product behavior. */
  [key: string]: unknown;
}

export interface InitializeResponse {
  protocolVersion: number;
  agentCapabilities?: AgentCapabilities;
  authMethods?: AuthMethod[];
  agentInfo?: AgentInfo;
  /** Extensibility hatch — agents attach their model catalog + capability
   *  metadata here. Read by `model-catalog.ts` to drive the picker per-agent
   *  without a static catalog. Recognised keys:
   *    - `models?: AdvertisedModel[]`  — the agent's model list (+ per-model
   *      effort ladder + fast support).
   *    - `modelEnvVar?: string`        — env var the chosen model is written to
   *      (e.g. "ANTHROPIC_MODEL"); replaces the catalog's `modelEnvVars` map.
   *    - `modelsDynamic?: boolean`     — `models` is filled asynchronously after
   *      a runtime boots; the gateway re-polls `initialize` until it lands. */
  _meta?: AgentInitializeMetadata | null;
}

export { buildClaudeQuestionRequest, buildAskUserQuestionOutput, claudeQuestionHookOutput, formatAnswerForClaude, mapCodexUserInputToQuestion, mapNativeQuestionAnswerToCodex } from "./agent-questions";

export { cloudModeId, cloudPermissionMode, cloudSessionModes, claudePermissionMode, claudeRequiresExplicitApproval, codexModePolicy, codexApprovalsReviewer, codexModeAllowed, codexAnyModeAllowed, resolveCodexMode, codexPolicyBlockedMessage, codexLocalSessionsAllowed, CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE, codexQuestionFeatureArgs, cursorSdkMode, cursorAutoReview } from "./agent-modes";
export type { CodexApprovalsReviewer, CodexPermissionModeId, CodexPolicyRequirements } from "./agent-modes";
export type { CloudPermissionMode } from "./agent-modes";

export { isCodexApprovalMethod, mapCodexApprovalToPermission, mapCodexPermissionResponse, defaultCodexApprovalResponse, codexFileChangePaths } from "./agent-approvals";
export type { CodexApprovalMethod } from "./agent-approvals";
