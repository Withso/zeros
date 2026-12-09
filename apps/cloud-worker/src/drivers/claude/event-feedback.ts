// Ported from apps/desktop/src/engine/agents/adapters/claude/event-feedback.ts
// Source commit: e670bd24f8627951889ec8bcc28f53130d1f1f08. Keep event mapping identical; parity tests import Local only in tests.
import { createHash, randomUUID } from "node:crypto";
import { claudeFeedbackDisposition, CLAUDE_SESSION_WRITES_LOST_CODE } from "@zeros/protocol/provider-notice-policy";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";

const MAX_TEXT = 8_000;
const MAX_ROWS = 256;
const MAX_FRAMES = 4_000;
const MAX_PENDING = 64;

type Event = Record<string, unknown>;
export interface ClaudeFeedbackOwner {
  toolCallId: string;
  nativeParent?: string;
  terminal: boolean;
}
interface Feedback {
  key: string;
  text: string;
  noticeCode?: string;
  toolId?: string;
  nativeParent?: string;
  insideTool?: boolean;
  activeOnly?: boolean;
}
interface Options {
  onLog?: (message: string) => void;
  emitQuiet: (id: string, message: string, parentToolId?: string, code?: string) => void;
  emitNotice: (id: string, text: string, code: string) => void;
  emit: (
    id: string,
    text: string,
    nativeParent?: string,
    parentToolId?: string,
  ) => void;
  owner: (
    toolId: string,
    nativeParent?: string,
  ) => ClaudeFeedbackOwner | undefined;
  /** The tool call last answered with "Allow for this project", if any. */
  projectRuleTool?: () => string | undefined;
}

/** These are activity signals, not result/usage records. In particular a
 * thinking estimate proves neither a completed reply nor billed token usage. */
export function isClaudeParentProgress(event: Event): boolean {
  if (event.type !== "system" || event.parent_tool_use_id) return false;
  if (event.subtype === "status") {
    return event.status === "requesting" || event.status === "compacting";
  }
  return (
    event.subtype === "thinking_tokens" &&
    nonnegative(event.estimated_tokens) &&
    nonnegative(event.estimated_tokens_delta)
  );
}

/** Provider feedback uses commentary or a typed usage notice, never invented tools, auth
 * verdicts or turn completion. Raw login output and routine hook logs stay
 * private. Keep replay IDs across native results and query replacement. */
export class ClaudeEventFeedback {
  private readonly seen = new Set<string>();
  private readonly rows = new Map<
    string,
    { id: string; fingerprint: string }
  >();
  private readonly pending = new Map<string, Feedback>();
  private stopped = false;

  constructor(private readonly options: Options) {}

  beginTurn(): void {
    this.stopped = false;
    this.rows.clear();
  }
  result(): void {
    // A parent result can be followed by autonomous background replies for the
    // same user send. Usage is one status through those replies, not narration.
    for (const key of this.rows.keys()) {
      if (!key.startsWith("rate-limit:")) this.rows.delete(key);
    }
  }
  stop(): void {
    this.stopped = true;
    this.pending.clear();
    this.rows.clear();
  }

  /** Retry attribution once native tool identity is available. Never borrow a
   * parent's or a sibling's row when the producer omitted ownership. */
  flushTools(): void {
    if (this.stopped) return;
    for (const [key, feedback] of this.pending) {
      if (this.publish(feedback)) this.pending.delete(key);
    }
  }

