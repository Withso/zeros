import { CodexSteerReceipts, supportsCodexSteerReceipts } from "@zeros/protocol/codex-steering";
import { networkChanged, readSessionNetwork, type SessionNetwork } from "../shared/session-network";
import { stopIdleRuntime } from "../../local-runtime-idle";
import type { ThreadBackgroundTerminalsListResponse } from "./generated/v2/ThreadBackgroundTerminalsListResponse";
import type { ThreadTurnsListResponse } from "./generated/v2/ThreadTurnsListResponse";
import type { ItemStartedNotification } from "./generated/v2/ItemStartedNotification";
import type { TurnSteerResponse } from "./generated/v2/TurnSteerResponse";
import type { ThreadResumeResponse } from "./generated/v2/ThreadResumeResponse";
import type { Turn } from "./generated/v2/Turn";
import type { ThreadResumeParams } from "./generated/v2/ThreadResumeParams";
import type { ThreadUnarchiveResponse } from "./generated/v2/ThreadUnarchiveResponse";
import { JsonRpcRequestError } from "../shared/jsonrpc";
import type { ThreadReadResponse } from "./generated/v2/ThreadReadResponse";
import type { ThreadQueueListResponse } from "./generated/v2/ThreadQueueListResponse";
import { homedir } from "node:os";
import { manageCodexProviders } from "./custom-providers";
import { legacyCodexConnections } from "@zeros/protocol/codex-mcp-inventory";
import { designSkillPackage } from "../../../design/design-skill";
import { CODEX_FAST_CATALOG_UNAVAILABLE, codexSpeedFromEnv, codexSpeedTiers, serviceTierForSpeed, type CodexSpeedTiers } from "@zeros/protocol/codex-service-tiers";
import { distinctProviderLog } from "@zeros/protocol/provider-notice-policy";
import { redactLogSecrets } from "@zeros/protocol/scrub";
import { codexLimitResetsAt } from "@zeros/protocol/usage-limit-reset";

import { mapCodexApprovalToPermission, mapCodexPermissionResponse,
  defaultCodexApprovalResponse as defaultMethodResponse, codexFileChangePaths as fileChangePaths, type HostPermissionFacts } from "@zeros/protocol/agent-events";
import { CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE, codexAnyModeAllowed, codexApprovalsReviewer, codexLocalSessionsAllowed, codexModeAllowed, codexModePolicy, codexPolicyBlockedMessage, resolveCodexMode, type CodexApprovalsReviewer, type CodexPolicyRequirements } from "@zeros/protocol/agent-events";
import { mapCodexUserInputToQuestion as mapUserInputToQuestion, mapNativeQuestionAnswerToCodex } from "@zeros/protocol/agent-events";
import type { BackgroundTaskOutput, SteerOutcome } from "@zeros/protocol/messages";
import { normalizeProviderError, providerErrorFailure, type ProviderError } from "../shared/provider-error";
import { FallbackModelSelection } from "../shared/fallback-model-selection";
import { isCuratedModel } from "../shared/curated-models";
import { exactModelFallbackError, requireExplicitModel } from "../shared/exact-model-selection";
import {
  AccountModelDiscovery,
  ACCOUNT_MODEL_TTL_MS,
  type AccountModelState,
} from "../shared/account-model-discovery";
import {
  readCodexSessionTools,
  authenticateCodexSessionTool,
  withCodexMcpNames,
  type CodexMcpNames,
} from "./session-tools";
import { codexMcpServers } from "./mcp-overrides";
import { fixedGitLogin } from "../../git-login";
import { codexFixedArgs, codexHides, codexHostHidden, codexHostProfile, codexHostSandboxArgs, codexStillHides } from "./host-sandbox";
import { codexCommandLeaves, type CodexLeaves } from "./own-record";
import { codexCheckFailed, codexDeniedAction } from "./safety-review";

const fixedFor = (env: Record<string, string> | undefined) => {
  const values = fixedGitLogin(env);
  return values && { values, home: env?.CODEX_HOME || process.env.CODEX_HOME || path.join(homedir(), ".codex") };
};
// ──────────────────────────────────────────────────────────
// Codex app-server adapter — AgentAdapter implementation.
// ──────────────────────────────────────────────────────────
//
// One bespoke adapter (not StreamJsonAdapter). Per-session lifecycle:
//
//   newSession  → boot runtime → thread/start → register translator
//                 + approval handler → emit modes.
//   loadSession → boot runtime → thread/resume → same downstream.
//   prompt      → buildUserInput (incl. image materialization)
//                 → runtime.runTurn (with per-turn mode overrides).
//   cancel      → runtime.interruptTurn for EVERY live turn (parent +
//                 collab subagent threads; turn/interrupt is per-thread).
//   setMode     → stash composite mode; applied on next turn (no respawn).
//   respond     → map Zeros RequestPermissionResponse → method-specific
//                 codex approval response → runtime.respondToPermission.
//   dispose     → drain pending approvals (cancel), kill runtimes,
//                 clean per-session image dir.
//
// Implemented capabilities:
//   - image attachments (localImage parts, base64 → tempfile)
//   - MCP injection (via `-c mcp_servers.<name>.…` at spawn)
//   - thread/resume + loadSession
//   - approval round-trip (permissionId map + decision routing)
//   - account/* notifications captured on session state
//   - auth-required / session-expired AgentFailureError classification
//
// Vs the deleted legacy spec.ts:
//   - Session-private MCP override config TOML is gone — overrides
//     are passed at spawn time via `-c mcp_servers.<name>.…`, not
//     per-turn — so `~/.codex/config.toml` semantics change. Per-
//     session state for MCP is implicit in the child's lifecycle.
//
// ──────────────────────────────────────────────────────────

import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { providerUsageIdentity } from "@zeros/protocol/provider-auth";
import { providerAccountProfile, providerAuthenticationMethod } from "../../provider-credentials";
import { setTimeout as delay } from "node:timers/promises";
import { readCodexSessionInventory } from "./session-inventory";
import { createCodexToolArtworkResolver } from "./tool-artwork";
import {
  boundedCodexInventoryRuntime,
  readCodexExtensions,
} from "./extensions";
import {
  coerceProviderBinding,
  providerBindingForResume,
  type ProviderBinding,
} from "@zeros/protocol/identities";

import type {
  AgentAdapter,
  AgentCapabilityPorts,
  AgentAdapterContext,
  AgentFilesystemTerritory,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  McpServerRegistration,
  NewSessionResponse,
  NativePromptStage,
  NativePromptOutputKind,
  PromptResponse,
  ProviderCredentialUpdate,
  QuestionRequest,
  QuestionResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionMode,
  SessionNotification,
  StopReason,
} from "../../types";
import { AgentFailureError } from "../../types";
import {
  carryCodexThread,
  nativeHistoryRoot,
  withProviderConnection,
} from "../shared/provider-connection";
import { advertiseAgentCapabilities } from "../../capabilities";
import { PERMISSION_RESPONSE_TIMEOUT_MS } from "../shared/constants";
import { FirstTokenLatency } from "../shared/first-token-latency";
import {
  answerMcpElicitation,
  buildMcpElicitationQuestion,
  codexFullAccessElicitation,
  deliveredQuestionOutcome,
  isMcpElicitationResponse,
  mcpElicitationAuditInput,
  type McpElicitationAnswer,
  type McpElicitationRequestLike,
} from "../shared/mcp-elicitation";
import { isDevRuntime } from "../../../runtime";
import {
  codexBuiltInPluginsThreadConfig,
  withCodexBuiltInServersDisabled,
} from "./built-in-plugins";
import { nativeMcpPassthroughEnabled } from "../shared/mcp-passthrough";

import {
  bootCodexAppServerRuntime,
  type CodexApprovalMethod,
  type CodexApprovalPolicy,
  type CodexApprovalRequest,
  type CodexAppServerHandle,
  type CodexSandboxMode,
  type CodexSandboxPolicy,
  type CodexThreadStartParams,
  type CodexUserInput,
  type CodexUserInputRequest,
} from "./app-server";
import type { ProcessExit } from "../shared/stdio-process";
import {
  mcpDisabledThreadConfig,
  readNativeMcpSurface,
  scopeNativeMcpSurface,
} from "./native-mcp";
import { mcpWorkingDirectory } from "../../mcp-working-directory";
import { configuredMcpServerUrl } from "../../mcp-registration";
import { CodexAppServerTranslator } from "./app-server-translator";
import { CodexThreadNotifications } from "./thread-notifications";
import { listCodexSessions } from "./history";
import {
  ensureSessionDir,
  removeSessionDir,
  writeSessionMeta,
} from "../../session-paths";
import { mergeCodexCommands } from "@zeros/protocol/builtin-commands";
import { buildQuestionStamp } from "@zeros/protocol/agent-messages";
import type {
  AgentConfigurationProvenance,
  AgentGoal,
  AgentMemorySettings,
  AgentProviderQuota,
  AdvertisedModel,
  AvailableCommand,
  BackgroundTask,
} from "@zeros/protocol/agent-events";
import type { AccountDetails } from "@zeros/protocol/messages";
import type { GetAccountResponse } from "./generated/v2/GetAccountResponse";
import { withCodexEstimatedCost } from "./estimated-cost";
import type { ConfigRequirementsReadResponse } from "./generated/v2/ConfigRequirementsReadResponse";
import type { GetAccountParams } from "./generated/v2/GetAccountParams";
import type { GetAccountRateLimitsResponse } from "./generated/v2/GetAccountRateLimitsResponse";
import type { RateLimitSnapshot } from "./generated/v2/RateLimitSnapshot";
import type { ThreadClosedNotification } from "./generated/v2/ThreadClosedNotification";
import type { ThreadDeletedNotification } from "./generated/v2/ThreadDeletedNotification";
import type { ThreadForkResponse } from "./generated/v2/ThreadForkResponse";
import type { ThreadBackgroundTerminalsTerminateResponse } from "./generated/v2/ThreadBackgroundTerminalsTerminateResponse";
import type { CommandExecutionOutputDeltaNotification } from "./generated/v2/CommandExecutionOutputDeltaNotification";
import type { ThreadGoal } from "./generated/v2/ThreadGoal";
import type { ThreadGoalGetResponse } from "./generated/v2/ThreadGoalGetResponse";
import type { ThreadGoalSetResponse } from "./generated/v2/ThreadGoalSetResponse";
import type { ItemGuardianApprovalReviewCompletedNotification } from "./generated/v2/ItemGuardianApprovalReviewCompletedNotification";
import type { ItemGuardianApprovalReviewStartedNotification } from "./generated/v2/ItemGuardianApprovalReviewStartedNotification";
import {
  codexBackgroundTaskId,
  collectBackgroundTerminals,
  collectLoadedDescendantThreadIds,
  MAX_CODEX_BACKGROUND_TERMINALS,
  MAX_CODEX_BACKGROUND_THREADS,
  reconcileBackgroundTerminals,
} from "./background-terminals";
import { CodexCommandOutputTails } from "./background-output";
import {
  mergeCodexRateLimitSnapshot,
  normalizeCodexQuota,
  provenanceFromCodexLayers,
  type CodexRateLimitSnapshotLike,
} from "../../provider-diagnostics";
import type { PreparedBoundary } from "../../containment/types";

const AGENT_ID = "codex";
const NETWORK_CHECK_MS = 2_000;
const BACKGROUND_LIST_CONCURRENCY = 8;
const BACKGROUND_TERMINAL_POLL_MS = 5_000;
const MAX_GUARDIAN_DENIED_ACTIONS = 10;
const CLIENT_INFO = { name: "Zeros", version: "0.0.5", title: "Zeros Mac App" };

/** How long after a cancel() an orphan turn (one that starts with no prompt
 *  in flight) is still interrupted on sight. Covers codex's trigger-turn
 *  wake: a child finishing around the interrupt starts a fresh parent turn
 *  AFTER the cancelled prompt already settled. Long enough for the child's
 *  graceful abort + mailbox delivery; short enough to never touch a
 *  human-initiated follow-up (which also sets turnActive). */
const POST_CANCEL_INTERRUPT_MS = 15_000;

/** How long drainCollabTurns lingers after the last tracked turn completes,
 *  waiting for codex's trigger_turn mailbox wake (the fresh parent turn that
 *  delivers a finished child's report). Local scheduling — sub-second in
 *  practice; 1.5s is a comfortable margin that only collab turns ever pay. */
const COLLAB_GRACE_MS = 1_500;

/** Fail-closed response used whenever lifecycle teardown abandons a parked
 * approval without a user choice. */
const CANCELLED_PERMISSION_RESPONSE = {
  outcome: { outcome: "cancelled" },
} as RequestPermissionResponse;

// Children inherit their parent's policy and can outlive it. Retain a
// tracked child's own policy even when another parent turn starts.
function usesGranularPolicy(session: CodexSession, threadId: unknown): boolean {
  const thread = typeof threadId === "string" ? threadId : session.threadId;
  if (session.activeTurns.has(thread)) return session.granularThreads.has(thread);
  return (session.turnActive || thread !== session.threadId) && typeof session.activeTurnSettings?.approvalPolicy === "object";
}

/** Who decides what this session's Codex asks. The person where the checker of its mode couldn't. */
function reviewerFor(session: Pick<CodexSession, "policyRequirements" | "modeId" | "checkFailed" | "threadModel">, model: string | undefined): { approvalsReviewer?: CodexApprovalsReviewer } {
  return codexApprovalsReviewer(session.policyRequirements, model ?? session.threadModel, session.checkFailed ? "ask" : session.modeId);
}

/** Whether a host session's command is to start in a folder that is hidden from it. Linux would start it in the home
 * folder instead, so it doesn't start at all. */
function startsHidden({ hostHidden }: Pick<CodexSession, "hostHidden">, cwd: unknown): boolean {
  return !!hostHidden && process.platform !== "win32" && typeof cwd === "string" && codexHides(hostHidden, [cwd]);
}

/** `/review` is a harness command, not a Zeros prompt convention. Recognize
 * only the bare, attachment-free command so ordinary prose and custom review
 * requests keep flowing through the normal turn path. */
export function isCodexWorkingTreeReviewPrompt(
  prompt: ContentBlock[],
): boolean {
  return (
    prompt.length === 1 &&
    prompt[0]?.type === "text" &&
    prompt[0].text.trim() === "/review"
  );
}

const CODEX_MODES: SessionMode[] = [
  {
    id: "ask",
    name: "Ask First",
    description: "Prompt before every tool call (sandbox: workspace-write).",
  },
  {
    id: "auto-edit",
    name: "Auto-Edit",
    description:
      "Codex's own safety check decides about anything outside the workspace. You are asked when it can't run.",
  },
  {
    id: "full-access",
    name: "Full Access",
    description: "Run without permission prompts. Connected tools can still ask questions.",
  },
  {
    id: "read-only",
    name: "Read-Only",
    description: "Plan only; no edits or commands.",
  },
] as never;

export type CodexModeId = "ask" | "auto-edit" | "full-access" | "read-only";

/** The modes managed policy permits exactly. Every mode is offered when no
 * requirements are configured or the app-server cannot report them. */
export function codexAvailableModes(
  requirements: CodexPolicyRequirements | null,
): SessionMode[] {
  return CODEX_MODES.filter((mode) =>
    codexModeAllowed(mode.id as CodexModeId, requirements),
  );
}

/** Resolve the renderer's persisted permission posture (plus legacy/native
 * spellings) before thread/start. AGENT_SET_MODE remains the live update path,
 * but seeding from env closes the create/resume window in which the first turn
 * previously ran in `ask` regardless of what the user selected. Unknown values
 * fail safe to Ask First. */
export function codexModeFromEnv(
  env: Record<string, string> | undefined,
): CodexModeId {
  switch (env?.ZEROS_PERMISSION_MODE?.trim().toLowerCase()) {
    case "plan":
    case "plan-only":
    case "read-only":
      return "read-only";
    case "auto":
    case "auto-edit":
      return "auto-edit";
    case "danger":
    case "full":
    case "full-access":
      return "full-access";
    case "tool-approval":
    case "ask":
    default:
      return "ask";
  }
}

/** Per-pending-approval state. Keyed by Zeros permissionId so
 *  respondToPermission can route the user's decision back to the
 *  right runtime AND know which method-specific response shape to
 *  build. */
export interface PendingApproval {
  runtime: CodexAppServerHandle;
  method: CodexApprovalMethod;
  /** Raw codex params — kept for diagnostics if mapping fails. */
  params: Record<string, unknown>;
}

type CodexAdvertisedModel = AdvertisedModel & { speedTiers?: CodexSpeedTiers };

function nativeModelProvider(raw: unknown): string | null {
  const provider = (raw as { modelProvider?: unknown } | null)?.modelProvider;
  return typeof provider === "string" ? provider : null;
}

/** Another server's fault says nothing about OpenAI's own service. Under Codex's own
 * `openai_base_url` the provider is still called openai, but an HTTP error names the address. */
function openAiServes(message: string, modelProvider: string | null): boolean {
  if (modelProvider !== null && modelProvider !== "openai") return false;
  const at = message.lastIndexOf(", url: ");
  const address = at < 0 ? "" : message.slice(at + 7).split(/[\s,]/, 1)[0];
  return !URL.canParse(address) || /(?:^|\.)(?:openai|chatgpt)\.com$/.test(new URL(address).hostname);
}

/** Add when OpenAI's own usage limit resets. Another server's fault says nothing
 * about OpenAI: neither its service nor the person's limits there. */
function withOpenAiState(session: CodexSession, native: ProviderError): ProviderError {
  return openAiServes(native.message, session.modelProvider)
    ? { ...native, limitResetsAt: codexLimitResetsAt(native.code, session.latestRateLimits) }
    : { ...native, outage: undefined };
}

function selectedFastTier(session: CodexSession, model: string | undefined): string | null {
  const mode = session.env?.ZEROS_FAST_MODE;
  const tiers = session.modelState.models?.find(entry => entry.value === model)?.speedTiers;
  return serviceTierForSpeed(codexSpeedFromEnv(mode, session.env?.ZEROS_SPEED), tiers);
}

export interface CodexSession {
  idleStop?: Promise<void>;
  lastNetwork?: SessionNetwork;
  networkCheck?: AbortController;
  waking?: Promise<CodexSession>;
  deleted?: boolean;
  restoringIdleTurn?: boolean;
  idleTurn?: { id: string; status: "completed" | "interrupted" };
  interruptFlights: number;
  idleInventory?: Awaited<ReturnType<typeof readCodexSessionInventory>>;
  idleGoal?: AgentGoal | null;
  exactModelFailure?: Error;
  modelSelection: FallbackModelSelection;
  readonly modelState: AccountModelState<CodexAdvertisedModel[]>;
  readonly modelDiscovery: AccountModelDiscovery<CodexAdvertisedModel[]>;
  zerosSessionId: string;
  cwd: string;
  env?: Record<string, string>;
  cliBinary?: string;
  /** Admission options a Local connection change reboots this thread with. */
  readonly boot: {
    authenticationContext?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
  };
  /** On a remote host, what this process hides from its commands. It can't take a new list. */
  hostHidden?: readonly string[];
  /** Whether Codex has written this conversation down, which it does with the first turn. Before that nothing can be resumed. */
  recorded: boolean;
  /** A connection change that arrived during a turn; applied at the next one. */
  pendingConnection?: ProviderCredentialUpdate;
  /** A replacement thread is empty. Reject its first send before native I/O
   * so the existing load/replay recovery can rebuild that prompt's context. */
  needsHistoryReplay?: boolean;
  territory?: AgentFilesystemTerritory;
  /** Authoritative placement and original lifecycle. */
  executionBoundary?: PreparedBoundary;
  runtime: CodexAppServerHandle;
  translator: CodexAppServerTranslator;
  notifications: CodexThreadNotifications;
  /** Codex threadId — captured from thread/start (new) or thread/resume (load). */
  threadId: string;
  excludedMcpServers: Set<string>;
  mcpNames: CodexMcpNames;
  /** Account inventory follows the scope admitted with this thread. */
  accountExtensionsEnabled?: boolean;
  /** An imported local namesake is not the provider's account app bridge. */
  accountAppBridgeEnabled?: boolean;
  /** Codex session-tree identity. Forked threads retain this root id; it is
   * descriptive provider scope and never a Zeros execution route. */
  providerSessionId: string;
  /** The thread's resolved model (thread/start `model`; best-effort on
   *  resume). Fallback for turn/start's collaborationMode.settings.model when
   *  the composer supplies no per-turn model — Settings.model is REQUIRED and
   *  takes precedence over the top-level model, so it must never be wrong. */
  threadModel: string | null;
  /** Composite mode applied as turn/start overrides. */
  modeId: CodexModeId;
  /** Approval/sandbox allow-lists from `configRequirements/read` at boot;
   *  null when unrestricted or unreported. */
  policyRequirements: CodexPolicyRequirements | null;
  steerReceipts?: CodexSteerReceipts;
  /** Most recent in-flight turn id, for interruptTurn(). */
  activeTurnId: string | null;
  /** Settings belong to one prompt and runtime, including its pending ACK.
   * A queued config change must never continue on a successor's turn id. */
  activeTurnSettings?: {
    approvalPolicy?: CodexApprovalPolicy;
    runtime: CodexAppServerHandle;
    turnId?: string;
    terminal?: CodexSession["idleTurn"];
    model?: string;
    effort: ReturnType<typeof mapCodexEffortFromEnv>;
    fastTier: string | null;
    /** Who was to decide when the turn began. */
    reviewer?: CodexApprovalsReviewer;
    pending?: Promise<void>;
  };
  /** Everybody who was to decide in this session so far. */
  reviewers: Set<CodexApprovalsReviewer | undefined>;
  /** Codex's own check couldn't run: the person decides, until the mode or the model changes. */
  checkFailed: boolean;
  /** EVERY in-flight turn in this session's app-server child, keyed
   *  threadId → turnId. The parent thread is one entry; codex collab
   *  subagents (spawn_agent / wait) run as SIBLING THREADS inside the
   *  same child and stream their own turn/item notifications over this
   *  connection. cancel() sweeps this map — interrupting only the
   *  parent turn left subagent turns running, so tool calls kept
   *  streaming after the UI showed STOPPED BY USER. */
  activeTurns: Map<string, string>;
  granularThreads: Set<string>;
  /** On a remote host: the commands that each thread's running turn started, by item. */
  turnCommands: Map<string, { turnId: string; items: Set<string> }>;
  /** A collab SUBAGENT thread (any thread ≠ the session's parent thread)
   *  surfaced during the current prompt. Reset per prompt(). Drives
   *  drainCollabTurns' entry: `activeTurns.size > 0` alone misses the
   *  window where the child finished a beat BEFORE the parent's runTurn
   *  resolved — the trigger_turn wake is still coming, so the grace
   *  phase must run for any turn that had collab activity at all. */
  sawCollabTurns: boolean;
  cancelRequested: boolean;
  /** Wall-clock deadline (ms epoch; 0 = inactive) after a cancel() during
   *  which a turn that starts while NO prompt is in flight is interrupted
   *  on sight. Codex delivers a finishing child agent's completion message
   *  with trigger_turn=true, which STARTS A FRESH PARENT TURN even after
   *  the parent was interrupted (codex-rs tasks/mod.rs
   *  maybe_start_turn_for_pending_work) — without this window that orphan
   *  turn streams into the chat after STOPPED BY USER. */
  postCancelInterruptUntil: number;
  /** permissionId → pending state (the adapter is the owner of these
   *  ids; the runtime tracks its own JSON-RPC-side promise map by the
   *  same id). */
  pendingApprovals: Map<string, PendingApproval>;
  /** questionId → pending blocking-question state (runtime + the request we
   *  built, for answer reshaping + dismiss). Twin of pendingApprovals. */
  pendingQuestions: Map<
    string,
    {
      runtime: CodexAppServerHandle;
      request: QuestionRequest;
      native: CodexUserInputRequest;
      toolCallId?: string;
    }
  >;
  /** Optional native questions have no parked JSON-RPC resolver. Answers
   * travel through the ordinary message path; retain only their receipts. */
  pendingAsyncQuestions: Map<string, QuestionRequest>;
  /** itemId → the file paths of a fileChange item, captured as items stream.
   *  A fileChange APPROVAL request carries only the itemId (its params have
   *  no changes[]), so to show WHICH / HOW MANY files a patch touches we
   *  correlate the approval back to the streamed item's changes here. One
   *  Codex patch can span several files in a single gate. */
  fileEditPathsByItemId: Map<string, string[]>;
  /** Latest auth state from `account/updated` notifications. We capture
   *  it so the gateway's listAgents probe and any UI surface can reflect
   *  reality without re-running `codex login status`. null until the
   *  server fires the first event (post-initialized + post-login). */
  authMode: string | null;
  /** Signed in with an OpenAI API key, so a turn's tokens can be priced. */
  apiKeyBilling: boolean;
  /** The thread's native model provider id; "openai" for OpenAI's API. */
  modelProvider: string | null;
  accountUserId?: string;
  accountCheck?: symbol;
  planType: string | null;
  /** Latest sparse-merged native rate-limit snapshot. */
  latestRateLimits: CodexRateLimitSnapshotLike | null;
  /** Set after an authoritative signed-out account update. It fences sparse
   * rate-limit events and an already-in-flight initial read from resurrecting
   * the previous account's quota after logout. */
  quotaUpdatesSuppressed: boolean;
  settingsUsageOwner?: AgentProviderQuota["settingsUsageOwner"];
  /** True between `prompt()` start and settle. Lets the runtime-exit
   *  handler tell a mid-turn crash (owned by the in-flight prompt()'s
   *  recoverable retry) from an idle crash (broadcast so the chat shows
   *  reconnecting). */
  turnActive: boolean;
  /** Time-to-first-token for this thread's turns. `turn/started` acknowledges
   *  within milliseconds of `turn/start`, so the settled duration alone could
   *  never say whether a slow turn was slow to BEGIN or slow to finish. */
  firstToken: FirstTokenLatency;
  /** No turn on this app-server child has produced output yet. */
  sawFirstTurnOutput: boolean;
  /** Flips false the moment the `codex app-server` child exits. Checked at
   *  `prompt()` entry so a send that lands after the child died self-heals
   *  (throw recoverable transport-closed → the renderer rebuilds) instead
   *  of writing turn/start to a dead JSON-RPC client (a hard failure). */
  runtimeAlive: boolean;
  /** How it exited, once it has. */
  runtimeExit?: ProcessExit;
  /** Set by the exit handler when the child dies DURING the active turn.
   *  prompt() reads it to throw a recoverable transport-closed (the
   *  renderer auto-rebuilds + resends — no manual "send again") instead of
   *  the generic protocol-error that stranded the user before. */
  childExitedMidTurn: boolean;
  /** Parent plus bounded loaded descendant threads whose detached terminals
   * belong to this exact Zeros execution. */
  backgroundThreadIds: Set<string>;
  /** Last confirmed replace snapshot and the private native routing index. */
  backgroundTasks: Map<string, BackgroundTask>;
  backgroundTaskTargets: Map<string, { threadId: string; processId: string }>;
  /** Coalesces rapid repeated Stop gestures for one exact task. */
  backgroundStopOperations: Map<string, Promise<void>>;
  /** Bounded newest output per command item, read by the output view. */
  commandOutputTails: CodexCommandOutputTails;
  backgroundWaiting: boolean;
  /** Latest-wins invalidation for overlapping list/terminate refreshes. */
  backgroundRefreshEpoch: number;
  /** One self-scheduling revalidation while native terminal rows are visible. */
  backgroundPollTimer: NodeJS.Timeout | null;
  /** Bounded engine-only raw events. The renderer receives only opaque ids and
   * sanitized review metadata, never a command, cwd, argv, or policy payload. */
  guardianDeniedActions: Map<
    string,
    ItemGuardianApprovalReviewCompletedNotification
  >;
  guardianRetryByReviewId: Map<string, string>;
  guardianRetryOperations: Map<string, Promise<void>>;
  /** Invalidates an older in-flight `thread/goal/get` after any confirmed
   * mutation or native goal notification. */
  goalSnapshotEpoch: number;
}

