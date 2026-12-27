import { distinctProviderLog, quietProviderNotice } from "@zeros/protocol/provider-notice-policy";
import { boundedStructuredOutput } from "../shared/tool-content";
// ──────────────────────────────────────────────────────────
// @cursor/sdk SDKMessage → SessionNotification translator
// ──────────────────────────────────────────────────────────
//
// The SDK streams typed `SDKMessage` objects from `run.stream()`; this maps
// them onto Zeros' canonical SessionUpdate vocabulary the engine owns, so
// the renderer is unchanged.
//
// The SDK's tool shape (`{ call_id, name, status, args, result }`) is
// cleaner than the CLI's (`{ tool_call: { <name>: {...} } }`), so the
// tool-kind / merge-key / todo / subagent helpers port directly. Tool
// NAMES are assumed to match the CLI's `*ToolCall` vocabulary; unknown
// names degrade to a generic "other" card. The installed tool-type inventory
// test requires a reviewed disposition for every SDK tool, including generic
// computerUse events.
//
// Text/thought chunks share an id within one uninterrupted segment. A new
// tool or a change of role starts another segment so final replies retain
// their position after working narration in the shared exact-id reducer.
// ──────────────────────────────────────────────────────────

import { createHash, randomUUID } from "node:crypto";
import { CURSOR_HOST_COMMAND } from "./host-calls";
import { CursorTextReconciliation } from "./text-reconciliation";

import type {
  ContentBlock,
  SessionNotification,
  StopReason,
} from "../../types";
import { agentIdFromTranscriptPath } from "./subagent-transcript";
import type { ChildTranscriptIdentity, TranscriptCapture } from "./subagent-transcript-reader";
import type {
  NormalizedSubagentStep,
  ParsedSubagentTranscript,
} from "./subagent-transcript";
import {
  cursorToolResultContent,
  cursorToolResultValue,
  cursorToolStatus,
  unreportedToolOutput,
} from "./tool-result";
import type { CursorToolStatus } from "./tool-result";

type SubagentToolStep = Extract<NormalizedSubagentStep, { type: "tool" }>;
interface SubagentFlushOptions {
  readFinal?: boolean;
  canReadFinal?: () => boolean;
  ownsUpdates?: () => boolean;
}

/** A stuck filesystem request must never strand a completed provider turn. */
async function transcriptDeadline<T>(work: Promise<T>, deadline: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), Math.max(0, deadline - Date.now()));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
interface SubagentState {
  toolCallId: string;
  agentId?: string;
  transcriptPath?: string;
  result?: unknown;
  hasTranscript?: boolean;
  /** The public taskUpdate lane owns live children when available. Do not
   * append an independently identified file snapshot to that same feed. */
  native?: CursorSdkTranslator;
  /** Source + native ID (ordinal only for old records without IDs). Retained
   * until flush so later results update the original row instead of duplicating it. */
  tools: Map<string, { toolCallId: string; step: SubagentToolStep }>;
  text?: Map<string, { messageId: string; text: string; final?: boolean }>;
}

type ToolKind =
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
  | "task"
  | "mcp"
  | "question"
  | "other";

type Emit = (notification: SessionNotification) => void;

/** Minimal structural views of the SDKMessage variants we consume. Kept
 *  local (not imported from @cursor/sdk) so the engine bundle never hard-
 *  depends on the SDK's type exports — the runtime feeds plain objects. */
interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input?: unknown;
}
interface TextBlock {
  type: "text";
  text: string;
}
interface SdkMsg {
  type: string;
  subtype?: string;
  call_id?: string;
  name?: string;
  status?: string;
  args?: unknown;
  result?: unknown;
  truncated?: { args?: boolean; result?: boolean };
  text?: string;
  thinking_duration_ms?: number;
  message?: { role?: string; content?: Array<TextBlock | ToolUseBlock> };
}

export interface CursorSdkTranslatorOptions {
  sessionId: string;
  emit: Emit;
  compactionTrigger?: "auto" | "manual";
  /** The selected model's context window, when Cursor has confirmed one.
   *  Present only on the root run's translator: each completed model call
   *  then publishes the context gauge's reading. */
  contextWindow?: () => number | undefined;
  /** Coalesce live shell output per tool row (cloud relays every update). */
  shellOutputIntervalMs?: number;
  onUnknown?: (event: unknown) => void;
  readSubagentTranscript?: (child: ChildTranscriptIdentity, final: boolean) => Promise<TranscriptCapture>;
  /** Legacy checkpoint injection for callers without the asynchronous reader.
   * Used only when native child deltas are absent; native identity and owned
   * file validation remain the loader's responsibility. */
  loadSubagentTranscript?: (
    subagentAgentId: string,
  ) => ParsedSubagentTranscript | null;
  /** Reads a subagent transcript at an EXACT path — used when the task result
   *  hands us `value.transcriptPath` (the SDK's own pointer, more reliable than
   *  reconstructing it from the cwd slug). */
  loadSubagentTranscriptByPath?: (
    path: string,
  ) => ParsedSubagentTranscript | null;
  /** Optional diagnostic sink (adapter → onAgentStderr). One line per subagent
   *  at flush so a path/timing miss is visible without spamming on every poll. */
  onLog?: (message: string) => void;
  /** The server Cursor named for each MCP call that returned a result without
   *  an error. Cursor reports no MCP connection status, so this is the only
   *  evidence that one of its servers connected. */
  onMcpToolSucceeded?: (server: string) => void;
}

export class CursorSdkTranslator {
  private readonly sessionId: string;
  private readonly emit: Emit;
  private readonly onLog: (message: string) => void;
  private readonly onUnknown?: (event: unknown) => void;

  private readonly turnPrefix = randomUUID();
  private messageSequence = 0;
  private activeText: { role: "text" | "thought"; id: string } | undefined;
  /** SDK call_id (or assistant tool_use block id) → Zeros toolCallId. */
  private readonly toolCallIds = new Map<string, string>();
  /** Ids we've already opened an in_progress card for (so the assistant
   *  block + the tool_call message don't double-emit a start). */
  private readonly opened = new Set<string>();
  private readonly toolRecords = new Map<string, {
    name: string;
    status: CursorToolStatus | "in_progress";
    rawOutput?: unknown;
    snapshot?: string;
  }>();
  /** task call_id → the subagent's agentId (carried on the task tool args),
   *  captured when the task opens so we can locate its transcript on
   *  completion (the completed message may not echo args). */
  private readonly subagentAgentIds = new Map<string, string>();
  private readonly childResults = new Map<string, { agentId?: string; background: boolean }>();
  /** Per-task state is discarded after the final transcript read. */
  private readonly subagents = new Map<string, SubagentState>();
  private subagentsFlushed = false;
  private subagentsClosing = false;
  private subagentPoll?: Promise<void>;
  private subagentFlush?: Promise<void>;
  private readonly readSubagentTranscript?: CursorSdkTranslatorOptions["readSubagentTranscript"];
  private readonly loadSubagentTranscript?: (
    subagentAgentId: string,
  ) => ParsedSubagentTranscript | null;
  private readonly loadSubagentTranscriptByPath?: (
    path: string,
  ) => ParsedSubagentTranscript | null;
  private readonly onMcpToolSucceeded?: (server: string) => void;
  /** MCP call_id → the server its running frame named; completions can omit args. */
  private readonly mcpCallServers = new Map<string, string>();

  private hasSeenTerminal = false;
  private hasSeenError = false;
  private hasSeenAssistantText = false;
  private readonly text = new CursorTextReconciliation((update) => this.emit({ sessionId: this.sessionId, update }));
  private readonly seenSteps = new WeakSet<object>();
  private readonly unboundToolSteps: Array<{ callId: string; key: string; inputKey: string }> = [];
  private readonly toolStepClaims = new Set<string>();
  private readonly toolStepKeys = new Map<string, string>();
  private readonly toolStepInputs = new Map<string, string>();
  private readonly anonymousToolIds = new Set<string>();
  private readonly deferredToolSteps: Array<{ key: string; message: SdkMsg }> = [];
  private runIdentity: { agentId: string; runId?: string } | undefined;
  // Summary frames have no item ID. Correlate the ordered lifecycles in each
  // native delivery lane, so buffered stream mirrors cannot reopen a callback's
  // completed row or settle a later compaction in the same run.
  private readonly summaryLanes = { stream: { index: -1, running: false }, delta: { index: -1, running: false } };
  private readonly summaries: Array<{ id: string; status: "in_progress" | "completed" | "failed"; fallback?: boolean }> = [];
  private readonly compactionTrigger: "auto" | "manual";
  private readonly contextWindow?: () => number | undefined;
  private readonly shellOutputIntervalMs: number;
  /** Live stdout/stderr per native shell call, bounded, until it completes. */
  private readonly shellOutput = new Map<string, { text: string; timer?: ReturnType<typeof setTimeout> }>();
  private errorMessage: string | null = null;
  private lastStopReason: StopReason = "end_turn";

