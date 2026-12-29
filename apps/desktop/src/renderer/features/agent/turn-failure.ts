import { CODEX_CONTEXT_WINDOW_EXCEEDED, codexTerminalAdvice } from "@zeros/protocol/codex-chat";
import { CURSOR_MCP_SERVERS_BLOCKED } from "@zeros/protocol/cursor-mcp-policy";
import type { AgentErrorNoticeMessage, AgentMessage, AgentTextMessage } from "@zeros/protocol/agent-messages";
import { CloudFailureSchema, cloudFailureMessage, type CloudFailure } from "@zeros/protocol/cloud-v2-relay";
import { sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { isQuietTranscriptNotice } from "@zeros/protocol/provider-notice-policy";
import { claudeOrganizationStartupCode, claudeOrganizationStartupMessage } from "@zeros/protocol/claude-startup-notice";
import { BEDROCK_UNMAPPED_MODEL_MESSAGE, isBedrockCredentialError } from "@zeros/protocol/claude-bedrock";
import { isVertexAccessError, isVertexModelMissing, isVertexProjectMissing } from "@zeros/protocol/claude-vertex";
import { isOlderCliVersion, parseProviderBinaryOverride, PROVIDER_OUTAGE_CODE, providerBinaryMayExplain } from "@zeros/protocol/provider-notice-policy";
import type { AgentFailure } from "../../platform/bridge/failure";
import { isProviderWorkEvent } from "./transcript-notices";

/** A message never ran because its workspace failed to start. */
export const WORKSPACE_START_FAILED = "workspace-start-failed";
export interface TurnFailure {
  cloud?: CloudFailure;
  message: string;
  kind: string;
  newChatAllowed: boolean;
  title?: string;
  remedy?: "api-key" | "sign-in" | "model" | "usage" | "retry" | "bedrock" | "vertex" | "vertex-model" | "codex-policy";
  provider?: string;
  /** Team sharing: the person has no login of their own for this agent; their own sign-in fixes it, and the unsent message can be retried. */
  ownAccount?: true;
  /** Epoch ms when the provider's rate limit resets; Retry waits for it. */
  retryAt?: number;
  /** Epoch ms when the Claude or Codex usage limit that stopped the turn resets. */
  limitResetsAt?: number;
  /** Cursor account and policy limits read as information, not alarms. */
  tone?: "neutral";
  /** Claude needs updated Consumer Terms accepted on claude.ai or in its own terminal UI. */
  terms?: "web" | "terminal";
  /** Local only: the turn ran the provider's Settings executable path. */
  customBinary?: { provider: "claude" | "codex"; version?: string; bundledVersion?: string };
  /** The conversation no longer fits the model's context window. */
  contextFull?: true;
  /** The agent's company is down or overloaded. Its public status page, unless the message links it already. */
  outage?: { statusPage?: { company: string; url: string } };
}

const STATUS_PAGES: Record<string, { company: string; url: string } | undefined> = {
  claude: { company: "Claude", url: "https://status.claude.com" },
  codex: { company: "OpenAI", url: "https://status.openai.com" },
  cursor: { company: "Cursor", url: "https://status.cursor.com" },
};

/** Cursor notice codes whose card is the neutral (grey) notice. */
const NEUTRAL_CURSOR_CODES = new Set<string>([CURSOR_MCP_SERVERS_BLOCKED]);

// Claude Code 2.1.337 may open its conversation notices with a ∷ mark.
function failureLine(message: string): string {
  return sanitizeProviderDisplayText(message).replace(/^\u2237\s*/, "").replace(/^(?:Claude Code error|Claude|Codex|Cursor):\s*/i, "");
}

/** Older providers could save their synthetic error as both assistant prose and a terminal notice. */
export function isDuplicateTerminalProse(event: AgentMessage, terminal: AgentErrorNoticeMessage): boolean {
  if (event.kind !== "text" || event.role !== "agent" || event.parentToolId || event.modelFallback || event.wakeupNotice) return false;
  const comparable = (text: string) => failureLine(text).trim().replace(/\s+/g, " ").replace(/[.!]$/, "").toLowerCase();
  const text = comparable(event.text);
  if (!text) return false;
  return [terminal.message, terminal.rawMessage].some(message =>
    message && [message, ...message.split("\n")].some(line => comparable(line) === text));
}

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

export function latestTerminalNotice(events: readonly AgentMessage[], turnId: string): AgentErrorNoticeMessage | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (isTurnFailureNotice(event, turnId)) return event;
  }
}

