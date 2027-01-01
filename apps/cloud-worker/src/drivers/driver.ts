import type { McpElicitationRequestLike } from "@zeros/protocol/mcp-elicitation";
import type { BotMode } from "./bot-parent";
import type { ClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import type { ClaudeAutoCompactWindow } from "@zeros/protocol/context-usage";
import type { SessionToolsInventorySnapshot } from "@zeros/protocol/agent-extensions";
import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
import type { ContentBlock, PromptResponse, SessionNotification, QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse } from "@zeros/protocol/agent-events";
import type { SteerOutcome } from "@zeros/protocol/messages";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import type { DriverTimingStage } from "../agent-timings";
import type { DriverMcpServers } from "../mcp/gateway";
import type { ApplicationEnvironment } from "../credentials/application-environment";

export const CLOUD_MACHINE_INSTRUCTIONS = "This Zeros Cloud workspace runs Linux. Use apt-get for system packages. " +
  "If the person syncs this workspace to their Mac, that folder is a read-only mirror of this checkout: edit files here, never in the synced folder.";
export const BACKGROUND_WORK_POLL_MS = 5_000;

export type CodexCatalog = ReadonlyMap<string, { supportsFast?: boolean; supportsUltrafast?: boolean }>;

interface DriverSession {
  botParent?: BotMode;
  botReplyReminder?: () => string | undefined;
  sessionId: string;
  cwd: string;
  /** The workspace's first-turn instructions (shared builder), after the machine line. */
  instructions?: string;
  model?: string;
  reviewModel?: string;
  /** The repository's effort and Fast for a review with reviewModel; absent, the chat's. */
  reviewEffort?: string;
  reviewFast?: boolean;
  /** Persisted chat selection. Each driver maps only its supported native values. */
  effort?: string;
  fast?: boolean;
  speed?: ChatSpeed;
  /** The model's context-size value (Cursor's `context` parameter). */
  context?: string;
  /** Claude's output style, applied when its process starts; absent = the user's own config. */
  outputStyle?: ClaudeOutputStyle;
  /** Claude's auto-compact window in tokens; absent = Claude's own rule. */
  autoCompactWindow?: ClaudeAutoCompactWindow;
  /** Cursor's commit and PR credit, as this person's Mac last confirmed it. */
  commitCredit?: boolean;
  nativeSessionId?: string;
  application?: ApplicationEnvironment;
  /** Worker-owned ZEROS_* identity and API variables for this chat's process. */
  zerosEnvironment?: Readonly<Record<string, string>>;
  /** Team sharing: this turn's person as Git author and committer, over the worker's shared Git environment. */
  gitEnvironment?: Readonly<Record<string, string>>;
  onPlanUsage?: (observation: import("./plan-usage").PlanObservation) => void;
  onCodexCatalog?: (models: CodexCatalog) => void;
  onTiming?: (stage: DriverTimingStage) => void;
  onBackgroundWorkChange?: () => void;
  onLog?: (message: string) => void;
  mcpServers?: DriverMcpServers;
  modeId?: string;
  onQuestion?: (request: QuestionRequest, signal?: AbortSignal, form?: McpElicitationRequestLike) => Promise<QuestionResponse>;
  onPermission?: (request: RequestPermissionRequest, signal?: AbortSignal) => Promise<RequestPermissionResponse>;
}

export type DriverOpen = DriverSession & (
  | { proxy: { baseUrl: string; token: string }; apiKey?: never; oauthToken?: never }
  | { apiKey: string; proxy?: never; oauthToken?: never }
  | { oauthToken: string; proxy?: never; apiKey?: never }
);

function redactCredentials(message: string, input?: DriverOpen): string {
  const secrets = [input?.proxy?.token, input?.oauthToken, input?.apiKey,
    ...Object.values(input?.mcpServers ?? {}).flatMap(server => Object.values(server.headers))]
    .filter((value): value is string => !!value).flatMap(value => /^Bearer /i.test(value) ? [value, value.slice(7)] : [value])
    .sort((a,b) => b.length - a.length);
  return secrets.reduce((text, secret) => text.split(secret).join("[redacted]").split(JSON.stringify(secret).slice(1,-1)).join("[redacted]"), message);
}

/** Native instruction channels (Claude's system prompt, Codex developer instructions). */
export function cloudAgentInstructions(input: Pick<DriverSession, "instructions">): string {
  const workspace = input.instructions?.trim();
  return workspace ? `${CLOUD_MACHINE_INSTRUCTIONS}\n\n${workspace}` : CLOUD_MACHINE_INSTRUCTIONS;
}

export function redactDriverMessage(message: string, input?: DriverOpen): string {
  const redacted = redactCredentials(message, input);
  return input?.application?.diagnostic(redacted) ?? redacted;
}

export function logProviderDiagnostic(provider: string, input: DriverOpen, message: string): void {
  const line = `[${provider}] ${redactLogSecrets(redactDriverMessage(message, input))}`;
  (input.onLog ?? console.warn)(line);
}

/** Canonical identities survive short app values; raw tool data has no such exemption. */
export function redactDriverValue<T>(value: T, input?: DriverOpen): T {
  const redacted = JSON.parse(redactCredentials(JSON.stringify(value), input)) as T;
  return input?.application?.value(redacted) ?? redacted;
}

/** One driver owns one native conversation. Relay/inbox/history are worker-owned. */
export interface Driver {
  toolsInventory?(): Promise<SessionToolsInventorySnapshot>;
  /** A reserved native UUID is not yet evidence that a resumable conversation
   * exists. Provisional drivers confirm it via provider_binding_update. */
  open(input: DriverOpen): Promise<{ nativeSessionId: string; provisional?: boolean;
    /** The requested native session is not on disk (a restore keeps no provider session
     * files), so a fresh one was opened: the conversation is replayed to it, as after any
     * provider-confirmed expiry. Only a driver that can tell exactly sets it. */
    resumedFresh?: true }>;
  /** Only an explicit outbox choice is immutable across live updates and native retries. */
  prompt(content: ContentBlock[], frozenSpeed?: "fast" | "off"): Promise<PromptResponse>;
  /** `sendNow`: this message may move what holds up the turn to the background. Drivers that can't do that ignore it. */
  steer(content: ContentBlock[], options?: { sendNow?: boolean }): Promise<SteerOutcome>;
  setModel(model: string): Promise<void>;
  setMode?(modeId: string): Promise<void>;
  /** Optional managed-policy bound: the mode a turn would actually run in when
   *  this one is asked for (the mode itself, or a stricter allowed one), or
   *  null when policy allows neither. */
  effectiveMode?(modeId: string): string | null;
  /** Optional provider compaction outside a turn, as Local's Compact now. Resolves
   *  once the provider accepted it; `settled` resolves when it ends, fails, is
   *  stopped or the driver is disposed. Its compaction row is ordinary events. */
  compact?(): Promise<{ settled: Promise<void> }>;
  /** Optional: stop one task from the latest background_tasks_update snapshot. */
  stopBackgroundTask?(taskId: string): Promise<void>;
  /** Optional: the read-only tail of one background task's output. */
  readBackgroundTaskOutput?(taskId: string): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput>;
  /** Optional native live settings; credentials never enter this courier. */
  updateConfig?(config: { model?: string; effort?: string; fast: boolean; speed?: ChatSpeed; context?: string; commitCredit?: boolean; autoCompactWindow?: ClaudeAutoCompactWindow }): Promise<void>;
  /** The next prompt would replace the process that owns background work. */
  readonly promptRequiresRestart?: boolean;
  readonly closed?: boolean;
  readonly backgroundWork?: boolean;
  /** Bounded provider discovery can retain a context without counting as machine activity. */
  readonly backgroundWorkPending?: boolean;
  stopRoute?(): Promise<void>;
  interrupt(): Promise<void>;
  onEvent(emit: (event: SessionNotification) => void): () => void;
  dispose(): Promise<void>;
}