  constructor(opts: CursorSdkTranslatorOptions) {
    this.sessionId = opts.sessionId;
    this.emit = opts.emit;
    this.onUnknown = opts.onUnknown;
    this.onLog = distinctProviderLog(opts.onLog);
    this.readSubagentTranscript = opts.readSubagentTranscript;
    this.loadSubagentTranscript = opts.loadSubagentTranscript;
    this.loadSubagentTranscriptByPath = opts.loadSubagentTranscriptByPath;
    this.onMcpToolSucceeded = opts.onMcpToolSucceeded;
    this.compactionTrigger = opts.compactionTrigger ?? "auto";
    this.contextWindow = opts.contextWindow;
    this.shellOutputIntervalMs = opts.shellOutputIntervalMs ?? 0;
  }

  get sawTerminal(): boolean {
    return this.hasSeenTerminal;
  }
  /** True once an in-band `status:'ERROR'|'EXPIRED'` message has been seen.
   *  The adapter throws a classified failure when this is set (unless the
   *  user cancelled), so a failed turn never reports as a clean end_turn. */
  get sawError(): boolean {
    return this.hasSeenError;
  }
  /** Whether this turn emitted any visible assistant text. Cursor's stream can
   *  occasionally finish without an assistant event even though wait().result
   *  contains the complete final answer; the adapter uses this to apply that
   *  result only as a non-duplicating fallback. */
  get sawAssistantText(): boolean {
    return this.hasSeenAssistantText;
  }
  /** Error detail from the in-band ERROR/EXPIRED status message
   *  (SDKStatusMessage.message), when the CLI provided one — so the adapter
   *  surfaces the real reason instead of a generic "run error", and
   *  classifyCursorSdkError can route auth/rate-limit/expired correctly. */
  get errorDetail(): string | null {
    return this.errorMessage;
  }
  private terminalErrorCode: string | undefined;
  get terminalFailure(): { message?: string; code?: string } | null {
    return this.errorMessage || this.terminalErrorCode
      ? { message: this.errorMessage ?? undefined, code: this.terminalErrorCode }
      : null;
  }
  /** A later run can report a background child's result. Neither a
   * parent completion nor a reused call or child id alone is sufficient. */
  reconcileUnfinishedChildren(pending: Set<string>): void {
    for (const [callId, tool] of this.toolRecords) {
      if (mapToolKind(tool.name) !== "task") continue;
      const result = this.childResults.get(callId);
      const key = JSON.stringify([callId, result?.agentId ?? this.subagentAgentIds.get(callId)]);
      if (result?.background || tool.status === "in_progress" || tool.status === "pending") pending.add(key);
      else if (result) pending.delete(key);
    }
  }

  get stopReason(): StopReason {
    return this.lastStopReason;
  }

  bindRunIdentity(agentId: string, runId: string | undefined): void {
    this.runIdentity = { agentId, runId };
  }

  acceptsMessage(raw: unknown): boolean {
    if (!isObj(raw) || !this.runIdentity) return true;
    return (typeof raw.agent_id !== "string" || raw.agent_id === this.runIdentity.agentId) &&
      (!this.runIdentity.runId || typeof raw.run_id !== "string" || raw.run_id === this.runIdentity.runId);
  }

  feed(raw: unknown): void {
    if (!this.acceptsMessage(raw)) return;
    if (!isObj(raw) || typeof raw.type !== "string") {
      this.onUnknown?.(raw);
      return;
    }
    const msg = raw as unknown as SdkMsg;
    switch (msg.type) {
      case "system":
        // init — nothing to surface (model/tools captured by the adapter).
        break;
      case "user":
        // Echo of our own prompt — Zeros already renders it locally.
        break;
      case "assistant":
        this.onAssistant(msg);
        break;
      case "tool_call":
        this.text.streamToolBoundary();
        this.bindToolStep(msg);
        this.onToolCall(msg);
        break;
      case "thinking":
        this.onThinking(msg);
        break;
      case "status":
        this.onStatus(msg);
        break;
      case "summary":
        if (msg.status === "running" || msg.status === "completed" || msg.status === "error") {
          this.onSummary("stream", msg.status, raw.fallback === true);
        } else this.onUnknown?.(raw);
        break;
      case "usage": {
        // SDK usage is emitted once at each native turn end. Its callback may
        // already have finalized that report while the stream was buffered.
        // Scope the boundary to stream-owned text, not counts or equal token
        // totals: lost/delayed mirrors must not close a newer callback turn.
        if (isObj(raw.usage) && this.text.endStreamTurn()) {
          this.activeText = undefined;
        }
        break;
      }
      case "task":
        // This is a summary, not a child-identity/terminal contract. Live
        // details arrive through taskUpdate or owned transcript checkpoints.
        break;
      case "request":
        // Interactive approval request through the permission round trip.
        break;
      default:
        this.onUnknown?.(raw);
    }
  }

