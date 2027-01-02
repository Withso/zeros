// The agent message model and the pure SessionNotification → message folder.
// The renderer (live coalescing) and the engine (persist-on-emit, which works
// even while no client is connected) run this same reducer, so they cannot
// drift. use-agent-session.tsx re-exports it for existing import sites.

import type { AgentHandoverOver } from "./agent-handover-result";
import { moderationNotice } from "./codex-chat";
import { MCP_OPTIONAL_OMIT_ID } from "./mcp-elicitation";
import { parseProviderBinaryOverride } from "./provider-notice-policy";
import type {
  AgentMessagePhase,
  ModeSwitchUpdate,
  ModelFallbackInfo,
  WakeupNoticeInfo,
  ModelSettingsSummary,
  SessionNotification,
  ToolCall,
  ToolCallUpdate,
  ResourceLinkContent,
} from "./agent-events";

import type { TurnSummary } from "./turns";

export type AgentMessageRole = "user" | "agent" | "thought" | "system";

export interface AgentTextMessage {
  moderation?: import("./codex-chat").CodexModeration;
  codexPlanReady?: true;
  turnId?: string;
  id: string;
  kind: "text";
  role: AgentMessageRole;
  /** Worker-recorded changes, mirrored with the opening user prompt. */
  turnSummary?: TurnSummary;
  text: string;
  /** Payload-free durable tombstone for an explicitly withdrawn native frame. */
  retracted?: true;
  retractedToolCallId?: string;
  modelFallback?: ModelFallbackInfo;
  display?: "quiet";
  /** Optional so older persisted transcripts remain readable. */
  wakeupNotice?: WakeupNoticeInfo;
  createdAt: number;
  /** Time of the last changed text chunk or worker-recorded turn summary.
   * Older stored messages omit it. Extends a parent reply's footer through
   * native background continuations. */
  updatedAt?: number;
  /** A prompt stopped by provider authentication. Its original expanded text
   * survives Settings navigation and reload as context for the next user send;
   * attachment bytes remain in the context graph. Historical markers retain
   * sign-in status until later model work confirms recovery. Optional for
   * compatibility with older transcripts. */
  authRecovery?: { text: string };
  /** Original expanded request for explicit retry. Attachment bodies remain
   * in the context graph, referenced by attachments/segments below. */
  retryText?: string;
  /** Failure before engine admission, or while the renderer lost its request
   * transport. Engine-confirmed failures also have a terminal error notice. */
  /** cloud/ownAccount: team sharing's refusal of a person without their own agent login (their own sign-in fixes it). */
  recoveryFailure?: { kind: string; message: string; providerCode?: string; cloud?: { source: "provider"; provider: "claude" | "codex" | "cursor"; reason: "auth-required";
    /** Creator pays: whose agent login is missing. */
    loginRequiredFrom?: "self" | "creator" }; ownAccount?: true };
  /** Engine-side message id from the SessionNotification chunk. Used
   *  to coalesce streaming chunks of the SAME message; differs across
   *  turns, so without this every turn's agent reply would merge into
   *  one growing bubble (the symptom that surfaced after we fixed the
   *  Codex stdin hang and turns started actually completing). */
  messageId?: string;
  /** Provider-declared assistant prose phase. Commentary belongs to working
   * history; partial/final answers remain output even when work continues.
   * Undefined preserves the legacy provider-neutral presentation. */
  phase?: AgentMessagePhase;
  /** True for `role: "thought"` messages whose
   *  content the model encrypted (Anthropic `redacted_thinking`
   *  blocks). Renderer shows a distinct "redacted" badge with no
   *  expandable body. Other roles ignore this field. */
  redacted?: boolean;
  /** Provider-reported duration for a thought message. Kept on the legacy
   * role-based text shape because that remains the durable representation
   * folded by applyUpdate. */
  durationMs?: number;
  /** Text emitted by a subagent (Claude `Task` /
   *  `Agent` tool) carries the parent Task's toolCallId. The renderer
   *  routes it inside the SubagentCard rather than the top-level
   *  timeline. See same field on AgentToolMessage. */
  parentToolId?: string;
  /** The agent message holding user-triggered summary text, styled with a
   *  "── Summary ──" divider. Replay sends only messages at or after the latest
   *  summary boundary; earlier ones are represented by the summary itself. */
  summaryBoundary?: boolean;
  /** The synthetic message inserted when an expired session was silently rebuilt
   *  and replayed. It renders as a "── Continuing session ──" divider instead of
   *  a bubble; `text` carries the label. */
  resumeBoundary?: boolean;
  /** Attachments stamped at send time so the bubble shows the composer's chip
   *  row. New images keep only a cwd-relative `diskPath` (`thumbnailUri` is for
   *  transcripts written before disk-backed storage); text files store only
   *  their filename and mime. */
  attachments?: AgentTextMessageAttachment[];
  /** Ordered content of a user message: text interleaved with
   *  inline mention + attachment pills, exactly as composed (the TipTap
   *  composer serializes these). When present the bubble renders them inline;
   *  otherwise it falls back to `text` + the `attachments` chip row (pre-editor
   *  messages). Persisted to SQLite via the normal payload flow. */
  segments?: MessageContentSegment[];
  /** A user message that was typed while a turn was already in flight and
   *  is WAITING in the send queue (it hasn't been dispatched yet). The
   *  renderer shows it greyed with a "Queued" affordance + a remove control;
   *  it is NEVER persisted (it becomes a normal message once it flushes).
   *  See sendQueueRef in sessions-provider. */
  queued?: boolean;
  /** Transient ownership while a native steering receipt is pending/being retried. */
  queuedDelivery?: "sending" | "unconfirmed";
  /** The first prompt waiting only for session admission is logically active,
   * even though it remains transient until dispatch. It renders as the live
   * transcript turn (with timer) instead of in the follow-up queue card. */
  queuedPresentation?: "active-turn";
  /** Only meaningful on a `queued` bubble: whether inline edit is offered.
   *  False when the queued send's WIRE text diverges from its display text
   *  (an @-mention/import expansion happened) — editing in place would
   *  collapse the two and silently strip the expansion, so we hide Edit and
   *  leave Remove + retype. Transient; never persisted (queued bubbles are
   *  excluded from the SQLite write entirely). */
  queuedEditable?: boolean;
  /** A user message injected into an already-running provider turn. The
   *  message remains its own visual prompt segment, but this field points to the
   *  opening user message whose persisted turn row owns duration, status,
   *  authored files, and reset semantics. */
  steeredTurnId?: string;
  /** Set on a user message Zeros sent on the user's behalf (Create PR, Resolve,
   *  Commit & Push, Update branch); carries the action kind. The bubble gets the
   *  "sent by Zeros" treatment and offers Copy only, since the wire text is a
   *  generated brief the short label can't round-trip. */
  autoAction?: string;
  /** Zeros Local CLI: another chat's agent sent this user-role message
   *  (`zeros local message send`). Engine-stamped only; a client never sets
   *  it. `text` is the sender's own text — the provider received it behind a
   *  `[Zeros] From agent …` label. Renderers show a "Sent from" header with
   *  the sender's chat pill instead of that label. */
  localFrom?: LocalMessageChatRef;
  /** Zeros Local CLI: a note the engine delivered to a chat following
   *  another (it finished its turn, or waits on a question/permission card).
   *  The provider received it as user input; renderers show a compact
   *  tool-style row, never a user bubble. `text` is a short plain summary. */
  localNote?: LocalMessageNote;
}

