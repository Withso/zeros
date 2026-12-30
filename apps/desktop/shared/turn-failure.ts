import type { AgentMessage, AgentToolMessage } from "@zeros/protocol/agent-messages";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";

/** Local crash notices stay off the shared transcript. The host supplies its own interruption. */
export const LOCAL_INTERRUPTION_PREFIX = "notice-local-interruption-";

/** Root terminal notices are owned by the turn footer. Native notices from
 * older providers may lack a turn id; an explicit id must match exactly. */
export function isTurnFailureNotice(
  event: AgentMessage,
  turnId: string,
): event is Extract<AgentMessage, { kind: "error_notice" }> {
  return (
    event.kind === "error_notice" &&
    !isQuietTranscriptNotice(event) &&
    !event.parentToolId &&
    !event.recoverable &&
    event.severity === "error" &&
    (!event.turnFailure || event.turnFailure.turnId === turnId)
  );
}

const AUTHENTICATION_PREFIX = /^(?:Failed to authenticate\b|Authentication (?:required|failed)\b|OAuth session expired\b|Invalid API key\b|Unauthorized\b|Not (?:logged|signed) in\b)/i;

export function isAuthenticationFailureText(text: string): boolean {
  return typeof text === "string" && AUTHENTICATION_PREFIX.test(text.trim());
}

export function isLegacyAuthenticationNotice(event: AgentMessage): boolean {
  return event.kind === "text" && event.role !== "user" && !event.parentToolId &&
    isAuthenticationFailureText(event.text);
}

/** Native clock.sleep is activity between tools. Match native identity and the
 * pinned display-item shape, including old generic rows, never a tool's name.
 * Unexpected results, failures and unreported completions stay inspectable. */
export function isRoutineNativeSleep(tool: AgentToolMessage): boolean {
  if (tool.toolKind !== "other" || !tool.nativeToolCallId ||
      !["pending", "in_progress", "completed"].includes(tool.status) ||
      tool.content?.length ||
      tool.resourceLinks?.length) return false;
  const isSleepItem = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const item = value as Record<string, unknown>;
    return item.type === "sleep" && item.id === tool.nativeToolCallId &&
      typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0 &&
      Object.keys(item).every((key) => ["type", "id", "durationMs"].includes(key));
  };
  return isSleepItem(tool.rawInput) && (tool.rawOutput == null
    ? tool.status !== "completed"
    : isSleepItem(tool.rawOutput));
}

/** Root model work establishes progress after a failed attempt. Bookkeeping,
 * child activity and synthetic provider feedback cannot prove recovery. */
export function isProviderWorkEvent(event: AgentMessage): boolean {
  if (isQuietTranscriptNotice(event)) return false;
  if ("parentToolId" in event && event.parentToolId) return false;
  if (event.kind === "text") {
    return (event.role === "agent" || event.role === "thought") && !event.retracted && !event.wakeupNotice &&
      !(event.messageId ?? event.id)?.startsWith("claude-feedback-") && !isLegacyAuthenticationNotice(event) &&
      ((typeof event.text === "string" && event.text.trim().length > 0) || event.redacted === true);
  }
  // A late result can create a terminal tool row without its invocation.
  // Its output is not evidence that the model resumed after the failure.
  const invoked = event.kind === "tool" &&
    (event.rawInput != null || event.status === "pending" || event.status === "in_progress");
  return invoked && !isRoutineNativeSleep(event) && ![
    "model_switch", "mode_switch", "background_task", "compaction", "budget_stop", "harness_switch",
  ].includes(event.toolKind ?? "");
}