  /** Native incremental lifecycle. Completed steps and stream mirrors are
   * reconciled individually within this run; a callback never disables a
   * whole category of later stream events. */
  feedDelta(raw: unknown): void {
    if (!isObj(raw) || typeof raw.type !== "string") {
      this.onUnknown?.(raw);
      return;
    }
    switch (raw.type) {
      case "text-delta": {
        if (typeof raw.text !== "string" || raw.text.length === 0) return;
        this.hasSeenAssistantText = true;
        this.text.delta(this.messageIdFor("text"), "text", raw.text);
        return;
      }
      case "thinking-delta": {
        if (typeof raw.text !== "string" || raw.text.length === 0) return;
        this.text.delta(this.messageIdFor("thought"), "thought", raw.text);
        return;
      }
      case "thinking-completed": {
        const duration = finiteNonNegative(raw.thinkingDurationMs);
        if (duration === undefined) return;
        this.text.thinkingDuration(duration, "delta");
        return;
      }
      case "tool-call-delta":
        this.onSubagentDelta(raw);
        return;
      case "tool-call-started":
      case "partial-tool-call":
      case "tool-call-completed": {
        if (typeof raw.callId !== "string" || !isObj(raw.toolCall)) return;
        const tool = raw.toolCall;
        if (typeof tool.type !== "string") return;
        const message: SdkMsg = {
          type: "tool_call",
          call_id: raw.callId,
          name: tool.type,
          status:
            raw.type === "tool-call-completed"
              ? isFailureResult(tool.result, tool.type)
                ? "error"
                : "completed"
              : "running",
          args: tool.args,
          result: tool.result,
        };
        this.bindToolStep(message);
        this.onToolCall(message, raw.type === "partial-tool-call");
        if (raw.type === "partial-tool-call") {
          const toolCallId = this.toolCallIds.get(raw.callId);
          if (toolCallId && this.toolRecords.get(raw.callId)?.status === "in_progress") {
            this.emit({
              sessionId: this.sessionId,
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId,
                status: "in_progress",
                rawInput: safeToolInput(tool.type, tool.args, false),
              },
            });
          }
        }
        return;
      }
      case "shell-tool-call-delta":
        this.onShellOutput(raw);
        return;
      case "model-call-completed":
        this.onModelCallCompleted(raw);
        return;
      case "turn-ended":
        this.settleShellOutput();
        this.text.endTurn();
        this.activeText = undefined;
        return;
      case "summary-started":
        this.onSummary("delta", "running");
        return;
      case "summary-completed":
        this.onSummary("delta", raw.failed === true ? "error" : "completed", raw.fallback === true);
        return;
      // The summary text delta is private context, not assistant output.
      // step/summary/shell
      // lifecycle remains informational until Zeros has a common consumer.
      default:
        return;
    }
  }

  /** SDK 1.4+: every completed model call reports its prompt size. Native
   *  input already includes cache reads and writes, so it is the current
   *  context fill. Turn totals stay with turn-ended and the run result. */
  private onModelCallCompleted(raw: Record<string, unknown>): void {
    if (!this.contextWindow || !isObj(raw.usage)) return;
    const used = raw.usage.inputTokens;
    if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return;
    const size = this.contextWindow();
    this.emit({ sessionId: this.sessionId, update: {
      sessionUpdate: "usage_update", size: size !== undefined && size > 0 ? size : 0, used,
    } });
  }

  /** SDK 1.5 streams a running shell's stdout and stderr. Arrival order is
   *  kept, the text is capped like Codex's, and the completed result replaces
   *  it (onToolCall's update carries the final rawOutput). */
  private onShellOutput(raw: Record<string, unknown>): void {
    if (typeof raw.callId !== "string" || typeof raw.content !== "string" || !raw.content) return;
    const record = this.toolRecords.get(raw.callId);
    if (!record || record.status !== "in_progress" || !this.toolCallIds.has(raw.callId)) return;
    const entry = this.shellOutput.get(raw.callId) ?? { text: "" };
    if (entry.text.length >= MAX_STREAMED_SHELL_OUTPUT_CHARS) return;
    entry.text = (entry.text + raw.content).slice(0, MAX_STREAMED_SHELL_OUTPUT_CHARS);
    this.shellOutput.set(raw.callId, entry);
    if (this.shellOutputIntervalMs <= 0) {
      this.emitShellOutput(raw.callId);
      return;
    }
    entry.timer ??= setTimeout(() => {
      entry.timer = undefined;
      this.emitShellOutput(raw.callId as string);
    }, this.shellOutputIntervalMs);
  }

  private emitShellOutput(callId: string): void {
    const entry = this.shellOutput.get(callId), toolCallId = this.toolCallIds.get(callId);
    if (!entry || !toolCallId || this.toolRecords.get(callId)?.status !== "in_progress") return;
    this.emit({ sessionId: this.sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", rawOutput: entry.text,
    } });
  }

  /** A finished call (or turn) drops its live text and any pending flush. */
  private settleShellOutput(callId?: string): void {
    for (const [key, entry] of this.shellOutput) {
      if (callId !== undefined && key !== callId) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.shellOutput.delete(key);
    }
  }

  private onSummary(source: "stream" | "delta", status: "running" | "completed" | "error", fallback = false): void {
    if (this.subagentsClosing) return;
    const lane = this.summaryLanes[source];
    if (status === "running") {
      if (lane.running) return;
      lane.index++;
      lane.running = true;
    } else {
      if (lane.index < 0) lane.index = 0;
      lane.running = false;
    }
    let summary = this.summaries[lane.index];
    if (!summary) {
      summary = { id: `${this.turnPrefix}-compaction-${lane.index}`, status: "in_progress" };
      this.summaries[lane.index] = summary;
      this.activeText = undefined;
      this.text.streamToolBoundary();
      this.emit({ sessionId: this.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: summary.id, kind: "compaction",
        title: "Compacting..", status: "in_progress", rawInput: { trigger: this.compactionTrigger },
      } });
    }
    if (status === "running") return;
    if (summary.status !== "in_progress" && (!fallback || summary.fallback || summary.status === "failed")) return;
    summary.fallback = fallback;
    this.settleSummary(summary, status === "error" ? "Cursor could not compact the context; the conversation is unchanged." : undefined);
  }

  private settleSummary(summary: { id: string; status: "in_progress" | "completed" | "failed"; fallback?: boolean }, error?: string): void {
    summary.status = error ? "failed" : "completed";
    this.emit({ sessionId: this.sessionId, update: {
      sessionUpdate: "tool_call_update", toolCallId: summary.id, status: summary.status,
      title: error ? "Compaction failed" : "Context compacted",
      ...(error ? { rawOutput: { error } } : summary.fallback ? {
        rawOutput: { fallback: true },
        content: [{ type: "content", content: { type: "text", text: "Cursor saved a trimmed transcript because it could not generate a summary." } }],
      } : {}),
    } });
  }

  private onSubagentDelta(raw: Record<string, unknown>): void {
    if (this.subagentsClosing || this.subagentsFlushed ||
        typeof raw.callId !== "string" || !raw.callId.trim() || !isObj(raw.taskUpdate)) return;
    const update = raw.taskUpdate;
    // The installed SDK exposes one level of child deltas with these public
    // variants. Only usable content can claim the native feed; malformed or
    // empty updates must not suppress checkpoint fallback.
    switch (update.type) {
      case "text-delta":
      case "thinking-delta":
        if (typeof update.text !== "string" || !update.text) return;
        break;
      case "tool-call-started":
      case "partial-tool-call":
      case "tool-call-completed":
        if (typeof update.callId !== "string" || !update.callId.trim() ||
            !isObj(update.toolCall) || typeof update.toolCall.type !== "string" || !update.toolCall.type.trim()) return;
        break;
      case "thinking-completed":
        if (!this.subagents.get(raw.callId)?.native) return;
        break;
      default:
        return;
    }
    const record = this.toolRecords.get(raw.callId);
    if (record && (mapToolKind(record.name) !== "task" || record.status === "completed" || record.status === "failed")) return;
    this.openToolCard(raw.callId, "task", undefined);
    let entry = this.subagents.get(raw.callId);
    if (!entry) {
      entry = { toolCallId: this.ensureToolCallId(raw.callId), tools: new Map() };
      this.subagents.set(raw.callId, entry);
    }
    // Older/mixed transports may start with checkpoints. Keep that established
    // feed: callback text has no native message ID with which to replace it.
    if (entry.hasTranscript) return;
    entry.native ??= new CursorSdkTranslator({
      sessionId: this.sessionId,
      onLog: this.onLog,
      onMcpToolSucceeded: this.onMcpToolSucceeded,
      emit: (event) => {
        const value = event.update;
        this.emit({ ...event, update:
          value.sessionUpdate === "tool_call" || value.sessionUpdate === "agent_message_chunk" || value.sessionUpdate === "agent_thought_chunk"
            ? { ...value, parentToolId: value.parentToolId ?? entry.toolCallId }
            : value,
        });
      },
    });
    entry.native.feedDelta(update);
  }

  /** A completed step reconciles its partial callback/stream record. Tool
   * steps without native ids bind once their corresponding native call arrives. */
  feedStep(raw: unknown): void {
    if (!isObj(raw) || typeof raw.type !== "string") {
      this.onUnknown?.(raw);
      return;
    }
    if (this.seenSteps.has(raw)) return;
    this.seenSteps.add(raw);
    if (raw.type === "assistantMessage" || raw.type === "thinkingMessage") {
      const value = isObj(raw.message) ? raw.message : null;
      if (typeof value?.text !== "string") return;
      const role = raw.type === "assistantMessage" ? "text" : "thought";
      if (role === "text" && value.text) this.hasSeenAssistantText = true;
      this.text.step(this.messageIdFor(role), role, value.text, role === "thought" ? finiteNonNegative(value.thinkingDurationMs) : undefined);
      return;
    }
    if (raw.type === "toolCall" && isObj(raw.message)) {
      const tool = raw.message;
      if (typeof tool.type !== "string") return;
      const status = isFailureResult(tool.result, tool.type) ? "error" : "completed";
      const key = toolMirrorKey(tool.type, tool.args, tool.result, status);
      const inputKey = toolMirrorKey(tool.type, tool.args, undefined, "running");
      const isSubagent = mapToolKind(tool.type) === "task";
      const matches = [...this.toolStepKeys].filter(([id, value]) =>
        !this.anonymousToolIds.has(id) && !this.toolStepClaims.has(id) &&
        (isSubagent
          ? matchesCompletedSubagent(this.subagents.get(id), tool.result)
          : value === key || (this.toolRecords.get(id)?.status === "in_progress" && this.toolStepInputs.get(id) === inputKey)));
      const message: SdkMsg = { type: "tool_call", name: tool.type,
        status: cursorToolStatus(tool.type, tool.result) === "pending" ? "pending" : status,
        args: tool.args, result: tool.result };
      if (isSubagent && matches.length === 0 && [...this.subagents].some(([id, entry]) =>
        this.toolStepClaims.has(id) && matchesCompletedSubagent(entry, tool.result))) return;
      if (matches.length > 1 || (isSubagent && matches.length === 0)) {
        // Parallel identical calls are ambiguous until a native completion
        // arrives. A child callback must also wait when only one matching
        // prompt is visible: another child's native start may arrive later.
        const pending = isSubagent ? this.deferredToolSteps.find((entry) =>
          sameSubagentResult(entry.message.result, tool.result)) : undefined;
        if (pending) {
          pending.key = key;
          pending.message = message;
        } else {
          this.deferredToolSteps.push({ key, message });
        }
        return;
      }
      const callId = matches.length === 1 ? matches[0][0] : `step-${randomUUID()}`;
      this.toolStepClaims.add(callId);
      if (matches.length !== 1) {
        this.anonymousToolIds.add(callId);
        this.unboundToolSteps.push({ callId, key, inputKey });
      }
      this.onToolCall({ ...message, call_id: callId });
    }
  }

  /** Bind one anonymous completed-step row to its later native completion.
   * The match is consumed once; another identical native call remains distinct. */
  private bindToolStep(msg: SdkMsg): void {
    if (!msg.call_id) return;
    const key = toolMirrorKey(msg.name ?? "tool", msg.args, msg.result,
      msg.status === "error" || isFailureResult(msg.result, msg.name) ? "error" : "completed");
    const isSubagent = mapToolKind(msg.name ?? this.toolRecords.get(msg.call_id)?.name ?? "tool") === "task";
    this.toolStepKeys.set(msg.call_id, key);
    if (msg.args !== undefined) this.toolStepInputs.set(msg.call_id, toolMirrorKey(msg.name ?? "tool", msg.args, undefined, "running"));
    const deferred = msg.status === "running" ? -1 : this.deferredToolSteps.findIndex((entry) =>
      isSubagent ? sameSubagentResult(entry.message.result, msg.result) : entry.key === key);
    if (deferred >= 0) {
      this.deferredToolSteps.splice(deferred, 1);
      if (isSubagent) {
        // Replayed callback snapshots can precede the native completion too.
        for (let i = this.deferredToolSteps.length - 1; i >= 0; i--) {
          if (sameSubagentResult(this.deferredToolSteps[i].message.result, msg.result))
            this.deferredToolSteps.splice(i, 1);
        }
      }
      this.toolStepClaims.add(msg.call_id);
    }
    if (this.toolCallIds.has(msg.call_id)) return;
    if (isSubagent && msg.status === "running") return;
    const index = this.unboundToolSteps.findIndex((entry) => msg.status === "running" ? entry.inputKey === this.toolStepInputs.get(msg.call_id!) : entry.key === key);
    if (index < 0) return;
    const previousId = this.unboundToolSteps.splice(index, 1)[0].callId;
    const id = this.toolCallIds.get(previousId);
    const record = this.toolRecords.get(previousId);
    if (!id || !record) return;
    this.toolCallIds.set(msg.call_id, id);
    this.toolRecords.set(msg.call_id, record);
    this.toolRecords.delete(previousId);
    this.toolStepClaims.add(msg.call_id);
    this.opened.add(msg.call_id);
    this.emit({ sessionId: this.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: id, nativeToolCallId: msg.call_id } });
    const child = this.subagents.get(previousId);
    if (child) { this.subagents.set(msg.call_id, child); this.subagents.delete(previousId); }
  }

  recoverFinalAnswer(result: unknown): void {
    if (typeof result !== "string" || !result.trim()) return;
    this.activeText = undefined;
    this.text.final(this.messageIdFor("text"), result);
    this.hasSeenAssistantText = true;
  }

  private onThinking(msg: SdkMsg): void {
    const text = typeof msg.text === "string" ? msg.text : "";
    const duration = finiteNonNegative(msg.thinking_duration_ms);
    if (!text && duration === undefined) return;
    if (!text) {
      if (duration !== undefined) this.text.thinkingDuration(duration, "stream");
      return;
    }
    this.text.stream(this.messageIdFor("thought"), "thought", text, duration);
  }

  private onAssistant(msg: SdkMsg): void {
    const blocks = msg.message?.content;
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
        this.hasSeenAssistantText = true;
        this.text.stream(this.messageIdFor("text"), "text", block.text);
      } else if (block?.type === "tool_use" && typeof block.id === "string") {
        this.text.streamToolBoundary();
        this.bindToolStep({ type: "tool_call", call_id: block.id, name: block.name, args: block.input, status: "running" });
        this.openToolCard(block.id, block.name, block.input);
      }
    }
  }

  private onToolCall(reported: SdkMsg, partialArgs = false): void {
    const callId = typeof reported.call_id === "string" ? reported.call_id : null;
    if (!callId) return;
    const previous = this.toolRecords.get(callId);
    const msg = hostCommandCall(reported, previous?.name);
    const name = typeof msg.name === "string" ? msg.name : previous?.name ?? "tool";
    const args = msg.args ?? null;
    const result = msg.result;
    const rawInput = safeToolInput(name, args, msg.truncated?.args === true);
    const presentation = safeToolResult(
      name,
      result,
      msg.truncated?.result === true,
    );
    const mcpServer =
      mapToolKind(name) === "mcp" && !partialArgs && isObj(args) &&
      typeof args.providerIdentifier === "string" && args.providerIdentifier
        ? args.providerIdentifier
        : undefined;

    // The subagent's agentId rides on the task tool args — capture it now (the
    // completed message may not echo args) so we can find its transcript later.
    if (
      mapToolKind(name) === "task" &&
      !partialArgs && !msg.truncated?.args &&
      previous?.status !== "completed" && previous?.status !== "failed" &&
      isObj(args) &&
      typeof args.agentId === "string" &&
      args.agentId
    ) {
      this.subagentAgentIds.set(callId, args.agentId);
    }

    if (msg.status === "running") {
      if (previous?.status === "completed" || previous?.status === "failed") return;
      if (mcpServer) this.mcpCallServers.set(callId, mcpServer);
      this.openToolCard(callId, name, args);
      if (previous && args != null && !partialArgs) {
        this.emit({ sessionId: this.sessionId, update: {
          sessionUpdate: "tool_call_update", toolCallId: this.ensureToolCallId(callId),
          title: describeTool(name, args), rawInput,
          ...(name === CURSOR_HOST_COMMAND.name ? { kind: mapToolKind(name) } : {}),
        } });
      }
      // A native child ID permits live checkpoints. Prompt/recency hints do
      // not prove ownership, including within the same parent conversation.
      if (mapToolKind(name) === "task" && !this.subagentsFlushed) {
        const toolCallId = this.toolCallIds.get(callId);
        if (toolCallId && !this.subagents.has(callId)) {
          this.subagents.set(callId, {
            toolCallId,
            agentId: this.subagentAgentIds.get(callId),
            tools: new Map(),
          });
        } else {
          const entry = this.subagents.get(callId);
          const nativeAgentId = this.subagentAgentIds.get(callId);
          if (entry && nativeAgentId) entry.agentId = nativeAgentId;
        }
      }
      return;
    }

    // completed | error
    this.settleShellOutput(callId);
    const resultStatus = msg.status === "error"
      ? "failed"
      : cursorToolStatus(name, result, msg.status === "completed");
    // A successful launch/foreground-to-background handoff is not child
    // completion. Keep its existing Agent group active across parent replies.
    const status = resultStatus !== "failed" && mapToolKind(name) === "task" &&
      readTaskResultValue(result)?.isBackground === true ? "in_progress" : resultStatus;
    if ((previous?.status === "failed" && status !== "failed") ||
        (previous?.status === "completed" && (status === "pending" || status === "in_progress"))) return;
    const snapshot = createHash("sha256").update(stableMirrorJson({ name, status, rawInput, ...presentation })).digest("hex");
    if (previous?.snapshot === snapshot) return;
    this.toolRecords.set(callId, { name, status, rawOutput: presentation.rawOutput, snapshot });
    this.opened.add(callId);
    if (mapToolKind(name) === "mcp" && status !== "pending") {
      const server = mcpServer ?? this.mcpCallServers.get(callId);
      this.mcpCallServers.delete(callId);
      if (status === "completed" && server) this.onMcpToolSucceeded?.(server);
    }

    // A task result can be a completed child or a background launch receipt.
    // Native deltas carry live output; older transports use owned checkpoints.
    // Record the result now and defer final file capture until the run ends,
    // since reading at tool completion can race Cursor's transcript write.
    const isSubagent = mapToolKind(name) === "task";

    const existing = this.toolCallIds.get(callId);
    if (existing) {
      this.emit({
        sessionId: this.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: existing,
          ...(!this.anonymousToolIds.has(callId) ? { nativeToolCallId: callId } : {}),
          status,
          rawInput,
          rawOutput: presentation.rawOutput,
          ...(presentation.content ? { content: presentation.content } : {}),
        },
      });
      if (isSubagent) this.markSubagentDone(existing, callId, result);
      this.subagentAgentIds.delete(callId);
      return;
    }
    // No prior "running" — emit a one-shot completed card.
    this.activeText = undefined;
    this.text.boundary();
    const toolCallId = this.ensureToolCallId(callId);
    const mergeKey = computeMergeKey(name, args);
    this.emit({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        ...(!this.anonymousToolIds.has(callId) ? { nativeToolCallId: callId } : {}),
        title: describeTool(name, args),
        kind: mapToolKind(name),
        status,
        rawInput,
        rawOutput: presentation.rawOutput,
        ...(presentation.content ? { content: presentation.content } : {}),
        ...(mergeKey ? { mergeKey } : {}),
      },
    });
    if (isSubagent) this.markSubagentDone(toolCallId, callId, result);
    this.subagentAgentIds.delete(callId);
  }

  /** Record a finished subagent's result, agentId, and transcriptPath on its
   *  live entry (creating one if the task had no running leg), so
   *  flushSubagents() can emit the tail tool calls + narration + report. The
   *  Cursor task success result carries `value.{agentId,transcriptPath,
   *  finalMessage,toolCallCount}` — the most reliable source for all three. */
  private markSubagentDone(
    toolCallId: string,
    callId: string,
    result: unknown,
  ): void {
    if (this.subagentsFlushed) return;
    const value = readTaskResultValue(result);
    const agentId =
      (value && typeof value.agentId === "string" ? value.agentId : undefined) ??
      this.subagentAgentIds.get(callId);
    // An incomplete mirror of a launch receipt is not a terminal result.
    const launch = this.childResults.get(callId);
    if (value?.isBackground === true) {
      this.childResults.set(callId, { agentId, background: true });
    } else if (agentId && value?.agentId === agentId && value.isBackground === false &&
        (!launch || launch.agentId === agentId) && !this.anonymousToolIds.has(callId) &&
        this.toolRecords.get(callId)?.status === "completed" && isObj(result) &&
        (result.status === "success" || (isObj(result.result) && result.result.case === "success"))) {
      this.childResults.set(callId, { agentId, background: false });
    }
    const transcriptPath =
      value && typeof value.transcriptPath === "string"
        ? value.transcriptPath
        : undefined;
    const entry = this.subagents.get(callId);
    if (entry) {
      entry.result = result;
      // Only native task args/results can establish child ownership. A child
      // without these identities has not emitted any provisional rows.
      if (agentId) entry.agentId = agentId;
      if (transcriptPath) entry.transcriptPath = transcriptPath;
      if (entry.native && this.toolRecords.get(callId)?.status === "completed") {
        const report = completedTaskReport(result);
        if (report) entry.native.recoverFinalAnswer(report);
        entry.native.text.endTurn();
        entry.native.activeText = undefined;
      }
    } else {
      this.subagents.set(callId, {
        toolCallId,
        agentId,
        transcriptPath,
        tools: new Map(),
        result,
      });
    }
  }

  /** Reconcile native child checkpoints while the parent run is live. Prose,
   * thoughts and tools keep source order and identity across repeated polls. */
  pollSubagents(ownsUpdates: () => boolean = () => true): Promise<void> {
    if (this.subagentsClosing || this.subagentsFlushed) return Promise.resolve();
    if (this.subagentPoll) return this.subagentPoll;
    const poll = async () => {
      for (const entry of this.subagents.values()) {
        if (this.subagentsClosing || !ownsUpdates()) break;
        if (entry.native) continue;
        const identity = JSON.stringify([entry.agentId, entry.transcriptPath]);
        const parsed = await this.resolveSubagentFor(entry, false);
        if (!parsed || entry.native || this.subagentsClosing || !ownsUpdates() ||
            identity !== JSON.stringify([entry.agentId, entry.transcriptPath])) continue;
        this.syncSubagentTranscript(entry, parsed);
      }
    };
    this.subagentPoll = poll().finally(() => { this.subagentPoll = undefined; });
    return this.subagentPoll;
  }

  /** Finalize every subagent once the run has ended: reconcile the final
   * checkpoint and report without duplicating live text/tools. Clears the map. */
  flushSubagents(opts: SubagentFlushOptions = {}): Promise<void> {
    if (this.subagentFlush) return this.subagentFlush;
    this.subagentsClosing = true;
    this.subagentFlush = this.finishSubagents(opts);
    return this.subagentFlush;
  }

  private async finishSubagents(opts: SubagentFlushOptions): Promise<void> {
    const deadline = Date.now() + 2000;
    const canRead = () => opts.readFinal !== false && (opts.canReadFinal?.() ?? true);
    if (this.subagentPoll && canRead()) await transcriptDeadline(this.subagentPoll, deadline, undefined).catch(() => {});
    const ownsUpdates = opts.ownsUpdates ?? (() => true);
    if (!ownsUpdates()) { this.subagents.clear(); this.subagentsFlushed = true; return; }
    for (const summary of this.summaries) {
      if (summary.status === "in_progress") this.settleSummary(summary, "Cursor stopped before confirming context compaction completed.");
    }
    for (const { message } of this.deferredToolSteps.splice(0)) {
      const callId = `step-${randomUUID()}`;
      this.anonymousToolIds.add(callId);
      this.onToolCall({ ...message, call_id: callId });
    }
    for (const [callId, entry] of this.subagents) {
      if (entry.native) {
        // Mixed delivery can provide live tools but leave the answer only in
        // the final file. Recover just that report under the same owned child,
        // never a second copy of the file's text/tool timeline.
        if (canRead() && this.toolRecords.get(callId)?.status === "completed" &&
            !entry.native.text.hasFinalAnswer) {
          const identity = JSON.stringify([entry.agentId, entry.transcriptPath]);
          const unavailable = { steps: [], finalText: "", captureIssue: "unavailable" as const };
          const sub = Date.now() >= deadline ? unavailable
            : await transcriptDeadline(this.resolveSubagentFor(entry), deadline, unavailable);
          if (ownsUpdates() && canRead() && identity === JSON.stringify([entry.agentId, entry.transcriptPath])) {
            if (sub?.finalText && !sub.captureIssue) entry.native.recoverFinalAnswer(sub.finalText);
            if (sub?.captureIssue) this.emitSubagentCaptureIssue(entry.toolCallId, sub.captureIssue);
          }
        }
        if (ownsUpdates()) await entry.native.flushSubagents({ readFinal: false, ownsUpdates });
        continue;
      }
      const identity = JSON.stringify([entry.agentId, entry.transcriptPath]);
      const unavailable = { steps: [], finalText: "", captureIssue: "unavailable" as const };
      let sub = !canRead() ? null : Date.now() >= deadline ? unavailable
        : await transcriptDeadline(this.resolveSubagentFor(entry), deadline, unavailable);
      if (!canRead()) sub = null;
      if (!ownsUpdates() || identity !== JSON.stringify([entry.agentId, entry.transcriptPath])) continue;
      if (sub) {
        // Reconcile every result, including calls whose start was already
        // streamed. Source identity prevents cross-transcript ID collisions.
        const nativeReport = readTaskResultValue(entry.result)?.finalMessage;
        const toolOrdinal = this.syncSubagentTranscript(entry, sub,
          !sub.captureIssue || nativeReport === sub.finalText);
        const finalText = (sub.captureIssue && typeof nativeReport === "string" && nativeReport.trim() ? nativeReport : "") ||
          sub.finalText || extractResultText(entry.result);
        if (finalText) this.emitSubagentReport(entry.toolCallId, finalText);
        this.onLog?.(
          `[cursor-sdk] subagent ${entry.agentId ?? "?"}: ${toolOrdinal} tools, ${finalText.length}c report`,
        );
      } else {
        const finalText = extractResultText(entry.result);
        if (finalText) this.emitSubagentReport(entry.toolCallId, finalText);
        this.onLog?.(
          `[cursor-sdk] subagent ${entry.agentId ?? "?"}: no transcript/steps (check cwd-path / timing)`,
        );
      }
      if (sub?.captureIssue) {
        this.emitSubagentCaptureIssue(entry.toolCallId, sub.captureIssue);
      }
      // No result in the final snapshot is not evidence of success. Include
      // the same marker for a missing/unreadable final file after live polls.
      for (const { toolCallId, step } of entry.tools.values()) {
        if (step.status !== "pending") continue;
        this.emit({ sessionId: this.sessionId, update: {
          sessionUpdate: "tool_call_update", toolCallId, status: "pending",
          rawOutput: unreportedToolOutput(step.rawOutput),
        } });
      }
    }
    this.subagents.clear();
    this.subagentsFlushed = true;
    // This is the adapter's final read on completion, cancellation, or EOF.
    // Keep unresolved root tools honest too, including a task whose own result
    // never arrived. Completed IDs remain correlated for duplicate late frames.
    for (const [callId, record] of this.toolRecords) {
      if (record.status !== "pending" && record.status !== "in_progress") continue;
      if (isObj(record.rawOutput) && record.rawOutput._zerosToolCompletion === "unreported") continue;
      const toolCallId = this.toolCallIds.get(callId);
      if (!toolCallId) continue;
      record.status = "pending";
      record.rawOutput = unreportedToolOutput(record.rawOutput);
      this.emit({ sessionId: this.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId, status: "pending", rawOutput: record.rawOutput,
      } });
    }
  }

  private emitSubagentCaptureIssue(parentToolId: string, issue: "unavailable" | "truncated"): void {
    const message = issue === "truncated"
      ? "Subagent details were truncated."
      : "Some subagent details could not be loaded.";
    this.onLog(message);
    this.emit({ sessionId: this.sessionId,
      update: quietProviderNotice(`cursor-capture-${parentToolId}-${issue}`, message, parentToolId) });
  }

  private syncSubagentTool(
    entry: SubagentState,
    sourceAgentId: string | undefined,
    ordinal: number | string,
    step: SubagentToolStep,
  ): void {
    const key = JSON.stringify([
      sourceAgentId === undefined ? "conversation" : `transcript:${sourceAgentId}`,
      step.nativeToolCallId ? `id:${step.nativeToolCallId}` : `ordinal:${ordinal}`,
    ]);
    const previous = entry.tools.get(key);
    if (previous) {
      // A partial file read must not regress a terminal result or discard its
      // output. Retried native operations have their own tool IDs.
      if ((step.status === "pending" && previous.step.status !== "pending") ||
          (previous.step.status === "failed" && step.status !== "failed")) return;
      if (stableMirrorJson(previous.step) === stableMirrorJson(step)) return;
      previous.step = step;
      this.emit({ sessionId: this.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: previous.toolCallId,
        title: step.title, kind: step.toolKind as ToolKind,
        status: step.status, rawInput: step.rawInput, rawOutput: step.rawOutput,
        ...(step.content ? { content: step.content } : {}),
      } });
      return;
    }
    const toolCallId = randomUUID();
    entry.tools.set(key, { toolCallId, step });
    this.emit({ sessionId: this.sessionId, update: {
      sessionUpdate: "tool_call", toolCallId, parentToolId: entry.toolCallId,
      nativeToolCallId: step.nativeToolCallId,
      title: step.title, kind: step.toolKind as ToolKind,
      status: step.status, rawInput: step.rawInput, rawOutput: step.rawOutput,
      ...(step.content ? { content: step.content } : {}),
    } });
  }

  private syncSubagentTranscript(
    entry: SubagentState,
    sub: ParsedSubagentTranscript & { sourceAgentId?: string },
    final = false,
  ): number {
    if (sub.sourceAgentId !== undefined) entry.hasTranscript = true;
    const timeline = sub.timeline ?? sub.steps.map((step, index) => ({ identity: `step:${index}`, step }));
    let toolOrdinal = 0;
    for (const { identity, step } of timeline) {
      if (step.type === "tool") {
        this.syncSubagentTool(entry, sub.sourceAgentId, sub.timeline ? identity : toolOrdinal, step);
        toolOrdinal++;
        continue;
      }
      const key = JSON.stringify([sub.sourceAgentId ?? "conversation", identity, step.type]);
      const text = entry.text ??= new Map();
      const previous = text.get(key);
      const finalReport = final && step.type === "text" && identity === sub.finalIdentity;
      if (!previous && !step.text) continue;
      if (previous?.text === step.text && (!finalReport || previous.final)) continue;
      const messageId = previous?.messageId ?? randomUUID();
      text.set(key, { messageId, text: step.text, final: finalReport || previous?.final });
      this.emit({
        sessionId: this.sessionId,
        update: {
          sessionUpdate: step.type === "thought" ? "agent_thought_chunk" : "agent_message_chunk",
          messageId,
          parentToolId: entry.toolCallId,
          content: { type: "text", text: step.text },
          ...(finalReport ? { phase: "final_answer" as const } : {}),
          ...(previous ? { textMode: "replace" as const } : {}),
        },
      });
    }
    return toolOrdinal;
  }

  /** Resolve a subagent's internals + final report. Prefers the on-disk
   *  transcript (the reliable source — Cursor leaves the result's
   *  conversationSteps empty in local mode): first by the exact `transcriptPath`
   *  the result handed us, or by agentId when no path was supplied. Uncaptured
   *  final transcripts can fall back to the result's conversationSteps. */
  private async resolveSubagentFor(entry: {
    agentId?: string;
    transcriptPath?: string;
    result?: unknown;
    hasTranscript?: boolean;
  }, allowResultFallback = true): Promise<(TranscriptCapture & { sourceAgentId?: string }) | null> {
    if (this.readSubagentTranscript) {
      // Snapshot identity before awaiting I/O. The caller verifies it again
      // before publishing; native completion can correct identity mid-poll.
      const child = { agentId: entry.agentId, transcriptPath: entry.transcriptPath };
      let t: TranscriptCapture;
      try { t = await this.readSubagentTranscript(child, allowResultFallback); }
      catch { t = { steps: [], finalText: "", captureIssue: "unavailable" }; }
      if (t.timeline?.length || t.steps.length || t.finalText) return {
        ...t, sourceAgentId: child.transcriptPath ? agentIdFromTranscriptPath(child.transcriptPath)
          : child.agentId ? encodeURIComponent(child.agentId).replace(/%/g, "_") : undefined,
      };
      const fallback = allowResultFallback && !entry.hasTranscript ? extractSubagentResult(entry.result) : null;
      // A native conversation payload can fully replace a missing disk
      // capture; do not warn when it already supplied the details.
      if (fallback?.steps.length) return fallback;
      return { ...t, finalText: fallback?.finalText ?? "" };
    }
    if (this.loadSubagentTranscriptByPath && entry.transcriptPath) {
      const t = this.loadSubagentTranscriptByPath(entry.transcriptPath);
      if (t && (t.steps.length > 0 || t.finalText || t.timeline?.length))
        return {
          ...t,
          sourceAgentId: agentIdFromTranscriptPath(entry.transcriptPath),
        };
    }
    if (!entry.transcriptPath && this.loadSubagentTranscript && entry.agentId) {
      const t = this.loadSubagentTranscript(entry.agentId);
      if (t && (t.steps.length > 0 || t.finalText || t.timeline?.length))
        return { ...t, sourceAgentId: encodeURIComponent(entry.agentId).replace(/%/g, "_") };
    }
    // Result steps are a final fallback, not a second source alongside a
    // late or previously captured file. Retain captured rows if it disappears.
    return allowResultFallback && !entry.hasTranscript ? extractSubagentResult(entry.result) : null;
  }

  /** Emit the subagent's concluding report as the parent card's answer. */
  private emitSubagentReport(toolCallId: string, text: string): void {
    this.emit({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        content: [
          { type: "content", content: { type: "text", text } as ContentBlock },
        ],
      },
    });
  }

  private onStatus(msg: SdkMsg): void {
    switch (msg.status) {
      case "FINISHED":
        this.hasSeenTerminal = true;
        this.lastStopReason = "end_turn";
        break;
      case "CANCELLED":
        this.hasSeenTerminal = true;
        this.lastStopReason = "cancelled";
        break;
      case "ERROR":
      case "EXPIRED": {
        this.hasSeenTerminal = true;
        this.hasSeenError = true;
        const native = msg as unknown as { code?: unknown; error?: { code?: unknown; message?: unknown } };
        const code = native.error?.code ?? native.code;
        this.terminalErrorCode = typeof code === "string" ? code : msg.status === "EXPIRED" ? "session_expired" : undefined;
        // SDKStatusMessage carries a `message` string with the real reason
        // (auth, rate limit, expired session …). SdkMsg.message is typed as
        // the assistant-message object, so read the status string via cast.
        const detail = native.error?.message ?? (msg as unknown as { message?: unknown }).message;
        if (typeof detail === "string" && detail.length > 0) {
          this.errorMessage = detail;
        }
        // stopReason is moot — the adapter throws a classified failure when
        // sawError is set — but keep a sane terminal for any caller that
        // reads it without checking sawError.
        this.lastStopReason = "end_turn";
        break;
      }
      // CREATING / RUNNING — in-flight, no terminal.
    }
  }

  // ── helpers ─────────────────────────────────────────────

  private messageIdFor(role: "text" | "thought"): string {
    if (this.activeText?.role !== role) {
      this.activeText = {
        role,
        id: `${this.turnPrefix}-${role}-${this.messageSequence++}`,
      };
    }
    return this.activeText.id;
  }

  private openToolCard(
    callId: string,
    name: string | undefined,
    input: unknown,
  ): void {
    if (this.opened.has(callId)) return;
    this.opened.add(callId);
    this.activeText = undefined;
    this.text.boundary();
    const toolName = name ?? "tool";
    this.toolRecords.set(callId, { name: toolName, status: "in_progress" });
    const toolCallId = this.ensureToolCallId(callId);
    const mergeKey = computeMergeKey(toolName, input);
    this.emit({
      sessionId: this.sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId,
        nativeToolCallId: callId,
        title: describeTool(toolName, input),
        kind: mapToolKind(toolName),
        status: "in_progress",
        rawInput: safeToolInput(toolName, input ?? null, false),
        ...(mergeKey ? { mergeKey } : {}),
      },
    });
  }

  private ensureToolCallId(callId: string): string {
    const cached = this.toolCallIds.get(callId);
    if (cached) return cached;
    const id = randomUUID();
    this.toolCallIds.set(callId, id);
    return id;
  }
}