export function legacyTerminalProse(events: readonly AgentMessage[], terminal: AgentErrorNoticeMessage): AgentTextMessage | undefined {
  // Current translators keep diagnostic text in explicit notice records.
  if (terminal.rawMessage !== undefined) return undefined;
  let duplicate: AgentTextMessage | undefined;
  for (const event of events) {
    if (event === terminal) break;
    if (event.kind === "text" && event.role === "agent" && !event.parentToolId)
      duplicate = isDuplicateTerminalProse(event, terminal) ? event : undefined;
  }
  return duplicate;
}

/** A failed retry remains in durable history. Later parent work or an explicit
 * recovery receipt supersedes it only within this same provider turn. */
export function turnFailureRecovered(events: readonly AgentMessage[], turnId: string): boolean {
  let progressed = false;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.kind === "error_notice" && !event.parentToolId && event.code === "claude-background-recovered" &&
        (!event.turnFailure || event.turnFailure.turnId === turnId)) return true;
    if (isTurnFailureNotice(event, turnId)) return progressed;
    if (isProviderWorkEvent(event)) progressed = true;
  }
  return false;
}

const CLAUDE_TERMS_CODES: Record<string, "web" | "terminal" | undefined> = {
  consumer_terms_accept_on_web: "web",
  consumer_terms_review_in_terminal: "terminal",
};