  /** True includes intentionally quiet variants of a recognized event. */
  feed(event: Event): boolean {
    const kind = event.type === "system" ? event.subtype : event.type;
    if (
      !FEEDBACK_EVENTS.has(
        `${event.type === "system" ? "system/" : ""}${String(kind)}`,
      )
    )
      return false;
    const disposition = claudeFeedbackDisposition(kind, event);
    if (disposition === "ignore" || this.stopped) return true;
    const uuid = identity(event.uuid);
    if (uuid && this.seen.has(uuid)) return true;
    if (uuid) {
      this.seen.add(uuid);
      if (this.seen.size > MAX_FRAMES)
        this.seen.delete(this.seen.values().next().value!);
    }
    if (disposition === "diagnostic") {
      this.options.onLog?.(feedbackDiagnostic(kind, event));
      return true;
    }
    if (disposition === "log") {
      const diagnostic = feedbackDiagnostic(kind, event);
      const toolId = identity(event.tool_use_id);
      const owner = toolId ? this.options.owner(toolId, identity(event.parent_tool_use_id)) : undefined;
      this.options.onLog?.(diagnostic);
      this.options.emitQuiet(`claude-feedback-${uuid ?? randomUUID()}`, diagnostic, owner?.toolCallId,
        kind === "session_writes_lost" ? CLAUDE_SESSION_WRITES_LOST_CODE : undefined);
      return true;
    }
    const notice = (
      value: unknown,
      key = `${kind}:${uuid ?? digest(text(value))}`,
      noticeCode?: string,
    ) => {
      const body = text(value);
      if (body) this.publish({ key, text: body, noticeCode });
    };
    const toolNotice = (
      value: unknown,
      key: string,
      insideTool = false,
      activeOnly = false,
      toolId = identity(event.tool_use_id),
    ) => {
      const body = text(value);
      if (!toolId || !body) return;
      const feedback = {
        key: digest(JSON.stringify([key, toolId, event.parent_tool_use_id])),
        text: body,
        toolId,
        insideTool,
        activeOnly,
        ...(event.parent_tool_use_id === null
          ? { nativeParent: "" }
          : identity(event.parent_tool_use_id)
            ? { nativeParent: event.parent_tool_use_id as string }
            : {}),
      };
      if (!this.publish(feedback)) {
        boundedSet(this.pending, feedback.key, feedback, MAX_PENDING);
      }
    };
    switch (kind) {
      case "informational": {
        const reason = sanitizeProviderDisplayText(text(event.content));
        // Tagged warnings explain one tool call: attach them to it.
        const tagged = event.tag === "hook_no_verdict"
          ? { toolId: identity(record(event.hook_no_verdict)?.tool_use_id), fallback: "A hook gave no usable answer, so it didn't check this action." }
          : event.tag === "permission_rule_not_saved"
            ? { toolId: this.options.projectRuleTool?.(), fallback: "Claude couldn't save this rule, so it applies to this chat only." }
            : undefined;
        if (tagged) {
          this.options.onLog?.(feedbackDiagnostic(kind, event));
          const message = reason || tagged.fallback;
          if (tagged.toolId) toolNotice(message, `${String(event.tag)}:${tagged.toolId}`, false, false, tagged.toolId);
          else notice(message);
          break;
        }
        const message = reason ? `A hook stopped Claude: ${reason}${/[.!?]$/.test(reason) ? "" : "."}` : "A hook stopped Claude.";
        if (identity(event.tool_use_id)) toolNotice(message, `information:${identity(event.tool_use_id)}`);
        else notice(message);
        break;
      }
      case "model_refusal_no_fallback": {
        const requestId = identity(event.request_id);
        notice(
          text(event.content) || event.api_refusal_explanation,
          `refusal:${requestId ?? uuid ?? randomUUID()}`,
        );
        break;
      }
      case "permission_denied":
        toolNotice(
          text(event.message) || event.decision_reason,
          `permission:${identity(event.tool_use_id) ?? uuid}`,
        );
        break;
      case "tool_progress": {
        const retry = record(event.subagent_retry);
        if (retry && nonnegative(retry.attempt) && Number(retry.attempt) > 0) {
          toolNotice(
            "Agent connection interrupted — retrying automatically…",
            `agent-retry:${identity(event.tool_use_id)}:${identity(retry.agent_id) ?? ""}`,
            true,
            true,
          );
        }
        // Heartbeats do not complete tools, reset parent retry bursts, or
        // expose duration counters in the collapsed row. A slow hook's
        // heartbeat (0.3.323+, tool_use_id "hook-…") is diagnostics only.
        const hookId = identity(event.tool_use_id);
        if (hookId?.startsWith("hook-") && nonnegative(event.elapsed_time_seconds)) {
          this.options.onLog?.(`Claude hook ${text(event.tool_name, 120) || "unknown"} still running after ${Math.round(Number(event.elapsed_time_seconds))}s`);
        }
        break;
      }
      case "auth_status":
        notice("Claude authentication failed. Check Settings → Providers → Claude.", "authentication");
        break;
      case "plugin_install": {
        const name = sanitizeProviderDisplayText(text(event.name, 160));
        notice(
          name ? `Couldn't install the ${name} plugin.` : "Couldn't install a Claude plugin.",
          `plugin-failed:${identity(event.name) ?? uuid ?? randomUUID()}`,
        );
        break;
      }
      case "rate_limit_event": {
        const info = record(event.rate_limit_info);
        if (!info) break;
        const key = `rate-limit:${identity(info.rateLimitType) ?? "account"}`;
        notice(
          info.overageStatus === "allowed" || info.overageStatus === "allowed_warning"
            ? "Claude has reached its included usage limit. Extra usage is available."
            : "Claude has reached its usage limit. Wait for the limit to reset before retrying.",
          key,
          `claude-${key}`,
        );
        break;
      }
    }
    return true;
  }