// ── shared helpers (ported from cursor/translator.ts) ─────

/** Codex's live tool-output cap; the completed result keeps its own bound. */
const MAX_STREAMED_SHELL_OUTPUT_CHARS = 20_001;

function isObj(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}

function toolMirrorKey(
  name: string,
  args: unknown,
  result: unknown,
  status: "running" | "completed" | "error",
): string {
  return createHash("sha256").update(`${name.replace(/ToolCall$/i, "").toLowerCase()}\0${status}\0${stableMirrorJson(args)}\0${stableMirrorJson(result)}`).digest("hex");
}

function stableMirrorJson(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (_key, current: unknown) => {
        if (typeof current !== "object" || current === null) return current;
        if (seen.has(current)) return "[Circular]";
        seen.add(current);
        if (Array.isArray(current)) return current;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(current).sort()) {
          sorted[key] = (current as Record<string, unknown>)[key];
        }
        return sorted;
      }) ?? "undefined"
    );
  } catch {
    return String(value);
  }
}

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

const MAX_INLINE_CURSOR_IMAGE_BASE64_CHARS = 12 * 1024 * 1024;

function pathBasename(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  if (value.length > 4_096) return undefined;
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end--;
  let start = end;
  while (start > 0 && value[start - 1] !== "/" && value[start - 1] !== "\\") start--;
  return value.slice(start, end) || undefined;
}

