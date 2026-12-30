import type { AgentErrorNoticeMessage, AgentMessage } from "@zeros/protocol/agent-messages";
import { isQuietTranscriptNotice, openCodeCommandCompletedCode } from "@zeros/protocol/provider-notice-policy";
import { isHarnessSwitchMessage } from "./harness-switch";
import { isLegacyEnvironmentConnection, isRoutineNativeSleep } from "./renderers/tool-readiness";

const USAGE_PREFIX = "claude-rate-limit:";
const USAGE_PRIORITY = new Map([
  ["Claude usage is available again.", 0],
  ["Claude is using extra usage.", 1],
  ["Claude is nearing its usage limit.", 2],
  ["Claude has reached its included usage limit. Extra usage is available.", 3],
  ["Claude has reached its usage limit. Wait for the limit to reset before retrying.", 4],
]);
const AUTHENTICATION_PREFIX = /^(?:Failed to authenticate\b|Authentication (?:required|failed)\b|OAuth session expired\b|Invalid API key\b|Unauthorized\b|Not (?:logged|signed) in\b)/i;

export function isAuthenticationFailureText(text: string): boolean {
  return typeof text === "string" && AUTHENTICATION_PREFIX.test(text.trim());
}

export function isLegacyAuthenticationNotice(event: AgentMessage): boolean {
  return event.kind === "text" && event.role !== "user" && !event.parentToolId &&
    isAuthenticationFailureText(event.text);
}

export function isOpenCodeCommandCompletion(event: AgentMessage): event is AgentErrorNoticeMessage & { turnId: string } {
  return event.kind === "error_notice" && event.code === openCodeCommandCompletedCode &&
    event.display === "quiet" && !event.parentToolId && !!event.turnId;
}

/** A native command can return before its output arrives. The durable receipt
 * belongs in the footer only while the exact turn has no provider output. */
export function openCodeCommandCompletionLabel(events: readonly AgentMessage[], turnId: string): string | undefined {
  const receipt = events.find((event): event is AgentErrorNoticeMessage =>
    isOpenCodeCommandCompletion(event) && event.turnId === turnId);
  if (!receipt) return;
  const output = events.some(event => (!event.turnId || event.turnId === turnId) &&
    !isQuietTranscriptNotice(event) && !isHarnessSwitchMessage(event) &&
    event.kind !== "mode_switch" && (event.kind !== "text" || event.role !== "user"));
  if (!output) return receipt.message;
}

/** Only native notice identities qualify. A model quoting the same sentence
 * is ordinary prose. Older persisted feedback remains readable without a migration. */
export function isUsageNotice(event: AgentMessage): boolean {
  if ("parentToolId" in event && event.parentToolId) return false;
  return event.kind === "error_notice"
    ? event.code?.startsWith(USAGE_PREFIX) === true
    : event.kind === "text" && event.role === "agent" &&
      (event.messageId ?? event.id)?.startsWith("claude-feedback-") === true && typeof event.text === "string" && USAGE_PRIORITY.has(event.text.trim());
}

/** Usage is an inbetween status in the working feed, shown where it arrived,
 * but only where it changes the provider turn's status: repeated receipts
 * across results, background replies and steering stay hidden. Distinct native
 * budgets retain their latest state; recovery for one budget cannot clear
 * another's warning, which that recovery restates instead. Keyed by the id of
 * the arriving event. */
export function usageStatusChanges(events: readonly AgentMessage[]): ReadonlyMap<string, AgentErrorNoticeMessage> {
  const current = new Map<string, AgentErrorNoticeMessage>();
  const changes = new Map<string, AgentErrorNoticeMessage>();
  let status: string | undefined;
  for (const event of events) {
    if (!isUsageNotice(event)) continue;
    let notice: AgentErrorNoticeMessage;
    if (event.kind === "error_notice") {
      notice = event;
      current.delete("legacy");
      current.set(event.code!, event);
    } else if (event.kind === "text") {
      notice = {
        id: event.id, kind: "error_notice", createdAt: event.createdAt,
        severity: "warning", recoverable: true, code: `${USAGE_PREFIX}legacy`, message: event.text.trim(),
      };
      current.set("legacy", notice);
    } else continue;
    let selected: AgentErrorNoticeMessage | null = null;
    for (const candidate of current.values()) {
      if (!selected || (USAGE_PRIORITY.get(candidate.message) ?? 2) >= (USAGE_PRIORITY.get(selected.message) ?? 2))
        selected = candidate;
    }
    if (!selected || selected.message === status) continue;
    status = selected.message;
    changes.set(event.id, selected === notice ? notice : { ...selected, id: event.id, createdAt: event.createdAt });
  }
  return changes;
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
  return invoked && !isLegacyEnvironmentConnection(event) && !isRoutineNativeSleep(event) && ![
    "model_switch", "mode_switch", "background_task", "compaction", "budget_stop", "harness_switch",
  ].includes(event.toolKind ?? "");
}

/** Reconnect progress ("Connection lost — reconnecting…", provider API
 *  retries). It is live status while it is the streaming tail and a quiet
 *  compact row afterwards, never a lasting banner: the agent either resumed
 *  or the turn's own failure card reports what went wrong. Rows saved before
 *  the `connection_lost` code keep their engine-minted notice identity. */
export function isTransientConnectionNotice(event: AgentMessage): boolean {
  if (event.kind !== "error_notice" || event.parentToolId) return false;
  return event.code === "api_retry" || event.code === "connection_lost" ||
    /^notice-(?:cursor|claude)-neterr-/.test(event.id);
}