export class CodexAppServerAdapter implements AgentAdapter {
  readonly agentId = AGENT_ID;
  readonly capabilityPorts = {
    backgroundWork: {
      promptAdmission: ({ sessionId }) => {
        const session = this.sessions.get(sessionId);
        if (!session?.backgroundTasks.size) return;
        return session.pendingConnection || !session.runtimeAlive ? "restart" : "reuse";
      },
    },
    sessionTools: {
      inventory: async ({ sessionId }) => {
        const session = this.requireSession(sessionId);
        if (session.idleStop && session.idleInventory) return session.idleInventory;
        const result = await readCodexSessionInventory(
          session.runtime,
          session.threadId,
          {
            cwd: session.cwd,
            excludedMcpServers: session.excludedMcpServers,
            accountExtensionsEnabled: session.accountExtensionsEnabled === true,
            accountAppBridgeEnabled: session.accountAppBridgeEnabled === true,
          },
        );
        if (this.sessions.get(sessionId) !== session)
          throw new Error("This chat session ended.");
        // Inventory is opt-in. Preserve the strict legacy list while projecting
        // the latest native login result into the existing MCP status fields.
        return {
          ...result,
          entries: withCodexMcpNames(result.entries, session.mcpNames),
          groups: result.groups?.map((group) => {
            if (group.kind !== "mcp") return group;
            return {
              ...group,
              entries: withCodexMcpNames(group.entries.map((entry) => {
                const state = session.translator.mcpOauthInventoryState(entry.id, entry.status);
                if (!state) return entry;
                const status = state === "opening" ? "connecting"
                  : state === "connected" && entry.status === "error" ? "error" : state;
                return { ...entry, status, canAuthenticate: state !== "connected" };
              }), session.mcpNames),
            };
          }),
        };
      },
      list: async ({ sessionId }) => {
        const session = this.requireSession(sessionId);
        if (session.idleStop && session.idleInventory) {
          const { groups: _groups, ...snapshot } = session.idleInventory;
          return snapshot;
        }
        const result = await readCodexSessionTools(
          session.runtime,
          session.threadId,
        );
        if (this.sessions.get(sessionId) !== session)
          throw new Error("This chat session ended.");
        return {
          ...result,
          entries: withCodexMcpNames(legacyCodexConnections(result.entries.filter(
            (entry) => !session.excludedMcpServers.has(entry.name),
          )), session.mcpNames),
        };
      },
      authenticate: async ({ sessionId, toolId }) => {
        const session = await this.wake(this.requireSession(sessionId));
        this.ctx.localRuntimeClocks?.changed(sessionId);
        if (session.excludedMcpServers.has(toolId) || session.mcpNames.unavailable.some((server) => server.id === toolId))
          throw new Error("This tool is not connected to the chat.");
        const key = JSON.stringify([sessionId, toolId]);
        const existing = this.toolAuthFlights.get(key);
        if (existing) return existing;
        let attempt: ReturnType<typeof session.translator.beginMcpOauthLogin> | undefined;
        const flight = authenticateCodexSessionTool(
          session.runtime,
          session.threadId,
          toolId,
          name => {
            if (session.excludedMcpServers.has(name) || session.mcpNames.unavailable.some(server => server.id === name))
              throw new Error("This tool is not connected to the chat.");
            attempt = session.translator.beginMcpOauthLogin(toolId, name);
          },
        )
          .then((result) => {
            if (this.sessions.get(sessionId) !== session)
              throw new Error("This chat session ended.");
            if (attempt) session.translator.finishMcpOauthLogin(toolId, attempt, result.loginId);
            return { authorizationUrl: result.authorizationUrl };
          })
          .catch((error) => {
            if (attempt) session.translator.failMcpOauthLogin(toolId, attempt);
            throw error;
          })
          .finally(() => {
            if (this.toolAuthFlights.get(key) === flight)
              this.toolAuthFlights.delete(key);
          });
        this.toolAuthFlights.set(key, flight);
        return flight;
      },
    },
    extensions: {
      list: (opts) =>
        this.withMemoryRuntime(opts, async (runtime) => {
          const inventoryRuntime = boundedCodexInventoryRuntime(runtime);
          const before = await inventoryRuntime.requestTyped<
            "account/read",
            GetAccountResponse
          >("account/read", { refreshToken: false });
          const result = await readCodexExtensions(
            inventoryRuntime,
            opts.category,
            opts.cwd,
          );
          const after = await runtime.requestTyped<
            "account/read",
            GetAccountResponse
          >("account/read", { refreshToken: false }, { timeoutMs: 3_000 });
          if (JSON.stringify(before) !== JSON.stringify(after)) {
            return {
              entries: [],
              warnings: [
                "The Codex account changed during discovery. Refresh to retry.",
              ],
              partial: true,
              sources: [
                {
                  id: "account",
                  kind: "account" as const,
                  state: "partial" as const,
                },
              ],
            };
          }
          // Each app-server is a fresh policy/account snapshot. Its source must
          // not be retained across a failed read in another runtime.
          result.identity = randomUUID();
          if (before.account?.type === "chatgpt" && before.account.email)
            result.account = { label: before.account.email };
          return result;
        }),
    },
    browser: { nativeSession: true },
    runtimeConfiguration: {
      updateCredentials: (opts) => this.updateCredentials(opts),
    },
    account: {
      readQuota: (opts) => this.readProviderQuota(opts),
    },
    configuration: {
      manageProviders: (opts, command, handoff) => this.withMemoryRuntime(opts, runtime => manageCodexProviders(runtime, command, handoff), true),
      readProvenance: (opts) => this.readConfigurationProvenance(opts),
    },
    memory: {
      readSettings: (opts) => this.readMemorySettings(opts),
      updateSettings: (opts) => this.updateMemorySettings(opts),
      reset: (opts) => this.resetMemory(opts),
    },
    goal: {
      get: (opts) => this.getGoal(opts),
      set: (opts) => this.setGoal(opts),
      clear: (opts) => this.clearGoal(opts),
    },
    safety: {
      retryDeniedAction: (opts) => this.retryDeniedAction(opts),
    },
  } satisfies AgentCapabilityPorts;
  /** Zeros' first-turn instruction rides the app-server's NATIVE channel
   *  (`thread/start|resume.developerInstructions`) instead of an in-band
   *  <system_instruction> first user turn — it survives compaction and never
   *  masquerades as user speech. The gateway sees this flag, passes
   *  `systemInstruction` to newSession/loadSession, and skips its prepend.
   *  developerInstructions (NOT baseInstructions — that would REPLACE Codex's
   *  entire built-in system prompt) layers on top of the stock persona. */
  readonly nativeSystemInstruction = true;

  private readonly ctx: AgentAdapterContext;
  private readonly sessions = new Map<string, CodexSession>();
  private readonly providerLogs = new Map<string, (message: string) => void>();
  private readonly wakingCompactions = new Map<string, { wake: Promise<CodexSession>; start: Promise<void> }>();
  /** Survives the temporary absence of a session during a connection restart. */
  private readonly promptCancellations = new Map<string, Set<AbortController>>();
  private readonly toolAuthFlights = new Map<
    string,
    Promise<{ authorizationUrl: string }>
  >();
  /** Last confirmed account snapshot across live runtimes and one-shot reads.
   * Rolling updates merge with their own runtime's confirmed snapshot. */
  private latestRateLimitSnapshot: CodexRateLimitSnapshotLike | null = null;
  /** Invalidates in-flight reads across account boundaries and disposal. */
  private quotaSnapshotEpoch = 0;
  /** Latest requested read or rolling update owns publication within an account. */
  private quotaSnapshotRevision = 0;
  /** Zeros session ids being torn down intentionally — so the resulting
   *  app-server child exit doesn't broadcast an agent-wide death. One
   *  `codex app-server` child runs per session, but onAgentExit is
   *  agent-wide + broadcast, so an intentional teardown is tracked here
   *  to suppress it. */
  private readonly disposing = new Set<string>();
  /** Memoized InitializeResponse — built once, then replaced in place when
   *  model/list discovery (discoverModels) populates `_meta.models`. The
   *  gateway re-polls initialize (modelsDynamic) until that lands. */
  private cachedInitialize: InitializeResponse | null = null;
  private readonly modelDiscovery = new AccountModelDiscovery<CodexAdvertisedModel[]>(
    () => this.ctx.authenticationContext?.() ?? "default",
    { ttlMs: ACCOUNT_MODEL_TTL_MS, timeoutMs: 5_000 },
  );

  constructor(ctx: AgentAdapterContext) {
    this.ctx = ctx;
  }

  /** Throwaway runtime for the config/memory/quota reads. Every operation here
   *  is a bare RPC — none of them calls `thread/start`, which is the only thing
   *  that spins up MCP servers (`mcpServer/startupStatus/updated` is
   *  thread-scoped by contract). So these runtimes really do run with no MCP,
   *  and `mcpServers: []` below is honest for them.
   *
   *  It is honest only because of that. `mcpServers: []` means "Zeros injects
   *  none"; the user's native `~/.codex/config.toml` servers still load, since
   *  these Local metadata reads retain CODEX_HOME (shared/config-isolation.ts). An
   *  operation added here that DOES start a thread must disable them
   *  explicitly in the thread configuration. */
  private async withMemoryRuntime<T>(
    opts: {
      cwd: string;
      env?: Record<string, string>;
      cliBinary?: string;
      executionBoundary?: PreparedBoundary;
    },
    operation: (runtime: CodexAppServerHandle) => Promise<T>,
    privateSettings = false,
  ): Promise<T> {
    const runtime = await bootCodexAppServerRuntime({
      cwd: opts.cwd,
      env: opts.env,
      cliBinary: opts.cliBinary,
      clientInfo: CLIENT_INFO,
      executionBoundary: opts.executionBoundary,
      mcpServers: [],
      logTag: "codex-app-server:memory",
      privateSettings,
      onStderr: privateSettings ? undefined : (line) => this.ctx.emit.onAgentStderr(this.agentId, line),
    });
    try {
      return await operation(runtime);
    } finally {
      await runtime.dispose();
    }
  }

  async readConfigurationProvenance(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentConfigurationProvenance> {
    return this.withMemoryRuntime(opts, async (runtime) => {
      const response = await runtime.requestTyped<
        "config/read",
        { layers: unknown }
      >("config/read", { includeLayers: true });
      return provenanceFromCodexLayers(
        response.layers,
        Boolean(opts.territory),
      );
    });
  }

  private async readProviderRateLimitSnapshot(
    runtime: CodexAppServerHandle,
  ): Promise<RateLimitSnapshot & CodexRateLimitSnapshotLike> {
    const response = await runtime.requestTyped<
      "account/rateLimits/read",
      GetAccountRateLimitsResponse
    >("account/rateLimits/read", undefined);
    if (!response?.rateLimits)
      throw new Error("Codex did not return a usage snapshot.");
    return {
      ...response.rateLimits,
      accountId: response.accountId ?? null,
      ordinaryUsageAllowed: response.ordinaryUsageAllowed ?? null,
    };
  }

  async readProviderQuota(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentProviderQuota | null> {
    const epoch = this.quotaSnapshotEpoch;
    const revision = ++this.quotaSnapshotRevision;
    const snapshot = await this.withMemoryRuntime(opts, (runtime) =>
      this.readProviderRateLimitSnapshot(runtime),
    );
    // Runtime cleanup is asynchronous too: validate after the entire operation
    // so a newer refresh/account boundary cannot be overtaken during disposal.
    if (
      epoch !== this.quotaSnapshotEpoch ||
      revision !== this.quotaSnapshotRevision
    )
      throw new Error(
        "Codex usage changed while refreshing. Refresh to retry.",
      );
    this.adoptQuotaSnapshot(snapshot);
    return normalizeCodexQuota(snapshot);
  }

  private async readMemorySettingsFromRuntime(
    runtime: CodexAppServerHandle,
  ): Promise<{ settings: AgentMemorySettings; userVersion: string | null }> {
    const response = await runtime.requestTyped<
      "config/read",
      {
        config: unknown;
        layers: Array<{ name: { type?: string }; version: string }> | null;
      }
    >("config/read", { includeLayers: true });
    const config =
      response.config && typeof response.config === "object"
        ? (response.config as Record<string, unknown>)
        : {};
    const features =
      config.features && typeof config.features === "object"
        ? (config.features as Record<string, unknown>)
        : {};
    const memories =
      config.memories && typeof config.memories === "object"
        ? (config.memories as Record<string, unknown>)
        : {};
    return {
      settings: {
        providerId: AGENT_ID,
        // Codex local memories are opt-in. Missing config must remain off.
        localMemoriesEnabled: features.memories === true,
        // The native key is negative; expose a positive product setting.
        toolAssistedGenerationEnabled:
          memories.disable_on_external_context !== true,
        canReset: true,
      },
      userVersion:
        response.layers?.find((layer) => layer.name.type === "user")?.version ??
        null,
    };
  }

  async readMemorySettings(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentMemorySettings> {
    return this.withMemoryRuntime(
      opts,
      async (runtime) =>
        (await this.readMemorySettingsFromRuntime(runtime)).settings,
    );
  }

  async updateMemorySettings(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
    settings: Partial<
      Pick<
        AgentMemorySettings,
        "localMemoriesEnabled" | "toolAssistedGenerationEnabled"
      >
    >;
  }): Promise<AgentMemorySettings> {
    const updated = await this.withMemoryRuntime(opts, async (runtime) => {
      const write = async (): Promise<AgentMemorySettings> => {
        const current = await this.readMemorySettingsFromRuntime(runtime);
        const edits = [
          ...(opts.settings.localMemoriesEnabled === undefined
            ? []
            : [
                {
                  keyPath: "features.memories",
                  value: opts.settings.localMemoriesEnabled,
                  mergeStrategy: "upsert" as const,
                },
              ]),
          ...(opts.settings.toolAssistedGenerationEnabled === undefined
            ? []
            : [
                {
                  keyPath: "memories.disable_on_external_context",
                  value: !opts.settings.toolAssistedGenerationEnabled,
                  mergeStrategy: "upsert" as const,
                },
              ]),
        ];
        await runtime.requestTyped("config/batchWrite", {
          edits,
          expectedVersion: current.userVersion,
          reloadUserConfig: true,
        });
        return (await this.readMemorySettingsFromRuntime(runtime)).settings;
      };

      try {
        return await write();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/(?:version|conflict|stale)/i.test(message)) throw error;
        // User config changed between read and write. Re-read and retry the
        // same idempotent boolean edits once; never loop over external writes.
        return write();
      }
    });

    if (opts.settings.localMemoriesEnabled !== undefined) {
      const mode = updated.localMemoriesEnabled ? "enabled" : "disabled";
      const live = Array.from(this.sessions.values()).filter(
        (session) => session.runtimeAlive,
      );
      const results = await Promise.allSettled(
        live.map((session) =>
          session.runtime.requestTyped("thread/memoryMode/set", {
            threadId: session.threadId,
            mode,
          }),
        ),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          this.ctx.emit.onAgentStderr(
            this.agentId,
            `[codex-app-server] Failed to synchronize memory mode on a live thread: ${
              result.reason instanceof Error
                ? result.reason.message
                : String(result.reason)
            }`,
          );
        }
      }
    }
    return updated;
  }