/** A chat named by a Zeros Local CLI message or note. */
export interface LocalMessageChatRef {
  chatId: string;
  /** The chat's title when recorded; renderers prefer the live title. */
  title: string;
  /** The chat's agent (`claude`, `codex`, `cursor`, …), for its logo. */
  agentId: string | null;
  /** `<scheme>://chat/<chatId>` for this channel, empty after a refused launch removed the chat. */
  link: string;
}

export interface LocalMessageNote extends LocalMessageChatRef {
  /** `continue`: the person let the agent go on after Zeros had held it back. The chat it names is where they said so.
   *  `check`: a check failed on the pull request while Auto-fix is on. It names its own chat. */
  event: "done" | "question" | "permission" | "continue" | "check";
  /** `done`: how the turn ended (`completed`, `failed`, `cancelled`, …). */
  status?: string;
  reason?: string;
  failureKind?: "sign_in" | "usage_limit" | "missing_program" | "other";
  /** Other Local outcomes deferred until the same open. Older entries share the first row's status. */
  alsoStopped?: (LocalMessageChatRef & Pick<LocalMessageNote, "status" | "reason" | "failureKind">)[];
  /** `question`/`permission`: the waiting card. `check`: the title says which checks, on which pull request. */
  cardId?: string;
  cardKind?: string;
  cardTitle?: string;
  /** `done`, of work in Cloud or on a computer: every chat there that is over. Their IDs alone go to the agent, never their titles. */
  elsewhere?: (AgentHandoverOver & { title: string | null })[];
}

/** Local canvas destination saved alongside the ordinary provider file reference. */
export interface MessageDesignFrame {
  workspaceId: string;
  directoryId: string;
  pageId: string;
  frame: string;
  frameId?: string;
  nodeId?: string;
  label: string;
  pageTitle?: string;
}

export interface AgentTextMessageAttachment {
  designFrame?: MessageDesignFrame;
  name: string;
  mimeType: string;
  kind: "image" | "text" | "file";
  delivery?: "reference";
  size?: number;
  /** Legacy data/file URL written by older clients. New messages must not put
   *  full-resolution image bytes in transcript JSON. */
  thumbnailUri?: string;
  /** Cwd-relative attachment path under the workspace context graph. Older
   *  rows may name a `local/` or `shared/` scope; reads resolve the record by
   *  its id wherever it lives. */
  diskPath?: string;
  /** The composer attachment id this chip was encoded from — the key of its
   *  `.context/attachments/<id>/` record (provenance: the
   *  graph is append-only, so the record outlives the chip, the queue row,
   *  and the send). Absent on pre-2026-08 rows; deliberately NOT reused by
   *  edit-in-place reconstruction, whose fresh `att-edit-` ids are what keep
   *  a sent record safe from later composer lifecycles. */
  attachmentId?: string;
}

/** One ordered piece of a user message — text, an inline file/folder/
 *  selection mention pill, or an inline image/text attachment pill — used to
 *  render a sent bubble exactly as it was composed. */
export type MessageContentSegment =
  | { type: "text"; text: string }
  | {
      type: "mention";
      label: string;
      path: string;
      kind: "file" | "folder" | "selection";
    }
  | {
      type: "attachment";
      name: string;
      mimeType: string;
      kind: "image" | "text" | "file";
      /** Optional presentation group. Every member remains an independent
       * attachment, readable by clients that do not understand grouping. */
      group?: { id: string; name: string };
      delivery?: "reference";
      size?: number;
      /** Legacy data URL for images persisted by older clients. */
      thumbnailUri?: string;
      /** Disk-backed attachment reference. Older rows may name a `local/` or
       *  `shared/` scope; reads resolve the record by its id. */
      diskPath?: string;
      designFrame?: MessageDesignFrame;
      /** Stable context-graph record id. */
      attachmentId?: string;
    };

export interface AgentToolMessage {
  childSessionId?: string;
  /** A withdrawn result remains unresolved until a new native result arrives. */
  resultRetracted?: boolean;
  resultRevision?: number;
  id: string;
  kind: "tool";
  toolCallId: string;
  display?: "quiet";
  /** The vendor's own id for this call (Claude tool_use id, Codex itemId) —
   *  see ToolCall.nativeToolCallId. Blocking-question requests reference the
   *  native id, so renderers match `toolCallId` OR this when correlating. */
  nativeToolCallId?: string;
  title: string;
  toolKind: string | undefined;
  status: "pending" | "in_progress" | "completed" | "failed";
  content?: ToolCall["content"];
  resourceLinks?: ResourceLinkContent[];
  locations?: ToolCall["locations"];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** Optional grouping key. Tool calls sharing a mergeKey
   *  collapse at render time — the most recent renders, predecessors
   *  surface as "+N more" history under it. The store keeps every
   *  message; shadowing is a render-time concern only. */
  mergeKey?: string;
  /** When a subagent (Claude `Task`/`Agent` tool)
   *  is in flight, the child events the subagent emits carry the parent
   *  Task's toolCallId here. The renderer hides children from the
   *  top-level timeline and shows them indented inside the parent
   *  SubagentCard's expanded body. */
  parentToolId?: string;
  createdAt: number;
  updatedAt: number;
  /** Time of the first terminal status. Unlike updatedAt, this never changes
   *  when late output/stamp metadata lands, so a live completion feed can keep
   *  an already-revealed row in place. Absent on legacy persisted rows. */
  settledAt?: number;
}

// Semantically distinct message variants the registry dispatches to
// purpose-built cards (ThinkingBlock, PlanPanel, QuestionCard, SubagentCard,
// ErrorNotice). The renderer registry's `unknown` fallback catches anything
// unhandled, so drift never silently disappears.

/** Streaming reasoning content from the agent. Replaces the
 *  AgentTextMessage(role="thought") indirection. Dedicated thought events map
 *  agent_thought_chunk events here so the ThinkingBlock renderer
 *  can show duration / token-count / collapse-by-default semantics
 *  separate from regular agent text. */
export interface AgentThinkingMessage {
  id: string;
  kind: "thinking";
  text: string;
  createdAt: number;
  messageId?: string;
  /** Total elapsed thinking time when this chunk arrived; populated
   *  on the final chunk for the duration badge. */
  durationMs?: number;
  /** True for agents that emit `redacted_thinking` content blocks
   *  (Anthropic). Renderer shows a stub. */
  redacted?: boolean;
}

/** Clarifying question awaiting a user reply. Two flavours:
 *  - native_tool: the agent emitted a structured ask-tool call
 *    (Claude AskUserQuestion). The agent process is blocked;
 *    reply via `tool_result`.
 *  - inferred: the agent's turn ended with what looks like a
 *    question (heuristic). Reply is a normal next-turn user prompt. */
export interface AgentQuestionMessage {
  id: string;
  kind: "question";
  source: "native_dialog" | "native_rpc" | "native_tool" | "inferred_from_text";
  /** The originating tool-call id, so the durable record can co-locate/dedupe
   *  with the timeline tool card. */
  toolCallId?: string;
  /** UI resolver key — matches the in-flight QuestionRequest.questionId. */
  questionId?: string;
  /** Vendor correlation id for replay dedup (see QuestionRequest). */
  nativeRequestId?: string;
  questions: AgentQuestionField[];
  /** True iff the agent process is paused awaiting reply. */
  blocking: boolean;
  createdAt: number;
}

export interface AgentQuestionField {
  /** Per-question id (matches the in-flight QuestionSpec.id). */
  id: string;
  prompt: string;
  /** Short label (≤16 chars per the native tool specs). Optional. */
  header?: string;
  inputType: "choice" | "multi_choice" | "text" | "yesno";
  options?: Array<{
    id: string;
    label: string;
    description?: string;
    preview?: string;
  }>;
  placeholder?: string;
  /** Render the free-text "Other" / "Type something…" row. */
  allowOther?: boolean;
  /** Masked input (Codex isSecret); value never logged. */
  secret?: boolean;
  /** undefined until the user submits; then the read-only answered state. The
   *  per-field answer replaces the old message-level `answer` so a reload shows
   *  the answered form, not a blank one. */
  answer?: { selectedOptionIds: string[]; freeText?: string };
}

