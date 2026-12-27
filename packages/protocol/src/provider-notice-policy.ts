import type { AgentMessage } from "./agent-messages";
import type { ErrorNoticeUpdate } from "./agent-events";
import { redactLogSecrets } from "./scrub";

const codexAdvisories = ["warning", "guardianWarning", "configWarning", "deprecationNotice"] as const;
export type CodexAdvisory = (typeof codexAdvisories)[number];

export function codexAdvisoryText(method: CodexAdvisory, params: unknown): string | undefined {
  const value = params as { message?: unknown; reason?: unknown; summary?: unknown; details?: unknown } | null;
  if (!value) return;
  const meaningful = (field: unknown): field is string => typeof field === "string" && field.trim() !== "";
  const primary = [value.message, value.reason, value.summary].find(meaningful);
  const fields = [primary, value.details].filter(meaningful);
  return fields?.length ? `Codex ${method}: ${fields.join(" ").slice(0, 8000)}` : undefined;
}

const codexHookOutcomes = {
  blocked: "blocked this action",
  failed: "failed",
  stopped: "stopped the agent",
} as const;

function isCodexHookOutcome(status: unknown): status is keyof typeof codexHookOutcomes {
  return typeof status === "string" && Object.hasOwn(codexHookOutcomes, status);
}

export function codexHookDisposition(completed: boolean, status: unknown): "log" | "render" {
  return completed && isCodexHookOutcome(status) ? "render" : "log";
}

export function codexHookLabel(eventName: unknown): string {
  return typeof eventName === "string" && /^[a-z][a-z0-9]{0,119}$/i.test(eventName) ? eventName : "workflow";
}

export function codexHookMessage(label: string, completed: boolean, status: unknown): string | undefined {
  if (completed && isCodexHookOutcome(status)) return `The ${label} hook ${codexHookOutcomes[status]}.`;
}

/** "diagnostic" reaches the provider log only; "log" also keeps a quiet transcript record. */
export function claudeFeedbackDisposition(kind: unknown, event: Record<string, unknown>): "log" | "diagnostic" | "render" | "ignore" {
  switch (kind) {
    case "informational": {
      const { level, prevent_continuation: preventContinuation } = event;
      if (preventContinuation === true) return "render";
      // Shown on the tool call they explain; every other tag is diagnostics.
      if (event.tag === "permission_rule_not_saved" || event.tag === "hook_no_verdict") return "render";
      return typeof level === "string" || typeof event.content === "string" ? "log" : "ignore";
    }
    case "notification": return "log";
    case "hook_response": return event.outcome === "error" ? "log" : "ignore";
    case "auth_status": return event.error ? "render" : "log";
    case "plugin_install":
      if (event.status === "failed") return "render";
      return event.status === "started" || event.status === "completed" ? "log" : "ignore";
    case "rate_limit_event": {
      const info = event.rate_limit_info as Record<string, unknown> | undefined;
      if (info?.status === "rejected") return "render";
      // A status that lets the request proceed is not a notice of any kind.
      if (info?.isUsingOverage === true || info?.overageInUse === true) return "diagnostic";
      return info?.status === "allowed_warning" || info?.status === "allowed" ? "diagnostic" : "ignore";
    }
    case "files_persisted": return Array.isArray(event.failed) && event.failed.length > 0 ? "log" : "ignore";
    case "mirror_error": return event.error ? "log" : "ignore";
    case "session_writes_lost": return "log";
    case "elicitation_complete": return event.elicitation_id ? "log" : "ignore";
    case "model_refusal_no_fallback":
    case "permission_denied":
    case "tool_progress": return "render";
    default: return "ignore";
  }
}

export function distinctProviderLog(write?: (message: string) => void): (message: string) => void {
  const seen = new Set<string>();
  return (message) => {
    if (!write || seen.has(message)) return;
    seen.add(message);
    write(message);
  };
}

/** Footer receipt for a completed OpenCode custom slash command with no output. */
export const openCodeCommandCompletedCode = "opencode-command-completed";

/** Claude couldn't save its session to disk. A quiet notice whose live
 * delivery the app raises as an error toast, never as a transcript row. */
export const CLAUDE_SESSION_WRITES_LOST_CODE = "claude-session-writes-lost";

/** A failure's or saved notice's code when the agent's company answered that its
 * own service is down or overloaded. Older apps show the same words without a
 * status page link. */
export const PROVIDER_OUTAGE_CODE = "provider-outage";

export function quietProviderNotice(noticeId: string, message: string, parentToolId?: string, code?: string): ErrorNoticeUpdate {
  return { sessionUpdate: "error_notice", noticeId, severity: "warning", recoverable: true,
    display: "quiet", message: redactLogSecrets(message), ...(parentToolId ? { parentToolId } : {}), ...(code ? { code } : {}) };
}