function imageMimeType(fileName: string | undefined): string {
  const extension = fileName?.split(".").pop()?.toLowerCase();
  if (extension === "jpg" || extension === "jpeg") return "image/jpeg";
  if (extension === "webp") return "image/webp";
  if (extension === "gif") return "image/gif";
  return "image/png";
}

function safeInlineBase64(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_INLINE_CURSOR_IMAGE_BASE64_CHARS ||
    value.length % 4 !== 0
  ) {
    return undefined;
  }
  // Validate the alphabet without decoding/copying a multi-megabyte payload.
  return /^[A-Za-z0-9+/]*={0,2}$/.test(value) ? value : undefined;
}

function withTruncation(value: unknown, truncated: boolean): unknown {
  if (!truncated) return value;
  if (isObj(value)) {
    return {
      ...value,
      zerosTransport: { truncated: true },
    };
  }
  return {
    value,
    zerosTransport: { truncated: true },
  };
}

/** A host session's command tool is one of the SDK's custom tools, reported as an MCP call: shown as the command it runs. */
function hostCommandCall(msg: SdkMsg, previousName: string | undefined): SdkMsg {
  if (typeof msg.name !== "string" || mapToolKind(msg.name) !== "mcp") return msg;
  const args = isObj(msg.args) ? msg.args : {};
  const named = args.providerIdentifier === "custom-user-tools" && args.toolName === CURSOR_HOST_COMMAND.name;
  if (!named && previousName !== CURSOR_HOST_COMMAND.name) return msg;
  return { ...msg, name: CURSOR_HOST_COMMAND.name, args: named ? args.args ?? null : null };
}