export function turnFailureForCard(input: {
  events: AgentMessage[];
  turnId: string;
  fallback?: AgentFailure | null;
  recoveryFailure?: AgentTextMessage["recoveryFailure"];
  live?: boolean;
  retrying?: boolean;
  status?: string;
  stopReason?: string | null;
  provider?: string | null;
}): TurnFailure | null {
  if (
    input.live ||
    input.retrying ||
    turnFailureRecovered(input.events, input.turnId) ||
    input.stopReason === "cancelled" ||
    input.status === "cancelled"
  )
    return null;
  let notice: Extract<AgentMessage, { kind: "error_notice" }> | undefined;
  for (let i = input.events.length - 1; i >= 0; i--) {
    const event = input.events[i];
    if (
      event.kind === "error_notice" &&
      !event.parentToolId &&
      event.code === "claude-background-recovered" &&
      (!event.turnFailure || event.turnFailure.turnId === input.turnId)
    )
      return null;
    if (isTurnFailureNotice(event, input.turnId)) {
      notice = event;
      break;
    }
  }
  const backgroundFailure =
    notice?.code === "claude-background-failed" ||
    notice?.code === "claude-background-transport-closed";
  if (input.status === "completed" && !backgroundFailure) return null;
  const fallback = input.fallback ?? input.recoveryFailure;
  const ownAccount = !notice && !input.fallback && input.recoveryFailure?.ownAccount === true;
  // A refused message's own failure keeps its cloud evidence (Creator pays: whose login is missing).
  const parsedCloud = CloudFailureSchema.safeParse(notice?.cloud ?? input.fallback?.cloud ?? (!notice && !input.fallback ? input.recoveryFailure?.cloud : undefined));
  const cloud = parsedCloud.success ? parsedCloud.data : undefined;
  const organizationMessage = claudeOrganizationStartupMessage(notice?.code) ??
    claudeOrganizationStartupMessage(claudeOrganizationStartupCode(input.fallback?.advice));
  const message =
    organizationMessage ?? (notice?.kind === "error_notice" ? notice.message : fallback?.message);
  if (!message) return null;
  const kind =
    (notice?.code === "claude-background-transport-closed"
      ? "transport-closed"
      : undefined) ??
    (notice?.kind === "error_notice" ? notice.turnFailure?.kind : undefined) ??
    notice?.failureKind ??
    notice?.turnFailure?.kind ??
    fallback?.kind ??
    "protocol-error";
  // A new chat is an explicit retry destination, including for provider limits;
  // preserve the provider's reason without promising that this resolves it.
  // A new conversation cannot fix account verification or cloud credentials.
  // Authentication has its own Sign in action. The caller also gates ownership
  // and Design scope before supplying any retry callbacks.
  const provider = cloud?.source === "provider" ? cloud.provider : input.provider ?? input.fallback?.agentId;
  const policyAdvice = codexTerminalAdvice(notice?.code ?? fallback?.providerCode);
  if (policyAdvice && (!provider || provider === "codex")) return { kind, provider: "codex", remedy: "codex-policy",
    newChatAllowed: false, message: policyAdvice, ...(cloud ? { cloud } : {}) };
  const nativeCode = notice?.code ?? fallback?.providerCode;
  const terms = provider === "claude" ? CLAUDE_TERMS_CODES[nativeCode ?? ""] : undefined;
  const raw = [notice?.rawMessage, notice?.message, fallback?.message].filter(Boolean).join("\n");
  if (!cloud && provider === "claude") {
    const bedrock = /\bAmazon Bedrock\b/i.test(raw);
    const credentials = bedrock && (kind === "auth-required" || kind === "cloud-credentials-unavailable") ||
      isBedrockCredentialError(raw);
    const access =
      /\bAccessDeniedException\b[^\n]{0,1024}(?:\bmodel\b|inference profile|bedrock:(?:InvokeModel|Converse))/i.test(raw) ||
      /\bValidationException\b[^\n]{0,1024}(?:\bmodel (?:id|identifier)\b|inference profile|anthropic\.claude-)/i.test(raw) ||
      (bedrock && /(?:does not have|don't have|no|denied|not authorized to have) access to (?:the |this )?model\b/i.test(raw));
    if (credentials || access) return {
      kind, provider, remedy: "bedrock", newChatAllowed: false,
      title: credentials ? "Amazon Bedrock credentials need attention" : "Amazon Bedrock model access denied",
      message: credentials ? "Refresh your AWS credentials and check the selected profile." : "Check model access in the selected AWS region.",
    };
    const vertex = vertexFailure(raw, kind);
    if (vertex) return { kind, provider, newChatAllowed: false, ...vertex };
  }
  const cleaned = failureLine(message) || "The provider could not complete the request.";
  const disabledSubscription = /your organization has disabled Claude subscription access for Claude Code/i.test(raw);
  const invalidKey = provider !== "opencode" && provider !== "antigravity" &&
    /\b(?:invalid|incorrect|expired|missing|revoked) (?:[\w-]+ )?API key\b|\bAPI key (?:is |was )?(?:invalid|incorrect|expired|missing|revoked)\b/i.test(raw);
  const modelAccess = kind === "model-unavailable" || (cloud?.source === "provider" && cloud.reason === "model-unavailable") ||
    (!cloud && provider === "claude" && raw.includes(BEDROCK_UNMAPPED_MODEL_MESSAGE)) ||
    /(?:does not have|don't have|no) access to (?:the )?model\b/i.test(raw);
  const down = nativeCode === PROVIDER_OUTAGE_CODE || (cloud?.source === "provider" && cloud.reason === "provider-unavailable");
  const apiError = /(?:API Error\b|unexpected status|HTTP)\s*:?\s*[45]\d\d\b/i.test(raw) && raw.includes("{");
  const remedy = disabledSubscription || invalidKey ? "api-key" :
    (kind === "auth-required" || (cloud?.source === "provider" && cloud.reason === "auth-required")) && !organizationMessage && !ownAccount ? "sign-in" :
    modelAccess ? "model" : kind === "rate-limited" && !down ? "usage" : apiError ? "retry" : undefined;
  const newChatAllowed = (!remedy || remedy === "usage") && !organizationMessage && !terms && ![
    "auth-required", "verification-required", "cloud-credentials-unavailable",
  ].includes(kind);
  const retryAt = [notice?.retryAt, input.fallback?.retryAt, cloud?.source === "provider" ? cloud.retryAt : undefined]
    .find((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);
  const limitResetsAt = remedy === "usage" && (provider === "claude" || provider === "codex")
    ? notice?.limitResetsAt ?? (notice ? undefined : input.fallback?.limitResetsAt) : undefined;
  const neutral = provider === "cursor" && (kind === "rate-limited" || NEUTRAL_CURSOR_CODES.has(notice?.code ?? ""));
  const binary = parseProviderBinaryOverride(notice?.providerBinary);
  const binaryProvider = provider === "claude" ? "claude" : provider === "codex" ? "codex" : undefined;
  const customBinary: TurnFailure["customBinary"] = binary && binaryProvider && !cloud && !remedy && !terms && !organizationMessage &&
    providerBinaryMayExplain(kind, binary.cause)
    ? { provider: binaryProvider, ...(binary.version ? { version: binary.version } : {}),
      ...(binary.bundledVersion ? { bundledVersion: binary.bundledVersion } : {}) } : undefined;
  const contextFull = nativeCode === CODEX_CONTEXT_WINDOW_EXCEEDED;
  const title = disabledSubscription ? "Claude subscription access is turned off for your organization" :
    invalidKey ? "The provider rejected your API key" : undefined;
  const detail = disabledSubscription ? "Use an Anthropic API key, or ask your admin to turn it on." :
    invalidKey ? "Update your API key in provider settings, then retry." :
    remedy === "retry" ? (failureLine(raw).split("\n", 1)[0] || cleaned) : cleaned;
  const shown = (!title && remedy !== "retry" && cloud && !ownAccount && !(!notice && !input.fallback && input.recoveryFailure)
    ? limitResetsAt && provider ? `${AGENT_NAMES[provider as "claude" | "codex"]}'s usage limit was reached.` : cloudFailureMessage(cloud)
    : detail).slice(0, 8000);
  const statusPage = down && provider && !/https?:\/\/status\./i.test(shown) ? STATUS_PAGES[provider] : undefined;
  return {
    ...(cloud ? { cloud } : {}),
    message: shown,
    ...(title ? { title } : {}),
    ...(remedy ? { remedy, ...(provider ? { provider } : {}) } : {}),
    kind,
    newChatAllowed,
    ...(ownAccount ? { ownAccount: true as const } : {}),
    ...(retryAt ? { retryAt } : {}),
    ...(limitResetsAt ? { limitResetsAt } : {}),
    ...(neutral ? { tone: "neutral" as const } : {}),
    ...(terms ? { terms } : {}),
    ...(customBinary ? { customBinary } : {}),
    ...(contextFull ? { contextFull: true as const } : {}),
    ...(down ? { outage: statusPage ? { statusPage } : {} } : {}),
  };
}

function vertexFailure(raw: string, kind: string): Pick<TurnFailure, "remedy" | "title" | "message"> | undefined {
  // Zeros names the route it set up. Claude's own settings can also turn it on.
  if (!/\bGoogle Cloud (?:Vertex AI|credentials|authentication failed)\b/i.test(raw)) return;
  if (isVertexModelMissing(raw)) return {
    remedy: "vertex-model", title: "Model unavailable on Google Cloud",
    message: "Enable this model in Google Cloud, or choose another. Newer models need the region global, us or eu.",
  };
  if (isVertexProjectMissing(raw)) return {
    remedy: "vertex", title: "Google Cloud project missing", message: "Add a project ID in Claude settings, then retry.",
  };
  // Google names the permission, API or terms that are missing, so show its own words.
  if (isVertexAccessError(raw)) return {
    remedy: "vertex", title: "Google Cloud refused the request",
    message: failureLine(/\bAPI Error: 403\s+([^\n]+)/.exec(raw)?.[1] ?? "").slice(0, 1000) ||
      "Check the project's permissions and model access in Google Cloud.",
  };
  if (kind === "auth-required" || kind === "cloud-credentials-unavailable") return {
    remedy: "vertex", title: "Google Cloud credentials need attention",
    message: "Run gcloud auth application-default login in a terminal, or replace your key file if you use one. Then retry.",
  };
}

const AGENT_NAMES = { claude: "Claude", codex: "Codex", cursor: "Cursor" } as const;

/** A newer or equal custom binary is not the likely cause, so it goes unmentioned. */
export function customBinaryNote(failure: TurnFailure, cloudPlacement: boolean): string | null {
  const binary = failure.customBinary;
  if (!binary || cloudPlacement || failure.cloud) return null;
  const name = AGENT_NAMES[binary.provider];
  if (!binary.version || !binary.bundledVersion) return `This chat used a custom ${name} binary.`;
  return isOlderCliVersion(binary.version, binary.bundledVersion)
    ? `This chat used a custom ${name} binary (${binary.version}), older than the bundled ${binary.bundledVersion}.`
    : null;
}

export function customBinarySettingsLabel(failure: TurnFailure): string | undefined {
  return failure.customBinary ? `Open ${AGENT_NAMES[failure.customBinary.provider]} settings` : undefined;
}

/** What the failure card shows and offers. Creator pays: the Creator's missing login names the Creator (from the workspace
 * document and roster) and offers no connect action, only Retry; no Creator offers Retry only. */
export function turnFailureDisplay(failure: TurnFailure, creatorName: string | null, canReassign = false, providerName?: string, cloudPlacement = false): {
  message: string; retry: boolean; reconnect: boolean; reconnectLabel: string | undefined; reassign: boolean } {
  const cloud = failure.cloud?.source === "provider" ? failure.cloud : undefined, reason = cloud?.reason;
  if (failure.remedy === "codex-policy") {
    const inCloud = cloudPlacement || !!failure.cloud;
    return { message: failure.message + (inCloud ? " Ask your organization admin." : ""), retry: false,
      reconnect: !inCloud, reconnectLabel: "Open Codex settings", reassign: false };
  }
  if (failure.kind === "creator-required" || reason === "creator-required")
    // 3B: someone who may reassign this workspace gets the action; everyone else is told an admin can.
    return { message: "This workspace has no Creator. An admin can reassign it.", retry: true, reconnect: false, reconnectLabel: undefined, reassign: canReassign };
  if (cloud?.loginRequiredFrom === "creator")
    return { message: `${creatorName ?? "The workspace's Creator"} needs to connect ${AGENT_NAMES[cloud.provider]} before messages can run here.`, retry: true, reconnect: false, reconnectLabel: undefined, reassign: false };
  // A temporary server-side failure to deliver the payer's credential (503 agent_credentials_unavailable): nothing the
  // viewer can connect fixes it, whoever pays. Provider actions stay for the provider rejecting the viewer's own login.
  if (reason === "credentials-unavailable")
    return { message: "Couldn't start this turn. Try again.", retry: true, reconnect: false, reconnectLabel: undefined, reassign: false };
  if (failure.remedy === "bedrock" || failure.remedy === "vertex" || failure.remedy === "vertex-model")
    return { message: failure.message, retry: true, reconnect: true, reconnectLabel: "Open Claude settings", reassign: false };
  if (failure.remedy === "sign-in" && !failure.cloud)
    return { message: `Sign in to ${providerName?.trim() || "your provider"} to continue`, retry: true, reconnect: true, reconnectLabel: "Sign in", reassign: false };
  if (failure.remedy === "api-key" || failure.remedy === "sign-in") {
    return { message: failure.message, retry: true, reconnect: true, reassign: false,
      reconnectLabel: failure.remedy === "api-key" ? "Use API key" : "Sign in" };
  }
  const accountAction = reason === "auth-required" || reason === "verification-required";
  // An own-account refusal was never sent: after signing in, the same message can simply be retried.
  const retry = (!accountAction || failure.ownAccount === true) && reason !== "session-expired";
  const reconnectLabel = !accountAction ? undefined : failure.ownAccount && cloud ? `Connect your ${AGENT_NAMES[cloud.provider]} account`
    : reason === "auth-required" ? "Reconnect provider account" : "Check provider connection";
  return { message: failure.message, retry, reconnect: accountAction, reconnectLabel, reassign: false };
}