export function isQuietProviderUpdate(update: { sessionUpdate: string; display?: unknown; provider?: unknown; reason?: unknown }): boolean {
  if (update.sessionUpdate === "model_fallback" && update.provider === "claude" && update.reason === "refusal") return false;
  return update.display === "quiet" &&
    (update.sessionUpdate === "error_notice" || update.sessionUpdate === "model_fallback" ||
      update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update");
}

const codexAdvisoryId = new RegExp(`^notice-.+-(?:${codexAdvisories.join("|")})-\\d+$`);
const quietClaudeFeedback = /^(?:Hook [^\n]+ failed\.|Installing Claude plugins…$|Claude plugin installation finished\.$|Claude authentication (?:is in progress|finished)\.$|Claude is (?:using extra usage|nearing its usage limit)\.$|Claude usage is available again\.$|Claude could not (?:persist some session files|synchronize its session details)\.$|.+ completed its external request\.$)/;
const cursorCaptureIssue = /^(?:Subagent details were truncated\.|Some subagent details could not be loaded\.)$/;

export function isQuietTranscriptNotice(message: AgentMessage): boolean {
  if (message.kind === "text" && message.role === "agent" && message.modelFallback?.provider === "claude") {
    return message.modelFallback.reason !== "refusal" &&
      (message.display === "quiet" || message.modelFallback.scope !== "session");
  }
  if ("display" in message && message.display === "quiet") return true;
  if (message.kind === "error_notice") {
    return codexAdvisoryId.test(message.id) || message.code === "mcp_startup_status" ||
      (message.id.startsWith("notice-claude-feedback-") && quietClaudeFeedback.test(message.message));
  }
  if (message.kind === "tool" && message.toolKind === "other") {
    const input = message.rawInput as { eventName?: unknown; importId?: unknown; type?: unknown; id?: unknown } | null;
    const output = message.rawOutput as { results?: unknown; verifications?: unknown; status?: unknown } | null;
    if (message.title === "hookPrompt" && input?.type === "hookPrompt" &&
        typeof input.id === "string" && input.id === message.nativeToolCallId) return true;
    if (message.nativeToolCallId) return false;
    return (message.title === "Model verification" && message.toolCallId.startsWith("model-verification-") &&
        Array.isArray(output?.verifications)) ||
      (message.title === "Import agent configuration" && typeof input?.importId === "string" && Array.isArray(output?.results)) ||
      (typeof input?.eventName === "string" && message.title === `Hook · ${input.eventName}` &&
        message.status !== "failed" && codexHookDisposition(true, output?.status) === "log");
  }
  if (message.kind === "text" && message.role === "agent") {
    const fallback = message.modelFallback;
    if (fallback?.provider === "codex") return fallback.reason === "unknown" && fallback.scope === "local";
    return message.phase === "commentary" &&
      (((message.messageId ?? message.id).startsWith("claude-feedback-") && quietClaudeFeedback.test(message.text)) ||
        (Boolean(message.parentToolId) && cursorCaptureIssue.test(message.text)));
  }
  return false;
}

/** Failure causes a mismatched provider runtime plausibly produces: Claude's
 * own version/protocol startup reasons, a spawn failure, an unexpected exit, or
 * the process closing its stream before the turn finished. User, billing,
 * quota, auth, context and network causes are never runtime causes. */
export const PROVIDER_BINARY_CAUSES = [
  "cli_version_too_old",
  "initialize_not_first",
  "managed_settings_not_delivered",
  "initialize_fields_not_delivered",
  "spawn-failed",
  "process-exited",
  "disconnected",
] as const;
export type ProviderBinaryCause = (typeof PROVIDER_BINARY_CAUSES)[number];

export function isProviderBinaryCause(value: unknown): value is ProviderBinaryCause {
  return typeof value === "string" && (PROVIDER_BINARY_CAUSES as readonly string[]).includes(value);
}

/** A Local turn ran the Settings executable path instead of the bundled
 * runtime and failed for a runtime cause. Versions only: the path itself never
 * leaves the engine. */
export interface ProviderBinaryOverride {
  source: "override";
  cause: ProviderBinaryCause;
  /** The custom binary's `--version`, when a probe has parsed it. */
  version?: string;
  /** The runtime Zeros ships for this provider. */
  bundledVersion?: string;
}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** First `[v]major.minor.patch[-pre]` in `--version` output, or null. */
export function parseCliVersion(output: string): string | null {
  return output.match(/(?<![\w.])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?!\.?\d)/)?.[1] ?? null;
}

export function parseProviderBinaryOverride(value: unknown): ProviderBinaryOverride | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (record.source !== "override" || !isProviderBinaryCause(record.cause)) return undefined;
  const version = typeof record.version === "string" && VERSION.test(record.version) ? record.version : undefined;
  const bundledVersion = typeof record.bundledVersion === "string" && VERSION.test(record.bundledVersion)
    ? record.bundledVersion : undefined;
  return { source: "override", cause: record.cause, ...(version ? { version } : {}),
    ...(bundledVersion ? { bundledVersion } : {}) };
}

/** The classified kind must agree with the cause: a crash-like closure may be
 * transport-closed, but timeouts, rate limits and account failures never are. */
export function providerBinaryMayExplain(kind: string, cause: ProviderBinaryCause): boolean {
  if (kind === "protocol-error") return true;
  return kind === "transport-closed" && (cause === "process-exited" || cause === "disconnected");
}

/** True when `version` is strictly older than `reference` by major.minor.patch;
 * a pre-release sorts before its release. */
export function isOlderCliVersion(version: string, reference: string): boolean {
  const parse = (value: string) => {
    const [core, pre] = value.split("-", 2) as [string, string | undefined];
    return { parts: core.split(".").map(part => Number.parseInt(part, 10)), pre: pre !== undefined };
  };
  const a = parse(version), b = parse(reference);
  for (let index = 0; index < 3; index++) {
    const left = a.parts[index] ?? 0, right = b.parts[index] ?? 0;
    if (left !== right) return left < right;
  }
  return a.pre && !b.pre;
}