function safeToolInput(
  name: string,
  args: unknown,
  truncated: boolean,
): unknown {
  const lower = name.toLowerCase();
  if (lower === "generateimage" && isObj(args)) {
    return withTruncation(
      {
        ...(typeof args.description === "string"
          ? { description: args.description }
          : {}),
        ...(pathBasename(args.filePath)
          ? { fileName: pathBasename(args.filePath), filePath: args.filePath }
          : {}),
      },
      truncated,
    );
  }
  return withTruncation(args, truncated);
}

function safeToolResult(
  name: string,
  result: unknown,
  truncated: boolean,
): {
  rawOutput: unknown;
  content?: Array<{ type: "content"; content: ContentBlock }>;
} {
  const lower = name.toLowerCase();
  if (lower === "generateimage" && isObj(result)) {
    const value = isObj(result.value) ? result.value : null;
    if (result.status === "success" && value) {
      const fileName = pathBasename(value.filePath);
      const imageData = safeInlineBase64(value.imageData);
      const rawOutput = withTruncation(
        {
          status: "success",
          value: {
            ...(fileName ? { fileName, filePath: value.filePath } : {}),
            ...(imageData === undefined && typeof value.imageData === "string"
              ? { imageOmitted: "invalid_or_too_large" }
              : {}),
          },
        },
        truncated,
      );
      return {
        rawOutput,
        ...(imageData
          ? {
              content: [
                {
                  type: "content" as const,
                  content: {
                    type: "image",
                    data: imageData,
                    mimeType: imageMimeType(fileName),
                  } as ContentBlock,
                },
              ],
            }
          : {}),
      };
    }
    return { rawOutput: withTruncation(result, truncated) };
  }
  if (lower === "recordscreen" && isObj(result)) {
    const value = isObj(result.value) ? result.value : null;
    if (result.status === "success" && value) {
      return {
        rawOutput: withTruncation(
          {
            status: "success",
            value: {
              ...(pathBasename(value.path)
                ? { fileName: pathBasename(value.path) }
                : {}),
              ...(typeof value.recordingDurationMs === "number"
                ? { recordingDurationMs: value.recordingDurationMs }
                : {}),
              ...(typeof value.wasPriorRecordingCancelled === "boolean"
                ? {
                    wasPriorRecordingCancelled:
                      value.wasPriorRecordingCancelled,
                  }
                : {}),
            },
          },
          truncated,
        ),
      };
    }
    return { rawOutput: withTruncation(result, truncated) };
  }
  return {
    rawOutput: withTruncation(boundedStructuredOutput(result), truncated),
    content: cursorToolResultContent(result),
  };
}