  async resetMemory(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<void> {
    await this.withMemoryRuntime(opts, (runtime) =>
      runtime.requestTyped("memory/reset", undefined),
    );
  }

  async getGoal(opts: { sessionId: string }): Promise<AgentGoal | null> {
    const session = this.requireSession(opts.sessionId);
    if (session.idleStop) return session.idleGoal ?? null;
    const response = await session.runtime.requestTyped<
      "thread/goal/get",
      ThreadGoalGetResponse
    >("thread/goal/get", { threadId: session.threadId });
    return response.goal ? canonicalGoal(response.goal) : null;
  }

  async setGoal(opts: {
    sessionId: string;
    origin?: "user";
    update: {
      objective?: string;
      status?: AgentGoal["status"];
      tokenBudget?: number | null;
    };
  }): Promise<AgentGoal> {
    const session = await this.wake(this.requireSession(opts.sessionId));
    this.ctx.localRuntimeClocks?.changed(opts.sessionId);
    const response = await session.runtime.requestTyped<
      "thread/goal/set",
      ThreadGoalSetResponse
    >("thread/goal/set", {
      threadId: session.threadId,
      ...opts.update,
      ...(opts.origin ? { origin: opts.origin } : {}),
    });
    session.goalSnapshotEpoch += 1;
    return canonicalGoal(response.goal);
  }

  async clearGoal(opts: { sessionId: string; origin?: "user" }): Promise<void> {
    const session = await this.wake(this.requireSession(opts.sessionId));
    this.ctx.localRuntimeClocks?.changed(opts.sessionId);
    await session.runtime.requestTyped("thread/goal/clear", {
      threadId: session.threadId,
      ...(opts.origin ? { origin: opts.origin } : {}),
    });
    session.goalSnapshotEpoch += 1;
  }

  async retryDeniedAction(opts: {
    sessionId: string;
    retryId: string;
  }): Promise<void> {
    const session = await this.wake(this.requireSession(opts.sessionId));
    this.ctx.localRuntimeClocks?.changed(opts.sessionId);
    const inFlight = session.guardianRetryOperations.get(opts.retryId);
    if (inFlight) return inFlight;
    const event = session.guardianDeniedActions.get(opts.retryId);
    if (!event) {
      throw new Error("This denied action is no longer available to retry.");
    }
    const operation = session.runtime
      .requestTyped("thread/approveGuardianDeniedAction", {
        threadId: session.threadId,
        event: codexDeniedAction(event),
      })
      .then(() => {
        session.guardianDeniedActions.delete(opts.retryId);
        session.guardianRetryByReviewId.delete(event.reviewId);
        session.translator.markSafetyReviewRetried(opts.retryId);
      })
      .finally(() => {
        session.guardianRetryOperations.delete(opts.retryId);
      });
    session.guardianRetryOperations.set(opts.retryId, operation);
    return operation;
  }

  async initialize(): Promise<InitializeResponse> {
    const current = this.modelDiscovery.current();
    const session = [...this.sessions.values()].find(candidate =>
      candidate.modelState === current && candidate.runtimeAlive && !this.disposing.has(candidate.zerosSessionId));
    // Metadata reads never boot a runtime or hold a picker behind the network.
    // Only an already admitted live session can refresh this account.
    if (session) void this.discoverModels(session);
    return advertiseAgentCapabilities(this, this.initializeResponse());
  }

  async initializeSession(sessionId: string): Promise<InitializeResponse> {
    const session = this.sessions.get(sessionId);
    if (session?.idleStop) return advertiseAgentCapabilities(this, this.initializeResponse());
    const base = buildInitializeResponse();
    if (!session || !session.runtimeAlive || this.disposing.has(sessionId))
      return advertiseAgentCapabilities(this, base);
    return this.initialize();
  }

  /** Memoized InitializeResponse so model/list discovery can populate
   *  `_meta.models` on a stable object that the gateway re-poll re-reads. */
  private initializeResponse(): InitializeResponse {
    if (!this.cachedInitialize) {
      this.cachedInitialize = buildInitializeResponse();
    }
    const models = this.modelDiscovery.current().models;
    if (this.cachedInitialize._meta?.models !== models) {
      const { models: _previous, modelsAccountScoped: _previousScope, ...meta } = this.cachedInitialize._meta ?? {};
      this.cachedInitialize = {
        ...this.cachedInitialize,
        _meta: { ...meta, ...(models !== undefined ? { models, modelsAccountScoped: true } : {}) },
      };
    }
    return this.cachedInitialize;
  }

  /** Pull Codex's live model catalog (+ per-model reasoning-effort ladder) from
   *  the booted app-server via `model/list`, and surface it on the cached
   *  InitializeResponse `_meta.models` — replacing the bundled-catalog
   *  CAPABILITY fallback with this account's real answers. Row names stay
   *  curated: `displayName` travels as advisory `label` only (see
   *  AdvertisedModel.label). Best-effort + shared within the selected account.
   *  The Codex ReasoningEffort ladder is normalized into Zeros' composer tokens in the
   *  server's intended order (`ultra` → `ultracode`; none/minimal dropped).
   *
   *  Both capabilities follow the AdvertisedModel contract: a field the
   *  response actually CARRIES is authoritative for this account/runtime even
   *  when it answers "none" (an empty ladder, no fast tier), while a field the
   *  response OMITS is left unset so the renderer keeps its bundled fallback.
   *  Collapsing those two cases would let an older/leaner `model/list` payload
   *  silently strip the effort and Fast controls off every model. */
  private async discoverModels(session: CodexSession): Promise<void> {
    return session.modelDiscovery.discover(session.modelState, () => this.readModels(session.runtime));
  }

  private async readModels(runtime: CodexAppServerHandle): Promise<CodexAdvertisedModel[]> {
      type CatalogPage = {
        data?: Array<{
          id?: string;
          displayName?: string;
          hidden?: boolean;
          supportedReasoningEfforts?: Array<{ reasoningEffort?: string }>;
          serviceTiers?: Array<{ id?: string }>;
          additionalSpeedTiers?: string[];
        }>;
        nextCursor?: string | null;
      };
      const rows: NonNullable<CatalogPage["data"]> = [];
      const seen = new Set<string>();
      const deadline = performance.now() + 5_000;
      let cursor: string | undefined;
      do {
        const timeoutMs = Math.ceil(deadline - performance.now());
        if (timeoutMs <= 0 || seen.size >= 32) throw new Error("Codex model discovery exceeded its budget");
        const resp = await runtime.requestTyped<
        "model/list",
        CatalogPage
        >("model/list", { includeHidden: false, ...(cursor ? { cursor } : {}) }, { timeoutMs });
        if (!Array.isArray(resp?.data) || rows.length + resp.data.length > 2_048)
          throw new Error("Codex model discovery returned an incomplete catalog");
        rows.push(...resp.data);
        if (resp.nextCursor != null && (typeof resp.nextCursor !== "string" || !resp.nextCursor || resp.nextCursor.length > 4_096 || seen.has(resp.nextCursor)))
          throw new Error("Codex model discovery returned an invalid cursor");
        cursor = resp.nextCursor ?? undefined;
        if (cursor) seen.add(cursor);
      } while (cursor);
      const models: CodexAdvertisedModel[] = [];
      for (const m of rows) {
        if (typeof m?.id !== "string" || !m.id.trim() || m.id.length > 256)
          throw new Error("Codex model discovery returned an invalid model");
        if (m.hidden) continue;
        // An advertised ladder that maps to nothing (Codex offered only
        // none/minimal, which Zeros' composer has no token for) stays an
        // explicit [] — there is genuinely no effort the user could pick that
        // this model accepts.
        const effortLevels = Array.isArray(m.supportedReasoningEfforts)
          ? m.supportedReasoningEfforts
              .map((e) => e.reasoningEffort)
              .map(mapCodexAdvertisedEffort)
              .filter((e): e is string => typeof e === "string")
          : undefined;
        const speedTiers = codexSpeedTiers(m);
        models.push({
          value: m.id,
          // Advisory only — the curated catalog names every codex row.
          label: m.displayName || m.id,
          ...(effortLevels !== undefined ? { effortLevels } : {}),
          ...(speedTiers ? { speedTiers, supportsFast: !!speedTiers.fast,
            ...(speedTiers.ultrafast ? { supportsUltrafast: true } : {}) } : {}),
        });
      }
      return models;
  }

  private refreshModelsAfterRejection(session: Pick<CodexSession, "modelDiscovery" | "modelState" | "runtime">, error: unknown): void {
    if (normalizeProviderError("codex", error).category !== "model-unavailable") return;
    session.modelDiscovery.invalidate(session.modelState);
    void session.modelDiscovery.discover(session.modelState, () => this.readModels(session.runtime));
  }

  async newSession(opts: {
    authenticationContext?: string;
    executionId?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<{ session: NewSessionResponse; initialize: InitializeResponse }> {
    const { session } = await this.bootSession({
      authenticationContext: opts.authenticationContext,
      cwd: opts.cwd,
      env: opts.env,
      cliBinary: opts.cliBinary,
      mcpServers: opts.mcpServers,
      designSkill: opts.designSkill,
      systemInstruction: opts.systemInstruction,
      territory: opts.territory,
      executionBoundary: opts.executionBoundary,
      kind: "new",
      zerosSessionId: opts.executionId,
    });
    // Surface Codex's real model catalog (+ effort ladder) onto the cached
    // initialize BEFORE returning, so the session's picker reflects the live
    // models immediately (not the bundled fallback). Shared per account + bounded
    // by model/list's own timeout; never throws.
    await this.discoverModels(session);
    const initialize = await this.initializeSession(session.zerosSessionId);
    return {
      // Canonical SessionModeState is { currentModeId, availableModes } — the
      // renderer reads resp.session.modes.availableModes. The old `available`
      // field (+ `as never` casts that hid the mismatch from tsc) left the
      // codex mode pill empty on every new session.
      session: {
        executionId: session.zerosSessionId,
        sessionId: session.zerosSessionId,
        providerBinding: providerBindingForResume("codex", session.threadId, {
          scopeId: session.providerSessionId,
        }),
        modes: {
          currentModeId: session.modeId,
          availableModes: codexAvailableModes(session.policyRequirements),
        },
      },
      initialize,
    };
  }

  async loadSession(opts: {
    authenticationContext?: string;
    executionId?: string;
    providerBinding?: import("@zeros/protocol/identities").ProviderBinding;
    sessionId?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<LoadSessionResponse> {
    // Resume the provider thread into a separately-minted Zeros execution. The
    // native thread id never keys the live runtime or its attachment directory.
    const executionId = opts.executionId ?? opts.sessionId ?? randomUUID();
    const resumeThreadId = opts.providerBinding?.resumeId ?? opts.sessionId;
    if (!resumeThreadId) {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "loadSession",
        message: "Codex resume requires a provider thread binding.",
      });
    }
    if (this.sessions.has(executionId)) {
      await this.disposeSession(executionId);
    }
    const { session, resumedFresh } = await this.bootSession({
      authenticationContext: opts.authenticationContext,
      cwd: opts.cwd,
      env: opts.env,
      cliBinary: opts.cliBinary,
      mcpServers: opts.mcpServers,
      designSkill: opts.designSkill,
      systemInstruction: opts.systemInstruction,
      territory: opts.territory,
      executionBoundary: opts.executionBoundary,
      kind: "resume",
      resumeThreadId,
      zerosSessionId: executionId,
    });
    if (this.ctx.localRuntimeIdle && !this.ctx.onHost && !resumedFresh &&
        session.threadId === resumeThreadId && !this.promptCancellations.has(executionId)) {
      void this.restoreIdleTurn(session);
    }
    // Populate the live model catalog for resumed chats too. Fire-and-forget:
    // loadSession returns no initialize, so the gateway re-poll (modelsDynamic)
    // surfaces `_meta.models` once discovery completes.
    void this.discoverModels(session);
    // Canonical LoadSessionResponse is the TOP-LEVEL { modes, models } (the
    // engine wraps this into AGENT_SESSION_LOADED.response, which the renderer
    // reads as resp.response.modes.availableModes on resume). The old
    // response/session wrapper + `available` field left the mode pill empty on
    // every resumed codex chat.
    return {
      executionId,
      providerBinding: providerBindingForResume("codex", session.threadId, {
        scopeId: session.providerSessionId,
      }),
      modes: {
        currentModeId: session.modeId,
        availableModes: codexAvailableModes(session.policyRequirements),
      },
      resumedFresh,
    };
  }

  /** Fork a Codex thread into another opaque provider binding. Zeros creates
   * and owns the destination conversation separately; this method neither
   * creates a Zeros execution nor projects Codex title/pin/archive/git state.
   * A live source runtime is reused when available, otherwise a bounded
   * short-lived app-server performs the single typed RPC. */
  async forkProviderBinding(opts: {
    providerBinding: ProviderBinding;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<{ providerBinding: ProviderBinding }> {
    const source = coerceProviderBinding(opts.providerBinding);
    if (!source || source.providerId !== AGENT_ID || source.kind !== "native") {
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "forkSession",
        agentId: AGENT_ID,
        message: "Codex fork requires a native Codex thread binding.",
      });
    }

    // A live source runtime may have been admitted with a different cwd,
    // binary, MCP registry, or filesystem authority. Never reuse it for a
    // territory-bound fork; boot the exact, already-qualified target runtime
    // and keep the fork RPC turnless instead.
    const liveSource =
      opts.executionBoundary || opts.territory
        ? undefined
        : Array.from(this.sessions.values()).find(
            (candidate) =>
              candidate.runtimeAlive && candidate.threadId === source.resumeId,
          );
    let runtime = liveSource?.runtime;
    let ownsRuntime = false;
    if (!runtime) {
      try {
        runtime = await bootCodexAppServerRuntime({
          cwd: opts.cwd,
          env: opts.env,
          cliBinary: opts.cliBinary,
          clientInfo: CLIENT_INFO,
          executionBoundary: opts.executionBoundary,
          mcpServers:
            opts.territory && !opts.executionBoundary
              ? []
              : (opts.mcpServers ?? this.ctx.mcpServers),
          logTag: `codex-app-server:fork:${source.resumeId.slice(0, 8)}`,
          onStderr: (line) => this.ctx.emit.onAgentStderr(this.agentId, line),
        });
        ownsRuntime = true;
      } catch (err) {
        throw classifyBootFailure(err, "forkSession");
      }
    }

    try {
      const requirements = liveSource
        ? liveSource.policyRequirements
        : await this.readPolicyRequirements(runtime);
      if (!codexLocalSessionsAllowed(requirements)) {
        throw new AgentFailureError({
          kind: "protocol-error",
          stage: "forkSession",
          agentId: AGENT_ID,
          message: CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE,
        });
      }
      const response = await runtime.requestTyped<
        "thread/fork",
        ThreadForkResponse
      >("thread/fork", {
        threadId: source.resumeId,
        cwd: opts.cwd,
        ...(opts.systemInstruction
          ? { developerInstructions: opts.systemInstruction }
          : {}),
        ephemeral: false,
        // Zeros needs only the new opaque reference. Do not transfer a large
        // turn payload or let a copied goal start hidden provider work before
        // the destination conversation is opened through the common resume.
        excludeTurns: true,
        deferGoalContinuation: true,
        ...codexApprovalsReviewer(requirements, null, codexModeFromEnv(opts.env)),
      });
      const thread = response?.thread;
      if (
        !thread?.id ||
        !thread.sessionId ||
        thread.id === source.resumeId ||
        thread.forkedFromId !== source.resumeId ||
        thread.ephemeral
      ) {
        throw new AgentFailureError({
          kind: "protocol-error",
          stage: "forkSession",
          agentId: AGENT_ID,
          message: "Codex returned an invalid durable thread fork.",
        });
      }
      return {
        providerBinding: providerBindingForResume(AGENT_ID, thread.id, {
          // Read the provider scope from the response; fork lineage is not
          // inferred from the source binding.
          scopeId: thread.sessionId,
        }),
      };
    } catch (err) {
      throw classifyThreadFailure(err, "forkSession");
    } finally {
      if (ownsRuntime) {
        await runtime.dispose().catch((err) => {
          console.warn(
            `[codex-app-server] failed to dispose short-lived fork runtime: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      }
    }
  }

  async listSessions(opts: {
    cwd?: string;
    cursor?: string | null;
  }): Promise<ListSessionsResponse> {
    return listCodexSessions({ cwd: opts.cwd });
  }

  private async restoreIdleTurn(session: CodexSession): Promise<void> {
    // A prompt or native turn supersedes this optional observation, even if it
    // finishes or fails before the reply arrives.
    session.restoringIdleTurn = true;
    try {
      const { data } = await session.runtime.requestTyped<"thread/turns/list", ThreadTurnsListResponse>(
        "thread/turns/list", { threadId: session.threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
      if (!session.restoringIdleTurn || this.sessions.get(session.zerosSessionId) !== session ||
          !session.runtimeAlive || session.deleted) return;
      const last = data[0];
      if (last?.id && (last.status === "completed" || last.status === "interrupted")) {
        session.idleTurn = { id: last.id, status: last.status };
        this.armIdle(session);
      }
    } catch { /* Without a saved turn the runtime stays up until the next turn finishes. */ }
    finally { session.restoringIdleTurn = false; }
  }

  private matchesSavedTurn(turn: ThreadTurnsListResponse["data"][number] | Turn | undefined, expected: CodexSession["idleTurn"]): boolean {
    if (!expected?.id) return false;
    if (turn?.id !== expected.id || turn.status !== expected.status) return false;
    return turn.status === "completed" || (turn.completedAt != null &&
      turn.items.some(item => item.type === "userMessage" && item.content.length > 0));
  }

  private armIdle(s: CodexSession): void {
    const id = s.zerosSessionId;
    if (!this.ctx.localRuntimeIdle || this.ctx.onHost || this.sessions.get(id) !== s || s.idleStop) return;
    const { eligible, confirm, retire } = this.idleChecks(s, "timer");
    this.ctx.localRuntimeClocks?.arm(id, eligible, confirm, retire);
  }

  private idleChecks(s: CodexSession, reason: "timer" | "send") {
    const sending = reason === "send";
    const id = s.zerosSessionId;
    // A send can immediately follow turn/completed while the background
    // terminal list is still being read. Require an idle transport at disposal.
    const eligible = (phase?: "before") =>
      this.sessions.get(id) === s && s.runtimeAlive && (phase === "before" || s.runtime.idle === true) && !s.accountCheck &&
      !!s.idleTurn && !s.deleted && !s.needsHistoryReplay &&
      !s.exactModelFailure && !s.turnActive && (this.promptCancellations.get(id)?.size ?? 0) === (sending ? 1 : 0) &&
      !s.activeTurnId && !s.activeTurns.size && !s.turnCommands.size && !s.activeTurnSettings?.pending &&
      !s.interruptFlights && !s.cancelRequested && Date.now() >= s.postCancelInterruptUntil && !s.pendingConnection &&
      !s.pendingApprovals.size && !s.pendingQuestions.size && !s.pendingAsyncQuestions.size &&
      !s.guardianRetryOperations.size && !s.notifications.hasPendingRuntimeWork &&
      !s.backgroundTasks.size && !s.backgroundWaiting && !s.backgroundStopOperations.size &&
      (sending || !!this.ctx.localRuntimeIdle?.(id, s.threadId));
    const confirm = async (remaining?: () => { timeoutMs: number }) => {
      const descendants = await collectLoadedDescendantThreadIds(
        (method, params, options) => s.runtime.request(method, params, remaining?.() ?? options), s.threadId);
      const threads = new Set([...s.backgroundThreadIds, ...descendants]);
      if (!threads.has(s.threadId) || threads.size >= MAX_CODEX_BACKGROUND_THREADS) return false;
      for (const threadId of threads) {
        const { thread } = await s.runtime.requestTyped<"thread/read", ThreadReadResponse>(
          "thread/read", { threadId, includeTurns: false }, remaining?.());
        if (thread.id !== threadId || thread.status.type !== "idle" ||
            (threadId === s.threadId && (!thread.path || thread.ephemeral !== false))) return false;
        const queue = await s.runtime.requestTyped<"thread/queue/list", ThreadQueueListResponse>(
          "thread/queue/list", { threadId, limit: 1 }, remaining?.());
        if (queue.data.length || queue.nextCursor !== null) return false;
        const { goal } = await s.runtime.requestTyped<"thread/goal/get", ThreadGoalGetResponse>("thread/goal/get", { threadId }, remaining?.());
        if (goal !== null && goal.status !== "complete") return false;
        if (!sending && threadId === s.threadId) s.idleGoal = goal ? canonicalGoal(goal) : null;
        const terminals = await s.runtime.requestTyped<"thread/backgroundTerminals/list", ThreadBackgroundTerminalsListResponse>(
          "thread/backgroundTerminals/list", { threadId, limit: 1 }, remaining?.());
        if (terminals.data.length || terminals.nextCursor !== null) return false;
      }
      const { data } = await s.runtime.requestTyped<"thread/turns/list", ThreadTurnsListResponse>(
        "thread/turns/list", { threadId: s.threadId, ...lastTurnPage(s.idleTurn) }, remaining?.());
      if (!this.matchesSavedTurn(data[0], s.idleTurn)) return false;
      // Keep metadata reads independent of the sleeping transport.
      if (!sending) s.idleInventory = await this.capabilityPorts.sessionTools.inventory({ sessionId: id });
      return true;
    };
    const retire = () => {
      s.runtimeAlive = false;
      s.idleStop = stopIdleRuntime(() => s.runtime.dispose());
    };
    return { eligible, confirm, retire };
  }

  private async wake(s: CodexSession): Promise<CodexSession> {
    if (!s.idleStop) return s;
    const id = s.zerosSessionId;
    const resume = async () => {
      await s.idleStop;
      if (this.sessions.get(id) !== s) throw codexDisconnectedFailure();
      const update = s.pendingConnection;
      const env = update ? withProviderConnection(s.env, update) : s.env;
      const from = nativeHistoryRoot("codex", s.env), to = nativeHistoryRoot("codex", env);
      if (from !== to) await carryCodexThread({ from, to, threadId: s.threadId });
      const { session } = await this.bootSession({
        ...s.boot, idleOwner: s, idleConnection: update, kind: "resume", resumeThreadId: s.threadId, zerosSessionId: id,
        authenticationContext: update?.authenticationContext ?? s.boot.authenticationContext,
        cwd: s.cwd, env: { ...env, ZEROS_PERMISSION_MODE: s.modeId }, cliBinary: update?.cliBinary ?? s.cliBinary,
        territory: s.territory, executionBoundary: s.executionBoundary,
      });
      this.armIdle(session);
      return session;
    };
    // The renderer retries expired sessions by rebuilding. Idle resume must
    // never enter that path, even if the native rollout disappeared.
    return s.waking ??= resume().catch(error => {
      s.waking = undefined;
      throw new AgentFailureError({ kind: "protocol-error", stage: "prompt", agentId: AGENT_ID,
        message: error instanceof Error ? error.message : String(error) });
    });
  }

  async prompt(opts: {
    sessionId: string;
    turnId?: string;
    prompt: ContentBlock[];
    onNativePromptStage?: (stage: NativePromptStage) => void;
    onNativeOutput?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void;
  }): Promise<{ stopReason: StopReason; response: PromptResponse }> {
    const cancellation = new AbortController();
    const prompts = this.promptCancellations.get(opts.sessionId) ?? new Set<AbortController>();
    this.promptCancellations.set(opts.sessionId, prompts);
    prompts.add(cancellation);
    this.ctx.localRuntimeClocks?.cancel(opts.sessionId);
    try {
      const compaction = this.wakingCompactions.get(opts.sessionId);
      if (compaction) {
        // A refused compact belongs to its caller. A failed wake belongs
        // to both callers and must not trigger another resume or a new chat.
        await compaction.start.catch(() => {});
        if (cancellation.signal.aborted || !this.sessions.has(opts.sessionId))
          return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
        const resumed = await compaction.wake;
        if (cancellation.signal.aborted || this.sessions.get(opts.sessionId) !== resumed)
          return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
      }
      const result = await this.promptWithCancellation(opts, cancellation.signal);
      const session = this.sessions.get(opts.sessionId);
      if (session && result.stopReason === "end_turn") this.armIdle(session);
      return result;
    } finally {
      prompts.delete(cancellation);
      if (!prompts.size && this.promptCancellations.get(opts.sessionId) === prompts)
        this.promptCancellations.delete(opts.sessionId);
    }
  }

  private async promptWithCancellation(
    opts: Parameters<CodexAppServerAdapter["prompt"]>[0],
    signal: AbortSignal,
  ): Promise<{ stopReason: StopReason; response: PromptResponse }> {
    // A prompt can race a session teardown: the engine supersedes a chat's
    // prior session when a rebuild creates a new one (index.ts), so an
    // AGENT_PROMPT still addressed to the OLD sessionId lands here after the
    // session was disposed. Surface a RECOVERABLE failure (not the hard
    // "unknown codex session" Error → protocol-error → red "Agent error"
    // toast that strands the composer) so the renderer rebuilds + resends.
    const staged = this.sessions.get(opts.sessionId);
    if (staged) staged.restoringIdleTurn = false;
    let network = readSessionNetwork();
    if (staged && !staged.idleStop && networkChanged(staged.lastNetwork, network)) {
      const { eligible, confirm, retire } = this.idleChecks(staged, "send");
      if (eligible("before") && !signal.aborted) {
        const turn = staged.idleTurn;
        const epoch = staged.backgroundRefreshEpoch;
        const check = staged.networkCheck = new AbortController();
        const stop = () => check.abort();
        const deadline = Date.now() + NETWORK_CHECK_MS;
        const timer = setTimeout(stop, NETWORK_CHECK_MS);
        signal.addEventListener("abort", stop, { once: true });
        try {
          const interrupted = new Promise<false>(resolve =>
            check.signal.addEventListener("abort", () => resolve(false), { once: true }));
          const safe = await Promise.race([interrupted, confirm(() => {
            const timeoutMs = deadline - Date.now();
            if (timeoutMs <= 0) stop();
            check.signal.throwIfAborted();
            return { timeoutMs };
          })]);
          // A notification can invalidate an earlier queue or goal read, even
          // while the last history request is settling. Commit without yielding.
          if (check.signal.aborted || Date.now() >= deadline) network = undefined;
          else if (safe && staged.idleTurn === turn && staged.backgroundRefreshEpoch === epoch && eligible()) retire();
        } catch {
          // Retain the previous network so the next send can check again.
          network = undefined;
        } finally {
          clearTimeout(timer);
          signal.removeEventListener("abort", stop);
          staged.networkCheck = undefined;
        }
      }
    }
    if (staged?.idleStop) {
      await this.wake(staged);
      this.ctx.localRuntimeClocks?.cancel(opts.sessionId);
    }
    const connection = !staged || staged.idleStop || staged.turnActive ? undefined
      : staged.pendingConnection ?? (this.hidesByOldList(staged) ? { keys: [], env: {} } : undefined);
    if (staged && connection) {
      // A connection change that landed during the previous turn, or a new list of what to hide.
      staged.pendingConnection = undefined;
      try {
        await this.rebootWithConnection(staged, connection);
      } catch (error) {
        if (signal.aborted)
          return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
        throw error;
      }
    }
    if (signal.aborted)
      return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
    const session = this.sessions.get(opts.sessionId);
    if (!session) throw codexDisconnectedFailure();
    if (session.exactModelFailure) throw session.exactModelFailure;
    if (session.needsHistoryReplay) {
      session.needsHistoryReplay = false;
      throw new AgentFailureError({
        kind: "session-expired", stage: "prompt", agentId: AGENT_ID,
        message: "Codex started a fresh thread. Restore the conversation before continuing.",
      });
    }

    // Self-heal a send that lands after the app-server child already died
    // (an idle crash, or the narrow window right after a turn completed):
    // the JSON-RPC client is closed, so turn/start would hard-fail. Surface
    // a RECOVERABLE transport-closed instead → the renderer rebuilds the
    // session (reboots the child, resumes the thread) and resends the prompt.
    if (!session.runtimeAlive) throw codexDisconnectedFailure(undefined, session.runtimeExit);
    const modelDiscovery = this.discoverModels(session);
    if (codexSpeedFromEnv(session.env?.ZEROS_FAST_MODE) !== "off") {
      await modelDiscovery;
      if (signal.aborted) return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
      if (this.sessions.get(opts.sessionId) !== session || !session.runtimeAlive) throw codexDisconnectedFailure(undefined, session.runtimeExit);
    }

    const nativeWorkingTreeReview = isCodexWorkingTreeReviewPrompt(opts.prompt);
    session.idleTurn = undefined;
    session.modelSelection.beginTurn();
    session.notifications.startRootTurn({ review: nativeWorkingTreeReview, allowRetryBeforeOutput: !nativeWorkingTreeReview });
    session.activeTurnId = null;
    session.sawCollabTurns = false;
    session.cancelRequested = false;
    // A new prompt supersedes the previous Stop — close the orphan-turn
    // interrupt window so it can't touch this turn's (sub)agents after
    // this prompt settles.
    session.postCancelInterruptUntil = 0;

    let input: CodexUserInput[] = [];
    if (!nativeWorkingTreeReview) {
      input = await this.buildUserInput(session, opts.prompt);
      // Stop can arrive while materializing input, before there is a native turn to interrupt.
      if (this.ctx.localRuntimeIdle && !this.ctx.onHost && signal.aborted) {
        // No native turn will run its finally. Leave the orphan window intact,
        // and never clear Stop for a concurrent prompt or a discarded runtime.
        if (this.sessions.get(opts.sessionId) === session && !session.turnActive &&
            this.promptCancellations.get(opts.sessionId)?.size === 1)
          session.cancelRequested = false;
        return { stopReason: "cancelled", response: { stopReason: "cancelled" } };
      }
    }
    // 2026-05-28: per-turn model + reasoning effort. The composer's
    // ModelPill / EffortPill write to chat.model / chat.effort which
    // flow through envForChat → session.env at session creation. The
    // app-server supports overriding both per-turn via turn/start
    // (`model` + `effort`) — without this wiring, picking "High" in
    // the effort pill did nothing once a session was alive, and only
    // the model written into OPENAI_MODEL at spawn time was used. A
    // session respawn fixed model but not effort.
    const model = session.env?.OPENAI_MODEL?.trim() || undefined;
    const effort = mapCodexEffortFromEnv(session.env?.ZEROS_THINKING_EFFORT);
    const dispatchModel = model ?? session.threadModel ?? undefined;
    const fastTier = selectedFastTier(session, dispatchModel);
    // Verification breadcrumb: one line per turn echoing the composer knobs
    // sent to the app-server. Tail the engine log and confirm it flips as you
    // toggle the composer (effort / Fast). See the Claude adapter's mirror.
    // Dev-only — gated behind ZEROS_DEV so it doesn't spam a release log.
    if (isDevRuntime()) {
      console.info(
        `[codex] turn: model=${model ?? "(default)"} effort=${effort ?? "(default)"} ` +
          `serviceTier=${fastTier ?? "(default)"}`,
      );
    }

    // A turn is now in flight. handleRuntimeExit reads `turnActive` to route
    // a child crash during this window as a mid-turn recovery (suppress the
    // broadcast; the throw below drives the rebuild) rather than an idle
    // reconnecting flip. `childExitedMidTurn` is reset per turn.
    session.turnActive = true;
    const turnSettings: NonNullable<CodexSession["activeTurnSettings"]> = { runtime: session.runtime, model: dispatchModel, effort, fastTier };
    session.activeTurnSettings = turnSettings;
    session.childExitedMidTurn = false;
    // Clock starts at the handoff to the app-server, so the number reported
    // is the provider's wait rather than our own dispatch above it.
    session.firstToken.beginTurn();
    const settledUsage = () => {
      const usage = session.translator.turnUsage;
      if (!usage) return undefined;
      return {
        ...withCodexEstimatedCost(usage, {
          model: dispatchModel,
          apiKeyBilling: session.apiKeyBilling && session.modelProvider === "openai",
          serviceTier: fastTier,
        }),
        accountingVersion: 1 as const,
        revision: 1,
      };
    };
    const cancelledTurn = () => {
      const usage = settledUsage();
      return {
        stopReason: "cancelled" as const,
        response: {
          stopReason: "cancelled" as const,
          effectiveModel: model ?? session.threadModel ?? undefined,
          ...(usage ? { usage } : {}),
        },
      };
    };
    try {
      // Collaboration mode (EXPERIMENTAL): codex only allows the
      // request_user_input tool in PLAN mode, or in DEFAULT mode with our
      // features.default_mode_request_user_input override — and app-server
      // threads do NOT run in Default mode unless the client sets it (the
      // "request_user_input is unavailable in this mode" refusal, field
      // report 2026-07-04). Settings.model is REQUIRED and takes precedence
      // over the top-level model, so it carries the same per-turn override
      // (or the thread's resolved model); when neither is known the mode is
      // omitted rather than risk flipping the thread onto a wrong model.
      // developer_instructions:null = "use the built-in instructions for the
      // selected mode" (which teach the model when to ask questions).
      const collabModel = model ?? session.threadModel ?? undefined;
      // Both turn/start and inline review/start acknowledge a live turn and
      // settle through turn/completed. Capture the id immediately so the
      // existing Stop path can interrupt either one, including the ack race.
      const turnOptions = {
        ...(opts.onNativePromptStage ? { onNativePromptStage: opts.onNativePromptStage } : {}),
        ...(opts.onNativeOutput ? { onNativeOutput: (kind: NativePromptOutputKind, receivedAtMs?: number) => {
          if (!session.cancelRequested && this.sessions.get(opts.sessionId) === session) return opts.onNativeOutput?.(kind, receivedAtMs);
        } } : {}),
        onTurnStarted: (turnId: string, status = "inProgress") => {
          if (session.activeTurnSettings !== turnSettings) return;
          session.activeTurnId = status === "inProgress" ? turnId : null;
          session.activeTurnSettings.turnId = turnId;
          if (nativeWorkingTreeReview) session.notifications.bindRootReviewTurn(turnId);
          if (session.cancelRequested && session.activeTurnId) {
            void this.interrupt(session, session.threadId, turnId);
          } else {
            void this.syncActiveTurnSettings(session);
          }
        },
      };
      const runTurn = () => {
        const selectedModel = session.env?.OPENAI_MODEL?.trim() || session.threadModel || undefined;
        if (selectedModel === dispatchModel) {
          turnSettings.fastTier = selectedFastTier(session, dispatchModel);
          if (codexSpeedFromEnv(session.env?.ZEROS_FAST_MODE) !== "off" && !session.modelState.models) {
            this.providerLogs.get(session.threadId)?.(CODEX_FAST_CATALOG_UNAVAILABLE);
          }
        }
        const reviewer = reviewerFor(session, dispatchModel);
        const { approvalPolicy, sandboxPolicy } = codexModePolicy(session.modeId, session.policyRequirements, reviewer);
        turnSettings.approvalPolicy = approvalPolicy;
        turnSettings.reviewer = reviewer.approvalsReviewer;
        session.reviewers.add(reviewer.approvalsReviewer);
        return session.runtime.runTurn(
            {
              threadId: session.threadId,
              input,
              approvalPolicy,
              ...reviewer,
              ...(this.ctx.hostSandboxDenied
                ? { permissions: codexHostProfile(session.modeId) }
                : codexTurnAuthority(
                    sandboxPolicy,
                    codexAdditionalWritableRoots(session.env, session.cwd),
                  )),
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              // Use the per-turn override introduced in Codex 0.153.4 so
              // turning Fast back off cannot inherit a prior thread-level
              // "fast" tier. "default" explicitly requests standard speed.
              serviceTierForTurn: turnSettings.fastTier ?? "default",
              ...(collabModel
                ? {
                    collaborationMode: {
                      mode: "default" as const,
                      settings: {
                        model: collabModel,
                        reasoning_effort: effort ?? null,
                        developer_instructions: null,
                      },
                    },
                  }
                : {}),
            },
            turnOptions,
          );
      };
      const runReview = async () => {
        const chatModel = model ?? session.threadModel ?? null;
        const configured = session.env?.ZEROS_REVIEW_MODEL?.trim();
        const own = !!configured && !configured.startsWith("claude-");
        const reviewModel = own ? configured : chatModel;
        const settings = { threadId: session.threadId, model: chatModel, effort: effort ?? null, serviceTier: fastTier };
        // The repository's review effort and Fast ride with its review model; unset, the chat's apply.
        const reviewEffort = own ? mapCodexEffortFromEnv(session.env?.ZEROS_REVIEW_EFFORT) : undefined;
        const reviewFast = own && session.env?.ZEROS_REVIEW_FAST === "1"
          ? serviceTierForSpeed(codexSpeedFromEnv("1", undefined),
            session.modelState.models?.find(entry => entry.value === reviewModel)?.speedTiers)
          : null;
        const reviewSettings = {
          ...settings, model: reviewModel, effort: reviewEffort ?? settings.effort,
          serviceTier: reviewFast ?? (reviewModel === chatModel ? fastTier : null),
        };
        const reviewer = reviewerFor(session, reviewModel ?? undefined);
        const { approvalPolicy } = codexModePolicy(session.modeId, session.policyRequirements, reviewer);
        turnSettings.approvalPolicy = approvalPolicy;
        turnSettings.reviewer = reviewer.approvalsReviewer;
        session.reviewers.add(reviewer.approvalsReviewer);
        await session.runtime.requestTyped("thread/settings/update", { ...reviewSettings, approvalPolicy, ...reviewer });
        if (model) session.threadModel = model;
        try {
          return await session.runtime.runReview(
            { threadId: session.threadId, target: { type: "uncommittedChanges" }, delivery: "inline" },
            turnOptions,
          );
        } finally {
          if (reviewModel !== chatModel || reviewSettings.effort !== settings.effort || reviewSettings.serviceTier !== settings.serviceTier)
            await session.runtime.requestTyped("thread/settings/update", settings);
        }
      };
      let result = await (nativeWorkingTreeReview ? runReview() : runTurn());
      const canRetry = () => session.translator.shouldRetryTurn && !session.cancelRequested &&
        !session.sawCollabTurns && !session.exactModelFailure && session.runtimeAlive &&
        this.sessions.get(opts.sessionId) === session;
      if (result.status === "failed" && canRetry()) {
        const failedTurnId = result.turnId ?? session.activeTurnId;
        session.activeTurnId = null;
        await delay(1000, undefined, { signal });
        if (signal.aborted || session.cancelRequested) return cancelledTurn();
        if (canRetry()) {
          // A native review does not send a user input. A failed turn/start
          // that did may be replayed only after Codex removes it from history.
          const safeToReplay = nativeWorkingTreeReview || (!!failedTurnId &&
            await session.runtime.requestTyped("thread/revert", {
              threadId: session.threadId, beforeTurnId: failedTurnId,
            }).then(() => true, () => false));
          if (signal.aborted || session.cancelRequested) return cancelledTurn();
          if (safeToReplay && canRetry()) {
            session.notifications.startRootTurn({ retrying: true });
            result = await runTurn();
          }
        }
      }
      session.translator.flushDeferredTerminalNotice();
      if (result.turnId) session.steerReceipts?.complete(result.turnId);
      session.activeTurnId = null;
      if (session.exactModelFailure) throw session.exactModelFailure;
      if (session.cancelRequested || result.status === "cancelled") {
        // Stop can win the UI race against a normal finish. Only a matching
        // native completion can identify which turn must be saved on disk.
        const terminal = turnSettings.terminal;
        if (terminal && terminal.id === result.turnId && terminal.id === turnSettings.turnId &&
            (terminal.status === "completed" ? result.status === "completed" : result.status === "cancelled")) {
          session.idleTurn = terminal;
          this.armIdle(session);
        }
        if (!session.cancelRequested && session.translator.stoppedByItself()) {
          const { response } = cancelledTurn();
          return { stopReason: "refusal", response: { ...response, stopReason: "refusal" } };
        }
        return cancelledTurn();
      }
      if (result.status !== "completed" && result.status !== "failed") {
        throw new AgentFailureError({
          kind: "transport-closed",
          stage: "prompt",
          agentId: AGENT_ID,
          message:
            "Codex disconnected before confirming that the turn finished.",
        });
      }
      // The app-server child died mid-turn — runTurn resolves "failed" from
      // the runtime's proc.exited handler (which also set childExitedMidTurn
      // via handleRuntimeExit). Surface a RECOVERABLE transport-closed, not
      // the generic protocol-error below: the renderer then auto-rebuilds +
      // resends (no manual "send again"), and its duplicate-turn guard skips
      // the resend if this turn already streamed output. Checked before the
      // auth/quota branch — a dead process is unambiguous.
      if (result.status === "failed" && session.childExitedMidTurn) {
        throw codexDisconnectedFailure("process-exited", session.runtimeExit);
      }
      // Classify the native terminal error before decorating it. Codes and
      // additionalDetails must survive completion-only failures too.
      if (result.status === "failed") {
        const acknowledgementError = (result.raw as { turn?: { error?: unknown } } | null)?.turn?.error;
        const native = session.translator.terminalFailure ?? normalizeProviderError(
          "codex", acknowledgementError ?? { message: "Codex turn failed before confirming completion." },
        );
        throw providerErrorFailure("codex", withOpenAiState(session, native), "prompt");
      }
      session.idleTurn = { id: result.turnId, status: "completed" };
      // Collab subagents outlive the PARENT turn: codex ends the parent's
      // turn the moment its own tail message is done, while spawned agent
      // threads keep running and keep streaming items into this session.
      // Resolving here made the whole UI settle — footer with timer/menu, no
      // Stop button, no shimmer, no workspace spinner — while a subagent was
      // demonstrably still working. Hold the prompt
      // open until every tracked (thread, turn) drains, plus a grace window
      // for codex's trigger_turn mailbox wake (the fresh parent turn that
      // delivers the child's report and writes the final summary). Skipped
      // after Stop: cancel() already swept the map and the post-cancel window
      // interrupts any trigger_turn wake.
      // `sawCollabTurns` (not `activeTurns.size`) is the entry condition: a
      // child that finished a beat BEFORE this resolve leaves the map empty,
      // but its trigger_turn wake is still coming — the grace phase inside
      // the drain is what catches it.
      if (!session.cancelRequested && session.sawCollabTurns) {
        await this.drainCollabTurns(session);
        if (session.cancelRequested && turnSettings.terminal?.id === result.turnId &&
            turnSettings.turnId === result.turnId && turnSettings.terminal.status === "completed") this.armIdle(session);
      }
      // Codex reports tokens but no cost; API-key turns carry an estimate.
      const turnUsage = settledUsage();
      const stopReason = session.cancelRequested
        ? "cancelled"
        : mapStopReason(result.status, session.translator.stopReason);
      if (network && stopReason === "end_turn") session.lastNetwork = network;
      const effectiveModel = model ?? session.threadModel ?? undefined;
      // stopReason rides INSIDE the response too: the gateway returns only
      // the inner response (it discards the outer field), so omitting it here
      // left the engine persisting a NULL stop reason for every Codex turn —
      // the footer pills and the turn row's status both read it.
      return {
        stopReason,
        response: {
          stopReason,
          ...(effectiveModel ? { effectiveModel } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
        } as PromptResponse,
      };
    } catch (err) {
      session.activeTurnId = null;
      this.refreshModelsAfterRejection(session, err);
      if (session.exactModelFailure) throw session.exactModelFailure;
      if (signal.aborted || session.cancelRequested) return cancelledTurn();
      // The child exited during this turn — but early enough that runTurn
      // REJECTED (the turn/start RPC was cut off by the client close) rather
      // than resolving "failed". Surface the same recoverable transport-closed
      // so the renderer auto-rebuilds + resends instead of a hard "client
      // closed" protocol-error. (childExitedMidTurn is only set when the child
      // actually died mid-turn, so this never false-positives.)
      if (session.childExitedMidTurn) throw codexDisconnectedFailure("process-exited", session.runtimeExit);
      // Classify the error so the renderer can route on `failure.kind`
      // instead of regex-matching the message. Without this, codex's
      // mid-turn "no rollout" / "thread not found" responses bubble up
      // as plain Errors → the renderer falls back to its narrower
      // bridge-side regex → mis-classifies as "protocol-error" → the
      // user sees a hard "Agent error" toast instead of the muted
      // session-expired self-heal path. Already normalized failures retain
      // their identity and explanation through this catch.
      throw classifyThreadFailure(err, "prompt", (native) => withOpenAiState(session, native));
    } finally {
      if (nativeWorkingTreeReview) session.notifications.endRootReview();
      const usage = opts.turnId ? settledUsage() : undefined;
      if (opts.turnId && usage) this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: opts.sessionId,
        update: { sessionUpdate: "turn_usage_update", turnId: opts.turnId, usage },
      });
      // The turn has settled (completed, failed, or threw) — a subsequent
      // child exit is now an idle crash, not a mid-turn one.
      session.turnActive = false;
      session.steerReceipts?.disconnect();
      // A turn that produced nothing must not hand its pending measurement to
      // whichever turn runs next.
      session.firstToken.endTurn();
      session.cancelRequested = false;
      // A completed/failed turn cannot still service one of its approval
      // or question resolvers. Fail closed and receipt every straggler before
      // a later turn can enqueue behind a dead renderer card.
      this.drainPendingApprovals(session, session.runtimeAlive);
      this.drainPendingQuestions(session, session.runtimeAlive, false);
    }
  }

  async steer(opts: {
    sessionId: string;
    prompt: ContentBlock[];
  }): Promise<SteerOutcome> {
    const session = this.sessions.get(opts.sessionId);
    if (!session) throw codexDisconnectedFailure();
    if (!session.runtimeAlive) throw codexDisconnectedFailure();
    const turnId = session.activeTurnId;
    if (!session.turnActive || !turnId || session.cancelRequested)
      return "queued";
    const input = await this.buildUserInput(session, opts.prompt);
    const receipts = session.steerReceipts;
    const clientUserMessageId = receipts ? randomUUID() : undefined;
    const submit = async (): Promise<SteerOutcome> => {
      if (this.sessions.get(opts.sessionId) !== session || session.cancelRequested ||
          !session.runtimeAlive || !session.turnActive || session.activeTurnId !== turnId) return "queued";
      // A fresh turn would omit steering input that may already have been delivered.
      session.translator.disallowTurnRetry();
      try {
        const reply = await session.runtime.requestTyped<"turn/steer", TurnSteerResponse>("turn/steer", {
          threadId: session.threadId, input, expectedTurnId: turnId,
          ...(clientUserMessageId ? { clientUserMessageId } : {}),
        });
        return !receipts || reply.turnId === turnId ? "delivered" : "interrupted";
      } catch (error) {
        // A native refusal proves non-delivery. A lost reply does not.
        return typeof (error as { code?: unknown })?.code === "number" ? "queued" : "interrupted";
      }
    };
    return receipts && clientUserMessageId ? receipts.send(turnId, clientUserMessageId, submit) : submit();
  }

  /** Run a real context compaction through `thread/compact/start`.
   *  Triggered by `/compact` in a Codex chat and the context gauge's
   *  "Compact now" — replacing the old behavior where the literal text went
   *  to the model and it ROLE-PLAYED a summary while the real window stayed
   *  full. Fire-and-acknowledge: codex streams the compaction as a
   *  `contextCompaction` item (the two-state "Compacting.." → "Context
   *  compacted" row) and re-reports usage via `thread/tokenUsage/updated`,
   *  so no bookkeeping happens here. */
  async compactContext(opts: { sessionId: string }): Promise<void> {
    const current = this.sessions.get(opts.sessionId);
    if (!current) throw codexDisconnectedFailure();
    const pending = this.wakingCompactions.get(opts.sessionId);
    if (pending) return pending.start;
    if (!current.idleStop) return this.startCompaction(current);
    // Keep a send behind the native acknowledgement, including the interval
    // between publishing the new session and finishing thread/compact/start.
    const wake = this.wake(current);
    const start = wake.then(session => {
      if (current.cancelRequested || session.cancelRequested || this.sessions.get(opts.sessionId) !== session) return;
      return this.startCompaction(session);
    }, error => {
      if (!current.cancelRequested) throw error;
    });
    this.wakingCompactions.set(opts.sessionId, { wake, start });
    try { await start; }
    finally { this.wakingCompactions.delete(opts.sessionId); }
  }

  private async startCompaction(session: CodexSession): Promise<void> {
    this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
    if (!session.runtimeAlive) throw codexDisconnectedFailure();
    // User-initiated → the contextCompaction item this triggers renders as
    // a STANDALONE transcript row (rawInput.trigger "manual"), not inside
    // the previous turn's working group.
    session.translator.expectManualCompaction();
    try {
      await session.runtime.requestTyped("thread/compact/start", {
        threadId: session.threadId,
      });
    } catch (err) {
      // A rejected RPC produces no item — disarm so a later AUTO
      // compaction isn't mislabeled as user-initiated.
      session.translator.disarmManualCompaction();
      throw err;
    }
  }

  /** Wait for every tracked (thread, turn) to complete — the collab
   *  subagent threads still running after the parent turn resolved. Two
   *  phases, looped:
   *    1. Drain: poll until `activeTurns` empties. Entries leave via
   *       turn/completed (wireTurnTracking) or handleRuntimeExit's clear
   *       (child crash), so a dead child can't strand the wait.
   *    2. Grace: codex delivers a finished child's report by TRIGGERING a
   *       fresh parent turn (trigger_turn mailbox wake) — it starts a beat
   *       AFTER the child's turn completes, so an empty map isn't yet
   *       quiescent. Linger COLLAB_GRACE_MS; if a new turn appears, drain
   *       again (chains: parent → child → parent summary → another child).
   *  Only ever entered when the map is non-empty at parent settle (plain
   *  single-thread turns pay zero added latency). A Stop during the wait
   *  exits promptly: cancel() sweeps the map with interrupts (drain ends)
   *  and the grace phase bails on cancelRequested — the post-cancel window
   *  owns any late trigger_turn wake. */
  private async drainCollabTurns(session: CodexSession): Promise<void> {
    const POLL_MS = 100;
    // After a Stop, the sweep's interrupts should complete every turn within
    // moments — if one never does (codex wedged), bail so the user's Stop
    // still lands instead of stranding the chat in "streaming" forever.
    const CANCEL_BAIL_MS = 5_000;
    const sleep = (ms: number): Promise<void> =>
      new Promise((r) => setTimeout(r, ms));
    let cancelSeenAt = 0;
    for (;;) {
      while (session.activeTurns.size > 0) {
        if (!session.runtimeAlive) return;
        if (session.cancelRequested) {
          if (cancelSeenAt === 0) cancelSeenAt = Date.now();
          else if (Date.now() - cancelSeenAt > CANCEL_BAIL_MS) return;
        }
        await sleep(POLL_MS);
      }
      const graceDeadline = Date.now() + COLLAB_GRACE_MS;
      while (session.activeTurns.size === 0) {
        if (!session.runtimeAlive || session.cancelRequested) return;
        if (Date.now() >= graceDeadline) return;
        await sleep(POLL_MS);
      }
    }
  }

  async cancel(opts: { sessionId: string }): Promise<void> {
    for (const prompt of this.promptCancellations.get(opts.sessionId) ?? []) prompt.abort();
    const session = this.sessions.get(opts.sessionId);
    if (!session) return;
    session.cancelRequested = true;
    session.notifications.endAgentActivity();
    session.postCancelInterruptUntil = Date.now() + POST_CANCEL_INTERRUPT_MS;
    // Sweep EVERY live turn, not just the parent's. turn/interrupt is
    // per-(thread, turn), and collab subagent threads keep running —
    // streaming tool calls into the timeline — if only the parent turn
    // is interrupted (codex-rs Op::Interrupt aborts a single thread's
    // task; upstream openai/codex#23292, #19197). wireTurnTracking
    // catches any turn that starts after this sweep.
    const targets = new Map(session.activeTurns);
    if (session.activeTurnId) {
      targets.set(session.threadId, session.activeTurnId);
    }
    const interrupted = Promise.all(
      [...targets].map(([threadId, turnId]) =>
        this.interrupt(session, threadId, turnId),
      ),
    );
    // Release approval RPCs as part of Stop itself. Interrupting the turn does
    // not guarantee the app-server will settle every server→client request.
    // The interrupts are on their way first: Codex takes the empty answer that
    // releases a question for leave to go on.
    this.drainPendingApprovals(session, session.runtimeAlive);
    this.drainPendingQuestions(session, session.runtimeAlive, true, true);
    await interrupted;
  }

  private interrupt(session: CodexSession, threadId: string, turnId: string): Promise<void> {
    const pending = session.runtime.interruptTurn(threadId, turnId);
    if (!this.ctx.localRuntimeClocks) return pending;
    // A mailbox wake can still be settling after the Stop sweep returns.
    session.interruptFlights++;
    return pending.finally(() => {
      session.interruptFlights--;
      if (this.sessions.get(session.zerosSessionId) === session && !session.turnActive)
        this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
    });
  }

  /** Stop exactly one session-owned Codex background terminal. The renderer's
   * opaque task id is resolved through the latest authoritative snapshot; it
   * is never forwarded or parsed as a native process id. */
  async stopBackgroundTask(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<void> {
    const session = this.sessions.get(opts.sessionId);
    if (!session || !session.runtimeAlive) {
      throw new AgentFailureError({
        kind: "transport-closed",
        message: "Codex background work is no longer connected.",
        stage: "stopBackgroundTask",
        agentId: AGENT_ID,
      });
    }
    const ongoing = session.backgroundStopOperations.get(opts.taskId);
    if (ongoing) return ongoing;
    const target = session.backgroundTaskTargets.get(opts.taskId);
    if (!target) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: "That Codex background task is no longer active.",
        stage: "stopBackgroundTask",
        agentId: AGENT_ID,
      });
    }
    const operation = (async (): Promise<void> => {
      try {
        await session.runtime.requestTyped<
          "thread/backgroundTerminals/terminate",
          ThreadBackgroundTerminalsTerminateResponse
        >(
          "thread/backgroundTerminals/terminate",
          {
            threadId: target.threadId,
            processId: target.processId,
          },
          { timeoutMs: 5_000 },
        );
      } catch (error) {
        throw new AgentFailureError({
          kind: "protocol-error",
          message: `Codex could not stop the background task: ${
            error instanceof Error ? error.message : String(error)
          }`,
          stage: "stopBackgroundTask",
          agentId: AGENT_ID,
        });
      }
      if (
        !session.runtimeAlive ||
        this.sessions.get(session.zerosSessionId) !== session
      ) {
        return;
      }

      // Invalidate any list that began before termination, remove the row on
      // the terminate acknowledgement, then revalidate. A false `terminated`
      // response is an idempotent already-gone race; the fresh list can restore
      // the row if it truly remains live.
      session.backgroundRefreshEpoch += 1;
      const next = new Map(session.backgroundTasks);
      next.delete(opts.taskId);
      session.backgroundTasks = next;
      session.backgroundTaskTargets.delete(opts.taskId);
      this.emitBackgroundTasks(session);
      void this.refreshBackgroundTasks(session);
    })();
    session.backgroundStopOperations.set(opts.taskId, operation);
    try {
      await operation;
    } finally {
      if (session.backgroundStopOperations.get(opts.taskId) === operation) {
        session.backgroundStopOperations.delete(opts.taskId);
      }
    }
  }

  /** Read the newest output of one Codex background terminal. The app-server
   * has no output read, so this is the bounded tail the adapter kept from the
   * command's output deltas. Ended tasks stay readable for one last read. */
  async readBackgroundTaskOutput(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<BackgroundTaskOutput> {
    const tail = this.sessions
      .get(opts.sessionId)
      ?.commandOutputTails.read(opts.taskId);
    if (!tail) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: "This task's output is no longer available.",
        stage: "readBackgroundTaskOutput",
        agentId: AGENT_ID,
      });
    }
    return { taskId: opts.taskId, ...tail };
  }

  /** Keep the tail of a command item owned by this session's threads. The
   * translator drops deltas once the item completes; a detached terminal keeps
   * writing after that, so this reads the raw notification. */
  private recordCommandOutput(
    runtime: CodexAppServerHandle,
    notifications: CodexThreadNotifications,
    zerosSessionId: string,
    params: unknown,
  ): void {
    const p = params as Partial<CommandExecutionOutputDeltaNotification> | null;
    if (
      typeof p?.threadId !== "string" ||
      typeof p.itemId !== "string" ||
      typeof p.delta !== "string"
    ) {
      return;
    }
    const session = this.sessions.get(zerosSessionId);
    if (!session || session.runtime !== runtime) return;
    if (
      !notifications.hasThread(p.threadId) &&
      !session.backgroundThreadIds.has(p.threadId)
    ) {
      return;
    }
    session.commandOutputTails.append(p.threadId, p.itemId, p.delta);
  }

  /** Change a live session's model without rebuilding it. runTurn reads
   *  `session.env.OPENAI_MODEL` fresh on EVERY turn (see prompt()), so
   *  rewriting the env is all it takes — the next turn carries the new model.
   *  Without this the renderer had to force-respawn the whole app-server
   *  session on every model pick just to re-seed spawn env. */
  async setModel(opts: { sessionId: string; model: string }): Promise<void> {
    const session = this.sessions.get(opts.sessionId);
    const model = opts.model.trim();
    if (!session || !model) return;
    if (model !== session.modelSelection.model) session.checkFailed = false;
    session.modelSelection.select(model);
    session.env = { ...(session.env ?? {}), OPENAI_MODEL: model };
  }

  /** Keep every selection for turn/start; effort and Fast also update the
   * exact active turn. Model and add-dirs changes remain next-turn settings.
   *
   *  `opts.env` is the composer's CURRENT snapshot (envForChat), which encodes
   *  Fast and the extra dirs BY OMISSION (absent = off/none). A plain merge
   *  can't delete a key, so a stale "on" value would survive a toggle-OFF —
   *  drop those by-omission keys from the prior env first, then let the
   *  incoming snapshot win. Creation-time keys the snapshot does not carry
   *  (OPENAI_* / provider auth from deriveProviderEnv) are preserved. */
  async updateConfig(opts: {
    sessionId: string;
    env: Record<string, string>;
  }): Promise<void> {
    const session = this.sessions.get(opts.sessionId);
    if (!session) return;
    const carried = { ...(session.env ?? {}) };
    const incomingModel = opts.env.OPENAI_MODEL?.trim();
    if (incomingModel && incomingModel !== session.modelSelection.model) {
      session.modelSelection.select(incomingModel);
      session.checkFailed = false;
    }
    delete carried.ZEROS_FAST_MODE;
    delete carried.ZEROS_SPEED;
    delete carried.ZEROS_THINKING_EFFORT;
    delete carried.ZEROS_ADDITIONAL_DIRS;
    session.env = { ...carried, ...opts.env };
    await this.syncActiveTurnSettings(session);
  }

  private syncActiveTurnSettings(session: CodexSession): Promise<void> {
    const turn = session.activeTurnSettings;
    if (!turn) return Promise.resolve();
    if (turn.pending) return turn.pending;
    // Serialize and coalesce rapid picker changes. Recheck the original
    // prompt/runtime after every reply; completion, Stop and disposal fence it.
    // Assign the shared promise before running even a no-op pass. Clear it
    // inside that pass, so a same-tick ACK/config cannot join a finished flush.
    turn.pending = Promise.resolve().then(async () => {
      try {
        while (this.sessions.get(session.zerosSessionId) === session &&
          session.activeTurnSettings === turn && session.runtime === turn.runtime &&
          session.runtimeAlive && session.turnActive && !session.cancelRequested &&
          session.activeTurnId && session.activeTurnId === turn.turnId &&
          !session.translator.sawTurnTerminal) {
          const model = session.env?.OPENAI_MODEL?.trim() || session.threadModel || undefined;
          // A different model's remembered knobs belong to its next turn.
          if (model !== turn.model) return;
          const effort = mapCodexEffortFromEnv(session.env?.ZEROS_THINKING_EFFORT);
          const fastTier = selectedFastTier(session, model);
          const effortChanged = effort !== undefined && effort !== turn.effort;
          const fastChanged = fastTier !== turn.fastTier;
          if (!effortChanged && !fastChanged) return;
          turn.effort = effort; turn.fastTier = fastTier;
          try {
            await turn.runtime.requestTyped("turn/settings/update", {
              threadId: session.threadId, turnId: session.activeTurnId,
              ...(effortChanged ? { effort } : {}),
              ...(fastChanged ? { serviceTier: fastTier } : {}),
            });
          } catch {
            // Native validation owns model/provider support for live effort.
            // Refusal is not a turn failure. Never log provider diagnostics.
            this.ctx.emit.onAgentStderr(this.agentId,
              "[codex] Active-turn settings update failed; selections remain set for the next turn.");
          }
        }
      } finally { turn.pending = undefined; }
    });
    return turn.pending;
  }

  /** Tells running turns who decides from their next step on. Each has to be
   * told by itself: a subagent keeps what its parent's turn began with, one
   * that begins later too. False when the person was to decide and a turn
   * that still runs didn't take it. */
  private async syncReviewer(session: CodexSession, turns = [...session.activeTurns]): Promise<boolean> {
    const { runtime } = session, { approvalsReviewer } = reviewerFor(session, session.activeTurnSettings?.model);
    if (!approvalsReviewer) return true;
    const told = await Promise.all(turns.map(async ([threadId, turnId]) => {
      // Never let Codex's checker decide a granular turn's blocked commands.
      if (approvalsReviewer !== "user" && usesGranularPolicy(session, threadId)) return true;
      try {
        await runtime.requestTyped("turn/settings/update", { threadId, turnId, approvalsReviewer }, { timeoutMs: 5_000 });
      } catch {
        // A turn that ended meanwhile asks nothing more.
        return session.activeTurns.get(threadId) !== turnId || !session.runtimeAlive;
      }
      return true;
    }));
    return approvalsReviewer !== "user" || told.every(Boolean);
  }

  /** Codex counts a check that failed or took too long as a no. Nobody would be
   * asked, and nothing outside the workspace would ever run. */
  private onCheckFailed(session: CodexSession): void {
    const before = reviewerFor(session, session.activeTurnSettings?.model).approvalsReviewer;
    session.checkFailed = true;
    const now = reviewerFor(session, session.activeTurnSettings?.model).approvalsReviewer;
    if (now === before) return;
    session.reviewers.add(now);
    session.translator.reviewUnavailable();
    void this.syncReviewer(session);
  }

  /** Local connection change (API key, CLI login or saved account). The
   *  app-server reads its credential and CODEX_HOME only at spawn, so this
   *  execution's child restarts under the new connection and resumes the same
   *  thread before the next turn. A change during a turn waits for it. */
  async updateCredentials(opts: ProviderCredentialUpdate): Promise<void> {
    const session = this.sessions.get(opts.sessionId);
    if (!session) return;
    if (session.turnActive || session.idleStop) {
      session.pendingConnection = opts;
      return;
    }
    await this.rebootWithConnection(session, opts);
  }

  /** Whether what a host session's process hides is out of date: another checkout has come beside its own, or on Linux
   *  something it names is gone. A process whose commands still run stays, so a server the agent started isn't ended by a
   *  new workspace. So does one that no message has reached yet: Codex couldn't take its conversation up again. */
  private hidesByOldList(session: CodexSession): boolean {
    if (!session.hostHidden || !this.ctx.hostSandboxDenied || !session.recorded || session.backgroundTasks.size) return false;
    return !codexStillHides(session.hostHidden, codexHostHidden(this.ctx.hostSandboxDenied(), session.cwd, process.platform, session.cliBinary));
  }

  private async rebootWithConnection(
    session: CodexSession,
    update: Omit<ProviderCredentialUpdate, "sessionId" | "authenticationContext"> & { authenticationContext?: string },
  ): Promise<void> {
    const env = withProviderConnection(session.env, update);
    const previousHome = nativeHistoryRoot("codex", session.env);
    const nextHome = nativeHistoryRoot("codex", env);
    const { zerosSessionId, threadId, providerSessionId, modeId } = session;
    // Retire the old child first so the rollout is final before it is carried.
    await this.disposeSession(zerosSessionId);
    if (previousHome !== nextHome) {
      // Codex finds a thread under its CODEX_HOME. Without the copy, resuming
      // under another account reports "no rollout found".
      await carryCodexThread({ from: previousHome, to: nextHome, threadId }).catch((error) => {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[codex-app-server] thread history was not carried to the new connection: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
    }
    const loaded = await this.loadSession({
      ...session.boot,
      ...(update.authenticationContext ? { authenticationContext: update.authenticationContext } : {}),
      executionId: zerosSessionId,
      providerBinding: providerBindingForResume(AGENT_ID, threadId, {
        scopeId: providerSessionId,
      }),
      cwd: session.cwd,
      // Start from the live mode, not the spawn-time one: the new account's
      // managed policy must bound what the user has selected now.
      env: { ...env, ZEROS_PERMISSION_MODE: modeId },
      ...(update.cliBinary ? { cliBinary: update.cliBinary } : {}),
      territory: session.territory,
      executionBoundary: session.executionBoundary,
    });
    const rebooted = this.sessions.get(zerosSessionId);
    if (!rebooted) return;
    // The permission posture is session state, not part of the spawn env.
    // The new connection's managed policy still bounds it.
    rebooted.modeId = resolveCodexMode(modeId, rebooted.policyRequirements) ?? rebooted.modeId;
    if (rebooted.modeId !== modeId) {
      this.ctx.emit.onSessionUpdate(this.agentId, {
        executionId: zerosSessionId,
        sessionId: zerosSessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: rebooted.modeId },
      });
    }
    rebooted.needsHistoryReplay = session.needsHistoryReplay || loaded.resumedFresh === true;
    if (loaded.providerBinding && rebooted.threadId !== threadId) {
      this.ctx.emit.onSessionUpdate(this.agentId, {
        executionId: zerosSessionId,
        sessionId: zerosSessionId,
        update: {
          sessionUpdate: "provider_binding_update",
          providerBinding: loaded.providerBinding,
          ...(loaded.resumedFresh ? { resumedFresh: true } : {}),
        },
      });
    }
  }

  async setMode(opts: { sessionId: string; modeId: string }): Promise<void> {
    const session = this.requireSession(opts.sessionId);
    if (
      opts.modeId === "ask" ||
      opts.modeId === "auto-edit" ||
      opts.modeId === "full-access" ||
      opts.modeId === "read-only"
    ) {
      if (!codexModeAllowed(opts.modeId, session.policyRequirements)) {
        throw new AgentFailureError({
          kind: "protocol-error",
          stage: "setMode",
          agentId: this.agentId,
          message: codexPolicyBlockedMessage(session.policyRequirements, opts.modeId),
        });
      }
      const { modeId, checkFailed } = session, model = session.activeTurnSettings?.model;
      const before = reviewerFor(session, model).approvalsReviewer;
      const report = () => this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: session.zerosSessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: session.modeId } as never,
      });
      session.modeId = opts.modeId;
      if (opts.modeId !== modeId) session.checkFailed = false;
      report();
      const now = reviewerFor(session, model).approvalsReviewer;
      session.reviewers.add(now);
      if (now === before || await this.syncReviewer(session)) return;
      // The running turn would go on without asking the person.
      if (session.modeId !== opts.modeId) return;
      Object.assign(session, { modeId, checkFailed });
      report();
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: "setMode",
        agentId: this.agentId,
        message: "Codex can't change the mode while it works. Stop it, or try again when it's done.",
      });
    }
  }

  respondToPermission(opts: {
    permissionId: string;
    response: RequestPermissionResponse;
  }): boolean {
    // Find which session owns this permissionId — the linear scan is
    // bounded by active chats (single digits); the per-session Map
    // keeps the lookup itself O(1).
    for (const session of this.sessions.values()) {
      if (
        this.settlePendingApproval(session, opts.permissionId, opts.response)
      ) {
        return true;
      }
    }
    // Unknown permissionId — already responded or session was disposed.
    // No throw; the gateway pipeline tolerates this.
    console.log(
      `[codex-app-server] respondToPermission: unknown id ${opts.permissionId}`,
    );
    return false;
  }

  respondToQuestion(opts: {
    questionId: string;
    response: QuestionResponse;
    nativeRequestId?: string;
  }): boolean {
    for (const session of this.sessions.values()) {
      const asyncRequest = session.pendingAsyncQuestions.get(opts.questionId)
        ?? [...session.pendingAsyncQuestions.values()].find((request) => request.nativeRequestId === opts.nativeRequestId);
      if (asyncRequest) {
        session.pendingAsyncQuestions.delete(asyncRequest.questionId);
        this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
        this.settleQuestionRecord(session, asyncRequest.questionId, asyncRequest, opts.response.outcome);
        return true;
      }
      if (
        this.settlePendingQuestion(
          session,
          opts.questionId,
          opts.response.outcome,
          opts.response,
        )
      ) {
        return true;
      }
    }
    // Vendor-id fallback — a reconnect re-raised the same ask under a fresh
    // questionId while the renderer deduped and kept the original id.
    if (opts.nativeRequestId) {
      for (const session of this.sessions.values()) {
        for (const [qid, pending] of session.pendingQuestions) {
          if (pending.request.nativeRequestId !== opts.nativeRequestId) {
            continue;
          }
          this.settlePendingQuestion(
            session,
            qid,
            opts.response.outcome,
            opts.response,
          );
          return true;
        }
      }
    }
    // The "user answered and the agent kept loading" signature — surface it
    // on the agent stderr log (user-visible), not just the engine console.
    this.ctx.emit.onAgentStderr(
      this.agentId,
      `[zeros] respondToQuestion: no pending question ${opts.questionId} (native ${opts.nativeRequestId ?? "-"}) — answer dropped (already settled or session rebuilt)`,
    );
    return false;
  }

  /** Resolve and receipt one adapter-owned question exactly once. Passing no
   * response means the app-server already retired its JSON-RPC resolver (for
   * example via serverRequest/resolved or process exit), so only local state
   * and transcript/UI receipts are settled. */
  private settlePendingQuestion(
    session: CodexSession,
    questionId: string,
    outcome: QuestionResponse["outcome"],
    response?: QuestionResponse,
  ): boolean {
    const pending = session.pendingQuestions.get(questionId);
    if (!pending || !session.pendingQuestions.delete(questionId)) return false;
    this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
    // The MCP mapper fails closed: a submitted value that does not satisfy the
    // requested schema is delivered as `cancel`, not as an answer. Receipt what
    // reached the server, not what the user intended, so the timeline can never
    // read ANSWERED over a request the server was told to drop.
    let delivered = outcome;
    try {
      if (response) {
        const mapped = mapCodexQuestionAnswer(
          pending.native,
          pending.request,
          response,
        );
        if (isMcpElicitationResponse(mapped.response)) {
          delivered = deliveredQuestionOutcome(outcome, mapped.response);
          // Only a fail-closed `cancel` is a surprise. Picking a Decline row
          // is an intentional refusal and reads correctly on its own.
          if (delivered !== outcome && mapped.response.action === "cancel") {
            this.warnAnswerRejected(pending.request);
          }
        }
        pending.runtime.respondToUserInput(questionId, mapped.response);
      }
    } finally {
      this.settleQuestionRecord(
        session,
        questionId,
        pending.request,
        delivered,
        pending.toolCallId,
      );
    }
    return true;
  }

  /** A silently converted submit is the one failure the card cannot show on
   * its own — it is already gone by the time the mapper runs. */
  private warnAnswerRejected(request: QuestionRequest): void {
    this.ctx.emit.onAgentStderr(
      this.agentId,
      `[zeros] MCP request ${request.nativeRequestId}: the submitted answer does not satisfy the requested schema — the request was cancelled and nothing was sent to the server`,
    );
  }

  // ── account ───────────────────────────────────────────

  /** Read the signed-in Codex account via the app-server's `account/read`
   *  RPC. Prefers a live session's runtime; otherwise boots a short-lived
   *  one and disposes it. Best-effort — returns null on any failure or for
   *  non-ChatGPT (API-key) auth, so the panel shows "—". */
  async getAccountInfo(opts?: {
    liveOnly?: boolean;
    env?: Record<string, string>;
    executionBoundary?: PreparedBoundary;
  }): Promise<AccountDetails | null> {
    // Fast path: reuse a live session's runtime — no extra boot.
    for (const s of this.sessions.values()) {
      const acct = await this.readAccount(s.runtime).catch(() => null);
      if (acct) return acct.details;
      break;
    }
    if (opts?.liveOnly) return null;
    // No live runtime → boot a throwaway just to read the account. Spawns a
    // `codex app-server` child; disposed in finally even if the race below
    // times out. Verify on a Mac with codex signed in (not in the sandbox).
    // `account/read` starts no thread, so no MCP server starts here — same
    // reasoning as withMemoryRuntime.
    const boot = bootCodexAppServerRuntime({
      cwd: this.ctx.projectRoot,
      clientInfo: CLIENT_INFO,
      mcpServers: [],
      logTag: "codex-app-server:account",
      ...(opts?.env ? { env: opts.env } : {}),
      ...(opts?.executionBoundary
        ? { executionBoundary: opts.executionBoundary }
        : {}),
    });
    try {
      const runtime = await Promise.race([
        boot,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("boot timeout")), 10_000),
        ),
      ]);
      return (await this.readAccount(runtime))?.details ?? null;
    } catch {
      return null;
    } finally {
      // Dispose whatever booted — even if the race above timed out waiting.
      void boot.then((h) => h.dispose()).catch(() => {});
    }
  }

  /** Managed approval/sandbox allow-lists. Older app-servers lack the method
   *  and a failed read must not block a chat, so both mean unrestricted. */
  private async readPolicyRequirements(
    runtime: CodexAppServerHandle,
  ): Promise<CodexPolicyRequirements | null> {
    try {
      const resp = await runtime.requestTyped<
        "configRequirements/read",
        ConfigRequirementsReadResponse
      >("configRequirements/read", undefined, { timeoutMs: 5_000 });
      const requirements = resp?.requirements;
      if (!requirements || typeof requirements !== "object") return null;
      return {
        allowedApprovalPolicies: Array.isArray(requirements.allowedApprovalPolicies) ? requirements.allowedApprovalPolicies : null,
        allowedSandboxModes: Array.isArray(requirements.allowedSandboxModes) ? requirements.allowedSandboxModes : null,
        allowedApprovalsReviewers: Array.isArray(requirements.allowedApprovalsReviewers) ? requirements.allowedApprovalsReviewers : null,
        autoReviewRequiredOnModels: Array.isArray(requirements.autoReview?.requiredOnModels) ? requirements.autoReview.requiredOnModels : null,
        allowLocal: typeof requirements.allowLocal === "boolean" ? requirements.allowLocal : null,
      };
    } catch {
      // Closed diagnostic: provider error text never reaches logs.
      this.ctx.emit.onAgentStderr(
        this.agentId,
        "[codex-app-server] Managed requirements unavailable; permission modes are unrestricted.",
      );
      return null;
    }
  }

  /** One `account/read` round-trip → AccountDetails (null for non-ChatGPT
   *  auth). `planType` is sent raw; the renderer title-cases it. */
  private async readAccount(
    runtime: CodexAppServerHandle,
    session?: CodexSession,
  ): Promise<{ userId?: string; details: AccountDetails } | null> {
    const resp = await runtime.requestTyped<"account/read", GetAccountResponse>(
      "account/read",
      { refreshToken: false } satisfies GetAccountParams,
      { timeoutMs: 5_000 },
    );
    const account = resp?.account;
    // A later account/updated notification owns the sign-in kind.
    if (session && session.authMode === null && this.sessions.get(session.zerosSessionId) === session)
      session.apiKeyBilling = account?.type === "apiKey";
    if (!account || account.type !== "chatgpt") return null;
    return {
      userId: typeof resp.userId === "string" && resp.userId.trim() ? resp.userId : undefined,
      details: { provider: "OpenAI", plan: account.planType || undefined, email: account.email || undefined },
    };
  }

  /** Tear down ONE codex session — its `codex app-server` child + session
   *  dir. Called by the gateway on chat-tab close so closed Codex chats
   *  don't keep an app-server child alive until app quit. */
  async disposeSession(sessionId: string): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    this.ctx.localRuntimeClocks?.cancel(sessionId);
    s.cancelRequested = true;
    s.steerReceipts?.disconnect();
    s.notifications.endAgentActivity();
    this.clearBackgroundTaskPoll(s);
    this.drainPendingApprovals(s, s.runtimeAlive);
    this.drainPendingQuestions(s, s.runtimeAlive);
    this.disposing.add(sessionId);
    // Drop the session BEFORE the teardown attempt, so a failure reports itself
    // without pinning an un-retryable state. The runtime memoizes its dispose
    // promise (a retry would re-await the same hung process-group stop) and the
    // gateway has already cleared its routing, so keeping the entry would only
    // leave a forgotten session that a late runtime exit could still drive —
    // while making the workspace permanently unarchivable for this process.
    this.sessions.delete(sessionId);
    try {
      let disposeFailed = false;
      let disposeError: unknown;
      try {
        // Codex is the one adapter that owns an explicit process-group stop
        // (stdio-process stop() SIGTERMs, escalates to SIGKILL, then awaits the
        // real exit), so a rejection here genuinely means a child may still be
        // alive in the worktree. Surface it: ordinary tab close stays
        // best-effort in the gateway, archive/delete passes failClosed and
        // aborts. A retry then proceeds — the child has already been SIGKILLed
        // and there is no further escalation available.
        await s.runtime.dispose();
      } catch (err) {
        disposeFailed = true;
        disposeError = err;
      }
      await removeSessionDir(s.zerosSessionId).catch(() => {});
      if (disposeFailed) throw disposeError;
    } finally {
      // Keep the suppression alive briefly past dispose() in case the child's
      // exit event lands a tick later, then release the marker.
      const t = setTimeout(() => this.disposing.delete(sessionId), 2000);
      t.unref?.();
    }
  }

  async dispose(): Promise<void> {
    this.providerLogs.clear();
    this.quotaSnapshotEpoch += 1;
    this.quotaSnapshotRevision += 1;
    this.latestRateLimitSnapshot = null;
    const all = Array.from(this.sessions.values());
    for (const s of all) {
      s.steerReceipts?.disconnect();
      this.ctx.localRuntimeClocks?.cancel(s.zerosSessionId);
      s.cancelRequested = true;
      s.notifications.endAgentActivity();
      this.disposing.add(s.zerosSessionId);
      this.clearBackgroundTaskPoll(s);
    }
    this.sessions.clear();
    await Promise.allSettled(
      all.map(async (s) => {
        // Drain pending approvals on this session's pendingApprovals
        // map before disposing the runtime. The runtime's own dispose
        // also auto-cancels its in-flight approval promises, so this
        // is belt-and-braces — but it keeps the adapter map clean.
        this.drainPendingApprovals(s, s.runtimeAlive);
        this.drainPendingQuestions(s, s.runtimeAlive);
        try {
          await s.runtime.dispose();
        } finally {
          // Best-effort session dir removal.
          await removeSessionDir(s.zerosSessionId).catch(() => {});
        }
      }),
    );
  }

  // ── Internal ─────────────────────────────────────────────

  private requireSession(sessionId: string): CodexSession {
    const s = this.sessions.get(sessionId);
    if (!s) throw new Error(`unknown codex session: ${sessionId}`);
    return s;
  }

  /** Shared boot path for `newSession` and `loadSession`. */
  private async bootSession(opts: {
    idleOwner?: CodexSession;
    idleConnection?: ProviderCredentialUpdate;
    authenticationContext?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    /** Per-session MCP registry (gateway-resolved for this cwd); undefined →
     *  the global ctx.mcpServers. */
    mcpServers?: McpServerRegistration[];
    /** Zeros' first-turn instruction body → `developerInstructions` on
     *  thread/start AND thread/resume (see `nativeSystemInstruction`). */
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
    kind: "new" | "resume";
    /** Required when kind === "resume". */
    resumeThreadId?: string;
    /** When kind === "resume", caller may want the Zeros sessionId to
     *  match the codex thread id (so the UI's persistent key resolves
     *  through listSessions). For kind === "new", a fresh UUID. */
    zerosSessionId?: string;
  }): Promise<{ session: CodexSession; resumedFresh: boolean }> {
    const zerosSessionId = opts.zerosSessionId ?? randomUUID();
    const modelDiscovery = this.modelDiscovery;
    const modelState = modelDiscovery.capture(opts.authenticationContext);
    // Idle release preserves the logical session directory across a refused resume.
    const removeFailedBoot = async () => {
      if (!opts.idleOwner) await removeSessionDir(zerosSessionId).catch(() => {});
    };
    try {
      await ensureSessionDir(zerosSessionId);
      await writeSessionMeta(zerosSessionId, {
        agentId: this.agentId,
        cwd: opts.cwd,
        pid: process.pid,
        createdAt: Date.now(),
      });
    } catch (err) {
      await removeFailedBoot();
      throw err;
    }

    // Seed thread/start from the same persisted posture the renderer will
    // reconcile over AGENT_SET_MODE. This makes the first turn truthful even
    // when it is dispatched immediately after session creation.
    const initialMode = codexModeFromEnv(opts.env);
    // Boot the runtime first; we pass an onApprovalRequest closure that
    // will mutate `session.pendingApprovals` once the session object
    // exists. Two-phase init: we forward-declare the session ref and
    // assign it on the next line.
    // eslint-disable-next-line prefer-const -- assigned after runtime boot; closures above capture the live ref.
    let session!: CodexSession;
    const codexMcp = codexMcpServers(opts.mcpServers ?? this.ctx.mcpServers);
    const mcpServers = codexMcp.servers;
    if ((opts.mcpServers ?? this.ctx.mcpServers).some((server) => server.transport === "sse")) {
      this.ctx.emit.onAgentStderr(
        this.agentId,
        "[codex-app-server] Direct SSE MCP connections are unavailable in Codex. Use Streamable HTTP, or an authenticated server through the Zeros gateway. Other MCP servers remain available.",
      );
    }
    const hostHidden = this.ctx.hostSandboxDenied ? codexHostHidden(this.ctx.hostSandboxDenied(), opts.cwd, process.platform, opts.cliBinary) : undefined;
    const bootRuntime = async (): Promise<CodexAppServerHandle> => {
      let booted: CodexAppServerHandle | undefined;
      try {
        booted = await bootCodexAppServerRuntime({
          cwd: opts.cwd,
          env: opts.env,
          cliBinary: opts.cliBinary,
          clientInfo: CLIENT_INFO,
          executionBoundary: opts.executionBoundary,
          mcpServers,
          logTag: `codex-app-server:${zerosSessionId.slice(0, 8)}`,
          ...(hostHidden
            ? { configArgs: codexHostSandboxArgs(hostHidden, opts.cwd, process.platform, fixedFor(opts.env)) }
            : this.ctx.onHost ? { configArgs: codexFixedArgs(fixedFor(opts.env)) } : {}),
          onHost: this.ctx.onHost,
          watchToolApprovals: this.ctx.watchToolApprovals?.bind(null, zerosSessionId),
          onApprovalRequest: (request) =>
            !session?.idleStop && this.handleApprovalRequest(session, request),
          onApprovalSettled: (permissionId) =>
            !session?.idleStop && this.handleApprovalSettled(session, permissionId),
          onUserInputRequest: (request) =>
            !session?.idleStop && this.handleUserInputRequest(session, request),
          onUserInputSettled: (questionId, timedOut) =>
            !session?.idleStop && this.handleUserInputSettled(session, questionId, timedOut),
          onStderr: (line) => {
            this.ctx.emit.onAgentStderr(this.agentId, line);
          },
          // `session` is forward-declared and assigned just below, so the
          // closure captures it by reference — the exit handler resolves the
          // live object even though it's undefined at spawn time (a crash
          // during boot; handled inside).
          // A retired boot attempt must not report its exit against the
          // session that a later attempt created.
          onExit: (code, signal) => {
            if (session?.idleStop || (session && booted && session.runtime !== booted)) return;
            this.handleRuntimeExit(session, code, signal);
          },
        });
        return booted;
      } catch (err) {
        await removeFailedBoot();
        // Initialize-time failures with auth-flavoured messages should
        // surface as the canonical auth-required AgentFailure so the
        // gateway flips the green dot + the UI shows the "sign in"
        // banner — same surface the legacy adapter routes through.
        const stage = opts.kind === "resume" ? "loadSession" : "newSession";
        throw classifyBootFailure(err, stage);
      }
    };
    const runtime = await bootRuntime();
    const policyRequirementsRead = this.readPolicyRequirements(runtime);
    // A new chat waits for the account's model catalog so its picker is right
    // at once. Ask now, alongside the MCP read and thread/start; the later
    // discovery joins this flight, and a fresh catalog makes this a no-op.
    void modelDiscovery.discover(modelState, () => this.readModels(runtime));

    // Disk MCP declarations (stdio AND HTTP) require Customize → Import.
    // Keep provider-installed plugins and the account app bridge in normal
    // chats; restricted actors retain only their explicitly admitted registry.
    const cloudExtensions = nativeMcpPassthroughEnabled(
      undefined,
      opts.executionBoundary,
    );
    let nativeMcpConfig: ReturnType<typeof mcpDisabledThreadConfig>;
    // Exactly what bootCodexAppServerRuntime passed through `-c`.
    const registeredForThread = mcpServers.map((server) =>
      server.transport === "stdio" && server.cwd
        ? { ...server, cwd: mcpWorkingDirectory(server.cwd, opts.cwd) }
        : server,
    );
    let accountAppBridgeEnabled = false;
    try {
      const plugin = opts.designSkill && designSkillPackage();
      if (plugin) {
        // A runtime belongs to this execution. Older user-selected CLIs may
        // lack extraRoots; the developer brief still provides the contract.
        await runtime.requestTyped("skills/extraRoots/set", { extraRoots: [path.join(plugin, "skills")] })
          .catch(() => undefined);
      }
      const nativeMcp = await readNativeMcpSurface(runtime, opts.cwd, {
        codexHome: opts.env?.CODEX_HOME,
        includePlugins: !cloudExtensions,
        requireConfig: true,
        registeredServers: registeredForThread,
      });
      accountAppBridgeEnabled =
        cloudExtensions &&
        !nativeMcp.shadowedAccountServerNames?.includes("codex_apps") &&
        !mcpServers.some((server) => server.name === "codex_apps");
      nativeMcpConfig = {
        ...mcpDisabledThreadConfig(
          scopeNativeMcpSurface(
            withCodexBuiltInServersDisabled(nativeMcp),
            {
              serverNames: [
                ...(cloudExtensions
                  ? ["codex_apps"].filter(
                      (name) =>
                        !nativeMcp.shadowedAccountServerNames?.includes(name),
                    )
                  : []),
                ...(nativeMcp.registeredServerNames ?? []),
                ...mcpServers.map((server) => server.name),
              ],
            },
          ),
          registeredForThread,
        ),
      };
    } catch (error) {
      // The catalog request dies with this runtime; let the next chat ask
      // again instead of waiting out the failed-discovery retry delay.
      modelDiscovery.invalidate(modelState);
      await runtime.dispose().catch(() => {});
      await removeFailedBoot();
      throw error;
    }

    // A thread/start or turn/start outside the managed allow-lists fails as a
    // configuration error, so the mode is bounded before either is sent.
    const managed = await policyRequirementsRead;
    // Other computers retain their existing string policies, including never in Full access.
    const policyRequirements = this.ctx.onHost ? {
      ...managed,
      allowedApprovalPolicies: managed?.allowedApprovalPolicies?.filter(value => typeof value === "string") ?? ["untrusted", "on-request", "never"],
    } : managed;
    const startMode = resolveCodexMode(initialMode, policyRequirements);
    const localAllowed = codexLocalSessionsAllowed(policyRequirements);
    if (!startMode || !localAllowed) {
      modelDiscovery.invalidate(modelState);
      await runtime.dispose().catch(() => {});
      await removeFailedBoot();
      throw new AgentFailureError({
        kind: "protocol-error",
        stage: opts.kind === "resume" ? "loadSession" : "newSession",
        agentId: this.agentId,
        // Looser modes may be allowed, but only the user can choose to drop
        // the sandbox or the approval prompt.
        message: !localAllowed
          ? CODEX_LOCAL_SESSIONS_BLOCKED_MESSAGE
          : codexPolicyBlockedMessage(policyRequirements, codexAnyModeAllowed(policyRequirements) ? initialMode : undefined),
      });
    }
    // Resume can emit the restored cumulative snapshot before its RPC returns.
    // Capture it before constructing the transcript translator.
    let restoredUsage: unknown;
    const stopUsageCapture = runtime.onNotification("thread/tokenUsage/updated", (params) => {
      if (params && typeof params === "object" && "threadId" in params && params.threadId === opts.resumeThreadId) restoredUsage = params;
    });
    let threadId: string;
    let providerSessionId: string;
    let threadModel: string | null = null;
    let modelProvider: string | null = null;
    // True when a `kind:"resume"` could not load the rollout and fell through to
    // a fresh thread below — the gateway re-injects the first-turn
    // <system_instruction> in that case (the fresh thread has no history).
    let resumedFresh = false;
    try {
      if (opts.kind === "resume" && opts.resumeThreadId) {
        try {
          // Pass the CURRENT cwd as a resume override. thread/resume loads
          // the thread from disk by id and otherwise keeps the rollout's
          // ORIGINAL directory — so resuming a chat in a different worktree
          // would silently edit the wrong tree. ThreadResumeParams.cwd
          // overrides it to where the user actually is now.
          // developerInstructions rides along so a resumed thread keeps (or,
          // for pre-native sessions, gains) the workspace orientation on the
          // proper channel.
          const reviewer = codexApprovalsReviewer(policyRequirements, opts.env?.OPENAI_MODEL, startMode);
          const params: ThreadResumeParams = {
            threadId: opts.resumeThreadId,
            excludeTurns: true,
            ...(startMode === "full-access" && !this.ctx.onHost
              ? { approvalPolicy: codexModePolicy(startMode, policyRequirements, reviewer).approvalPolicy } : {}),
            // A rested execution must prove the exact saved turn before sending.
            // Include its receipt in resume so waking needs no second round trip.
            ...(opts.idleOwner ? { initialTurnsPage: lastTurnPage(opts.idleOwner.idleTurn) } : {}),
            cwd: opts.cwd,
            ...(this.ctx.hostSandboxDenied ? { permissions: codexHostProfile(startMode) } : {}),
            ...(requireExplicitModel(opts.env, "OPENAI_MODEL") !== null
              ? { model: opts.env!.OPENAI_MODEL }
              : {}),
            config: { ...nativeMcpConfig, ...codexBuiltInPluginsThreadConfig() },
            ...(opts.systemInstruction
              ? { developerInstructions: opts.systemInstruction }
              : {}),
            ...reviewer,
          };
          const result = await resumeCodexThread(runtime, params);
          if (opts.idleOwner) {
            // Older servers can ignore initialTurnsPage. An explicit empty or
            // mismatched page is still authoritative and must block the send.
            const page = (result.raw as ThreadResumeResponse | null)?.initialTurnsPage ??
              await runtime.requestTyped<"thread/turns/list", ThreadTurnsListResponse>(
                "thread/turns/list", { threadId: result.threadId, ...lastTurnPage(opts.idleOwner.idleTurn) });
            if (!this.matchesSavedTurn(page.data[0], opts.idleOwner.idleTurn)) throw codexDisconnectedFailure();
          }
          threadId = result.threadId;
          providerSessionId = result.providerSessionId ?? result.threadId;
          threadModel = result.model ?? null;
          modelProvider = nativeModelProvider(result.raw);
        } catch (resumeErr) {
          // 2026-05-28: when codex says "no rollout for this thread"
          // (typically because the previous turn/start failed and no
          // rollout was ever persisted), don't strand the user on a
          // dead chat. Fall through to thread/start so they keep
          // working — the renderer-side transcript still shows their
          // history, only the codex-side rollout is fresh. Any error
          // shape OTHER than session-expired (auth, network, etc.)
          // still surfaces normally.
          const classified = classifyThreadFailure(resumeErr, "loadSession");
          const isStaleRollout =
            classified instanceof AgentFailureError &&
            classified.failure.kind === "session-expired";
          if (opts.idleOwner || !isStaleRollout) throw classified;
          console.warn(
            `[codex-app-server] thread/resume found no rollout for ` +
              `${opts.resumeThreadId}; auto-starting a fresh thread`,
          );
          const fresh = await runtime.startThread(
            buildThreadStartParams(
              opts.cwd,
              opts.env,
              startMode,
              opts.systemInstruction,
              nativeMcpConfig,
              policyRequirements,
              this.ctx.hostSandboxDenied ? codexHostProfile(startMode) : undefined,
            ),
          );
          threadId = fresh.threadId;
          providerSessionId = fresh.providerSessionId ?? fresh.threadId;
          threadModel = fresh.model ?? null;
          modelProvider = nativeModelProvider(fresh.raw);
          resumedFresh = true;
        }
      } else {
        const result = await runtime.startThread(
          buildThreadStartParams(
            opts.cwd,
            opts.env,
            startMode,
            opts.systemInstruction,
            nativeMcpConfig,
            policyRequirements,
            this.ctx.hostSandboxDenied ? codexHostProfile(startMode) : undefined,
          ),
        );
        threadId = result.threadId;
        providerSessionId = result.providerSessionId ?? result.threadId;
        threadModel = result.model ?? null;
        modelProvider = nativeModelProvider(result.raw);
      }
      if (opts.idleOwner && (threadId !== opts.idleOwner.threadId || !codexModeAllowed(opts.idleOwner.modeId, policyRequirements) ||
          this.sessions.get(zerosSessionId) !== opts.idleOwner)) throw codexDisconnectedFailure();
      const mismatch = exactModelFallbackError(opts.env, "OPENAI_MODEL", threadModel ?? "");
      if (mismatch) throw mismatch;
    } catch (err) {
      const stage = opts.kind === "resume" ? "loadSession" : "newSession";
      this.refreshModelsAfterRejection({ modelDiscovery, modelState, runtime }, err);
      const runtimeFailure = await withRuntimeDisposeFailure(runtime, err);
      await removeFailedBoot();
      // thread/resume against a rollout codex has cleaned up surfaces
      // as a "no rollout found"-shaped error. Classify so the UI's
      // session-expired pill renders instead of a generic alert. The
      // resume → start fallback above absorbs the common case, so by
      // the time we reach here the error is non-recoverable.
      throw classifyThreadFailure(runtimeFailure, stage);
    } finally {
      stopUsageCapture();
    }

    const resolveArtwork = createCodexToolArtworkResolver(runtime, threadId, opts.cwd, opts.env?.CODEX_HOME);
    let onLog = this.providerLogs.get(threadId);
    if (!onLog) {
      onLog = distinctProviderLog((message) => this.ctx.emit.onAgentStderr(this.agentId, redactLogSecrets(message)));
      this.providerLogs.set(threadId, onLog);
    }
    const translator = new CodexAppServerTranslator({
      sessionId: zerosSessionId,
      onLog,
      resumed: opts.kind === "resume" && !resumedFresh,
      onAsyncQuestion: (request) => {
        const owner = this.sessions.get(zerosSessionId);
        if (!owner || owner !== session) return;
        owner.pendingAsyncQuestions.set(request.questionId, request);
        if (owner.pendingAsyncQuestions.size > 32) {
          const oldest = owner.pendingAsyncQuestions.values().next().value!;
          owner.pendingAsyncQuestions.delete(oldest.questionId);
          this.settleQuestionRecord(owner, oldest.questionId, oldest, { outcome: "dismissed" });
        }
        this.ctx.emit.onQuestionRequest(this.agentId, request.questionId, request);
      },
      resolveArtwork: async (item) => {
        const artwork = await resolveArtwork(item);
        return this.sessions.get(zerosSessionId) === session ? artwork : undefined;
      },
      emit: (notification: SessionNotification) => {
        if (session?.idleStop) return;
        const update = notification.update;
        if (session && this.sessions.get(zerosSessionId) === session && update.sessionUpdate === "model_fallback") {
          const failure = exactModelFallbackError(session.env, "OPENAI_MODEL", update.toModel);
          if (failure) {
            session.exactModelFailure ??= failure;
            void this.cancel({ sessionId: zerosSessionId }).catch(() => undefined);
            void session.runtime.dispose().catch(() => undefined);
            this.ctx.emit.onSessionUpdate(this.agentId, notification);
            return;
          }
        }
        if (session && this.sessions.get(zerosSessionId) === session && update.sessionUpdate === "model_fallback" && update.scope === "session" && !update.parentToolId &&
            !isCuratedModel(this.agentId, update.toModel)) {
          if (update.reason === "unknown") {
            const message = `Codex switched to ${update.toModel} for one response.`;
            onLog(message);
            this.ctx.emit.onSessionUpdate(this.agentId, { ...notification,
              update: { ...update, scope: "local", display: "quiet" } });
          } else {
            this.ctx.emit.onSessionUpdate(this.agentId, { ...notification, update: { ...update, scope: "local" } });
          }
          return;
        }
        if (session && this.sessions.get(zerosSessionId) === session && update.sessionUpdate === "model_fallback" && update.scope === "session" && !update.parentToolId) {
          const adopted = session.modelSelection.adopt(update.toModel, update.fromModel);
          if (adopted) {
            session.env = { ...session.env, OPENAI_MODEL: adopted.model };
            session.threadModel = adopted.model;
            this.ctx.emit.onSessionUpdate(this.agentId, { sessionId: zerosSessionId, update: adopted });
          }
        }
        this.ctx.emit.onSessionUpdate(this.agentId, notification);
      },
      onUnknown: (method, _params) => {
        console.log(`[codex-app-server] unknown notification: ${method}`);
      },
    });

    if (restoredUsage && !resumedFresh) translator.handle("thread/tokenUsage/updated", restoredUsage);

    const notifications = this.wireRuntimeToTranslator(runtime, translator, {
      threadId,
      zerosSessionId,
    });

    session = {
      modelSelection: new FallbackModelSelection(opts.env?.OPENAI_MODEL?.trim() || threadModel),
      modelState,
      modelDiscovery,
      accountExtensionsEnabled: cloudExtensions,
      accountAppBridgeEnabled,
      // The thread table also restates Zeros' own servers; only the disabled
      // entries are excluded from the chat's tools.
      excludedMcpServers: new Set(
        Object.entries(
          (nativeMcpConfig.mcp_servers ?? {}) as Record<string, { enabled?: unknown } | null>,
        )
          .filter(([, definition]) => definition?.enabled === false)
          .map(([name]) => name),
      ),
      mcpNames: { labels: codexMcp.labels, unavailable: codexMcp.unavailable },
      zerosSessionId,
      cwd: opts.cwd,
      env: opts.env,
      cliBinary: opts.cliBinary,
      boot: {
        authenticationContext: opts.authenticationContext,
        mcpServers: opts.mcpServers,
        designSkill: opts.designSkill,
        systemInstruction: opts.systemInstruction,
      },
      territory: opts.territory,
      executionBoundary: opts.executionBoundary,
      ...(hostHidden ? { hostHidden } : {}),
      recorded: opts.kind === "resume" && !resumedFresh,
      runtime,
      translator,
      notifications,
      threadId,
      providerSessionId,
      threadModel,
      modeId: startMode,
      reviewers: new Set([codexApprovalsReviewer(policyRequirements, threadModel, startMode).approvalsReviewer]),
      checkFailed: false,
      policyRequirements,
      steerReceipts: supportsCodexSteerReceipts(runtime.cliVersion) ? new CodexSteerReceipts() : undefined,
      activeTurnId: null,
      activeTurns: new Map(),
      granularThreads: new Set(),
      turnCommands: new Map(),
      sawCollabTurns: false,
      cancelRequested: false,
      postCancelInterruptUntil: 0,
      pendingApprovals: new Map(),
      pendingQuestions: new Map(),
      pendingAsyncQuestions: new Map(),
      fileEditPathsByItemId: new Map(),
      authMode: null,
      apiKeyBilling: false,
      modelProvider,
      planType: null,
      latestRateLimits: null,
      quotaUpdatesSuppressed: false,
      turnActive: false,
      interruptFlights: 0,
      idleTurn: opts.idleOwner?.idleTurn,
      firstToken: new FirstTokenLatency("codex"),
      sawFirstTurnOutput: false,
      runtimeAlive: true,
      childExitedMidTurn: false,
      backgroundThreadIds: new Set([threadId]),
      backgroundTasks: new Map(),
      backgroundTaskTargets: new Map(),
      backgroundStopOperations: new Map(),
      commandOutputTails: new CodexCommandOutputTails(),
      backgroundWaiting: false,
      backgroundRefreshEpoch: 0,
      backgroundPollTimer: null,
      guardianDeniedActions: new Map(),
      guardianRetryByReviewId: new Map(),
      guardianRetryOperations: new Map(),
      goalSnapshotEpoch: 0,
    };
    if (opts.idleOwner) {
      // Picker changes still belong to the old owner until this synchronous
      // handoff. Preserve the connection used to launch the replacement.
      session.modeId = opts.idleOwner.modeId;
      const latest = opts.idleConnection ? withProviderConnection(opts.idleOwner.env, opts.idleConnection) : opts.idleOwner.env;
      session.env = { ...latest, ZEROS_PERMISSION_MODE: session.modeId };
      session.threadModel ??= opts.idleOwner.threadModel;
      session.checkFailed = opts.idleOwner.checkFailed;
      session.modelSelection = opts.idleOwner.modelSelection;
      session.guardianDeniedActions = opts.idleOwner.guardianDeniedActions;
      session.guardianRetryByReviewId = opts.idleOwner.guardianRetryByReviewId;
    }
    this.sessions.set(zerosSessionId, session);

    // Goal state is keyed server state. Publish the exact native snapshot once
    // the route is registered; a failed read keeps the renderer's last
    // confirmed snapshot rather than inventing an empty goal.
    const goalSnapshotEpoch = session.goalSnapshotEpoch;
    void this.getGoal({ sessionId: zerosSessionId })
      .then((goal) => {
        if (
          this.sessions.get(zerosSessionId) !== session ||
          session.goalSnapshotEpoch !== goalSnapshotEpoch
        ) {
          return;
        }
        this.ctx.emit.onSessionUpdate(this.agentId, {
          sessionId: zerosSessionId,
          update: { sessionUpdate: "goal_update", goal },
        });
      })
      .catch((error) => {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[codex-app-server] Goal snapshot failed: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });

    // Provider deletion owns only the opaque provider reference. Codex
    // archive, unarchive, close, name, and pin state are intentionally not
    // subscribed: Zeros remains authoritative for conversation lifecycle and
    // product metadata.
    const onThreadDeleted = (deleted: ThreadDeletedNotification) => {
      if (this.sessions.get(session.zerosSessionId) !== session) return;
      this.forgetBackgroundThread(session, deleted.threadId);
      if (deleted.threadId !== session.threadId || session.idleStop) return;
      session.deleted = true;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: session.zerosSessionId,
        update: {
          sessionUpdate: "provider_binding_detached",
          providerBinding: providerBindingForResume(
            AGENT_ID,
            session.threadId,
            { scopeId: session.providerSessionId },
          ),
          reason: "provider_deleted",
        },
      });
    };
    const onThreadClosed = (closed: ThreadClosedNotification) => {
      if (this.sessions.get(session.zerosSessionId) !== session) return;
      this.forgetBackgroundThread(session, closed.threadId);
    };
    if (typeof runtime.onNotificationTyped === "function") {
      runtime.onNotificationTyped("thread/deleted", onThreadDeleted);
      runtime.onNotificationTyped("thread/closed", onThreadClosed);
    } else {
      // Compatibility for old embedded/test handles; shipping app-server
      // runtimes always expose the generated typed subscription.
      runtime.onNotification("thread/deleted", (raw) =>
        onThreadDeleted(raw as ThreadDeletedNotification),
      );
      runtime.onNotification("thread/closed", (raw) =>
        onThreadClosed(raw as ThreadClosedNotification),
      );
    }

    this.wireTurnTracking(session, runtime);
    this.wireFileChangeCapture(session, runtime);
    this.wireAccountListeners(session, runtime);
    // A resumed Codex thread may already own detached terminals, including on
    // loaded collaboration descendants that predate this runtime connection.
    // New threads remain query-free until a turn actually settles.
    if (opts.kind === "resume") {
      void this.refreshBackgroundTasks(session, true);
    }
    // Slash-command discovery. Codex is a bespoke (non-stream-json)
    // adapter, so it doesn't inherit the shared first-prompt discovery
    // hook. We pull from two sources and merge them:
    //   - file-based custom prompts ($CODEX_HOME/prompts → /promptname),
    //   - the app-server's `skills/list` RPC.
    // The renderer unions the result with Codex's curated built-in commands.
    // Re-run on `skills/changed` so a skill added/removed mid-session
    // reflects live. Fire-and-forget: a scan/RPC failure never blocks boot.
    // Codex registers its bundled (system-scope) skills — the namespaced ones
    // like `browser:…` / `documents:…`, compiled into the binary, NOT on disk —
    // asynchronously AFTER init, so the first skills/list often returns only the
    // user skills (~/.codex/skills). Re-poll a few times early (bounded) so the
    // full set lands within seconds instead of whenever skills/changed
    // eventually fires. Each call re-emits (replace); a stale timer firing after
    // teardown is harmless — the RPC rejects and is caught in refreshCommands.
    for (const delayMs of [0, 1500, 4000, 9000]) {
      if (delayMs === 0) void this.refreshCommands(session);
      else {
        setTimeout(() => {
          void this.refreshCommands(session).catch(() => undefined);
        }, delayMs);
      }
    }
    runtime.onNotification("skills/changed", () => {
      void this.refreshCommands(session);
    });

    return { session, resumedFresh };
  }

  /** The `codex app-server` child for a session exited. Three cases:
   *
   *   1. Boot crash (`session` still undefined) — bootSession's own
   *      try/catch surfaces + classifies the failure; broadcasting an
   *      agent-wide exit here would wrongly flip sibling chats, so no-op.
   *   2. Mid-turn crash (`turnActive`) — the in-flight prompt() sees
   *      runTurn resolve "failed", reads `childExitedMidTurn`, and throws a
   *      recoverable transport-closed so the renderer rebuilds + resends
   *      automatically. Don't broadcast — prompt() owns this chat's recovery.
   *   3. Idle crash — broadcast a SESSION-SCOPED exit so only THIS chat
   *      flips to reconnecting (one child per session; the old agent-wide
   *      signal flipped every open Codex chat). The next send revives it.
   *
   *  Mid-turn state stays until prompt recovery settles it. For an idle exit,
   *  the engine's session-scoped exit handler retires the route and calls the
   *  gateway disposal path, which evicts this dead adapter state before the
   *  next send resumes the durable thread into a fresh execution. */
  private handleRuntimeExit(
    session: CodexSession | undefined,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): void {
    // Case 1 — crash before the session object was assigned (during boot).
    if (!session) return;

    this.ctx.localRuntimeClocks?.cancel(session.zerosSessionId);
    session.runtimeAlive = false;
    session.steerReceipts?.disconnect();
    session.runtimeExit = { code, signal };
    session.notifications.endAgentActivity();
    // Clear lifecycle state tied to the dead runtime:
    //   - activeTurnId → a later cancel() would interrupt a dead turn id.
    //   - pendingApprovals → respondToPermission would look OK but the
    //     codex side is gone.
    session.activeTurnId = null;
    session.activeTurns.clear();
    session.granularThreads.clear();
    session.backgroundStopOperations.clear();
    session.backgroundRefreshEpoch += 1;
    this.clearBackgroundTaskPoll(session);
    if (session.backgroundTasks.size > 0 || session.backgroundWaiting) {
      session.backgroundTasks = new Map();
      session.backgroundTaskTargets = new Map();
      this.emitBackgroundTasks(session);
    }
    // The runtime is already dead, so only drop local resolver handles and
    // emit their receipts; there is no JSON-RPC peer left to answer.
    this.drainPendingApprovals(session, false);
    this.drainPendingQuestions(session, false);
    session.fileEditPathsByItemId.clear();

    // Case 2 — mid-turn crash. The in-flight prompt() recovers.
    if (session.turnActive) {
      session.childExitedMidTurn = true;
      return;
    }

    // Intentional teardown (chat-tab close / adapter dispose) already tore
    // the child down on purpose — don't announce it as a crash.
    if (this.disposing.has(session.zerosSessionId)) return;

    // Case 3 — idle crash. Scope the reconnecting flip to this one chat.
    this.ctx.emit.onAgentExit(
      this.agentId,
      code,
      signal,
      session.zerosSessionId,
    );
  }

  /** Re-discover Codex slash commands — file-based custom prompts merged
   *  with the app-server's skills/list — and emit available_commands_update.
   *  Best-effort: a failure on either source degrades to the other (and the
   *  renderer still shows the curated built-in floor). */
  private async refreshCommands(session: CodexSession): Promise<void> {
    try {
      const { discoverCommands } = await import("../shared/discovery");
      const [fileCmds, skillCmds] = await Promise.all([
        discoverCommands({ agentId: this.agentId, cwd: session.cwd }),
        this.discoverSkills(session),
      ]);
      const commands = mergeCodexCommands(fileCmds, skillCmds);
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: session.zerosSessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: commands,
        },
      });
    } catch (err) {
      console.warn(
        `[codex-app-server] slash-command discovery failed: ${String(err)}`,
      );
    }
  }

  /** Query the app-server's `skills/list` for the session's cwd. Returns []
   *  on any error (older app-servers may not implement it) so discovery
   *  degrades to file-based prompts + curated built-ins. */
  private async discoverSkills(
    session: CodexSession,
  ): Promise<AvailableCommand[]> {
    try {
      const resp = await session.runtime.requestTyped<
        "skills/list",
        {
          data?: Array<{
            skills?: Array<{
              name?: string;
              description?: string;
              shortDescription?: string;
              enabled?: boolean;
            }>;
          }>;
        }
      >(
        "skills/list",
        // forceReload bypasses a stale boot-time cache so a re-poll picks up the
        // bundled skills the moment the app-server has registered them.
        { cwds: [session.cwd], forceReload: true },
        { timeoutMs: 8_000 },
      );
      const out: AvailableCommand[] = [];
      const seen = new Set<string>();
      for (const entry of resp?.data ?? []) {
        for (const s of entry?.skills ?? []) {
          if (!s?.name || s.enabled === false || seen.has(s.name)) continue;
          seen.add(s.name);
          out.push({
            name: s.name,
            description: s.description ?? s.shortDescription ?? "",
            // From the `skills/list` RPC → definitionally a skill (file-based
            // custom prompts and the curated floor are commands). Drives the
            // picker's Skills tab + badge.
            kind: "skill",
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private invalidateQuotaSnapshot(): void {
    this.quotaSnapshotEpoch += 1;
    this.quotaSnapshotRevision += 1;
    this.latestRateLimitSnapshot = null;
    for (const active of this.sessions.values()) {
      active.latestRateLimits = null;
      active.settingsUsageOwner = undefined;
      active.accountUserId = undefined;
      active.quotaUpdatesSuppressed = true;
    }
    this.ctx.emit.onProviderQuotaUpdated?.(this.agentId, null);
  }

  private adoptQuotaSnapshot(
    snapshot: CodexRateLimitSnapshotLike,
    session?: CodexSession,
  ): void {
    const previousAccount = this.latestRateLimitSnapshot?.accountId;
    if (
      previousAccount &&
      snapshot.accountId &&
      previousAccount !== snapshot.accountId
    )
      this.invalidateQuotaSnapshot();
    this.latestRateLimitSnapshot = snapshot;
    // Account-wide permission learned by a full read also owns subsequent
    // sparse updates from other runtimes confirmed to belong to that account.
    for (const active of this.sessions.values()) {
      if (
        snapshot.accountId &&
        active.latestRateLimits?.accountId === snapshot.accountId
      ) {
        active.latestRateLimits = {
          ...active.latestRateLimits,
          ordinaryUsageAllowed: snapshot.ordinaryUsageAllowed,
        };
      }
    }
    if (session) {
      session.latestRateLimits = snapshot;
      session.quotaUpdatesSuppressed = false;
    }
  }

  private refreshSessionQuota(
    session: CodexSession,
    runtime: CodexAppServerHandle,
    confirmedAccount?: Awaited<ReturnType<CodexAppServerAdapter["readAccount"]>>,
  ): void {
    const epoch = this.quotaSnapshotEpoch;
    const revision = ++this.quotaSnapshotRevision;
    const ownsQuota = () =>
      session.runtimeAlive && !session.quotaUpdatesSuppressed &&
      this.sessions.get(session.zerosSessionId) === session && epoch === this.quotaSnapshotEpoch;
    // A sparse quota notification can arrive before account/read completes.
    // Resolve its Settings owner independently from the full quota read.
    const method = providerAuthenticationMethod(this.agentId);
    const profile = providerAccountProfile(this.agentId);
    const exactProfile = method === "cli" ||
      (method === "account" && !!profile?.configDir && profile.configDir === session.env?.CODEX_HOME);
    const accountRead = confirmedAccount === undefined ? this.readAccount(runtime, session) : Promise.resolve(confirmedAccount);
    void accountRead.then(account => {
      if (!ownsQuota()) return;
      session.accountUserId = account?.userId;
      if (!exactProfile || session.env?.OPENAI_API_KEY) return;
      const identity = account && providerUsageIdentity({ email: account.details.email?.trim() });
      if (!identity || session.modelState.identity !== this.modelDiscovery.current().identity) return;
      session.settingsUsageOwner = { method, ...(method === "account" ? { accountId: profile?.id } : {}), identity };
      if (session.latestRateLimits && session.latestRateLimits === this.latestRateLimitSnapshot)
        this.emitSessionQuota(session, session.latestRateLimits);
    }).catch(() => undefined);
    void this.readProviderRateLimitSnapshot(runtime).then(snapshot => {
      if (!ownsQuota() || revision !== this.quotaSnapshotRevision) return;
      this.adoptQuotaSnapshot(snapshot, session);
      this.emitSessionQuota(session, snapshot);
    }).catch(() => undefined);
  }

  private async confirmSessionQuotaAccount(
    session: CodexSession,
    runtime: CodexAppServerHandle,
  ): Promise<void> {
    const check = Symbol();
    session.accountCheck = check;
    session.quotaUpdatesSuppressed = true;
    this.quotaSnapshotRevision++;
    for (;;) {
      const epoch = this.quotaSnapshotEpoch;
      const account = await this.readAccount(runtime).catch(() => null);
      if (
        session.accountCheck !== check ||
        !session.runtimeAlive ||
        this.sessions.get(session.zerosSessionId) !== session
      )
        return;
      // A different session invalidated the identity during this read. Keep
      // rolling updates fenced until an account read completes in the new epoch.
      if (epoch !== this.quotaSnapshotEpoch) continue;
      session.accountCheck = undefined;
      if (session.accountUserId && session.accountUserId !== account?.userId)
        this.invalidateQuotaSnapshot();
      session.quotaUpdatesSuppressed = false;
      this.refreshSessionQuota(session, runtime, account);
      return;
    }
  }

  private emitSessionQuota(session: CodexSession, snapshot: CodexRateLimitSnapshotLike): void {
    const owner = session.modelState.identity === this.modelDiscovery.current().identity ? session.settingsUsageOwner : undefined;
    this.ctx.emit.onProviderQuotaUpdated?.(this.agentId, {
      ...normalizeCodexQuota(snapshot),
      ...(owner ? { settingsUsageOwner: owner } : {}),
    });
  }

  /** Subscribe to the codex app-server's structured auth + rate-limit
   *  notifications. The translator deliberately swallows these so they
   *  don't appear as chat bubbles; the adapter is the right home for
   *  the captured state because that's where the gateway-facing
   *  emit / failure handles live. */
  private wireAccountListeners(
    session: CodexSession,
    runtime: CodexAppServerHandle,
  ): void {
    runtime.onNotification("account/updated", (params) => {
      if (
        !session.runtimeAlive ||
        this.sessions.get(session.zerosSessionId) !== session
      ) return;
      const p = (params ?? {}) as {
        authMode?: string | null;
        planType?: string | null;
      };
      const prevAuthMode = session.authMode;
      session.authMode = p.authMode ?? null;
      session.apiKeyBilling = session.authMode === "apikey";
      session.planType = p.planType ?? null;
      if (session.authMode && session.accountUserId) {
        void this.confirmSessionQuotaAccount(session, runtime);
      } else {
        session.accountCheck = undefined;
        this.invalidateQuotaSnapshot();
        session.quotaUpdatesSuppressed = !session.authMode;
        if (session.authMode) this.refreshSessionQuota(session, runtime);
      }
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[codex-app-server:${session.zerosSessionId.slice(0, 8)}] account.updated authMode=${session.authMode} plan=${session.planType}`,
      );
      if (prevAuthMode && !session.authMode) {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[codex-app-server] auth dropped — user needs to re-run \`codex login\``,
        );
      }
    });

    runtime.onNotification("account/rateLimits/updated", (params) => {
      if (
        !session.runtimeAlive || session.quotaUpdatesSuppressed ||
        this.sessions.get(session.zerosSessionId) !== session
      ) return;
      const incoming = (params as { rateLimits?: RateLimitSnapshot } | null)
        ?.rateLimits;
      if (!incoming) return;
      this.quotaSnapshotRevision += 1;
      const merged = mergeCodexRateLimitSnapshot(
        session.latestRateLimits,
        incoming as RateLimitSnapshot & CodexRateLimitSnapshotLike,
      );
      this.latestRateLimitSnapshot = merged;
      session.latestRateLimits = merged;
      this.emitSessionQuota(session, merged);
    });

    runtime.onNotification("account/login/completed", (_params) => {
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[codex-app-server:${session.zerosSessionId.slice(0, 8)}] account.login.completed`,
      );
    });

    this.refreshSessionQuota(session, runtime);
  }

  private emitBackgroundTasks(session: CodexSession): void {
    this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
    const waiting =
      session.backgroundTasks.size > 0 && session.activeTurns.size === 0;
    session.backgroundWaiting = waiting;
    this.ctx.emit.onSessionUpdate(this.agentId, {
      sessionId: session.zerosSessionId,
      update: {
        sessionUpdate: "background_tasks_update",
        tasks: [...session.backgroundTasks.values()],
        waiting,
      },
    });
  }

  private clearBackgroundTaskPoll(session: CodexSession): void {
    if (!session.backgroundPollTimer) return;
    clearTimeout(session.backgroundPollTimer);
    session.backgroundPollTimer = null;
  }

  /** The app-server has no terminal-exit notification. Revalidate only while
   * a row is visible so naturally completed commands disappear without
   * polling ordinary foreground commands or idle sessions. Self-scheduling
   * (instead of setInterval) guarantees a slow list cannot overlap itself. */
  private scheduleBackgroundTaskPoll(session: CodexSession): void {
    if (
      session.backgroundPollTimer ||
      session.backgroundTasks.size === 0 ||
      !session.runtimeAlive ||
      this.sessions.get(session.zerosSessionId) !== session
    ) {
      return;
    }
    session.backgroundPollTimer = setTimeout(() => {
      session.backgroundPollTimer = null;
      void this.refreshBackgroundTasks(session).catch(() => undefined);
    }, BACKGROUND_TERMINAL_POLL_MS);
    session.backgroundPollTimer.unref?.();
  }

  /** A closed/deleted loaded thread cannot retain a running app-server
   * terminal. Remove its private route and visible row immediately; otherwise
   * a later list against the now-unloaded child can fail forever while the
   * last confirmed snapshot keeps a ghost task alive. */
  private forgetBackgroundThread(
    session: CodexSession,
    threadId: string,
  ): void {
    if (!session.backgroundThreadIds.has(threadId)) return;
    session.backgroundRefreshEpoch += 1;
    this.clearBackgroundTaskPoll(session);
    if (threadId === session.threadId) {
      session.backgroundThreadIds = new Set([session.threadId]);
      session.backgroundTasks = new Map();
      session.backgroundTaskTargets = new Map();
      this.emitBackgroundTasks(session);
      return;
    }

    session.backgroundThreadIds.delete(threadId);
    const nextTasks = new Map(session.backgroundTasks);
    const nextTargets = new Map(session.backgroundTaskTargets);
    let changed = false;
    for (const [taskId, target] of session.backgroundTaskTargets) {
      if (target.threadId !== threadId) continue;
      nextTargets.delete(taskId);
      changed = nextTasks.delete(taskId) || changed;
    }
    session.backgroundTaskTargets = nextTargets;
    if (!changed) {
      this.scheduleBackgroundTaskPoll(session);
      return;
    }
    session.backgroundTasks = nextTasks;
    this.emitBackgroundTasks(session);
    this.scheduleBackgroundTaskPoll(session);
  }

  /** Revalidate every known exact-thread list as one replace snapshot. A
   * partial failure retains the last confirmed whole-session snapshot; a
   * monotonic epoch prevents an older list from resurrecting a task after its
   * terminate acknowledgement. */
  private async refreshBackgroundTasks(
    session: CodexSession,
    discoverLoadedDescendants = false,
  ): Promise<void> {
    if (
      !session.runtimeAlive ||
      this.sessions.get(session.zerosSessionId) !== session
    ) {
      return;
    }
    this.clearBackgroundTaskPoll(session);
    const epoch = ++session.backgroundRefreshEpoch;
    const runtime = session.runtime;
    try {
      if (discoverLoadedDescendants) {
        const descendants = await collectLoadedDescendantThreadIds(
          (method, params, requestOpts) =>
            runtime.request(method, params, requestOpts),
          session.threadId,
        );
        if (
          !session.runtimeAlive ||
          this.sessions.get(session.zerosSessionId) !== session
        ) {
          return;
        }
        for (const threadId of descendants) {
          if (
            session.backgroundThreadIds.size >= MAX_CODEX_BACKGROUND_THREADS
          ) {
            break;
          }
          session.backgroundThreadIds.add(threadId);
        }
        // A lifecycle invalidation can race discovery after the newer refresh
        // already captured its thread-id set. Preserve the discovered owners
        // and run one non-discovery revalidation so the child cannot stay
        // invisible until another turn happens to settle.
        if (epoch !== session.backgroundRefreshEpoch) {
          void this.refreshBackgroundTasks(session);
          return;
        }
      }

      const threadIds = [...session.backgroundThreadIds].slice(
        0,
        MAX_CODEX_BACKGROUND_THREADS,
      );
      const nextTasks = new Map<string, BackgroundTask>();
      const nextTargets = new Map<
        string,
        { threadId: string; processId: string }
      >();
      const now = Date.now();
      // A resumed multi-agent tree can contain up to the explicit 100-thread
      // bound. Keep local JSON-RPC fan-out bounded instead of dumping every
      // list request into one app-server event-loop turn. Stop walking once the
      // whole-session row budget is full: the per-thread collector is also
      // capped, so intermediate memory is bounded by one eight-thread batch.
      for (
        let index = 0;
        index < threadIds.length;
        index += BACKGROUND_LIST_CONCURRENCY
      ) {
        const batch = threadIds.slice(
          index,
          index + BACKGROUND_LIST_CONCURRENCY,
        );
        const snapshots = await Promise.all(
          batch.map(async (threadId) => ({
            threadId,
            terminals: await collectBackgroundTerminals(
              (method, params, requestOpts) =>
                runtime.request(method, params, requestOpts),
              threadId,
            ),
          })),
        );
        if (epoch !== session.backgroundRefreshEpoch) return;
        for (const { threadId, terminals } of snapshots) {
          const reconciled = reconcileBackgroundTerminals(
            session.backgroundTasks,
            terminals,
            now,
            (terminal) =>
              codexBackgroundTaskId(
                session.zerosSessionId,
                threadId,
                terminal.processId,
              ),
          );
          for (const [taskId, task] of reconciled.active) {
            if (nextTasks.size >= MAX_CODEX_BACKGROUND_TERMINALS) break;
            nextTasks.set(taskId, task);
          }
          for (const terminal of terminals) {
            if (!terminal.processId) continue;
            const taskId = codexBackgroundTaskId(
              session.zerosSessionId,
              threadId,
              terminal.processId,
            );
            if (!nextTasks.has(taskId)) continue;
            nextTargets.set(taskId, {
              threadId,
              processId: terminal.processId,
            });
            session.commandOutputTails.route(taskId, threadId, terminal.itemId);
          }
          if (nextTasks.size >= MAX_CODEX_BACKGROUND_TERMINALS) break;
        }
        if (nextTasks.size >= MAX_CODEX_BACKGROUND_TERMINALS) break;
      }
      if (
        epoch !== session.backgroundRefreshEpoch ||
        !session.runtimeAlive ||
        this.sessions.get(session.zerosSessionId) !== session
      ) {
        return;
      }

      const waiting = nextTasks.size > 0 && session.activeTurns.size === 0;
      const unchanged =
        waiting === session.backgroundWaiting &&
        nextTasks.size === session.backgroundTasks.size &&
        [...nextTasks].every(
          ([taskId, task]) => session.backgroundTasks.get(taskId) === task,
        );
      session.backgroundTasks = nextTasks;
      session.backgroundTaskTargets = nextTargets;
      if (!unchanged) this.emitBackgroundTasks(session);
      this.scheduleBackgroundTaskPoll(session);
    } catch (error) {
      // Listing is keyed server state. A failed revalidation keeps the last
      // exact-session snapshot instead of blanking the card or guessing that
      // every process exited.
      if (epoch !== session.backgroundRefreshEpoch) return;
      console.warn(
        `[codex-app-server:${session.zerosSessionId.slice(0, 8)}] background terminal refresh failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      this.scheduleBackgroundTaskPoll(session);
    }
  }

  /** Stop ends only Codex's turn, and its running command goes on. On a remote host nobody could see or stop it, so the
   * commands that turn started end with it. What an earlier turn left running goes on. */
  private async endCommands(session: CodexSession, threadId: string, started: ReadonlySet<string>): Promise<void> {
    const { runtime } = session;
    try {
      for (const { itemId, processId } of await collectBackgroundTerminals((method, params, options) => runtime.request(method, params, options), threadId))
        if (started.has(itemId)) await runtime.request("thread/backgroundTerminals/terminate", { threadId, processId }, { timeoutMs: 5_000 });
    } catch {
      // Without Codex's answer the session ends, and its commands with it. The chat's next message resumes it.
      await runtime.dispose().catch(() => undefined);
    }
    void this.refreshBackgroundTasks(session);
  }

  private invalidateIdleCheck(sessionId: string, runtime: CodexAppServerHandle): void {
    const session = this.sessions.get(sessionId);
    if (session?.runtime !== runtime || session.idleStop) return;
    session.networkCheck?.abort();
    this.ctx.localRuntimeClocks?.changed(sessionId);
  }

  /** Maintain `session.activeTurns` (threadId → in-flight turnId) from the
   *  child's turn/item notifications. One app-server child per session, so
   *  every notification on this runtime belongs to this session — including
   *  turns on collab SUBAGENT threads, which cancel()'s sweep must interrupt
   *  alongside the parent's. item/started is tracked too (it carries
   *  {threadId, turnId}) as a belt-and-braces for any subagent turn whose
   *  turn/started we didn't see — subagent items demonstrably stream (they
   *  render in the timeline), so this path always has the live pairs. A
   *  terminal subAgentActivity marker is lifecycle output, not evidence that
   *  its attributed parent turn is still live, so it may only confirm an
   *  already-tracked pair. */
  private wireTurnTracking(
    session: CodexSession,
    runtime: CodexAppServerHandle,
  ): void {
    for (const method of ["thread/status/changed", "thread/queue/changed", "thread/goal/updated", "thread/goal/cleared",
      "turn/started", "turn/completed", "item/started", "item/completed"]) {
      runtime.onNotification(method, () => this.invalidateIdleCheck(session.zerosSessionId, runtime));
    }
    if (session.steerReceipts) {
      for (const method of ["item/started", "item/completed"]) runtime.onNotification(method, params => {
        const p = params as Pick<ItemStartedNotification, "threadId" | "turnId" | "item">;
        if (p?.threadId === session.threadId) session.steerReceipts?.observe(p.turnId, p.item);
      });
    }
    const track = (threadId: unknown, turnId: unknown): void => {
      if (typeof threadId !== "string" || typeof turnId !== "string") return;
      if (
        session.backgroundThreadIds.has(threadId) ||
        session.backgroundThreadIds.size < MAX_CODEX_BACKGROUND_THREADS
      ) {
        session.backgroundThreadIds.add(threadId);
      }
      if (threadId !== session.threadId) session.sawCollabTurns = true;
      else {
        session.recorded = true;
        session.restoringIdleTurn = false;
      }
      const known = session.activeTurns.get(threadId) === turnId;
      if (!known) {
        session.activeTurns.set(threadId, turnId);
        if (typeof session.activeTurnSettings?.approvalPolicy === "object") session.granularThreads.add(threadId);
        else session.granularThreads.delete(threadId);
      }
      if (!known && session.backgroundWaiting) {
        this.emitBackgroundTasks(session);
      }
      if (known) return;
      // Interrupt a NEW turn on sight in two windows:
      //   - cancelRequested: Stop was clicked and this turn wasn't in the
      //     sweep — either the parent turn was still being born (cancel
      //     raced the turn/start ack, so cancel() had no turnId to target)
      //     or codex scheduled a subagent turn after the sweep.
      //   - postCancelInterruptUntil with no prompt in flight: a child
      //     finishing right around the interrupt re-triggers a FRESH parent
      //     turn (trigger_turn mailbox delivery) after cancelRequested was
      //     already reset. `turnActive` exempts a user's genuinely new
      //     prompt inside the window.
      const orphanAfterCancel =
        !session.turnActive && Date.now() < session.postCancelInterruptUntil;
      if (session.cancelRequested || orphanAfterCancel) {
        void this.interrupt(session, threadId, turnId);
        return;
      }
      const own = threadId === session.threadId && session.turnActive ? session.activeTurnSettings : undefined;
      if (session.reviewers.size > 1 && (!own || own.reviewer !== reviewerFor(session, own.model).approvalsReviewer))
        void this.syncReviewer(session, [[threadId, turnId]]);
    };
    runtime.onNotification("turn/started", (params) => {
      const p = params as { threadId?: string; turn?: { id?: string } };
      track(p?.threadId, p?.turn?.id);
    });
    runtime.onNotification("item/started", (params) => {
      const p = params as {
        threadId?: string;
        turnId?: string;
        item?: { type?: string; kind?: string; id?: string };
      };
      if (this.ctx.hostSandboxDenied && p?.threadId && p.turnId && p.item?.type === "commandExecution" && p.item.id) {
        const known = session.turnCommands.get(p.threadId);
        if (known?.turnId === p.turnId) known.items.add(p.item.id);
        else session.turnCommands.set(p.threadId, { turnId: p.turnId, items: new Set([p.item.id]) });
      }
      // Codex 0.153.4 emits a subAgentActivity:completed start/completion
      // pair on the ORIGINAL parent turn after that turn's turn/completed.
      // Its queued child result uses trigger_turn=false, so no later parent
      // turn/completed is guaranteed to evict a re-created entry. Keep the
      // row flowing through the translator, but do not let this terminal
      // lifecycle marker create or replace liveness. If the same pair is
      // genuinely still tracked, track() remains a harmless confirmation.
      if (
        p?.item?.type === "subAgentActivity" &&
        p.item.kind === "completed" &&
        session.activeTurns.get(p.threadId ?? "") !== p.turnId
      ) {
        return;
      }
      track(p?.threadId, p?.turnId);
    });
    runtime.onNotification("turn/completed", (params) => {
      const p = params as { threadId?: string; turn?: { id?: string; status?: string; items?: unknown } };
      if (typeof p?.threadId === "string") {
        if (p.threadId === session.threadId && p.turn?.id) {
          session.steerReceipts?.complete(p.turn.id, p.turn.items);
          const { id, status } = p.turn;
          // The prompt stays active while children drain. A tracked mailbox
          // turn can supersede the saved parent during that wait, but cannot
          // replace the original turn's Stop receipt.
          const settings = session.activeTurnSettings;
          if (session.idleTurn) {
            if (session.activeTurns.get(p.threadId) === id)
              session.idleTurn = status === "completed" ? { id, status } : undefined;
          } else if (!session.turnActive && status === "completed" && session.activeTurns.get(p.threadId) === id) {
            // A manual compact can supersede the load lookup without a prompt.
            session.idleTurn = { id, status };
            this.armIdle(session);
          } else if (session.turnActive && settings && (!settings.turnId || settings.turnId === id)) {
            settings.terminal = status === "interrupted" || status === "completed" ? { id, status } : undefined;
          }
        }
        const commands = session.turnCommands.get(p.threadId);
        if (commands && commands.turnId === p.turn?.id) {
          session.turnCommands.delete(p.threadId);
          if (p.turn.status === "interrupted") void this.endCommands(session, p.threadId, commands.items);
        }
        if (p.turn?.id && session.activeTurns.get(p.threadId) === p.turn.id) {
          session.activeTurns.delete(p.threadId);
          session.granularThreads.delete(p.threadId);
        }
        if (p.threadId === session.threadId && p.turn?.id === session.activeTurnId)
          session.activeTurnId = null;
        void this.refreshBackgroundTasks(session);
      }
    });
  }

  /** Cache each fileChange item's file paths by itemId as it streams, so a
   *  later fileChange APPROVAL — whose params carry only the itemId, never
   *  the changes[] — can show which / how many files the patch touches. A
   *  single Codex patch can span several files in one gate; item/started
   *  fires before the approval, so the list is present by approval time. */
  private wireFileChangeCapture(
    session: CodexSession,
    runtime: CodexAppServerHandle,
  ): void {
    const capture = (params: unknown): void => {
      const item = (params as { item?: { type?: string; id?: string } })?.item;
      if (!item || item.type !== "fileChange" || typeof item.id !== "string") {
        return;
      }
      const paths = fileChangePaths(item);
      // Only overwrite when we actually parsed paths — a later empty update
      // must not erase a good list captured on item/started.
      if (paths.length > 0) session.fileEditPathsByItemId.set(item.id, paths);
    };
    runtime.onNotification("item/started", capture);
    runtime.onNotification("item/completed", capture);
  }

  /** Codex sent an approval request — record it, map params, emit to
   *  the gateway. The decision flows back via respondToPermission. */
  private handleApprovalRequest(
    session: CodexSession,
    request: CodexApprovalRequest,
  ): void {
    session.translator.disallowTurnRetry();
    if (usesGranularPolicy(session, request.params.threadId)) {
      session.runtime.respondToPermission(request.permissionId, defaultMethodResponse(request.method, "decline"));
      return;
    }
    if (request.method === "item/commandExecution/requestApproval" && startsHidden(session, request.params.cwd)) {
      session.runtime.respondToPermission(request.permissionId, { decision: "decline" });
      return;
    }
    session.pendingApprovals.set(request.permissionId, {
      runtime: session.runtime,
      method: request.method,
      params: request.params,
    });
    const mapped = mapApprovalToCanonical(session, request);
    const ask = (canonical: RequestPermissionRequest) => this.ctx.emit.onPermissionRequest(this.agentId, request.permissionId, canonical);
    if (!this.ctx.onHost) return ask(mapped);
    if (request.method !== "item/commandExecution/requestApproval" || request.params.kind === "writeStdin") return ask({ ...mapped, host: codexHostFacts(request) });
    const { itemId, threadId } = request.params as { itemId?: unknown; threadId?: unknown };
    void codexCommandLeaves(() => this.recordOf(session, String(threadId)), String(itemId)).then(leaves => {
      // Answered or taken back meanwhile.
      if (session.pendingApprovals.has(request.permissionId)) ask({ ...mapped, ...codexCommandFacts(request, leaves, mapped.contextItems) });
    }).catch(() => {
      // Nobody can answer a card that couldn't be shown, such as on a full disk, so the command doesn't run.
      if (session.pendingApprovals.delete(request.permissionId)) session.runtime.respondToPermission(request.permissionId, { decision: "decline" });
    });
  }

  /** Codex's own file of one conversation, a subagent's included. */
  private async recordOf(session: CodexSession, threadId: string): Promise<string | null> {
    const read = await session.runtime.request<{ thread?: { path?: string | null } }>("thread/read", { threadId, includeTurns: false }, { timeoutMs: 1_000 });
    return read.thread?.path ?? null;
  }

  /** An approval settled inside the runtime WITHOUT a respondToPermission (its
   *  response timeout, or dispose's cancel-all sweep, auto-cancelled the codex
   *  side). Twin of handleUserInputSettled: evict the pending entry and emit the
   *  settled echo so the renderer drops the parked card and the engine stops
   *  replaying it to a reloaded renderer as a gate whose resolver is already
   *  gone. No response argument — the codex side is already answered. */
  private handleApprovalSettled(
    session: CodexSession | undefined,
    permissionId: string,
  ): void {
    if (!session) return;
    this.settlePendingApproval(session, permissionId);
  }

  /** Settle one adapter-owned approval exactly once. When `response` is
   *  present, this path also resolves the live app-server JSON-RPC request;
   *  runtime-owned settlement callbacks omit it because that resolver is
   *  already gone. Deleting before either side effect makes re-entrant or
   *  duplicate lifecycle notifications harmless. */
  private settlePendingApproval(
    session: CodexSession,
    permissionId: string,
    response?: RequestPermissionResponse,
  ): boolean {
    const pending = session.pendingApprovals.get(permissionId);
    if (!pending || !session.pendingApprovals.delete(permissionId)) return false;
    this.ctx.localRuntimeClocks?.changed(session.zerosSessionId);
    try {
      if (response) {
        const codexResponse = mapResponseToCodexDecision(pending, response);
        pending.runtime.respondToPermission(permissionId, codexResponse);
      }
    } finally {
      try {
        this.ctx.emit.onPermissionSettled?.(
          this.agentId,
          permissionId,
          session.zerosSessionId,
        );
      } catch (err) {
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[zeros] permission settle emit failed for ${permissionId}: ${String(err)}`,
        );
      }
    }
    return true;
  }

  /** Drain a stable snapshot because responding can synchronously advance the
   *  Codex turn and mutate the pending map. */
  private drainPendingApprovals(
    session: CodexSession,
    resolveRuntime: boolean,
  ): void {
    for (const permissionId of [...session.pendingApprovals.keys()]) {
      try {
        this.settlePendingApproval(
          session,
          permissionId,
          resolveRuntime ? CANCELLED_PERMISSION_RESPONSE : undefined,
        );
      } catch (err) {
        // One malformed resolver must not keep the rest of the queue alive.
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[zeros] permission drain failed for ${permissionId}: ${String(err)}`,
        );
      }
    }
  }

  /** Drain a stable snapshot because answering one parked request can advance
   * the Codex turn and synchronously settle another. Stop, turn completion,
   * and disposal all use the method-specific safe dismissal response. */
  private drainPendingQuestions(
    session: CodexSession,
    resolveRuntime: boolean,
    includeAsync = true,
    stopped = false,
  ): void {
    const outcome: QuestionResponse["outcome"] = { outcome: "dismissed", ...(stopped && { stopped }) };
    if (includeAsync) {
      for (const request of session.pendingAsyncQuestions.values()) this.settleQuestionRecord(session, request.questionId, request, outcome);
      session.pendingAsyncQuestions.clear();
    }
    for (const questionId of [...session.pendingQuestions.keys()]) {
      try {
        this.settlePendingQuestion(
          session,
          questionId,
          outcome,
          resolveRuntime ? { outcome } : undefined,
        );
      } catch (err) {
        // One malformed/native-future request must not keep the remainder of
        // the queue alive during a terminal lifecycle transition.
        this.ctx.emit.onAgentStderr(
          this.agentId,
          `[zeros] question drain failed for ${questionId}: ${String(err)}`,
        );
      }
    }
  }

  /** A blocking user-input question (item/tool/requestUserInput). Twin of
   *  handleApprovalRequest — the answer flows back via respondToQuestion. */
  private handleUserInputRequest(
    session: CodexSession,
    request: CodexUserInputRequest,
  ): void {
    session?.translator.disallowTurnRetry();
    if (
      request.method === "mcpServer/elicitation/request" &&
      request.params.mode === "openai/userVerification"
    ) {
      // Native verification requires a signed challenge, not a form answer or
      // approval. Do not park an unanswerable card or persist its private input.
      try {
        if (
          session?.runtimeAlive &&
          !session.cancelRequested &&
          this.sessions.get(session.zerosSessionId) === session
        ) {
          session.notifications
            .forThread(
              typeof request.params.threadId === "string"
                ? request.params.threadId
                : session.threadId,
            )
            .emitUnsupportedVerification(request.questionId);
        }
      } finally {
        // The runtime atomically retires its resolver and timer. Stop, timeout,
        // disposal, and late UI replies cannot subsequently accept this ask.
        session?.runtime.respondToUserInput(request.questionId, {
          action: "cancel",
          content: null,
          _meta: null,
        });
      }
      return;
    }
    if (request.method === "mcpServer/elicitation/request" && usesGranularPolicy(session, request.params.threadId)) {
      const response = codexFullAccessElicitation(request.params);
      if (response) {
        session.runtime.respondToUserInput(request.questionId, response);
        return;
      }
    }
    const canonical = mapCodexQuestionToCanonical(
      session.zerosSessionId,
      request,
      session.boot.mcpServers ?? this.ctx.mcpServers,
    );
    const translator = session.notifications.forThread(
      typeof request.params.threadId === "string" ? request.params.threadId : session.threadId,
    );
    const toolCallId = request.method === "item/tool/requestUserInput"
      ? translator.emitUserInputToolCall(request.params)
      : translator.emitBlockingQuestionToolCall(
        canonical.toolCallId,
        "MCP input requested",
        mcpElicitationAuditInput(request.params as McpElicitationRequestLike),
      );
    // The native id can repeat in another thread. Address this exact durable
    // row in the renderer as well as in the engine's settlement receipt.
    if (toolCallId) canonical.toolCallId = toolCallId;
    session.pendingQuestions.set(request.questionId, {
      runtime: session.runtime,
      request: canonical,
      native: request,
      toolCallId,
    });
    this.ctx.emit.onQuestionRequest(
      this.agentId,
      request.questionId,
      canonical,
    );
  }

  /** A user-input question settled inside the runtime WITHOUT a
   *  respondToQuestion (the response timeout answered codex empty). Evict the
   *  pending entry and tell the renderer to drop the parked card. */
  private handleUserInputSettled(
    session: CodexSession,
    questionId: string,
    timedOut?: true,
  ): void {
    this.settlePendingQuestion(session, questionId, { outcome: "dismissed", ...(timedOut && { timedOut }) });
  }

  /** Post-settle bookkeeping shared by every settle path (answer, vendor-id
   *  fallback answer, timeout): stamp the engine transcript AND emit the
   *  settled echo. The echo is the renderer's DELIVERY RECEIPT — omitting it
   *  on the answer path makes the answer-ack watchdog cancel healthy Codex
   *  turns 10 seconds after every answer. */
  private settleQuestionRecord(
    session: CodexSession,
    questionId: string,
    request: QuestionRequest,
    outcome: QuestionResponse["outcome"],
    toolCallId?: string,
  ): void {
    this.stampQuestionRecord(session, request, outcome, toolCallId);
    try {
      this.ctx.emit.onQuestionSettled?.(
        this.agentId,
        questionId,
        session.zerosSessionId,
        outcome,
      );
    } catch (err) {
      this.ctx.emit.onAgentStderr(
        this.agentId,
        `[zeros] question settle emit failed for ${questionId}: ${String(err)}`,
      );
    }
  }

  /** Durable resolution record: stamp the ENGINE-persisted transcript by
   *  emitting a synthetic tool_call_update carrying the question's outcome
   *  (rawOutput.zerosQuestion). The renderer's optimistic stamp lives only
   *  in memory and is wiped by the next engine-window reconcile / reload;
   *  this makes ANSWERED / SKIPPED authoritative everywhere. Addressed by
   *  the translator's MINTED id (tool_call_update matches on toolCallId);
   *  best-effort — a question whose tool item never streamed has no row to
   *  stamp. */
  private stampQuestionRecord(
    session: CodexSession,
    request: QuestionRequest,
    outcome: QuestionResponse["outcome"],
    toolCallId?: string,
  ): void {
    try {
      const mintedId = toolCallId ?? (!request.blocking ? request.toolCallId : request.toolCallId
        ? session.translator.toolCallIdFor(request.toolCallId)
        : undefined);
      if (!mintedId) return;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: session.zerosSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: mintedId,
          status: "completed",
          rawOutput: { zerosQuestion: buildQuestionStamp(request, outcome) },
        },
      } as never);
    } catch {
      /* best-effort — the settle itself already succeeded */
    }
  }

  /** One line per slow turn, on the same stderr channel and in the same shape
   *  as the Claude adapter and the Cursor host, so the three providers can be
   *  compared without translating between three formats. No-op once the turn
   *  has reported, and for any turn that started talking promptly. */
  private reportFirstOutput(zerosSessionId: string): void {
    const session = this.sessions.get(zerosSessionId);
    if (!session?.firstToken.awaitingFirstOutput) return;
    const line = session.firstToken.firstOutput({
      cold: !session.sawFirstTurnOutput,
      model:
        session.env?.OPENAI_MODEL?.trim() || session.threadModel || undefined,
    });
    session.sawFirstTurnOutput = true;
    if (line) console.info(line);
  }

  private wireRuntimeToTranslator(
    runtime: CodexAppServerHandle,
    translator: CodexAppServerTranslator,
    owner: { threadId: string; zerosSessionId: string },
  ): CodexThreadNotifications {
    const notifications = new CodexThreadNotifications(owner.threadId, translator);
    const methods = [
      "thread/started",
      "thread/status/changed",
      "thread/tokenUsage/updated",
      "turn/started",
      "turn/completed",
      "turn/diff/updated",
      "turn/plan/updated",
      "item/started",
      "item/completed",
      "item/agentMessage/delta",
      "item/reasoning/textDelta",
      "item/reasoning/summaryTextDelta",
      "item/reasoning/summaryPartAdded",
      "item/plan/delta",
      "item/commandExecution/outputDelta",
      "item/commandExecution/terminalInteraction",
      "item/fileChange/outputDelta",
      "item/fileChange/patchUpdated",
      "externalAgentConfig/import/progress",
      "externalAgentConfig/import/completed",
      "process/outputDelta",
      "command/exec/outputDelta",
      "error",
      "warning",
      "deprecationNotice",
      "configWarning",
      "guardianWarning",
      "account/updated",
      "account/rateLimits/updated",
      "account/login/completed",
    ];
    // First model output of the turn. `turn/started` and the thread-status
    // frames acknowledge within milliseconds of `turn/start` even when the
    // model takes seconds to say anything, so the measurement keys on the
    // notifications that carry actual model output: a reasoning or message
    // delta, or the first item (a tool call) starting.
    const FIRST_OUTPUT_METHODS = new Set([
      "item/started",
      "item/agentMessage/delta",
      "item/reasoning/textDelta",
      "item/reasoning/summaryTextDelta",
    ]);
    for (const m of methods) {
      runtime.onNotification(m, (params) => {
        const session = this.sessions.get(owner.zerosSessionId);
        if (session?.runtime !== runtime || session.idleStop) return;
        if (FIRST_OUTPUT_METHODS.has(m) && (params as { threadId?: string }).threadId === owner.threadId) {
          this.reportFirstOutput(owner.zerosSessionId);
        }
        if (m === "item/commandExecution/outputDelta") {
          this.recordCommandOutput(runtime, notifications, owner.zerosSessionId, params);
        }
        notifications.handle(m, params);
      });
    }
    for (const method of [
      "item/mcpToolCall/progress",
      "hook/started",
      "hook/completed",
      "model/rerouted",
      "model/verification",
      "model/safetyBuffering/updated",
      "autoApprovalReview/strictReviewRequired",
    ] as const) {
      runtime.onNotification(method, (params) => {
        if (!notifications.hasThread((params as { threadId?: unknown }).threadId)) return;
        notifications.handle(method, params);
      });
    }
    for (const method of [
      "mcpServer/oauthLogin/completed",
      "mcpServer/startupStatus/updated",
    ] as const) {
      runtime.onNotification(method, (params) => {
        if (method === "mcpServer/oauthLogin/completed") this.invalidateIdleCheck(owner.zerosSessionId, runtime);
        const threadId = (params as { threadId?: unknown }).threadId;
        if (
          threadId !== null &&
          threadId !== undefined &&
          threadId !== owner.threadId
        ) {
          return;
        }
        translator.handle(method, params);
      });
    }
    // Codex may autonomously raise the thread to native `ultra`. Keep the ONE
    // existing composer effort picker truthful by persisting that provider
    // state into the exact parent chat. Child/collaboration thread settings
    // are intentionally ignored — they do not own the composer's setting.
    runtime.onNotification("thread/settings/updated", (params) => {
      const effort = codexEffortFromThreadSettings(params, owner.threadId);
      if (!effort) return;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: owner.zerosSessionId,
        update: { sessionUpdate: "current_effort_update", effort },
      });
    });
    runtime.onNotification("thread/goal/updated", (rawParams) => {
      const params = rawParams as {
        threadId: string;
        goal: ThreadGoal;
      };
      if (params.threadId !== owner.threadId) return;
      const session = this.sessions.get(owner.zerosSessionId);
      if (!session || session.runtime !== runtime || session.idleStop) return;
      session.goalSnapshotEpoch += 1;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: owner.zerosSessionId,
        update: {
          sessionUpdate: "goal_update",
          goal: canonicalGoal(params.goal),
        },
      });
    });
    runtime.onNotification("thread/goal/cleared", (rawParams) => {
      const params = rawParams as { threadId: string };
      if (params.threadId !== owner.threadId) return;
      const session = this.sessions.get(owner.zerosSessionId);
      if (!session || session.runtime !== runtime || session.idleStop) return;
      session.goalSnapshotEpoch += 1;
      this.ctx.emit.onSessionUpdate(this.agentId, {
        sessionId: owner.zerosSessionId,
        update: { sessionUpdate: "goal_update", goal: null },
      });
    });
    for (const method of [
      "thread/environment/connected",
      "thread/environment/disconnected",
    ] as const) {
      runtime.onNotification(method, (params) => {
        if ((params as { threadId?: unknown }).threadId !== owner.threadId) {
          return;
        }
        translator.handle(method, params);
      });
    }
    runtime.onNotification("item/autoApprovalReview/started", (rawParams) => {
      const params = rawParams as ItemGuardianApprovalReviewStartedNotification;
      const session = this.sessions.get(owner.zerosSessionId), { action } = params;
      // The checker's yes wouldn't pass through Zeros, and only the end of the turn takes its question back.
      if (session?.runtime === runtime && (action?.type === "command" || action?.type === "execve") && startsHidden(session, action.cwd)) {
        void this.interrupt(session, params.threadId, params.turnId);
        translator.stoppedForFolder(params.threadId !== owner.threadId);
      }
      if (params.threadId !== owner.threadId) return;
      translator.handle("item/autoApprovalReview/started", params);
    });
    runtime.onNotification("item/autoApprovalReview/completed", (rawParams) => {
      const params =
        rawParams as ItemGuardianApprovalReviewCompletedNotification;
      const session = this.sessions.get(owner.zerosSessionId);
      if (session?.runtime === runtime && codexCheckFailed(params.review)) this.onCheckFailed(session);
      if (params.threadId !== owner.threadId) return;
      let retryId: string | undefined;
      if (
        session &&
        params.review.status === "denied" &&
        params.decisionSource === "agent"
      ) {
        retryId = session.guardianRetryByReviewId.get(params.reviewId);
        if (retryId && !session.guardianDeniedActions.has(retryId)) {
          session.guardianRetryByReviewId.delete(params.reviewId);
          retryId = undefined;
        }
        retryId ??= randomUUID();
        // Replayed completed notifications update the existing engine-only
        // authority in place. Only a genuinely new authority consumes cache
        // capacity; otherwise a provider replay at the bound could revoke an
        // unrelated, still-valid renderer affordance.
        if (!session.guardianDeniedActions.has(retryId)) {
          while (
            session.guardianDeniedActions.size >= MAX_GUARDIAN_DENIED_ACTIONS
          ) {
            const oldest = session.guardianDeniedActions.keys().next().value;
            if (typeof oldest !== "string") break;
            const evicted = session.guardianDeniedActions.get(oldest);
            session.translator.revokeSafetyReviewRetry(oldest);
            session.guardianDeniedActions.delete(oldest);
            if (evicted) {
              session.guardianRetryByReviewId.delete(evicted.reviewId);
            }
          }
        }
        session.guardianDeniedActions.set(retryId, params);
        session.guardianRetryByReviewId.set(params.reviewId, retryId);
      }
      translator.handle("item/autoApprovalReview/completed", {
        ...params,
        ...(retryId ? { zerosRetryId: retryId } : {}),
      });
    });
    return notifications;
  }

  /** Materialise base64 image blocks to per-session tempfiles and
   *  build the codex `UserInput` array. We don't unlink the temp files
   *  immediately because codex may still be reading them when this
   *  resolves (rare back-to-back prompts). The session dir is removed
   *  in dispose. */
  private async buildUserInput(
    session: CodexSession,
    blocks: ContentBlock[],
  ): Promise<CodexUserInput[]> {
    const out: CodexUserInput[] = [];
    let imagesDir: string | null = null;
    let imageIndex = 0;

    for (const b of blocks) {
      const block = b as unknown as {
        type?: string;
        text?: string;
        data?: string;
        mimeType?: string;
        uri?: string;
      };

      if (block.type === "text" && typeof block.text === "string") {
        out.push({ type: "text", text: block.text, text_elements: [] });
        continue;
      }

      if (block.type === "resource_link" && typeof block.uri === "string") {
        out.push({
          type: "text",
          text: `@${block.uri.replace(/^file:\/\//, "")}`,
          text_elements: [],
        });
        continue;
      }

      if (block.type === "image" && typeof block.data === "string") {
        if (!imagesDir) {
          const { env } = await ensureSessionDir(session.zerosSessionId);
          imagesDir = path.join(env, "codex", "images");
          await fsp.mkdir(imagesDir, { recursive: true });
        }
        // Map mime → extension. Codex's local-image ingestion accepts
        // jpeg/png/webp/gif at minimum; .bin is a graceful fallback so
        // codex returns an explicit reject rather than us silently
        // dropping the block.
        const ext = mimeToExt(block.mimeType);
        const filePath = path.join(
          imagesDir,
          `${Date.now()}-${imageIndex++}.${ext}`,
        );
        try {
          await fsp.writeFile(filePath, Buffer.from(block.data, "base64"));
          out.push({ type: "localImage", path: filePath });
        } catch (err) {
          // Don't fail the whole prompt over one bad image — log and skip.
          console.warn(
            `[codex-app-server] image materialise failed (${filePath}): ${String(err)}`,
          );
        }
        continue;
      }

      // Audio / embedded resource / unknown — drop silently for now.
      // The InitializeResponse capability matrix already advertises
      // image=true / audio=false, so the UI won't have passed audio
      // unless something is misconfigured.
    }

    if (out.length === 0) {
      out.push({ type: "text", text: "", text_elements: [] });
    }
    return out;
  }
}