  private publish(feedback: Feedback): boolean {
    const owner = feedback.toolId
      ? this.options.owner(feedback.toolId, feedback.nativeParent)
      : undefined;
    if (feedback.toolId && !owner) return false;
    if (feedback.activeOnly && owner?.terminal) return true;
    const body = text(feedback.text);
    if (!body) return true;
    const key = digest(JSON.stringify([feedback.key, owner?.toolCallId]));
    // Named non-tool lifecycles are also addressed by their native key so a
    // terminal update can determine whether a corresponding start was seen.
    const rowKey = feedback.toolId ? key : feedback.key;
    const fingerprint = digest(body);
    const previous = this.rows.get(rowKey);
    if (previous?.fingerprint === fingerprint) return true;
    // Notice events are immutable in the shared reducer. A changed usage
    // state gets a new receipt; its stable code selects the one current UI
    // status. Commentary still replaces its existing native text identity.
    const id = (!feedback.noticeCode && previous?.id) || `claude-feedback-${randomUUID()}`;
    boundedSet(this.rows, rowKey, { id, fingerprint }, MAX_ROWS);
    if (feedback.noticeCode) {
      this.options.emitNotice(id, body, feedback.noticeCode);
      return true;
    }
    this.options.emit(
      id,
      body,
      feedback.insideTool ? undefined : owner?.nativeParent,
      feedback.insideTool ? owner?.toolCallId : undefined,
    );
    return true;
  }
}

const FEEDBACK_EVENTS = new Set([
  "system/informational",
  "system/notification",
  "system/model_refusal_no_fallback",
  "system/hook_started",
  "system/hook_progress",
  "system/hook_response",
  "system/permission_denied",
  "tool_progress",
  "auth_status",
  "system/plugin_install",
  "rate_limit_event",
  "system/files_persisted",
  "system/mirror_error",
  "system/session_writes_lost",
  "system/elicitation_complete",
  "tool_use_summary",
]);
function feedbackDiagnostic(kind: unknown, event: Event): string {
  let detail: string;
  switch (kind) {
    case "rate_limit_event": {
      const info = record(event.rate_limit_info);
      detail = [text(info?.rateLimitType, 160), text(info?.status, 160),
        info?.isUsingOverage === true || info?.overageInUse === true ? "using extra usage" : ""].filter(Boolean).join(" ");
      break;
    }
    case "hook_response":
      detail = [text(event.hook_name, 160), text(event.stderr) || text(event.output)].filter(Boolean).join(": ");
      break;
    case "auth_status":
      detail = event.isAuthenticating === true ? "in progress" : "finished";
      break;
    case "session_writes_lost":
      detail = [text(event.error_code, 16), Array.isArray(event.lost) ? event.lost.map(value => text(value, 32)).filter(Boolean).join(", ") : ""]
        .filter(Boolean).join(" lost ");
      break;
    default:
      detail = [event.tag, event.level, event.content, event.text, event.status, event.name, event.error, event.mcp_server_name]
        .map(value => text(value)).filter(Boolean).join(" ");
  }
  return `Claude ${String(kind)}${detail ? `: ${detail.slice(0, MAX_TEXT)}` : ""}`;
}

function text(value: unknown, limit = MAX_TEXT): string {
  if (typeof value !== "string") return "";
  const clipped = value.slice(0, limit).trim();
  return value.length > limit && clipped ? `${clipped}… [truncated]` : clipped;
}
function identity(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512
    ? value
    : undefined;
}
function record(value: unknown): Event | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Event)
    : undefined;
}
function nonnegative(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
function boundedSet<K, V>(
  map: Map<K, V>,
  key: K,
  value: V,
  limit: number,
): void {
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}