/** Banner marking a mode switch in the timeline. Phase, permission,
 *  and tier are the three orthogonal axes.
 *  Triggered by user toggle, by the agent autonomously (Claude
 *  ExitPlanMode), or by adapter-emitted current_mode_update
 *  notifications. */
export interface AgentModeSwitchMessage {
  id: string;
  kind: "mode_switch";
  axis: "phase" | "permission" | "tier";
  from: string;
  to: string;
  source: "user" | "agent";
  /** Plan content from Claude's ExitPlanMode tool, or rationale
   *  from an agent-emitted mode switch. Optional. */
  reason?: string;
  /** True for Claude's ExitPlanMode (a permission-gated switch).
   *  Renderer shows the approve/reject UI inline. */
  requiresApproval?: boolean;
  createdAt: number;
}

/** Boundary marker for a subagent block (Claude Task).
 *  The matching tool call still appears as AgentToolMessage; this
 *  message anchors the start/end of the nested transcript so the
 *  renderer can indent or fold it as one unit. */
export interface AgentSubagentMessage {
  id: string;
  kind: "subagent";
  marker: "start" | "end";
  subagentId: string;
  /** Parent tool-call id linking this subagent to its trigger. */
  parentToolId: string;
  description?: string;
  /** Set on the "end" marker — renderer collapses to a one-line
   *  "Subagent X · summary" card when present. */
  summary?: string;
  createdAt: number;
}

/** Free-standing error notice — distinct from a tool that failed
 *  (which surfaces on AgentToolMessage.status). Used for adapter-
 *  level errors (Codex API rejections, transport hiccups, etc.)
 *  that don't belong inside a tool card. */
export interface AgentErrorNoticeMessage {
  cloud?: import("./cloud-failure").CloudFailure;
  parentToolId?: string;
  id: string;
  kind: "error_notice";
  severity: "warning" | "error";
  message: string;
  display?: "quiet";
  rawMessage?: string;
  turnFailure?: { turnId: string; kind: string };
  retryAt?: number;
  limitResetsAt?: number;
  failureKind?: string;
  /** Diagnostics only; see ErrorNoticeUpdate.failureReason. */
  failureReason?: string;
  /** True while the provider is retrying automatically within the live turn. */
  recoverable: boolean;
  /** Adapter-side error code for click-through to docs. */
  code?: string;
  providerBinary?: import("./provider-notice-policy").ProviderBinaryOverride;
  createdAt: number;
}

export type AgentMessage = { turnId?: string } & (
  | AgentTextMessage
  | AgentToolMessage
  | AgentThinkingMessage
  | AgentQuestionMessage
  | AgentModeSwitchMessage
  | AgentSubagentMessage
  | AgentErrorNoticeMessage
  | AgentUnknownMessage);

export interface AgentUnknownMessage {
  id: string;
  kind: "unknown";
  createdAt: number;
  rawPayload: unknown;
  parentToolId?: string;
  userTurn?: { steeredTurnId?: string };
}

export type AgentUserTurnMessage = AgentTextMessage | (AgentUnknownMessage & {
  userTurn: NonNullable<AgentUnknownMessage["userTurn"]>;
});

export function isUserTurnMessage(message: AgentMessage | null | undefined): message is AgentUserTurnMessage {
  return (message?.kind === "text" && message.role === "user") ||
    (message?.kind === "unknown" && message.userTurn != null);
}

export function userTurnSteeredId(message: AgentUserTurnMessage): string | undefined {
  return message.kind === "text" ? message.steeredTurnId : message.userTurn.steeredTurnId;
}

export type StoredAgentMessageSource = "local" | "cloud";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown) => typeof value === "number" && Number.isFinite(value);
/** ErrorNoticeUpdate.failureReason: closed classes only, so a notice never carries provider text through it. A stored
 * row is not rejected for it: that would turn the person's failure notice into an unknown row. */
const FAILURE_REASON = /^reason=[a-z][a-z0-9_]{0,63}(?: (?:name|native_code|status|signal|exit|method)=[A-Za-z0-9_.:-]{1,64}){0,6}$/;
const optionalStrings = (value: Record<string, unknown>, keys: string[]) => keys.every(key => value[key] == null || isString(value[key]));
const optionalNumbers = (value: Record<string, unknown>, keys: string[]) => keys.every(key => value[key] == null || isNumber(value[key]));
const optionalArray = (value: unknown, valid: (item: unknown) => boolean) => value == null || Array.isArray(value) && value.every(valid);

function isAttachment(value: unknown): boolean {
  return isRecord(value) && isString(value.name) && isString(value.mimeType) &&
    isString(value.kind) && ["image", "text", "file"].includes(value.kind) &&
    optionalStrings(value, ["thumbnailUri", "diskPath", "attachmentId"]) && (value.size == null || isNumber(value.size)) &&
    (value.group == null || isRecord(value.group) && isString(value.group.id) && isString(value.group.name));
}

export function isContent(value: unknown): value is import("./agent-events").ContentBlock {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "text": return isString(value.text);
    case "image": case "audio": return isString(value.data) && isString(value.mimeType);
    case "resource_link": return isString(value.uri) && isString(value.name) && optionalStrings(value, ["description", "mimeType", "title"]);
    case "resource": return isRecord(value.resource) && isString(value.resource.uri) &&
      (isString(value.resource.text) || isString(value.resource.blob));
    default: return false;
  }
}

export function isToolContent(value: unknown): value is import("./agent-events").ToolCallContent {
  if (!isRecord(value)) return false;
  switch (value.type) {
    case "content": return isContent(value.content);
    case "diff": return isString(value.path) && isString(value.newText) && optionalStrings(value, ["oldText"]);
    case "terminal": return isString(value.terminalId);
    default: return false;
  }
}

function isQuestionField(value: unknown): boolean {
  return isRecord(value) && isString(value.id) && isString(value.prompt) &&
    isString(value.inputType) && ["choice", "multi_choice", "text", "yesno"].includes(value.inputType) &&
    optionalStrings(value, ["header", "placeholder"]) &&
    optionalArray(value.options, option => isRecord(option) && isString(option.id) && isString(option.label) && optionalStrings(option, ["description", "preview"])) &&
    (value.answer == null || isRecord(value.answer) && Array.isArray(value.answer.selectedOptionIds) &&
      value.answer.selectedOptionIds.every(isString) && optionalStrings(value.answer, ["freeText"]));
}

function hasValidQuestionStamp(rawOutput: unknown): boolean {
  if (!isRecord(rawOutput) || rawOutput.zerosQuestion == null) return true;
  const stamp = rawOutput.zerosQuestion;
  return isRecord(stamp) && (stamp.outcome === "answered" || stamp.outcome === "declined" || stamp.outcome === "skipped") &&
    optionalStrings(stamp, ["summary"]) &&
    optionalArray(stamp.answers, answer => isRecord(answer) && isString(answer.prompt) && isString(answer.value));
}

function isModelSettings(value: unknown): boolean {
  return isRecord(value) && optionalStrings(value, ["effort"]) &&
    (value.fast == null || typeof value.fast === "boolean");
}