function isFailureResult(result: unknown, name = "tool"): boolean {
  return cursorToolStatus(name, result) === "failed";
}

function extractResultText(result: unknown): string {
  if (typeof result === "string") return result;
  // The Cursor task success result carries the report in `value.finalMessage`
  // (with a short `value.resultSuffix`). Prefer those before older shapes.
  const value = readTaskResultValue(result);
  if (value) {
    const fromValue: unknown[] = [
      value.finalMessage,
      value.resultSuffix,
      value.text,
      value.result,
      value.output,
      value.message,
      value.content,
    ];
    for (const c of fromValue) {
      if (typeof c === "string" && c.trim().length > 0) return c;
    }
  }
  if (!isObj(result)) return "";
  const success = isObj(result.success) ? result.success : null;
  const candidates: unknown[] = [
    success?.text,
    success?.result,
    success?.output,
    success?.message,
    success?.content,
    result.text,
    result.result,
    result.output,
    result.message,
    result.content,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) return c;
  }
  return "";
}

/** The Cursor task success result's `value` payload, tolerating the two
 *  serialized shapes seen across the SDK/host boundary:
 *    { status:"success", value:{ agentId, finalMessage, transcriptPath, … } }
 *    { result:{ case:"success", value:{ … } } }   (protobuf oneof, un-flattened)
 *  Returns null when there's no recognizable value object. */
function readTaskResultValue(result: unknown): Record<string, unknown> | null {
  if (!isObj(result)) return null;
  if (isObj(result.value)) return result.value;
  if (isObj(result.result) && isObj(result.result.value))
    return result.result.value;
  return null;
}

/** Local SDK task results can retain protobuf JSON conversation steps even
 * when the live callback lane is normalized. Recover only their actual answer,
 * never a background-launch suffix or a second copy of their tool history. */
function completedTaskReport(result: unknown): string | undefined {
  const value = readTaskResultValue(result);
  if (!value || value.isBackground === true) return undefined;
  if (typeof value.finalMessage === "string" && value.finalMessage.trim()) return value.finalMessage;
  const steps = value.conversationSteps;
  if (!Array.isArray(steps)) return undefined;
  for (let i = steps.length - 1, end = Math.max(0, steps.length - 16_384); i >= end; i--) {
    const step = steps[i];
    if (!isObj(step)) continue;
    const message = step.type === "assistantMessage" ? step.message : step.assistantMessage;
    if (isObj(message) && typeof message.text === "string" && message.text.trim()) return message.text;
  }
  return undefined;
}

/** Completed callbacks have no call_id. Only a shared native child identity
 * can join one to a native completion; prompt/argument equality is insufficient. */
function sameSubagentResult(left: unknown, right: unknown): boolean {
  const a = readTaskResultValue(left);
  const b = readTaskResultValue(right);
  if (!a || !b) return false;
  let shared = false;
  for (const field of ["agentId", "transcriptPath"] as const) {
    const av = a[field];
    const bv = b[field];
    if (typeof av !== "string" || !av || typeof bv !== "string" || !bv) continue;
    if (av !== bv) return false;
    shared = true;
  }
  return shared;
}

function matchesCompletedSubagent(entry: SubagentState | undefined, result: unknown): boolean {
  // A later metadata-only result must not erase the native ownership already
  // recorded for this call. Pending calls still cannot claim callbacks.
  return !!entry && entry.result !== undefined && sameSubagentResult({ value: entry }, result);
}

/** Final fallback for runtimes that supply conversationSteps instead of a
 *  readable native file. Use only when no file rows have already been emitted. */