function canonicalGoal(goal: ThreadGoal): AgentGoal {
  return {
    objective: goal.objective,
    status: goal.status,
    tokenBudget: goal.tokenBudget,
    tokensUsed: goal.tokensUsed,
    timeUsedSeconds: goal.timeUsedSeconds,
    createdAt: goal.createdAt,
    updatedAt: goal.updatedAt,
  };
}

// ── Helpers ──────────────────────────────────────────────────

function buildInitializeResponse(): InitializeResponse {
  return {
    protocolVersion: 1,
    agentInfo: { name: "Codex", version: "app-server" },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: {
        image: true,
        audio: false,
        embeddedContext: false,
      },
      // Mid-turn steering: steer() sends `turn/steer` against the active
      // turn id. Drives the queued-card "Send now" action.
      steering: true,
    },
    authMethods: [
      {
        type: "terminal",
        id: "terminal",
        name: "Sign in via Terminal",
        description: "Open Terminal.app and run `codex login`.",
      },
    ],
    // The chosen model is carried via OPENAI_MODEL (replaces the bundled
    // catalog's modelEnvVars map). `modelsDynamic` makes the gateway re-poll
    // initialize until model/list discovery fills `_meta.models` post-boot.
    _meta: { modelEnvVar: "OPENAI_MODEL", modelsDynamic: true },
  };
}