function isModelFallback(value: unknown): boolean {
  return isRecord(value) && (value.provider === "claude" || value.provider === "codex" || value.provider === "cursor") &&
    isString(value.toModel) && optionalStrings(value, ["fromModel", "scope", "reason"]) &&
    (value.fromSettings == null || isModelSettings(value.fromSettings)) &&
    (value.toSettings == null || isModelSettings(value.toSettings));
}

function isTurnSummary(value: unknown): boolean {
  return isRecord(value) && optionalStrings(value, ["agentId", "summary", "stopReason", "status"]) &&
    optionalNumbers(value, ["ord", "startedAt", "endedAt"]) &&
    optionalArray(value.files, file => isRecord(file) && isString(file.path) &&
      isString(file.status) && isNumber(file.additions) && isNumber(file.deletions) && optionalStrings(file, ["oldPath"])) &&
    optionalArray(value.commits, isString) && (value.usage == null || isTurnUsage(value.usage)) &&
    (value.run == null || isRecord(value.run) && optionalStrings(value.run, ["model", "effort"]) && optionalNumbers(value.run, ["apiDurationMs"]));
}

function isTurnUsage(value: unknown): boolean {
  const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
  return isRecord(value) && optionalNumbers(value, [...tokenFields, "reasoningTokens", "totalCostUsd", "accountingVersion", "revision"]) &&
    optionalStrings(value, ["costKind"]) && optionalArray(value.perModel, model =>
      isRecord(model) && isString(model.model) && optionalNumbers(model, [...tokenFields, "costUsd"]));
}

function isLocalChatRef(ref: unknown): boolean {
  return isRecord(ref) && isString(ref.chatId) && isString(ref.title) && isString(ref.link) && optionalStrings(ref, ["agentId"]);
}

function isStoredMessageShape(message: unknown, source: StoredAgentMessageSource): message is AgentMessage {
  if (!isRecord(message) || !isString(message.id) || !message.id || !isNumber(message.createdAt) ||
      message.updatedAt != null && !isNumber(message.updatedAt) ||
      !optionalStrings(message, ["parentToolId", "messageId"])) return false;
  switch (message.kind) {
    case "text": return isString(message.text) && (message.role === "user" || message.role === "agent" || message.role === "thought" || message.role === "system") &&
      optionalArray(message.attachments, isAttachment) && optionalArray(message.segments, segment => {
        if (!isRecord(segment)) return false;
        if (segment.type === "attachment") return isAttachment(segment);
        if (segment.type === "text") return isString(segment.text);
        return segment.type === "mention" && isString(segment.label) && isString(segment.path) && isString(segment.kind) && ["file", "folder", "selection"].includes(segment.kind);
      }) && optionalStrings(message, ["retryText", "steeredTurnId", "autoAction"]) &&
      (message.authRecovery == null || isRecord(message.authRecovery) && isString(message.authRecovery.text)) &&
      (message.recoveryFailure == null || isRecord(message.recoveryFailure) && isString(message.recoveryFailure.kind) && isString(message.recoveryFailure.message)) &&
      (message.modelFallback == null || isModelFallback(message.modelFallback)) &&
      (message.display === undefined || message.display === "quiet") &&
      (message.wakeupNotice == null || isRecord(message.wakeupNotice) && optionalStrings(message.wakeupNotice, ["source", "reason"]) &&
        (message.wakeupNotice.scheduledFor == null || isNumber(message.wakeupNotice.scheduledFor))) &&
      (message.turnSummary == null || isTurnSummary(message.turnSummary)) &&
      [message.localFrom, message.localNote].every(ref => ref == null || isRecord(ref) && isLocalChatRef(ref) &&
        optionalStrings(ref, ["status", "reason", "failureKind", "cardId", "cardKind", "cardTitle"]) &&
        optionalArray(ref.alsoStopped, item => isRecord(item) && isLocalChatRef(item) && optionalStrings(item, ["status", "reason", "failureKind"])));
    case "thinking": return isString(message.text);
    case "tool": return isString(message.title) &&
      (source === "local" ? optionalStrings(message, ["toolCallId", "status"]) :
        isString(message.toolCallId) && isString(message.status) && ["pending", "in_progress", "completed", "failed"].includes(message.status)) &&
      optionalStrings(message, ["toolKind", "nativeToolCallId", "mergeKey", "childSessionId"]) && optionalArray(message.content, isToolContent) &&
      (message.display === undefined || message.display === "quiet") &&
      optionalArray(message.locations, location => isRecord(location) && isString(location.path) && (location.line == null || isNumber(location.line))) &&
      optionalArray(message.resourceLinks, link => isRecord(link) && link.type === "resource_link" && isContent(link)) &&
      hasValidQuestionStamp(message.rawOutput);
    case "question": return Array.isArray(message.questions) && message.questions.every(isQuestionField) &&
      isString(message.source) && ["native_dialog", "native_rpc", "native_tool", "inferred_from_text"].includes(message.source) && typeof message.blocking === "boolean";
    case "mode_switch": return isString(message.from) && isString(message.to) &&
      isString(message.axis) && ["phase", "permission", "tier"].includes(message.axis) && isString(message.source) && ["user", "agent"].includes(message.source) && optionalStrings(message, ["reason"]);
    case "subagent": return isString(message.subagentId) && isString(message.parentToolId) &&
      isString(message.marker) && ["start", "end"].includes(message.marker) && optionalStrings(message, ["description", "summary"]);
    case "error_notice": return isString(message.message) && isString(message.severity) && ["warning", "error"].includes(message.severity) &&
      typeof message.recoverable === "boolean" && optionalStrings(message, ["code", "failureKind", "failureReason", "rawMessage"]);
    case "unknown": return Object.hasOwn(message, "rawPayload") &&
      (message.userTurn == null || isRecord(message.userTurn) && optionalStrings(message.userTurn, ["steeredTurnId"]));
    // Local caches historically kept future/legacy kinds for registry fallback.
    default: return source === "local" && isString(message.kind);
  }
}

/** Keep an invalid saved row inspectable without putting it through a typed renderer. */
export function normalizeStoredAgentMessage(rawPayload: unknown, id: string, createdAt: number, kind?: string,
  source: StoredAgentMessageSource = "cloud"): AgentMessage {
  let payload = rawPayload;
  if (source === "local" && isRecord(rawPayload)) {
    // Older imports may only have a timestamp in the SQLite envelope.
    const missingCreatedAt = !isNumber(rawPayload.createdAt);
    const invalidUpdatedAt = rawPayload.updatedAt !== undefined && !isNumber(rawPayload.updatedAt);
    if (missingCreatedAt || invalidUpdatedAt) {
      const normalized = { ...rawPayload };
      if (missingCreatedAt) normalized.createdAt = createdAt;
      if (invalidUpdatedAt) delete normalized.updatedAt;
      payload = normalized;
    }
  }
  const matchKind = source === "cloud" && !!kind;
  if (isStoredMessageShape(payload, source) && payload.id === id && (!matchKind || payload.kind === kind)) return payload;
  const parentToolId = isRecord(rawPayload) && isString(rawPayload.parentToolId) ? rawPayload.parentToolId : undefined;
  const unknown: AgentUnknownMessage = { id, createdAt, kind: "unknown", rawPayload, ...(parentToolId ? { parentToolId } : {}) };
  if ((!matchKind || kind === "text") && isRecord(rawPayload) &&
      rawPayload.id === id && rawPayload.kind === "text" && rawPayload.role === "user") {
    unknown.userTurn = isString(rawPayload.steeredTurnId) ? { steeredTurnId: rawPayload.steeredTurnId } : {};
  }
  return unknown;
}