function extractSubagentResult(
  result: unknown,
): { steps: NormalizedSubagentStep[]; finalText: string } | null {
  if (!isObj(result)) return null;
  const value = cursorToolResultValue(result);
  const raw =
    value && Array.isArray(value.conversationSteps)
      ? value.conversationSteps
      : [];
  // The subagent's answer = its trailing assistant message (mirrors a turn's
  // trailing-text-is-the-answer boundary). Held back from the children so it
  // renders once, as the card's result.
  let finalIdx = -1;
  for (let i = raw.length - 1; i >= 0; i--) {
    const s = raw[i];
    if (isObj(s) && s.type === "toolCall") break;
    if (isObj(s) && s.type === "assistantMessage") {
      finalIdx = i;
      break;
    }
  }
  const steps: NormalizedSubagentStep[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (i === finalIdx) continue;
    const s = raw[i];
    if (!isObj(s)) continue;
    if (s.type === "assistantMessage") {
      const text = readStepText(s.message);
      if (text) steps.push({ type: "text", text });
    } else if (s.type === "thinkingMessage") {
      const text = readStepText(s.message);
      if (text) steps.push({ type: "thought", text });
    } else if (s.type === "toolCall") {
      const tc = mapConversationToolCall(s.message);
      if (tc && isObj(s.message)) {
        const presentation = safeToolResult(String(s.message.type), s.message.result, false);
        steps.push({
          type: "tool",
          toolKind: tc.kind,
          title: tc.title,
          status: tc.status,
          rawInput: tc.rawInput,
          rawOutput: presentation.rawOutput,
          ...(presentation.content ?? tc.content ? { content: presentation.content ?? tc.content } : {}),
        });
      }
    }
  }
  let finalText =
    finalIdx >= 0
      ? readStepText((raw[finalIdx] as { message?: unknown }).message)
      : "";
  if (!finalText && value && typeof value.resultSuffix === "string") {
    finalText = value.resultSuffix;
  }
  if (steps.length === 0 && !finalText) return null;
  return { steps, finalText };
}

/** Text of an `assistantMessage` / `thinkingMessage` conversation step
 *  (`{ message: { text } }`). */
function readStepText(message: unknown): string {
  if (isObj(message) && typeof message.text === "string") return message.text;
  return "";
}

/** Map one Cursor subagent `toolCall` conversation step (`{ type, args,
 *  result }`, discriminated on the inner tool `type`) onto a Zeros tool card.
 *  Field names follow @cursor/sdk's ConversationStep tool variants. Unknown
 *  tool types degrade to a generic `other` row rather than being dropped. */
function mapConversationToolCall(message: unknown): {
  title: string;
  kind: ToolKind;
  status: "pending" | "completed" | "failed";
  rawInput: unknown;
  content?: Array<{ type: "content"; content: ContentBlock }>;
} | null {
  if (!isObj(message) || typeof message.type !== "string") return null;
  const args = isObj(message.args) ? message.args : {};
  const result = message.result;
  const value = cursorToolResultValue(result);
  const done = cursorToolStatus(message.type, result);
  const body = (
    s: string | undefined,
  ): Array<{ type: "content"; content: ContentBlock }> | undefined =>
    s && s.trim().length > 0
      ? [
          {
            type: "content",
            content: { type: "text", text: s } as ContentBlock,
          },
        ]
      : undefined;

  switch (message.type.replace(/ToolCall$/, "")) {
    case "shell": {
      const command = str(args.command);
      const out = value
        ? [str(value.stdout), str(value.stderr)].filter(Boolean).join("\n")
        : "";
      return {
        title: `Running ${truncate(command || "shell command", 60)}`,
        kind: "execute",
        status: done,
        rawInput: { command },
        content: body(out),
      };
    }
    case "read":
      return {
        title: `Reading ${str(args.path)}`,
        kind: "read",
        status: done,
        rawInput: { path: str(args.path) },
        content: body(value ? str(value.content) : ""),
      };
    case "edit": {
      const path = str(args.path);
      const diff = value ? str(value.diffString) : "";
      return {
        title: `Editing ${path}`,
        kind: "edit",
        status: done,
        rawInput: diff ? { path, diff } : { path },
      };
    }
    case "write": {
      const path = str(args.path);
      return {
        title: `Writing ${path}`,
        kind: "edit",
        status: done,
        rawInput: { path, content: str(args.fileText) },
      };
    }
    case "delete":
      return {
        title: `Deleting ${str(args.path)}`,
        kind: "delete",
        status: done,
        rawInput: { path: str(args.path) },
      };
    case "glob":
      return {
        title: `Searching for ${str(args.globPattern) || "files"}`,
        kind: "search",
        status: done,
        rawInput: { pattern: str(args.globPattern) },
        content: body(
          value && Array.isArray(value.files) ? value.files.join("\n") : "",
        ),
      };
    case "grep":
      return {
        title: `Grep ${truncate(str(args.pattern), 40)}`,
        kind: "search",
        status: done,
        rawInput: {
          pattern: str(args.pattern),
          path: str(args.path),
          glob: str(args.glob),
        },
      };
    case "semSearch":
      return {
        title: `Search ${truncate(str(args.query), 40)}`,
        kind: "search",
        status: done,
        rawInput: { query: str(args.query) },
        content: body(value ? str(value.results) : ""),
      };
    case "ls":
      return {
        title: `List ${str(args.path)}`,
        kind: "list",
        status: done,
        rawInput: { path: str(args.path) },
      };
    case "mcp": {
      const tool = str(args.toolName) || str(args.providerIdentifier) || "tool";
      return {
        title: `MCP ${tool}`,
        kind: "mcp",
        status: done,
        rawInput: args,
      };
    }
    case "task": {
      // A nested subagent (subagent spawning a subagent). Render as a leaf
      // Agent row — we don't recurse into its own conversationSteps.
      return {
        title: `Subagent ${truncate(str(args.description) || str(args.prompt), 40)}`,
        kind: "subagent",
        status: done,
        rawInput: args,
      };
    }
    default:
      // readLints / generateImage / recordScreen / computerUse / createPlan /
      // updateTodos / any future tool — keep the generic row readable.
      return {
        title: humanizeToolType(message.type),
        kind: "other",
        status: done,
        rawInput: args,
      };
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** "readLints" → "Read lints", "generateImage" → "Generate image". */
function humanizeToolType(type: string): string {
  const spaced = type.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Tool-kind mapping. Accepts both the Cursor `*ToolCall` vocabulary and
 *  plain names (`read`/`edit`/`write`/`shell`/`bash`/`grep`/`glob`) so we
 *  degrade gracefully if the SDK names tools differently than the CLI. */
function mapToolKind(name: string): ToolKind {
  const n = name.toLowerCase();
  if (/read/.test(n)) return "read";
  if (/(edit|write)/.test(n)) return "edit";
  if (/(shell|bash|exec|terminal|run)/.test(n)) return "execute";
  if (/(grep|glob|search|find)/.test(n)) return "search";
  if (/(web.?search)/.test(n)) return "web_search";
  if (/fetch/.test(n)) return "fetch";
  // Cursor's subagent spawn → the RAW task card (kind "task"), NOT the
  // Claude-style SubagentCard (kind "subagent").
  if (/^task/.test(n)) return "task";
  if (/mcp/.test(n)) return "mcp";
  return "other";
}

function describeTool(name: string, args: unknown): string {
  const a = isObj(args) ? args : {};
  const n = name.toLowerCase();
  if (n === "generateimage") return "Generating image";
  if (n === "createplan") return "Creating plan";
  if (n === "updatetodos") return "Updating todos";
  if (n === "recordscreen") {
    switch (a.mode) {
      case "START_RECORDING":
        return "Starting screen recording";
      case "DISCARD_RECORDING":
        return "Discarding screen recording";
      default:
        return "Saving screen recording";
    }
  }
  if (/read/.test(n)) return `Reading ${a.path ?? "file"}`;
  if (/(edit|write)/.test(n)) return `Editing ${a.path ?? "file"}`;
  if (/(shell|bash|exec|run|terminal)/.test(n))
    return `Running ${typeof a.command === "string" ? truncate(a.command, 60) : "shell command"}`;
  if (/grep/.test(n))
    return `Grep ${truncate(String(a.pattern ?? a.query ?? ""), 40)}`;
  if (/glob/.test(n)) return `Searching for ${a.pattern ?? "files"}`;
  if (/^todo/i.test(name)) return "Updating todos";
  if (/^task/.test(n))
    return `Subagent ${truncate(String(a.description ?? a.prompt ?? ""), 40)}`;
  return name;
}

function computeMergeKey(name: string, args: unknown): string | null {
  if (!/(edit|write)/i.test(name)) return null;
  const path = isObj(args) && typeof args.path === "string" ? args.path : null;
  return path ? `edit:${path}` : null;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + "…";
}