// Exported for unit tests — see __tests__/app-server-adapter-params.test.ts.
export function buildThreadStartParams(
  cwd: string,
  env: Record<string, string> | undefined,
  modeId: CodexModeId,
  /** Zeros' first-turn instruction body → the thread's developerInstructions
   *  (the native channel — layers on Codex's built-in system prompt; never
   *  baseInstructions, which would REPLACE it). */
  systemInstruction?: string,
  /** Native-MCP disables for this thread (adapters/shared/mcp-passthrough.ts).
   *  Merged UNDER the built-in plugin gates, which own the plugins' keys. */
  nativeMcpConfig?: CodexThreadStartParams["config"],
  requirements?: CodexPolicyRequirements | null,
  /** A remote host's permission profile, which replaces the mode's sandbox (host-sandbox.ts). */
  hostProfile?: string,
): CodexThreadStartParams {
  const model = env?.OPENAI_MODEL;
  const exact = requireExplicitModel(env, "OPENAI_MODEL");
  const reviewer = codexApprovalsReviewer(requirements, model, modeId);
  const { approvalPolicy, sandboxMode } = codexModePolicy(modeId, requirements, reviewer);
  return {
    cwd,
    // Codex refuses a profile together with a sandbox mode.
    ...(hostProfile ? { permissions: hostProfile } : { sandbox: sandboxMode }),
    // App-server applies this only to the Zeros-owned thread. Codex uses
    // Zeros computer use and the Zeros browser like every agent, so its
    // built-in plugins, with their skills and instructions, are off.
    config: {
      ...nativeMcpConfig,
      ...codexBuiltInPluginsThreadConfig(),
    },
    ...(model ? { model } : {}),
    ...(exact !== null ? { allowProviderModelFallback: false } : {}),
    ...(systemInstruction ? { developerInstructions: systemInstruction } : {}),
    approvalPolicy,
    ...reviewer,
  };
}