export function decodeStoredAgentMessage(row: { msgId: string; kind: string; createdAt: number; payload: string },
  source?: StoredAgentMessageSource): AgentMessage {
  let rawPayload: unknown;
  try {
    rawPayload = JSON.parse(row.payload);
  } catch {
    rawPayload = row.payload;
  }
  return normalizeStoredAgentMessage(rawPayload, row.msgId, row.createdAt, row.kind, source);
}

/** Durable resolution record on a question tool message's rawOutput (key
 *  `zerosQuestion`), driving the ANSWERED / DECLINED / SKIPPED / STOPPED states after the
 *  composer card is gone. The renderer stamps optimistically on submit, and the
 *  adapters emit a synthetic update on settle, so the engine-persisted
 *  transcript carries it across reloads and devices. */
export interface QuestionRecordStamp {
  outcome: "answered" | "declined" | "skipped";
  /** The turn was stopped with the question open (skipped only). */
  stopped?: true;
  /** Nobody answered before it ran out (skipped only). */
  timedOut?: true;
  /** One-line flat summary of the answers (answered only). */
  summary?: string;
  /** Per-question answers so the expanded record can pair each question with
   *  what the user picked/typed (answered only). */
  answers?: QuestionRecordAnswer[];
  /** What was asked, one line for each question, when it wasn't answered: a form's fields by their own names. */
  asked?: string[];
  /** Set for an MCP server's form: who asked, and its message above the fields. */
  form?: { server?: string; host?: string; message?: string };
}

/** `value` is all of it in one line, for clients that read nothing else. The rest says the same in its parts. */
export interface QuestionRecordAnswer {
  prompt: string;
  value: string;
  /** A form field's own name. `prompt` holds the form's whole text before it. */
  label?: string;
  /** The choices that were picked, by their labels. */
  chosen?: string[];
  /** What was typed. */
  own?: string;
  /** The question was left out. */
  none?: true;
  /** There is an answer, and it is a secret. It is nowhere in this record. */
  hidden?: true;
}

/** Build the durable stamp for a settled question from its request + outcome.
 *  Option ids are mapped back to labels; free-text rides along verbatim. */
export function buildQuestionStamp(
  request: import("./agent-events").QuestionRequest,
  outcome: import("./agent-events").QuestionOutcome,
): QuestionRecordStamp {
  const form = request.mcpForm && Object.keys(request.mcpForm).length > 0 ? { form: request.mcpForm } : {};
  if (outcome.outcome !== "answered") {
    const asked = { asked: request.questions.map((q) => q.mcpField?.label ?? q.prompt), ...form };
    return outcome.outcome === "declined" ? { outcome: "declined", ...asked }
      : { outcome: "skipped", ...(outcome.stopped && { stopped: true }), ...(outcome.timedOut && { timedOut: true }), ...asked };
  }
  const byId = new Map(outcome.answers.map((a) => [a.questionId, a]));
  const answers = request.questions.map((q) => {
    const a = byId.get(q.id), selected = a?.selectedOptionIds ?? [], own = a?.freeText;
    const field = q.mcpField ? { label: q.mcpField.label } : {};
    const none = selected.every((id) => id === MCP_OPTIONAL_OMIT_ID) && own === undefined ? { none: true as const } : undefined;
    if (q.secret && a) {
      return { prompt: q.prompt, value: "(secret answer hidden)", ...field, ...(none ?? { hidden: true as const }) };
    }
    const labels = selected.map(
      (id) => q.options.find((o) => o.id === id)?.label ?? id,
    );
    const value = own === undefined ? labels : [...labels, own.length > 0 ? own : "(empty string)"];
    return {
      prompt: q.prompt, value: value.join(", ") || "(no answer)", ...field,
      ...(none ?? { ...(labels.length > 0 && { chosen: labels }), ...(own !== undefined && { own }) }),
    };
  });
  return {
    outcome: "answered",
    summary: answers.map((a) => a.value).join(" · "),
    answers,
    ...form,
  };
}

/** Read a stamp back off a tool message's rawOutput. Null when the question
 *  hasn't been stamped (still awaiting, or a pre-stamp legacy record). */
export function readQuestionStamp(
  rawOutput: unknown,
): QuestionRecordStamp | null {
  if (!rawOutput || typeof rawOutput !== "object") return null;
  const stamp = (rawOutput as Record<string, unknown>).zerosQuestion;
  if (!stamp || typeof stamp !== "object") return null;
  const outcome = (stamp as Record<string, unknown>).outcome;
  if (
    outcome !== "answered" &&
    outcome !== "declined" &&
    outcome !== "skipped"
  ) {
    return null;
  }
  return readableStamp(stamp as Record<string, unknown>) as unknown as QuestionRecordStamp;
}

const isStrings = (value: unknown) => Array.isArray(value) && value.every(isString);
const isSet = (value: unknown) => value === true;
/** The record itself, or a copy without the parts that aren't what they should be. */
function withReadable(record: Record<string, unknown>, parts: Record<string, (value: unknown) => boolean>): Record<string, unknown> {
  const broken = Object.keys(parts).filter((part) => record[part] !== undefined && !parts[part]!(record[part]));
  return broken.length === 0 ? record : Object.fromEntries(Object.entries(record).filter(([part]) => !broken.includes(part)));
}
/** Of a damaged row, a card still shows what was asked and answered. */
function readableStamp(stamp: Record<string, unknown>): Record<string, unknown> {
  const read = withReadable(stamp, { stopped: isSet, timedOut: isSet, asked: isStrings, form: isRecord, answers: (value) => Array.isArray(value) && value.every(isRecord) });
  const form = read.form && withReadable(read.form as Record<string, unknown>, { server: isString, host: isString, message: isString });
  const answers = (read.answers as Record<string, unknown>[] | undefined)?.map((answer) =>
    withReadable(answer, { label: isString, chosen: isStrings, own: isString, none: isSet, hidden: isSet }));
  const same = form === read.form && (answers ?? []).every((answer, i) => answer === (read.answers as unknown[])[i]);
  return same ? read : { ...read, ...(form !== undefined && { form }), ...(answers && { answers }) };
}

const isPlainObject = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === "object" && !Array.isArray(x);

/** Merge a tool_call_update's rawOutput, which normally replaces the
 *  message's. A question message's `zerosQuestion` stamp and the vendor's
 *  tool_result land milliseconds apart in either order, so the stamp is carried
 *  from whichever side has it (next wins on conflict) and a stamp-only update
 *  overlays the existing output. */
function mergeRawOutput(prev: unknown, next: unknown): unknown {
  if (next === undefined || next === null) return prev;
  const prevStamp = isPlainObject(prev) ? prev.zerosQuestion : undefined;
  const nextStamp = isPlainObject(next) ? next.zerosQuestion : undefined;
  const stamp = nextStamp ?? prevStamp;
  if (stamp === undefined) return next;
  // Stamp-only update (the adapter's synthetic settle record) → overlay onto
  // the existing output rather than replacing it.
  if (
    isPlainObject(next) &&
    Object.keys(next).length === 1 &&
    nextStamp !== undefined &&
    isPlainObject(prev)
  ) {
    return { ...prev, zerosQuestion: stamp };
  }
  if (isPlainObject(next)) {
    return { ...next, zerosQuestion: stamp };
  }
  // Non-object vendor output (a bare string/array) — keep it under `output`
  // so neither the vendor result nor the stamp is lost.
  return { output: next, zerosQuestion: stamp };
}

/** Links are independent late metadata, keyed by resource identity and bounded
 * separately from the tool body retained in the canonical row. */