/** Preserve the exact normal Codex mode on the native Code path. Design-agent
 * isolation is selected before the adapter starts and does not alter Codex's
 * ordinary per-mode sandbox contract for Code sessions. */
export function codexTurnAuthority(
  sandboxPolicy: CodexSandboxPolicy,
  additionalWritableRoots: readonly string[] = [],
): { sandboxPolicy: CodexSandboxPolicy } {
  return {
    sandboxPolicy:
      sandboxPolicy.type === "workspaceWrite" &&
      additionalWritableRoots.length > 0
        ? {
            ...sandboxPolicy,
            writableRoots: [
              ...new Set([
                ...sandboxPolicy.writableRoots,
                ...additionalWritableRoots,
              ]),
            ],
          }
        : sandboxPolicy,
  };
}

type CodexPathApi = Pick<
  typeof path,
  "isAbsolute" | "relative" | "resolve" | "sep"
>;

function parsedAbsoluteDirectories(
  raw: string | undefined,
  pathApi: CodexPathApi,
): string[] {
  if (!raw?.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const roots = new Map<string, string>();
    for (const entry of parsed) {
      if (typeof entry !== "string" || !pathApi.isAbsolute(entry.trim())) {
        continue;
      }
      const root = pathApi.resolve(entry.trim());
      const key = pathApi.sep === "\\" ? root.toLowerCase() : root;
      if (!roots.has(key)) roots.set(key, root);
    }
    return [...roots.values()];
  } catch {
    return [];
  }
}

/** Exact user-authorized `/add-dir` roots for Codex's ordinary per-turn
 * workspace-write sandbox. */
export function codexAdditionalWritableRoots(
  env: Readonly<Record<string, string>> | undefined,
  cwd: string,
  pathApi: CodexPathApi = path,
): string[] {
  const workspace = pathApi.resolve(cwd);
  return parsedAbsoluteDirectories(env?.ZEROS_ADDITIONAL_DIRS, pathApi).filter(
    (root) => root !== workspace,
  );
}

export interface CodexModePolicy {
  approvalPolicy: CodexApprovalPolicy;
  /** Simple kebab-case mode string for `thread/start.sandbox`. The Rust
   *  `SandboxMode` enum is externally-tagged with no payload — must
   *  serialize as a plain string, never a tagged object. */
  sandboxMode: CodexSandboxMode;
  /** Full per-turn policy for `turn/start.sandboxPolicy`. The Rust
   *  `SandboxPolicy` enum is internally-tagged on `type`, with
   *  kebab-case variant names and snake_case field names. */
  sandboxPolicy: CodexSandboxPolicy;
}

/** Resolve Zeros' permissions modes onto the two distinct sandbox
 *  surfaces Codex exposes:
 *    - `thread/start.sandbox` takes a SandboxMode STRING (kebab-case
 *      — `codex-rs/app-server-protocol/v2/shared.rs`).
 *    - `turn/start.sandboxPolicy` takes a SandboxPolicy OBJECT
 *      (internally-tagged, **camelCase** variant + field names —
 *      `codex-rs/app-server-protocol/v2/permissions.rs`).
 *  Both must be derived from the same logical intent so the thread
 *  the user sees in the UI matches what runs on disk.
 *
 *  2026-05-28 (second pass): the original camelCase shape was
 *  correct for SandboxPolicy — an earlier guess re-cast everything
 *  to kebab-case to match the legacy `codex-rs/protocol` SandboxPolicy
 *  enum (different module! also kebab-case, also wrong for v2). The
 *  v2 app-server wraps that core enum with camelCase serde attrs, so
 *  sending kebab-case failed with `turn/start: Invalid request:
 *  unknown variant 'workspace-write', expected one of
 *  'dangerFullAccess', 'readOnly', 'externalSandbox', 'workspaceWrite'`.
 */