function mergeResourceLinks(previous: ResourceLinkContent[] | undefined, incoming: ResourceLinkContent[] | undefined): ResourceLinkContent[] | undefined {
  if (!incoming?.length) return previous;
  const links = new Map((previous ?? []).map(link => [link.uri, link]));
  for (const link of incoming.slice(0, 50)) {
    if (link?.type === "resource_link" && typeof link.uri === "string" && typeof link.name === "string") links.set(link.uri, link);
  }
  return [...links.values()].slice(0, 128);
}

function isSettledToolStatus(status: AgentToolMessage["status"]): boolean {
  return status === "completed" || status === "failed";
}

export function applyUpdate(
  messages: AgentMessage[],
  notification: SessionNotification,
): AgentMessage[] {
  const next = foldUpdate(messages, notification);
  if (notification.turnId && next.length > messages.length) {
    for (let index = messages.length; index < next.length; index++) next[index] = { ...next[index], turnId: notification.turnId };
  }
  return next;
}

function foldUpdate(messages: AgentMessage[], notification: SessionNotification): AgentMessage[] {
  const upd = notification.update;
  const retiredParent = "parentToolId" in upd && upd.parentToolId
    ? messages.some((m) => m.kind === "text" && m.retractedToolCallId === upd.parentToolId)
    : false;
  if (retiredParent && upd.sessionUpdate !== "message_parent_update") return messages;
  switch (upd.sessionUpdate) {
    case "user_message_recorded": {
      // Engine-recorded whole row: insert by id, never coalesce. A row a
      // provider echo already adopted keeps its native messageId.
      const message = upd.message;
      if (!message || message.kind !== "text" || message.role !== "user" || typeof message.id !== "string" || !message.id)
        return messages;
      const index = messages.findIndex((m) => m.id === message.id);
      if (index < 0) return [...messages, message];
      const previous = messages[index]!;
      if (previous.kind === "unknown") return messages;
      const next = [...messages];
      next[index] = previous.kind === "text" && previous.messageId !== undefined && message.messageId === undefined
        ? { ...message, messageId: previous.messageId }
        : message;
      return next;
    }
    case "wakeup_notice": {
      if (!upd.noticeId || (upd.source !== "loop_wakeup" && upd.source !== "schedule_wakeup" && upd.source !== "provider_activity")) return messages;
      const messageId = `wakeup-${upd.noticeId}`;
      if (messages.some(message => message.id === messageId || (message.kind === "text" && message.messageId === messageId))) return messages;
      const info: WakeupNoticeInfo = {
        source: upd.source,
        ...(upd.turnId ? { turnId: upd.turnId } : {}),
        ...(typeof upd.reason === "string" && upd.reason.trim() ? { reason: upd.reason.trim() } : {}),
        ...(typeof upd.scheduledFor === "number" && Number.isFinite(upd.scheduledFor) && upd.scheduledFor > 0 && upd.scheduledFor <= 8.64e15 ? { scheduledFor: upd.scheduledFor } : {}),
      };
      return [...messages, { id: messageId, messageId, kind: "text", role: "agent", phase: "commentary",
        text: wakeupNoticeText(info), wakeupNotice: info, createdAt: Date.now() }];
    }
    case "model_fallback": {
      const messageId = `model-fallback-${upd.noticeId}`;
      const { provider, fromModel, toModel, scope, reason, fromSettings, toSettings } = upd;
      const info: ModelFallbackInfo = {
        provider, fromModel, toModel, scope, reason,
        ...(fromSettings ? { fromSettings } : {}),
        ...(toSettings ? { toSettings } : {}),
      };
      const index = messages.findIndex((m) => m.kind === "text" && m.messageId === messageId);
      if (index >= 0) {
        const previous = messages[index] as AgentTextMessage;
        if (previous.retracted || (previous.display === upd.display && JSON.stringify(previous.modelFallback) === JSON.stringify(info) && (!upd.parentToolId || upd.parentToolId === previous.parentToolId))) return messages;
        const next = [...messages];
        next[index] = { ...previous, text: modelFallbackText(info), modelFallback: info, display: upd.display, updatedAt: Date.now(), parentToolId: upd.parentToolId ?? previous.parentToolId };
        return next;
      }
      return [...messages, { id: messageId, messageId, kind: "text", role: "agent", phase: "commentary",
        text: modelFallbackText(info), modelFallback: info, ...(upd.display ? { display: upd.display } : {}),
        parentToolId: upd.parentToolId, createdAt: Date.now() }];
    }
    case "user_message_chunk": {
      // Speculative dedup: sendPrompt() adds the user's bubble before the round-trip,
      // and agents may echo the prompt back as a user_message_chunk. When the last
      // message is a user bubble with no engine messageId yet, adopt the engine's id
      // instead of adding a duplicate. Replay is unaffected: it fills only from
      // translator events and finishes before the first live prompt.
      const last = messages[messages.length - 1];
      const incomingId =
        typeof upd.messageId === "string" ? upd.messageId : undefined;
      if (
        last &&
        last.kind === "text" &&
        last.role === "user" &&
        last.messageId === undefined &&
        incomingId !== undefined
      ) {
        const adopted: AgentTextMessage = {
          ...(last as AgentTextMessage),
          messageId: incomingId,
        };
        return [...messages.slice(0, -1), adopted];
      }
      return appendText(messages, "user", upd.content, incomingId);
    }
    case "agent_message_chunk": {
      // `messageId` is `string | null | undefined`; null means no engine id yet.
      const id = upd.messageId ?? undefined;
      const display = upd.moderation;
      const content = display && display.mode !== "show" ? { type: "text" as const, text: moderationNotice(display) } : upd.content;
      const parentToolId = upd.parentToolId ?? undefined;
      const result = appendText(messages, "agent", content, id, undefined, parentToolId,
        undefined, upd.phase ?? undefined, display ? "replace" : upd.textMode, notification.turnId);
      if (!id || (!display && !upd.codexPlanReady)) return result;
      const index = result.findIndex(m => m.kind === "text" && m.role === "agent" && m.messageId === id &&
        m.parentToolId === parentToolId && (m.turnId === undefined || m.turnId === notification.turnId));
      if (index < 0) return result;
      const target = result[index] as AgentTextMessage;
      if (target.retracted || (target.moderation && target.moderation.mode !== "show")) return result;
      const next = [...result];
      next[index] = { ...target, ...(display ? { moderation: display } : {}), ...(upd.codexPlanReady ? { codexPlanReady: true as const } : {}) };
      return next;
    }
    case "agent_thought_chunk":
      return appendText(
        messages,
        "thought",
        upd.content,
        upd.messageId ?? undefined,
        upd.redacted ?? undefined,
        upd.parentToolId ?? undefined,
        upd.durationMs ?? undefined,
        undefined,
        upd.textMode,
        notification.turnId,
      );
    case "tool_call": {
      const tc = upd as unknown as ToolCall & { sessionUpdate: "tool_call" };
      if (messages.some((m) => m.kind === "text" && m.retractedToolCallId === tc.toolCallId)) return messages;
      const status = tc.status ?? "pending";
      const at = typeof tc.at === "number" ? tc.at : Date.now();
      const msg: AgentToolMessage = {
        id: `tool-${tc.toolCallId}`,
        kind: "tool",
        toolCallId: tc.toolCallId,
        ...(tc.display === "quiet" ? { display: tc.display } : {}),
        ...(tc.childSessionId ? { childSessionId: tc.childSessionId } : {}),
        nativeToolCallId: tc.nativeToolCallId ?? undefined,
        title: tc.title ?? tc.toolCallId,
        toolKind: tc.kind ?? undefined,
        status,
        content: tc.content ?? undefined,
        locations: tc.locations ?? undefined,
        rawInput: tc.rawInput,
        rawOutput: tc.rawOutput,
        mergeKey: tc.mergeKey ?? undefined,
        parentToolId: tc.parentToolId ?? undefined,
        // Replay carries the original event time via `at`; live turns omit
        // it so we stamp now. Keeps resumed-chat durations accurate.
        createdAt: at,
        updatedAt: at,
        ...(isSettledToolStatus(status) ? { settledAt: at } : {}),
      };
      return [...messages, msg];
    }
    case "tool_call_update": {
      const upd2 = upd as unknown as ToolCallUpdate & {
        sessionUpdate: "tool_call_update";
      };
      return messages.map((m) => {
        if (m.kind !== "tool" || m.toolCallId !== upd2.toolCallId) return m;
        const status = upd2.status ?? m.status;
        const updatedAt = typeof upd2.at === "number" ? upd2.at : Date.now();
        // Claude resumes one stable Background Task row for a new run. Its
        // previous result and settlement time belong to the completed run.
        const reopenedTask = m.toolKind === "background_task" &&
          status === "in_progress" && isSettledToolStatus(m.status);
        return {
          ...m,
          status,
          ...(upd2.display === "quiet" ? { display: upd2.display } : {}),
          resultRetracted: upd2.status === "completed" || upd2.status === "failed" ? false : m.resultRetracted,
          ...(upd2.childSessionId ? { childSessionId: upd2.childSessionId } : {}),
          nativeToolCallId: upd2.nativeToolCallId ?? m.nativeToolCallId,
          title: upd2.title ?? m.title,
          toolKind: upd2.kind ?? m.toolKind,
          content: upd2.content ?? (reopenedTask ? undefined : m.content),
          resourceLinks: m.resultRetracted || reopenedTask ? undefined : mergeResourceLinks(m.resourceLinks, upd2.resourceLinks),
          locations: upd2.locations ?? m.locations,
          rawInput: upd2.rawInput ?? m.rawInput,
          rawOutput: mergeRawOutput(reopenedTask ? undefined : m.rawOutput, upd2.rawOutput),
          mergeKey: upd2.mergeKey ?? m.mergeKey,
          updatedAt,
          settledAt:
            reopenedTask ? undefined : (m.settledAt ??
            (isSettledToolStatus(status) ? updatedAt : undefined)),
        };
      });
    }
    case "message_parent_update": {
      const ids = new Set(upd.messageIds);
      let changed = false;
      const next = messages.map((message) => {
        if (message.kind === "unknown") return message;
        const key = message.kind === "tool" ? message.toolCallId
          : message.kind === "text" ? message.messageId : message.id;
        if (!key || !ids.has(key) || ("parentToolId" in message && message.parentToolId === upd.parentToolId)) return message;
        changed = true;
        return { ...message, parentToolId: upd.parentToolId };
      });
      if (retiredParent) return applyUpdate(next, { ...notification, update: {
        sessionUpdate: "message_retraction", messageIds: [upd.parentToolId],
      } });
      return changed ? next : messages;
    }
    case "message_retraction": {
      const ids = new Set(upd.messageIds);
      const inTurn = (message: AgentMessage) => !notification.turnId || message.turnId === notification.turnId;
      const children = new Map<string, AgentMessage[]>();
      for (const m of messages) {
        if (!inTurn(m) || !("parentToolId" in m) || !m.parentToolId) continue;
        const siblings = children.get(m.parentToolId) ?? [];
        siblings.push(m);
        children.set(m.parentToolId, siblings);
      }
      // A replaced owner must not leave its children orphaned at the root.
      // Persist payload-free tombstones for every descendant, including late
      // attribution to an owner that was already withdrawn.
      const retiredIds = new Set<string>();
      const owners = [...ids];
      const visited = new Set<string>();
      for (let i = 0; i < owners.length; i++) {
        const owner = owners[i];
        if (visited.has(owner)) continue;
        visited.add(owner);
        for (const child of children.get(owner) ?? []) {
          retiredIds.add(child.id);
          if (child.kind === "tool") owners.push(child.toolCallId);
        }
      }
      let changed = false;
      const next = messages.map((m): AgentMessage => {
        if (m.kind === "unknown" || !inTurn(m)) return m;
        const key = m.kind === "tool" ? m.toolCallId : m.kind === "text" ? m.messageId : undefined;
        if ((!retiredIds.has(m.id) && (!key || !ids.has(key))) || (m.kind === "text" && (m.retracted || m.role === "user"))) return m;
        changed = true;
        return { id: m.id, kind: "text", role: m.kind === "text" ? m.role : "agent", text: "", retracted: true,
          ...(m.turnId ? { turnId: m.turnId } : {}),
          ...("parentToolId" in m && m.parentToolId ? { parentToolId: m.parentToolId } : {}),
          messageId: m.kind === "text" ? m.messageId : undefined,
          ...(m.kind === "tool" ? { retractedToolCallId: m.toolCallId } : {}),
          createdAt: m.createdAt, updatedAt: Date.now(),
        };
      });
      return changed ? next : messages;
    }
    case "tool_result_retraction": {
      const ids = new Set(upd.toolCallIds);
      let changed = false;
      const next = messages.map((m): AgentMessage => {
        if (m.kind !== "tool" || !ids.has(m.toolCallId) || m.resultRetracted) return m;
        changed = true;
        return { ...m, content: undefined, resourceLinks: undefined, rawOutput: undefined, status: "pending", settledAt: undefined,
          resultRetracted: true, resultRevision: (m.resultRevision ?? 0) + 1, updatedAt: Date.now() };
      });
      return changed ? next : messages;
    }
    // Mode / commands updates are handled at the provider level
    // (they change session slots other than `messages`), so skip here.
    case "current_mode_update":
    case "session_config_options_update":
    case "available_commands_update":
    case "turn_state":
      return messages;
    case "mode_switch": {
      // Append a banner message to the timeline. Distinct
      // from current_mode_update (which patches session.currentModeId);
      // the banner is what the user sees as a transcript record.
      const m = upd as unknown as ModeSwitchUpdate;
      const at = typeof m.at === "number" ? m.at : Date.now();
      const banner: AgentModeSwitchMessage = {
        id: `mode-${at}-${m.to}`,
        kind: "mode_switch",
        axis: m.axis,
        from: m.from ?? "",
        to: m.to,
        source: m.source,
        reason: m.reason,
        createdAt: at,
      };
      return [...messages, banner];
    }
    case "error_notice": {
      // One compact timeline row per adapter-level notice (transient retry,
      // transport warning, API rejection). Keyed by noticeId so a replayed
      // stream folds onto the same row instead of duplicating.
      const n = upd as unknown as import("./agent-events").ErrorNoticeUpdate;
      if (!n.noticeId || !n.message) return messages;
      const id = `notice-${n.noticeId}`;
      if (messages.some((m) => m.id === id)) return messages;
      const providerBinary = parseProviderBinaryOverride(n.providerBinary);
      const notice: AgentErrorNoticeMessage = {
        id,
        kind: "error_notice",
        severity: n.severity === "error" ? "error" : "warning",
        message: n.message,
        ...(n.display === "quiet" ? { display: n.display } : {}),
        ...(typeof n.rawMessage === "string" ? { rawMessage: n.rawMessage } : {}),
        ...(n.turnFailure ? { turnFailure: n.turnFailure } : {}),
        ...(Number.isSafeInteger(n.retryAt) && n.retryAt! > 0 ? { retryAt: n.retryAt } : {}),
        ...(Number.isSafeInteger(n.limitResetsAt) && n.limitResetsAt! > 0 ? { limitResetsAt: n.limitResetsAt } : {}),
        ...(n.failureKind ? { failureKind: n.failureKind } : {}),
        ...(typeof n.failureReason === "string" && FAILURE_REASON.test(n.failureReason) ? { failureReason: n.failureReason } : {}),
        ...(n.cloud ? { cloud: n.cloud } : {}),
        ...(providerBinary ? { providerBinary } : {}),
        recoverable: n.recoverable === true,
        code: n.code,
        ...(n.parentToolId ? { parentToolId: n.parentToolId } : {}),
        createdAt: typeof n.at === "number" ? n.at : Date.now(),
      };
      return [...messages, notice];
    }
    default:
      return messages;
  }
}