export function modePolicyFor(modeId: CodexModeId, requirements?: CodexPolicyRequirements | null): CodexModePolicy {
  return codexModePolicy(modeId, requirements);
}

/** Translate Zeros' ChatEffort wire value (set in
 *  ZEROS_THINKING_EFFORT by `envForChatSettings`) onto the Codex
 *  app-server's `turn/start.effort` enum.
 *
 *  ReasoningEffort is intentionally open in the current generated protocol
 *  (`ReasoningEffort.ts` is just `string`), so a wrong token is NOT a compile
 *  error — it comes back at runtime as `turn/start: Invalid request: unknown
 *  variant`, i.e. every send fails. So each Zeros tier must map onto a token
 *  Codex really has:
 *    • `ultra`  — the native proactive multi-agent tier (`ultracode` → this).
 *    • `max`    — native on current Codex models (including GPT-5.6), and must
 *                 remain distinct from `xhigh` so a provider settings echo
 *                 cannot rewrite the user's Max selection as Extra High.
 *    • `persistent` — the long-running tier only GPT-6.3 Astra advertises.
 *  Unknown / empty values stay unset so Codex picks its own default
 *  (typically "medium"). */
export function mapCodexEffortFromEnv(
  value: string | undefined,
):
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra"
  | "persistent"
  | undefined {
  switch (value?.trim().toLowerCase()) {
    case "minimal":
      return "minimal";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    case "ultracode":
    case "ultra":
      return "ultra";
    case "persistent":
      return "persistent";
    default:
      return undefined;
  }
}

/** Codex protocol token → the already-shipping composer effort vocabulary. */
export function mapCodexAdvertisedEffort(
  value: string | undefined,
): string | undefined {
  switch (value?.trim().toLowerCase()) {
    case "low":
    case "medium":
    case "high":
    case "xhigh":
    case "max":
    case "ultracode":
    case "persistent":
      return value.trim().toLowerCase();
    case "ultra":
      return "ultracode";
    default:
      return undefined;
  }
}

/** Safely read a thread/settings/updated frame and reject child-thread drift. */
export function codexEffortFromThreadSettings(
  params: unknown,
  parentThreadId: string,
): string | null {
  if (!params || typeof params !== "object" || Array.isArray(params))
    return null;
  const frame = params as {
    threadId?: unknown;
    threadSettings?: { effort?: unknown } | null;
  };
  if (frame.threadId !== parentThreadId) return null;
  return typeof frame.threadSettings?.effort === "string"
    ? (mapCodexAdvertisedEffort(frame.threadSettings.effort) ?? null)
    : null;
}

function mapStopReason(
  runtimeStatus: "completed" | "failed" | "cancelled",
  translatorReason:
    | "end_turn"
    | "max_tokens"
    | "max_turn_requests"
    | "refusal"
    | "cancelled",
): StopReason {
  if (runtimeStatus === "cancelled") return "cancelled";
  if (runtimeStatus === "failed") {
    return translatorReason === "end_turn" ? "end_turn" : translatorReason;
  }
  return translatorReason;
}

function mimeToExt(mime: string | undefined): string {
  switch (mime) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    default:
      return "bin";
  }
}

// ── blocking server questions → canonical QuestionRequest ──

/** Route Codex-native questions and MCP elicitation through the same canonical
 * card while retaining their distinct response schemas. */
export function mapCodexQuestionToCanonical(
  sessionId: string,
  request: CodexUserInputRequest,
  /** This chat's registered servers: the asking server's site comes from here. */
  mcpServers?: readonly McpServerRegistration[],
): QuestionRequest {
  if (request.method === "mcpServer/elicitation/request") {
    const params = request.params as McpElicitationRequestLike;
    const nativeRequestId =
      (typeof params.elicitationId === "string" && params.elicitationId) ||
      request.rpcRequestId;
    return buildMcpElicitationQuestion({
      sessionId,
      questionId: request.questionId,
      nativeRequestId,
      toolCallId: `mcp-elicitation:${nativeRequestId}`,
      request: params,
      expiresAt:
        request.expiresAt ?? Date.now() + PERMISSION_RESPONSE_TIMEOUT_MS,
      // Look the name up among the servers Codex was given, under the
      // names it gave them (codexMcpServers), as Codex reports them.
      serverUrl: configuredMcpServerUrl(
        mcpServers ? codexMcpServers(mcpServers).servers : undefined,
        typeof params.serverName === "string" ? params.serverName : undefined,
      ),
    });
  }
  return mapUserInputToQuestion(
    sessionId,
    request.questionId,
    request.rpcRequestId,
    request.params,
    request.expiresAt ?? Date.now() + PERMISSION_RESPONSE_TIMEOUT_MS,
  );
}

/** Canonical response → the originating Codex server-request response. URL
 * elicitations additionally return an out-of-band browser action which the
 * adapter executes only after explicit acceptance. */
export function mapCodexQuestionAnswer(
  native: CodexUserInputRequest,
  request: QuestionRequest,
  response: QuestionResponse,
):
  | McpElicitationAnswer
  | { response: ReturnType<typeof mapNativeQuestionAnswerToCodex> } {
  if (native.method === "mcpServer/elicitation/request") {
    return answerMcpElicitation(
      native.params as McpElicitationRequestLike,
      response,
    );
  }
  return { response: mapNativeQuestionAnswerToCodex(request, response) };
}

const TOOL_APPROVALS: ReadonlySet<CodexApprovalMethod> = new Set(["item/commandExecution/requestApproval", "item/fileChange/requestApproval", "execCommandApproval", "applyPatchApproval"]);

/** Whether a yes to this one command or patch leaves the sandbox as it is. An expansion of an unknown shape doesn't. */
function staysInSandbox({ method, params }: Pick<CodexApprovalRequest, "method" | "params">): boolean {
  if (params.kind === "humanCommand" || !TOOL_APPROVALS.has(method)) return false;
  if (["additionalPermissions", "additional_permissions", "networkApprovalContext", "network_approval_context", "grantRoot", "grant_root", "permissions", "sandboxPolicy", "sandbox_policy"].some(name => params[name] != null)) return false;
  if (["sandboxPermissions", "sandbox_permissions"].some(name => params[name] != null && params[name] !== "use_default")) return false;
  // Codex can offer a command only together with a rule that outlasts it.
  return method !== "item/commandExecution/requestApproval" || !Array.isArray(params.availableDecisions) || params.availableDecisions.includes("accept");
}

/** Codex 0.180.0 names a step out of its sandbox only by its reason, a command's retry after a refusal included. */
export function codexHostFacts(request: Pick<CodexApprovalRequest, "method" | "params">): HostPermissionFacts {
  const { params } = request, { commandActions, availableDecisions } = params;
  const contained = staysInSandbox(request) && params.kind !== "writeStdin" && !params.reason;
  return {
    contained,
    ...(Array.isArray(commandActions) && commandActions.length > 0 && commandActions.every((action: { type?: unknown } | null) => ["read", "listFiles", "search"].includes(String(action?.type))) && { reads: true as const }),
    ...(Array.isArray(availableDecisions) && !availableDecisions.includes("acceptForSession") && { outlastsChat: true as const }),
  };
}

const LEAVES: Record<CodexLeaves, string | null> = {
  no: null, yes: "Runs outside the agent's sandbox.", perhaps: "May run outside the agent's sandbox.", unknown: "Codex didn't say whether this stays in its sandbox.",
};
/** What the person reads about a command, and what the host may take from it. Only one that surely stays inside counts as contained.
 * A reason alone still means that it leaves, as when Codex tries a refused command again without its sandbox. */
export function codexCommandFacts(request: Pick<CodexApprovalRequest, "method" | "params">, leaves: CodexLeaves, items: readonly string[] = []): Pick<RequestPermissionRequest, "host" | "contextItems"> {
  const facts = codexHostFacts(request), says = request.params.reason && leaves !== "yes" ? "perhaps" : leaves;
  const contextItems = [...items, ...(LEAVES[says] ? [LEAVES[says]] : [])];
  return { host: { ...facts, contained: facts.contained === true && leaves === "no" }, ...(contextItems.length > 0 && { contextItems }) };
}

export function mapApprovalToCanonical(session: CodexSession, request: CodexApprovalRequest): RequestPermissionRequest {
  const canonical = mapCodexApprovalToPermission(session, request, { path, newId: randomUUID });
  return canonical.requiresExplicitApproval && request.nativeRequestId ? { ...canonical, nativeRequestId: request.nativeRequestId } : canonical;
}

export function mapResponseToCodexDecision(pending: PendingApproval, response: RequestPermissionResponse): unknown {
  return mapCodexPermissionResponse(pending, response);
}

export { defaultMethodResponse, fileChangePaths };

// ── Failure classification ──────────────────────────────────
//
// The gateway routes on AgentFailure.kind: "auth-required" flips the
// green dot and surfaces the sign-in banner; "session-expired" pins
// the chat composer with a recoverable "start fresh" affordance.
// Wrap initialize / thread errors so codex's app-server failure
// modes land on the same UI surfaces as the legacy adapter's.

// Patterns that indicate codex no longer has the rollout/thread we're
// trying to talk to. Broadened from the original "no rollout found"
// regex because the runtime's wording has
// shifted across versions (e.g. "no longer has a rollout" surfaces
// in 0.131+ vs the older "no rollout found"). The wider net keeps
// the auto-recover-by-falling-back-to-startThread path firing on the
// new wording so the user doesn't see a hard "Session expired" toast.
// IMPORTANT: keep in sync with SESSION_EXPIRED_KEYWORDS in
// shared/session-expiry.ts and SESSION_EXPIRED_RX in
// apps/desktop/src/renderer/platform/bridge/failure.ts — same fixture strings must classify
// identically across engine and renderer.
// Exported for the regex-parity test in __tests__/app-server-adapter-failures.test.ts.
// The `agent … not found` / `no such agent` family is for @cursor/sdk
// (Agent.resume "Agent <uuid> not found"); codex never emits it but the
// three regexes must stay byte-for-byte parity-tested together.
export const STALE_THREAD_RX =
  /\b(?:no\s+rollout\s+(?:found|exists?|available)|no\s+longer\s+has\s+(?:a\s+)?rollout|lost\s+the\s+rollout|rollout\s+not\s+found|thread\s+(?:not\s+found|does\s+not\s+exist)|unknown\s+thread|missing\s+thread|no\s+such\s+thread|thread\/resume\s+failed|resume\s+failed|session\s+(?:not\s+found|does\s+not\s+exist|expired)|chat\s+(?:not\s+found|does\s+not\s+exist)|conversation\s+(?:not\s+found|expired)|no\s+conversation\s+found|agent\s+(?:\S+\s+){0,3}(?:not\s+found|does\s+not\s+exist|no\s+longer\s+exists)|no\s+such\s+agent)\b/i;

/** A session's `codex app-server` connection is gone: the child crashed
 *  (mid-turn or idle), or the session was superseded/disposed out from
 *  under a still-in-flight prompt. We classify all of these as
 *  `transport-closed` — a RECOVERABLE failure — so the renderer's
 *  sendPrompt retry rebuilds the session (reboots the child, resumes the
 *  thread) and re-sends automatically, instead of stranding the user on a
 *  hard error they must manually re-send. The "reconnecting" wording is
 *  deliberate: even if the structured `failure` were ever dropped on the
 *  wire (legacy back-compat), the renderer's message-regex fallback
 *  (TRANSPORT_RX) still classifies it as transport-closed. */
export function codexDisconnectedFailure(runtimeCause?: "process-exited", exit?: ProcessExit): AgentFailureError {
  return new AgentFailureError({
    kind: "transport-closed",
    message: "Codex disconnected — reconnecting…",
    stage: "prompt",
    agentId: AGENT_ID,
    ...(runtimeCause ? { runtimeCause } : {}),
    ...(exit ? { exit: { code: exit.code, signal: exit.signal, stderrTail: "" } } : {}),
  });
}

function lastTurnPage(expected: CodexSession["idleTurn"]) {
  return { limit: 1, sortDirection: "desc", itemsView: expected?.status === "interrupted" ? "summary" : "notLoaded" } as const;
}

async function resumeCodexThread(runtime: CodexAppServerHandle, params: ThreadResumeParams) {
  const { threadId } = params;
  try {
    return await runtime.resumeThread(params);
  } catch (error) {
    if (!(error instanceof JsonRpcRequestError) || error.code !== -32600 || error.method !== "thread/resume" ||
        error.message !== `thread/resume: session ${threadId} is archived. Run \`codex unarchive ${threadId}\` to unarchive it first.`) throw error;
  }

  // A failed restore must never enter the missing-rollout fallback and silently
  // replace a known archived conversation with a new one.
  try {
    const { thread } = await runtime.requestTyped<"thread/unarchive", ThreadUnarchiveResponse>("thread/unarchive", { threadId });
    if (thread.id === threadId) {
      const result = await runtime.resumeThread(params);
      if (result.threadId === threadId) return result;
    }
  } catch { /* Keep the original binding available for another attempt. */ }
  throw new AgentFailureError({ kind: "protocol-error", stage: "loadSession", agentId: AGENT_ID,
    message: "Codex could not resume this conversation." });
}

async function withRuntimeDisposeFailure(
  runtime: CodexAppServerHandle,
  original: unknown,
): Promise<unknown> {
  try {
    await runtime.dispose();
    return original;
  } catch (disposeError) {
    return new AggregateError(
      [original, disposeError],
      "Codex startup failed and its process group did not stop cleanly",
    );
  }
}

function classifyBootFailure(
  err: unknown,
  stage: "newSession" | "loadSession" | "forkSession",
): Error {
  return classifyThreadFailure(err, stage);
}

/** Shared by thrown RPC errors and native terminal failures. Already typed
 * failures retain their identity so generated advice is never reclassified. */
export function classifyThreadFailure(
  err: unknown,
  stage: "newSession" | "loadSession" | "forkSession" | "prompt",
  complete: (native: ProviderError) => ProviderError = (native) => native,
): Error {
  if (err instanceof AgentFailureError) return err;
  const classified = providerErrorFailure("codex", complete(normalizeProviderError("codex", err)), stage);
  const exit = err instanceof Error ? (err as { exit?: ProcessExit }).exit : undefined;
  if (exit) classified.failure.exit = { code: exit.code, signal: exit.signal, stderrTail: "" };
  return classified;
}