const FALLBACK_EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultracode: "Ultracode",
  persistent: "Persistent",
};

/** "Extra High Fast" for a settings summary; null when it names nothing. */
export function modelSettingsText(
  settings: ModelSettingsSummary | undefined,
  effortLabel: (effort: string) => string = (effort) => FALLBACK_EFFORT_LABELS[effort] ?? effort,
): string | null {
  const parts = [
    settings?.effort ? effortLabel(settings.effort) : null,
    settings?.fast ? "Fast" : null,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** Readable fallback for persisted status; only the renderer formats due time. */
export function wakeupNoticeText(info: WakeupNoticeInfo, formatTime?: (timestamp: number) => string): string {
  if (info.source === "provider_activity") return "Agent resumed work";
  const loop = info.source === "loop_wakeup";
  if (!info.reason) return loop ? "Woke up on schedule" : "Scheduled task started";
  // A known task keeps its name even when its next due time is unknown.
  const label = `${loop ? "Woke up for" : "Scheduled task"} “${info.reason}”`;
  return formatTime && info.scheduledFor !== undefined ? `${label} · due ${formatTime(info.scheduledFor)}` : label;
}

/** Plain transcript narration for a fallback. `model` and `fromModel` are
 *  display labels when the caller has the curated catalog, else wire ids. */
export function modelFallbackText(
  info: ModelFallbackInfo,
  model = info.toModel,
  fromModel: string | null = info.fromModel,
  effortLabel?: (effort: string) => string,
): string {
  if (info.provider === "codex" && info.reason === "cybersecurity")
    return `Model fallback to ${model} because of a cybersecurity-related safety check`;
  if (info.reason === "unavailable" && fromModel)
    return `Model fallback to ${model} because ${fromModel} isn't available for this account`;
  if (info.reason === "settings") {
    const ran = modelSettingsText(info.toSettings, effortLabel);
    const refused = modelSettingsText(info.fromSettings, effortLabel);
    const provider = info.provider === "cursor" ? "Cursor" : info.provider === "codex" ? "Codex" : "Claude";
    return `Model fallback to ${model} ${ran ?? "default settings"} because ${provider} rejected ${refused ?? "the selected settings"}`;
  }
  return info.scope === "session" ? `Model switched to ${model}` : `Model fallback used ${model}`;
}

function appendText(
  messages: AgentMessage[],
  role: AgentMessageRole,
  content: { type?: string; text?: string } | undefined,
  messageId: string | undefined,
  redacted?: boolean,
  parentToolId?: string,
  durationMs?: number,
  phase?: AgentMessagePhase,
  textMode?: "replace",
  turnId?: string,
): AgentMessage[] {
  if (!content || content.type !== "text" || typeof content.text !== "string") {
    return messages;
  }
  const chunkText = content.text;
  const hasTextOwner = (m: AgentMessage): m is AgentTextMessage =>
    m.kind === "text" && m.role === role && m.turnId === turnId &&
    m.parentToolId === parentToolId && sameMessageId(m.messageId, messageId);
  // A restricted answer keeps its notice; later deltas or replays never restore the text.
  if (messageId && messages.some(m => hasTextOwner(m) && (m.retracted || (m.moderation && m.moderation.mode !== "show")))) return messages;

  // A provider's completed item can correct or shorten earlier deltas. Match
  // the exact owner/id, even when a concurrent tool split it into fragments.
  // Keep the first row's identity and leave unrelated rows referentially stable.
  if (textMode === "replace" && messageId) {
    let found = false;
    let changed = false;
    const next = messages.flatMap<AgentMessage>((message) => {
      if (!hasTextOwner(message)) return [message];
      // Persistence upserts changed rows. Blank an obsolete legacy fragment
      // under its original id so reopening cannot resurrect the stale text.
      if (found) {
        if (!message.text) return [message];
        changed = true;
        return [{ ...message, text: "" }];
      }
      found = true;
      if (message.text === chunkText && (!phase || message.phase === phase)) return [message];
      changed = true;
      return [
        {
          ...message,
          text: chunkText,
          updatedAt: Date.now(),
          ...(phase ? { phase } : {}),
        },
      ];
    });
    if (found) return changed ? next : messages;
  }

  // Completion notifications can carry metadata without text (thinking
  // duration, or a Codex phase disclosed only by item/completed). They may
  // arrive after a tool row, so the target is not necessarily the trailing
  // message. Update the exact durable message in place and never materialize
  // an empty assistant bubble.
  if (chunkText.length === 0) {
    let targetIndex = -1;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]!;
      if (hasTextOwner(message)) {
        targetIndex = index;
        break;
      }
    }
    if (targetIndex < 0) return messages;
    const target = messages[targetIndex] as AgentTextMessage;
    const next = [...messages];
    next[targetIndex] = {
      ...target,
      ...(redacted ? { redacted: true } : {}),
      ...(typeof durationMs === "number" && Number.isFinite(durationMs)
        ? { durationMs: Math.max(0, durationMs) }
        : {}),
      ...(phase ? { phase } : {}),
    };
    return next;
  }

  // Keyed deltas update their exact role/id/parent even across interleaved
  // tools. A fresh id starts a new row. Legacy unkeyed deltas coalesce only
  // with another unkeyed trailing row of the same role and parent.
  const targetIndex = messageId
    ? messages.findIndex(hasTextOwner)
    : messages.length - 1;
  const last = messages[targetIndex];
  if (last && hasTextOwner(last)) {
    return [
      ...messages.slice(0, targetIndex),
      {
        ...last,
        text: last.text + chunkText,
        updatedAt: Date.now(),
        // Once a message has been flagged redacted (any block in it),
        // keep the flag set — Anthropic interleaves redacted/plain
        // blocks within a single thinking message and we want the
        // composite to render as redacted.
        ...(redacted ? { redacted: true } : {}),
        ...(typeof durationMs === "number" && Number.isFinite(durationMs)
          ? { durationMs: Math.max(0, durationMs) }
          : {}),
        ...(phase ? { phase } : {}),
      },
      ...messages.slice(targetIndex + 1),
    ];
  }

  return [
    ...messages,
    {
      id: `${role}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: "text",
      role,
      text: chunkText,
      createdAt: Date.now(),
      messageId,
      ...(redacted ? { redacted: true } : {}),
      ...(parentToolId ? { parentToolId } : {}),
      ...(typeof durationMs === "number" && Number.isFinite(durationMs)
        ? { durationMs: Math.max(0, durationMs) }
        : {}),
      ...(phase ? { phase } : {}),
    },
  ];
}

function sameMessageId(a: string | undefined, b: string | undefined): boolean {
  // Both undefined → coalesce (legacy behavior). Both set + equal → coalesce.
  // One set, one not → DON'T coalesce (treat as separate messages, since
  // the engine started identifying messages mid-conversation).
  if (a === undefined && b === undefined) return true;
  return a === b;
}
export { searchableMessageText, literalMessageSearch, messageSearchInput, MessageSearchIndex, MessageSearchError, boundMessageSearchHits } from "./message-search";
export type { MessageSearchDatabase, MessageSearchHit } from "./message-search";
