import { ArchiveLossSchema } from "@zeros/protocol/remote-archive";
import { LOCAL_QUEUE_CAPABILITY } from "@zeros/protocol/messages";
import { TERMINAL_COMMANDS_CAPABILITY, type TerminalCommandPart } from "@zeros/protocol/terminal-command";
import { localAgentNotice } from "./local-agent-notice";
import type { LocalAgentNotice } from "../../shared/notify-user";
import { LocalRuntimeClocks } from "./agents/local-runtime-idle";
import { pendingLocalNotifications } from "./db/local-orchestration";
import { catalogModelName } from "./host/catalog-models";
import { PERMISSION_RESPONSE_TIMEOUT_MS } from "./agents/adapters/shared/constants";
import { CURSOR_MCP_SERVERS_BLOCKED } from "@zeros/protocol/cursor-mcp-policy";
import { CLAUDE_OUTPUT_STYLE_ENV_VAR, isClaudeOutputStyle } from "@zeros/protocol/claude-output-style";
import { CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR, claudeAutoCompactWindowFromEnv } from "@zeros/protocol/context-usage";
import { McpServerLogs } from "./agents/gateway/server-logs";
import { LaunchedMcpServers } from "./agents/gateway/launched-servers";
import { McpServerRoutes } from "./agents/gateway/server-routes";
import { boundaryProcessLauncher } from "./agents/gateway/process-transport";
import { McpCommandRuns, runMcpCommandOnce, type McpCommandServer } from "./agents/gateway/command-check";
import { repositoryScriptEnv } from "./git/setup-hooks";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { McpVaultConfirmation } from "./agents/gateway/vault-confirmation";
import { McpHostControl } from "./agents/gateway/host-control";
import { isFailedTurnStop, localQuestionAlertAt } from "../../shared/local-agent-alerts";
import { handoverQuestion } from "../../shared/agent-handover";
import { ENGINE_DEBUG_MESSAGE, FAILED_CHECKS_MESSAGE } from "../../shared/failed-checks";
import { withFiles } from "../../shared/remote-attachment-contract";
import { HandoverLine } from "./local-orchestration/handover-line";
import { checkoutOriginRepository, OrganizationMcpRuntime, organizationLocalServers } from "./agents/gateway/organization-runtime";
import { runFile } from "./git/git-exec";
import { McpOAuthCallback } from "./agents/gateway/oauth-callback";
import { onAcpInstall, replayAcpInstalls } from "./agents/adapters/acp/runtime";
import { acpSettingsOwner } from "./agents/acp-settings-owner";
import { ScopedMcpGateways, sameGatewayBackends } from "./agents/gateway/scoped-gateways";
import { mcpGatewayChatView } from "./agents/gateway/chat-tools";
import { commitMcpCredentials, mcpSaveInputSchema, withMcpSettingsLock } from "./settings/mcp-configuration";
import { importMcpServersFromToml } from "./settings/mcp-import";
import { mcpLocalStoreEnabled } from "./settings/mcp-local-store";
import { allowStoredMcpTool, purgeExpiredMcpServers, recordStoredMcpCheck } from "./settings/mcp-local-saves";
import { McpGatewayCallers } from "./agents/gateway/callers";
import { probeMcpServer } from "./agents/gateway/probe";
import { claudeOrganizationStartupCode } from "@zeros/protocol/claude-startup-notice";
import { conversationModePort } from "./design/conversation-mode";
import { resolveDesignCaptureConfig, setDesignCaptureConfig } from "./design/capture-client";
import { stopDesignVerification, revokeDesignVerification } from "./design/verification-service";
import { stopDesignPreparationWorkers } from "./design/preparation-pool";
import { configureDesignStyleBuilds, designBuildsInUse, designStyleInputChanged, presentDesignStyleBuildRoots, stopDesignStyleBuilds } from "./design/style-builds";
import { DesignChangePoller, designSnapshotDirectory } from "./design/change-poller";
import { DesignFrameChanges } from "./design/frame-changes";
import { DesignRecordingAhead, designRecordingAheadDeps } from "./design/recording-ahead";
import { onDesignRecordingTarget } from "./design/recording-batch";
import { localWorktreeNativeWatcher } from "./git/recursive-watch";
import { configureDesignFonts } from "./design/style-fonts";
import { fenceDesignSnapshotReads } from "./design/snapshot-epoch";
import type { DesignCaptureService } from "./design/capture-service";

import { SteeringReceiptCapacityError, SteeringReceipts } from "./agents/steering-receipts";
import { isCuratedModel } from "./agents/adapters/shared/curated-models";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { openBoundedDirectorySync } from "./files/bounded-read-sync";

import { DESIGN_DIRECTORIES_CAPABILITY } from "@zeros/design-runtime/directories";
import { DESIGN_FRAMES_CONFIRM_CAPABILITY } from "@zeros/design-runtime/frame-confirm";
import { DESIGN_CATALOG_READ_CAPABILITY, DESIGN_CATALOG_READ_OPERATION, DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY, DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_FRAMES_CHANGES_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY } from "@zeros/protocol/design-catalog";
import { DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_RECORDINGS_CAPABILITY, DESIGN_RECORDINGS_COLOR_SCHEME_CAPABILITY, DESIGN_RECORDINGS_READ_FAILURES_CAPABILITY, DESIGN_THUMBNAILS_CAPABILITY, DESIGN_THUMBNAILS_PREPARE_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY } from "@zeros/protocol/design-capture";
import { DESIGN_SOURCE_SURFACES_CAPABILITY } from "@zeros/protocol/design-surface";
import { DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY } from "@zeros/protocol/design-catalog";
import { DESIGN_CANVAS_ITEMS_CAPABILITY } from "@zeros/protocol/design-canvas-items";
import { isDesignComponentVariantName } from "@zeros/protocol/design-path";
import { DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY } from "@zeros/protocol/design-relocation";
import {
  personalRepoRoot,
  personalWorkspaceRoot,
} from "./settings/personal-repo";
import type { EngineCache } from "./cache";
import { createProfileServices, watchProfileGit } from "./profile-services";
import type { DesktopAccess, DesktopController } from "./profile-service";
import { replaceAgentControlHost } from "./agent-control/control-service-client";
import { replaceBrowserHost } from "./browser/browser-tool-client";
import { CSSResolver } from "./css-resolver";
import { CSSFileWriter } from "./css-writer";
import type { FileWatcher } from "./watcher";
import { SlowOperationReporter } from "./slow-operation-reporter";
import { BackgroundWork } from "./background-work";
import { EngineActivityHeartbeat } from "./engine-activity-heartbeat";
import {
  repoLocalSettingsPath,
  repoSettingsPath,
  seedUserSettingsFromLegacyRoot,
  userSettingsPath,
} from "./settings/files";
import { startSettingsWatcher, type SettingsWatcher } from "./settings/watch";
import {
  configureWorkspaceSettingsKeyLookup,
  onSettingsCommit,
  type SettingsLayerRef,
} from "./settings/store";
import { importLocalSettingsAtBoot, publishSettingsSnapshot } from "./settings/local-layers";
import { onSettingsNoticesChanged, recordMcpImportNotices } from "./settings/notices";
import { DriveRuntime } from "./drive/runtime";
import { driveFolders } from "./drive/folders";
import { onWorktreeContentChange, type GitWatcher } from "./git/watch";
import { createLocalWatchHost, type WatchHostClient } from "./git/watch-host-client";
import { invalidateWorkspaceChangeProbes } from "./git/workspace-change-probe";
import { fetchCreatedWorkspaceSubmodules } from "./git/submodules";
import { savedTool } from "./transport/local-tool-result";
import { LocalTransport } from "./transport/local";
import type { Transport, TransportClient } from "./transport/types";
import {
  channel,
  engineBasePort,
  ENGINE_PORT_SPAN,
  isDevRuntime,
  schemeForChannel,
} from "./runtime";
import { shouldLogAgentDispatch } from "./agent-dispatch-logging";
import { engineRuntimeDir, zerosDataDir } from "./db/paths";
import {
  buildAccountAuthFromEnv,
  verifyAccountJwt,
  verifyAccountJwtViaJwks,
  remoteMustBindFirst,
  remoteAccountVerdict,
  nextOwnerAccount,
  type AccountAuth,
  type VerifiedClaims,
} from "./auth/verify-jwt";
import { appendSecurityAudit } from "./auth/audit-log";
import type { MessageRouter } from "./transport/router";
import { localScopes, localWriter } from "./workspace/local-chat-binding";
import { LOCAL_MAIN_WORKSPACE_ID, type WorkspaceService } from "./workspace/service";
import {
  designDirectoryEntry,
  isDesignMetadataRepoPath,
} from "./design/metadata";
import { DesignCodeToolAdmissions } from "./design/code-tool-admission";
import { hasDepartedDesignDirectory } from "./design/directory-listing";
import { readAgentControlAvailability } from "@zeros/protocol/agent-control-rollout";
import {
  AgentControlToolAdmissions,
  stripInheritedAgentControlEnv,
} from "./agent-control/admission";
import {
  agentControlFeatureAvailable,
  setAgentControlAvailability,
} from "./agent-control/availability";
import { computerUseRouteForWorkspace } from "./agent-control/computer-use-settings";
import { migrateRetiredAgentControlSettings } from "./settings/agent-control-migration";
import {
  invokeZerosComputerTool,
  invokeZerosDeviceTool,
  releaseZerosComputerUse,
  releaseZerosDeviceUse,
  resolveAgentControlServiceConfig,
} from "./agent-control/control-service-client";
import { deviceToolRouteForWorkspace } from "./agent-control/simulator-settings";
import { composeAgentSessionToolFactories } from "./agents/session-tools";
import { recoverLocalRequestsAtBoot } from "./db/local-orchestration";
import { isPlanReview } from "./local-orchestration/cards";
import {
  LocalOrchestrationAdmissions,
  stripInheritedLocalCliEnv,
} from "./local-orchestration/admission";
import {
  createLocalEnginePorts,
  isLocalOrchestrationReceiver,
  localOwnerClaim,
  type OwnerClaim,
  type LocalEnginePorts,
} from "./local-orchestration/engine-ports";
import type { LocalMessagePresentation } from "./local-orchestration/types";
import { localCliPathDirectory } from "./local-orchestration/launcher";
import { LocalDropbox } from "./local-orchestration/dropbox";
import {
  LocalCapabilityRegistry,
  LocalOrchestrationServer,
} from "./local-orchestration/server";
import { LocalOrchestrationService } from "./local-orchestration/service";
import { deliveredLocalCliSkillFile } from "./agents/zeros-skills";
import {
  acquireZerosBrowserToolSession,
  browserRouteForWorkspace,
  invokeZerosBrowserTool,
  resolveBrowserServiceConfig,
  stopZerosBrowserAction,
} from "./browser/browser-tool-client";
import { CodeReviewAgentTools } from "./agents/code-review-tools";
import { setupPromptNote } from "@zeros/protocol/workspace-read-tools";
import { WorkspaceReadToolAdmissions } from "./agents/workspace-read-tools";
import { readLocalTerminalOutput } from "./pty/agent-output";
import { agentDiff } from "./git/agent-diff";
import { codeReviewAgentActor, codeReviewProfileName } from "./code-review/actors";
import { CODE_REVIEW_DELETE_CAPABILITY, CODE_REVIEW_FILE_EDIT_CAPABILITY, type CodeReviewDeleteCommentResult } from "@zeros/protocol/code-review";
import { CodeReviewError } from "./code-review/errors";
import {
  DESIGN_CANVAS_FILE,
  activeDesignDirectoryNameFor,
  designDirectoryNameFor,
  withDesignDirectoryNameLease,
} from "./design/directory-registry";
import {
  DesignAgentActivity,
  type DesignAgentTarget,
} from "./design/agent-drafts";
import {
  composeDesignAgentDraftPreview,
  composeDesignAgentStylesheetPreview,
  readDesignAgentDraftBase,
} from "./design/agent-draft-preview";
import { withDesignWorkspaceMutation } from "./design/document-write-lock";
import {
  fenceWorkspaceDesignDirectoryIfPresent,
  reconcileDesignDirAfterExternalGit,
} from "./git/design-mode";
import {
  chatMutationTitledWorkspaces,
  dbChangedIncludesOriginator,
  dbChangedKinds,
} from "./workspace/change-events";
import type { PtyService } from "./pty/service";
import { readTerminalHistoryResponse } from "./pty/history-http";
import { disposePtyHost } from "./pty/node-pty-spawn";
import { disposeCursorHost } from "./agents/adapters/cursor-sdk/host/host-client";
import {
  applyLoginShellRefresh,
  beginLoginShellRefresh,
  cancelLoginShellRefresh,
  configureLoginShellPathRunner,
  getLoginShellPath,
  pendingLoginShellRefresh,
} from "./agents/adapters/shared/login-shell-path";
import { CommandTerminals, isSyncedFolder, startsCommands } from "./pty/command-terminals";
import { TerminalRegistry } from "./pty/registry";
import {
  GitError,
  getWorkspaceLifecycleStatus,
  isGitError,
  listRemoteRestrictedWorkspaceIds,
  SetupManager,
  whenSeedingSettled,
  type CreatedWorkspace,
} from "./git";
import { RunManager } from "./run/run-manager";
import { getLocalWorkspaceOwnerForPath, getWorkspaceById, getWorkspaceByPath, listWorkspaces } from "./git/state";
import { stopGitTransfers } from "./git/git-transfer";
import { clearLeftIndexLocks, startIndexRefreshes, stopIndexRefreshes } from "./git/index-refresh";
import { listKnownRepoRoots } from "./db/projects";
import { exclusiveWorkspaceRuns, resolveRunActions } from "./settings/repo-scripts";
import { configureSettingsOwnerLookup, getLocalChatMcpOrganizationId } from "./settings/team-context";
import {
  filterRunActionsForPlatform,
  normalizeRunPlatform,
  runActionOneShot,
  runSessionId,
} from "@zeros/protocol/run-actions";
import { getAuthStatus, setPullRequestReadObserver, setTokenStore } from "./git/github";
import { PullRequestWatch } from "./git/pull-request-watch";
import { pullRequestWatchPorts } from "./git/pull-request-watch-ports";
import { AutoFix } from "./git/auto-fix";
import { autoFixPorts } from "./git/auto-fix-ports";
import { clearDesktopCredentials, seedProviderCredentials } from "./agents/provider-credentials";
import {
  agentGitCredentialsMode,
  closeGitCredentialBroker,
  prepareGitCredentialShellEnvironment,
  setAgentGitCredentials,
  terminalGitCredentialEnvironment,
  withoutAgentGitCredentialBroker,
} from "./git/credential-broker";
import {
  engineGithubTokenStore,
  detachGithubCredential,
  seedGithubCredential,
  seedGithubToken,
  setGithubCredentialChangeNotifier,
  type GithubCredentialChange,
} from "./git/engine-token-store";
import {
  type AgentGateway,
  isProtectedManagedWorkspacePath,
  previewCodeAgentTerritory,
  registeredCodeTerritorySnapshot,
  resolveCodeAgentTerritory,
  type NewAgentSessionOptions,
} from "./agents/gateway";
import { TurnPreambleLatency } from "./agents/turn-preamble-latency";
import { HostExecutionBoundary } from "./agents/containment/host-boundary";
import { RoutingExecutionBoundary } from "./agents/containment/routing-boundary";
import { createRepoTaskBoundaryFactory } from "./agents/containment/repo-task-boundary";
import type { ExecutionBoundary } from "./agents/containment/types";
import { workspacePushEnvironment } from "./git/workspace-push-default";
import { buildPtyEnv } from "./pty/shell-setup";
import { setWorkspaceLinkResolver } from "./env/workspace-identity";
import { resolveMcpServers, resolveMcpServersForRepo, type GatewayBackend } from "./agents/mcp-registry";
import { McpServerStartError } from "./agents/mcp-registration";
import { noteMcpToolFailure } from "./agents/mcp-chat-notices";
import {
  CONFIG_ROOT_ENV_VARS,
  ambientAgentEnv,
  stripEngineAuthorityEnv,
} from "./agents/adapters/shared/config-isolation";
import { isRuntimeInjectionEnvName } from "./settings/env-names";
import { McpGateway } from "./agents/gateway/server";
import {
  createDesignProtocolCapability,
  parseDesignProtocolResourcePath,
} from "./design/protocol-capability";
import { OAuthVault } from "./agents/gateway/oauth-provider";
import {
  engineLocalAuthorityControlLine,
  MCP_VAULT_SEED_TYPE,
  vaultControlLine,
  type VaultSnapshot,
} from "./agents/gateway/vault-persist";
import { canonicalResourceUri } from "./agents/gateway/oauth-url";
import { providerLoginCommand } from "./pty/provider-login";
import { applyUserProviderConfig } from "./settings/provider-env";
import { resolveClaudeBinary } from "./agents/claude-binary";
import { AgentFailureError, type AgentFailureKind, type AgentGatewayOptions, type McpServerRegistration } from "./agents/types";
import { providerBinaryOverrideInfo } from "./agents/provider-binary-override";
import { bundledRuntimeVersion } from "./agents/registry";
import { redactLogSecrets, sanitizeProviderDisplayText } from "@zeros/protocol/scrub";
import { isQuietProviderUpdate, PROVIDER_OUTAGE_CODE, providerBinaryMayExplain } from "@zeros/protocol/provider-notice-policy";
import {
  detectFramework,
  findProjectRoot,
  type Framework,
} from "./framework-detector";
import { ACP_RUNTIME_PREPARE_CAPABILITY, createMessage, type CardAnsweredBy, type EngineMessage } from "./types";
import { scrubError } from "@zeros/protocol/scrub";
import { WORKSPACE_TITLE_CODE_POINTS_FEATURE } from "@zeros/protocol/workspace-display-name";
import { backgroundWritePathsFromShellCommand } from "@zeros/protocol/turn-attribution";
import {
  PROTOCOL_VERSION,
  MIN_SUPPORTED_PROTOCOL,
  isCompatible,
} from "@zeros/protocol/version";
import type {
  SessionNotification,
  RequestPermissionRequest,
  QuestionOutcome,
  QuestionRequest,
  ContentBlock,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
  StopReason,
  TurnUsage,
} from "@zeros/protocol/agent-events";
import {
  applyUpdate,
  type AgentMessage,
  type AgentTextMessage,
} from "@zeros/protocol/agent-messages";
import { LocalSessionUpdateBatcher } from "./agents/local-session-update-batcher";
import { CONVERSATION_REPLAY_CAPABILITY, isConversationReplayPreamble, synthesizeReplayPrompt } from "@zeros/protocol/conversation-replay";
import { acknowledgeConversationContext, getConversationContext } from "./db/conversation-context";
import {
  PTY_AGENT_AUTH_CWD,
  type AgentPromptBubble,
  type PtyExitReason,
  type PtyProcessWorkspace,
  type SteerOutcome,
} from "@zeros/protocol/messages";
import { processWorkspaces } from "./workspace/process-workspaces";
import {
  coerceProviderBinding,
  legacyProviderBinding,
  sameProviderBinding,
  type ProviderBinding,
  type ProviderMetadata,
} from "@zeros/protocol/identities";
import {
  flushStreamingChatMessages,
  queueStreamingChatMessages,
  takenBackSince,
  upsertChatMessagesBulk,
  windowChatMessages,
  isFirstChatPrompt,
  WINDOW_MAX_ROWS,
} from "./db/messages";
import { BootPhaseTimer } from "./boot-phase-timer";
import { startStartupMaintenance } from "./startup-maintenance";
import {
  startTurn as startTurnRow,
  attachTurnSnapshot,
  finishTurn as finishTurnRow,
  updateTurnUsage,
  getTurn as getTurnRow,
  hasOverlappingSiblingTurn,
  turnsWithSnapshotsBeyond,
  clearTurnSnapshots,
  type TurnFile,
} from "./db/turns";
import { cleanTurnRun, observedFiles, savedUntracked, type SkippedFile, type TurnRunInfo } from "@zeros/protocol/turns";
import {
  attachChatProviderIdentityIfUnbound,
  clearChatProviderIdentity,
  getChat,
  getChatLocation,
  resolveWorkspaceIdForFolder,
  updateChatProviderIdentity,
  upsertChat,
} from "./db/chats";
import { deleteChatRowsFor } from "./db/chat-deletion";
import { isChatErased } from "./db/sync";
import {
  authoredPathsFromMessages,
  commitShasFromMessages,
  deleteSnapshotRefs,
  isGitWorkTree,
  repoToplevel,
  snapshotRef,
  snapshotWorkingTree,
  type SnapshotWhich,
  warmSnapshotIndex,
  treesIdentical,
  resolveTurnCommits,
  turnFileDiffs,
} from "./git/turns-git";

/** Per-chat cap on unattributed recovery checkpoints. Authored turn snapshots
 * stay available for the complete Changes history until the chat is deleted. */
const TURN_SNAPSHOT_RETENTION = 100;

interface TurnSnapshotContext {
  sessionId: string;
  chatId: string;
  /** Opening user message id — the turn id + the transcript-truncation key. */
  turnId: string;
  /** Attribution paths resolve from the agent cwd, which may be below the Git root. */
  folder: string;
  /** Git operations and turn file paths use this root, stored in the turn row's `folder` column. */
  root: string;
  workspaceId: string | null;
  /** Earlier messages must not contribute to this turn's file attribution. */
  startIndex: number;
  startedAt: number;
  /** Null for non-Git folders or a skipped snapshot. */
  pre: string | null;
  beforeUntracked: string[];
  skippedFiles: SkippedFile[];
  isGit: boolean;
  backgroundPaths?: Set<string>;
  observeBackgroundChanges?: boolean;
  backgroundSnapshotStartedAt?: number;
  backgroundRefresh?: Promise<void>;
  finishing?: Promise<void>;
}

interface PendingLocalPermission {
  turnId: string | null;
  expiresAt: number;
  agentId: string;
  request: RequestPermissionRequest;
}

/** Local renderer reloads preserve agent work; re-adoption uses this engine-owned record. */
interface ActivePromptContext {
  /** Captured on admission. A later desktop attachment can belong to someone else. */
  noticeSubject?: string | null;
  waitedForSetup?: boolean;
  ownerSettled?: OwnerClaim["settled"];
  sessionId: string;
  agentId: string;
  chatId: string | null;
  turnId: string;
  /** Privacy-safe renderer correlation id for prompt telemetry across reload. */
  promptId: string;
  startedAt: number;
  /** Adapter activity and user gate answers both reset the staleness bound. */
  lastActivityAt: number;
  /** Turn-scoped Stop survives pre-dispatch waits, when session and adapter cancel flags may be cleared. */
  cancelledByUser?: boolean;
  /** Disarm the watchdog before a slow post-snapshot can race it into writing the turn twice. */
  adapterSettled?: boolean;
  /** Keep the exact snapshot: without userMessageId, this context uses `turn-${msg.id}`
   * while beginTurn uses the persisted user-message id; null means no bound chat/folder. */
  turnSnapshot?: TurnSnapshotContext | null;
  /** Only a durable row close suppresses finishTurn; terminal wire publication may precede that write. */
  turnRowSettled?: boolean;
  /** Watchdog publication ends re-adoption/concurrency eligibility and suppresses a second terminal event. */
  terminalPublished?: boolean;
  /** Why the turn failed, for whoever hears that it is over. */
  failureKind?: AgentFailureKind;
  workerFailure?: import("./local-orchestration/failure").WorkerFailure;
  cancelSettleTimer?: ReturnType<typeof setTimeout>;
  settledPlanRequests?: Map<string, PendingLocalPermission>;
  /** Captured at dispatch: a crash retires the execution before its failure is published. */
  providerBinaryPath?: string;
}

/** Accept only catalog-shaped correlation ids. Reject paths, emails, spaces,
 * and free text so a remote client cannot park PII on the active-turn record. */
function durablePromptId(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^[a-z0-9][a-z0-9.:+-]{0,79}$/i.test(trimmed)) return fallback;
  return trimmed;
}

const VERSION = "0.0.5";

/** Once an execution exists, its engine-owned route selects the adapter. The
 * wire's agentId remains for v8 compatibility and diagnostics, but a stale
 * renderer label must not rebind an execution to another provider. */
const EXECUTION_ROUTED_AGENT_MESSAGES = new Set([
  "AGENT_PROMPT",
  "AGENT_CANCEL",
  "AGENT_STOP_BACKGROUND_TASK",
  "AGENT_STEER",
  "AGENT_CLOSE_SESSION",
  "AGENT_SET_MODE",
  "AGENT_SET_MODEL",
  "AGENT_COMPACT",
  "AGENT_UPDATE_CONFIG",
  "AGENT_GOAL_SET",
  "AGENT_GOAL_CLEAR",
  "AGENT_RETRY_SAFETY_REVIEW",
  "AGENT_OPEN_BOUNDARY_PORT",
]);

/** The legacy selector MCP is disabled, so its per-boot CSS index walk would be unused. */
const LEGACY_DESIGN_SELECTOR_INDEX_ENABLED = false;

/** Aggregate slow calls so a request storm cannot become a log storm. */
const SLOW_WORKSPACE_OP_MS = 2_000;
const SLOW_WORKSPACE_REPORT_WINDOW_MS = 10_000;

/** Give boot rehydration and foreground admission priority over this unawaited PATH warmup. */
const BOOT_LOGIN_SHELL_PATH_WARM_DELAY_MS = 20_000;

/** The Local CLI can start these before the registry answers. */
const LOCAL_AGENT_NAMES: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  cursor: "Cursor Agent",
  opencode: "OpenCode",
  antigravity: "Antigravity",
};

/** Renderer-authored Zeros controls with a documented session-scoped meaning.
 * Every other `ZEROS_*` name is engine authority or an implementation detail
 * and therefore remains engine-derived for cloud clients. */
const REMOTE_AGENT_SAFE_ZEROS_ENV = new Set([
  "ZEROS_REQUIRE_EXACT_MODEL",
  "ZEROS_ADDITIONAL_DIRS",
  "ZEROS_CLAUDE_IDLE_TIMEOUT_MINUTES",
  "ZEROS_CLAUDE_AUTO_MEMORY",
  "ZEROS_CLAUDE_IDLE_COMPACTION",
  CLAUDE_OUTPUT_STYLE_ENV_VAR,
  CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR,
  "ZEROS_FAST_MODE",
  "ZEROS_SPEED",
  "ZEROS_MODEL_CONTEXT",
  "ZEROS_PERMISSION_MODE",
  "ZEROS_THINKING_EFFORT",
]);

/** Environment names that the gateway turns into host capabilities before the
 * child is contained. A cloud client may supply ordinary child environment,
 * including API/MCP/application secrets, but these coordinates must come from
 * the cloud worker itself so they cannot widen filesystem, socket, toolchain,
 * or container authority. */
const REMOTE_AGENT_ENGINE_DERIVED_ENV = new Set<string>([
  ...CONFIG_ROOT_ENV_VARS,
  "PATH",
  "PATHEXT",
  "SSH_AUTH_SOCK",
  "GPG_AGENT_INFO",
  "GNUPGHOME",
  "NIX_REMOTE",
  "DOCKER_HOST",
  "DOCKER_CONTEXT",
  "DOCKER_TLS_VERIFY",
  "DOCKER_CERT_PATH",
  "CONTAINER_HOST",
  "CONTAINER_CONNECTION",
  "CONTAINER_SSHKEY",
  "NVM_DIR",
  "VOLTA_HOME",
  "ASDF_DATA_DIR",
  "MISE_DATA_DIR",
  "BUN_INSTALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "PYENV_ROOT",
  "RBENV_ROOT",
  "PNPM_HOME",
  "GOPATH",
]);

const PORTABLE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Canonicalize the one renderer-carried env value that can widen code
 * territory. The injected predicate resolves real paths and fails closed for
 * missing paths/symlink escapes. */
function clampRemoteAdditionalDirectories(
  value: string,
  isWithinAllowed: (candidate: string) => boolean,
): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const clamped = [
    ...new Set(
      parsed.filter(
        (candidate): candidate is string =>
          typeof candidate === "string" && isWithinAllowed(candidate),
      ),
    ),
  ];
  return clamped.length > 0 ? JSON.stringify(clamped) : undefined;
}

/** Operations that can change Design-owner registration. An external/main
 * owner revokes scoped Design tools. Managed operations narrow revocation to
 * the affected workspace whenever possible. */
const DESIGN_OWNER_REGISTRY_CHANGE_OPS = new Set<string>([
  // These keep the physical project registered but can establish or rename
  // the semantic Design roots consumed by scoped tool admission.
  "design.renameDirectory",
  "design.removeDirectory",
  "design.adoptDirectory",
  "gh.publishRepo",
  "git.initInPlace",
  "project.upsert",
  "project.bulkUpsert",
  "project.remove",
  "workspace.create",
  "workspace.createFromBranch",
  "workspace.adoptExisting",
  "workspace.archive",
  "workspace.delete",
  "workspace.deleteFromRepository",
  "workspace.deleteMissing",
  "workspace.restore",
  "workspace.recover",
  "workspace.locate",
]);

/** These stop the agent of each chat they change or delete, and hold it back until they are through. */
const STOPS_AGENTS_OF_CHATS = new Set([
  "turns.reset", "turns.undoReset", "chats.delete", "project.remove",
  "workspace.delete", "workspace.deleteFromRepository", "workspace.deleteMissing",
]);

/** A copy that is finished after its chat was deleted for good would stay in the repository: nothing names it any more. */
async function snapshotTurn(
  root: string, chatId: string, turnId: string, which: SnapshotWhich, opts: Parameters<typeof snapshotWorkingTree>[2],
): Promise<string | null> {
  const commit = await snapshotWorkingTree(root, snapshotRef(chatId, turnId, which), opts);
  if (!commit || !isChatErased(chatId)) return commit;
  await deleteSnapshotRefs(root, chatId, [turnId]);
  return null;
}

/** Generic file/index operations that can alter the repository evidence from
 * which semantic Design roots are resolved. Ordinary source writes stay on the
 * native fast path; these exact marker/settings mutations serialize Design
 * identity publication. Native Code and Git remain unrestricted; qualified
 * cloud Code additionally performs its immutable authority handoff. */
const DESIGN_RECOGNITION_PATH_OPS = new Set<string>([
  "file.write",
  "git.stage",
  "git.unstage",
  "git.discard",
  "git.restore",
  "git.clean",
  "git.stageHunk",
  "git.unstageHunk",
  "git.discardHunk",
]);

function normalizeRecognitionMutationPath(candidate: unknown): string | null {
  if (typeof candidate !== "string") return null;
  const slash = candidate.replace(/\\/g, "/");
  if (!slash || slash.startsWith("/") || /^[A-Za-z]:\//.test(slash)) {
    return null;
  }
  const normalized = path.posix.normalize(slash).replace(/\/+$/, "");
  if (
    !normalized ||
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../")
  ) {
    return null;
  }
  return normalized.replace(/^\.\//, "");
}

function pathCanChangeDesignRecognition(candidate: unknown): boolean {
  const normalized = normalizeRecognitionMutationPath(candidate);
  if (!normalized) return false;
  return (
    isDesignMetadataRepoPath(normalized) ||
    normalized === ".zeros/settings.toml" ||
    normalized === ".zeros/settings.local.toml" ||
    (normalized.includes("/") &&
      [DESIGN_CANVAS_FILE, "design.toml"].includes(
        path.posix.basename(normalized),
      ))
  );
}

function workspaceOpCanChangeDesignRecognition(
  op: string,
  params: Record<string, unknown>,
  inspectedHunkPaths: readonly string[] = [],
): boolean {
  if (!DESIGN_RECOGNITION_PATH_OPS.has(op)) return false;
  // `git apply` accepts traditional/quoted/binary/rename patches that cannot
  // be classified safely with a `diff --git` regex. The caller asks Git's own
  // parser first, so ordinary source hunks keep the fast path while a settings
  // hunk still closes admission before it mutates recognition evidence.
  if (op.endsWith("Hunk")) {
    return inspectedHunkPaths.some(pathCanChangeDesignRecognition);
  }
  // A pathless clean can remove any untracked repo-local settings or marker;
  // the service's Design-content guard still decides whether the clean itself
  // is permitted.
  if (
    op === "git.clean" &&
    (!Array.isArray(params.paths) || params.paths.length === 0)
  ) {
    return true;
  }
  const candidates =
    op === "file.write"
      ? [params.path]
      : Array.isArray(params.paths)
        ? params.paths
        : [];
  return candidates.some(pathCanChangeDesignRecognition);
}

/** Reserve a disconnected Local session for renderer re-adoption before a relay client may take it. */
const LOCAL_REOWN_GRACE_MS = 30_000;

/** Outlast the renderer's PROMPT_INACTIVITY_TIMEOUT_MS before retiring a silent,
 * ungated turn whose adapter promise never settles, so later sends are not blocked forever. */
const PROMPT_STALE_AFTER_MS = 45 * 60_000;
const BUSY_HEARTBEAT_MS = 10_000;

/** Bound client-authored elapsed-time metadata before it reaches live state or
 * persistence. A renderer can legitimately wait through admission, retries,
 * or a long queue, but a stale/skewed remote clock must not create a
 * years-long timer or an absurd turn duration. Future values clamp to receipt. */
const PROMPT_STARTED_AT_MAX_AGE_MS = 24 * 60 * 60_000;

function normalizedPromptStartedAt(
  candidate: number | undefined,
  receivedAt: number,
): number {
  if (
    candidate === undefined ||
    !Number.isSafeInteger(candidate) ||
    candidate < 0
  ) {
    return receivedAt;
  }
  return Math.min(
    receivedAt,
    Math.max(receivedAt - PROMPT_STARTED_AT_MAX_AGE_MS, candidate),
  );
}

/** Persist Stop even if the adapter never settles; cancellation was already sent,
 * and any late completion still belongs to this turn. */
const CANCEL_SETTLE_DEADLINE_MS = 15_000;

/** Return only durable, opaque workspace-row ids for DB_CHANGED scoping.
 * Local-main requests use a host path as their workspaceId; rejecting anything
 * without a row prevents that path from crossing the relay boundary. */
function dbChangedWorkspaceIds(
  params: Record<string, unknown>,
  result: unknown,
): string[] | undefined {
  const candidates = new Set<string>();
  if (typeof params.workspaceId === "string") {
    candidates.add(params.workspaceId);
  }
  if (result && typeof result === "object") {
    const workspaceId = (result as { workspaceId?: unknown }).workspaceId;
    if (typeof workspaceId === "string") candidates.add(workspaceId);
    for (const id of chatMutationTitledWorkspaces(result)) candidates.add(id);
  }
  const ids = Array.from(candidates).filter((id) => !!getWorkspaceById(id));
  return ids.length > 0 ? ids : undefined;
}

export interface EngineOptions {
  root?: string;
  independent?: boolean;
  ownerBootId?: string;
  /** Base of this runtime's full engine + MCP gateway port footprint. */
  port?: number;
  /** First bridge candidate to bind, while gateway ports stay at `port + 8/9`. */
  portStart?: number;
  portSpan?: number;
  /** Test/platform injection. Production constructs the Local/cloud Host router
   * and shares it across agents and repository-controlled tasks. */
  executionBoundary?: ExecutionBoundary;
}

/** User-correctable outcomes stay out of error tracking but remain in git_op analytics. */
const EXPECTED_ENGINE_ERROR_CODES = new Set<string>([
  "VALIDATION_FAILED",
  "BRANCH_IN_USE",
  "NOT_AUTHENTICATED",
  "GITHUB_RATE_LIMITED",
  "GITHUB_SSO_REQUIRED",
  "GITHUB_FORBIDDEN_SCOPE",
  "GITHUB_REPO_NOT_INSTALLED",
  "GITHUB_INSTALLATION_SUSPENDED",
  "NOT_A_REPO",
  "WORKTREE_NOT_FOUND",
  "WORKTREE_MISSING",
  "WORKSPACE_NOT_FOUND",
  "WORKSPACE_ALREADY_EXISTS",
  "MERGE_IN_PROGRESS",
  "REBASE_IN_PROGRESS",
  "DETACH_LOCKED",
  "DETACH_NOT_ACTIVE",
  "REMOTE_RESTRICTED",
  "REMOTE_PATH_DENIED",
  "REMOTE_OP_NOT_ALLOWED",
  "APPROVAL_DENIED",
  "FILE_SEARCH_ENDED",
  "FILE_SEARCH_PATTERN",
]);

function engineErrorSeverity(
  code: string | undefined,
): "critical" | "major" | "minor" {
  if (!code) return "critical";
  if (code === "NETWORK_ERROR") return "minor";
  return "major";
}

/** Transient gate messages for an in-flight Design-territory transition.
 *  designTransitionInterruptedProcessStart re-enters the bind when it sees
 *  one instead of surfacing a provider error, so every producer of the gate
 *  and the matcher must share these exact strings — an edited copy would
 *  silently convert the transient gate into a user-visible failure. */
const GLOBAL_DESIGN_TERRITORY_TRANSITION_MESSAGE =
  "Registered Design territory is being updated.";
const WORKSPACE_DESIGN_TERRITORY_TRANSITION_MESSAGE =
  "This workspace's Design territory is being updated.";

function isDesignTerritoryTransitionMessage(message: string): boolean {
  return (
    message.endsWith(GLOBAL_DESIGN_TERRITORY_TRANSITION_MESSAGE) ||
    message.endsWith(WORKSPACE_DESIGN_TERRITORY_TRANSITION_MESSAGE)
  );
}

/** How often one folder or repository may be warmed, how many are remembered
 * (the snapshot cache itself keeps 32), and how long a turn waits for a warm
 * already running in its repository. */
const SNAPSHOT_WARM_INTERVAL_MS = 10 * 60_000;
const SNAPSHOT_WARM_REMEMBERED = 32;
const SNAPSHOT_WARM_TURN_WAIT_MS = 10_000;

/** Record `key` as warmed at `now` unless it was within the interval. */
function rememberWarm(times: Map<string, number>, key: string, now: number): boolean {
  const last = times.get(key);
  if (last !== undefined && now - last < SNAPSHOT_WARM_INTERVAL_MS) return false;
  times.delete(key);
  times.set(key, now);
  while (times.size > SNAPSHOT_WARM_REMEMBERED) times.delete(times.keys().next().value!);
  return true;
}

export class ZerosEngine {
  private readonly slowWorkspaceOperations = new SlowOperationReporter({
    thresholdMs: SLOW_WORKSPACE_OP_MS,
    windowMs: SLOW_WORKSPACE_REPORT_WINDOW_MS,
  });
  private cache: EngineCache;
  private resolver: CSSResolver;
  private writer: CSSFileWriter;
  private watcher: FileWatcher;
  private settingsWatcher: SettingsWatcher | null = null;
  private stopSettingsCommits: (() => void) | null = null;
  private pendingSettingsCommit: SettingsLayerRef[] | null = null;
  private offAcpInstall?: () => void;
  private readonly driveRuntime = new DriveRuntime();
  /** Reads open pull requests also with no window, and only while the desktop is there to be told. */
  private readonly pullRequests = this.createPullRequestWatch();
  private gitWatcher: GitWatcher | null = null;
  /** Native worktree watching for a packaged Local engine (watch-host.cjs). */
  private watchHost: WatchHostClient | null = null;
  /** Forwards worktree content events to live one-shot style builds. */
  private stopStyleBuildInputs: (() => void) | null = null;
  private designFrameChanges: DesignFrameChanges | null = null;
  private stopDesignFrameChanges: (() => void) | null = null;
  /** Records frames a change reaches before their page is opened again; inert
   * until a recorded canvas asks for recordings. */
  private designRecordingAhead: DesignRecordingAhead | null = null;
  private stopDesignRecordingTargets: (() => void) | null = null;
  private stopDesignRecordingFiles: (() => void) | null = null;
  /** Live canvas feedback for Local agents' native Design edits. Never
   * constructed for a cloud worker. */
  private designAgentActivity: DesignAgentActivity | null = null;
  /** Packaged Local engines poll the Design directory a Design tab shows on
   * a short interval; see design/change-poller.ts. */
  private designChangePoller: DesignChangePoller | null = null;
  /** Settings and Git watchers can overlap; serialize their session retirement and territory publication. */
  private designTerritoryReconcileChain: Promise<void> = Promise.resolve();
  /** The local MCP gateway (auth:"oauth" backends fronted on localhost). Lazily
   *  started when the user-level settings declare a gateway-managed server. */
  private mcpGateway: McpGateway | null = null;
  /** Per-chat gateway capabilities and the Ask approver, shared by every gateway. */
  private readonly mcpCallers = new McpGatewayCallers();
  private readonly mcpGatewayOptions = () => ({
    callers: this.mcpCallers,
    saveAlwaysAllow: async (backend: GatewayBackend, tool: string) => {
      if (!backend.storeId || !allowStoredMcpTool(backend.storeId, tool)) return;
      this.loadMcpRegistry();
      this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["settings"] }));
    },
  });
  private readonly scopedMcpGateways = new ScopedMcpGateways(() => this.ensureMcpVault(), () => this.mcpClientOrigin(), () => this.ensureMcpCallback(), this.mcpGatewayOptions);
  private mcpCallback?: McpOAuthCallback;
  private ensureMcpCallback(): McpOAuthCallback { return this.mcpCallback ??= new McpOAuthCallback(this.port + ENGINE_PORT_SPAN + 1); }
  private readonly mcpHost = new McpHostControl(line => this.writeHostControl(line));
  private readonly handoverLine = new HandoverLine(line => this.writeHostControl(line));
  private readonly organizationMcp = new OrganizationMcpRuntime({
    host: this.mcpHost,
    workspace: id => {
      const row = getWorkspaceById(id);
      if (!row) return undefined;
      // A Local workspace this Mac owns resolves for the selected organization,
      // so switching organization admits it again for the next chat.
      const deviceOwned = !row.organizationId && row.placement !== "cloud";
      const organizationId = row.organizationId ?? (deviceOwned ? getLocalChatMcpOrganizationId() : null);
      return { organizationId, ...(deviceOwned ? { deviceOwned } : {}), placement: row.placement, repoRoot: row.repoRoot, path: row.path };
    },
    repository: repoRoot => checkoutOriginRepository(repoRoot, args => runFile("git", args, { maxBufferBytes: 4096 })),
    gateway: async (key, backends, force) => {
      const gateway = await this.scopedMcpGateways.get(key, backends, force);
      this.agents.registerGatewayCatalog(gateway.url, () => gateway.catalogRevision);
      return { url: gateway.url, authorization: gateway.authorization };
    },
    removeGateway: key => this.scopedMcpGateways.remove(key),
    statuses: key => this.scopedMcpGateways.statuses(key),
    withdraw: (key, names) => this.scopedMcpGateways.withdraw(key, names),
  });
  private readonly vaultConfirmation = new McpVaultConfirmation(line => this.writeHostControl(line));
  private vaultTransactionCount = 0;
  private vaultRevision = 0;
  /** The newest change the desktop hasn't confirmed as stored. */
  private pendingVaultRevision?: number;
  private vaultSaving = false;
  private vaultSaveFailures = 0;
  private readonly launchedMcp: LaunchedMcpServers;
  /** Start failures and masked output of This computer's MCP servers, for Customize. */
  private readonly mcpServerLogs = new McpServerLogs(path.join(zerosDataDir(), "logs", "mcp"));
  /** Task 9 per-server gateway routes; listens only once a chat is routed.
   *  Command servers start inside the same execution boundary as listen_url ones. */
  private readonly mcpServerRoutes: McpServerRoutes;
  private readonly mcpProbes = new Map<string, AbortController>();
  private readonly mcpCommandRuns = new McpCommandRuns();
  /** Retry runs whose process stop wasn't proven, by server name: stopped again before that server runs again. */
  private readonly mcpUnstoppedCommands = new Map<string, () => Promise<void>>();
  private mcpClientOrigin(): string | undefined {
    return process.env.ZEROS_CONTROL_PLANE_URL || process.env.VITE_CONTROL_PLANE_URL || process.env.ZEROS_ACCOUNT_JWT_AUD;
  }
  private async projectMcpGateway(root: string, backends?: readonly GatewayBackend[]): Promise<McpGateway | null> {
    const resolved = backends ?? (await resolveMcpServersForRepo(root)).gatewayBackends;
    if (!resolved.length && !this.scopedMcpGateways.roots().includes(root)) return null;
    const gateway = await this.scopedMcpGateways.get(root, resolved);
    this.agents?.registerGatewayCatalog(gateway.url, () => gateway.catalogRevision);
    return gateway;
  }
  /** mcp.gateway.status must expose startup failures instead of hiding an OAuth server;
   * null means healthy or not expected. */
  private gatewayError: string | null = null;
  /** Concurrent settings saves must not bind the same port or orphan each other's backend clients. */
  private gatewayReloadChain: Promise<void> = Promise.resolve();
  /** A gateway still connecting its backends; shutdown aborts it so it never publishes. */
  private startingMcpGateway: McpGateway | null = null;
  private mcpGatewayRetired = false;
  /** Engine ownership keeps tokens alive across gateway restarts; changes persist through the host's safeStorage. */
  private mcpVault: OAuthVault | null = null;
  /** Host restoration may arrive before the vault exists. */
  private mcpVaultSeed: VaultSnapshot | null = null;
  private stopSettingsNotices: (() => void) | null = null;
  private markMcpVaultSeeded: () => void = () => {};
  /** Settles when the host's durable vault arrives; a host with nothing stored sends an empty seed. */
  private readonly mcpVaultSeeded = new Promise<void>((resolve) => {
    this.markMcpVaultSeeded = resolve;
  });
  /** Debounce for the persist control-fd write (token refresh can fire often). */
  private vaultPersistTimer: ReturnType<typeof setTimeout> | null = null;
  /** That timer is the pause after a failed save, not the debounce. */
  private vaultPausing = false;
  private local: LocalTransport;
  private readonly activityHeartbeat: EngineActivityHeartbeat;
  /** Per-launch secret the local renderer presents on the /ws upgrade. */
  private localToken: string;
  private readonly independent: boolean;
  private readonly ownerBootId?: string;
  private desktopWrite?: (line: string) => void;
  private stateChanged?: (state: { attached: boolean; working: boolean }) => void;
  private desktopAdmission?: AbortController;
  private transports: Transport[] = [];
  private readonly router: MessageRouter;
  private workspace!: WorkspaceService;
  private pty!: PtyService;
  private setup!: SetupManager;
  private runs!: RunManager;
  private readonly executionBoundary: ExecutionBoundary;
  /** Paired devices share engine-owned PTYs under the workspace restriction gate;
   * one client's disconnect must not kill another client's shell. */
  private readonly terminals = new TerminalRegistry();
  private readonly commands = new CommandTerminals({
    pid: (sessionId) => this.pty.list().find((session) => session.sessionId === sessionId)?.pid,
    write: (sessionId, data) => this.pty.write(sessionId, data),
    kill: (sessionId) => this.pty.kill(sessionId),
    tell: (sessionId, part) => this.publishTerminalData(sessionId, "", part),
  });
  /** PTY_KILL removes the terminal everywhere; a natural shell exit keeps it restartable. */
  private readonly explicitlyClosing = new Set<string>();
  /** Agent sessionId → agentId, so a disconnecting client's owned sessions can
   *  be cancelled (a remote client must not leave an agent running). */
  private readonly sessionAgent = new Map<string, string>();
  private readonly localRuntimeClocks = process.platform === "darwin" ? new LocalRuntimeClocks() : undefined;
  private readonly localQueues = new Map<string, Map<string, boolean>>();
  /** Persistence keeps the chat binding across renderer reloads until AGENT_CLOSE_SESSION. */
  private readonly sessionChat = new Map<string, string>();
  /** Durable Zeros conversation → current live execution. Renderer reloads
   * re-adopt through this map without persisting an ephemeral execution id. */
  private readonly conversationExecution = new Map<string, string>();
  /** Session-scoped provider exits that arrived while a prompt was still
   * settling. Keep their owner/chat/workspace tags until the terminal event is
   * routed and persisted, but never expose them as live executions. */
  private readonly exitedAgentExecutions = new Set<string>();
  /** Process-monotonic tokens fence late adapter results after a conversation closes or rebinds. */
  private conversationBindSerial = 0;
  private readonly conversationBindTokens = new Map<string, number>();
  /** Closing or superseding a bind must also cancel its admission if it is still queued. */
  private readonly conversationBindAborts = new Map<
    string,
    { token: number; controller: AbortController }
  >();
  /** Source conversations currently being snapshotted by a native provider
   * fork. Prompt dispatch checks this synchronously so a new turn cannot race
   * a "latest completed state" fork after its initial idle check. */
  private readonly conversationForkSources = new Set<string>();
  /** Conversation closes are cancellation+dispose transactions. A rapid
   * History restore waits for the exact close already in progress before it
   * asks any provider to resume the durable binding. */
  private readonly conversationCloseFlights = new Map<string, Promise<void>>();
  /** Restricted workspaces keep streams and permission prompts Local and refuse relay actions;
   * unmanaged sessions have no workspace entry. */
  private readonly sessionWorkspace = new Map<string, string>();
  /** turns.reset must cancel live prompts in the engine before truncating their timeline, whichever client asks. */
  private readonly promptSessions = new Set<string>();
  /** Accepted prompts, including the pre-snapshot window before
   * `promptSessions` becomes visible. Survives a local renderer disconnect. */
  private readonly activePromptContexts = new Map<
    string,
    ActivePromptContext
  >();
  /** Last session metadata returned by new/load. An active session cannot be
   * handed to adapter.loadSession again (Codex would dispose its live thread),
   * so re-adoption replies from this engine-owned cache. */
  private readonly backgroundWork = new BackgroundWork();
  private readonly sessionLoadResponses = new Map<
    string,
    LoadSessionResponse
  >();
  /** Exact provider bindings deleted while an adapter create/resume is still
   * resolving. The late response must not resurrect a handle that an earlier
   * provider_binding_detached event already compare-and-cleared. */
  private readonly detachedProviderBindings = new Map<
    string,
    ProviderBinding
  >();
  /** Agent sessionId → the authoritative provider turn currently recording.
   *  A mid-turn steer uses this owner instead of opening a second turn row. */
  private readonly activeTurnSnapshots = new Map<string, TurnSnapshotContext>();
  private readonly latestTurnCheckpoints = new Map<string, TurnSnapshotContext>();
  private readonly steeringReceipts = new SteeringReceipts<{ outcome: SteerOutcome; turnId?: string }>();
  /** Archive/delete must drain admitted starts and checkout writes before reaping,
   * or late completions could recreate or change the removed worktree. */
  private readonly workspaceProcessStarts = new Map<
    string,
    Set<Promise<unknown>>
  >();
  /** Agent create/resume admissions can still be waiting on the provider when
   * archive acquires its owner. Abort only this workspace's admissions, then
   * await their complete per-session retirement before draining other starts. */
  private readonly workspaceAgentAdmissions = new Map<
    string,
    Set<{ controller: AbortController; completion: Promise<unknown> }>
  >();
  /** Workspace ids whose active Design identity is being created or moved.
   * Desktop revokes scoped tools; cloud actors retain their qualified
   * immutable-boundary handoff. Native sessions never stop or change backend
   * for this set. */
  private readonly designTerritoryTransitions = new Set<string>();
  /** Settles when an owner leaves designTerritoryTransitions. */
  private designTerritoryOwnerRelease: Promise<void> | null = null;
  private wakeDesignTerritoryOwnerWaiters: (() => void) | null = null;
  /** Serializes changes to the app-wide Design owner map and tool authority.
   * Only cloud Code process admission depends on this count. */
  private globalDesignTerritoryTransitionCount = 0;
  private globalDesignTerritoryTransitionTail: Promise<void> =
    Promise.resolve();
  /** In-flight transitions of single managed owners. Different owners run
   * concurrently; an app-wide transition waits for every one of them. */
  private readonly ownerDesignTerritoryTransitionTurns = new Set<
    Promise<void>
  >();
  /** The renderer's shared applyUpdate reducer also owns persisted-row coalescing. */
  private readonly sessionMessages = new Map<string, AgentMessage[]>();
  private readonly dismissedLocalPlanRequests = new WeakSet<RequestPermissionRequest>();
  private readonly answeredLocalPlanRequests = new WeakSet<RequestPermissionRequest>();
  private readonly stoppingLocalPlans = new Set<string>();
  private readonly sessionUpdateBatcher = new LocalSessionUpdateBatcher((agentId, notification) => {
    const { update } = notification;
    const executionId = notification.executionId ?? notification.sessionId;
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      // A native id can be reused. Only a synthetic row without an engine tool
      // id needs native correlation, and only until the next prompt is admitted.
      const stopping = !this.running || this.cancelRequested.has(executionId);
      const previous = this.sessionMessages.get(executionId)?.find((message) =>
        message.kind === "tool" && (
          message.toolCallId === update.toolCallId ||
          stopping && message.toolCallId.startsWith("dismissed-plan-") &&
          message.nativeToolCallId === (update.nativeToolCallId ?? update.toolCallId)
        ),
      );
      if (previous?.kind === "tool" && (previous.rawOutput as { zerosInputDismissal?: unknown } | undefined)?.zerosInputDismissal) {
        return;
      }
    }
    this.deliverSessionUpdate(agentId, notification);
  });
  /** Record intent before dispatch: cancellation can reject a prompt instead of
   * returning stopReason:"cancelled"; clear it before the next turn to avoid mislabeling failures. */
  private readonly cancelRequested = new Set<string>();
  /** Agent permissionId → owning clientId, so only the client that owns the
   *  session may answer its permission prompts. */
  private readonly permissionOwner = new Map<string, string>();
  /** Agent questionId → owning clientId (twin of permissionOwner) — only the
   *  session owner may answer a blocking user-input question. */
  private readonly questionOwner = new Map<string, string>();
  /** Blocking interactions must be replayed to a replacement renderer. The
   * adapter resolver remains live while the desktop reloads. */
  private readonly pendingPermissionRequests = new Map<string, PendingLocalPermission>();
  private readonly pendingQuestionRequests = new Map<
    string,
    { agentId: string; request: QuestionRequest; turnId: string | null }
  >();
  /** Zeros Local CLI: agents in Local chats start, message and follow other
   * Local chats (local-orchestration/). Null on a cloud worker. */
  private readonly localOrchestration: {
    ports: LocalEnginePorts;
    registry: LocalCapabilityRegistry;
    service: LocalOrchestrationService;
    server: LocalOrchestrationServer;
    dropbox: LocalDropbox;
    admissions: LocalOrchestrationAdmissions;
  } | null;
  /** PATH directory with the `zeros` launcher, once prepared at start. */
  private localCliBinDir: string | null = null;
  private releaseWorkspaceLinkResolver?: () => void;
  /** Workspaces the Local CLI is creating: setup runs, run-on-create doesn't. */
  private readonly localOrchestrationWorkspaces = new Set<string>();
  /** Accepted prompts whose terminal turn state has been published, before the
   * prompt handler releases them. */
  private readonly terminalPromptContexts = new WeakSet<ActivePromptContext>();
  /** Cards a Local CLI agent answered, until their settle event carries it. */
  private readonly localCardAnswerers = new Map<string, CardAnsweredBy>();
  /** Registry agents (id → name) for Local CLI agent checks and labels. */
  private localAgentRegistry: { at: number; agents: Map<string, string> } | null = null;
  /** How the next Local CLI input under each message id is shown (an agent's
   * message or a Zeros note), staged by the facade just before dispatch. */
  private readonly localPresentations = new Map<string, LocalMessagePresentation>();
  /** Agent sessionId → ms timestamp when its LOCAL owner last disconnected.
   *  Within LOCAL_REOWN_GRACE_MS a relay client may not adopt the session. */
  private readonly recentlyLocalOwned = new Map<string, number>();
  /** Account-binding config (null = off / pairing-only). Built from env once. */
  private readonly accountAuth: AccountAuth | null = buildAccountAuthFromEnv();
  /** clientId → verified account user id (for audit / multi-device identity). */
  private readonly clientAccount = new Map<string, string>();
  /** Profile names are accepted only from verified claims, never client metadata. */
  private readonly clientAccountNames = new Map<string, string>();
  /** A relay session must not outlive its bound token's exp (Unix seconds). */
  private readonly clientTokenExp = new Map<string, number>();
  /** Periodic token re-verification sweep. Lazily started on the first relay
   *  bind; cleared in stop(). */
  private bindingSweep: ReturnType<typeof setInterval> | null = null;
  /** Parent-death watchdog (Electron host only — armed by ZEROS_PARENT_PID). */
  private parentWatchTimer: ReturnType<typeof setInterval> | null = null;
  private parentDeathExiting = false;
  /** Seed only from the Local client's verified token; when binding is required,
   * relay clients must match this account and fail closed until it is known. */
  private ownerAccountSub: string | null = null;
  private ownerAccountName: string | null = null;
  private localCatalogBindingEpoch?: number;
  private agents: AgentGateway;
  private root: string;
  private port: number;
  private portStart: number;
  private portSpan: number;
  private actualPort = 0;
  private framework: Framework = "unknown";
  private running = false;
  private startupMaintenance?: ReturnType<typeof startStartupMaintenance>;
  constructor(options?: EngineOptions) {
    this.independent = options?.independent === true;
    this.ownerBootId = options?.ownerBootId;
    this.root = options?.root
      ? path.resolve(options.root)
      : findProjectRoot(process.cwd());
    this.port = options?.port ?? engineBasePort();
    const requestedPortStart = options?.portStart ?? this.port;
    this.portStart =
      Number.isInteger(requestedPortStart) &&
      requestedPortStart >= this.port &&
      requestedPortStart < this.port + ENGINE_PORT_SPAN
        ? requestedPortStart
        : this.port;
    const remainingPortSpan = this.port + ENGINE_PORT_SPAN - this.portStart;
    const requestedPortSpan = options?.portSpan ?? ENGINE_PORT_SPAN;
    this.portSpan =
      Number.isInteger(requestedPortSpan) && requestedPortSpan > 0
        ? Math.min(remainingPortSpan, requestedPortSpan)
        : remainingPortSpan;
    this.executionBoundary = options?.executionBoundary ?? new RoutingExecutionBoundary({
      host:new HostExecutionBoundary({projectRoot:this.root}),
    });
    const repoTaskBoundaryFactory = createRepoTaskBoundaryFactory(
      this.executionBoundary,
    );
    this.launchedMcp = new LaunchedMcpServers(repoTaskBoundaryFactory, this.mcpServerLogs);
    // Command servers' output and start failures reach Customize like launched ones'.
    this.mcpServerRoutes = new McpServerRoutes({ launchProcess: boundaryProcessLauncher(repoTaskBoundaryFactory), logs: this.mcpServerLogs });
    configureSettingsOwnerLookup(getLocalWorkspaceOwnerForPath);
    // Workspace overrides are keyed by workspace id, so archive, restore and moves keep them.
    configureWorkspaceSettingsKeyLookup((checkout) => {
      const workspace = getWorkspaceByPath(checkout);
      return workspace && workspace.placement !== "cloud" ? workspace.id : null;
    });
    configureLoginShellPathRunner({
      cacheKey: `execution:${this.executionBoundary.backend}:${this.root}`,
      run: async (command, args, { timeoutMs }) => {
        if (!path.isAbsolute(command)) {
          throw new Error("login shell must be an absolute path");
        }
        const env = stripEngineAuthorityEnv(ambientAgentEnv());
        const prepared = await repoTaskBoundaryFactory({
          executionId: `login-shell-path-${randomBytes(12).toString("hex")}`,
          cwd: this.root,
          workspaceRoot: this.root,
          repoRoot: this.root,
          env,
          serviceCapabilities: "none",
        });
        try {
          const child = await prepared.spawn({
            command,
            args,
            cwd: this.root,
            env,
            stdio: "pipe",
          });
          let stdout = "";
          let overflow = false;
          child.stdout?.setEncoding("utf8");
          child.stdout?.on("data", (chunk: string) => {
            if (overflow) return;
            stdout += chunk;
            if (Buffer.byteLength(stdout, "utf8") > 64 * 1024) {
              overflow = true;
              stdout = "";
            }
          });
          child.stderr?.resume();
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const exit = await Promise.race([
              child.wait(),
              new Promise<never>((_resolve, reject) => {
                timer = setTimeout(
                  () => reject(Object.assign(new Error("login shell PATH probe timed out"), { code: "ETIMEDOUT" })),
                  timeoutMs,
                );
                timer.unref?.();
              }),
            ]);
            if (exit.code !== 0 || overflow) {
              throw new Error("login shell PATH probe failed");
            }
            return { stdout };
          } finally {
            if (timer) clearTimeout(timer);
          }
        } finally {
          await prepared.stopAndProve();
        }
      },
    });

    if (process.env.ZEROS_LOGIN_SHELL_PENDING === "1") beginLoginShellRefresh();
    delete process.env.ZEROS_LOGIN_SHELL_PENDING;

    // The person's Design style builds run like setup scripts while a Design
    // tab is open. Their outputs are usually ignored by Git, so a finished
    // build announces itself.
    configureDesignStyleBuilds({
      boundaryFactory: repoTaskBoundaryFactory,
      // Archive, deletion and Design authority transitions block new
      // repository code, exactly as they block Setup and Run starts.
      assertStartAllowed: (workspacePath) =>
        this.assertWorkspaceProcessStartAllowed(getWorkspaceByPath(workspacePath)?.id ?? null),
      // A new worktree builds once its setup has installed what the build needs.
      whenReady: (workspacePath) => {
        const workspaceId = getWorkspaceByPath(workspacePath)?.id;
        return workspaceId ? this.setup.whenSettled(workspaceId) : null;
      },
      // Status wording only: a missing package is "waiting" while setup runs.
      setupState: (workspacePath) => {
        const workspaceId = getWorkspaceByPath(workspacePath)?.id;
        return workspaceId ? this.setup.info(workspaceId).state : null;
      },
      // Only Design re-reads; Files and Changes ignore a rebuilt output.
      changed: (workspacePath, change) => {
        const workspaceId = getWorkspaceByPath(workspacePath)?.id;
        // Outputs live in ignored .zeros/design-styles/, so no watcher event
        // fences an aggregate read that began before this rebuild.
        fenceDesignSnapshotReads(workspacePath);
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            // A state-only change refreshes statuses without re-preparing frames.
            kinds: [change?.output === false ? "designStyleStatus" : "designStyles"],
            ...(workspaceId ? { workspaceIds: [workspaceId] } : {}),
          }),
        );
      },
    });
    // A Google font finished downloading: canvases showing its fallback
    // re-read their styles.
    configureDesignFonts({
      onReady: (roots) => {
        const workspaceIds = roots.flatMap((root) => getWorkspaceByPath(root)?.id ?? []);
        for (const root of roots) fenceDesignSnapshotReads(root);
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            kinds: ["designStyles"],
            ...(workspaceIds.length ? { workspaceIds } : {}),
          }),
        );
      },
    });

    const services = createProfileServices(this.root, (file, type, fileType) =>
      this.handleFileChange(file, type, fileType));
    this.cache = services.cache;
    this.workspace = services.workspace;
    this.router = services.router;
    this.watcher = services.watcher;
    this.workspace.setRepoTaskBoundaryFactory(repoTaskBoundaryFactory);
    // Let the mcp.gateway.* ops reach the (lazily-created) gateway instance.
    this.workspace.setGatewayAccessor(async root => {
      if (root) return this.projectMcpGateway(root);
      await this.gatewayReloadChain;
      return this.mcpGateway;
    });
    // A Local chat's Retry reaches the server on whichever gateway fronts it (C5).
    this.workspace.setMcpGateways(async () => {
      await this.gatewayReloadChain;
      return [...(this.mcpGateway ? [this.mcpGateway] : []), ...await this.scopedMcpGateways.gateways()];
    });
    this.workspace.setMcpCommit(async (server, changes, root, write, previous, settingsLocked) => {
      this.vaultTransactionCount++;
      if (this.vaultPersistTimer) { clearTimeout(this.vaultPersistTimer); this.vaultPersistTimer = null; }
      try {
        const result = await commitMcpCredentials(this.ensureMcpVault(), server, changes, root, write, previous, snapshot => this.persistExplicitSave(snapshot), settingsLocked);
        this.reloadGateway();
        return result;
      } finally { this.vaultTransactionCount--; this.scheduleVaultPersist(); }
    });
    this.workspace.setMcpSettingsLock(write => withMcpSettingsLock(() => this.ensureMcpVault(), write));
    this.workspace.setMcpLocalStore({
      vault: () => this.ensureMcpVault(),
      persist: snapshot => this.persistExplicitSave(snapshot),
      holdVaultPersist: () => this.holdMcpVaultPersist(),
      // zeros.db has no file watcher: reload as a settings-file save and its watcher do.
      afterWrite: ({ credentials }) => { this.loadMcpRegistry(); this.reloadGateway(credentials); },
      cloud: { save: input => this.mcpHost.saveServer(input), remove: input => this.mcpHost.removeServer(input) },
    });
    this.workspace.setMcpProbe(async (server, changes, root, id, cancel) => {
      if (!id || id.length > 128) throw new Error("Invalid connection check.");
      this.mcpProbes.get(id)?.abort();
      if (cancel) { this.mcpProbes.delete(id); return { ok: true }; }
      if (this.mcpProbes.size >= 4) throw new Error("Wait for the current connection checks to finish.");
      const secrets = mcpSaveInputSchema.shape.secrets.parse(changes) ?? {};
      const abort = new AbortController(); this.mcpProbes.set(id, abort);
      try {
        const result = await probeMcpServer(server, secrets, this.ensureMcpVault(), root, abort.signal);
        // A saved server's check outlives a restart (zeros.db); a cancelled one is no answer.
        if (!abort.signal.aborted) {
          try { recordStoredMcpCheck(server, secrets, root, result); } catch (error) { console.warn("[mcp] could not keep a connection check", error); }
        }
        return result;
      } finally { if (this.mcpProbes.get(id) === abort) this.mcpProbes.delete(id); }
    });
    // Retry on a command server that couldn't start (Customize): the saved
    // command, run once inside the same boundary a chat's would use.
    const runCommand = boundaryProcessLauncher(repoTaskBoundaryFactory);
    this.workspace.setMcpCommandRun(async (name, root, id, cancel, shown) => {
      if (!id || id.length > 128) throw new Error("Invalid retry.");
      if (cancel) { this.mcpCommandRuns.cancel(id); return { ok: true }; }
      return this.mcpCommandRuns.run(id, async (signal) => {
        const registry = root ? await resolveMcpServersForRepo(root) : resolveMcpServers();
        const server = registry.servers.find((row): row is McpCommandServer => row.name === name && row.transport === "stdio" && !row.listenUrl);
        if (!server) throw new Error("This command server isn't saved here any more.");
        // A same-named server from another layer (such as a managed one) wins here: never run it for this row.
        if (shown && (server.command !== shown.command || JSON.stringify(server.args ?? []) !== JSON.stringify(shown.args))) {
          throw new Error("This server runs a different command here. Reopen Customize and try again.");
        }
        if (signal.aborted) return { status: "failed", stages: [] };
        const workspace = root ?? os.homedir();
        return await runMcpCommandOnce(server, workspace, root ? personalRepoRoot(root) : workspace, {
          launch: runCommand, logs: this.mcpServerLogs, baseEnv: () => repositoryScriptEnv({}),
          resolveSecrets: (servers, env) => this.fillSavedMcpValues(servers, env), unstopped: this.mcpUnstoppedCommands,
        }, signal);
        // Keyed by name like the unstopped map: a second Retry for this server waits until this one has stopped.
      }, name);
    });
    this.workspace.setCodexProviderManagement(command => this.agents.manageCodexProviders(command));
    this.workspace.setSessionToolAccess({
      inventory: (agentId, sessionId, cwd) =>
        this.agents.readSessionToolInventory(agentId, sessionId, cwd),
      list: (agentId, sessionId, cwd) =>
        this.agents.readSessionTools(agentId, sessionId, cwd),
      authenticate: (agentId, sessionId, cwd, toolId) =>
        this.agents.authenticateSessionTool(agentId, sessionId, cwd, toolId),
    });
    this.workspace.setNativeExtensionReader((query) => {
      if (query.provider === "codex" || query.provider === "claude") {
        return this.agents.readExtensionInventory(
          query.provider,
          query.category,
          query.repoRoot,
        );
      }
      return Promise.resolve(null);
    });
    this.workspace.setGatewayErrorAccessor(() => this.gatewayError);
    this.workspace.setMcpServerLogs(() => this.mcpServerLogs.list());
    this.workspace.setMcpOrganizationStatus(() => this.organizationMcp.statuses());
    this.workspace.setGatewayHeaderSecretSetter((url, name, value) =>
      this.setMcpHeaderSecret(url, name, value),
    );
    this.workspace.setGatewayOAuthSecretSetter((url, clientId, value) => {
      this.ensureMcpVault().setOAuthSecret(canonicalResourceUri(url), clientId, value);
      this.reloadGateway();
    });
    this.workspace.setDesignTerritoryTransitioner((targets, mutation) =>
      this.withDesignTerritoryTransition(targets, mutation),
    );
    this.pty = services.pty;
    // Only engines without a confirmed desktop PATH need a shell probe.
    const loginShellWarmTimer = setTimeout(() => {
      void getLoginShellPath().catch(() => {
        /* probe failures are handled inside the resolver */
      });
    }, BOOT_LOGIN_SHELL_PATH_WARM_DELAY_MS);
    loginShellWarmTimer.unref?.();
    // Background setup runner (Setup tab): owns the worktree setup PTY, buffers
    // its output, and flips workspaces.setup_state on exit. It rides the same
    // pty.onData/onExit callbacks below (setup sessions are id-prefixed "setup:").
    this.setup = new SetupManager(
      this.pty,
      (workspaceId) =>
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            // `setup` lets the visible full-log surface refresh only for setup
            // transitions; generic workspace writes keep using the lightweight
            // status-only watcher instead of retransmitting up to 512 KB.
            kinds: ["workspaces", "setup"],
            ...(workspaceId ? { workspaceIds: [workspaceId] } : {}),
          }),
        ),
      undefined,
      repoTaskBoundaryFactory,
    );
    // Run-action status engine (Run tab): owns the run PTYs' lifecycle +
    // verdicts. Rides the same pty.onExit callback below (run sessions are
    // id-prefixed "pty-run-"); the terminal REGISTRY entry it registers makes
    // the run tab discoverable/attachable on every device, like a
    // renderer-spawned terminal.
    this.runs = new RunManager(
      this.pty,
      (workspaceId) =>
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            kinds: ["workspaces"],
            ...(workspaceId ? { workspaceIds: [workspaceId] } : {}),
          }),
        ),
      (sessionId, cwd) => {
        if (this.terminals.has(sessionId)) {
          if (this.terminals.markAlive(sessionId))
            this.broadcastTerminalsChanged();
          return;
        }
        const added = this.terminals.add({
          sessionId,
          workspaceId: this.workspace.workspaceIdForCwd(cwd),
          cwd,
          createdAt: Date.now(),
        });
        if (added) this.broadcastTerminalsChanged();
      },
      undefined,
      repoTaskBoundaryFactory,
    );
    this.bindTerminalOutput();
    // Setup tab ops (workspace.setupInfo / workspace.rerunSetup /
    // workspace.stopSetup) reach the SetupManager — which owns this.pty/
    // this.setup — through injected accessors, mirroring the gateway-accessor
    // pattern above. Managed-workspace controls are available to qualified
    // cloud clients; a raw-path rowless trunk remains desktop-only.
    this.workspace.setSetupRunner(async (workspaceId, command, target, setupRestoreId) => {
      // Creation-from-branch can request Setup from inside the registry
      // mutation that first publishes its owner. Wait behind the complete
      // queued transition (including any turn that joins while parked), then
      // revalidate every non-transient lifecycle/containment gate.
      await this.waitForGlobalDesignTerritoryTransition();
      this.assertWorkspaceProcessStartAllowed(workspaceId);
      await this.trackRepositoryCodeAuthorityStart(
        workspaceId,
        this.setup.start({ workspaceId, command, target, setupRestoreId }),
      );
    });
    this.workspace.setSubmoduleFetcher((workspaceId) =>
      this.fetchCreatedWorkspaceSubmodules(workspaceId),
    );
    this.workspace.setSetupStopper((workspaceId) =>
      this.setup.stop(workspaceId),
    );
    const agentsAtWork = (workspaceId: string) =>
      [...this.activeAgentExecutions()].some(id => this.workspaceIdForAgentSession(id) === workspaceId);
    this.workspace.setAgentsAtWork(id => !!this.workspaceAgentAdmissions.get(id)?.size || agentsAtWork(id));
    const archiveInUse = (workspaceId: string, root: string) => {
      if (this.workspaceProcessStarts.get(workspaceId)?.size || this.workspaceAgentAdmissions.get(workspaceId)?.size ||
          this.runs.archiveInUse(workspaceId) || this.setup.archiveInUse(workspaceId)) return true;
      const owns = (cwd: string) => {
        const owner = this.workspace.workspaceIdForCwd(cwd);
        if (owner) return owner === workspaceId;
        const relative = path.relative(root, cwd);
        return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
      };
      return this.pty.list().some(session => !this.commands.idle(session.sessionId) && (this.terminals.get(session.sessionId)?.workspaceId === workspaceId || owns(session.cwd))) ||
        designBuildsInUse(owns) || agentsAtWork(workspaceId);
    };
    this.workspace.setWorkspaceArchiveInUse(archiveInUse);
    // Manual archive/delete kills every engine-owned process still working
    // inside the worktree BEFORE the folder is snapshotted/removed — the
    // setup PTY (a mid-flight `npm install` recreates directories under the
    // removal), live run-action PTYs, and shell terminals cwd'd there.
    // Terminal kills go through the explicit-close path so every client
    // drops the tab instead of showing "(exited)".
    this.workspace.setWorkspaceProcessReaper(
      async (workspaceId, worktreePath, mode = "stop-processes") => {
        const assertIdleForAutomaticArchive = () => {
          if (mode === "idle-only" && archiveInUse(workspaceId, worktreePath)) {
            throw new GitError({ code: "VALIDATION_FAILED", message: "Workspace processes are still active.", context: { archiveInUse: true } });
          }
        };
        assertIdleForAutomaticArchive();
        await revokeDesignVerification(workspaceId);
        await this.organizationMcp.remove(workspaceId);
        await this.launchedMcp.removeWhere(entry => entry.owner === workspaceId);
        const root = path.resolve(worktreePath);
        const isUnderRoot = (candidate: string): boolean => {
          const relative = path.relative(root, path.resolve(candidate));
          return (
            relative === "" ||
            (!relative.startsWith("..") && !path.isAbsolute(relative))
          );
        };
        // Resolving an owner reads the workspace list, and the same folder
        // backs many PTYs/terminals/chats — memoize per reap so one lifecycle
        // costs one lookup per DISTINCT path.
        const ownerCache = new Map<string, string | null>();
        const ownerOf = (candidate: string): string | null => {
          const cached = ownerCache.get(candidate);
          if (cached !== undefined) return cached;
          let owner: string | null = null;
          try {
            owner = this.workspace.workspaceIdForCwd(candidate);
          } catch {
            owner = null;
          }
          ownerCache.set(candidate, owner);
          return owner;
        };
        // Path containment alone is insufficient: a separately registered,
        // more-specific workspace may live below this folder. A RESOLVED owner
        // is authoritative — it must be able to EXCLUDE as well as include —
        // and raw containment is only the fallback for an unresolvable folder
        // (a legacy engine resource that predates workspace binding, or a
        // delete whose row is already gone).
        const belongsToWorkspace = (candidate: string): boolean => {
          const owner = ownerOf(candidate);
          return owner ? owner === workspaceId : isUnderRoot(candidate);
        };
        if (mode === "stop-processes") {
          await this.cancelWorkspaceStartsForCleanup(workspaceId, belongsToWorkspace);
        }

        // Agent prompts are not necessarily represented by a workspace PTY
        // (SDK-backed agents can share a gateway process). Cancel them at the
        // engine boundary too, then dispose every session scoped to this
        // worktree. An idle SDK session can still own a watcher/subprocess even
        // when promptSessions is empty.
        const agentSessionIds = new Set<string>(
          this.agents.workspaceOwnedSessionIds(
            workspaceId,
            worktreePath,
            ownerOf,
          ),
        );
        for (const sessionId of new Set([
          ...this.sessionWorkspace.keys(),
          ...this.sessionChat.keys(),
        ])) {
          const primary = this.agents.sessionWorkspaceBinding(sessionId);
          const chatId = this.sessionChat.get(sessionId);
          const location = chatId ? getChatLocation(chatId) : null;
          const folder = primary?.cwd ?? location?.folder;
          const owner = folder ? ownerOf(folder) : null;
          const bound = primary?.workspaceId ??
            this.sessionWorkspace.get(sessionId) ?? location?.workspaceId;
          const owned = owner
            ? owner === workspaceId
            : bound
              ? bound === workspaceId
              : Boolean(folder && isUnderRoot(folder));
          if (!owned) continue;
          agentSessionIds.add(sessionId);
          // Preserve a lifecycle tombstone after the adapter session is
          // disposed. A late prompt carrying only the old session id must
          // still resolve to this archived/deleted managed workspace.
          this.sessionWorkspace.set(sessionId, workspaceId);
        }
        // A provider can ignore cooperative Stop while its process is still
        // safely disposable. Cancellation settles the durable turn first;
        // fail-closed session retirement below proves the stronger boundary.
        if (mode === "stop-processes") await this.cancelLiveAgentSessions(agentSessionIds);
        else assertIdleForAutomaticArchive();
        const endedAgents = await Promise.all(
          [...agentSessionIds].map(async (sessionId) => {
            const agentId =
              this.sessionAgent.get(sessionId) ??
              this.agents.sessionAgentId(sessionId);
            if (!agentId) return { sessionId, ended: true };
            // Retain this exact owner even if the gateway clears its routing
            // during teardown. Late prompts and a failed archive retry must
            // not reinterpret the execution as an unmanaged session.
            this.sessionWorkspace.set(sessionId, workspaceId);
            try {
              await this.agents.endSession(agentId, sessionId, {
                failClosed: true,
              });
              return { sessionId, ended: true };
            } catch {
              return { sessionId, ended: false };
            }
          }),
        );
        for (const { sessionId, ended } of endedAgents) {
          if (!ended) continue;
          this.sessionUpdateBatcher.flush(sessionId);
          const conversationId = this.sessionChat.get(sessionId);
          this.router.clearOwner(sessionId);
          this.sessionAgent.delete(sessionId);
          this.sessionMessages.delete(sessionId);
          this.sessionLoadResponses.delete(sessionId);
          this.backgroundWork.ended(sessionId);
          this.detachedProviderBindings.delete(sessionId);
          this.exitedAgentExecutions.delete(sessionId);
          this.releasePromptContext(sessionId);
          this.promptSessions.delete(sessionId);
          this.cancelRequested.delete(sessionId);
          this.steeringReceipts.delete(sessionId);
          this.clearPendingAgentInteractions(sessionId);
          if (
            conversationId &&
            this.conversationExecution.get(conversationId) === sessionId
          ) {
            this.conversationExecution.delete(conversationId);
          }
          this.activityHeartbeat.refresh();
        }
        if (endedAgents.some(({ ended }) => !ended)) {
          throw new GitError({
            code: "GIT_COMMAND_FAILED",
            message: `Couldn't close every agent session using ${worktreePath}`,
            remediation:
              "The workspace remains live. Close its agent sessions, then retry.",
            context: { workspaceId, worktreePath },
          });
        }
        const terminalIds = new Set(
          this.terminals.sessionIds().filter((sessionId) => {
            const terminal = this.terminals.get(sessionId);
            if (!terminal) return false;
            // A resolved owner is authoritative both ways, so a row whose
            // durable binding predates a more-specific nested workspace is
            // excluded here rather than reaped across that boundary.
            const owner = ownerOf(terminal.cwd);
            if (owner) return owner === workspaceId;
            // Unresolvable owner (a legacy row that carried only a raw cwd, or
            // a delete whose workspace row is already gone): fall back to the
            // durable binding, then to raw containment — the same set the PTY
            // filter admits, so every terminal we kill also gets the
            // explicit-close marker and the stale-row prune below.
            return (
              terminal.workspaceId === workspaceId || isUnderRoot(terminal.cwd)
            );
          }),
        );
        if (mode === "stop-processes") {
          await this.stopWorkspaceProcesses(workspaceId, worktreePath, belongsToWorkspace, terminalIds);
        }
        const over = this.commands.under(belongsToWorkspace).filter((sessionId) => mode === "stop-processes" || this.commands.idle(sessionId));
        const shellsGone = over.map((sessionId) => this.pty.waitForExit(sessionId));
        for (const sessionId of over) this.commands.close(sessionId);
        await Promise.all(shellsGone);
        // Natural-exit tabs have no PTY_EXIT left to retire them. Once every
        // live process is confirmed gone, prune those stale rows too so restore
        // cannot surface a restartable terminal from the archived workspace.
        let terminalsChanged = false;
        for (const sessionId of terminalIds) {
          if (mode === "idle-only" && this.pty.has(sessionId)) continue;
          this.explicitlyClosing.delete(sessionId);
          terminalsChanged =
            this.terminals.remove(sessionId) || terminalsChanged;
        }
        if (terminalsChanged) this.broadcastTerminalsChanged();
      },
    );
    this.workspace.setWorkspaceCheckoutWatchSuspender(
      async (_workspaceId, worktreePath) =>
        (await this.gitWatcher?.suspendRoot(worktreePath)) ?? {
          resume() {},
          retire() {},
        },
    );
    this.workspace.setSetupInfoGetter((workspaceId) =>
      this.setup.info(workspaceId),
    );
    this.workspace.setSetupActivityGetter(() =>
      this.setup.hasRepositoryCodeAuthority(),
    );
    this.workspace.setRunActivityGetter(() => this.runs.hasRunningAction());
    // Run tab ops (workspace.runInfo / workspace.startRun / workspace.stopRun)
    // reach the RunManager through the same injected-accessor pattern. All are
    // Repository-task controls are shared with cloud clients; the manager
    // validates their expected workspace owner and uses the selected boundary.
    this.workspace.setRunStarter((args) => {
      // Rowless main-checkout actions have no workspace row, but their
      // repository-task boundary carries the same app-wide Design deny union.
      // The global transition gate therefore applies even when workspaceId is
      // null; otherwise a trunk run could cross after the retirement snapshot
      // and keep the previous immutable owner map alive.
      this.assertWorkspaceProcessStartAllowed(args.workspaceId);
      return this.trackRepositoryCodeAuthorityStart(
        args.workspaceId,
        this.runs.start(args),
      );
    });
    this.workspace.setRunStopper((sessionId, expectedWorkspaceId) =>
      this.runs.stop(sessionId, expectedWorkspaceId),
    );
    this.workspace.setRunInfoGetter((sessionIds, workspaceId) =>
      this.runs.info(sessionIds, workspaceId),
    );
    this.workspace.setRunLogGetter((sessionId, expectedWorkspaceId) =>
      this.runs.log(sessionId, expectedWorkspaceId),
    );
    this.resolver = new CSSResolver(this.root, this.cache);
    this.writer = new CSSFileWriter(this.root, this.cache);

    // The per-process token and Origin allowlist keep websites from driving the
    // Local engine. Sidecar tokens reach Electron only over private fd 3, never
    // env, argv, manifests or logs; standalone engines keep them process-local.
    this.localToken = randomBytes(32).toString("hex");
    this.workspace.setDesignProtocolCapabilityProvider((workspaceId) =>
      createDesignProtocolCapability(this.localToken, workspaceId),
    );
    // Per-worktree Vite ports vary, so authorize the actual renderer origin;
    // packaged renderers use the separately allowed file:// origin.
    const devPort = Number.parseInt(
      process.env.ZEROS_VITE_PORT?.trim() || "",
      10,
    );
    const vitePort = Number.isInteger(devPort) && devPort > 0 ? devPort : 5193;
    const allowedOrigins = isDevRuntime()
      ? [`http://localhost:${vitePort}`, `http://127.0.0.1:${vitePort}`]
      : [];
    this.local = new LocalTransport({
      port: this.portStart,
      portSpan: this.portSpan,
      token: this.localToken,
      allowedOrigins,
      handleHttp: async ({ url }) => {
        const terminalHistory = await readTerminalHistoryResponse(url, this.pty, this.terminals);
        if (terminalHistory) return terminalHistory;
        const parsed = parseDesignProtocolResourcePath(
          url.pathname,
          this.localToken,
        );
        if (!parsed) return null;
        const { workspaceId, resourcePath } = parsed;
        const surface = url.searchParams.get("surface");
        const theme = url.searchParams.get("theme");
        const variant = url.searchParams.get("variant");
        if ((surface !== null && surface !== "1") ||
            (theme !== null && (surface !== "1" || !/^[a-z][a-z0-9_-]{0,63}$/.test(theme))) ||
            (variant !== null && !isDesignComponentVariantName(variant))) return null;
        const resource = await this.workspace.readDesignProtocolResource(
          workspaceId,
          {
            path: resourcePath,
            sourceVersion: url.searchParams.get("v"),
            ...(surface === "1" ? { surface: true, theme } : {}),
            ...(variant !== null ? { variant } : {}),
          },
        );
        if (!resource) return null;
        return {
          status: resource.status,
          headers: resource.headers,
          body: resource.body,
        };
      },
    });
    this.transports = [this.local];
    this.activityHeartbeat = new EngineActivityHeartbeat({
      instance: this.local.instanceNonce,
      stopWhenIdle: true,
      publish: (frame) => {
        this.publishPrivateHostControl(`${JSON.stringify(frame)}\n`);
        this.reportState(frame.needsKeepAwake);
      },
      activeTurns: () => this.activeAgentExecutionCount(),
      workingAgents: () => this.workingChatCount(),
      needsKeepAwake: () => this.agentsNeedKeepAwake(),
    });


    for (const t of this.transports) {
      t.onMessage((client, msg) => {
        // Safety net (gap A): an error escaping a sub-handler — i.e. not already
        // converted to an error response — is relayed to error tracking instead
        // of becoming a silent unhandled rejection.
        return this.handleMessage(msg, client).catch((err) => {
          this.reportEngineError(client, `message:${msg.type}`, err);
        });
      });
      t.onConnect((client) => {
        this.router.register(client);
        void this.handleConnect(client);
      });
      t.onDisconnect((client) => this.handleDisconnect(client));
    }

    // Native agent gateway — spawns agents on demand and fans notifications
    // over the same WebSocket the renderer is already listening on.
    // Credentials never cross this boundary; the agent owns its own auth.
    this.localOrchestration = this.createLocalOrchestration();
    this.handoverLine.hears = { ended: sessionId => this.localOrchestration?.service.elsewhereEnded(sessionId), back: hostId => this.localOrchestration?.service.elsewhereBack(hostId),
      off: () => this.localOrchestration?.service.elsewhereSettled() };
    this.releaseWorkspaceLinkResolver = setWorkspaceLinkResolver(
      (folder) => this.localOrchestration?.service.workspaceLinkForFolder(folder) ?? null,
    );
    const backendOpts: Omit<AgentGatewayOptions, "projectRoot"> = {
      setupNotice: (sessionId, turnId) => {
        const active = this.activePromptContexts.get(sessionId);
        if (!active?.chatId || active.waitedForSetup || active.turnId !== turnId) return "";
        try {
          if (!isFirstChatPrompt(active.chatId, turnId)) return "";
          const id = this.workspaceIdForAgentSession(sessionId);
          const setup = id && this.setup.agentSetup(id, this.workspace.pendingSetup.get(id));
          return setup ? setupPromptNote([setup]) : "";
        } catch {
          // A failed status read must not hold up a message.
          return "";
        }
      },
      ...(this.localRuntimeClocks ? {
        localRuntimeClocks: this.localRuntimeClocks,
        localRuntimeIdle: this.localRuntimeIdle.bind(this),
      } : {}),
      executionBoundary: this.executionBoundary,
      sessionToolFactory: composeAgentSessionToolFactories([new DesignCodeToolAdmissions({
        workspaceTools: (input) => {
          const actor = codeReviewAgentActor(input);
          const scope = actor ? this.workspace.codeReviewAgentScope(input) : null;
          if (!actor || !scope) return null;
          return new CodeReviewAgentTools(scope, {
            resolveReadCwd: (id, remote) => this.workspace.resolveReadCwd(id, remote),
            ownerRoots: () => this.workspace.codeReviewOwnerRoots(),
          }, actor, (workspaceId) => this.router.broadcast(createMessage({
            type: "DB_CHANGED", source: "engine", kinds: ["codeReview"], workspaceIds: [workspaceId],
          })));
        },
        mode: (input) => conversationModePort(input, () =>
          this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["chats"] }))),
        resolveWorkspace: (id) => this.workspace.designAgentWorkspace(id),
        workspaceIdForCwd: (cwd) => this.workspace.workspaceIdForCwd(cwd),
        onChanged: (workspaceId) =>
          this.router.broadcast(
            createMessage({
              type: "DB_CHANGED",
              source: "engine",
              kinds: ["workspaces"],
              workspaceIds: [workspaceId],
            }),
          ),
      }).admit, new AgentControlToolAdmissions({
        resolveWorkspace: (id) => this.workspace.designAgentWorkspace(id),
        browser: {
          configured: () => resolveBrowserServiceConfig() !== null,
          route: (family, workspacePath, repoRoot) =>
            browserRouteForWorkspace(family, workspacePath, repoRoot),
          acquire: (owner) => acquireZerosBrowserToolSession(owner),
          invoke: (request) => invokeZerosBrowserTool(request),
          stop: (browserSessionId) => stopZerosBrowserAction({ browserSessionId }),
        },
        computer: {
          configured: () =>
            process.platform === "darwin" &&
            resolveAgentControlServiceConfig() !== null,
          route: (family, workspacePath, repoRoot) =>
            computerUseRouteForWorkspace(family, workspacePath, repoRoot),
          invoke: (request, signal) => invokeZerosComputerTool(request, { signal }),
          release: (owner, reason) => releaseZerosComputerUse(owner, reason),
        },
        device: {
          configured: () =>
            process.platform === "darwin" &&
            resolveAgentControlServiceConfig() !== null,
          route: (family, workspacePath, repoRoot) =>
            deviceToolRouteForWorkspace(family, workspacePath, repoRoot),
          invoke: (request, signal) => invokeZerosDeviceTool(request, { signal }),
          release: (owner, reason) => releaseZerosDeviceUse(owner, reason),
        },
        binDir: () => this.localCliBinDir,
      }).admit, this.createWorkspaceReadToolAdmissions().admit,
      (input) => this.localOrchestration?.admissions.admit(input) ?? Promise.resolve(null)]),
      // Permission requests reach the owning chat's people. Local
      // orchestration agents may only deny explicit gates, and unanswered
      // gates time out as denials.
      personAnswersPermissions: true,
      events: {
        onBoundaryStatusChanged: (agentId, executionId, status) => {
          if (this.sessionAgent.get(executionId) !== agentId) return;
          this.routeSessionScoped(
            executionId,
            createMessage({
              type: "AGENT_BOUNDARY_STATUS_CHANGED",
              source: "engine",
              agentId,
              executionId,
              status,
              ...(this.sessionChat.get(executionId)
                ? { chatId: this.sessionChat.get(executionId) }
                : {}),
            }),
          );
        },
        onBoundaryPortsChanged: (agentId, executionId, snapshot) => {
          // The observer is attached during boundary preparation, before the
          // execution route is intentionally published. Suppress that initial
          // callback (the create/load response carries the exact snapshot) so
          // an unowned provisional execution can never broadcast to peers.
          if (this.sessionAgent.get(executionId) !== agentId) return;
          this.routeSessionScoped(
            executionId,
            createMessage({
              type: "AGENT_BOUNDARY_PORTS_CHANGED",
              source: "engine",
              agentId,
              executionId,
              snapshot,
              ...(this.sessionChat.get(executionId)
                ? { chatId: this.sessionChat.get(executionId) }
                : {}),
            }),
          );
        },
        onProviderQuotaUpdated: (agentId, quota) => {
          // Provider quotas are account-scoped host diagnostics, not shared
          // conversation state. Never expose them to relay/cloud clients.
          // A null push intentionally invalidates a stale account snapshot.
          this.router.broadcastLocal(
            createMessage({
              type: "AGENT_PROVIDER_QUOTA_UPDATED",
              source: "engine",
              agentId,
              quota,
            }),
          );
        },
        onToolInput: (agentId, sessionId, event) => {
          // Local Design drafts only; a cloud worker never constructs this.
          if (this.sessionAgent.get(sessionId) !== agentId) return;
          this.designAgentActivity?.observeToolInput(sessionId, event);
        },
        onSessionUpdate: (
          agentId: string,
          notification: SessionNotification,
        ) => {
          if (
            notification.executionId &&
            notification.executionId !== notification.sessionId
          ) {
            console.warn(
              `[agents] ${agentId} emitted mismatched execution routes; update dropped`,
            );
            return;
          }
          if (
            (notification.update.sessionUpdate === "provider_binding_update" ||
              notification.update.sessionUpdate ===
                "provider_binding_detached") &&
            notification.update.providerBinding.providerId !== agentId
          ) {
            console.warn(
              `[agents] ${agentId} emitted another provider's binding; update dropped`,
            );
            return;
          }
          // Route the stream to the client that owns this session — not every
          // device. (Falls back to broadcast for an unowned session.)
          const executionId =
            notification.executionId ?? notification.sessionId;
          const executionAgentId = this.sessionAgent.get(executionId);
          // Admission registers the route before provider I/O. Once retired,
          // late output (including native identity) has no conversation owner.
          if (!executionAgentId) return;
          if (executionAgentId && executionAgentId !== agentId) {
            console.warn(
              `[agents] ${agentId} emitted an update for ${executionAgentId}'s execution; update dropped`,
            );
            return;
          }
          const normalizedNotification = {
            ...notification,
            executionId,
            sessionId: executionId,
          };
          if (isQuietProviderUpdate(normalizedNotification.update)) {
            this.sessionUpdateBatcher.push(agentId, normalizedNotification, true);
            return;
          }
          if (notification.update.sessionUpdate === "turn_usage_update") {
            try {
              const update = notification.update;
              const chatId = this.sessionChat.get(executionId);
              const currentExecution = chatId ? this.conversationExecution.get(chatId) : undefined;
              if (!chatId || executionAgentId !== agentId || (currentExecution && currentExecution !== executionId) ||
                  !updateTurnUsage(chatId, update.turnId, agentId, update.usage, executionId)) return;
              const usage = getTurnRow(chatId, update.turnId)?.usage;
              if (usage) normalizedNotification.update = { ...update, usage };
            } catch (error) {
              console.warn("[agents] could not persist turn usage", error);
              return;
            }
          }
          if (notification.update.sessionUpdate === "session_config_options_update") {
            this.sessionLoadResponses.set(executionId, { ...this.sessionLoadResponses.get(executionId), configOptions: notification.update.configOptions, configRevision: notification.update.configRevision });
          }
          if (notification.update.sessionUpdate === "current_model_update") {
            const update = notification.update;
            const chatId = this.sessionChat.get(executionId);
            const chat = chatId ? getChat(chatId) : null;
            // Preserve a later explicit selection and every unrelated chat
            // field. Persist before delivery, including with no UI connected.
            // Only a curated catalog model can become the chat's model.
            if (chat && chat.agentId === agentId && executionAgentId === agentId && (!chat.model || chat.model === update.previousModel) &&
                isCuratedModel(agentId, update.model)) {
              upsertChat({ ...chat, model: update.model, updatedAt: Date.now() });
              this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["chats"] }));
            }
          }
          if (notification.update.sessionUpdate === "background_tasks_update" && executionAgentId) {
            const previous = this.sessionLoadResponses.get(executionId)?.backgroundTasks;
            this.sessionLoadResponses.set(executionId, {
              ...this.sessionLoadResponses.get(executionId),
              backgroundTasks: notification.update,
            });
            this.backgroundWork.reported(executionId, notification.update, (id) => this.workspaceIdForAgentSession(id));
            const checkpoint = this.latestTurnCheckpoints.get(executionId);
            const activeTasks = notification.update.tasks;
            const ended = previous?.tasks.filter(task => !activeTasks.some(next => next.taskId === task.taskId));
            if (checkpoint && ended?.length) {
              checkpoint.observeBackgroundChanges =
                (checkpoint.observeBackgroundChanges ?? true) && this.canObserveBackgroundFiles(checkpoint);
              const paths = checkpoint.backgroundPaths ??= new Set();
              for (const task of ended) {
                if (task.taskType !== "local_bash" || !task.command) continue;
                for (const file of backgroundWritePathsFromShellCommand(task.command, checkpoint.folder, checkpoint.root)) {
                  paths.add(file.path);
                }
              }
              if (checkpoint.finishing || this.activePromptContexts.get(executionId)?.turnId !== checkpoint.turnId) {
                const refresh = (checkpoint.backgroundRefresh ?? checkpoint.finishing ?? Promise.resolve())
                  .then(() => this.refreshBackgroundTurn(checkpoint));
                checkpoint.backgroundRefresh = refresh;
              }
            }
            this.activityHeartbeat.refresh();
          }
          if (notification.update.sessionUpdate === "current_mode_update") {
            const cached = this.sessionLoadResponses.get(executionId);
            if (cached?.modes) {
              this.sessionLoadResponses.set(executionId, {
                ...cached,
                modes: {
                  ...cached.modes,
                  currentModeId: notification.update.currentModeId,
                },
              });
            }
          }
          if (notification.update.sessionUpdate === "provider_binding_update") {
            const detachedBinding =
              this.detachedProviderBindings.get(executionId);
            if (
              detachedBinding &&
              sameProviderBinding(
                detachedBinding,
                notification.update.providerBinding,
              )
            ) {
              console.warn(
                `[agents] ${agentId} emitted a binding update for an already-deleted provider reference; update dropped`,
              );
              return;
            }
            if (detachedBinding) {
              this.detachedProviderBindings.delete(executionId);
            }
            const cached = this.sessionLoadResponses.get(executionId) ?? {};
            this.sessionLoadResponses.set(executionId, {
              ...cached,
              providerBinding: notification.update.providerBinding,
              ...(notification.update.resumedFresh ? { resumedFresh: true } : {}),
              ...(notification.update.providerMetadata
                ? { providerMetadata: notification.update.providerMetadata }
                : {}),
            });
            this.persistProviderIdentityForChat(
              this.sessionChat.get(executionId),
              agentId,
              notification.update.providerBinding,
              notification.update.providerMetadata,
            );
          }
          if (
            notification.update.sessionUpdate === "provider_binding_detached"
          ) {
            const detachedBinding = notification.update.providerBinding;
            const cached = this.sessionLoadResponses.get(executionId);
            if (
              cached?.providerBinding &&
              !sameProviderBinding(cached.providerBinding, detachedBinding)
            ) {
              console.warn(
                `[agents] ${agentId} emitted a stale binding detachment; update dropped`,
              );
              return;
            }
            const chatId = this.sessionChat.get(executionId);
            const persistedBinding = chatId
              ? coerceProviderBinding(getChat(chatId)?.providerBinding)
              : null;
            if (
              persistedBinding &&
              !sameProviderBinding(persistedBinding, detachedBinding)
            ) {
              console.warn(
                `[agents] ${agentId} emitted a detachment older than the persisted binding; update dropped`,
              );
              return;
            }
            this.detachedProviderBindings.set(executionId, detachedBinding);
            if (cached) {
              const next = { ...cached };
              delete next.providerBinding;
              delete next.providerMetadata;
              this.sessionLoadResponses.set(executionId, next);
            }
            let cleared = false;
            if (chatId) {
              try {
                cleared = clearChatProviderIdentity(
                  chatId,
                  agentId,
                  detachedBinding,
                );
              } catch (err) {
                console.warn(
                  `[agents] failed to detach provider binding for chat ${chatId}: ` +
                    (err instanceof Error ? err.message : String(err)),
                );
              }
            }
            if (cleared) {
              this.broadcast(
                createMessage({
                  type: "DB_CHANGED",
                  source: "engine",
                  kinds: ["chats"],
                }),
              );
            }
          }
          if (notification.update.sessionUpdate !== "turn_usage_update") this.touchActivePrompt(executionId);
          // A finished Design edit refreshes the Local canvas now, and a
          // streaming draft settles; see design/agent-drafts.ts.
          if (executionAgentId === agentId)
            this.designAgentActivity?.observeSessionUpdate(executionId, normalizedNotification.update);
          this.sessionUpdateBatcher.push(agentId, normalizedNotification, true);
        },
        onPermissionRequest: (
          agentId: string,
          permissionId: string,
          request: RequestPermissionRequest,
        ) => {
          const sessionId = request.sessionId;
          this.sessionUpdateBatcher.flush(sessionId);
          this.touchActivePrompt(sessionId);
          this.pendingPermissionRequests.set(permissionId, {
            turnId: this.activePromptContexts.get(sessionId)?.turnId ?? null,
            expiresAt: Date.now() + PERMISSION_RESPONSE_TIMEOUT_MS,
            agentId,
            request,
          });
          // Record which client owns this prompt so only it (or a local host)
          // can answer — a relay client must not approve another's tool call.
          const owner = this.router.ownerOf(sessionId);
          if (owner) this.permissionOwner.set(permissionId, owner);
          this.routeSessionScoped(
            sessionId,
            createMessage({
              type: "AGENT_PERMISSION_REQUEST",
              source: "engine",
              agentId,
              permissionId,
              request: request as never,
            }),
          );
          this.localCardOpened({ id: permissionId, type: "permission", agentId, executionId: sessionId, permission: request });
        },
        onPermissionSettled: (
          agentId: string,
          permissionId: string,
          sessionId: string,
        ) => {
          this.touchActivePrompt(sessionId);
          this.permissionOwner.delete(permissionId);
          const pending = this.pendingPermissionRequests.get(permissionId);
          const prompt = this.activePromptContexts.get(sessionId);
          if (prompt && pending && isPlanReview(pending.request)) {
            // SDK teardown can settle its gate before rejecting the prompt.
            (prompt.settledPlanRequests ??= new Map()).set(permissionId, pending);
          }
          // Twin of onQuestionSettled: this hook fires for EVERY way a resolver
          // dies (response, timeout, abort, rebuilt-SDK re-arm), so it is what
          // keeps the replay set honest. Without it a timed-out permission would
          // be re-sent to the next renderer as a card nothing can answer — the
          // exact failure replayPendingAgentInteractions exists to prevent.
          this.pendingPermissionRequests.delete(permissionId);
          this.localRuntimeClocks?.changed(sessionId);
          this.routeSessionScoped(
            sessionId,
            createMessage({
              type: "AGENT_PERMISSION_SETTLED",
              source: "engine",
              agentId,
              permissionId,
              executionId: sessionId,
              sessionId,
              ...this.localAnsweredBy(permissionId),
            }),
          );
          this.localChatChanged(sessionId);
        },
        onQuestionRequest: (
          agentId: string,
          questionId: string,
          request: QuestionRequest,
        ) => {
          const sessionId = request.sessionId;
          this.sessionUpdateBatcher.flush(sessionId);
          this.touchActivePrompt(sessionId);
          const turnId = this.activePromptContexts.get(sessionId)?.turnId ?? null;
          const chatId = this.sessionChat.get(sessionId);
          if (request.blocking && chatId && this.localOrchestration?.service.reportsToAgent(chatId, "question")) {
            request = { ...request, localAlertAt: localQuestionAlertAt(Date.now()) };
          }
          this.pendingQuestionRequests.set(questionId, { agentId, request, turnId });
          const owner = this.router.ownerOf(sessionId);
          if (owner) this.questionOwner.set(questionId, owner);
          this.routeSessionScoped(
            sessionId,
            createMessage({
              type: "AGENT_QUESTION_REQUEST",
              source: "engine",
              agentId,
              questionId,
              request: request as never,
            }),
          );
          this.localCardOpened({ id: questionId, type: "question", agentId, executionId: sessionId, question: request });
        },
        onQuestionSettled: (
          agentId: string,
          questionId: string,
          sessionId: string,
          outcome: QuestionOutcome,
        ) => {
          this.touchActivePrompt(sessionId);
          // The engine resolver is gone (timeout / abort / answered elsewhere) —
          // any late AGENT_QUESTION_RESPONSE for this id is a no-op, so the
          // owner entry is dead weight either way.
          this.questionOwner.delete(questionId);
          this.pendingQuestionRequests.delete(questionId);
          this.localRuntimeClocks?.changed(sessionId);
          this.routeSessionScoped(
            sessionId,
            createMessage({
              type: "AGENT_QUESTION_SETTLED",
              source: "engine",
              agentId,
              questionId,
              outcome: outcome as never,
              ...this.localAnsweredBy(questionId),
            }),
          );
          this.localChatChanged(sessionId);
        },
        onAgentStderr: (agentId: string, line: string) => {
          this.broadcast(
            createMessage({
              type: "AGENT_AGENT_STDERR",
              source: "engine",
              agentId,
              line,
            }),
          );
        },
        onAgentExit: (
          agentId: string,
          code: number | null,
          signal: string | null,
          sessionId?: string | null,
        ) => {
          this.sessionUpdateBatcher.flush(sessionId ?? undefined);
          const exited = createMessage({
            type: "AGENT_AGENT_EXITED",
            source: "engine",
            agentId,
            ...(sessionId ? { executionId: sessionId } : {}),
            sessionId: sessionId ?? null,
            code,
            signal: signal ? String(signal) : null,
          });
          if (!sessionId) {
            this.broadcast(exited);
            return;
          }
          // Route while ownership/workspace tags still exist, then retire the
          // dead execution. Keeping an idle provider exit in these maps makes a
          // later chat reopen "re-adopt" a route the gateway can no longer run.
          if (!this.stoppingLocalPlans.has(sessionId)) {
            this.dismissPendingLocalPlans("dismissed when the agent exited", sessionId);
          }
          this.routeSessionScoped(sessionId, exited);
          const promptStillSettling = this.activePromptContexts.has(sessionId);
          if (promptStillSettling) {
            this.exitedAgentExecutions.add(sessionId);
            this.sessionAgent.delete(sessionId);
            const conversationId = this.sessionChat.get(sessionId);
            if (
              conversationId &&
              this.conversationExecution.get(conversationId) === sessionId
            ) {
              this.conversationExecution.delete(conversationId);
            }
            void this.agents.endSession(agentId, sessionId).catch(() => {});
            return;
          }
          this.clearAgentExecutionRoute(sessionId, {
            preservePrompt: false,
          });
          void this.agents.endSession(agentId, sessionId).catch(() => {});
        },
      },
    };

    this.agents = services.providers(backendOpts);
    this.agents.setMcpCallers(this.mcpCallers);
    this.agents.setMcpLauncher((servers, cwd, env, workspaceId, signal) => {
      const row = workspaceId ? getWorkspaceById(workspaceId) : undefined;
      return this.launchedMcp.resolve(servers, cwd, env, workspaceId ?? cwd, row?.repoRoot ?? cwd, Boolean(row?.organizationId), signal);
    });
    this.agents.setMcpStartReporter(({ started, unavailable }) => {
      this.mcpServerLogs.started(started);
      for (const server of unavailable) this.mcpServerLogs.recordFailure(server.name, server.detail);
    });
    this.agents.setOrganizationMcpResolver((id, env, signal, local, delivery) => this.organizationMcp.resolve(id, env, signal, local, delivery));
    this.agents.setLocalChatMcpOrganization(getLocalChatMcpOrganizationId);
    this.agents.setMcpServerRoutes(this.mcpServerRoutes);
    this.agents.setScopedMcpGateway(async (root, backends) => {
      const gateway = await this.projectMcpGateway(root, backends);
      return gateway ? { url: gateway.url, authorization: gateway.authorization } : null;
    });
    // A chat's Tools list names the servers its gateway fronts and signs in to them.
    this.agents.setMcpGatewayLookup((url) => {
      const gateway = this.scopedMcpGateways.byUrl(url) ?? (this.mcpGateway?.running && this.mcpGateway.url === url ? this.mcpGateway : undefined);
      return gateway ? mcpGatewayChatView(gateway) : undefined;
    });
    this.agents.setMcpSecretResolver((servers, env) => this.fillSavedMcpValues(servers, env));
    this.loadMcpRegistry(); // boot-load; re-run by the settings watcher on edit

    const engineStartTime = Date.now();
    this.local.setInfoProvider(() => ({
      version: VERSION,
      uptime: Date.now() - engineStartTime,
      connections: this.local.connectionCount,
      stats: this.cache.stats(),
    }));
  }

  /** Fills each command server's saved variables from the vault into `env`
   *  (by its alias); throws when one is gone. */
  private fillSavedMcpValues(servers: readonly McpServerRegistration[], env: Record<string, string>): void {
    const vault = this.ensureMcpVault();
    for (const server of servers) {
      if (server.transport !== "stdio" || !server.credentialKey) continue;
      const saved = vault.readEntry(server.credentialKey)?.env;
      for (const [name, alias] of Object.entries(server.envFromEnv ?? {})) {
        const value = saved?.[name];
        if (value === undefined) throw new McpServerStartError(`The saved variable ${name} is unavailable. Edit the server to enter it again.`);
        env[alias] = value;
      }
    }
  }

  /** (Re)load the unified MCP registry from the resolved (user-level, global)
   *  settings — "configure once → all agents". resolveMcpServers() (no args)
   *  reads only ~/.zeros (+ managed), so this is the machine-wide set every
   *  workspace inherits; the per-session path re-resolves with the repo cwd.
   *  Called at boot
   *  AND by the settings watcher, so a hand-edit of ~/.zeros/settings.toml (or
   *  the Customize → MCP surface) reaches each agent's NEXT session with no
   *  restart. Best-effort: a malformed file never blocks boot or a reload. */
  private loadMcpRegistry(): void {
    try {
      // resolveMcpServers() (no args) composes user + managed PER-LAYER and
      // concatenates (first-wins), matching the per-session resolution exactly.
      // mcpServersFromSettings(effective) read the MERGED doc, where mcp.servers
      // replaces whole — so a managed layer declaring mcp.servers would have
      // dropped every user server. This keeps boot ≡ per-session.
      this.agents.setMcpServers(resolveMcpServers().servers);
    } catch (err) {
      console.warn(
        "[agents] MCP registry load failed (keeping the previous registry):",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /** Start the MCP gateway if the user-level settings declare any auth:"oauth"
   *  backend, and tell the agent gateway its URL so it's injected into sessions.
   *  Best-effort — a failure leaves agents running without the gateway. */
  private async startGateway(): Promise<void> {
    try {
      const { gatewayBackends } = resolveMcpServers();
      if (gatewayBackends.length === 0) {
        this.gatewayError = null; // nothing to front — not an error state
        return;
      }
      // base+8 = the gateway's MCP server; base+9 = the OAuth loopback redirect.
      // Both sit just past the engine's port-walk range [base, base+7]. Derived
      // from THIS engine's own base (this.port), not engineBasePort(), so a
      // per-worktree dev instance whose base was overridden gets its gateway ports
      // inside its OWN disjoint block instead of colliding with the default one.
      const gw = new McpGateway({
        port: this.port + ENGINE_PORT_SPAN,
        callbackPort: this.port + ENGINE_PORT_SPAN + 1,
        callback: this.ensureMcpCallback(),
        vault: this.ensureMcpVault(),
        clientMetadataOrigin: this.mcpClientOrigin(),
        ...this.mcpGatewayOptions(),
      });
      this.startingMcpGateway = gw;
      try {
        await gw.start(gatewayBackends);
      } finally {
        if (this.startingMcpGateway === gw) this.startingMcpGateway = null;
      }
      if (this.mcpGatewayRetired) {
        await gw.stop();
        return;
      }
      this.mcpGateway = gw;
      this.gatewayError = null;
      this.agents.setGatewayServer({ url: gw.url, authorization: gw.authorization }, () => gw.catalogRevision);
      console.log(
        `[Zeros] MCP gateway on ${gw.url} fronting ${gatewayBackends.length} backend(s): ` +
          gw
            .getStatuses()
            .map((s) => `${s.name}(${s.state})`)
            .join(", "),
      );
    } catch (err) {
      this.gatewayError = err instanceof Error ? err.message : String(err);
      console.warn("[Zeros] MCP gateway failed to start:", this.gatewayError);
    }
  }

  /** Re-resolve the gateway's backend set on a settings change (fire-and-forget;
   *  the agent-facing endpoint stays stable so live sessions aren't dropped).
   *  Starts the gateway if a backend was just added. Removing the last backend
   *  publishes an empty catalog to existing clients; engine shutdown owns the
   *  listener's lifetime. New sessions omit an empty gateway. Unforced reloads
   *  (settings file changes) keep an unchanged backend set: reconnecting would
   *  cancel the sign-in Save & connect starts right after its own write. */
  private reloadGateway(force = true): void {
    // Serialize onto the chain: re-read this.mcpGateway AFTER each await so two
    // queued reloads can never both construct a gateway on the fixed port.
    const run = async () => {
      try {
        const { gatewayBackends } = resolveMcpServers();
        if (!force && this.gatewayError === null && this.mcpGateway && sameGatewayBackends(this.mcpGateway.backends, gatewayBackends)) return;
        if (gatewayBackends.length === 0) {
          if (this.mcpGateway) {
            await this.mcpGateway.reload([]);
            this.agents.setGatewayServer(null);
          }
          this.gatewayError = null;
          return;
        }
        if (!this.mcpGateway) {
          await this.startGateway();
        } else {
          await this.mcpGateway.reload(gatewayBackends);
          const gw = this.mcpGateway;
          this.agents.setGatewayServer({ url: gw.url, authorization: gw.authorization }, () => gw.catalogRevision);
          this.gatewayError = null;
        }
      } catch (err) {
        this.gatewayError = err instanceof Error ? err.message : String(err);
        console.warn("[Zeros] MCP gateway reload failed:", this.gatewayError);
      }
    };
    const refresh = async () => {
      await run();
      for (const root of this.scopedMcpGateways.roots().filter(root => !root.startsWith("organization:"))) {
        try { await this.scopedMcpGateways.get(root, (await resolveMcpServersForRepo(root)).gatewayBackends, force); }
        catch { /* A scoped failure is reported by that project’s next operation. */ }
      }
      // An organization's Local workspace gateway also fronts This computer's sign-in servers (D91).
      await this.organizationMcp.refreshLocal(async root => organizationLocalServers(await resolveMcpServersForRepo(root)), force);
      // And a removed direct server leaves running chats' routes (D39).
      await this.agents.refreshLocalMcpRoutes().catch(() => {});
    };
    this.gatewayReloadChain = this.gatewayReloadChain.then(refresh, refresh);
  }

  /** The engine-level OAuth token vault, created on first use and seeded from the
   *  host's durable store (safeStorage) — pushed over stdin as `host.mcpVault`
   *  before this ran (buffered in `mcpVaultSeed`). Its onChange persists every
   *  mint/refresh/clear back to the host via the control fd, so tokens survive an
   *  engine restart. One vault for the whole process: removing and re-adding
   *  gateway backends keeps their live tokens. */
  private ensureMcpVault(): OAuthVault {
    if (!this.mcpVault) {
      this.mcpVault = new OAuthVault(() => {
        this.pendingVaultRevision = ++this.vaultRevision;
        this.scheduleVaultPersist();
      });
      if (this.mcpVaultSeed) {
        this.mcpVault.restore(this.mcpVaultSeed);
        this.mcpVaultSeed = null;
      }
    }
    return this.mcpVault;
  }

  /** Hold background vault persists while an acknowledged snapshot is in flight; returns the release. */
  private holdMcpVaultPersist(): () => void {
    this.vaultTransactionCount++;
    if (this.vaultPersistTimer) { clearTimeout(this.vaultPersistTimer); this.vaultPersistTimer = null; }
    return () => { this.vaultTransactionCount--; this.scheduleVaultPersist(); };
  }

  private async persistExplicitSave(snapshot: VaultSnapshot): Promise<void> {
    try {
      await this.vaultConfirmation.persist(snapshot);
    } catch (error) {
      // It may have been stored all the same, so the state in use has to follow it.
      // An independent engine may only stop with nothing pending, so there only changes count.
      if (!this.independent) this.pendingVaultRevision = ++this.vaultRevision;
      throw error;
    }
  }

  /** With the local store on (dev and Alpha), move This computer MCP servers from
   *  TOML into zeros.db once, then re-resolve so sessions and gateways read
   *  the store. Off, or after a refused vault write, TOML stays the source. */
  private async importMcpServersOnce(): Promise<void> {
    if (!mcpLocalStoreEnabled()) return;
    try {
      const report = await importMcpServersFromToml({
        vault: this.ensureMcpVault(),
        vaultSeeded: () => this.mcpVaultSeeded,
        persist: (snapshot) => this.persistExplicitSave(snapshot),
        holdVaultPersist: () => this.holdMcpVaultPersist(),
        // Gateways move to the account keys before the import carries over any refresh that landed on an old key.
        afterImport: async () => {
          this.loadMcpRegistry();
          this.reloadGateway();
          await this.gatewayReloadChain;
          this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["settings"] }));
        },
      });
      if (report.status === "blocked") {
        // Once per boot, each reason by server and name (never a value), so a name that only looks secret is findable.
        console.warn(`[Zeros] MCP import is waiting: ${report.blocked.length} settings item(s) need attention; settings files stay in use.`);
        for (const { layer, server, kind, key } of report.secretNames)
          console.warn(`[Zeros] MCP import waiting: ${layer} server "${server}" ${kind} ${key} could not move to the vault; edit it in the settings file or Customize.`);
        return;
      }
      if (report.status !== "imported") return;
      console.log(
        `[Zeros] MCP servers imported: ${report.servers} server(s), ${report.vaultCopies} credential copy(ies), ${report.movedKeys.length} key(s) moved from settings files to the vault, ${report.vaultRecopies} refreshed copy(ies), ${report.notes.length} note(s)`,
      );
      // Told once: the import commits once, and only that run reports these. Names only, never folders or values.
      for (const notice of report.repositoryNotices)
        console.log(`[Zeros] MCP servers a worktree set for itself now apply to its whole repository: ${notice.servers.join(", ")}`);
      // D11, D68, D60: one notice each, shown once in a window (servers moved, keys moved, worktree choices).
      recordMcpImportNotices(report, userSettingsPath());
      if (report.vaultRecopyFailed) console.warn("[Zeros] MCP import: a sign-in refreshed during the import could not be saved to its account; sign in again if asked.");
    } catch (error) {
      console.warn("[Zeros] MCP import failed; settings files stay in use:", error instanceof Error ? error.message : String(error));
    }
  }

  /** D50: delete This computer servers removed more than MCP_RESTORE_WINDOW_MS
   *  ago, with their saved keys and sign-ins, once the host's vault has arrived
   *  (deleting earlier would persist over it). A failure is retried next start. */
  private async purgeRemovedMcpServers(): Promise<void> {
    try {
      await this.mcpVaultSeeded;
      const purged = await purgeExpiredMcpServers({
        vault: () => this.ensureMcpVault(),
        persist: (snapshot) => this.persistExplicitSave(snapshot),
        holdVaultPersist: () => this.holdMcpVaultPersist(),
      });
      if (purged.length) console.log(`[Zeros] Deleted ${purged.length} removed MCP server(s) past the 30-day restore window, with their saved keys.`);
    } catch (error) {
      console.warn("[Zeros] Could not delete removed MCP servers past the restore window; will retry next start:", error instanceof Error ? error.message : String(error));
    }
  }

  /** Coalesce a burst of vault writes (e.g. a refresh that rotates several
   *  tokens) into one control-fd message. A new change doesn't wait for the
   *  pause after a failed save. */
  private scheduleVaultPersist(pause?: number): void {
    if (this.pendingVaultRevision === undefined || !this.hasDesktop()) return;
    if (this.vaultSaving || this.vaultTransactionCount) return;
    if (this.vaultPersistTimer && (pause || !this.vaultPausing)) return;
    clearTimeout(this.vaultPersistTimer ?? undefined);
    this.vaultPausing = pause !== undefined;
    this.vaultPersistTimer = setTimeout(() => {
      this.vaultPersistTimer = null;
      void this.saveVaultInBackground();
    }, pause ?? 250);
    this.vaultPersistTimer.unref();
  }

  /** One at a time: explicit saves need the other places for a confirmation. */
  private async saveVaultInBackground(): Promise<void> {
    const revision = this.pendingVaultRevision;
    this.vaultSaving = true;
    const saved = await this.flushVaultPersist(false).then(() => true, () => false);
    this.vaultSaving = false;
    if (saved) this.scheduleVaultPersist();
    else this.retryVaultPersist(this.pendingVaultRevision !== revision);
  }

  private retryVaultPersist(changed = false): void {
    if (this.pendingVaultRevision === undefined || !this.hasDesktop() || this.teardown || this.mcpGatewayRetired) return;
    if (!this.vaultSaveFailures++) console.warn("[Zeros] The sign-ins of connected services could not be stored yet; trying again.");
    if (changed) return this.scheduleVaultPersist();
    const pause = Math.min(5000 * 2 ** (this.vaultSaveFailures - 1), 300_000);
    // Until the stored sign-ins arrive, this vault may hold less than the desktop does.
    void this.mcpVaultSeeded.then(() => this.scheduleVaultPersist(pause));
  }

  /** Ask the host to persist the current vault to safeStorage. Written to the
   *  dedicated control fd (ZEROS_CONTROL_FD) — a private engine→host pipe the host
   *  never logs and the relay never sees, so the plaintext token blob stays off
   *  stdout/main.log AND off the renderer. The pipe keeps the order, so a
   *  snapshot sent later is also stored later, whatever happens to its answer. */
  private async flushVaultPersist(limited = true): Promise<void> {
    const revision = this.pendingVaultRevision;
    if (!this.mcpVault || this.vaultTransactionCount || revision === undefined) return;
    await this.vaultConfirmation.persist(this.mcpVault.snapshot(), limited);
    this.vaultSaveFailures = 0;
    if (this.pendingVaultRevision === revision) this.pendingVaultRevision = undefined;
  }

  private async checkpointProfile(): Promise<void> {
    flushStreamingChatMessages();
    if (this.vaultTransactionCount) throw new Error("An encrypted save is in progress.");
    if (this.pendingVaultRevision === undefined) return;
    if (this.vaultPersistTimer) {
      clearTimeout(this.vaultPersistTimer);
      this.vaultPersistTimer = null;
    }
    try {
      await this.flushVaultPersist();
    } catch (error) {
      this.retryVaultPersist();
      throw error;
    }
    if (this.pendingVaultRevision !== undefined || this.vaultTransactionCount)
      throw new Error("The latest encrypted save has not been confirmed.");
  }

  static async prepareSidecarHandoff(
    engine: ZerosEngine,
    confirmed: (snapshot: VaultSnapshot) => Promise<boolean>,
    stop: () => void,
  ): Promise<"busy" | "stopping" | { error: unknown }> {
    if (!ZerosEngine.isIdleForHandoff(engine)) return "busy";
    const checkpoint = async (): Promise<() => boolean> => {
      const seeded = await Promise.race([
        engine.mcpVaultSeeded.then(() => true),
        new Promise<boolean>(resolve => setImmediate(() => resolve(false))),
      ]);
      if (engine.mcpVault && !seeded) throw new Error("Vault unavailable");
      await engine.checkpointProfile();
      const vault = engine.mcpVault;
      if (!vault) return () => !engine.mcpVault && !engine.vaultTransactionCount;
      if (!seeded || engine.vaultTransactionCount) throw new Error("Vault unavailable");
      const snapshot = vault.snapshot();
      const unchanged = () => engine.mcpVault === vault && !engine.vaultTransactionCount &&
        engine.pendingVaultRevision === undefined && isDeepStrictEqual(snapshot, vault.snapshot());
      try {
        if (!await confirmed(snapshot)) {
          if (!unchanged()) return () => false;
          await engine.vaultConfirmation.persist(snapshot);
        }
        return unchanged;
      } catch (error) {
        // A change made meanwhile is saved the ordinary way.
        engine.scheduleVaultPersist();
        throw error;
      }
    };

    let unchanged: () => boolean;
    try {
      unchanged = await checkpoint();
    } catch (error) {
      return { error };
    }
    // Retire admission and begin shutdown before another request can run.
    if (!ZerosEngine.isIdleForHandoff(engine) || !unchanged()) return "busy";
    engine.local.replaceDesktopAuthority(randomBytes(32).toString("hex"), []);
    stop();
    return "stopping";
  }

  private publishLocalAuthorityToHost(): void {
    this.publishPrivateHostControl(
      engineLocalAuthorityControlLine(this.localToken),
    );
  }

  /** Reachable only over the authenticated profile channel, never via a
   * renderer message. The engine and its turns outlive the desktop lease. */
  desktopEndpoint(ownMac?: (message: unknown, write: (line: string) => void, ports: LocalEnginePorts) => void,
    stateChanged?: (state: { attached: boolean; working: boolean }) => void) {
    if (!this.independent || !this.running) throw new Error("No independent engine is ready.");
    this.stateChanged = stateChanged;
    return {
      port: this.actualPort,
      instance: this.local.instanceNonce,
      prepareShutdown: () => this.checkpointProfile(),
      isIdle: () => this.isProfileIdle(),
      attach: (write: (line: string) => void, access: DesktopAccess): DesktopController => {
        if (!this.running || this.desktopWrite) throw new Error("Desktop already attached.");
        const port = access.vitePort ?? 5193;
        this.localToken = randomBytes(32).toString("hex");
        this.local.replaceDesktopAuthority(this.localToken, isDevRuntime()
          ? [`http://localhost:${port}`, `http://127.0.0.1:${port}`] : []);
        replaceBrowserHost(access.browserUrl, access.browserToken);
        replaceAgentControlHost(access.controlUrl, access.controlToken);
        setDesignCaptureConfig(resolveDesignCaptureConfig({
          url: access.captureUrl, token: access.captureToken, renderer: access.renderer, recorder: access.recorder,
        }) ?? undefined);
        this.desktopAdmission = new AbortController();
        this.desktopWrite = write;
        const detach = () => {
          if (this.desktopWrite !== write) return;
          this.desktopWrite = undefined;
          cancelLoginShellRefresh();
          this.desktopAdmission?.abort();
          this.localToken = randomBytes(32).toString("hex");
          this.local.replaceDesktopAuthority(this.localToken, []);
          replaceBrowserHost();
          replaceAgentControlHost();
          setDesignCaptureConfig(undefined);
          this.mcpHost.reset();
          this.handoverLine.reset();
          this.vaultConfirmation.close();
          clearDesktopCredentials();
          detachGithubCredential();
          setAgentControlAvailability({ zerosBrowser: false, computerUse: false, simulators: false, localOrchestration: false });
          this.pullRequests?.stop();
          this.reportState();
        };
        this.pullRequests?.start();
        this.reportState();
        try { write(engineLocalAuthorityControlLine(this.localToken)); }
        catch (error) { detach(); throw error; }
        return {
          accept: line => {
            if (this.desktopWrite !== write) return;
            if (this.running && ownMac && this.localOrchestration && line.startsWith('{"type":"host.mac')) {
              const message = JSON.parse(line);
              if (["host.macAccess", "host.macAnswer", "host.macDevices"].includes(message.type))
                ownMac(message, write, this.localOrchestration.ports);
              return;
            }
            if (this.running) this.handleHostControlLine(line);
            else this.vaultConfirmation.accept(JSON.parse(line));
          },
          detach,
        };
      },
    };
  }

  private reportState(working?: boolean): void {
    this.stateChanged?.({ attached: !!this.desktopWrite, working: working ?? this.agentsNeedKeepAwake() });
  }

  /** A parked turn still needs quit protection, but only independent work needs power. */
  private agentsNeedKeepAwake(): boolean {
    const running = this.promptedExecutions();
    for (const [id, { backgroundTasks }] of this.sessionLoadResponses) {
      if (!backgroundTasks || !this.sessionAgent.has(id)) continue;
      if (backgroundTasks.tasks.length) return true;
      if (backgroundTasks.activity?.state === "running") running.add(id);
      // Claude can hold the parent turn open after its last visible task ends.
      if (backgroundTasks.activity?.state === "idle" && this.sessionAgent.get(id) === "claude") running.delete(id);
    }
    for (const id of running) if (!this.hasPendingAgentInteraction(id)) return true;
    return false;
  }

  /** No turn, request, terminal, setup or build would be lost by stopping now. */
  private isProfileIdle(): boolean {
    return this.running && this.activeAgentExecutionCount() === 0 && this.activityHeartbeat.idle &&
      this.pty.list().every(({ sessionId }) => this.commands.idle(sessionId)) && ![...this.workspaceProcessStarts.values(), ...this.workspaceAgentAdmissions.values()].some(work => work.size) &&
      !designBuildsInUse(() => true);
  }

  // A handoff must also preserve queued work and parked questions that need no power assertion.
  static isIdleForHandoff(engine: ZerosEngine): boolean {
    return engine.isProfileIdle() && engine.workingChatCount() === 0 &&
      !engine.pendingQuestionRequests.size && !engine.pendingPermissionRequests.size &&
      ![...engine.localQueues.values()].some(queue => [...queue.values()].some(Boolean));
  }

  /** Only a desktop can store and confirm; a standalone / CLI engine has none. */
  private hasDesktop(): boolean {
    return this.independent ? !!this.desktopWrite : Number(process.env.ZEROS_CONTROL_FD) > 2;
  }

  private writeHostControl(line: string): void {
    if (this.independent) {
      if (!this.desktopWrite) throw new Error("Desktop host is unavailable.");
      this.desktopWrite(line);
      return;
    }
    const fd = Number(process.env.ZEROS_CONTROL_FD);
    if (!Number.isInteger(fd) || fd <= 2) throw new Error("Desktop host is unavailable.");
    fs.writeSync(fd, line);
  }

  private createPullRequestWatch() {
    let organizations: ReadonlySet<string> = new Set();
    const host: Parameters<typeof pullRequestWatchPorts>[0] = {
      notify: (notice) => this.publishPrivateHostControl(`${JSON.stringify({ type: FAILED_CHECKS_MESSAGE, ...notice })}\n`),
      changed: (workspaceIds) => this.router.broadcastLocal(
        createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["pullRequests"], workspaceIds })),
      rowsChanged: () => this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["workspaces"] })),
      // Not printed: an engine that outlives the desktop has no output anyone keeps.
      log: (text) => this.publishPrivateHostControl(`${JSON.stringify({ type: ENGINE_DEBUG_MESSAGE, text })}\n`),
      hasOrganization: (id) => organizations.has(id),
    };
    const autoFix: AutoFix = new AutoFix(autoFixPorts({
      chats: () => this.localOrchestration?.ports ?? null,
      agentsWorked: (workspaceId, since, through) => this.backgroundWork.ranDuring(workspaceId, since, through) ||
        [...this.promptedExecutions()].some((id) => this.workspaceIdForAgentSession(id) === workspaceId),
      workspaceOfFolder: (folder) => this.workspace.workspaceIdForCwd(folder),
      look: (pullRequest) => watch.lookNow(pullRequest),
      isNewest: (pullRequest, headSha) => watch.isNewest(pullRequest, headSha),
      want: (pullRequest) => watch.want(pullRequest),
      changed: () => this.router.broadcastLocal(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["autoFix"] })),
      log: host.log,
    }));
    const watch: PullRequestWatch = new PullRequestWatch(pullRequestWatchPorts(host, autoFix));
    const setOrganizations = (ids: readonly string[]) => {
      organizations = new Set(ids);
      watch.connectionChanged();
    };
    return {
      host, watch, autoFix, setOrganizations,
      start: () => { autoFix.start(); watch.start(); },
      stop: () => { watch.stop(); autoFix.stop(); },
    };
  }

  private publishPrivateHostControl(line: string): void {
    try {
      this.writeHostControl(line);
    } catch {
      // Without the sidecar control pipe the parent cannot authenticate the
      // renderer or service private host-owned credential requests.
    }
  }

  /** Store a static auth-header secret for an MCP gateway backend (auth:"header")
   *  in the engine vault — persisted to safeStorage, NEVER written to settings.toml,
   *  the renderer, or any agent's command line — then (re)start the gateway so it
   *  fronts the backend with the header. Keyed by the backend's canonical resource
   *  URI (the vault key). Driven by the LOCAL-ONLY mcp.gateway.setHeaderSecret op
   *  when the user saves/imports the key. */
  private setMcpHeaderSecret(
    url: string,
    headerName: string,
    value: string,
  ): void {
    const vault = this.ensureMcpVault();
    vault.setHeader(canonicalResourceUri(url), { name: headerName, value }); // → persist
    this.reloadGateway(); // re-resolve + (re)connect so the backend picks up the header
  }

  /**
   * Start the engine. Builds indexes, starts server, starts watcher.
   */
  private designCaptureService: DesignCaptureService | undefined;
  async start(): Promise<void> {
    await this.startRuntime();
  }

  private async startRuntime(): Promise<void> {
    if (this.running) return;

    // Nothing this engine starts inherits an outer chat's Local CLI access.
    stripInheritedLocalCliEnv(process.env);
    // A Zeros started from a chat's shell must not drive the outer Zeros'
    // browser or computer under that chat's capability.
    stripInheritedAgentControlEnv(process.env);
    // Browser and computer-use switches without a Settings row are retired.
    try {
      if (migrateRetiredAgentControlSettings()) {
        console.log("[Zeros] retired browser and computer-use settings without a Settings row");
      }
    } catch (error) {
      console.warn("[Zeros] could not retire old browser and computer-use settings", error);
    }

    const startTime = Date.now();
    const bootPhases = new BootPhaseTimer();

    // Recover hard-crash process domains before publishing a renderer token or
    // opening any transport. On macOS a detached, double-forked Seatbelt child
    // can outlive its POSIX process group; its generation-private kernel
    // fingerprint must remain intact until the native helper proves it empty.
    // Recovery failure aborts startup instead of silently restoring authority.
    const boundaryRecovery =
      await this.executionBoundary.recoverStaleProcesses?.();
    if (boundaryRecovery?.recovered) {
      console.log(
        `[Zeros] recovered ${boundaryRecovery.recovered} crashed process domain(s)`,
      );
    }
    if (boundaryRecovery?.active || boundaryRecovery?.preserved) {
      const retained =
        (boundaryRecovery.active ?? 0) + (boundaryRecovery.preserved ?? 0);
      console.warn(
        `[Zeros] retained ${retained} native process recovery generation(s) for a later retry; startup will continue without killing an unproven process`,
      );
    }
    const { sweepDeadSessions } = await import("./agents/session-paths");
    const mutableRecovery =
      await this.executionBoundary.recoverStaleMutableState?.();
    if (mutableRecovery?.recovered) {
      console.log(
        `[Zeros] recovered ${mutableRecovery.recovered} crashed mutable runtime state entr${mutableRecovery.recovered === 1 ? "y" : "ies"}`,
      );
    }
    if (mutableRecovery?.preserved) {
      console.warn(
        `[Zeros] retained ${mutableRecovery.preserved} mutable runtime recovery entr${mutableRecovery.preserved === 1 ? "y" : "ies"} for a later retry`,
      );
    }
    const swept = await sweepDeadSessions();
    if (swept > 0) {
      console.log(`[Zeros] swept ${swept} crashed session dir(s)`);
    }
    bootPhases.mark("process-recovery");

    // Publish launch authority only after stale write capabilities are gone.
    // The parent accepts readiness after both this private control message and
    // the owned runtime manifest arrive, so no renderer receives a token for
    // the wrong child generation.
    this.publishLocalAuthorityToHost();
    bootPhases.mark("terminals");

    // 1. Detect framework
    const detection = detectFramework(this.root);
    this.framework = detection.framework;

    console.log(`[Zeros] Framework: ${this.framework}`);
    // Make the resolved release channel VISIBLE at every boot. A misconfigured
    // launch (for example, Alpha resolving as Stable and taking Stable's engine
    // block/data dirs) shows up here instead of as mysterious cross-channel
    // contamination. See apps/desktop/src/engine/runtime.ts. The channel + base port are
    // non-sensitive; the ABSOLUTE project-root + data-dir paths are
    // user-identifying and land in the shipped main.log, so they're gated
    // behind ZEROS_DEBUG_PATHS=1.
    console.log(`[Zeros] Runtime: ${channel()} · base port ${this.port}`);
    if (process.env.ZEROS_DEBUG_PATHS === "1") {
      console.log(`[Zeros] Project root: ${this.root}`);
      console.log(`[Zeros] Data dir: ${zerosDataDir()}`);
    }

    // Seeds a channel's empty user settings from Production's `~/.zeros`. Must
    // run BEFORE loadMcpRegistry() / the settings watcher / any read of the
    // user layer. Synchronous, idempotent, never overwrites, never throws — see
    // settings/files.ts seedUserSettingsFromLegacyRoot.
    seedUserSettingsFromLegacyRoot();
    // Notices about the person's settings files wait in zeros.db; open windows read them on this event.
    this.stopSettingsNotices?.();
    this.stopSettingsNotices = onSettingsNoticesChanged(() =>
      this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["settingsNotices"] })),
    );
    // One-time import of settings.toml and every known repository's and
    // workspace's personal file into zeros.db (reads before this import
    // themselves import lazily). The files are only read, never changed.
    importLocalSettingsAtBoot();
    publishSettingsSnapshot();

    // The host owns durable GitHub credentials. The engine holds only the
    // selected in-memory working copy and reports invalidation as method +
    // reason — never the credential value.
    setTokenStore(engineGithubTokenStore);
    setGithubCredentialChangeNotifier((change) =>
      this.publishGithubCredentialChange(change),
    );


    // Electron couriers the selected credential over private stdin. The engine
    // never auto-adopts gh on its own: that implicit writer made an explicit
    // disconnect re-connect on the next refresh/restart. Main starts its
    // confirmation deadlines on the launch authority published above, so no
    // await may come between that and this.
    if (!this.independent) {
      this.setupHostControlChannel();
      this.setupParentDeathWatchdog();
    }
    bootPhases.mark("settings");

    // 1a. One-time fold-in of the legacy ~/.zeros/state.db (workspaces + meta +
    // detach_state) into the unified zeros.db. Runs before seedFromDisk
    // so the richer DB rows win over disk re-seeding. Idempotent + best-effort;
    // reads the legacy file read-only and never deletes it (recovery net).
    try {
      const { migrateLegacyStateDb } = await import("./db/state-import");
      migrateLegacyStateDb();
    } catch {
      /* best-effort — never block startup on migration */
    }
    bootPhases.mark("legacy-state");

    startIndexRefreshes();
    // 1a.2. Finish any create/archive/restore/delete interrupted between Git,
    // filesystem, and SQLite BEFORE any relocation or seed janitor can reinterpret
    // its source/target paths. A failed entry retains its journal and is skipped
    // by relocation below.
    try {
      const { reconcileInterruptedWorkspaceLifecycles } =
        await import("./git/worktree");
      const result = await reconcileInterruptedWorkspaceLifecycles(
        createRepoTaskBoundaryFactory(this.executionBoundary),
      );
      if (result.recovered > 0 || result.failed > 0) {
        console.log(
          `[Zeros] workspace lifecycle recovery: ${result.recovered} completed, ${result.failed} pending`,
        );
      }
    } catch {
      /* keep startup alive; journals/refs remain for the next retry */
    }
    bootPhases.mark("lifecycle-recovery");

    // Reclaim heavy dependency/build directories staged by an engine that died
    // during archive/delete. Run only AFTER lifecycle recovery: a successfully
    // recovered journal no longer protects its trash; a still-pending journal
    // keeps the exact worktree's staged directories intact for another retry.
    try {
      const { pruneStaleHeavyDirTrash } = await import("./git/cleanup");
      const { legacyWorktreesRoot, listWorkspaceLifecycles, worktreesRoot } =
        await import("./git/state");
      const protectedPaths = new Set<string>();
      for (const journal of listWorkspaceLifecycles()) {
        if (journal.sourcePath) protectedPaths.add(journal.sourcePath);
        if (journal.targetPath) protectedPaths.add(journal.targetPath);
      }
      const scheduled = await pruneStaleHeavyDirTrash({
        managedRoots: [worktreesRoot(), legacyWorktreesRoot()],
        protectedWorktreePaths: protectedPaths,
      });
      if (scheduled > 0) {
        console.log(
          `[Zeros] scheduled cleanup for ${scheduled} abandoned archive trash director${scheduled === 1 ? "y" : "ies"}`,
        );
      }
    } catch {
      /* best-effort — temp trash is never startup-critical */
    }
    bootPhases.mark("trash");

    // 1a.5. One-time relocation of worktrees from the hidden ~/.zeros/worktrees
    // to the visible ~/zeros/workspaces. Runs at startup before any
    // agent spawns (so nothing holds a worktree cwd) and before seedFromDisk
    // (whose dual-root scan then recovers any that couldn't move). git-native
    // `worktree move` is atomic per worktree; failures leave the source intact.
    try {
      const { migrateWorktreesToNewRoot } = await import("./git/worktree");
      await migrateWorktreesToNewRoot();
    } catch {
      /* best-effort — never block startup on relocation */
    }
    bootPhases.mark("worktree-relocation");

    // 1b. Crash recovery: re-register on-disk worktrees missing from
    // the registry (e.g. after a dev wipe). Idempotent — skips rows that
    // already exist and seeds lacking a repoRoot/branch. Only worktrees
    // whose folder + .zeros/workspace.json survive on disk are recovered, so
    // intentionally archived/deleted worktrees (folder gone) are never resurrected.
    try {
      const { seedFromDisk } = await import("./git/state");
      const { inserted } = seedFromDisk();
      if (inserted > 0) {
        console.log(
          `[Zeros] recovered ${inserted} orphaned workspace(s) from disk`,
        );
      }
    } catch {
      /* best-effort — never block startup on crash recovery */
    }
    bootPhases.mark("seed");

    // Complete interrupted view transitions before serving workspace rows.
    // Historical filesystem ACL cleanup is optional maintenance after readiness;
    // it is neither agent admission nor part of the current process boundary.
    try {
      const { listWorkspaces, getWorkspaceLifecycle } =
        await import("./git/state");
      const { reconcileDesignModeTransition } =
        await import("./git/design-mode");
      for (const workspace of listWorkspaces()) {
        if (
          workspace.placement === "cloud" ||
          workspace.archivedAt != null ||
          getWorkspaceLifecycle(workspace.id) ||
          !fs.existsSync(workspace.path)
        ) {
          continue;
        }
        await reconcileDesignModeTransition(workspace.id).catch((error) => {
          console.warn(
            `[Zeros] couldn't complete the interrupted mode switch for ${workspace.id}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
      }
    } catch {
      /* best-effort — failures are logged per workspace above */
    }
    bootPhases.mark("design-reconcile");

    // Clear any setup_state="running" left over from a previous process (engine
    // quit mid-install) so the Setup tab doesn't spin forever — the in-memory
    // setup buffers are empty now, so a "running" row is necessarily orphaned.
    this.setup.reconcileStaleRuns();

    // Same janitor for turn rows: a crash mid-turn leaves `status='running'`
    // in the turns table (a phantom live turn in the checkpoint timeline). No
    // prompt is in flight at boot, so settle them as failed — and FINISH the
    // attribution finishTurn never got to do (post snapshot at boot + authored
    // paths from the persisted transcript), so the crashed turn's file changes
    // stay visible to "Reset to this point" instead of silently escaping it.
    // Local CLI receipts that were mid-dispatch when the engine stopped are
    // reported as unknown/interrupted, never resent.
    if (this.localOrchestration) {
      try {
        recoverLocalRequestsAtBoot();
      } catch {
        /* best-effort — receipts only shape later replies */
      }
    }
    // The same launcher serves `zeros computer` and `zeros browser`, which
    // agent control admits beyond the Local Personal owner.
    try {
      this.localCliBinDir = await localCliPathDirectory({ dataDir: zerosDataDir() });
    } catch (error) {
      console.warn(
        `[Zeros] Local CLI launcher unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      const { repairUnattributedFinishedTurns, settleOrphanRunningTurns } =
        await import("./git/turn-recovery");
      const settled = await settleOrphanRunningTurns(Date.now(), turn => this.localOrchestration?.service.onTurnInterrupted(turn));
      if (settled > 0) {
        console.log(`[Zeros] settled ${settled} orphaned running turn(s)`);
      }
      // Historical attribution repair for older builds. Cursored and
      // time-bounded (see repairUnattributedFinishedTurns), so a large backlog
      // costs a slice of one boot and resumes on the next instead of stalling
      // startup — and it stops looking once it has walked the history.
      const repaired = await repairUnattributedFinishedTurns();
      if (repaired > 0) {
        console.log(
          `[Zeros] repaired file attribution for ${repaired} finished turn(s)`,
        );
      }
    } catch {
      /* best-effort — never block startup on crash recovery */
    }
    bootPhases.mark("turn-recovery");

    // 1b.1. One-time: move legacy in-worktree `.zeros/workspace.json` seeds to
    // app-data and delete the in-tree `.zeros/`, so Zeros leaves no `.zeros` in
    // any worktree. Runs AFTER seedFromDisk (1b) so the registry is populated.
    try {
      const { migrateLegacyWorktreeSeeds } = await import("./git/state");
      const { migrated } = migrateLegacyWorktreeSeeds();
      if (migrated > 0)
        console.log(`[Zeros] moved ${migrated} worktree seed(s) out of .zeros`);
    } catch {
      /* best-effort — never block startup on seed migration */
    }
    bootPhases.mark("seed-migration");

    // 1b.5. One-time cleanup of phantom worktree "projects" in the repos table:
    // a stale renderer regex (pre Phase-0 relocation) upserted worktrees under
    // ~/zeros/workspaces/<slug>/ws_* as top-level repos. Deterministic DB
    // self-heal — independent of the renderer prune / bridge timing. Runs AFTER
    // seedFromDisk (which only ever seeds parent repo roots, never worktree
    // paths), so nothing re-adds them. Best-effort; real repos are never under
    // a worktree root.
    try {
      const { pruneWorktreeRepos } = await import("./db/projects");
      const removed = pruneWorktreeRepos();
      if (removed > 0)
        console.log(
          `[Zeros] pruned ${removed} phantom worktree project(s) from repos`,
        );
    } catch {
      /* best-effort — never block startup on cleanup */
    }
    bootPhases.mark("repo-prune");

    // 1c. One-time migration of the legacy Electron-main agent-history DB
    // (zeros-agent-history.db) into the unified Zeros DB. Idempotent and
    // best-effort; reads the legacy file READ-ONLY and never deletes it, so it
    // remains a recovery net even after the retired electron/db.ts is removed. No-op without
    // ZEROS_LEGACY_AGENT_DB (for example, outside the Electron sidecar).
    try {
      const { migrateLegacyAgentHistory } = await import("./db/legacy-import");
      migrateLegacyAgentHistory();
    } catch {
      /* best-effort — never block startup on migration */
    }
    bootPhases.mark("legacy-history");

    // 1d. One-time backfill of chats.workspace_id (v11). The column defaults to
    // NULL; this resolves each pre-existing chat's `folder` to its owning
    // workspace via the resolver WorkspaceService wired at construction. Runs
    // AFTER the legacy agent-history fold-in (1c) so imported chats are covered,
    // and after seedFromDisk (1b) so the workspace registry is populated. Cheap
    // + idempotent (only touches workspace_id IS NULL rows); never bumps rev.
    try {
      const { adoptWorkspaceTitlesFromChats, backfillChatWorkspaceIds } =
        await import("./db/chats");
      const filled = backfillChatWorkspaceIds();
      if (filled > 0)
        console.log(`[Zeros] backfilled workspace_id for ${filled} chat(s)`);
      // Workspaces named before they had titles take their first chat's name.
      const titled = adoptWorkspaceTitlesFromChats();
      if (titled.length > 0) {
        const { refreshWorktreeSeed } = await import("./git/state");
        for (const workspaceId of titled) refreshWorktreeSeed(workspaceId);
        console.log(`[Zeros] titled ${titled.length} workspace(s) from their chats`);
      }
      // Stamp a global rev onto pre-existing messages (rev=0 default) so the
      // message half of delta sync covers transcripts that predate rev stamping.
      const { backfillChatMessageRevs } = await import("./db/messages");
      const stamped = backfillChatMessageRevs();
      if (stamped > 0)
        console.log(`[Zeros] backfilled rev for ${stamped} message(s)`);
    } catch {
      /* best-effort — never block startup on backfill */
    }
    bootPhases.mark("backfill");

    // 2. Build the retired selector index only if its legacy MCP consumer is
    // deliberately restored. The current Design workspace does not consume
    // this cache; naming this after the actual subsystem avoids implying that
    // the active Design surface is disabled.
    if (LEGACY_DESIGN_SELECTOR_INDEX_ENABLED) {
      await this.cache.buildIndex();
      const stats = this.cache.stats();
      console.log(
        `[Zeros] Index built: ${stats.selectors} selectors, ${stats.files} files, ${stats.tokens} tokens`,
      );
    }

    // 3. Start HTTP + WebSocket server (loopback transport)
    await this.local.start();
    this.actualPort = this.local.actualPort;
    this.activityHeartbeat.start();
    bootPhases.mark("transport");

    // The global MCP gateway connects to each remote backend in turn, each
    // allowed 15 s to connect, so readiness must not wait for it. Sessions
    // resolve project-scoped gateways on demand, and the mcp.gateway.* accessor
    // joins this chain, so neither observes a half-started gateway.
    this.mcpGatewayRetired = false;
    // Constructing an OAuth provider can itself change the vault. A
    // CLI-first owner must not persist an empty replacement before the
    // desktop supplies its encrypted snapshot. Engine readiness stays free.
    const vaultReady = this.independent ? this.mcpVaultSeeded : Promise.resolve();
    this.gatewayReloadChain = this.gatewayReloadChain.then(async () => {
      await vaultReady;
      if (!this.mcpGatewayRetired) await this.startGateway();
    });
    void vaultReady.then(async () => {
      if (this.mcpGatewayRetired) return;
      await this.importMcpServersOnce();
      if (!this.mcpGatewayRetired) await this.purgeRemovedMcpServers();
    });

    // 4. Start the retired selector-index watcher only with that subsystem.
    if (LEGACY_DESIGN_SELECTOR_INDEX_ENABLED) {
      await this.watcher.start();
    }

    // Settings TOML watcher: external edits (editor, git checkout, an agent)
    // to any settings.toml nudge every client to re-resolve. Stat-poll —
    // bun-safe, immune to phantom FSEvents (full metadata-signature guard).
    // The files still hold MCP servers, literal env values and settings that
    // have no screen yet, so their edits keep reaching the registry and
    // clients as before.
    this.settingsWatcher = startSettingsWatcher(
      () => this.workspace.settingsRepoRoots(),
      (changedPaths) => this.settingsChanged(this.settingsReconcileScope(changedPaths)),
    );
    // Every committed zeros.db change, from the bridge, boot migrations or
    // Design operations, takes the same path, batched per tick. The snapshot
    // Electron reads is published at once, before the change is acknowledged
    // or the engine stops; reloads and broadcasts wait for the batch.
    this.stopSettingsCommits = onSettingsCommit((refs) => {
      if (this.running && refs.some((ref) => ref.layer === "user")) publishSettingsSnapshot();
      if (this.pendingSettingsCommit) {
        this.pendingSettingsCommit.push(...refs);
        return;
      }
      this.pendingSettingsCommit = [...refs];
      setTimeout(() => {
        const batch = this.pendingSettingsCommit ?? [];
        this.pendingSettingsCommit = null;
        if (!this.running) return;
        this.settingsChanged(this.settingsCommitScope(batch));
      }, 0);
    });

    this.offAcpInstall = onAcpInstall((agentId, progress) => {
      this.router.broadcastLocal(createMessage({ type: "AGENT_INSTALL_PROGRESS", source: "engine", agentId, progress }));
    });

    // Workspace + git watcher: agents, hand edits, and the embedded terminal
    // bypass bridge writes. Watch worktree content (create/change/delete) and
    // stat-poll tiny git-dir state (stage/commit/checkout), then broadcast one
    // workspaces invalidation so File / All Files / Changes re-pull together.
    // One-shot Design style builds re-run on their inputs from this watcher,
    // rather than each running a watcher of its own.
    this.driveRuntime.start(() => this.router.broadcastLocal(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["drive"] })));
    this.stopStyleBuildInputs = onWorktreeContentChange(designStyleInputChanged);
    const recordingAhead = new DesignRecordingAhead(designRecordingAheadDeps());
    this.designRecordingAhead = recordingAhead;
    this.stopDesignRecordingTargets = onDesignRecordingTarget((target) => void recordingAhead.noteTarget(target));
    this.stopDesignRecordingFiles = onWorktreeContentChange((root, file) => recordingAhead.noteFile(root, file));
    this.designFrameChanges = new DesignFrameChanges({
      directory: (root) => {
        const name = designSnapshotDirectory(root) ?? activeDesignDirectoryNameFor(root);
        const id = name ? designDirectoryEntry(root, name)?.id : undefined;
        return name && id ? { name, id } : null;
      },
      publish: (root, change) => {
        const workspaceId = getWorkspaceByPath(root)?.id;
        this.router.broadcastLocal(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["designFrames"],
          ...(workspaceId ? { workspaceIds: [workspaceId] } : {}), designFrames: change }));
        recordingAhead.noteChange(root, change);
      },
    });
    this.stopDesignFrameChanges = onWorktreeContentChange((root, file) => this.designFrameChanges?.note(root, file));
    this.designAgentActivity = this.createDesignAgentActivity();
    // A packaged Local engine on macOS cannot arm FSEvents itself (see the
    // options below). Its Node watch host can, with one recursive watch per
    // root instead of Chokidar's poller per file. Cloud workers, Linux and dev
    // keep exactly the watcher they had; a missing host keeps polling.
    // Development engines, and a packaged engine with its native watch host,
    // receive file events within ~120 ms; a packaged engine without the host
    // (or whose host gave up) stat-polls its worktrees every 1.5 s below, so
    // it also polls the Design directory a Design tab shows.
    let watchHost: WatchHostClient | null = null;
    const startDesignChangePoller = () => {
      // Only for the engine's current host: stop() releases it first.
      if (isDevRuntime() || this.designChangePoller || this.watchHost !== watchHost) return;
      this.designChangePoller = this.createDesignChangePoller();
      this.designChangePoller.start();
    };
    watchHost = createLocalWatchHost({
      devRuntime: isDevRuntime(),
      platform: process.platform,
      onUnavailable: startDesignChangePoller,
    });
    this.watchHost = watchHost;
    if (!isDevRuntime() && !watchHost) {
      this.designChangePoller = this.createDesignChangePoller();
      this.designChangePoller.start();
    }
    const nativeWorktreeWatcher = localWorktreeNativeWatcher(watchHost, process.platform);
    this.gitWatcher = watchProfileGit(
      this.workspace,
      (change) => {
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            kinds: ["workspaces"],
            ...(!change.coarse && change.workspaceIds.length > 0
              ? { workspaceIds: change.workspaceIds }
              : {}),
            ...(change.gitRefsChanged ? { gitRefsChanged: true } : {}),
            ...(change.designRecognitionChanged
              ? { designRecognitionChanged: true }
              : {}),
          }),
        );
        // A Git ref move or an exact Design-recognition marker change can add,
        // remove, or retarget semantic Design territory. Re-resolve it and
        // retire any process whose creation-time authority no longer matches;
        // ordinary worktree edits deliberately avoid this global scan.
        if (change.gitRefsChanged || change.designRecognitionChanged) {
          const targets = change.coarse
            ? listWorkspaces({ archived: false })
            : change.workspaceIds.flatMap((id) => {
                const workspace = getWorkspaceById(id);
                return workspace && workspace.archivedAt == null
                  ? [workspace]
                  : [];
              });
          this.scheduleDesignTerritoryReconcile(
            targets,
            change.gitRefsChanged ? "git-refs" : "recognition",
          );
          if (change.gitRefsChanged) {
            const ids = targets.map((workspace) => workspace.id);
            this.pullRequests?.autoFix.branchMoved(ids);
            this.pullRequests?.watch.branchMoved(ids);
          }
        }
      },
      // Bun's macOS --compile runtime deadlocks its main event loop after
      // Chokidar arms a native FSEvents watcher: the process keeps a LISTEN
      // socket and completes TCP handshakes but never services HTTP/WS. Dev
      // runs Bun from source and is unaffected. A packaged Local engine on
      // macOS hands native watching to its Node watch host (above). Other
      // packaged engines, and any root whose host is unavailable, use
      // Chokidar's stat-poll backend; its target set is bounded and the watcher
      // already coalesces changes. A 1.5s interval keeps that polling's idle
      // CPU bounded while retaining prompt external-edit invalidation.
      {
        usePolling: !isDevRuntime() && !watchHost,
        worktreePollIntervalMs: 1_500,
        ...(nativeWorktreeWatcher ? { nativeWatcher: nativeWorktreeWatcher } : {}),
      },
    );

    bootPhases.mark("watchers");
    // 5. Write .zeros/.port file
    this.writePortFile(this.actualPort);

    // (.mcp.json / .vscode/mcp.json generation removed — Zeros MCP is
    // disabled; we no longer write MCP config into the user's repo.)

    this.running = true;
    setPullRequestReadObserver((read) => this.pullRequests?.watch.observeWindowRead(read));
    if (!this.independent) this.pullRequests?.start();
    const elapsed = Date.now() - startTime;
    console.log(
      `[Zeros] Engine ready on port ${this.actualPort} (${elapsed}ms)`,
    );
    const slowBootPhases = bootPhases.slowPhases();
    if (slowBootPhases) console.log(`[Zeros] slow boot phases: ${slowBootPhases}`);

    // Recovery above owns readiness. Retention scans scale with every saved
    // repository and must not hold chat/history/Git reads behind old archives.
    this.startupMaintenance = startStartupMaintenance([
      // First: while such a lock is there, every Git command in that workspace fails. The others don't wait for drives that don't answer.
      { name: "index-locks", run: (signal) => Promise.race([
        clearLeftIndexLocks([...listKnownRepoRoots(), ...listWorkspaces().map((workspace) => workspace.repoRoot)], signal),
        sleep(5_000, undefined, { ref: false, signal }),
      ]) },
      { name: "chat-erasures", run: () => this.workspace.chatErasures.start() },
      { name: "drive", run: async (signal) => {
        const { openDriveStore } = await import("./drive/store");
        await openDriveStore()?.cleanup(signal);
      } },
      { name: "archive-refs", run: async (signal) => {
        const { pruneOrphanArchiveSnapshots } = await import("./git/worktree");
        await pruneOrphanArchiveSnapshots({ signal });
      } },
      { name: "branch-refs", run: async (signal) => {
        const { pruneOrphanWorkspaceBranchOwnershipRefs } = await import("./git/worktree");
        await pruneOrphanWorkspaceBranchOwnershipRefs({ signal });
      } },
      { name: "design-acls", run: async (signal) => {
        const { cleanupLegacyDesignFilesystemGuards, legacyDesignAclCleanupDue } = await import("./design/workspace-lock");
        const { DesignLockSweepStopped } = await import("./files/design-lock");
        const { withWorkspaceMutation } = await import("./git/mutation-lock");
        for (const workspace of listWorkspaces()) {
          if (signal.aborted) break;
          if (workspace.placement === "cloud" || workspace.archivedAt != null) continue;
          // A sweep that failed recently waits out its retry interval without queueing for the lane.
          if (!legacyDesignAclCleanupDue(workspace.path)) continue;
          // Archive/delete/move share this lane. The sweep takes it per step,
          // never for the whole tree, so Design reads queued behind one step
          // run before the next; each step rechecks the checkout first.
          const turn = <T>(step: () => Promise<T>) => withWorkspaceMutation(workspace.path, async () => {
            const current = getWorkspaceById(workspace.id);
            if (signal.aborted || !current || current.path !== workspace.path || current.placement === "cloud" ||
                current.archivedAt != null || getWorkspaceLifecycleStatus(current.id).operation != null ||
                !fs.existsSync(current.path))
              throw new DesignLockSweepStopped("The workspace changed during the historical Design ACL cleanup.");
            return step();
          }, { signal }).catch((error: unknown) => {
            if (signal.aborted && !(error instanceof DesignLockSweepStopped)) throw new DesignLockSweepStopped("Startup maintenance stopped.");
            throw error;
          });
          try {
            // Admission: a sweep waiting on a busy lane starts nothing until it gets one.
            await turn(async () => {});
            await cleanupLegacyDesignFilesystemGuards(workspace.path, turn);
          } catch (error) {
            if (!(error instanceof DesignLockSweepStopped)) console.warn("[Zeros] historical Design ACL cleanup incomplete; a launch retries it after a week");
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      } },
      // Last: it can wait for hours until no agent works.
      { name: "chat-leftovers", run: async (signal) => {
        // A computer that is used from others keeps the chats of removed workspaces.
        if (this.independent) return;
        const { deleteChatLeftovers } = await import("./workspace/chat-leftovers");
        await deleteChatLeftovers({ signal, finishErasures: () => this.workspace.chatErasures.start(), idle: () => this.activeAgentExecutionCount() === 0 });
      } },
    ]);
  }

  private teardown?: Promise<void>;

  /** Parent loss and an explicit stop can race. Neither may release the
   * writer while the other is still draining provider processes. */
  stop(): Promise<void> {
    return this.teardown ??= this.stopEngine().finally(() => { this.teardown = undefined; });
  }

  private async stopEngine(): Promise<void> {
    // Disposing providers can itself end their prompts. Queue those ends for
    // the next deliberate open before any provider starts shutting down.
    this.localOrchestration?.service?.close();
    const transfers = stopGitTransfers(), refreshes = stopIndexRefreshes();
    this.snapshotWarmStopped = true;
    this.stopSettingsNotices?.();
    this.stopSettingsNotices = null;
    for (const controller of this.snapshotWarmControllers ?? []) controller.abort();
    this.sessionUpdateBatcher?.flush();
    this.slowWorkspaceOperations?.dispose();
    // Streamed transcript rows buffered by a Local engine reach SQLite first.
    try { flushStreamingChatMessages(); } catch { /* best effort, like persist-on-emit */ }
    const failures: unknown[] = [];
    this.activityHeartbeat?.stop();
    setPullRequestReadObserver(null);
    this.pullRequests?.stop();
    const settle = async (operation: () => unknown) => {
      try {
        await operation();
      } catch (error) {
        failures.push(error);
      }
    };
    if (!this.running) {
      if (failures.length) throw new AggregateError(failures, "Zeros engine teardown failed");
      return;
    }
    this.running = false;
    if (this.independent) {
      this.desktopAdmission?.abort();
      this.local.replaceDesktopAuthority(randomBytes(32).toString("hex"), []);
    }
    this.dismissPendingLocalPlans("dismissed when Zeros quit");
    const maintenance = this.startupMaintenance;
    this.startupMaintenance = undefined;
    // Abort immediately, then join before the engine releases its resources.
    const maintenanceStopped = maintenance?.stop();
    const erasuresStopped = this.workspace.chatErasures?.stop();
    this.releaseWorkspaceLinkResolver?.();
    if (this.localOrchestration) {
      this.localOrchestration.registry.clear();
      await settle(() => this.localOrchestration?.server.stop());
      await settle(() => this.localOrchestration?.dropbox.closeAll());
    }
    // Revoke product tool authority before slow provider cleanup can yield.
    // The registry aborts every grant synchronously, then drains them.
    const productToolsRetired = settle(() => this.agents.revokeSessionTools());
    const previewsRetired = settle(() => this.workspace.stopDesignPreviews?.());
    await settle(() => stopDesignVerification());
    await settle(() => stopDesignPreparationWorkers());
    configureDesignStyleBuilds(null);
    configureDesignFonts({ onReady: null });
    const captureService = this.designCaptureService;
    this.designCaptureService = undefined;
    if (captureService) {
      setDesignCaptureConfig(undefined);
      await settle(() => captureService.stop());
    }
    if (this.bindingSweep) {
      clearInterval(this.bindingSweep);
      this.bindingSweep = null;
    }
    if (this.parentWatchTimer) {
      clearInterval(this.parentWatchTimer);
      this.parentWatchTimer = null;
    }
    await productToolsRetired;
    await previewsRetired;
    await settle(() => this.agents.dispose());
    if (this.vaultPersistTimer) {
      clearTimeout(this.vaultPersistTimer);
      this.vaultPersistTimer = null;
      // The window's engine writes a change of the last moment and asks for no answer; a desktop that began this stop
      // ignores it. It writes nothing during a pause: a desktop that hangs by now could hold the stop at a full pipe.
      await settle(() => this.independent ? this.flushVaultPersist()
        : this.vaultPausing || this.publishPrivateHostControl(vaultControlLine(this.ensureMcpVault().snapshot())));
    }
    await settle(() => this.scopedMcpGateways.stop());
    await settle(() => this.mcpCallback?.stop());
    this.mcpHost.close();
    this.handoverLine.reset();
    if (!this.independent) this.vaultConfirmation.close();
    await settle(() => this.mcpServerRoutes.stop());
    await settle(() => this.launchedMcp.stop());
    await settle(() => this.organizationMcp.reset());
    for (const abort of this.mcpProbes.values()) abort.abort();
    this.mcpProbes.clear();
    this.mcpGatewayRetired = true;
    const startingMcpGateway = this.startingMcpGateway;
    if (startingMcpGateway) await settle(() => startingMcpGateway.stop());
    const mcpGateway = this.mcpGateway;
    this.mcpGateway = null;
    if (mcpGateway) {
      await settle(() => mcpGateway.stop());
    }
    this.commands.dispose();
    await settle(() => this.pty.killAll());
    // Tear down the out-of-process Node hosts (PTY shells + the @cursor/sdk
    // host) so neither lingers as an orphan after the engine stops.
    await settle(() => disposePtyHost());
    await settle(() => disposeCursorHost());
    await settle(() => this.terminals.clear());
    await settle(() => this.watcher.stop());
    const settingsWatcher = this.settingsWatcher;
    this.settingsWatcher = null;
    if (settingsWatcher) await settle(() => settingsWatcher.stop());
    this.stopSettingsCommits?.();
    this.stopSettingsCommits = null;
    this.pendingSettingsCommit = null;
    this.offAcpInstall?.();
    await settle(() => this.driveRuntime.stop());
    const gitWatcher = this.gitWatcher;
    this.gitWatcher = null;
    this.stopStyleBuildInputs?.();
    this.stopStyleBuildInputs = null;
    this.stopDesignFrameChanges?.();
    this.stopDesignFrameChanges = null;
    this.designFrameChanges?.stop();
    this.designFrameChanges = null;
    this.stopDesignRecordingTargets?.();
    this.stopDesignRecordingTargets = null;
    this.stopDesignRecordingFiles?.();
    this.stopDesignRecordingFiles = null;
    this.designRecordingAhead?.stop();
    this.designRecordingAhead = null;
    // Release the watch host before the Design poller, so a host that gives
    // up during teardown cannot start a replacement poller.
    const watchHost = this.watchHost;
    this.watchHost = null;
    this.designAgentActivity?.dispose();
    this.designAgentActivity = null;
    this.designChangePoller?.stop();
    this.designChangePoller = null;
    if (gitWatcher) await settle(() => gitWatcher.stop());
    if (watchHost) await settle(() => watchHost.dispose());
    // A janitor may be queued behind a tool's workspace mutation. Retire those
    // owners first; joining the janitor before disposing them can deadlock Stop.
    if (maintenanceStopped) await settle(() => maintenanceStopped);
    if (erasuresStopped) await settle(() => erasuresStopped);
    await settle(() => transfers);
    await settle(() => refreshes);
    await settle(() => closeGitCredentialBroker());
    for (const transport of this.transports) {
      await settle(() => transport.stop());
    }
    if (this.independent) {
      await settle(() => this.checkpointProfile());
      this.vaultConfirmation.close();
    }
    await settle(() => this.removePortFile());
    await settle(() => this.clearBusy());

    // A failed diagnostic flush must not skip the failures already collected
    // above. Optional access also keeps shutdown safe when startup was only
    // partially constructed (and in the lifecycle harness).
    await settle(() => this.slowWorkspaceOperations?.flush());
    console.log("[Zeros] Engine stopped");
    if (failures.length > 0) {
      throw new AggregateError(failures, "Zeros engine teardown failed");
    }
  }

  /** Fan a message out to every connected client (across all transports). */
  private broadcast(msg: EngineMessage): void {
    this.router.broadcast(msg);
  }

  /** Return why a managed workspace cannot admit a new process right now.
   *  Rowless repository trunks are intentionally allowed: they have no
   *  archive/delete lifecycle. A journal without an in-memory flight is still
   *  blocking because it represents interrupted work that startup recovery
   *  must reconcile before anything writes through that checkout again. */
  private workspaceProcessStartBlock(
    workspaceId: string | null | undefined,
  ): string | null {
    if (!workspaceId) return null;
    let ws: ReturnType<typeof getWorkspaceById>;
    try {
      ws = getWorkspaceById(workspaceId);
    } catch {
      return "Workspace state is unavailable.";
    }
    // Managed ids are never legitimate rowless targets. Keeping this
    // distinction also makes an ended session from a permanently-deleted
    // workspace fail closed, while synthetic `local:*` trunks remain usable.
    if (!ws) {
      return workspaceId.startsWith("ws_")
        ? "This workspace no longer exists."
        : null;
    }
    if (ws.archivedAt != null) return "This workspace is archived.";
    let lifecycle: ReturnType<typeof getWorkspaceLifecycleStatus>;
    try {
      lifecycle = getWorkspaceLifecycleStatus(workspaceId);
    } catch {
      return "Workspace lifecycle state is unavailable.";
    }
    if (lifecycle.active || lifecycle.operation != null) {
      const operation = lifecycle.operation ?? "lifecycle operation";
      return `This workspace is currently in a ${operation} operation.`;
    }
    if (!fs.existsSync(ws.path)) {
      return "This workspace's checkout is not present on disk.";
    }
    return null;
  }

  private workspaceAllowsProcessStart(
    workspaceId: string | null | undefined,
  ): boolean {
    return this.workspaceProcessStartBlock(workspaceId) == null;
  }

  /** Serialize a change to the app-wide set of registered Design owners. The
   * flag is published before the first await, then every admission that crossed
   * the previous gate is drained before old immutable boundaries are retired. */
  private async withGlobalDesignTerritoryTransition<T>(
    mutation: () => Promise<T>,
  ): Promise<T> {
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.enqueueGlobalDesignTerritoryTransition(turn);
    this.globalDesignTerritoryTransitionCount += 1;
    try {
      await previous;
      const resumeTools = this.agents.suspendSessionTools();
      try { return await mutation(); } finally { resumeTools(); }
    } finally {
      release();
      this.globalDesignTerritoryTransitionCount -= 1;
    }
  }

  /** Freeze admission for exact managed owners, then retire only boundaries
   * whose immutable contribution map names one of them before semantic Design
   * ownership changes. Unrelated managed siblings remain admitted and live.
   * The mutation runs while the block remains published; a failed mutation
   * never resurrects the old process authority. */
  private async withDesignTerritoryTransition<T>(
    targets: readonly { workspaceId: string; designDirectory: string }[],
    mutation: () => Promise<T>,
  ): Promise<T> {
    const ordered = [
      ...new Map(
        targets.map((target) => [target.workspaceId, target]),
      ).values(),
    ].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId));
    const validated: typeof ordered = [];
    let release!: () => void;
    const turn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.enqueueOwnerDesignTerritoryTransition(turn);
    try {
      for (const target of ordered) {
        const workspace = getWorkspaceById(target.workspaceId);
        if (!workspace) {
          throw new Error(
            `Workspace ${target.workspaceId} no longer exists.`,
          );
        }
        const relative = path.relative(
          path.resolve(workspace.path),
          path.resolve(target.designDirectory),
        );
        if (
          !relative ||
          relative === "." ||
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          throw new Error(
            "The Design territory must be inside its workspace.",
          );
        }
        if (this.designTerritoryTransitions.has(target.workspaceId)) {
          throw new Error(
            `Workspace ${target.workspaceId} already has a Design territory transition in progress.`,
          );
        }
        this.designTerritoryTransitions.add(target.workspaceId);
        validated.push(target);
      }
      await previous;
      const resumeTools = ordered.map((target) => this.agents.suspendSessionTools(target.workspaceId));
      try { return await mutation(); } finally { resumeTools.forEach((resume) => resume()); }
    } finally {
      this.ownerDesignTerritoryTransitionTurns.delete(turn);
      release();
      this.releaseDesignTerritoryOwners(validated);
    }
  }

  /** Queue an app-wide transition behind every earlier transition. */
  private enqueueGlobalDesignTerritoryTransition(
    turn: Promise<void>,
  ): Promise<void> {
    const previous = Promise.all([
      this.globalDesignTerritoryTransitionTail,
      ...this.ownerDesignTerritoryTransitionTurns,
    ]).then(() => undefined);
    this.globalDesignTerritoryTransitionTail = previous.then(() => turn);
    return previous;
  }

  /** A single owner's transition waits only for earlier app-wide ones, so
   * restoring or archiving several workspaces does not run them one by one.
   * Same-owner requests stay serialized by designTerritoryTransitions. */
  private enqueueOwnerDesignTerritoryTransition(
    turn: Promise<void>,
  ): Promise<void> {
    this.ownerDesignTerritoryTransitionTurns.add(turn);
    return this.globalDesignTerritoryTransitionTail;
  }

  private designTerritoryOwnerReleased(): Promise<void> {
    this.designTerritoryOwnerRelease ??= new Promise<void>((resolve) => {
      this.wakeDesignTerritoryOwnerWaiters = resolve;
    });
    return this.designTerritoryOwnerRelease;
  }

  private releaseDesignTerritoryOwners(
    targets: readonly { workspaceId: string }[],
  ): void {
    for (const target of targets) {
      this.designTerritoryTransitions.delete(target.workspaceId);
    }
    const wake = this.wakeDesignTerritoryOwnerWaiters;
    this.designTerritoryOwnerRelease = null;
    this.wakeDesignTerritoryOwnerWaiters = null;
    wake?.();
  }

  /** Reconcile a prospective pointer/recognized-Design set after an external
   * settings, Git, or Design-recognition mutation. Pure preview first:
   * ordinary source edits, fetches, commits, and unrelated settings saves do
   * not disturb agents. When identity changes, desktop revokes scoped tools
   * before publication; qualified cloud also retires affected Code authority. Resolution failures never block native Code work. */
  /** Reconcile candidates for a settings-file change, or null when the change
   *  demands the full fan-out. User and managed settings feed every
   *  workspace's stack, so they keep the app-wide sweep; a repo-scoped
   *  settings.toml feeds only that repository's stack, so its reconcile — a
   *  real Design-tree walk per target — stays scoped to that repo's
   *  workspaces plus the repo root itself. Unrecognized paths fail open to
   *  the full fan-out. */
  /** Re-resolve the global MCP registry so a change reaches each agent's
   *  next session live, reconcile Design for the affected scope, then tell
   *  clients to refetch. */
  private settingsChanged(
    scoped: ReturnType<ZerosEngine["settingsReconcileScope"]>,
  ): void {
    this.loadMcpRegistry();
    this.reloadGateway(false);
    this.scheduleDesignTerritoryReconcile(
      scoped ?? listWorkspaces({ archived: false }),
      "settings",
      scoped ? { skipKnownRepoRootExpansion: true } : {},
    );
    this.broadcast(
      createMessage({
        type: "DB_CHANGED",
        source: "engine",
        kinds: ["settings"],
      }),
    );
  }

  /** A user-layer change affects every workspace; repository and workspace
   *  rows name their scope directly. */
  private settingsCommitScope(refs: readonly SettingsLayerRef[]): ReturnType<
    ZerosEngine["settingsReconcileScope"]
  > {
    const scopedRepos = new Set<string>();
    const scopedWorkspaces = new Set<string>();
    for (const ref of refs) {
      if (ref.layer === "user") return null;
      if (ref.layer === "repo-local") scopedRepos.add(ref.repoRoot);
      else scopedWorkspaces.add(ref.checkout);
    }
    return this.settingsScopeCandidates(scopedRepos, scopedWorkspaces);
  }

  private settingsReconcileScope(changedPaths: readonly string[]): Array<{
    id: string;
    path: string;
    repoRoot: string;
    archivedAt?: number | null;
  }> | null {
    let repoRoots: string[];
    try {
      repoRoots = this.workspace.settingsRepoRoots();
    } catch {
      return null;
    }
    const rootBySettingsPath = new Map<
      string,
      { root: string; workspace: boolean }
    >();
    for (const root of repoRoots) {
      const owner = personalRepoRoot(root);
      const checkout = personalWorkspaceRoot(root);
      rootBySettingsPath.set(repoLocalSettingsPath(owner), {
        root: owner,
        workspace: false,
      });
      if (checkout !== owner) {
        rootBySettingsPath.set(repoLocalSettingsPath(checkout), {
          root: checkout,
          workspace: true,
        });
        rootBySettingsPath.set(repoSettingsPath(checkout), {
          root: checkout,
          workspace: true,
        });
      }
    }
    const scopedRepos = new Set<string>();
    const scopedWorkspaces = new Set<string>();
    for (const changed of changedPaths) {
      const scope = rootBySettingsPath.get(path.resolve(changed));
      if (!scope) return null;
      (scope.workspace ? scopedWorkspaces : scopedRepos).add(scope.root);
    }
    return this.settingsScopeCandidates(scopedRepos, scopedWorkspaces);
  }

  private settingsScopeCandidates(
    scopedRepos: ReadonlySet<string>,
    scopedWorkspaces: ReadonlySet<string>,
  ): Array<{
    id: string;
    path: string;
    repoRoot: string;
    archivedAt?: number | null;
  }> | null {
    if (scopedRepos.size === 0 && scopedWorkspaces.size === 0) return null;
    const candidates: Array<{
      id: string;
      path: string;
      repoRoot: string;
      archivedAt?: number | null;
    }> = listWorkspaces({ archived: false }).filter(
      (workspace) =>
        scopedRepos.has(personalRepoRoot(workspace.repoRoot)) ||
        scopedWorkspaces.has(personalWorkspaceRoot(workspace.path)),
    );
    // Main-checkout edits also affect its own territory, including repositories
    // with no workspace rows. Workspace overrides affect only their checkout.
    for (const root of scopedRepos) {
      candidates.push({
        id: `repo-root:${root}`,
        path: root,
        repoRoot: root,
        archivedAt: null,
      });
    }
    return candidates;
  }

  private scheduleDesignTerritoryReconcile(
    candidates: readonly {
      id: string;
      path: string;
      repoRoot: string;
      archivedAt?: number | null;
    }[],
    source: "settings" | "git-refs" | "recognition",
    options: {
      /** The caller proved the change can only affect these candidates'
       *  repositories (a repo-scoped settings.toml), so skip the app-wide
       *  known-repo-root sweep. The global registered-authority preview below
       *  still runs whenever Setup/Run/pooled authority is live. */
      skipKnownRepoRootExpansion?: boolean;
    } = {},
  ): void {
    const targetsByPath = new Map<
      string,
      {
        id: string;
        path: string;
        repoRoot: string;
        archivedAt?: number | null;
      }
    >();
    const canonical = (candidate: string) => {
      try {
        return fs.realpathSync(candidate);
      } catch {
        return path.resolve(candidate);
      }
    };
    const addTarget = (
      candidate: {
        id: string;
        path: string;
        repoRoot: string;
        archivedAt?: number | null;
      },
      prefer = false,
    ) => {
      const ownerPath = canonical(candidate.path);
      if (!prefer && targetsByPath.has(ownerPath)) return;
      targetsByPath.set(ownerPath, {
        ...candidate,
        path: ownerPath,
        repoRoot: canonical(candidate.repoRoot),
      });
    };
    for (const candidate of candidates) {
      addTarget(candidate, true);
      const repoRoot = canonical(candidate.repoRoot);
      if (repoRoot !== canonical(candidate.path)) {
        addTarget({
          id: `repo-root:${repoRoot}`,
          path: repoRoot,
          repoRoot,
          archivedAt: candidate.archivedAt,
        });
      }
    }
    if (!options.skipKnownRepoRootExpansion) {
      try {
        for (const repoRootInput of listKnownRepoRoots()) {
          const repoRoot = canonical(repoRootInput);
          addTarget(
            {
              id: `repo-root:${repoRoot}`,
              path: repoRoot,
              repoRoot,
              archivedAt: null,
            },
            true,
          );
        }
      } catch {
        // Retain the explicit watcher candidates during a transient DB failure.
      }
    }
    const targets = [...targetsByPath.values()];
    this.designTerritoryReconcileChain = this.designTerritoryReconcileChain
      .then(async () => {
        type ReconcileTarget = (typeof targets)[number];
        const publish = async (
          workspace: ReconcileTarget,
          previewed?: Awaited<ReturnType<typeof previewCodeAgentTerritory>>,
        ) => {
          if (source === "git-refs") {
            await reconcileDesignDirAfterExternalGit(workspace);
            // The external-Git reconciler can update sticky recognition and
            // the active directory registry. Publish the post-reconcile
            // snapshot, not the one captured before that repair.
            previewed = await previewCodeAgentTerritory({
              cwd: workspace.path,
              workspaceRoot: workspace.path,
              repoRoot: workspace.repoRoot,
            });
          }
          await fenceWorkspaceDesignDirectoryIfPresent(workspace);
          this.agents.refreshNativeCodeTerritoryContext(
            workspace.id,
            workspace.path,
            previewed,
          );
        };
        const preview = (workspace: ReconcileTarget) =>
          previewCodeAgentTerritory({
            cwd: workspace.path,
            workspaceRoot: workspace.path,
            repoRoot: workspace.repoRoot,
          });
        type ReconcileTransition = "none" | "managed" | "global";
        const managedWorkspaceFor = (workspace: ReconcileTarget) => {
          try {
            const managed = getWorkspaceById(workspace.id);
            return managed &&
              managed.archivedAt == null &&
              canonical(managed.path) === canonical(workspace.path)
              ? managed
              : null;
          } catch {
            return null;
          }
        };
        const publishUnderHeldAuthority = (workspace: ReconcileTarget) =>
          withDesignWorkspaceMutation(workspace.path, async () => {
            let prospective: Awaited<
              ReturnType<typeof previewCodeAgentTerritory>
            >;
            try {
              prospective = await preview(workspace);
            } catch (error) {
              await fenceWorkspaceDesignDirectoryIfPresent(workspace);
              throw error;
            }
            await publish(workspace, prospective);
          });
        const reconcileTargetsFrom = async (
          startIndex: number,
          globalGateHeld: boolean,
        ): Promise<void> => {
          for (let index = startIndex; index < targets.length; index += 1) {
            const workspace = targets[index]!;
            if (
              workspace.archivedAt != null ||
              !fs.existsSync(workspace.path)
            ) {
              continue;
            }
            const managedWorkspace = managedWorkspaceFor(workspace);
            const needsTransition = await withDesignWorkspaceMutation(
              workspace.path,
              async (): Promise<ReconcileTransition> => {
                let prospective: Awaited<
                  ReturnType<typeof previewCodeAgentTerritory>
                >;
                try {
                  prospective = await preview(workspace);
                } catch (error) {
                  // A new invalid pointer, symlink, or hard-link alias is itself
                  // an authority change. Managed collection islands keep this
                  // owner-local; external/main owners still participate in the
                  // app-wide registered union.
                  if (!globalGateHeld) {
                    return managedWorkspace ? "managed" : "global";
                  }
                  await fenceWorkspaceDesignDirectoryIfPresent(workspace);
                  throw error;
                }

                const localAuthorityChanged =
                  !globalGateHeld &&
                  this.agents.workspaceTerritoryChanged(
                    workspace.id,
                    workspace.path,
                    prospective,
                    { actor: "design-agent" },
                  );
                if (localAuthorityChanged) {
                  return managedWorkspace ? "managed" : "global";
                }
                await publish(workspace, prospective);
                return "none";
              },
            );
            if (needsTransition === "none") continue;

            if (needsTransition === "managed" && managedWorkspace) {
              await this.withDesignTerritoryTransition(
                [
                  {
                    workspaceId: managedWorkspace.id,
                    designDirectory: path.join(
                      managedWorkspace.path,
                      ...designDirectoryNameFor(managedWorkspace.path).split(
                        "/",
                      ),
                    ),
                  },
                ],
                () => publishUnderHeldAuthority(workspace),
              );
              continue;
            }

            // External/main owners contribute to the registered Design context
            // policy (and to cloud Code's immutable deny union). Keep the
            // global Design gate closed through the rest of the batch.
            await this.withGlobalDesignTerritoryTransition(() =>
              reconcileTargetsFrom(index, true),
            );
            return;
          }
        };
        await reconcileTargetsFrom(0, false);
      })
      .catch((error) => {
        console.warn(
          `[design-territory] ${source} reconciliation failed; scoped Design authority remains fail-closed while native Code stays available: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      });
  }

  private assertWorkspaceProcessStartAllowed(
    workspaceId: string | null | undefined,
  ): void {
    const message = this.workspaceProcessStartBlock(workspaceId);
    if (!message) return;
    throw new GitError({
      code: "VALIDATION_FAILED",
      message,
      remediation:
        "Wait for the workspace operation to finish, then try again.",
      context: { workspaceId },
    });
  }

  /** User-facing process admission waits behind the complete registered-owner
   * transition queue instead of turning a short containment handoff into a
   * terminal validation error. The loop matters because another transition
   * can join the tail while the caller is parked. Conversation binds may abort
   * the wait when a newer bind/close supersedes them. All non-transient
   * workspace and containment failures are still revalidated by the caller's
   * ordinary fail-closed assertion immediately after this returns. */
  private async waitForGlobalDesignTerritoryTransition(
    signal?: AbortSignal,
  ): Promise<boolean> {
    // Local Code has no Design-derived execution authority. Git, Setup, Run,
    // fork, resume, and ordinary workspace operations therefore never wait for
    // a Design identity publication.
    return !signal?.aborted;
  }


  private designTransitionInterruptedProcessStart(error: unknown): boolean {
    return (
      isGitError(error) &&
      error.code === "VALIDATION_FAILED" &&
      isDesignTerritoryTransitionMessage(error.message)
    );
  }

  /** Canonical managed owner for a process/session. Desktop clients normally
   *  send both fields, but older callers sent only cwd; resolving both prevents
   *  those sessions from escaping archive/delete cleanup. */
  private workspaceIdForProcess(
    workspaceId: string | null | undefined,
    cwd: string | null | undefined,
  ): string | null {
    return (
      this.workspace.workspaceIdForCwd(cwd ?? undefined) ??
      this.workspace.workspaceIdForCwd(workspaceId ?? undefined) ??
      workspaceId ??
      null
    );
  }

  private workspaceIdForAgentSession(sessionId: string): string | null {
    const bound = this.sessionWorkspace.get(sessionId);
    const primary = this.agents.sessionWorkspaceBinding(sessionId);
    if (primary) {
      const owner = this.workspaceIdForProcess(
        primary.workspaceId ?? bound,
        primary.cwd,
      );
      if (owner) return owner;
    }
    if (bound) return bound;
    const chatId = this.sessionChat.get(sessionId);
    const location = chatId ? getChatLocation(chatId) : null;
    return this.workspaceIdForProcess(
      location?.workspaceId ?? null,
      location?.folder ?? null,
    );
  }

  /** Register an asynchronous start/mutation before yielding the event loop. The
   *  lifecycle reaper drains this exact workspace's set before it enumerates
   *  PTYs/sessions; finally removes the promise on every success/failure path. */
  private trackWorkspaceProcessStart<T>(
    workspaceId: string | null | undefined,
    start: Promise<T>,
  ): Promise<T> {
    if (!workspaceId) return start;
    let starts = this.workspaceProcessStarts.get(workspaceId);
    if (!starts) {
      starts = new Set<Promise<unknown>>();
      this.workspaceProcessStarts.set(workspaceId, starts);
    }
    const tracked = start.finally(() => {
      const current = this.workspaceProcessStarts.get(workspaceId);
      current?.delete(tracked);
      if (current?.size === 0) this.workspaceProcessStarts.delete(workspaceId);
    });
    starts.add(tracked);
    return tracked;
  }

  /** Fetch submodules before setup and run-on-create when the repository's
   *  Local `git.fetch_submodules` setting is on. Archive/delete blocks new
   *  process starts and then drains this one, so the poll aborts the clone
   *  well inside that drain's deadline. Never rejects. */
  private fetchCreatedWorkspaceSubmodules(workspaceId: string): Promise<void> {
    if (!this.workspaceAllowsProcessStart(workspaceId)) return Promise.resolve();
    const controller = new AbortController();
    const watch = setInterval(() => {
      if (!this.workspaceAllowsProcessStart(workspaceId)) controller.abort();
    }, 500);
    watch.unref?.();
    const run = fetchCreatedWorkspaceSubmodules(workspaceId, controller.signal)
      .then((note) => {
        if (note && this.workspaceAllowsProcessStart(workspaceId)) {
          this.setup.recordNote(workspaceId, note);
        }
      })
      .catch((error) => {
        console.error(`[submodules] fetch failed for ${workspaceId}:`, error);
      })
      .finally(() => clearInterval(watch));
    return this.trackWorkspaceProcessStart(workspaceId, run);
  }

  /** Register a Code actor in the ordinary owner-local lifecycle drain. Only
   * qualified cloud Code also participates in app-wide Design-authority
   * handoff; local native Code has no such authority. */
  private trackRepositoryCodeAuthorityStart<T>(
    workspaceId: string | null | undefined,
    start: Promise<T>,
  ): Promise<T> {
    return workspaceId
      ? this.trackWorkspaceProcessStart(workspaceId, start)
      : start;
  }

  private trackAgentSessionStart<T>(
    workspaceId: string | null,
    start: (signal: AbortSignal) => Promise<T>,
    conversationSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const signal = conversationSignal
      ? AbortSignal.any([controller.signal, conversationSignal])
      : controller.signal;
    const completion = this.trackRepositoryCodeAuthorityStart(
      workspaceId,
      start(signal),
    );
    if (!workspaceId) return completion;
    let admissions = this.workspaceAgentAdmissions.get(workspaceId);
    if (!admissions) {
      admissions = new Set();
      this.workspaceAgentAdmissions.set(workspaceId, admissions);
    }
    const admission = { controller, completion };
    admissions.add(admission);
    return completion.finally(() => {
      const current = this.workspaceAgentAdmissions.get(workspaceId);
      current?.delete(admission);
      if (current?.size === 0) {
        this.workspaceAgentAdmissions.delete(workspaceId);
      }
    });
  }

  private beginConversationBind(
    conversationId: string | undefined,
  ): number | null {
    if (!conversationId) return null;
    const token = ++this.conversationBindSerial;
    this.conversationBindTokens.set(conversationId, token);
    // A newer bind supersedes the older one's admission the same way a close
    // does: if the superseded operation is still queued in the admission gate,
    // cancel it there so it never burns a slot building a world nobody wants.
    this.conversationBindAborts.get(conversationId)?.controller.abort();
    this.conversationBindAborts.set(conversationId, {
      token,
      controller: new AbortController(),
    });
    return token;
  }

  /** The gate-cancellation signal for a bind minted by beginConversationBind.
   * Undefined when the bind was already superseded — the caller's own
   * stale-bind check is about to throw anyway. */
  private conversationAdmissionSignal(
    conversationId: string | undefined,
    token: number | null,
  ): AbortSignal | undefined {
    if (!conversationId || token === null) return undefined;
    const entry = this.conversationBindAborts.get(conversationId);
    return entry?.token === token ? entry.controller.signal : undefined;
  }

  /** Release a completed/failed bind token without deleting a newer bind or a
   * close invalidation that superseded it while the adapter was awaiting. */
  private finishConversationBind(
    conversationId: string | undefined,
    token: number | null,
  ): void {
    if (
      conversationId &&
      token !== null &&
      this.conversationBindTokens.get(conversationId) === token
    ) {
      this.conversationBindTokens.delete(conversationId);
    }
    if (
      conversationId &&
      token !== null &&
      this.conversationBindAborts.get(conversationId)?.token === token
    ) {
      this.conversationBindAborts.delete(conversationId);
    }
  }

  private setExecutionOwner(executionId: string, clientId: string): void {
    // A reconnect can replay its journal before adopting the live session.
    // Never carry the previous owner's deadline across that handoff.
    if (this.localRuntimeClocks && this.router.ownerOf(executionId) !== clientId)
      this.localRuntimeClocks.changed(executionId);
    this.router.setOwner(executionId, clientId);
  }

  /** Register the route fields needed by stream routing and persistence. For a
   * resume this runs before adapter.loadSession, closing the window where an
   * adapter update had no owner/chat/workspace and therefore broadcast. */
  private registerAgentExecutionRoute(input: {
    executionId: string;
    agentId: string;
    ownerId: string;
    chatId?: string;
    workspaceId?: string | null;
  }): void {
    this.sessionUpdateBatcher?.flush(input.executionId);
    this.setExecutionOwner(input.executionId, input.ownerId);
    this.sessionAgent.set(input.executionId, input.agentId);
    if (input.chatId) {
      this.sessionChat.set(input.executionId, input.chatId);
      this.conversationExecution.set(input.chatId, input.executionId);
      this.warmTurnSnapshot(input.chatId);
    }
    if (input.workspaceId) {
      this.sessionWorkspace.set(input.executionId, input.workspaceId);
    }
  }

  /** When each chat folder last queued a warm, and each repository top was warmed. */
  private readonly snapshotWarmQueuedAt = new Map<string, number>();
  private readonly snapshotWarmedAt = new Map<string, number>();
  /** The warm running for a repository top; a turn there waits for it. */
  private readonly snapshotWarmInFlight = new Map<string, Promise<void>>();
  /** Warms run one at a time, so restoring many sessions never fans out Git. */
  private snapshotWarmQueue: Promise<void> = Promise.resolve();
  private snapshotWarmStopped = false;
  private readonly snapshotWarmControllers = new Set<AbortController>();

  /** Every turn waits for a pre-turn snapshot of its worktree. Once a chat's
   * agent session exists, fill the engine's snapshot cache for that checkout
   * in the background so the first turn reuses stat data the engine's own Git
   * recorded instead of hashing every file. Best effort and never awaited:
   * at most once per repository every ten minutes, skipped while the
   * workspace is being archived or removed (which also waits for it), after
   * the engine stops, and where the cache is disabled. */
  private warmTurnSnapshot(chatId: string): void {
    const location = getChatLocation(chatId);
    const folder = location?.folder;
    if (!folder || this.snapshotWarmStopped) return;
    const now = Date.now();
    if (!rememberWarm(this.snapshotWarmQueuedAt, folder, now)) return;
    const workspaceId = location?.workspaceId ?? resolveWorkspaceIdForFolder(folder);
    const allowed = () => !this.snapshotWarmStopped && (!workspaceId || this.workspaceAllowsProcessStart(workspaceId));
    this.snapshotWarmQueue = this.snapshotWarmQueue.then(async () => {
      if (!allowed()) {
        this.snapshotWarmQueuedAt.delete(folder);
        return;
      }
      if (!(await isGitWorkTree(folder))) return;
      const root = (await repoToplevel(folder)) ?? folder;
      // Re-check with no await before registering: an archive or delete that
      // began meanwhile must not find a warm it never drained.
      if (!allowed()) {
        this.snapshotWarmQueuedAt.delete(folder);
        return;
      }
      if (!rememberWarm(this.snapshotWarmedAt, root, Date.now())) return;
      // Archive/delete drains starts within seconds; abandon the warm (its Git
      // is killed) as soon as the workspace blocks starts or the engine stops.
      const controller = new AbortController();
      this.snapshotWarmControllers.add(controller);
      const watch = setInterval(() => { if (!allowed()) controller.abort(); }, 100);
      const warm = warmSnapshotIndex(root, controller.signal).then(() => undefined, () => undefined).finally(() => {
        clearInterval(watch);
        this.snapshotWarmControllers.delete(controller);
      });
      this.snapshotWarmInFlight.set(root, warm);
      try {
        await this.trackWorkspaceProcessStart(workspaceId, warm);
      } finally {
        if (this.snapshotWarmInFlight.get(root) === warm) this.snapshotWarmInFlight.delete(root);
      }
    }).catch(() => {});
  }

  /** Remove all engine-owned routing for an execution. A provider process exit
   * can race the prompt promise's own finalizer, so that path may preserve the
   * turn record until its existing settle logic completes. */
  private clearAgentExecutionRoute(
    executionId: string,
    opts: { preservePrompt?: boolean } = {},
  ): void {
    this.sessionUpdateBatcher?.flush(executionId);
    const conversationId = this.sessionChat.get(executionId);
    this.steeringReceipts.delete(executionId);
    this.router.clearOwner(executionId);
    this.sessionAgent.delete(executionId);
    this.sessionChat.delete(executionId);
    this.sessionWorkspace.delete(executionId);
    this.sessionMessages.delete(executionId);
    this.sessionLoadResponses.delete(executionId);
    this.backgroundWork.ended(executionId);
    this.latestTurnCheckpoints.delete(executionId);
    this.detachedProviderBindings.delete(executionId);
    this.exitedAgentExecutions.delete(executionId);
    this.clearPendingAgentInteractions(executionId);
    if (!opts.preservePrompt) {
      this.releasePromptContext(executionId);
      this.promptSessions.delete(executionId);
    }
    if (
      conversationId &&
      this.conversationExecution.get(conversationId) === executionId
    ) {
      this.conversationExecution.delete(conversationId);
    }
    this.activityHeartbeat.refresh();
  }

  private persistProviderIdentityForChat(
    chatId: string | undefined,
    agentId: string,
    providerBinding: ProviderBinding | null | undefined,
    providerMetadata?: ProviderMetadata | null,
  ): void {
    if (!chatId || !providerBinding) return;
    try {
      updateChatProviderIdentity(
        chatId,
        agentId,
        providerBinding,
        providerMetadata,
      );
    } catch (err) {
      // Identity durability is best-effort at the engine boundary; never break
      // provider startup/streaming. The renderer's chat-state mirror remains a
      // second write path whenever its surface stays mounted.
      console.warn(
        `[agents] failed to persist provider binding for chat ${chatId}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  /** Prevent an adapter response that resolves after provider deletion from
   * resurrecting the deleted durable handle in caches, SQLite, or the
   * renderer. A genuinely different replacement binding supersedes the marker
   * and is allowed through. */
  private withoutDetachedProviderIdentity<
    T extends {
      providerBinding?: ProviderBinding;
      providerMetadata?: ProviderMetadata;
    },
  >(executionId: string, value: T): T {
    const detached = this.detachedProviderBindings.get(executionId);
    if (!detached || !value.providerBinding) return value;
    if (!sameProviderBinding(detached, value.providerBinding)) {
      this.detachedProviderBindings.delete(executionId);
      return value;
    }
    const next = { ...value };
    delete next.providerBinding;
    delete next.providerMetadata;
    return next;
  }

  private conversationBindIsCurrent(
    conversationId: string | undefined,
    token: number | null,
  ): boolean {
    return (
      !conversationId ||
      token === null ||
      this.conversationBindTokens.get(conversationId) === token
    );
  }

  private invalidateConversationBind(conversationId: string | undefined): void {
    if (!conversationId) return;
    this.conversationBindTokens.delete(conversationId);
    const abortEntry = this.conversationBindAborts.get(conversationId);
    if (abortEntry) {
      this.conversationBindAborts.delete(conversationId);
      abortEntry.controller.abort();
    }
  }

  private async waitForConversationClose(
    conversationId: string | undefined,
  ): Promise<void> {
    if (!conversationId) return;
    for (;;) {
      const flight = this.conversationCloseFlights.get(conversationId);
      if (!flight) return;
      await flight.catch(() => {});
    }
  }

  /** A transcript reset is one exact-chat lifecycle operation. Create/load
   * waits on the same barrier as close; already-admitted prompts are settled
   * before the service captures its undo record or truncates history. */
  private async withConversationMutation<T>(
    chatId: string,
    apply: (retire: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const previous = this.conversationCloseFlights.get(chatId);
    let release!: () => void;
    const flight = new Promise<void>((resolve) => { release = resolve; });
    this.conversationCloseFlights.set(chatId, flight);
    try {
      if (previous) await previous.catch(() => {});
      return await apply(async () => {
        this.invalidateConversationBind(chatId);
        const executions = new Map<string, string>();
        for (const [executionId, owner] of this.sessionChat) {
          const agentId = this.sessionAgent.get(executionId);
          if (owner === chatId && agentId) executions.set(executionId, agentId);
        }
        // Prompt preparation is live work too, even before promptSessions is
        // populated or if adapter exit has already removed part of its route.
        for (const prompt of this.activePromptContexts.values()) {
          if (prompt.chatId === chatId) executions.set(prompt.sessionId, prompt.agentId);
        }
        await this.cancelLiveAgentSessions(executions.keys());
        for (const executionId of executions.keys()) {
          const prompt = this.activePromptContexts.get(executionId);
          if (prompt) {
            // Its bookkeeping was settled above. A late provider completion
            // must not rewrite a turn restored by Undo under the same id.
            prompt.turnRowSettled = true;
            prompt.terminalPublished = true;
          }
          this.activeTurnSnapshots.delete(executionId);
          this.clearAgentExecutionRoute(executionId);
        }
        await Promise.all([...executions].map(([executionId, agentId]) =>
          this.agents.endSession(agentId, executionId),
        ));
      });
    } finally {
      release();
      if (this.conversationCloseFlights.get(chatId) === flight) {
        this.conversationCloseFlights.delete(chatId);
      }
    }
  }

  private staleConversationBindFailure(
    stage: "newSession" | "loadSession" | "forkSession",
  ): AgentFailureError {
    return new AgentFailureError({
      // Losing this engine-local ownership race says nothing about the
      // provider's durable thread. In particular, it must never trigger the
      // renderer's provider-binding invalidation path.
      kind: "lifecycle-superseded",
      stage,
      message:
        "The conversation was closed or superseded while its provider operation was in progress.",
    });
  }

  private async cancelWorkspaceStartsForCleanup(
    workspaceId: string,
    belongsToWorkspace: (folder: string) => boolean,
  ): Promise<void> {
    // Cancel manager-owned PRE-SPAWN flights before waiting: setup/run env
    // resolution can otherwise consume the whole lifecycle timeout even
    // though no child exists yet. These cancel-only entry points must never
    // kill a live PTY — kill() drops the session synchronously and
    // waitForExit() resolves true for an unknown one, so anything killed
    // before the enumeration below would be invisible to the exit wait and
    // the worktree could be removed while the process is still exiting.
    // The live ones are stopped after their exit observers are registered.
    this.setup.cancelPendingStart(workspaceId);
    this.runs.cancelPendingStartsForWorkspace(workspaceId);
    // Close/supersede only binds owned by this checkout. A session may not
    // have an execution id yet, so its durable chat is the fallback owner.
    for (const conversationId of this.conversationBindAborts.keys()) {
      const location = getChatLocation(conversationId);
      if (
        location &&
        (location.folder
          ? belongsToWorkspace(location.folder)
          : location.workspaceId === workspaceId)
      ) {
        this.invalidateConversationBind(conversationId);
      }
    }
    const admissions = [
      ...(this.workspaceAgentAdmissions.get(workspaceId) ?? []),
    ];
    for (const admission of admissions) admission.controller.abort();
    // Provider retirement includes process proof and outstanding grants.
    // Keep archive ownership until that contract finishes; its successful
    // completion must not lose a race against the ordinary start timeout.
    await Promise.allSettled(
      admissions.map((admission) => admission.completion),
    );
    // Starts already admitted before this lifecycle acquired its
    // single-flight may still be resolving environment/session state and
    // therefore have no PTY/session to enumerate yet. Wait for them first.
    // Starts arriving after acquisition fail the lifecycle gate.
    await this.waitForWorkspaceProcessStarts(workspaceId);
  }

  private async stopWorkspaceProcesses(
    workspaceId: string,
    worktreePath: string,
    belongsToWorkspace: (folder: string) => boolean,
    terminalIds: ReadonlySet<string>,
  ): Promise<void> {
    const ptyIds = this.pty
      .list()
      .filter((session) => belongsToWorkspace(session.cwd))
      .map((session) => session.sessionId);
    const ptyIdSet = new Set(ptyIds);
    // Register exit observers BEFORE the managers call kill(); a fast process
    // can otherwise exit between kill and waiter registration.
    const exitWaits = ptyIds.map((sessionId) =>
      this.pty.waitForExit(sessionId),
    );
    this.setup.stop(workspaceId);
    this.runs.stopAllForWorkspace(workspaceId);
    // Approved Design style builds are repository tasks in this checkout too.
    // Observed now so a rejection before the proof below is never unhandled.
    const designBuildsStopped = stopDesignStyleBuilds(belongsToWorkspace);
    designBuildsStopped.catch(() => undefined);
    for (const sessionId of terminalIds) {
      // Exited terminals have only a registry row, no process. Live ones
      // take the normal explicit-close path and disappear on PTY_EXIT.
      if (ptyIdSet.has(sessionId)) {
        this.explicitlyClosing.add(sessionId);
        this.pty.kill(sessionId);
      }
    }
    // Cover any engine-owned process cwd'd here that is not represented in
    // setup/run/terminal registries. The operation owns this workspace, so no
    // writer may survive into snapshot/removal.
    for (const sessionId of ptyIds) {
      if (!terminalIds.has(sessionId) && this.pty.has(sessionId)) {
        this.pty.kill(sessionId);
      }
    }
    const observed = await Promise.all(exitWaits);
    if (observed.some((exited) => !exited)) {
      throw new GitError({
        code: "GIT_COMMAND_FAILED",
        message: `Couldn't stop every process using ${worktreePath}`,
        remediation:
          "The workspace remains live. Close its terminals and running tasks, then retry.",
        context: {
          workspaceId,
          worktreePath,
          processCount: observed.filter((exited) => !exited).length,
        },
      });
    }
    try {
      await Promise.all([
        this.setup.proveWorkspaceBoundaryStopped(workspaceId),
        this.runs.proveWorkspaceBoundariesStopped(workspaceId),
        designBuildsStopped,
      ]);
    } catch (error) {
      throw new GitError({
        code: "CONTAINMENT_TEARDOWN_FAILED",
        message: `Couldn't prove repository-task containment stopped for ${worktreePath}`,
        cause: error,
        remediation:
          "The workspace remains live. Restart Zeros so stale process-domain recovery can run, then retry.",
        context: { workspaceId, worktreePath },
      });
    }
  }

  /** Drain work admitted before archive/delete acquired its lifecycle flight.
   *  Looping covers a start that registered just before acquisition while an
   *  earlier one was already being awaited. Fail closed after a bounded wait:
   *  the checkout remains live, so the delayed start is still safe to finish. */
  private async waitForWorkspaceProcessStarts(
    workspaceId: string,
  ): Promise<void> {
    const deadline = Date.now() + 5_000;
    while ((this.workspaceProcessStarts.get(workspaceId)?.size ?? 0) > 0) {
      const starts = [...(this.workspaceProcessStarts.get(workspaceId) ?? [])];
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new GitError({
          code: "GIT_COMMAND_FAILED",
          message: "A workspace operation is still settling.",
          remediation:
            "The workspace remains live. Wait for Git, setup, runs, or agents to settle, then retry.",
          context: { workspaceId, processCount: starts.length },
        });
      }
      let timer: ReturnType<typeof setTimeout> | null = null;
      const settled = await Promise.race([
        Promise.allSettled(starts).then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), remaining);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (!settled) {
        throw new GitError({
          code: "GIT_COMMAND_FAILED",
          message: "A workspace operation is still settling.",
          remediation:
            "The workspace remains live. Wait for Git, setup, runs, or agents to settle, then retry.",
          context: { workspaceId, processCount: starts.length },
        });
      }
    }
  }

  /** Start every `run_on_create` run action for a freshly-created workspace
   *  (immediately when the repo has no setup script, else once setup passes —
   *  see the workspace.create block in handleWorkspaceRequest). Platform-
   *  filtered like the renderer's tabs; best-effort — a run failure must
   *  never surface on the create flow. */
  private startRunOnCreateActions(workspaceId: string, setupPassed = false): void {
    // A workspace an agent created gets its setup, not the user's auto-run
    // processes (dev servers per child would compete for ports and memory).
    if (this.localOrchestrationWorkspaces.delete(workspaceId)) return;
    try {
      const ws = getWorkspaceById(workspaceId);
      if (!ws?.path || !this.workspaceAllowsProcessStart(workspaceId)) return;
      const actions = filterRunActionsForPlatform(
        resolveRunActions(ws.path, { setupPassed }),
        normalizeRunPlatform(process.platform),
      );
      for (const action of actions) {
        if (!action.runOnCreate) continue;
        void this.trackRepositoryCodeAuthorityStart(
          workspaceId,
          this.runs.start({
            sessionId: runSessionId(ws.path, action.id),
            workspaceId: ws.id,
            actionId: action.id,
            command: action.command,
            oneShot: runActionOneShot(action),
            cwd: ws.path,
            repoRoot: ws.repoRoot,
            exclusive: exclusiveWorkspaceRuns(ws.path),
          }),
        ).catch((err) =>
          console.error(
            `[run] run-on-create "${action.id}" failed for ${workspaceId}:`,
            err,
          ),
        );
      }
    } catch {
      /* settings/state unavailable — skip auto-runs */
    }
  }

  // ── Message Routing ────────────────────────────────────

  /** Relay a CAUGHT engine-side error to a client for PostHog error tracking
   *  (gap A — the engine has no PostHog client of its own, so handled errors
   *  would otherwise only reach the log). Scrubbed to metadata only: error
   *  class/name + redacted message/stack + GitError code. Skips expected,
   *  user-correctable control-flow codes so error tracking stays signal —
   *  those still surface in the renderer's `git_op` funnel. Never throws
   *  (telemetry must not break request handling). */
  private reportEngineError(
    client: TransportClient,
    origin: string,
    err: unknown,
  ): void {
    try {
      if (err instanceof CodeReviewError) return;
      const code = isGitError(err) ? err.code : undefined;
      if (code && EXPECTED_ENGINE_ERROR_CODES.has(code)) return;
      const s = scrubError(err);
      client.send(
        createMessage({
          type: "ENGINE_ERROR",
          source: "engine",
          origin,
          name: s.name,
          message: s.message,
          stack: s.stack,
          code,
          severity: engineErrorSeverity(code),
        }),
      );
    } catch {
      /* never let telemetry break the engine */
    }
  }

  private async handleMessage(
    msg: EngineMessage,
    client: TransportClient,
  ): Promise<void> {
    // Prompt activity belongs to the accepted turn, starting before its first
    // await. Its original RPC can remain unresolved after verified retirement;
    // counting that promise too would keep renewing an abandoned work lease.
    if (msg.type === "CONNECTED" || msg.type === "HEARTBEAT" || msg.type === "LOCAL_CHAT_QUEUE_STATE" || msg.type === "AGENT_PROMPT") {
      return await this.dispatchMessage(msg, client);
    }
    return await this.activityHeartbeat.track(() => this.dispatchMessage(msg, client));
  }

  private async dispatchMessage(
    msg: EngineMessage,
    client: TransportClient,
  ): Promise<void> {
    // Account-binding ENFORCEMENT gate. When binding is REQUIRED, a remote client
    // must complete CONNECTED (valid access token → clientAccount populated)
    // before ANY privileged message is processed — otherwise "never send
    // CONNECTED" would silently bypass the requirement (the per-message handlers
    // don't consult the bound identity). Fails CLOSED.
    if (
      remoteMustBindFirst({
        clientKind: client.kind,
        required: this.accountAuth?.required ?? false,
        verified: this.clientAccount.has(client.id),
        msgType: msg.type,
      })
    ) {
      client.close(1008, "account binding required");
      return;
    }
    // Route by prefix so agent message coverage has one dispatcher-owned switch.
    if (msg.type.startsWith("AGENT_")) {
      await this.handleAgentMessage(msg, client);
      return;
    }
    switch (msg.type) {
      case "CONNECTED": {
        // Version negotiation. A remote client may lag the engine after a
        // release; reject cleanly rather than mis-parse.
        // A missing protocolVersion = legacy client, assumed compatible.
        const v = msg.protocolVersion;
        if (typeof v === "number" && !isCompatible(v)) {
          client.send(
            createMessage({
              type: "CONNECTION_REJECTED",
              source: "engine",
              reason:
                v < MIN_SUPPORTED_PROTOCOL
                  ? "protocol-too-old"
                  : "protocol-too-new",
              message: `Engine speaks protocol ${MIN_SUPPORTED_PROTOCOL}–${PROTOCOL_VERSION}; client sent ${v}.`,
              engineProtocolVersion: PROTOCOL_VERSION,
              minProtocolVersion: MIN_SUPPORTED_PROTOCOL,
            }),
          );
          client.close(1002, "protocol version mismatch");
          break;
        }
        // Optional account-binding: verify a remote client's access token.
        await this.verifyAccountBinding(msg, client);
        break;
      }
      case "LOCAL_CHAT_QUEUE_STATE": {
        if (client.kind !== "local" || !this.localRuntimeClocks) return;
        const snapshot = this.localQueues.get(client.id) ?? new Map<string, boolean>();
        if (snapshot.get(msg.chatId) === msg.pending) return;
        snapshot.set(msg.chatId, msg.pending);
        this.localQueues.set(client.id, snapshot);
        const execution = this.conversationExecution.get(msg.chatId);
        if (execution) this.localRuntimeClocks.changed(execution);
        return;
      }
      case "HEARTBEAT":
        // No response needed
        break;
      case "GITHUB_TOKEN_SET":
        // Option B: the host (Electron-main, the safeStorage owner) seeds the
        // engine's in-memory GitHub token over the bridge. LOCAL clients only.
        if (!this.isHostRelayClient(client)) seedGithubToken(msg.token);
        break;
      case "OWNER_SIGNED_OUT":
        // The desktop owner signed out. LOCAL clients only — a remote client must
        // never be able to clear the owner binding (that would be the inverse of
        // privilege escalation: dropping every device's gate). Fire-and-forget.
        if (client.kind === "local") this.clearOwnerBinding();
        break;
      case "WORKSPACE_REQUEST":
        await this.handleWorkspaceMessage(msg, client);
        break;
      // (Removed) WORKSPACE_APPROVAL_RESPONSE — the per-op host-approval broker
      // was never wired to a desktop prompt, so it always timed out and silently
      // broke remote writes. The real, intentional gate is the per-workspace
      // remote-restriction list (see authorizeRemoteWrite); a paired device is a
      // trusted operator. An unknown message type now falls through to default.
      case "PTY_CREATE":
        await this.handlePtyCreate(msg, client);
        break;
      case "PTY_WRITE":
        // Shared terminal (multiplayer): ANY paired device may type into it —
        // the only gate is the per-workspace restriction (remote clients refused
        // for a restricted/unknown workspace; local desktop always allowed).
        if (this.mayOperateTerminal(client, msg.sessionId)) {
          if (msg.clear) this.clearTerminal(msg.sessionId);
          this.pty.write(msg.sessionId, msg.data);
        }
        break;
      case "PTY_RESIZE":
        if (this.mayOperateTerminal(client, msg.sessionId)) {
          this.pty.resize(msg.sessionId, msg.cols, msg.rows);
        }
        break;
      case "PTY_KILL":
        if (this.mayOperateTerminal(client, msg.sessionId)) {
          if (msg.stop) this.commands.stop(msg.sessionId);
          else if (this.commands.get(msg.sessionId)?.hidden) this.commands.close(msg.sessionId);
          else if (this.pty.has(msg.sessionId)) {
            // EXPLICIT close of a LIVE terminal: flag it so onExit removes it for
            // every device (vs a natural exit, which keeps it as "(exited)").
            this.explicitlyClosing.add(msg.sessionId);
            this.pty.kill(msg.sessionId);
          } else if (this.terminals.remove(msg.sessionId)) {
            // Closing an already-EXITED terminal — no live pty to kill (so no
            // onExit fires); drop the registry entry directly.
            this.broadcastTerminalsChanged();
          }
        }
        break;
      case "PTY_LIST": {
        const terminals = this.terminals.visibleTo({
          isRemote: this.isHostRelayClient(client),
          restricted: listRemoteRestrictedWorkspaceIds(),
          workspaceId:
            typeof msg.workspaceId === "string" && msg.workspaceId
              ? msg.workspaceId
              : undefined,
        });
        client.send(
          createMessage({
            type: "PTY_LIST_RESULT",
            source: "engine",
            requestId: msg.id,
            terminals,
            // A local resource monitor needs process OWNERSHIP, not a name
            // heuristic. Include every live PtyService root (shared terminal,
            // Run, Setup, ephemeral command) only for the trusted desktop.
            // PID is sufficient: never send session IDs, cwd, argv, or other
            // private metadata, and never expose even the census to a relay.
            ...(client.kind === "local"
              ? {
                  processPids: this.pty.list().map((process) => process.pid),
                  processWorkspaces: this.processWorkspaceCensus(),
                }
              : {}),
          }),
        );
        break;
      }
      case "RESOLVE_AGENT_BINARY":
        await this.handleResolveAgentBinary(msg, client);
        break;
      default:
        break;
    }
  }

  /** Which numbered workspace owns each terminal and agent root, so Resources
   *  can tell two "Claude Code" rows apart. */
  private processWorkspaceCensus(): PtyProcessWorkspace[] {
    try {
      return processWorkspaces([
        ...this.pty.list().map((session) => {
          const workspaceId = this.terminals.get(session.sessionId)?.workspaceId;
          return {
            pid: session.pid,
            workspace: (workspaceId ? getWorkspaceById(workspaceId) : null) ?? getWorkspaceByPath(session.cwd),
          };
        }),
        ...this.agents.agentProcessRoots().map((root) => ({
          pid: root.pid,
          workspace: (root.workspaceId ? getWorkspaceById(root.workspaceId) : null) ??
            (root.cwd ? getWorkspaceByPath(root.cwd) : null),
        })),
      ]);
    } catch {
      // Labels are optional: the PID census still answers without them.
      return [];
    }
  }

  /** Host paths are available only to the Local desktop. Embedded Claude
   * commands also discover installs, while terminal presets use explicit
   * provider overrides so their own launch commands remain the fallback. */
  private async handleResolveAgentBinary(
    msg: Extract<EngineMessage, { type: "RESOLVE_AGENT_BINARY" }>,
    client: TransportClient,
  ): Promise<void> {
    if (client.kind !== "local") {
      // A relay device has no embedded terminal and must never be told a host
      // filesystem path. Reply IMMEDIATELY with the bare agent id — the exact
      // value the caller falls back to (bridgeResolveAgentBinary) — so it
      // resolves at once instead of waiting out the 5s bridge timeout. No host
      // path leaves the desktop; `fallback` marks it as PATH-resolved.
      client.send(
        createMessage({
          type: "AGENT_BINARY_RESOLVED",
          source: "engine",
          requestId: msg.id,
          agentId: msg.agentId,
          path: msg.agentId,
          resolvedVia: "fallback",
        }),
      );
      return;
    }
    let binPath = msg.agentId;
    let resolvedVia: "override" | "well-known" | "path" | "fallback" =
      "fallback";
    if (msg.configuredOnly) {
      if (msg.agentId === "claude" || msg.agentId === "codex") {
        const configured = applyUserProviderConfig(this.root, msg.agentId, {}).cliBinary;
        if (configured) {
          binPath = configured;
          resolvedVia = "override";
        }
      }
    } else if (msg.agentId.toLowerCase().includes("claude")) {
      const resolved = await resolveClaudeBinary();
      binPath = resolved.path;
      resolvedVia = resolved.source;
    }
    client.send(
      createMessage({
        type: "AGENT_BINARY_RESOLVED",
        source: "engine",
        requestId: msg.id,
        agentId: msg.agentId,
        path: binPath,
        resolvedVia,
      }),
    );
  }

  /**
   * Dispatch AGENT_* messages from the renderer to the native agent gateway.
   * Responses fan back out via the shared WebSocket; permission prompts are
   * pushed proactively by the gateway (not via this request path).
   */
  private async handleAgentMessage(
    msg: EngineMessage,
    client: TransportClient,
    designAdmissionRetry = 0,
  ): Promise<void> {
    // Normalize the canonical route name once at the dispatch edge. Handlers and
    // adapters still accept `sessionId` during the compatibility window, but
    // whenever a canonical executionId is present it is the route they see.
    if (
      msg.type !== "AGENT_LOAD_SESSION" &&
      "executionId" in msg &&
      typeof msg.executionId === "string"
    ) {
      msg = { ...msg, sessionId: msg.executionId } as EngineMessage;
    }
    const routedExecutionId = (msg as { sessionId?: unknown }).sessionId;
    const suppliedAgentId = (msg as { agentId?: unknown }).agentId;
    if (
      EXECUTION_ROUTED_AGENT_MESSAGES.has(msg.type) &&
      typeof routedExecutionId === "string" &&
      typeof suppliedAgentId === "string"
    ) {
      const executionAgentId = this.sessionAgent.get(routedExecutionId);
      if (executionAgentId && executionAgentId !== suppliedAgentId) {
        console.warn(
          `[agents] normalized stale agent label ${suppliedAgentId} → ${executionAgentId} ` +
            `for execution ${routedExecutionId.slice(0, 8)}…`,
        );
        msg = { ...msg, agentId: executionAgentId } as EngineMessage;
      }
    }
    // Keep lifecycle and user-authored actions visible at the dispatch
    // boundary so main.log can answer whether a prompt reached the engine.
    // Routine keyed reads are intentionally quiet: their failures still flow
    // through AGENT_ERROR, and logging every cache probe obscures the actions
    // this diagnostic exists to trace.
    if (shouldLogAgentDispatch(msg.type)) {
      const requestId = (msg as { id?: string }).id;
      const agentId = (msg as { agentId?: string }).agentId;
      const executionId =
        (msg as { executionId?: string; sessionId?: string }).executionId ??
        (msg as { sessionId?: string }).sessionId;
      console.log(
        `[agents] dispatch ${msg.type}` +
          (agentId ? ` agent=${agentId}` : "") +
          (executionId ? ` execution=${executionId.slice(0, 8)}…` : "") +
          (requestId ? ` reqId=${requestId.slice(0, 8)}…` : ""),
      );
    }
    // Capture the desktop before any await. Only pending admissions belong
    // to this lease. Existing Local turns and terminals have their own lifetime.
    const desktop = this.desktopAdmission?.signal;
    const pending = desktop && (msg.type === "AGENT_NEW_SESSION" || msg.type === "AGENT_LOAD_SESSION" ||
      msg.type === "AGENT_FORK_CONVERSATION") ? new AbortController() : undefined;
    const cancelStart = () => pending?.abort();
    if (pending) desktop?.addEventListener("abort", cancelStart, { once: true });
    const startFolder = "cwd" in msg ? msg.cwd : undefined;
    const bindCurrent = (id: string | undefined, token: number | null) =>
      !desktop?.aborted && this.conversationBindIsCurrent(id, token) && !(id && isChatErased(id)) &&
      !this.workspace.isBeingRemoved(() => (id && getChatLocation(id)?.folder) || startFolder);
    const admissionForBind = (id: string | undefined, token: number | null) => {
      const bind = this.conversationAdmissionSignal(id, token);
      return pending && bind ? AbortSignal.any([pending.signal, bind]) : pending?.signal ?? bind;
    };
    let bindToFinish: {
      conversationId: string | undefined;
      token: number | null;
    } | null = null;
    let forkSourceToFinish: string | null = null;
    try {
      switch (msg.type) {
        case "AGENT_LIST_AGENTS": {
          const agents = msg.force
            ? await this.agents.refreshRegistry()
            : await this.agents.listAgents();
          client.send(
            createMessage({
              type: "AGENT_AGENTS_LIST",
              source: "engine",
              requestId: msg.id,
              agents,
            }),
          );
          return;
        }
        case "AGENT_OPEN_BOUNDARY_PORT": {
          if (
            !this.sessionAgent.has(msg.executionId) ||
            this.remoteMayNotActOnSession(msg.executionId, client, false)
          ) {
            this.refuseSessionAccess(
              msg.id,
              this.sessionAgent.get(msg.executionId) ?? msg.agentId,
              client,
            );
            return;
          }
          const opened = await this.agents.openBoundaryPort(
            msg.executionId,
            msg.portId,
          );
          client.send(
            createMessage({
              type: "AGENT_BOUNDARY_PORT_OPENED",
              source: "engine",
              requestId: msg.id,
              executionId: msg.executionId,
              portId: msg.portId,
              url: opened.url,
              admissionUrl: opened.admissionUrl,
              expiresAt: opened.expiresAt,
            }),
          );
          return;
        }
        case "AGENT_VALIDATE_KEY": {
          const result = await this.agents.validateProviderKey(
            msg.agentId,
            msg.apiKey,
          );
          client.send(
            createMessage({
              type: "AGENT_KEY_VALIDATED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              ok: result.ok,
              ...(result.error ? { error: result.error } : {}),
            }),
          );
          return;
        }
        case "AGENT_GENERATE_TITLE": {
          // Retired wire contract: older renderers receive a harmless response
          // without starting a provider process or consuming provider credentials.
          client.send(createMessage({
            type: "AGENT_TITLE_GENERATED", source: "engine", requestId: msg.id,
            agentId: msg.agentId, title: null,
          }));
          return;
        }
        case "AGENT_NEW_SESSION": {
          if (msg.agentRole === "design") {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "newSession",
              message:
                "Separate Design-agent sessions are retired. Use Design mode in the shared agent session.",
            });
          }
          const bindToken = this.beginConversationBind(msg.chatId);
          bindToFinish = { conversationId: msg.chatId, token: bindToken };
          await this.waitForConversationClose(msg.chatId);
          if (!bindCurrent(msg.chatId, bindToken)) {
            throw this.staleConversationBindFailure("newSession");
          }
          const spawnOpts = await this.agentSpawnOpts(
            msg,
            client,
            "newSession",
          );
          if (!bindCurrent(msg.chatId, bindToken)) {
            throw this.staleConversationBindFailure("newSession");
          }
          const lifecycleWorkspaceId = this.workspaceIdForProcess(
            spawnOpts.workspaceId,
            spawnOpts.cwd,
          );
          const admissionSignal = admissionForBind(
            msg.chatId,
            bindToken,
          );
          const admissionOpened = !admissionSignal?.aborted;
          if (
            !admissionOpened ||
            !bindCurrent(msg.chatId, bindToken)
          ) {
            throw this.staleConversationBindFailure("newSession");
          }
          this.assertAgentWorkspaceProcessStartAllowed(
            lifecycleWorkspaceId,
            spawnOpts.workspaceId,
            spawnOpts.cwd,
          );
          let provisionalExecutionId: string | undefined;
          const startSession = async (sessionAdmissionSignal: AbortSignal) => {
            const initialize = await this.agents.ensureAgent(msg.agentId, {
              env: spawnOpts.env,
            });
            // ensureAgent may spawn/initialize asynchronously. Re-check
            // before the workspace-scoped session itself is created.
            this.assertAgentWorkspaceProcessStartAllowed(lifecycleWorkspaceId);
            sessionAdmissionSignal.throwIfAborted();
            if (!bindCurrent(msg.chatId, bindToken)) {
              throw this.staleConversationBindFailure("newSession");
            }
            let session: NewSessionResponse;
            try {
              const sessionOptions: NewAgentSessionOptions = {
                cwd: spawnOpts.cwd,
                env: spawnOpts.env,
                workspaceId: lifecycleWorkspaceId ?? spawnOpts.workspaceId,
                conversationId: msg.chatId,
                cliBinary: spawnOpts.cliBinary,
                admissionSignal: sessionAdmissionSignal,
                onExecutionCreated: (executionId) => {
                  if (!bindCurrent(msg.chatId, bindToken)) {
                    throw this.staleConversationBindFailure("newSession");
                  }
                  this.assertAgentSessionProcessStartAllowed(
                    executionId,
                    lifecycleWorkspaceId,
                  );
                  provisionalExecutionId = executionId;
                  this.registerAgentExecutionRoute({
                    executionId,
                    agentId: msg.agentId,
                    ownerId: client.id,
                    chatId: msg.chatId,
                    workspaceId: lifecycleWorkspaceId,
                  });
                },
              };
              session = await this.agents.newSession(msg.agentId, sessionOptions);
            } catch (err) {
              if (provisionalExecutionId) {
                this.clearAgentExecutionRoute(provisionalExecutionId);
              }
              throw err;
            }
            const executionId = session.executionId;
            if (!bindCurrent(msg.chatId, bindToken)) {
              this.clearAgentExecutionRoute(executionId);
              await this.agents
                .endSession(msg.agentId, executionId)
                .catch(() => {});
              throw this.staleConversationBindFailure("newSession");
            }
            if (
              provisionalExecutionId &&
              this.sessionAgent.get(executionId) !== msg.agentId
            ) {
              await this.agents
                .endSession(msg.agentId, executionId)
                .catch(() => {});
              throw new AgentFailureError({
                kind: "session-expired",
                stage: "newSession",
                message: "The agent execution exited while it was starting.",
              });
            }
            // Publish ownership before the tracked promise resolves so a
            // concurrently-starting reaper can discover and dispose it.
            if (!provisionalExecutionId) {
              provisionalExecutionId = executionId;
              this.registerAgentExecutionRoute({
                executionId,
                agentId: msg.agentId,
                ownerId: client.id,
                chatId: msg.chatId,
                workspaceId: lifecycleWorkspaceId,
              });
            }
            session = this.withoutDetachedProviderIdentity(
              executionId,
              session,
            );
            this.sessionLoadResponses.set(executionId, {
              ...(this.sessionLoadResponses.get(executionId) ?? {}),
              // A reload before the first prompt still needs the chat's prior
              // context. The first completed provider prompt retires this flag.
              resumedFresh: true,
              ...(session.configOptions ? { configOptions: session.configOptions, configRevision: session.configRevision } : {}),
              ...(session.modes ? { modes: session.modes } : {}),
              ...(session.models ? { models: session.models } : {}),
              ...(session.providerBinding
                ? { providerBinding: session.providerBinding }
                : {}),
              ...(session.providerMetadata
                ? { providerMetadata: session.providerMetadata }
                : {}),
            });
            try {
              this.assertAgentSessionProcessStartAllowed(
                executionId,
                lifecycleWorkspaceId,
              );
            } catch (err) {
              // The lifecycle acquired ownership while newSession was
              // awaiting the adapter. Dispose before releasing the start
              // barrier so cleanup never misses this late session.
              await this.agents
                .endSession(msg.agentId, executionId)
                .catch(() => {});
              this.clearAgentExecutionRoute(executionId);
              throw err;
            }
            // Do not durably attach a native provider thread until the
            // final admission check succeeds. A territory transition that
            // crossed the spawn will dispose this execution and retry the
            // bind; persisting first would leave an unused provider thread
            // as the chat's resume target if that retry were then closed.
            if (msg.chatId) {
              this.persistProviderIdentityForChat(
                msg.chatId,
                msg.agentId,
                session.providerBinding,
                session.providerMetadata,
              );
            }
            return { initialize, session };
          };
          const { initialize, session } = await this.trackAgentSessionStart(
            lifecycleWorkspaceId,
            startSession,
            admissionSignal,
          );
          this.assertAgentSessionProcessStartAllowed(
            session.executionId,
            lifecycleWorkspaceId,
          );
          if (!bindCurrent(msg.chatId, bindToken)) {
            const executionId = session.executionId;
            const stillRegistered =
              this.sessionAgent.get(executionId) === msg.agentId;
            this.clearAgentExecutionRoute(executionId);
            if (stillRegistered) {
              await this.agents
                .endSession(msg.agentId, executionId)
                .catch(() => {});
            }
            throw this.staleConversationBindFailure("newSession");
          }
          if (msg.chatId) {
            // Retire predecessors so their processes and streams cannot outlive
            // the chat binding; disposal must not delay the live replacement.
            const superseded: string[] = [];
            for (const [priorSessionId, boundChatId] of this.sessionChat) {
              if (
                boundChatId === msg.chatId &&
                priorSessionId !== session.executionId
              )
                superseded.push(priorSessionId);
            }
            for (const priorSessionId of superseded) {
              this.sessionUpdateBatcher.flush(priorSessionId);
              const priorAgentId =
                this.sessionAgent.get(priorSessionId) ?? msg.agentId;
              this.router.clearOwner(priorSessionId);
              this.sessionAgent.delete(priorSessionId);
              this.sessionChat.delete(priorSessionId);
              if (
                this.conversationExecution.get(msg.chatId) === priorSessionId
              ) {
                this.conversationExecution.delete(msg.chatId);
              }
              this.sessionWorkspace.delete(priorSessionId);
              this.sessionMessages.delete(priorSessionId);
              this.sessionLoadResponses.delete(priorSessionId);
              this.backgroundWork.ended(priorSessionId);
              this.detachedProviderBindings.delete(priorSessionId);
              this.exitedAgentExecutions.delete(priorSessionId);
              // endSession may leave the prompt promise unsettled, so its finally
              // cannot own retirement; identity fences make a late settle harmless.
              this.releasePromptContext(priorSessionId);
              this.clearPendingAgentInteractions(priorSessionId);
              void this.agents
                .endSession(priorAgentId, priorSessionId)
                .catch((err) =>
                  console.warn(
                    `[agents] superseded-session dispose failed for ` +
                      `${priorSessionId}: ` +
                      (err instanceof Error ? err.message : String(err)),
                  ),
                );
            }
          }
          client.send(
            createMessage({
              type: "AGENT_SESSION_CREATED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              session,
              initialize,
            }),
          );
          return;
        }
        case "AGENT_INIT_AGENT": {
          const initialize = await this.agents.initializeAgent(msg.agentId);
          client.send(
            createMessage({
              type: "AGENT_AGENT_INITIALIZED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              initialize,
            }),
          );
          return;
        }
        case "AGENT_AUTHENTICATE": {
          await this.agents.authenticate(msg.agentId, msg.methodId);
          client.send(
            createMessage({
              type: "AGENT_AUTH_COMPLETED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              methodId: msg.methodId,
            }),
          );
          return;
        }
        case "AGENT_PROMPT": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, true)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // Qualified cloud Code depends on immutable owner authority. Native
          // desktop sessions continue; scoped tools are independently revoked.
          // Retain the legacy actor check for compatibility with old state.
          if (
            this.globalDesignTerritoryTransitionCount > 0 &&
            (this.agents.sessionActor(msg.sessionId) === "design-agent")
          ) {
            const message =
              "Design territory changed while this prompt was starting. Reconnecting under the current workspace boundary.";
            client.send(
              createMessage({
                type: "AGENT_PROMPT_FAILED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                error: message,
                failure: {
                  kind: "lifecycle-superseded",
                  stage: "prompt",
                  agentId: msg.agentId,
                  message,
                },
              }),
            );
            return;
          }
          const lifecycleWorkspaceId = this.workspaceIdForAgentSession(
            msg.sessionId,
          );
          // A live/ghost prompt record is also engine-minted execution
          // authority. It can briefly outlive the route maps while an adapter
          // exit is settling, and must reach the existing concurrency/ghost
          // handling below. Territory retirement clears both together, so a
          // revoked renderer payload cannot use this exception.
          const inFlight = this.activePromptContexts.get(msg.sessionId);
          // Execution identity is engine-minted admission authority. Never
          // recreate it from an incoming prompt: a revoked route can linger in
          // an older renderer for a few milliseconds after a territory change,
          // and trusting that stale payload resurrected a route the gateway no
          // longer owned (the Codex/Claude/Cursor "engine never admitted"
          // failure). Purge any compatibility-era partial maps while rejecting
          // it so the engine self-heals even across mixed-version reloads.
          if (!this.sessionAgent.has(msg.sessionId) && !inFlight) {
            // Workspace archive/delete intentionally leaves an owner tombstone
            // after disposing the adapter. Revalidate it before clearing any
            // compatibility-era partial route: a late execution-only prompt
            // must still fail closed for a deleted managed workspace rather
            // than erasing the evidence and treating it as an unmanaged route.
            this.assertAgentWorkspaceProcessStartAllowed(lifecycleWorkspaceId);
            this.clearAgentExecutionRoute(msg.sessionId);
            const message =
              "This agent execution is no longer active. Reconnecting to its provider conversation.";
            client.send(
              createMessage({
                type: "AGENT_PROMPT_FAILED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                error: message,
                failure: {
                  kind: "session-expired",
                  stage: "prompt",
                  agentId: msg.agentId,
                  message,
                },
              }),
            );
            return;
          }
          const promptChatId = this.sessionChat.get(msg.sessionId);
          if (promptChatId && this.conversationCloseFlights.has(promptChatId)) {
            throw new AgentFailureError({
              kind: "lifecycle-superseded",
              stage: "prompt",
              message: "The conversation context is changing. Reconnect before sending.",
            });
          }
          if (promptChatId && this.conversationForkSources.has(promptChatId)) {
            client.send(
              createMessage({
                type: "AGENT_PROMPT_FAILED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                error:
                  "Wait for this conversation's provider fork to finish before sending.",
              }),
            );
            return;
          }
          // Renderer-local send locks disappear on reload. Keep the hard
          // concurrency invariant at the engine too so an older renderer (or
          // another client) cannot open a phantom second durable turn while
          // the provider is already responding on this session.
          if (inFlight) {
            if (this.activePromptIsLive(inFlight)) {
              client.send(
                createMessage({
                  type: "AGENT_PROMPT_FAILED",
                  source: "engine",
                  requestId: msg.id,
                  agentId: msg.agentId,
                  executionId: msg.sessionId,
                  sessionId: msg.sessionId,
                  error: "The agent is already responding to this chat.",
                  // Typed so the sender can queue behind this exact turn
                  // instead of showing a failure for a prompt never delivered.
                  activeTurn: { turnId: inFlight.turnId, startedAt: inFlight.startedAt },
                }),
              );
              return;
            }
            // A record with no sign of life left is a ghost: the adapter's
            // prompt promise never settled, so its own cleanup will never run.
            // Release it instead of refusing this send — otherwise the guard
            // wedges the chat permanently (see PROMPT_STALE_AFTER_MS).
            console.warn(
              `[agents] releasing a stale in-flight prompt for session ` +
                `${msg.sessionId}: no activity for ` +
                `${Math.round((Date.now() - inFlight.lastActivityAt) / 1000)}s`,
            );
            this.releasePromptContext(msg.sessionId);
            this.promptSessions.delete(msg.sessionId);
          }
          try {
            this.assertAgentSessionProcessStartAllowed(
              msg.sessionId,
              lifecycleWorkspaceId,
            );
          } catch (error) {
            if (!this.designTransitionInterruptedProcessStart(error)) {
              throw error;
            }
            const message =
              "Design territory changed while this prompt was starting. Reconnecting under the current workspace boundary.";
            client.send(
              createMessage({
                type: "AGENT_PROMPT_FAILED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                error: message,
                failure: {
                  kind: "lifecycle-superseded",
                  stage: "prompt",
                  agentId: msg.agentId,
                  message,
                },
              }),
            );
            return;
          }
          const admission = client.kind === "local" &&
            this.sessionAgent.get(msg.sessionId) === msg.agentId &&
            msg.localBackgroundOverride !== true
            ? this.agents.admitLocalPrompt(msg.agentId, msg.sessionId)
            : undefined;
          if (admission?.kind === "deferred") {
            client.send(createMessage({
              type: "AGENT_PROMPT_FAILED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              sessionId: msg.sessionId,
              executionId: msg.sessionId,
              error: "Changing provider settings must wait for background work to finish.",
              localPromptDeferred: "background-restart",
            }));
            return;
          }
          const reservation = admission?.kind === "reserved" ? admission : undefined;
          // A busy chat or deferred restart leaves the message in the host queue.
          // Commit the claim only once Local can accept it, before writing the user row.
          const owner = localOwnerClaim(client);
          if (owner) {
            let admitted = false;
            try {
              admitted = this.sessionChat.get(msg.sessionId) === owner.chatId && msg.userMessageId === owner.turnId &&
                owner.claim.current() && owner.claim.dispatch();
            } finally {
              if (!admitted) reservation?.release();
            }
            if (!admitted) {
              client.send(createMessage({
                type: "AGENT_PROMPT_FAILED", source: "engine", requestId: msg.id, agentId: msg.agentId,
                sessionId: msg.sessionId, executionId: msg.sessionId, error: "This message is no longer ready to send.",
              }));
              return;
            }
          }
          this.sessionUpdateBatcher.flush(msg.sessionId);
          this.setExecutionOwner(msg.sessionId, client.id);
          const promptReceivedAt = Date.now();
          // Everything from here to the `agents.prompt` handoff below is Zeros'
          // own work, and FirstTokenLatency deliberately does not cover it.
          // See turn-preamble-latency.ts.
          const preamble = new TurnPreambleLatency(
            msg.agentId,
            undefined,
            promptReceivedAt,
          );
          const activePrompt: ActivePromptContext = {
            waitedForSetup: !!msg.userMessageId && this.localPresentations.get(msg.userMessageId)?.waitedForSetup,
            sessionId: msg.sessionId,
            agentId: msg.agentId,
            chatId: this.sessionChat.get(msg.sessionId) ?? null,
            turnId: msg.userMessageId ?? `turn-${msg.id}`,
            promptId: durablePromptId(msg.promptId, `prompt-${msg.id}`),
            startedAt: normalizedPromptStartedAt(
              msg.startedAt,
              promptReceivedAt,
            ),
            lastActivityAt: promptReceivedAt,
          };
          // Adapter disposal after parent loss can look like Stop or a provider failure.
          // Leave interrupted rows for startup recovery unless the user already stopped them.
          const interruptedByExit = () => this.parentDeathExiting && !activePrompt.cancelledByUser;
          if (owner) activePrompt.ownerSettled = owner.claim.settled;
          else if (client.kind === "local") activePrompt.noticeSubject = this.ownerAccountSub;
          this.activePromptContexts.set(msg.sessionId, activePrompt);
          // Snapshotting and prompt preparation are already accepted work.
          // Protect them before the first await, not only provider dispatch.
          this.enterPrompt(activePrompt);
          // Keep a start barrier registered from before the first await until
          // promptSessions is visible. Archive/delete either waits for this
          // preparation or sees the live prompt and cancels it; there is no
          // unobservable gap between the two states.
          let releasePromptStart = () => {};
          const promptStartSettled = this.trackWorkspaceProcessStart(
            lifecycleWorkspaceId,
            new Promise<void>((resolve) => {
              releasePromptStart = resolve;
            }),
          );
          let finishDrive: (() => Promise<void>) | undefined;
          let turnCtx: TurnSnapshotContext | null = null;
          let replayContext: ReturnType<typeof getConversationContext> = null;
          const replayAtStart = this.sessionLoadResponses.get(msg.sessionId);
          const firstBlock = msg.prompt[0];
          // Legacy renderers put this generated prefix in its own block and
          // carry the visible user text separately. Never accept stale replay
          // as the authoritative history of a reset conversation. A legacy
          // execution without a chat id still depends on the supplied replay.
          const prompt = activePrompt.chatId && msg.bubble?.displayText !== undefined && msg.prompt.length > 1 &&
            firstBlock?.type === "text" && isConversationReplayPreamble(firstBlock.text)
            ? msg.prompt.slice(1) : msg.prompt;
          let providerPrompt = prompt;
          try {
            replayContext = activePrompt.chatId ? getConversationContext(activePrompt.chatId) : null;
            // Local context is reconstructed from SQLite, never a renderer's
            // possibly stale/scrolled transcript. Read before persisting the
            // current user message, and send the preamble only to the provider.
            if (activePrompt.chatId && (replayContext?.replayPending || replayAtStart?.resumedFresh)) {
              const history = windowChatMessages(activePrompt.chatId, WINDOW_MAX_ROWS).flatMap((row) => {
                try {
                  const message = JSON.parse(row.payload) as AgentMessage;
                  return message?.kind === "text" && typeof message.text === "string" && message.id !== msg.userMessageId
                    ? [message] : [];
                } catch { return []; }
              });
              const replay = synthesizeReplayPrompt(history);
              if (replay.text) providerPrompt = [{ type: "text", text: replay.text }, ...prompt];
            }
            // Persist the user's turn FIRST so the engine transcript is complete
            // (ordered user→agent) for every adapter — see persistUserPrompt.
            // `bubble` carries the composer's inline pills/chips so a reopened
            // chat re-renders them faithfully (else they'd reload as plain text).
            if (isLocalOrchestrationReceiver(client) && msg.userMessageId) {
              // A Local CLI input is one whole row, streamed to every view.
              this.recordLocalUserMessage(msg.agentId, msg.sessionId, msg.prompt, msg.userMessageId, activePrompt.startedAt);
            } else {
              this.persistUserPrompt(
                msg.sessionId,
                msg.prompt,
                msg.bubble,
                msg.userMessageId,
                activePrompt.startedAt,
              );
            }
            turnCtx = this.recordTurnStart(msg.sessionId, msg.userMessageId, activePrompt.startedAt);
            this.localUserMessagePersisted(msg.sessionId, activePrompt.turnId, msg.prompt, client, msg.bubble);
            preamble.mark("persist");
            const drive = driveFolders();
            if (drive) {
              const cwd = this.agents.sessionWorkspaceBinding(msg.sessionId)?.cwd ??
                (activePrompt.chatId ? getChatLocation(activePrompt.chatId)?.folder : undefined);
              finishDrive = await drive.begin(lifecycleWorkspaceId, cwd ?? undefined, {
                chatId: activePrompt.chatId ?? undefined, turnId: activePrompt.turnId, author: msg.agentId,
              }).catch(() => undefined);
            }
            turnCtx = await this.beginTurn(turnCtx);
            // The pre-turn worktree snapshot. Scales with the repo, not the
            // prompt — the phase most likely to own a slow preamble.
            preamble.mark("snapshot");
            // Publish the snapshot itself on the record so the settle watchdog
            // can recognise THIS turn's row by reference instead of re-deriving
            // a turn id that can disagree with beginTurn's (see turnSnapshot).
            activePrompt.turnSnapshot = turnCtx;
            desktop?.throwIfAborted();
            this.assertAgentSessionProcessStartAllowed(
              msg.sessionId,
              lifecycleWorkspaceId,
            );
            this.promptSessions.add(msg.sessionId);
            if (turnCtx) {
              this.activeTurnSnapshots.set(msg.sessionId, turnCtx);
            }
            // Don't announce a turn as running when a Stop already landed on it
            // during this preparation: the client flipped its chat to stopped
            // the moment the user clicked, and `running` would drag the shimmer
            // and its elapsed timer back for as long as the cancelled settle
            // takes. The terminal state below is the only event it needs.
            if (!activePrompt.cancelledByUser) {
              this.emitTurnState(activePrompt, "running");
            }
          } catch (err) {
            reservation?.release();
            this.exitPrompt(activePrompt);
            // A lifecycle that acquired the workspace while the pre-snapshot
            // was being built must leave no forever-"running" turn row. Do not
            // take a post snapshot here: cleanup owns the checkout now.
            if (turnCtx && !interruptedByExit()) {
              finishTurnRow(turnCtx.chatId, turnCtx.turnId, {
                endedAt: Date.now(),
                stopReason: "workspace-lifecycle",
                status: "cancelled",
                postSnapshot: turnCtx.pre,
                files: [],
                usage: null,
              });
            }
            this.emitTurnState(activePrompt, "failed");
            if (this.activePromptContexts.get(msg.sessionId) === activePrompt) {
              this.releasePromptContext(msg.sessionId);
            }
            if (this.designTransitionInterruptedProcessStart(err)) {
              const message =
                "Design territory changed while this prompt was starting. Reconnecting under the current workspace boundary.";
              client.send(
                createMessage({
                  type: "AGENT_PROMPT_FAILED",
                  source: "engine",
                  requestId: msg.id,
                  agentId: msg.agentId,
                  executionId: msg.sessionId,
                  sessionId: msg.sessionId,
                  error: message,
                  failure: {
                    kind: "lifecycle-superseded",
                    stage: "prompt",
                    agentId: msg.agentId,
                    message,
                  },
                }),
              );
              return;
            }
            throw err;
          } finally {
            releasePromptStart();
            void promptStartSettled;
          }
          // A cancel intent recorded before this turn began belongs to a
          // PREVIOUS turn — drop it so it can't mislabel this one. The intent
          // for THIS turn rides activePrompt.cancelledByUser, which is minted
          // with the turn and therefore survives this line.
          this.cancelRequested.delete(msg.sessionId);
          try {
            // Stop clicked while this turn was still being PREPARED (persisting
            // the user message, the pre-snapshot, the workspace barrier — all
            // before any adapter sees the prompt). Never dispatch: handing the
            // provider work the user already stopped is what made "send, then
            // Stop a second later" run to completion behind a STOPPED BY USER
            // pill, and left the engine holding a live turn that reappeared as
            // a running shimmer on the next reload.
            preamble.mark("admit");
            const preambleLine = preamble.report();
            if (preambleLine) console.info(preambleLine);
            const replayAtDispatch = this.sessionLoadResponses.get(msg.sessionId);
            activePrompt.providerBinaryPath = this.agents.providerBinaryOverridePath(msg.agentId, msg.sessionId) ?? undefined;
            if (!activePrompt.cancelledByUser && activePrompt.chatId && client.kind === "local" && !isLocalOrchestrationReceiver(client)) {
              const batch = this.localOrchestration?.service.interruptionsForPrompt(activePrompt.chatId);
              if (batch) {
                providerPrompt = [{ type: "text", text: batch.text + "\n\n" }, ...providerPrompt];
                this.localPresentations.set(batch.messageId, batch.presentation);
                this.recordLocalUserMessage(msg.agentId, msg.sessionId, [], batch.messageId, Date.now(), activePrompt.turnId);
                batch.settle(true);
              }
            }
            const promptArgs = [msg.agentId, msg.sessionId, providerPrompt, activePrompt.turnId] as const;
            const dispatchPrompt = () => {
              if (desktop) return this.agents.prompt(...promptArgs, undefined, undefined, reservation, desktop);
              if (reservation) return this.agents.prompt(...promptArgs, undefined, undefined, reservation);
              return this.agents.prompt(...promptArgs);
            };
            const response: PromptResponse = activePrompt.cancelledByUser
              ? { stopReason: "cancelled" }
              : await dispatchPrompt().finally(() => {
                    activePrompt.adapterSettled = true;
                  });
            const loaded = this.sessionLoadResponses.get(msg.sessionId);
            // A tool read can replace an idle native thread while this older
            // prompt is still settling. Only acknowledge the history it sent.
            const contextAccepted = activePrompt.adapterSettled && !activePrompt.cancelledByUser &&
              response.stopReason !== "cancelled" &&
              this.sessionAgent.get(msg.sessionId) === msg.agentId &&
              (!activePrompt.chatId || this.sessionChat.get(msg.sessionId) === activePrompt.chatId) &&
              // Claude learns its first native id during the first prompt.
              (!replayAtDispatch?.providerBinding || sameProviderBinding(replayAtDispatch.providerBinding, loaded?.providerBinding));
            if (contextAccepted && replayContext?.replayPending && activePrompt.chatId) {
              acknowledgeConversationContext(activePrompt.chatId, replayContext.generation);
            }
            if (contextAccepted && replayAtDispatch?.resumedFresh && loaded?.resumedFresh) {
              this.sessionLoadResponses.set(msg.sessionId, {
                ...loaded,
                resumedFresh: false,
              });
            }
            // Gated on the DURABLE fact, not on terminalPublished: the watchdog
            // can announce a stop in a window where it had no row to close yet
            // (a pre-snapshot still running past the deadline), and this is the
            // call that must still close it.
            const interrupted = interruptedByExit() && response.stopReason === "cancelled";
            if (turnCtx && !activePrompt.turnRowSettled && !interrupted) {
              await this.finishTurn(
                turnCtx,
                response.stopReason === "cancelled" ? "cancelled" : "completed",
                response.stopReason ?? null,
                response.usage ?? null,
                response,
              );
            }
            if (turnCtx) {
              try {
                const usage = getTurnRow(turnCtx.chatId, turnCtx.turnId)?.usage;
                if (usage?.accountingVersion === 1) response.usage = usage;
              } catch {
                // Accounting reads cannot fail a completed provider response.
              }
            }
            if (!activePrompt.terminalPublished) {
              this.emitTurnState(
                activePrompt,
                response.stopReason === "cancelled" ? "cancelled" : "completed",
                response.stopReason ?? null,
              );
            }
            client.send(
              createMessage({
                type: "AGENT_PROMPT_COMPLETE",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                stopReason: response.stopReason,
                response,
              }),
            );
          } catch (err) {
            // Either signal means the user stopped this turn: the turn-scoped
            // flag (a Stop for THIS prompt, from any cancel site) or the
            // session-wide intent recorded while the adapter was running.
            const stopped = () =>
              activePrompt.cancelledByUser === true ||
              this.cancelRequested.has(msg.sessionId);
            // Persist the cause independently of the request socket, so an
            // adopted/reopened chat has the same recovery card. A cancelled or
            // superseded turn must never attach a late error to newer work.
            const publishesFailure = () =>
              !interruptedByExit() && !stopped() && !activePrompt.terminalPublished &&
              this.activePromptContexts.get(msg.sessionId) === activePrompt;
            const runtimeCause = err instanceof AgentFailureError ? err.failure.runtimeCause : undefined;
            // Bounded by the probe timeout, and only for a published runtime
            // failure under an override: a startup failure can beat the probe
            // dispatch started. A Stop during the wait still wins below.
            const providerBinary = publishesFailure() && activePrompt.providerBinaryPath && runtimeCause &&
              err instanceof AgentFailureError && providerBinaryMayExplain(err.failure.kind, runtimeCause)
              ? await providerBinaryOverrideInfo(activePrompt.providerBinaryPath, runtimeCause,
                bundledRuntimeVersion(msg.agentId)).catch(() => undefined)
              : undefined;
            const wasCancelled = stopped();
            if (publishesFailure()) {
              const failure =
                err instanceof AgentFailureError ? err.failure : undefined;
              if (failure?.kind === "transport-closed" && !this.stoppingLocalPlans.has(msg.sessionId)) {
                this.sessionUpdateBatcher.flush(msg.sessionId);
                this.dismissPendingLocalPlans("dismissed when the agent exited", msg.sessionId);
              }
              const startupCode = msg.agentId === "claude" ? claudeOrganizationStartupCode(failure?.advice) : undefined;
              const rawMessage = redactLogSecrets((err instanceof AgentFailureError ? err.rawMessage : undefined) ??
                failure?.message ?? (err instanceof Error ? err.message : String(err)));
              this.broadcast(createMessage({ type: "AGENT_AGENT_STDERR", source: "engine", agentId: msg.agentId, line: rawMessage }));
              const message = sanitizeProviderDisplayText(failure?.message ?? rawMessage).slice(0, 8000) || "The agent stopped before confirming completion.";
              activePrompt.workerFailure = { message, kind: failure?.kind, limitResetsAt: failure?.limitResetsAt };
              const notification: SessionNotification = {
                sessionId: msg.sessionId,
                update: {
                  sessionUpdate: "error_notice",
                  noticeId: `turn-failure-${activePrompt.turnId}-${msg.id}`,
                  severity: "error",
                  recoverable: false,
                  message,
                  rawMessage,
                  ...(startupCode ? { code: startupCode }
                    : failure?.providerCode === CURSOR_MCP_SERVERS_BLOCKED || failure?.providerCode === PROVIDER_OUTAGE_CODE
                      ? { code: failure.providerCode } : {}),
                  turnFailure: {
                    turnId: activePrompt.turnId,
                    kind: failure?.kind ?? "protocol-error",
                  },
                  ...(failure?.retryAt ? { retryAt: failure.retryAt } : {}),
                  ...(failure?.limitResetsAt ? { limitResetsAt: failure.limitResetsAt } : {}),
                  ...(providerBinary ? { providerBinary } : {}),
                },
              };
              this.persistSessionUpdate(msg.sessionId, notification);
              this.routeSessionScoped(
                msg.sessionId,
                createMessage({
                  type: "AGENT_SESSION_UPDATE",
                  source: "engine",
                  agentId: msg.agentId,
                  executionId: msg.sessionId,
                  ...(activePrompt.chatId ? { chatId: activePrompt.chatId } : {}),
                  notification,
                }),
              );
            }
            if (turnCtx && !activePrompt.turnRowSettled && !interruptedByExit()) {
              // A user cancel can surface as a rejection instead of a clean
              // stopReason:"cancelled" (e.g. the SIGTERM'd subprocess tears
              // the stream down before the adapter can settle the turn).
              // Record what the user DID — cancelled — so a reloaded chat
              // shows STOPPED BY USER, not AGENT STOPPED.
              await this.finishTurn(
                turnCtx,
                wasCancelled ? "cancelled" : "failed",
                wasCancelled ? "cancelled" : null,
              );
            }
            if (err instanceof AgentFailureError) activePrompt.failureKind = err.failure.kind;
            if (!activePrompt.terminalPublished) {
              this.emitTurnState(
                activePrompt,
                wasCancelled ? "cancelled" : "failed",
                wasCancelled ? "cancelled" : null,
              );
            }
            // Forward the structured failure when the adapter raised
            // AgentFailureError — without this, the renderer has to
            // regex-match `error` and any wording drift drops
            // recoverable failures (session-expired, transport-closed)
            // into the hard-error toast. Matches the AGENT_ERROR
            // envelope behaviour for non-prompt handlers below.
            const failure = err instanceof AgentFailureError ? {
              ...err.failure,
              message: sanitizeProviderDisplayText(err.failure.message) || "The turn failed.",
            } : undefined;
            const error = sanitizeProviderDisplayText(err instanceof Error ? err.message : String(err)) || "The turn failed.";
            client.send(
              createMessage({
                type: "AGENT_PROMPT_FAILED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: msg.sessionId,
                sessionId: msg.sessionId,
                error,
                failure,
              }),
            );
          } finally {
            if (finishDrive) void finishDrive();
            reservation?.release();
            activePrompt.adapterSettled = true;
            this.disarmCancelSettleDeadline(activePrompt);
            if (this.activeTurnSnapshots.get(msg.sessionId) === turnCtx) {
              this.activeTurnSnapshots.delete(msg.sessionId);
            }
            // The rest of this state is keyed by SESSION, not by turn, so it is
            // released whenever this turn ends — unless a later prompt has
            // already taken the session over (only possible after a stale
            // release above). Stripping the start barrier or dropping the
            // unanswered gates of THAT live turn is the failure this guards.
            const promptOwner = this.activePromptContexts.get(msg.sessionId);
            if (promptOwner === activePrompt) {
              this.releasePromptContext(msg.sessionId);
            }
            if (!promptOwner || promptOwner === activePrompt) {
              this.promptSessions.delete(msg.sessionId);
              this.cancelRequested.delete(msg.sessionId);
              this.clearPendingAgentInteractions(msg.sessionId, false);
            }
            if (this.exitedAgentExecutions.has(msg.sessionId)) {
              this.clearAgentExecutionRoute(msg.sessionId);
            }
            this.exitPrompt(activePrompt);
            if (turnCtx?.backgroundRefresh) await turnCtx.backgroundRefresh;
          }
          return;
        }
        case "AGENT_CANCEL": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // Record the intent BEFORE dispatching: if the cancel kills the
          // subprocess and the in-flight prompt rejects, the AGENT_PROMPT
          // catch still knows this was a user stop (turn row → cancelled).
          // markCancelIntent also stamps the accepted turn itself, so a Stop
          // that lands while the turn is still being prepared is honoured
          // instead of dispatched-then-forgotten.
          this.markCancelIntent(msg.sessionId);
          const pending = [...this.pendingPermissionRequests].filter(([, entry]) => entry.request.sessionId === msg.sessionId);
          if (!isLocalOrchestrationReceiver(client)) this.localHumanStop(msg.sessionId);
          this.stoppingLocalPlans.add(msg.sessionId);
          try {
            const prompt = this.activePromptContexts.get(msg.sessionId);
            if ((prompt?.agentId === "claude" || prompt?.agentId === "opencode") && !prompt.adapterSettled) {
              await this.agents.cancel(msg.agentId, msg.sessionId, { foregroundPrompt: true });
            } else {
              await this.agents.cancel(msg.agentId, msg.sessionId);
            }
            this.sessionUpdateBatcher.flush(msg.sessionId);
            this.dismissPendingLocalPlans("dismissed when the turn stopped", msg.sessionId, pending);
          } finally {
            this.stoppingLocalPlans.delete(msg.sessionId);
          }
          return;
        }
        case "AGENT_STOP_BACKGROUND_TASK": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          await this.agents.stopBackgroundTask(
            msg.agentId,
            msg.sessionId,
            msg.taskId,
          );
          client.send(
            createMessage({
              type: "WORKSPACE_RESPONSE",
              source: "engine",
              requestId: msg.id,
              op: "AGENT_STOP_BACKGROUND_TASK",
              result: { taskId: msg.taskId, accepted: true },
            }),
          );
          return;
        }
        case "AGENT_BACKGROUND_TASK_OUTPUT": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          const result = await this.agents.readBackgroundTaskOutput(
            msg.agentId,
            msg.sessionId,
            msg.taskId,
          );
          client.send(
            createMessage({
              type: "WORKSPACE_RESPONSE",
              source: "engine",
              requestId: msg.id,
              op: "AGENT_BACKGROUND_TASK_OUTPUT",
              result,
            }),
          );
          return;
        }
        case "AGENT_STEER": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, true)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          const attemptId = msg.attemptId ?? msg.userMessageId ?? msg.id;
          const knownAttempt = this.steeringReceipts.has(msg.sessionId, attemptId);
          // Replay is a read. Admit only new deliveries, before recording an
          // attempt, so a transient admission rejection can be retried later.
          if (
            this.sessionAgent.has(msg.sessionId) &&
            !knownAttempt && !msg.receiptOnly
          ) {
            this.assertAgentSessionProcessStartAllowed(
              msg.sessionId,
              this.workspaceIdForAgentSession(msg.sessionId),
            );
          }
          const acceptingTurn = this.activeTurnSnapshots.get(msg.sessionId);
          // Restored Local Codex messages without a read receipt stay in
          // the paused queue. A lookup must never inject into a later turn.
          const missing = msg.receiptOnly && !knownAttempt;
          const receipt = !this.sessionAgent.has(msg.sessionId) || missing
            ? { outcome: missing && msg.agentId === "codex" ? "queued" as const : "interrupted" as const }
            : await this.steeringReceipts
                .run(
                  msg.sessionId,
                  attemptId,
                  async () => {
                    // Disposal can race the microtask that dispatches this attempt.
                    if (!this.sessionAgent.has(msg.sessionId))
                      return { outcome: "interrupted" as const };
                    // Capture the accepting turn before awaiting provider delivery.
                    // Stop or a subsequent prompt may replace the active snapshot.
                    const turnId = acceptingTurn?.turnId;
                    if (
                      !turnId ||
                      this.activeTurnSnapshots.get(msg.sessionId) !==
                        acceptingTurn ||
                      this.cancelRequested.has(msg.sessionId)
                    ) {
                      return { outcome: "queued" as const };
                    }
                    let outcome: SteerOutcome;
                    try {
                      outcome =
                        (await this.agents.steer(
                          msg.agentId,
                          msg.sessionId,
                          msg.prompt,
                          () =>
                            this.activeTurnSnapshots.get(msg.sessionId) ===
                              acceptingTurn &&
                            !this.cancelRequested.has(msg.sessionId),
                          msg.sendNow === true,
                        )) ?? "delivered";
                    } catch {
                      outcome = "interrupted";
                    }
                    if (outcome !== "queued") {
                      if (isLocalOrchestrationReceiver(client) && msg.userMessageId) {
                        this.recordLocalUserMessage(msg.agentId, msg.sessionId, msg.prompt, msg.userMessageId, Date.now(), turnId);
                      } else {
                        this.persistSteeredUserPrompt(
                          msg.sessionId,
                          msg.prompt,
                          msg.bubble,
                          msg.userMessageId,
                          turnId,
                        );
                      }
                      this.localUserMessagePersisted(msg.sessionId, msg.userMessageId ?? attemptId, msg.prompt, client, msg.bubble);
                    }
                    return { outcome, turnId };
                  },
                )
                .catch((error: unknown) => {
                  if (error instanceof SteeringReceiptCapacityError)
                    return { outcome: "queued" as const };
                  throw error;
                });
          // Legacy renderers interpret every AGENT_STEERED as delivered.
          // Only receipt-aware requests opt in to non-delivered outcomes.
          if (!msg.attemptId && receipt.outcome !== "delivered") {
            client.send(
              createMessage({
                type: "AGENT_ERROR",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                code: "STEER_NOT_DELIVERED",
                message:
                  receipt.outcome === "queued"
                    ? "This instruction was not delivered and remains queued."
                    : "Delivery could not be confirmed. Review the turn before sending again.",
              }),
            );
            return;
          }
          client.send(
            createMessage({
              type: "AGENT_STEERED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId: msg.sessionId,
              sessionId: msg.sessionId,
              ...receipt,
            }),
          );
          return;
        }
        case "AGENT_CLOSE_SESSION": {
          const requestedExecutionId = msg.executionId ?? msg.sessionId;
          // A conversation-only close can arrive while create/load is still
          // awaiting the provider, before sessionWorkspace has an execution
          // key to authorize. Fall back to the durable chat owner so a paired
          // device cannot invalidate a bind hidden by the desktop owner's
          // remote-workspace restriction.
          if (
            msg.chatId &&
            this.isHostRelayClient(client) &&
            this.conversationRestrictedFromRemote(msg.chatId)
          ) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // Stop pressed while the provider was still starting: the user's
          // Stop, exactly as AGENT_CANCEL records it for a running turn.
          if (msg.userStop === true && msg.chatId && !isLocalOrchestrationReceiver(client)) {
            this.localStopChat(msg.chatId);
          }
          const candidateExecutionIds = new Set<string>();
          if (requestedExecutionId) {
            candidateExecutionIds.add(requestedExecutionId);
          }
          if (msg.chatId) {
            const mappedExecution = this.conversationExecution.get(msg.chatId);
            if (mappedExecution) candidateExecutionIds.add(mappedExecution);
            // A timed-out/retried bind can briefly leave more than one route
            // attached to a conversation. Closing the tab owns all of them.
            for (const [executionId, conversationId] of this.sessionChat) {
              if (conversationId === msg.chatId) {
                candidateExecutionIds.add(executionId);
              }
            }
          }
          for (const executionId of candidateExecutionIds) {
            if (this.remoteMayNotActOnSession(executionId, client, false)) {
              this.refuseSessionAccess(msg.id, msg.agentId, client);
              return;
            }
          }
          if (client.kind === "local" && msg.localCapabilityRefresh === true) {
            // A settings refresh owns one execution, unlike a user's conversation close.
            const current = msg.chatId && requestedExecutionId && candidateExecutionIds.size === 1 &&
              this.sessionChat.get(requestedExecutionId) === msg.chatId &&
              this.sessionAgent.get(requestedExecutionId) === msg.agentId;
            if (!current || this.promptSessions.has(requestedExecutionId) ||
                this.agents.blocksLocalCapabilityRefresh(msg.agentId, requestedExecutionId)) {
              client.send(createMessage({ type: "AGENT_ERROR", source: "engine", requestId: msg.id, agentId: msg.agentId,
                code: "CAPABILITY_REFRESH_DEFERRED", message: "Agent capabilities cannot be refreshed on this execution yet.",
                localCapabilityRefreshDeferred: true }));
              return;
            }
          }
          // Invalidate even when no execution exists yet. A create/resume that
          // was already awaiting provider startup will dispose its late result;
          // a later reopen receives a new token and may bind normally.
          this.invalidateConversationBind(msg.chatId);

          const previousClose = msg.chatId
            ? this.conversationCloseFlights.get(msg.chatId)
            : undefined;
          let releaseClose: (() => void) | undefined;
          const closeFlight = msg.chatId
            ? new Promise<void>((resolve) => {
                releaseClose = resolve;
              })
            : null;
          if (msg.chatId && closeFlight) {
            // Publish the barrier before the first await. A History restore in
            // the next task may bind immediately, but it must not hand a
            // provider its durable resume id while this execution is still
            // cancelling/disposing that same provider conversation.
            this.conversationCloseFlights.set(msg.chatId, closeFlight);
          }

          try {
            // Do not `await undefined`: even that yields one microtask, which
            // lets a prompt in its pre-dispatch window reach the adapter before
            // this first close records cancellation. Only serialized follow-up
            // closes have an earlier transaction to await.
            if (previousClose) await previousClose.catch(() => {});
            const candidateIsKnown = (executionId: string) =>
              this.sessionAgent.has(executionId) ||
              this.sessionChat.has(executionId) ||
              this.activePromptContexts.has(executionId) ||
              this.promptSessions.has(executionId);
            const hasKnownCandidate = [...candidateExecutionIds].some(
              candidateIsKnown,
            );
            const executions = [...candidateExecutionIds]
              .filter(
                (executionId) =>
                  candidateIsKnown(executionId) ||
                  // A trusted local close may be the final cleanup attempt
                  // after engine routing maps were partially lost. The gateway
                  // still knows how to dispose its exact explicit route. A
                  // remote client never gets this unknown-route capability.
                  (client.kind === "local" &&
                    !hasKnownCandidate &&
                    executionId === requestedExecutionId),
              )
              .map((executionId) => ({
                executionId,
                agentId: this.sessionAgent.get(executionId) ?? msg.agentId,
                conversationId: this.sessionChat.get(executionId),
              }));

            const settlements = await Promise.all(
              executions.map(async ({ executionId, agentId }) => {
                const settled = await this.cancelLiveAgentSessions([executionId]);
                // Claude settles surviving shell records during disposal. Keep
                // their exact transcript route until its final updates arrive.
                if (agentId === "claude") await this.agents.endSession(agentId, executionId);
                return settled;
              }),
            );
            for (const [index, execution] of executions.entries()) {
              const { executionId, conversationId } = execution;
              this.sessionUpdateBatcher.flush(executionId);
              this.router.clearOwner(executionId);
              this.sessionAgent.delete(executionId);
              this.sessionChat.delete(executionId);
              this.sessionWorkspace.delete(executionId);
              this.sessionMessages.delete(executionId);
              this.sessionLoadResponses.delete(executionId);
              this.backgroundWork.ended(executionId);
              this.detachedProviderBindings.delete(executionId);
              this.exitedAgentExecutions.delete(executionId);
              // A wedged adapter is still owned by the cancel-settle watchdog.
              // Do not erase its record/timer; it will publish + persist
              // cancellation even if disposeSession never makes the prompt
              // promise return.
              if (settlements[index]) {
                this.releasePromptContext(executionId);
                this.promptSessions.delete(executionId);
              }
              this.clearPendingAgentInteractions(executionId);
              this.activityHeartbeat.refresh();
              if (
                conversationId &&
                this.conversationExecution.get(conversationId) === executionId
              ) {
                this.conversationExecution.delete(conversationId);
              }
            }
            if (msg.chatId) {
              const currentExecution = this.conversationExecution.get(
                msg.chatId,
              );
              if (
                currentExecution &&
                candidateExecutionIds.has(currentExecution)
              ) {
                this.conversationExecution.delete(msg.chatId);
              }
            }
            await Promise.all(
              executions.filter(({ agentId }) => agentId !== "claude").map(({ agentId, executionId }) =>
                this.agents.endSession(agentId, executionId),
              ),
            );
          } finally {
            releaseClose?.();
            if (
              msg.chatId &&
              closeFlight &&
              this.conversationCloseFlights.get(msg.chatId) === closeFlight
            ) {
              this.conversationCloseFlights.delete(msg.chatId);
            }
          }
          client.send(
            createMessage({
              type: "AGENT_SESSION_CLOSED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              ...(requestedExecutionId
                ? {
                    executionId: requestedExecutionId,
                    sessionId: requestedExecutionId,
                  }
                : {}),
              ...(msg.chatId ? { chatId: msg.chatId } : {}),
            }),
          );
          return;
        }
        case "AGENT_PERMISSION_RESPONSE": {
          if (client.kind !== "local") {
            // Preserve the desktop relay's existing decision ownership rule.
            const owner = this.permissionOwner.get(msg.permissionId);
            if (owner !== client.id) return;
          }
          this.permissionOwner.delete(msg.permissionId);
          const pending = this.pendingPermissionRequests.get(msg.permissionId);
          this.pendingPermissionRequests.delete(msg.permissionId);
          if (this.agents.answerPermission(msg.permissionId, msg.response) && pending) {
            this.answeredLocalPlanRequests.add(pending.request);
          }
          return;
        }
        case "AGENT_QUESTION_RESPONSE": {
          if (client.kind !== "local") {
            const owner = this.questionOwner.get(msg.questionId);
            if (owner !== client.id) return;
          }
          this.questionOwner.delete(msg.questionId);
          this.pendingQuestionRequests.delete(msg.questionId);
          this.agents.answerQuestion(
            msg.questionId,
            msg.response,
            // Cloud cannot use a stale UI question id to authorize a newer
            // resolver through the provider's compatibility fallback.
            msg.nativeRequestId,
          );
          return;
        }
        case "AGENT_SET_MODE": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          const beforeModeChange = this.sessionLoadResponses.get(msg.sessionId);
          await this.agents.setMode(msg.agentId, msg.sessionId, msg.modeId);
          const cached = this.sessionLoadResponses.get(msg.sessionId);
          // A provider may accept a different native mode (Claude Auto on an
          // unsupported model becomes Accept Edits). Its emitted snapshot is
          // authoritative; do not overwrite it with the requested value.
          const appliedModeId = cached?.modes && cached.modes !== beforeModeChange?.modes
            ? cached.modes.currentModeId : msg.modeId;
          if (cached?.modes) {
            this.sessionLoadResponses.set(msg.sessionId, {
              ...cached,
              modes: { ...cached.modes, currentModeId: appliedModeId },
            });
          }
          client.send(
            createMessage({
              type: "AGENT_MODE_CHANGED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId: msg.sessionId,
              sessionId: msg.sessionId,
              modeId: appliedModeId,
            }),
          );
          return;
        }
        case "AGENT_GOAL_SET": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          const goal = await this.agents.setGoal(msg.agentId, msg.sessionId, {
            ...msg.update,
            ...(msg.update.objective !== undefined
              ? { objective: msg.update.objective.trim() }
              : {}),
          }, msg.origin);
          client.send(
            createMessage({
              type: "AGENT_GOAL_CHANGED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId: msg.sessionId,
              sessionId: msg.sessionId,
              goal,
            }),
          );
          return;
        }
        case "AGENT_GOAL_CLEAR": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          await this.agents.clearGoal(msg.agentId, msg.sessionId, msg.origin);
          client.send(
            createMessage({
              type: "AGENT_GOAL_CHANGED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId: msg.sessionId,
              sessionId: msg.sessionId,
              goal: null,
            }),
          );
          return;
        }
        case "AGENT_RETRY_SAFETY_REVIEW": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          await this.agents.retryDeniedAction(
            msg.agentId,
            msg.sessionId,
            msg.retryId,
          );
          client.send(
            createMessage({
              type: "AGENT_SAFETY_REVIEW_RETRIED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId: msg.sessionId,
              sessionId: msg.sessionId,
              retryId: msg.retryId,
            }),
          );
          return;
        }
        case "AGENT_SET_MODEL": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // Fire-and-forget: apply the new model to the live session (Claude
          // SDK → query.setModel). No-op for adapters without live model
          // selection. Errors surface via the outer handler's AGENT_ERROR.
          await this.agents.setModel(msg.agentId, msg.sessionId, msg.model);
          return;
        }
        case "AGENT_COMPACT": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // Real compaction through Codex thread/compact/start.
          // Fire-and-forget: progress streams back as the agent's own
          // contextCompaction item (the two-state transcript row); errors
          // surface via the outer handler's AGENT_ERROR.
          await this.agents.compactContext(msg.agentId, msg.sessionId);
          return;
        }
        case "AGENT_UPDATE_CONFIG": {
          if (this.remoteMayNotActOnSession(msg.sessionId, client, false)) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          if (msg.option !== undefined) {
            if (client.kind !== "local") throw new Error("Session options are available only on the Local desktop.");
            const confirmed = await this.agents.setConfigOption(msg.agentId, msg.sessionId, msg.option.configId, msg.option.value, msg.option.revision);
            client.send(createMessage({ type: "AGENT_SESSION_UPDATE", source: "engine", requestId: msg.id,
              agentId: msg.agentId, executionId: msg.sessionId, notification: { executionId: msg.sessionId, sessionId: msg.sessionId,
                update: { sessionUpdate: "session_config_options_update", ...confirmed } } }));
            return;
          }
          // The env map flows into the agent subprocess environment
          // (Options.env). A relay (untrusted) client must NOT inject hazardous
          // names (NODE_OPTIONS/DYLD_*/PATH code-injection, *_BASE_URL/proxy
          // credential-redirect, secret-shaped) or point the agent at arbitrary
          // absolute dirs — the very threats the spawn path (agentSpawnOpts)
          // refuses caller env for. Local clients own the machine (pass through);
          // remote clients are scrubbed + their extra dirs clamped to the
          // managed-workspace allowlist.
          const updateEnv =
            (client.kind === "local"
              ? msg.env
              : this.scrubRelayUpdateConfigEnv(msg.env)) ?? {};
          // Fire-and-forget: apply the mid-session config change (effort /
          // fast / ultracode / additionalDirectories / allow-deny / maxTurns,
          // carried as the composer env map) to the live session. No-op for
          // adapters without live config changes. Errors surface via the
          // outer handler's AGENT_ERROR.
          await this.agents.updateConfig(msg.agentId, msg.sessionId, updateEnv);
          return;
        }
        case "AGENT_MEMORY_SETTINGS_READ": {
          if (client.kind !== "local") {
            throw new Error(
              "Provider memory settings are available only on the local desktop.",
            );
          }
          const settings = await this.agents.readMemorySettings(msg.agentId);
          client.send(
            createMessage({
              type: "AGENT_MEMORY_SETTINGS",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              settings,
            }),
          );
          return;
        }
        case "AGENT_CONFIGURATION_PROVENANCE_READ": {
          if (client.kind !== "local") {
            throw new Error(
              "Provider configuration sources are available only on the local desktop.",
            );
          }
          const provenance = await this.agents.readConfigurationProvenance(
            msg.agentId,
            msg.cwd,
          );
          client.send(
            createMessage({
              type: "AGENT_CONFIGURATION_PROVENANCE",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              provenance,
            }),
          );
          return;
        }
        case "AGENT_PROVIDER_QUOTA_READ": {
          if (client.kind !== "local") {
            throw new Error(
              "Provider usage limits are available only on the local desktop.",
            );
          }
          const quota = await this.agents.readProviderQuota(msg.agentId);
          client.send(
            createMessage({
              type: "AGENT_PROVIDER_QUOTA",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              quota,
            }),
          );
          return;
        }
        case "AGENT_MEMORY_SETTINGS_UPDATE": {
          if (client.kind !== "local") {
            throw new Error(
              "Provider memory settings are available only on the local desktop.",
            );
          }
          const settings = await this.agents.updateMemorySettings(
            msg.agentId,
            msg.settings,
          );
          client.send(
            createMessage({
              type: "AGENT_MEMORY_SETTINGS",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              settings,
            }),
          );
          return;
        }
        case "AGENT_MEMORY_RESET": {
          if (client.kind !== "local") {
            throw new Error(
              "Provider memory reset is available only on the local desktop.",
            );
          }
          await this.agents.resetMemory(msg.agentId);
          client.send(
            createMessage({
              type: "AGENT_MEMORY_RESET_COMPLETE",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
            }),
          );
          return;
        }
        case "AGENT_LIST_SESSIONS": {
          // A relay (untrusted) client must not enumerate sessions — or boot
          // an adapter's session-store lookup — at an arbitrary host cwd.
          // Clamp to the managed-workspace allowlist; drop anything else (the
          // adapter then lists its default location). Local stays unrestricted.
          const listCwd =
            client.kind === "local"
              ? msg.cwd
              : msg.cwd && this.pty.isWithinAllowed(msg.cwd)
                ? msg.cwd
                : undefined;
          const resp = await this.agents.listSessions(msg.agentId, {
            cwd: listCwd,
            cursor: msg.cursor,
          });
          client.send(
            createMessage({
              type: "AGENT_SESSIONS_LIST",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              sessions: resp.sessions,
              nextCursor: resp.nextCursor ?? null,
            }),
          );
          return;
        }
        case "AGENT_FORK_CONVERSATION": {
          const bindToken = this.beginConversationBind(msg.destinationChatId);
          bindToFinish = {
            conversationId: msg.destinationChatId,
            token: bindToken,
          };
          await Promise.all([
            this.waitForConversationClose(msg.sourceChatId),
            this.waitForConversationClose(msg.destinationChatId),
          ]);
          if (
            !bindCurrent(msg.destinationChatId, bindToken)
          ) {
            throw this.staleConversationBindFailure("forkSession");
          }

          const sourceChat = getChat(msg.sourceChatId);
          const destinationChat = getChat(msg.destinationChatId);
          const sourceBinding = coerceProviderBinding(
            sourceChat?.providerBinding,
          );
          if (
            !sourceChat ||
            !destinationChat ||
            msg.sourceChatId === msg.destinationChatId
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "A provider fork requires distinct persisted source and destination conversations.",
            });
          }
          if (
            sourceChat.agentId !== msg.agentId ||
            destinationChat.agentId !== msg.agentId ||
            sourceBinding?.providerId !== msg.agentId ||
            sourceBinding.kind !== "native"
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "The source and destination must belong to the selected agent and the source must have a native provider binding.",
            });
          }
          if (
            destinationChat.sourceChatId !== sourceChat.id ||
            destinationChat.providerBinding ||
            destinationChat.sessionId
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "The destination must be an unbound Zeros fork of the source conversation.",
            });
          }
          if (
            !sourceChat.folder ||
            !destinationChat.folder ||
            path.resolve(sourceChat.folder) !==
              path.resolve(destinationChat.folder)
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "Conversation fork must stay inside the source Zeros workspace.",
            });
          }

          const sourceLocation = getChatLocation(sourceChat.id);
          const destinationLocation = getChatLocation(destinationChat.id);
          const sourceWorkspaceId = this.workspaceIdForProcess(
            sourceLocation?.workspaceId,
            sourceChat.folder,
          );
          const destinationWorkspaceId = this.workspaceIdForProcess(
            destinationLocation?.workspaceId,
            destinationChat.folder,
          );
          if (
            sourceWorkspaceId !== destinationWorkspaceId ||
            (client.kind !== "local" && !msg.workspaceId) ||
            (msg.workspaceId !== undefined &&
              msg.workspaceId !== destinationWorkspaceId)
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "The fork request does not match the conversations' persisted Zeros workspace.",
            });
          }
          if (
            this.conversationExecution.has(destinationChat.id) ||
            Array.from(this.sessionChat.values()).includes(destinationChat.id)
          ) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "The destination conversation already has a live execution.",
            });
          }
          if (this.conversationForkSources.has(sourceChat.id)) {
            throw new AgentFailureError({
              kind: "lifecycle-superseded",
              stage: "forkSession",
              message:
                "Another provider fork is already reading this source conversation.",
            });
          }
          this.conversationForkSources.add(sourceChat.id);
          forkSourceToFinish = sourceChat.id;
          const sourceHasActiveWork = Array.from(
            this.sessionChat.entries(),
          ).some(
            ([executionId, conversationId]) =>
              conversationId === sourceChat.id &&
              this.activePromptContexts.has(executionId),
          );
          if (sourceHasActiveWork) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "forkSession",
              message:
                "Wait for the source conversation's active turn to finish before forking it.",
            });
          }

          const forkSpawnOpts = await this.agentSpawnOpts(
            {
              chatId: destinationChat.id,
              agentId: msg.agentId,
              cwd: destinationChat.folder,
              env: msg.env,
              workspaceId: destinationWorkspaceId ?? undefined,
              cliBinary: msg.cliBinary,
            },
            client,
            "forkSession",
          );
          const forkAdmissionSignal = admissionForBind(
            msg.destinationChatId,
            bindToken,
          );
          const forkAdmissionOpened =
            await this.waitForGlobalDesignTerritoryTransition(
              forkAdmissionSignal,
            );
          if (
            !forkAdmissionOpened ||
            !bindCurrent(msg.destinationChatId, bindToken)
          ) {
            throw this.staleConversationBindFailure("forkSession");
          }
          this.assertAgentWorkspaceProcessStartAllowed(
            destinationWorkspaceId,
            forkSpawnOpts.workspaceId,
            forkSpawnOpts.cwd,
          );
          const providerBinding = await this.trackRepositoryCodeAuthorityStart(
            destinationWorkspaceId,
            this.agents.forkProviderBinding(msg.agentId, sourceBinding, {
              conversationId: destinationChat.id,
              sourceConversationId: sourceChat.id,
              cwd: forkSpawnOpts.cwd,
              env: forkSpawnOpts.env,
              workspaceId: forkSpawnOpts.workspaceId,
              cliBinary: forkSpawnOpts.cliBinary,
              admissionSignal: admissionForBind(
                msg.destinationChatId,
                bindToken,
              ),
            }),
          );
          if (
            !bindCurrent(msg.destinationChatId, bindToken)
          ) {
            throw this.staleConversationBindFailure("forkSession");
          }
          this.assertAgentWorkspaceProcessStartAllowed(destinationWorkspaceId);
          const attached = attachChatProviderIdentityIfUnbound(
            destinationChat.id,
            msg.agentId,
            sourceChat.id,
            sourceChat.folder,
            destinationChat.folder,
            sourceBinding,
            providerBinding,
          );
          if (!attached) {
            // Do not compensate by deleting the provider thread: native delete
            // can cascade through descendants. The newer Zeros mutation wins;
            // an unattached provider fork is safer than destructive rollback.
            throw new AgentFailureError({
              kind: "lifecycle-superseded",
              stage: "forkSession",
              message:
                "The destination conversation changed before its provider binding could be attached.",
            });
          }
          this.broadcast(
            createMessage({
              type: "DB_CHANGED",
              source: "engine",
              kinds: ["chats"],
            }),
          );
          client.send(
            createMessage({
              type: "AGENT_CONVERSATION_FORKED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              sourceChatId: sourceChat.id,
              destinationChatId: destinationChat.id,
              providerBinding,
            }),
          );
          return;
        }
        case "AGENT_LOAD_SESSION": {
          const bindToken = this.beginConversationBind(msg.chatId);
          bindToFinish = { conversationId: msg.chatId, token: bindToken };
          await this.waitForConversationClose(msg.chatId);
          if (!bindCurrent(msg.chatId, bindToken)) {
            throw this.staleConversationBindFailure("loadSession");
          }
          // A renderer persists only the provider binding. On reload it
          // re-adopts the engine's current execution by Zeros conversation id;
          // after an engine restart there is no live route, so the gateway
          // mints a fresh execution for the same durable binding.
          let mappedConversationExecution = msg.chatId
            ? this.conversationExecution.get(msg.chatId)
            : undefined;
          // Repair an older/partial map state before spawning. `sessionChat`
          // remains authoritative evidence that this conversation already has
          // a live engine execution; missing only the reverse index must not
          // create a second provider process for the same chat.
          if (!mappedConversationExecution && msg.chatId) {
            for (const [executionId, conversationId] of this.sessionChat) {
              if (
                conversationId === msg.chatId &&
                this.sessionAgent.get(executionId) === msg.agentId
              ) {
                mappedConversationExecution = executionId;
                this.conversationExecution.set(msg.chatId, executionId);
                break;
              }
            }
          }
          const requestedExecutionId =
            // The chat's engine-owned route is newer evidence than a renderer
            // execution captured before a reload/restart. Letting an explicit
            // stale id win here would miss the live route and mint a duplicate
            // adapter process for the same conversation.
            mappedConversationExecution ??
            msg.executionId ??
            // A lone v8 load sessionId may still be a durable provider
            // locator. When an explicit binding accompanies it, never try the
            // compatibility locator as a live route.
            (msg.providerBinding ? undefined : msg.sessionId);
          if (
            requestedExecutionId &&
            this.remoteMayNotActOnSession(requestedExecutionId, client, true)
          ) {
            this.refuseSessionAccess(msg.id, msg.agentId, client);
            return;
          }
          // A local renderer reload does not stop its provider prompt. Re-own
          // the live session without calling adapter.loadSession: several
          // adapters implement load as replacement/disposal, which would kill
          // the exact turn we are trying to recover.
          //
          // A live execution can be re-adopted whether its provider is busy or
          // idle. Prompt state is stricter: a stopped/stale record must be
          // released before the cached execution is returned, or a renderer
          // reload would resurrect the running shimmer and its old timer.
          const existingPrompt = requestedExecutionId
            ? this.activePromptContexts.get(requestedExecutionId)
            : undefined;
          if (existingPrompt && !this.activePromptIsLive(existingPrompt)) {
            console.warn(
              `[agents] releasing a dead in-flight prompt for execution ` +
                `${requestedExecutionId!.slice(0, 8)}… on load: ` +
                `${existingPrompt.terminalPublished ? "already settled" : "no activity"}`,
            );
            this.disarmCancelSettleDeadline(existingPrompt);
            this.releasePromptContext(requestedExecutionId!);
            this.promptSessions.delete(requestedExecutionId!);
          }
          const activePrompt = requestedExecutionId
            ? this.activePromptContexts.get(requestedExecutionId)
            : undefined;
          const liveExecution =
            requestedExecutionId && this.sessionAgent.has(requestedExecutionId)
              ? requestedExecutionId
              : null;
          if (liveExecution) {
            const liveAgentId = this.sessionAgent.get(liveExecution);
            if (liveAgentId !== msg.agentId) {
              throw new AgentFailureError({
                kind: "protocol-error",
                stage: "loadSession",
                message:
                  "This conversation's live execution belongs to a different agent.",
              });
            }
            // Re-adoption must pass the remote workspace gate before changing
            // ownership, even though it does not spawn a process.
            if (client.kind !== "local") {
              this.assertRemoteWorkspaceOperable(
                msg.workspaceId,
                "loadSession",
              );
              // …and it must be THIS session's workspace. Satisfying the clamp
              // with any workspace the caller can reach would otherwise let it
              // adopt a live turn belonging to a different one.
              const sessionWorkspaceId =
                this.sessionWorkspace.get(liveExecution);
              if (
                sessionWorkspaceId &&
                sessionWorkspaceId !== msg.workspaceId
              ) {
                throw new AgentFailureError({
                  kind: "protocol-error",
                  message:
                    "This session belongs to a different workspace than the one requested.",
                  stage: "loadSession",
                });
              }
              // Re-binding session→chat mid-turn redirects where the running
              // turn's transcript is persisted and where its pushes are routed.
              // A local renderer legitimately re-states the binding it already
              // owns after a reload; an untrusted client may only CONFIRM the
              // existing one (or establish one where none exists) — never move
              // a live turn onto a chat of its choosing.
              const boundChatId = this.sessionChat.get(liveExecution);
              if (msg.chatId && boundChatId && boundChatId !== msg.chatId) {
                throw new AgentFailureError({
                  kind: "protocol-error",
                  message:
                    "This session is already bound to a different chat; a remote client cannot rebind a running turn.",
                  stage: "loadSession",
                });
              }
            }
            this.sessionUpdateBatcher.flush(liveExecution);
            this.setExecutionOwner(liveExecution, client.id);
            this.sessionAgent.set(liveExecution, msg.agentId);
            if (msg.chatId) {
              this.sessionChat.set(liveExecution, msg.chatId);
              this.conversationExecution.set(msg.chatId, liveExecution);
              if (activePrompt) activePrompt.chatId = msg.chatId;
            }
            client.send(
              createMessage({
                type: "AGENT_SESSION_LOADED",
                source: "engine",
                requestId: msg.id,
                agentId: msg.agentId,
                executionId: liveExecution,
                sessionId: liveExecution,
                response: this.sessionLoadResponses.get(liveExecution) ?? {},
                promptActive: !!activePrompt,
                ...(activePrompt
                  ? {
                      activeTurnStartedAt: activePrompt.startedAt,
                      promptId: activePrompt.promptId,
                    }
                  : {}),
              }),
            );
            if (activePrompt) this.emitTurnState(activePrompt, "running");
            this.replayPendingAgentInteractions(liveExecution, client);
            return;
          }
          // Lazy boot resume (§5.1). The caller asked to re-adopt only, and
          // there is nothing live to adopt. Answer now — before any teardown,
          // territory resolution, spawn-option derivation or boundary admission
          // runs — so restoring a surfaced-but-unfocused chat costs the engine
          // nothing. This is not a user-visible failure: the renderer keeps the
          // persisted transcript on screen and re-asks without `adoptOnly` the
          // moment the chat is focused, typed into, or sent to.
          if (msg.adoptOnly) {
            throw new AgentFailureError({
              kind: "session-expired",
              stage: "loadSession",
              message: "adopt-only load found no live execution to adopt.",
            });
          }
          // A reverse mapping without an owning agent route is not adoptable.
          // Dispose the gateway's possible leftover before minting a replacement
          // so partial bookkeeping loss cannot leak a duplicate provider child.
          if (
            requestedExecutionId &&
            (this.sessionChat.has(requestedExecutionId) ||
              mappedConversationExecution === requestedExecutionId)
          ) {
            this.clearAgentExecutionRoute(requestedExecutionId);
            await this.agents
              .endSession(msg.agentId, requestedExecutionId)
              .catch(() => {});
          }
          // A persisted Zeros conversation is authoritative for cold resume.
          // The renderer still couriers binding/cwd fields for older engines
          // and rowless compatibility, but a stale local mirror must never
          // roll SQLite back to an older provider thread or workspace.
          const persistedChat = msg.chatId ? getChat(msg.chatId) : null;
          if (persistedChat && persistedChat.agentId !== msg.agentId) {
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "loadSession",
              message:
                "The persisted conversation belongs to a different agent.",
            });
          }
          const persistedProviderBinding = persistedChat?.providerBinding;
          const persistedLegacyBinding =
            persistedChat?.agentId === msg.agentId && persistedChat.sessionId
              ? legacyProviderBinding(msg.agentId, persistedChat.sessionId)
              : null;
          const persistedLocation = msg.chatId
            ? getChatLocation(msg.chatId)
            : null;
          const persistedWorkspaceId = this.workspaceIdForProcess(
            persistedLocation?.workspaceId,
            persistedLocation?.folder,
          );
          const loadOpts = await this.agentSpawnOpts(
            client.kind === "local" && persistedChat
              ? {
                  ...msg,
                  cwd: persistedChat.folder,
                  workspaceId: persistedWorkspaceId ?? undefined,
                }
              : msg,
            client,
            "loadSession",
          );
          if (!bindCurrent(msg.chatId, bindToken)) {
            throw this.staleConversationBindFailure("loadSession");
          }
          const currentPersistedChat = msg.chatId ? getChat(msg.chatId) : null;
          const currentPersistedLocation = msg.chatId
            ? getChatLocation(msg.chatId)
            : null;
          const currentPersistedWorkspaceId = this.workspaceIdForProcess(
            currentPersistedLocation?.workspaceId,
            currentPersistedLocation?.folder,
          );
          if (
            Boolean(currentPersistedChat) !== Boolean(persistedChat) ||
            (persistedChat &&
              currentPersistedChat &&
              (currentPersistedChat.agentId !== persistedChat.agentId ||
                currentPersistedChat.folder !== persistedChat.folder ||
                currentPersistedChat.sessionId !== persistedChat.sessionId ||
                !sameProviderBinding(
                  currentPersistedChat.providerBinding,
                  persistedChat.providerBinding,
                ) ||
                currentPersistedWorkspaceId !== persistedWorkspaceId))
          ) {
            throw this.staleConversationBindFailure("loadSession");
          }
          const lifecycleWorkspaceId = this.workspaceIdForProcess(
            loadOpts.workspaceId,
            loadOpts.cwd,
          );
          const loadAdmissionSignal = admissionForBind(
            msg.chatId,
            bindToken,
          );
          const loadAdmissionOpened =
            await this.waitForGlobalDesignTerritoryTransition(
              loadAdmissionSignal,
            );
          if (
            !loadAdmissionOpened ||
            !bindCurrent(msg.chatId, bindToken)
          ) {
            throw this.staleConversationBindFailure("loadSession");
          }
          this.assertAgentWorkspaceProcessStartAllowed(
            lifecycleWorkspaceId,
            loadOpts.workspaceId,
            loadOpts.cwd,
          );
          // The renderer may have unmounted between an engine-authoritative
          // provider_binding_update and its React chat-row mirror. A
          // conversation-only probe therefore falls back to the durable engine
          // row before degrading a compatibility sessionId into a legacy
          // binding. This is also the crash-safe path for a close/reopen in
          // that narrow window.
          if (client.kind !== "local") {
            const suppliedBinding = coerceProviderBinding(msg.providerBinding);
            const trustedBinding =
              persistedProviderBinding?.providerId === msg.agentId
                ? persistedProviderBinding
                : persistedLegacyBinding;
            if (
              !msg.chatId ||
              !persistedChat ||
              persistedChat.agentId !== msg.agentId ||
              !trustedBinding ||
              (msg.providerBinding &&
                (!suppliedBinding ||
                  !sameProviderBinding(suppliedBinding, trustedBinding))) ||
              (msg.sessionId &&
                msg.sessionId !==
                  (trustedBinding.legacySessionId ??
                    trustedBinding.resumeId)) ||
              !msg.workspaceId ||
              persistedWorkspaceId !== lifecycleWorkspaceId ||
              persistedWorkspaceId !== msg.workspaceId
            ) {
              throw new AgentFailureError({
                kind: "protocol-error",
                stage: "loadSession",
                message:
                  "A remote resume must match the provider identity and workspace persisted for this chat.",
              });
            }
          }
          const persistedBinding =
            persistedProviderBinding?.providerId === msg.agentId
              ? persistedProviderBinding
              : persistedLegacyBinding;
          const providerBinding = persistedChat
            ? persistedBinding
            : (coerceProviderBinding(msg.providerBinding) ??
              (msg.sessionId
                ? legacyProviderBinding(msg.agentId, msg.sessionId)
                : null));
          if (!providerBinding || providerBinding.providerId !== msg.agentId) {
            const persistedBindingMissing = Boolean(
              msg.chatId && persistedChat?.agentId === msg.agentId,
            );
            throw new AgentFailureError({
              kind:
                persistedBindingMissing ||
                (!msg.providerBinding && !msg.sessionId)
                  ? "session-expired"
                  : "protocol-error",
              stage: "loadSession",
              message:
                persistedBindingMissing ||
                (!msg.providerBinding && !msg.sessionId)
                  ? "This conversation has no live execution or durable provider binding."
                  : "This conversation has no valid provider binding for the selected agent.",
            });
          }
          let provisionalExecutionId: string | undefined;
          let response = await this.trackAgentSessionStart(
            lifecycleWorkspaceId,
            async (sessionAdmissionSignal) => {
              let adapterLoadCompleted = false;
              try {
                const loaded = await this.agents.loadSession(
                  msg.agentId,
                  providerBinding,
                  {
                    cwd: loadOpts.cwd,
                    env: loadOpts.env,
                    workspaceId: lifecycleWorkspaceId ?? loadOpts.workspaceId,
                    conversationId: msg.chatId,
                    cliBinary: loadOpts.cliBinary,
                    admissionSignal: sessionAdmissionSignal,
                    onExecutionCreated: (executionId) => {
                      if (
                        !bindCurrent(msg.chatId, bindToken)
                      ) {
                        throw this.staleConversationBindFailure("loadSession");
                      }
                      this.assertAgentSessionProcessStartAllowed(
                        executionId,
                        lifecycleWorkspaceId,
                      );
                      provisionalExecutionId = executionId;
                      this.registerAgentExecutionRoute({
                        executionId,
                        agentId: msg.agentId,
                        ownerId: client.id,
                        chatId: msg.chatId,
                        workspaceId: lifecycleWorkspaceId,
                      });
                    },
                  },
                );
                adapterLoadCompleted = true;
                // Defensive compatibility for a mocked/older gateway that did
                // not invoke the early callback. Keep registration inside the
                // tracked start so a concurrent workspace reaper still sees it.
                if (!provisionalExecutionId && loaded.executionId) {
                  provisionalExecutionId = loaded.executionId;
                  this.registerAgentExecutionRoute({
                    executionId: loaded.executionId,
                    agentId: msg.agentId,
                    ownerId: client.id,
                    chatId: msg.chatId,
                    workspaceId: lifecycleWorkspaceId,
                  });
                }
                const loadedExecutionId =
                  loaded.executionId ?? provisionalExecutionId;
                if (loadedExecutionId) {
                  this.assertAgentSessionProcessStartAllowed(
                    loadedExecutionId,
                    lifecycleWorkspaceId,
                  );
                } else {
                  this.assertAgentWorkspaceProcessStartAllowed(
                    lifecycleWorkspaceId,
                  );
                }
                return loaded;
              } catch (err) {
                if (provisionalExecutionId) {
                  this.clearAgentExecutionRoute(provisionalExecutionId);
                }
                if (adapterLoadCompleted && provisionalExecutionId) {
                  await this.agents
                    .endSession(msg.agentId, provisionalExecutionId)
                    .catch(() => {});
                }
                if (
                  err instanceof AgentFailureError &&
                  err.failure.kind === "session-expired" &&
                  bindCurrent(msg.chatId, bindToken) &&
                  msg.chatId
                ) {
                  const cleared = clearChatProviderIdentity(
                    msg.chatId,
                    msg.agentId,
                    providerBinding.resumeId,
                  );
                  if (cleared) {
                    // This mutation bypasses WorkspaceService, so publish the
                    // same keyed invalidation its write path would. Every open
                    // renderer must forget the dead durable handle, not only
                    // the surface whose load received AGENT_ERROR.
                    this.broadcast(
                      createMessage({
                        type: "DB_CHANGED",
                        source: "engine",
                        kinds: ["chats"],
                      }),
                    );
                  }
                }
                throw err;
              }
            },
            loadAdmissionSignal,
          );
          const executionId = response.executionId;
          if (!executionId) {
            if (provisionalExecutionId) {
              this.clearAgentExecutionRoute(provisionalExecutionId);
              await this.agents
                .endSession(msg.agentId, provisionalExecutionId)
                .catch(() => {});
            }
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "loadSession",
              message: "The agent adapter did not return a Zeros execution id.",
            });
          }
          if (
            provisionalExecutionId &&
            provisionalExecutionId !== executionId
          ) {
            this.clearAgentExecutionRoute(provisionalExecutionId);
            await Promise.all([
              this.agents
                .endSession(msg.agentId, provisionalExecutionId)
                .catch(() => {}),
              this.agents.endSession(msg.agentId, executionId).catch(() => {}),
            ]);
            throw new AgentFailureError({
              kind: "protocol-error",
              stage: "loadSession",
              message:
                "The agent gateway returned a different execution than it published.",
            });
          }
          if (!bindCurrent(msg.chatId, bindToken)) {
            this.clearAgentExecutionRoute(executionId);
            await this.agents
              .endSession(msg.agentId, executionId)
              .catch(() => {});
            throw this.staleConversationBindFailure("loadSession");
          }
          try {
            this.assertAgentSessionProcessStartAllowed(
              executionId,
              lifecycleWorkspaceId,
            );
          } catch (err) {
            this.clearAgentExecutionRoute(executionId);
            await this.agents
              .endSession(msg.agentId, executionId)
              .catch(() => {});
            throw err;
          }
          // A provider exit emitted during load has already retired this route;
          // never resurrect a dead execution merely because load then resolved.
          if (this.sessionAgent.get(executionId) !== msg.agentId) {
            await this.agents
              .endSession(msg.agentId, executionId)
              .catch(() => {});
            throw new AgentFailureError({
              kind: "session-expired",
              stage: "loadSession",
              message: "The agent execution exited while it was resuming.",
            });
          }
          response = this.withoutDetachedProviderIdentity(
            executionId,
            response,
          );
          if (msg.chatId) {
            this.persistProviderIdentityForChat(
              msg.chatId,
              msg.agentId,
              response.providerBinding,
              response.providerMetadata,
            );
          }
          this.sessionLoadResponses.set(executionId, {
            ...(this.sessionLoadResponses.get(executionId) ?? {}),
            ...response,
          });
          client.send(
            createMessage({
              type: "AGENT_SESSION_LOADED",
              source: "engine",
              requestId: msg.id,
              agentId: msg.agentId,
              executionId,
              sessionId: executionId,
              response,
              promptActive: false,
            }),
          );
          this.replayPendingAgentInteractions(executionId, client);
          return;
        }
        default:
          // Every AGENT_* frame routes here now (prefix routing in
          // handleMessage) — an unhandled type is either a new client→engine
          // message missing its dispatcher case (the AGENT_QUESTION_RESPONSE
          // drop class) or a protocol violation. Never silent.
          console.warn(
            `[agents] dispatch ${msg.type}: no handler — message dropped`,
          );
          return;
      }
    } catch (caught) {
      let err = caught;
      const retryableBind =
        msg.type === "AGENT_NEW_SESSION"
          ? {
              conversationId: msg.chatId,
              stage: "newSession" as const,
            }
          : msg.type === "AGENT_LOAD_SESSION"
            ? {
                conversationId: msg.chatId,
                stage: "loadSession" as const,
              }
            : null;
      if (
        retryableBind &&
        bindToFinish &&
        this.designTransitionInterruptedProcessStart(err)
      ) {
        const signal = admissionForBind(
          retryableBind.conversationId,
          bindToFinish.token,
        );
        const gateOpened =
          await this.waitForGlobalDesignTerritoryTransition(signal);
        const bindStillCurrent = bindCurrent(
          retryableBind.conversationId,
          bindToFinish.token,
        );
        if (!gateOpened || !bindStillCurrent) {
          err = this.staleConversationBindFailure(retryableBind.stage);
        } else if (designAdmissionRetry < 3) {
          // The admitted native execution was disposed by the guarded spawn
          // path (or by the transition's all-session retirement). Re-enter the
          // complete bind so cwd, credentials, durable provider identity, and
          // lifecycle state are all revalidated against the new owner map.
          await this.handleAgentMessage(msg, client, designAdmissionRetry + 1);
          return;
        } else {
          err = new AgentFailureError({
            kind: "lifecycle-superseded",
            stage: retryableBind.stage,
            message:
              "The Design territory changed repeatedly while the agent was starting. Retry after workspace activity settles.",
          });
        }
      }
      const agentId =
        "agentId" in msg ? (msg as { agentId?: string }).agentId : undefined;
      // Structured AgentFailure classification travels alongside the
      // free-form message so the UI can route deterministically on
      // failure.kind. The AgentFailureError class is the native
      // gateway's structured error boundary.
      const message = err instanceof Error ? err.message : String(err);
      const failure =
        err instanceof AgentFailureError ? err.failure : undefined;
      client.send(
        createMessage({
          type: "AGENT_ERROR",
          source: "engine",
          requestId: msg.id,
          agentId,
          code: failure?.kind
            ? `AGENT_${failure.kind.toUpperCase().replace(/-/g, "_")}`
            : "AGENT_DISPATCH_FAILED",
          message,
          failure,
        }),
      );
    } finally {
      if (pending) desktop?.removeEventListener("abort", cancelStart);
      if (bindToFinish) {
        this.finishConversationBind(
          bindToFinish.conversationId,
          bindToFinish.token,
        );
      }
      if (forkSourceToFinish) {
        this.conversationForkSources.delete(forkSourceToFinish);
      }
    }
  }

  /** Local clients own cwd/env/cliBinary; untrusted remote clients must use a
   * server-resolved managed workspace within the PTY allowlist and the registry
   * executable. Ordinary child env survives, but host-authority values are
   * removed before the gateway derives grants. */
  private async agentSpawnOpts(
    msg: {
      agentId?:string;
      chatId?:string;
      cwd?: string;
      env?: Record<string, string>;
      workspaceId?: string;
      cliBinary?: string;
    },
    client: TransportClient,
    stage: "newSession" | "loadSession" | "forkSession",
  ): Promise<{
    cwd?: string;
    env?: Record<string, string>;
    workspaceId?: string;
    cliBinary?: string;
  }> {
    if (client.kind === "local") {
      // Git setup turns the inherited PATH into an explicit gateway override.
      const refresh = pendingLoginShellRefresh();
      if (refresh) await refresh;
      const agentEnv = msg.env;
      const pathValue = agentEnv?.PATH ?? process.env.PATH ?? "";
      const contextId = msg.workspaceId
        ? `workspace:${msg.workspaceId}`
        : msg.cwd
          ? `folder:${path.resolve(msg.cwd)}`
          : "folder:unresolved";
      if (agentGitCredentialsMode() === "own") {
        return {
          cwd: msg.cwd,
          env: withoutAgentGitCredentialBroker({ ...(agentEnv ?? {}), PATH: pathValue }),
          workspaceId: msg.workspaceId,
          cliBinary: msg.cliBinary,
        };
      }
      const credentialEnv = await prepareGitCredentialShellEnvironment(
        contextId,
        pathValue,
      );
      return {
        cwd: msg.cwd,
        env: credentialEnv
          ? { ...(agentEnv ?? {}), ...credentialEnv.env }
          : agentEnv,
        workspaceId: msg.workspaceId,
        cliBinary: msg.cliBinary,
      };
    }
    return {
      cwd: this.assertRemoteWorkspaceOperable(msg.workspaceId, stage),
      env: this.scrubRemoteAgentSpawnEnv(msg.env),
      workspaceId: msg.workspaceId,
      cliBinary: undefined,
    };
  }

  /** Preserve ordinary child variables and credentials without letting remote
   * values select host launch/config/toolchain/socket authority; additional
   * directories must stay within managed roots. */
  private scrubRemoteAgentSpawnEnv(
    env: Record<string, string> | undefined,
  ): Record<string, string> | undefined {
    if (!env) return undefined;
    const stripped = stripEngineAuthorityEnv(env);
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(stripped)) {
      if (
        !PORTABLE_ENV_NAME.test(name) ||
        value.includes("\0") ||
        isRuntimeInjectionEnvName(name) ||
        REMOTE_AGENT_ENGINE_DERIVED_ENV.has(name) ||
        name.startsWith("CONDUCTOR_")
      ) {
        continue;
      }
      if (name.startsWith("ZEROS_")) {
        if (!REMOTE_AGENT_SAFE_ZEROS_ENV.has(name)) continue;
        if ((name === "ZEROS_CLAUDE_AUTO_MEMORY" || name === "ZEROS_CLAUDE_IDLE_COMPACTION") && value !== "0" && value !== "1") continue;
        if (name === CLAUDE_OUTPUT_STYLE_ENV_VAR && !isClaudeOutputStyle(value)) continue;
        if (name === CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR && claudeAutoCompactWindowFromEnv({ [name]: value }) === undefined) continue;
        if (name === "ZEROS_ADDITIONAL_DIRS") {
          const clamped = clampRemoteAdditionalDirectories(value, (candidate) =>
            this.pty.isWithinAllowed(candidate),
          );
          if (clamped) out[name] = clamped;
          continue;
        }
      }
      out[name] = value;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  /** Re-adoption needs the same managed-workspace gate as spawn, even when no
   * process is created. */
  private assertRemoteWorkspaceOperable(
    workspaceId: string | undefined,
    stage: "newSession" | "loadSession" | "forkSession",
  ): string {
    // Remote (untrusted): never trust a client-supplied cwd / env / cliBinary.
    if (!workspaceId) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message:
          "Remote agent sessions must target a managed workspace " +
          "(workspaceId); a raw folder path is not accepted from a remote client.",
        stage,
      });
    }
    // A workspace the owner restricted from remote is non-operable: refuse
    // to spawn OR resume any agent session there. This is the durable choke point
    // (it runs for new AND load, before the session exists), so a relay device
    // can never get a restricted session into a runnable state; combined with the
    // chat-list redaction it also can't discover one. Fails closed.
    if (
      listRemoteRestrictedWorkspaceIds().has(workspaceId)
    ) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: "This workspace is restricted from remote access.",
        stage,
      });
    }
    // Server-side resolution (throws GitError for an unknown id) + allowlist
    // clamp — the resolved path is the engine root or a managed worktree, both
    // inside the PTY allowlist; reject anything else (fails closed).
    const cwd = this.workspace.resolveCwd(workspaceId);
    if (!this.pty.isWithinAllowed(cwd)) {
      throw new AgentFailureError({
        kind: "protocol-error",
        message: `Remote agent cwd is outside the managed-workspace allowlist.`,
        stage,
      });
    }
    return cwd;
  }

  /** Native desktop Code is independent of Design identity; workspace lifecycle
   * admission still prevents archive/delete races. */
  private assertAgentWorkspaceProcessStartAllowed(
    workspaceId: string | null | undefined,
    ..._targets: Array<string | null | undefined>
  ): void {
    this.assertWorkspaceProcessStartAllowed(workspaceId);
  }

  private assertAgentSessionProcessStartAllowed(
    sessionId: string,
    workspaceId: string | null | undefined,
  ): void {
    this.assertAgentWorkspaceProcessStartAllowed(workspaceId);
    return;
  }

  /** Runtime updates allow only composer controls, excluding unknown execution
   * and credential vectors; ZEROS_PERMISSION_MODE uses guarded AGENT_SET_MODE.
   * Local clients bypass this scrub at the call site. */
  private scrubRelayUpdateConfigEnv(
    env: Record<string, string>,
  ): Record<string, string> {
    const RELAY_SAFE_KEYS = new Set([
      "ZEROS_THINKING_EFFORT",
      "ZEROS_FAST_MODE",
      "ZEROS_SPEED",
      "ZEROS_MODEL_CONTEXT",
      "ZEROS_CLAUDE_IDLE_TIMEOUT_MINUTES",
      "ZEROS_CLAUDE_AUTO_MEMORY",
      "ZEROS_CLAUDE_IDLE_COMPACTION",
      CLAUDE_OUTPUT_STYLE_ENV_VAR,
      CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR,
      "ANTHROPIC_MODEL",
      "OPENAI_MODEL",
      "CURSOR_MODEL",
    ]);
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (RELAY_SAFE_KEYS.has(name)) {
        if ((name === "ZEROS_CLAUDE_AUTO_MEMORY" || name === "ZEROS_CLAUDE_IDLE_COMPACTION") && value !== "0" && value !== "1") continue;
        if (name === CLAUDE_OUTPUT_STYLE_ENV_VAR && !isClaudeOutputStyle(value)) continue;
        if (name === CLAUDE_AUTO_COMPACT_WINDOW_ENV_VAR && claudeAutoCompactWindowFromEnv({ [name]: value }) === undefined) continue;
        out[name] = value;
        continue;
      }
      if (name === "ZEROS_ADDITIONAL_DIRS") {
        // Extra working dirs are allowed but CLAMPED to the managed-workspace
        // allowlist, so a remote can't widen the agent's filesystem scope to
        // arbitrary absolute paths. Drop the key when nothing survives (the
        // adapter treats absence as "no dirs"); a hostile non-array/non-string
        // value is rejected by the same guard.
        const clamped = clampRemoteAdditionalDirectories(value, (candidate) =>
          this.pty.isWithinAllowed(candidate),
        );
        if (clamped) out[name] = clamped;
        continue;
      }
      // Everything else is dropped by default.
    }
    return out;
  }

  // ── Transcripts (engine persists on emit) ───────────────

  private dismissPendingLocalPlans(
    reason: string,
    sessionId?: string,
    pending: ReadonlyArray<[string, PendingLocalPermission]> = [
      ...this.pendingPermissionRequests,
      ...(sessionId ? this.activePromptContexts.get(sessionId)?.settledPlanRequests ?? [] : []),
    ],
  ): void {
    const chats = new Set<string>();
    for (const [permissionId, entry] of pending) {
      const { agentId, request } = entry;
      const executionId = request.sessionId;
      if (sessionId !== undefined && executionId !== sessionId) continue;
      const chatId = this.sessionChat.get(executionId);
      if (!chatId || (this.sessionAgent.get(executionId) !== agentId && !this.exitedAgentExecutions.has(executionId)) ||
          !isPlanReview(request) || this.dismissedLocalPlanRequests.has(request) ||
          this.answeredLocalPlanRequests.has(request)) continue;

      const tool = request.toolCall;
      const syntheticId = `dismissed-plan-${permissionId}`;
      const existing = this.sessionMessages.get(executionId)?.slice().reverse().find((message) =>
        message.kind === "tool" &&
        (message.toolCallId === tool.toolCallId || message.nativeToolCallId === tool.toolCallId) &&
        !(message.rawOutput as { zerosInputDismissal?: unknown } | undefined)?.zerosInputDismissal,
      );
      if (existing?.kind === "tool" && (existing.status === "completed" || existing.status === "failed") &&
          this.activePromptContexts.get(executionId)?.settledPlanRequests?.get(permissionId) === entry) continue;
      const plan = (tool.rawInput as { plan?: unknown } | undefined)?.plan;
      const update = {
        toolCallId: existing?.kind === "tool" ? existing.toolCallId : syntheticId,
        nativeToolCallId: tool.nativeToolCallId ?? tool.toolCallId,
        ...(!existing && tool.parentToolId ? { parentToolId: tool.parentToolId } : {}),
        title: existing?.kind === "tool" ? existing.title : tool.title,
        kind: "switch_mode",
        status: "failed",
        rawInput: typeof plan === "string" && plan.trim() ? tool.rawInput
          : existing?.kind === "tool" ? existing.rawInput : tool.rawInput,
        rawOutput: { zerosInputDismissal: reason },
      } as const;
      // Route and persist this engine-owned terminal row directly. The provider
      // batcher must keep stale tool output from subsequently replacing it.
      this.deliverSessionUpdate(agentId, {
        executionId,
        sessionId: executionId,
        update: existing ? { sessionUpdate: "tool_call_update", ...update } : { sessionUpdate: "tool_call", ...update },
      });
      this.dismissedLocalPlanRequests.add(request);
      chats.add(chatId);
    }
    for (const chatId of chats) {
      try { flushStreamingChatMessages(chatId); } catch { /* best effort, like persist-on-emit */ }
    }
  }

  private deliverSessionUpdate(agentId: string, notification: SessionNotification): void {
    const executionId = notification.executionId ?? notification.sessionId;
    const kind = notification.update.sessionUpdate;
    const tool = kind === "tool_call" || kind === "tool_call_update";
    const saved = tool && this.persistSessionUpdate(executionId, notification);
    this.routeSessionScoped(executionId, createMessage({
      ...(saved && { [savedTool]: saved }),
      type: "AGENT_SESSION_UPDATE", source: "engine", agentId, executionId,
      notification: notification as never,
      ...(this.sessionChat.get(executionId) ? { chatId: this.sessionChat.get(executionId) } : {}),
    }));
    if (!tool && kind !== "turn_usage_update") this.persistSessionUpdate(executionId, notification);
  }

  /** Some adapters never echo prompts; persist now and use the shared reducer
   * to adopt later echoes without duplicating the user row. */
  private persistUserPrompt(
    sessionId: string,
    prompt: ContentBlock[],
    bubble?: AgentPromptBubble,
    /** The renderer's local user-message id (v13). Persist the user message
     *  under it so turn ids align with the renderer without a re-window. */
    userMessageId?: string,
    /** Original renderer send time, already bounded at the engine boundary. */
    startedAt?: number,
  ): void {
    this.sessionUpdateBatcher?.flush(sessionId);
    // Continue after authentication reuses the original turn ID. Keep its DB
    // row throughout reconnection/cancellation, then replace that exact tail
    // bubble on admission instead of coalescing the prompt text a second time.
    const previous = this.sessionMessages.get(sessionId) ?? [];
    const tail = previous.at(-1);
    const chatId = this.sessionChat.get(sessionId);
    if (
      chatId &&
      userMessageId &&
      tail?.id === userMessageId &&
      tail.kind === "text" &&
      tail.role === "user"
    ) {
      const message: AgentTextMessage = {
        id: userMessageId,
        kind: "text",
        role: "user",
        text:
          bubble?.displayText ??
          prompt
            .map((block) => (block.type === "text" ? block.text : ""))
            .join(""),
        createdAt: startedAt ?? tail.createdAt,
        ...(bubble?.retryText != null ? { retryText: bubble.retryText } : {}),
        ...(bubble?.segments?.length ? { segments: bubble.segments } : {}),
        ...(bubble?.attachments?.length
          ? { attachments: bubble.attachments }
          : {}),
        ...(bubble?.autoAction ? { autoAction: bubble.autoAction } : {}),
      };
      this.sessionMessages.set(sessionId, [...previous.slice(0, -1), message]);
      try {
        upsertChatMessagesBulk(chatId, [
          {
            msgId: message.id,
            kind: message.kind,
            payload: JSON.stringify(message),
            createdAt: message.createdAt,
          },
        ]);
        this.scheduleMessagesChanged(chatId);
      } catch {
        /* Persistence must never disturb the live stream. */
      }
      return;
    }
    const hasRich =
      !!bubble &&
      ((bubble.segments != null && bubble.segments.length > 0) ||
        (bubble.attachments != null && bubble.attachments.length > 0) ||
        bubble.displayText != null ||
        bubble.retryText != null ||
        bubble.autoAction != null);
    if (bubble?.displayText === "" && bubble.attachments?.length) {
      // An attachment-only prompt has no text for the chunk reducer to append.
      this.persistSteeredUserPrompt(sessionId, prompt, bubble, userMessageId, undefined, startedAt);
      return;
    }
    if (hasRich && bubble) {
      // Rich-bubble path: persist ONE user message that mirrors the composer
      // exactly — `displayText` (mention TOKENS, not their wire expansion) plus
      // the inline segments / attachment chips. Folding it through the SAME
      // user_message_chunk path preserves the adapter-echo dedup (a later echo
      // carrying a messageId ADOPTS this bubble — `{...last, messageId}` keeps
      // the rich fields). We stamp segments/attachments onto the freshly
      // appended message so a REOPENED chat re-renders inline pills instead of
      // falling back to plain backtick text (the "pills disappear" bug).
      const text =
        bubble.displayText ??
        prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
      this.persistSessionUpdate(
        sessionId,
        {
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text },
          },
        } as SessionNotification,
        (m) =>
          // Stamp ONLY a fresh user bubble that has no rich fields yet. The
          // `== null` guards keep a rare same-role coalesce (two user prompts
          // with no agent turn between) from clobbering an earlier turn's
          // already-stamped segments/attachments.
          m.kind === "text" && m.role === "user"
            ? {
                ...m,
                // Adopt the renderer's id so the persisted msg_id (and turn id)
                // matches turn.userPrompt.id in the live session.
                ...(userMessageId ? { id: userMessageId } : {}),
                ...(startedAt !== undefined ? { createdAt: startedAt } : {}),
                ...(bubble.retryText != null ? { retryText: bubble.retryText } : {}),
                ...(m.segments == null &&
                bubble.segments != null &&
                bubble.segments.length > 0
                  ? { segments: bubble.segments }
                  : {}),
                ...(m.attachments == null &&
                bubble.attachments != null &&
                bubble.attachments.length > 0
                  ? { attachments: bubble.attachments }
                  : {}),
                ...(m.autoAction == null && bubble.autoAction != null
                  ? { autoAction: bubble.autoAction }
                  : {}),
              }
            : m,
      );
      return;
    }
    for (const content of prompt) {
      this.persistSessionUpdate(
        sessionId,
        {
          update: { sessionUpdate: "user_message_chunk", content },
        } as SessionNotification,
        // Stamp the renderer's id onto the freshly-appended user bubble (later
        // blocks coalesce into it, so only the first append is stamped).
        userMessageId || startedAt !== undefined
          ? (m) =>
              m.kind === "text" && m.role === "user"
                ? {
                    ...m,
                    ...(userMessageId ? { id: userMessageId } : {}),
                    ...(startedAt !== undefined
                      ? { createdAt: startedAt }
                      : {}),
                  }
                : m
          : undefined,
      );
    }
  }

  /** Persist a mid-turn steer as its own user row. Unlike AGENT_PROMPT, this
   *  cannot use the user_message_chunk reducer path: a steered input can arrive
   *  before any assistant/tool update has persisted, and the reducer's
   *  id-adoption branch would merge it into the original prompt. */
  private persistSteeredUserPrompt(
    sessionId: string,
    prompt: ContentBlock[],
    bubble?: AgentPromptBubble,
    userMessageId?: string,
    steeredTurnId?: string,
    createdAt?: number,
  ): void {
    this.sessionUpdateBatcher?.flush(sessionId);
    const chatId = this.sessionChat.get(sessionId);
    if (!chatId) return;
    const text =
      bubble?.displayText ??
      prompt.map((b) => (b.type === "text" ? b.text : "")).join("");
    const message: AgentTextMessage = {
      id:
        userMessageId ?? `user-${Date.now()}-${randomBytes(3).toString("hex")}`,
      kind: "text",
      role: "user",
      text,
      createdAt: createdAt ?? Date.now(),
      ...(steeredTurnId ? { steeredTurnId } : {}),
      ...(bubble?.segments && bubble.segments.length > 0
        ? { segments: bubble.segments }
        : {}),
      ...(bubble?.attachments && bubble.attachments.length > 0
        ? { attachments: bubble.attachments }
        : {}),
      ...(bubble?.autoAction != null ? { autoAction: bubble.autoAction } : {}),
    };
    try {
      const next = [...(this.sessionMessages.get(sessionId) ?? []), message];
      this.sessionMessages.set(sessionId, next);
      upsertChatMessagesBulk(chatId, [
        {
          msgId: message.id,
          kind: message.kind,
          payload: JSON.stringify(message),
          createdAt: message.createdAt,
        },
      ]);
    } catch (err) {
      console.warn(
        "[agents] persist steered user prompt failed:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /** A Zeros Local CLI input — an agent's message or a note — as one whole
   * user row: the text and provenance the facade staged, folded by the shared
   * reducer and pushed to every view at once, mid-turn included. */
  private recordLocalUserMessage(
    agentId: string,
    sessionId: string,
    prompt: ContentBlock[],
    messageId: string,
    createdAt: number,
    steeredTurnId?: string,
  ): void {
    this.sessionUpdateBatcher?.flush(sessionId);
    const chatId = this.sessionChat.get(sessionId);
    const presentation = this.localPresentations.get(messageId);
    this.localPresentations.delete(messageId);
    if (!chatId) return;
    const message = withFiles<AgentTextMessage>({
      id: messageId,
      kind: "text",
      role: "user",
      text: presentation?.displayText ?? prompt.map((block) => (block.type === "text" ? block.text : "")).join(""),
      createdAt,
      ...(steeredTurnId ? { steeredTurnId } : {}),
      ...(presentation?.localFrom ? { localFrom: presentation.localFrom } : {}),
      ...(presentation?.localNote ? { localNote: presentation.localNote } : {}),
    }, presentation?.files);
    const notification = {
      sessionId,
      update: { sessionUpdate: "user_message_recorded", message },
    } as SessionNotification;
    this.persistSessionUpdate(sessionId, notification);
    this.routeSessionScoped(
      sessionId,
      createMessage({
        type: "AGENT_SESSION_UPDATE",
        source: "engine",
        agentId,
        executionId: sessionId,
        chatId,
        notification: notification as never,
      }),
    );
  }

  /** Persist bound chats even without attached clients; the renderer's reducer
   * and read-drained write coalescer keep both views aligned, and persistence
   * failures must never interrupt the live stream. */
  private persistSessionUpdate(
    sessionId: string,
    notification: SessionNotification,
    /** Applied ONLY to messages this update newly appended (those not in the
     *  prior list) — lets persistUserPrompt stamp inline pills/chips onto the
     *  fresh user bubble without touching already-persisted earlier turns. */
    enrichNew?: (m: AgentMessage) => AgentMessage,
  ): string | undefined {
    const chatId = this.sessionChat.get(sessionId);
    if (!chatId) return;
    try {
      const prev = this.sessionMessages.get(sessionId) ?? [];
      const folded = applyUpdate(prev, notification);
      if (folded === prev) return; // plan/mode/etc. — nothing to persist
      const prevSet = new Set(prev);
      const next = enrichNew
        ? folded.map((m) => (prevSet.has(m) ? m : enrichNew(m)))
        : folded;
      this.sessionMessages.set(sessionId, next);
      const changed = next.filter((m) => !prevSet.has(m));
      if (changed.length === 0) return;
      // Recorded before the renderer can ask: it lists the chat's notices
      // when it sees this failed row (or a script's failed MCP call).
      const names = changed.some((m) => m.kind === "tool" && (m.status === "failed" || m.status === "completed")) ? this.agents?.mcpNoticeNames(sessionId) : undefined;
      for (const m of changed) if (m.kind === "tool" && (m.status === "failed" || m.status === "completed")) noteMcpToolFailure(chatId, m, names);
      const rows = changed.map((m) => ({
        msgId: m.id,
        kind: m.kind,
        payload: JSON.stringify(m),
        createdAt: m.createdAt,
      }));
      // A Local engine coalesces streamed agent output (db/messages.ts); every
      // read drains it first. Prompts and cloud history stay write-through.
      if (
        notification.update.sessionUpdate === "user_message_chunk"
      ) {
        upsertChatMessagesBulk(chatId, rows);
      } else {
        queueStreamingChatMessages(chatId, rows);
      }
      // Nudge OTHER devices to re-window this chat (debounced). The initiator
      // sees the change live; this catches a passive observer (the chat open on
      // web while the Mac drives it) and is the robust fallback when a live
      // AGENT_SESSION_UPDATE is dropped (no slot / mid force-respawn) — the
      // "messages don't sync Mac↔web" fix.
      this.scheduleMessagesChanged(chatId);
      return changed[0]?.id;
    } catch {
      // Persistence must never disturb the live stream.
    }
  }

  /** Cancel any in-flight prompt on sessions bound to `chatId`, then wait
   *  (bounded) for the prompt to settle so its finishTurn lands before a reset
   *  truncates the timeline or a workspace lifecycle removes its cwd. The
   *  boolean lets destructive lifecycle callers fail closed; reset remains
   *  best-effort and intentionally ignores it. */
  private async cancelLivePromptForChat(chatId: string): Promise<boolean> {
    if (!chatId) return true;
    const sessions: string[] = [];
    for (const [sessionId, boundChat] of this.sessionChat) {
      if (boundChat === chatId && this.promptSessions.has(sessionId)) {
        sessions.push(sessionId);
      }
    }
    return this.cancelLiveAgentSessions(sessions);
  }

  /** Cancel an exact set of live sessions and wait until their prompt handlers
   *  have finalized their turns. Used by chat reset and by workspace cleanup;
   *  the latter also covers chatless/legacy sessions by workspace binding. */
  private async cancelLiveAgentSessions(
    sessionIds: Iterable<string>,
  ): Promise<boolean> {
    // activePromptContexts is installed before the pre-snapshot awaits and
    // promptSessions only after preparation. Looking at promptSessions alone
    // leaves a close/archive race where an accepted prompt is invisible and
    // gets dispatched after its session has already been disposed.
    const live = [...new Set(sessionIds)].filter(
      (sessionId) =>
        this.promptSessions.has(sessionId) ||
        this.activePromptContexts.has(sessionId),
    );
    if (live.length === 0) return true;
    await Promise.all(
      live.map(async (sessionId) => {
        const agentId = this.sessionAgent.get(sessionId);
        if (!agentId) return;
        // Record the intent first so the settling turn row reads "cancelled"
        // (STOPPED BY USER), not "failed" — mirrors the AGENT_CANCEL handler.
        this.markCancelIntent(sessionId);
        try {
          await Promise.race([
            this.agents.cancel(agentId, sessionId),
            new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
          ]);
        } catch {
          /* the bounded settlement check below remains authoritative */
        }
      }),
    );
    const deadline = Date.now() + 3000;
    while (
      live.some(
        (sessionId) =>
          this.promptSessions.has(sessionId) ||
          this.activePromptContexts.has(sessionId),
      ) &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // A lifecycle (tab close, reset, workspace disposal) cannot leave the
    // durable turn looking live until the general 15-second Stop watchdog.
    // The adapter has already had its bounded cancel window; publish and await
    // the bookkeeping half now, before the caller disposes the execution or
    // lets this conversation resume through a replacement route. Keep the
    // active record itself until the adapter promise settles, so its eventual
    // catch/finally remains correctly attributed and cannot take over a newer
    // execution.
    await Promise.all(
      live.map(async (sessionId) => {
        const prompt = this.activePromptContexts.get(sessionId);
        if (prompt?.cancelledByUser) {
          await this.settleCancelledPrompt(prompt, 3_000, {
            warnIfUnacknowledged: false,
          });
        }
      }),
    );
    return live.every(
      (sessionId) =>
        !this.promptSessions.has(sessionId) &&
        !this.activePromptContexts.has(sessionId),
    );
  }

  /** Persist the running row before Drive or Git can yield. A crash here still needs a retryable turn. */
  private recordTurnStart(
    sessionId: string,
    userMessageId: string | undefined,
    startedAt: number,
  ): TurnSnapshotContext | null {
    try {
      const chatId = this.sessionChat.get(sessionId);
      if (!chatId) return null;
      const loc = getChatLocation(chatId);
      const folder = loc?.folder ?? "";
      if (!folder) return null;
      const msgs = this.sessionMessages.get(sessionId) ?? [];
      // The opening user message (just persisted by persistUserPrompt) is the
      // turn id — also what truncateChatMessagesFrom keys on for reset.
      // Prefer the renderer's id (now also the persisted msg_id) so the turn id
      // matches turn.userPrompt.id; fall back to the last user msg's id.
      let turnId = userMessageId ?? "";
      let summary: string | null = null;
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (m.kind === "text" && (m as { role?: string }).role === "user") {
          if (!turnId) turnId = m.id;
          const text = (m as { text?: string }).text ?? "";
          const firstLine =
            text
              .split("\n")
              .find((l) => l.trim().length > 0)
              ?.trim() ?? "";
          summary =
            firstLine.length > 80
              ? `${firstLine.slice(0, 80)}…`
              : firstLine || null;
          break;
        }
      }
      if (!turnId) {
        turnId = `turn-${randomUUID()}`;
      }
      const startIndex = msgs.length;
      const agentId = this.sessionAgent.get(sessionId) ?? null;
      startTurnRow({
        chatId, turnId, folder, agentId, summary, startedAt, preSnapshot: null,
        workspaceId: loc?.workspaceId ?? resolveWorkspaceIdForFolder(folder),
      });
      return {
        sessionId, chatId, turnId, folder, root: folder, workspaceId: loc?.workspaceId ?? null,
        startIndex, startedAt, pre: null, skippedFiles: [], beforeUntracked: [], isGit: false,
      };
    } catch {
      return null;
    }
  }

  private async beginTurn(turn: TurnSnapshotContext | null): Promise<TurnSnapshotContext | null> {
    if (!turn) return null;
    const { chatId, turnId, startedAt, sessionId, folder } = turn;
    try {
      const isGit = await isGitWorkTree(folder);
      // Anchor everything at the worktree TOP, not the (possibly sub-)folder:
      // `git add -A` from a subdir with the empty scratch index would capture
      // only that subdir (prefix-stripped), so snapshots/diffs/reset would
      // misalign. repoToplevel resolves the top; fall back to `folder` (non-git
      // or resolution failed → behaves as before).
      const root = (isGit ? await repoToplevel(folder) : null) ?? folder;
      const previous = this.latestTurnCheckpoints.get(sessionId);
      let pre: string | null = null;
      const untracked: string[] = [];
      const skippedFiles: SkippedFile[] = [];
      if (isGit) {
        // A warm already hashing this checkout finishes sooner than a fresh
        // capture would; wait for it (bounded) and reuse its cache.
        const warming = this.snapshotWarmInFlight.get(root);
        if (warming) {
          await Promise.race([warming, new Promise<void>((resolve) => setTimeout(resolve, SNAPSHOT_WARM_TURN_WAIT_MS).unref?.())]);
        }
        // A task can finish after the first wait while Git is still capturing.
        let refresh: Promise<void> | undefined;
        do {
          refresh = previous?.backgroundRefresh;
          if (refresh) await refresh;
          untracked.length = skippedFiles.length = 0;
          pre = await snapshotTurn(root, chatId, turnId, "pre", { largeFiles: skippedFiles, beforeUntracked: untracked });
        } while (refresh !== previous?.backgroundRefresh && this.sessionChat.get(sessionId) === chatId);
      }
      // A reset/close can retire this execution while snapshotting is still in
      // progress. Do not recreate a running turn after its timeline was cut.
      if (this.sessionChat.get(sessionId) !== chatId) {
        if (isGit) await deleteSnapshotRefs(root, chatId, [turnId]);
        return null;
      }
      if (isGit && !pre) skippedFiles.push({ path: "" });
      const beforeUntracked = savedUntracked(untracked);
      if (isGit && !attachTurnSnapshot({
        chatId, turnId, startedAt, folder: root, preSnapshot: pre, skippedFiles, beforeUntracked,
      })) return null;
      const checkpoint = {
        ...turn, root, pre, skippedFiles, beforeUntracked: beforeUntracked ?? [], isGit,
      };
      this.latestTurnCheckpoints.set(sessionId, checkpoint);
      return checkpoint;
    } catch {
      // A failed capture must still let the provider's real ending settle the row.
      return turn;
    }
  }

  /** Finalize a recorded turn: post snapshot + authored file set + duration. */
  private finishTurn(
    ctx: TurnSnapshotContext,
    status: "completed" | "failed" | "cancelled",
    stopReason: string | null,
    // The turn's token/cost usage comes from the adapter's PromptResponse;
    // persisted on the turn row so the footer's usage popover survives reloads.
    usage: TurnUsage | null = null,
    response?: Pick<PromptResponse, "effectiveModel" | "apiDurationMs">,
  ): Promise<void> {
    const finishing = this.finishTurnSnapshot(ctx, status, stopReason, usage, response);
    ctx.finishing = finishing;
    return finishing;
  }

  /** The adapter's model, else the chat's, with the chat's effort. */
  private turnRun(
    chatId: string,
    response?: Pick<PromptResponse, "effectiveModel" | "apiDurationMs">,
  ): TurnRunInfo | null {
    let chat: ReturnType<typeof getChat> = null;
    try { chat = getChat(chatId); } catch { /* the run is metadata only */ }
    return cleanTurnRun({
      model: response?.effectiveModel ?? chat?.model ?? undefined,
      effort: chat?.effort || undefined,
      apiDurationMs: response?.apiDurationMs,
    });
  }

  private async finishTurnSnapshot(
    ctx: TurnSnapshotContext,
    status: "completed" | "failed" | "cancelled",
    stopReason: string | null,
    usage: TurnUsage | null,
    response?: Pick<PromptResponse, "effectiveModel" | "apiDurationMs">,
  ): Promise<void> {
    this.sessionUpdateBatcher?.flush(ctx.sessionId);
    // A settled turn's transcript is durable before its row reports settled.
    try { flushStreamingChatMessages(ctx.chatId); } catch { /* persistence never disturbs settle */ }
    try {
      const msgs = this.sessionMessages.get(ctx.sessionId) ?? [];
      const turnMsgs = msgs.slice(ctx.startIndex);
      // Resolve tool paths against the agent cwd (ctx.folder), but express them
      // relative to the worktree root (ctx.root) so they line up with the
      // root-anchored snapshots below.
      const authored = authoredPathsFromMessages(
        turnMsgs,
        ctx.folder,
        ctx.root,
      );
      const liveBackground = !!this.sessionLoadResponses.get(ctx.sessionId)?.backgroundTasks?.tasks.length;
      const snapshotStartedAt = Date.now();
      const post = ctx.isGit
        ? await snapshotTurn(ctx.root, ctx.chatId, ctx.turnId, "post",
            { largeFiles: ctx.skippedFiles, preSnapshot: ctx.pre, beforeUntracked: ctx.beforeUntracked })
        : null;
      // What this turn's own shell tools reported committing, kept only when
      // the commit exists here, so the Review tab can name the chat behind it.
      const commitCandidates = ctx.isGit ? commitShasFromMessages(turnMsgs) : [];
      const commits = commitCandidates.length
        ? await resolveTurnCommits(ctx.root, commitCandidates)
        : [];
      let files: TurnFile[];
      const paths = new Set([...authored.map(file => file.path), ...ctx.backgroundPaths ?? []]);
      const inferPaths = ctx.observeBackgroundChanges && this.canObserveBackgroundFiles(ctx) &&
        !hasOverlappingSiblingTurn(ctx.root, ctx.chatId, ctx.startedAt, Date.now());
      if (ctx.pre && post && (inferPaths || paths.size > 0)) {
        files = (await turnFileDiffs(
          ctx.root,
          ctx.pre,
          post,
          inferPaths ? undefined : [...paths],
        )) as TurnFile[];
      } else {
        // Without BOTH snapshots, a tool event is only an intent: permission
        // may have been denied, the tool may have failed, or the edit may have
        // been a no-op. Accuracy wins over an unverifiable pill (the Changes
        // surface is Git-backed anyway), so snapshot-less turns record no files.
        files = [];
      }
      if (ctx.isGit && !post) ctx.skippedFiles.push({ path: "" });
      files = observedFiles(files, ctx.skippedFiles, paths);
      finishTurnRow(ctx.chatId, ctx.turnId, {
        skippedFiles: ctx.skippedFiles,
        endedAt: Date.now(),
        stopReason,
        status,
        postSnapshot: post,
        files,
        resettablePaths: paths,
        usage: usage ?? null,
        commits,
        run: this.turnRun(ctx.chatId, response),
      });
      if (post) ctx.backgroundSnapshotStartedAt = snapshotStartedAt;
      // Conversational, denied, failed-without-write, and net-zero turns remain
      // as lightweight timeline rows for duration/transcript reset, but their
      // whole-tree checkpoints serve no file operation. Drop those hidden refs
      // immediately so chat-only turns neither consume disk nor evict useful
      // file-changing checkpoints from the retention window — but ONLY when the
      // turn is provably a no-op (pre and post point at the same tree). Zero
      // ATTRIBUTED files with a tree that DID change means either a concurrent
      // chat's edit (harmless to keep) or an agent tool shape that escaped
      // attribution — in that case the refs are the only recovery net, so they
      // stay and the retention cap prunes them later.
      if (ctx.isGit && files.length === 0 && !liveBackground) {
        const noop =
          ctx.pre && post
            ? await treesIdentical(ctx.root, ctx.pre, post)
            : false;
        if (noop) {
          await deleteSnapshotRefs(ctx.root, ctx.chatId, [ctx.turnId]);
          clearTurnSnapshots(ctx.chatId, [ctx.turnId]);
        }
      }
      // A filesystem watcher may have refreshed Changes while this turn was
      // still running, before its authored file set had been finalized. Emit a
      // second authoritative generation only after the row is complete so the
      // turn filter/footer/count converge immediately — including when this was
      // an inactive concurrent chat whose renderer has no streaming→idle hook.
      if (files.length > 0) {
        const workspaceIds = dbChangedWorkspaceIds(
          { workspaceId: ctx.workspaceId },
          null,
        );
        this.broadcast(
          createMessage({
            type: "DB_CHANGED",
            source: "engine",
            kinds: ["workspaces"],
            ...(workspaceIds ? { workspaceIds } : {}),
          }),
        );
      }
      // Keep authored snapshots for the complete Changes history. Bound only
      // unattributed recovery checkpoints; deleting an authored checkpoint
      // would make All Turns and older range selections permanently unreadable.
      if (ctx.isGit) {
        const stale = turnsWithSnapshotsBeyond(
          ctx.chatId,
          TURN_SNAPSHOT_RETENTION,
          { preserveAuthored: true },
        );
        if (stale.length > 0) {
          await deleteSnapshotRefs(ctx.root, ctx.chatId, stale);
          clearTurnSnapshots(ctx.chatId, stale);
        }
      }
    } catch {
      // Turn recording must never disturb the live stream.
    }
  }

  private canObserveBackgroundFiles(ctx: TurnSnapshotContext): boolean {
    return ![...this.sessionChat].some(([executionId, chatId]) => {
      if (executionId === ctx.sessionId) return false;
      if (!this.activePromptContexts.has(executionId) && !this.hasBackgroundWork(executionId)) return false;
      const folder = getChatLocation(chatId)?.folder;
      if (!folder) return false;
      const relative = path.relative(ctx.root, folder);
      return relative === "" || !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
    });
  }

  private async refreshBackgroundTurn(ctx: TurnSnapshotContext): Promise<void> {
    try {
      if (!ctx.pre || this.latestTurnCheckpoints.get(ctx.sessionId) !== ctx) return;
      const turn = getTurnRow(ctx.chatId, ctx.turnId);
      if (!turn || turn.endedAt === null || turn.preSnapshot !== ctx.pre) return;
      this.sessionUpdateBatcher.flush(ctx.sessionId);
      const messages = (this.sessionMessages.get(ctx.sessionId) ?? []).slice(ctx.startIndex);
      const reset = getTurnRow(ctx.chatId, ctx.turnId, { resettableOnly: true });
      const paths = new Set([...authoredPathsFromMessages(messages, ctx.folder, ctx.root).map(file => file.path), ...ctx.backgroundPaths ?? []]);
      for (const file of turn.files) {
        paths.add(file.path);
        if (file.oldPath) paths.add(file.oldPath);
      }
      const snapshotStartedAt = Date.now();
      const authored = new Set(paths);
      const post = await snapshotTurn(ctx.root, ctx.chatId, ctx.turnId, "observed",
        { largeFiles: ctx.skippedFiles, preSnapshot: ctx.pre, beforeUntracked: ctx.beforeUntracked });
      if (!post || this.latestTurnCheckpoints.get(ctx.sessionId) !== ctx) return;
      if (ctx.observeBackgroundChanges && this.canObserveBackgroundFiles(ctx) &&
          !hasOverlappingSiblingTurn(ctx.root, ctx.chatId, ctx.backgroundSnapshotStartedAt ?? turn.endedAt, Date.now())) {
        const observed = await turnFileDiffs(ctx.root, turn.postSnapshot ?? ctx.pre, post);
        for (const file of observed) {
          paths.add(file.path);
          if (file.oldPath) paths.add(file.oldPath);
        }
      }
      const files = await turnFileDiffs(ctx.root, ctx.pre, post, [...paths]);
      const settled = getTurnRow(ctx.chatId, ctx.turnId);
      if (!reset || !settled || settled.endedAt !== turn.endedAt || this.latestTurnCheckpoints.get(ctx.sessionId) !== ctx) return;
      finishTurnRow(ctx.chatId, ctx.turnId, {
        endedAt: turn.endedAt, status: settled.status, stopReason: settled.stopReason,
        // Late captures can include edits made after this turn settled.
        postSnapshot: post, files: observedFiles(files, ctx.skippedFiles, authored), skippedFiles: ctx.skippedFiles,
        resetBaseline: reset, commits: settled.commits,
      });
      ctx.backgroundSnapshotStartedAt = snapshotStartedAt;
      const workspaceIds = dbChangedWorkspaceIds({ workspaceId: ctx.workspaceId }, null);
      this.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["workspaces"],
        ...(workspaceIds ? { workspaceIds } : {}) }));
    } catch {
      // A failed refresh retains the last confirmed comparison.
    }
  }

  // Coalesce a turn's many per-chunk persists into at most one DB_CHANGED per
  // ~250ms, carrying the affected chatIds so a client re-windows ONLY those
  // chats. Broadcast to all transports; every client subscribes, but on the
  // device that owns the live turn the re-window is a no-op (its own stream
  // already advanced the slot) — the nudge only does real work on OTHER devices.
  private readonly pendingMessageChats = new Set<string>();
  private messagesChangedTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleMessagesChanged(chatId: string): void {
    if (chatId) this.pendingMessageChats.add(chatId);
    if (this.messagesChangedTimer) return;
    this.messagesChangedTimer = setTimeout(() => {
      this.messagesChangedTimer = null;
      const chatIds = [...this.pendingMessageChats];
      this.pendingMessageChats.clear();
      if (chatIds.length === 0) return;
      this.router.broadcast(
        createMessage({
          type: "DB_CHANGED",
          source: "engine",
          kinds: ["messages"],
          chatIds,
        }),
      );
    }, 250);
    this.messagesChangedTimer.unref?.();
  }

  /** Dispatch a WORKSPACE_REQUEST (files / git read+write) to the workspace
   *  service. Writes from a remote (relay) client are gated by the
   *  remote-restriction list (authorizeRemoteWrite), not a per-op host prompt. */
  private async handleWorkspaceMessage(
    msg: Extract<EngineMessage, { type: "WORKSPACE_REQUEST" }>,
    client: TransportClient,
  ): Promise<void> {
    const { op } = msg;
    const params = msg.params ?? {};
    const hostRelay = this.isHostRelayClient(client);

    // Deny-by-default for remote clients: an op must be on the explicit allowlist
    // (an allowed remote read, a known repo write — restriction-gated below — or a
    // permitted chat/transcript metadata mutation). Any other op (incl. an
    // unknown/future one, or a read not yet opened to the web) is refused before
    // it can reach a handler. LOCAL desktop clients are never gated here — their
    // behavior is byte-identical to before.
    if (hostRelay && !this.workspace.isRemoteAllowed(op)) {
      client.send(
        createMessage({
          type: "WORKSPACE_ERROR",
          source: "engine",
          requestId: msg.id,
          op,
          code: "REMOTE_OP_NOT_ALLOWED",
          message: `Operation '${op}' is not permitted from a remote connection.`,
        }),
      );
      return;
    }

    if (this.workspace.isWriteOp(op) && hostRelay) {
      const approved = await this.authorizeRemoteWrite(op, params, client);
      if (!approved) {
        client.send(
          createMessage({
            type: "WORKSPACE_ERROR",
            source: "engine",
            requestId: msg.id,
            op,
            code: "APPROVAL_DENIED",
            message: "The host denied (or did not approve) this remote write.",
          }),
        );
        return;
      }
    }

    const finishLoopObservation = this.slowWorkspaceOperations?.beginEventLoopObservation?.();
    try {
      const takenBack = takenBackSince(op, params);
      // Files-only keeps its existing cancellation behavior. Transcript reset
      // and Undo use the exact-chat lifecycle callback after service validation.
      if (op === "turns.reset" && params.mode === "filesOnly" && typeof params.chatId === "string") {
        await this.cancelLivePromptForChat(params.chatId);
      }
      // Register checkout/ref mutations before yielding. Archive/delete drains
      // this same workspace barrier before it snapshots or removes anything;
      // the service also rejects mutations submitted after lifecycle ownership
      // begins. This closes the cross-window stage/write/rebase-vs-archive gap.
      const lifecycleMutationWorkspaceId =
        this.workspace.lifecycleMutationWorkspaceId(op, params);
      const isTranscriptWindow =
        op === "messages.window" || op === "messages.windowOlder" || op === "messages.rowPart";
      const metadata = params.localTranscript === true &&
        (op === "chats.list" || op === "chats.bulkUpsert" || op === "chats.upsert");
      const pinned = isTranscriptWindow && typeof params.localTranscript === "string";
      const writer = () => !hostRelay && client.kind === "local" && this.router.getClient(client.id) === client
        ? localWriter(this.ownerBootId, this.clientAccount.get(client.id) ?? this.ownerAccountSub,
          JSON.stringify([client.id, client.authorityEpoch, this.localCatalogBindingEpoch])) : null;
      const assertPageScope = () => {
        const live = writer();
        const scopes = live && typeof params.chatId === "string" ? localScopes(live, [params.chatId]) : [];
        if (scopes.length !== 1 || scopes[0]?.accessRevision !== params.localTranscript)
          throw new Error("Local transcript access changed.");
      };
      if (
        lifecycleMutationWorkspaceId &&
        this.globalDesignTerritoryTransitionCount > 0 &&
        !isTranscriptWindow
      ) {
        await this.waitForGlobalDesignTerritoryTransition();
      }
      // Transcript windows are reads with an optional one-time legacy-image
      // externalization. WorkspaceService deliberately skips that write while
      // process admission is closed, so the already-safe transcript itself
      // stays readable during a Design territory transition.
      const startedAt = Date.now();
      const dispatch = async () => {
        if (op === "local.chatOpened" || op === "local.limitWait") {
          if (client.kind !== "local" || hostRelay || typeof params.chatId !== "string" ||
              getChatLocation(params.chatId)?.folder !== params.folder) return null;
          const service = this.localOrchestration?.service;
          if (op === "local.chatOpened") await service?.onChatOpened(params.chatId);
          else if (typeof params.turnId === "string" && typeof params.reset === "number")
            service?.onLimitWait(params.chatId, params.turnId, params.reset);
          return null;
        }
        if (op === "acp.runtime" || op === "acp.discoverModels") {
          if (client.kind !== "local" || typeof params.agentId !== "string") throw new Error("ACP Settings require the Local desktop");
          const workspaceId = params.workspaceId;
          if (workspaceId !== undefined && typeof workspaceId !== "string") throw new Error("Invalid workspace");
          const workspace = workspaceId ? getWorkspaceById(workspaceId) : null;
          if (workspace?.placement === "cloud" || workspace?.archivedAt) throw new Error("Choose a Local workspace");
          const cwd = workspaceId ? this.workspace.resolveReadCwd(workspaceId, false) : undefined;
          const owner = acpSettingsOwner(workspace, params.owner);
          const action = op === "acp.discoverModels" ? "models" : params.action;
          if (action !== "models" && action !== "inspect" && action !== "prepare" && action !== "refresh") throw new Error("Unknown ACP runtime action");
          const result = await this.agents.acpSettingsOperation(params.agentId, action, owner, cwd, params.force === true);
          if (workspace && (getWorkspaceById(workspace.id)?.organizationId !== workspace.organizationId ||
              getWorkspaceById(workspace.id)?.placement !== workspace.placement)) throw new Error("Workspace ownership changed during discovery");
          return result;
        }
        if ((op.startsWith("messages.") || op.startsWith("chats."))) this.sessionUpdateBatcher?.flush();
        const reviewUserId = op.startsWith("codeReview.")
          ? client.accountUserId ?? this.clientAccount.get(client.id) ?? (client.kind === "local" ? this.ownerAccountSub ?? undefined : undefined)
          : undefined;
        const reviewUserName = reviewUserId && this.clientAccount.get(client.id) === reviewUserId
          ? this.clientAccountNames.get(client.id)
          : client.kind === "local" && reviewUserId === this.ownerAccountSub ? this.ownerAccountName ?? undefined : undefined;
        const previewOperation = client.kind === "local" &&
          (op === "design.preview" || op === "design.preview.cancel" || op === "design.thumbnails.render" || op === "design.recordings.render");
        const catalogAuthority = op === DESIGN_CATALOG_READ_OPERATION || previewOperation
          ? JSON.stringify([client.kind, client.accountUserId ?? this.clientAccount.get(client.id) ?? (client.kind === "local" ? this.ownerAccountSub : undefined), client.authorityEpoch, client.kind === "local" ? this.localCatalogBindingEpoch ?? 0 : undefined]) : "";
        if (pinned) assertPageScope();
        return this.workspace.handle(op,params,{hostLocalResources:client.kind==="local",remote:hostRelay,
          ...(op === "gh.prObserved" && client.kind === "local" && !hostRelay
            ? { pullRequestReadings: (refresh: boolean) => {
                if (refresh) this.pullRequests.watch.refreshRows();
                return this.pullRequests.watch.observations();
              } }
            : {}),
          ...((op === "gh.autoFix" || op === "gh.setAutoFix" || op === "gh.autoFixAgain") && client.kind === "local" && !hostRelay ? { autoFix: this.pullRequests.autoFix } : {}),
          ...(op === "gh.prOrganizations" && client.kind === "local" && !hostRelay
            ? { setPullRequestOrganizations: this.pullRequests.setOrganizations }
            : {}),
          ...(metadata ? { transcriptWriter: writer } : {}),
          ...(STOPS_AGENTS_OF_CHATS.has(op)
            ? { withConversationMutation: this.withConversationMutation.bind(this) }
            : {}),
          ...(op === DESIGN_CATALOG_READ_OPERATION || previewOperation ? { [previewOperation ? "previewAdmission" : "catalogAdmission"]: {
            connectionId: client.id,
            authority: catalogAuthority,
            authorized: () => this.router.getClient(client.id) === client && (client.kind === "local" || client.authorized?.() === true) &&
              catalogAuthority === JSON.stringify([client.kind, client.accountUserId ?? this.clientAccount.get(client.id) ?? (client.kind === "local" ? this.ownerAccountSub : undefined), client.authorityEpoch, client.kind === "local" ? this.localCatalogBindingEpoch ?? 0 : undefined]),
          } } : {}),
          ...(op.startsWith("codeReview.") ? { reviewUserId, reviewUserName } : {})});
      };
      let inspectedHunkPaths: readonly string[] = [];
      if (
        lifecycleMutationWorkspaceId &&
        op.endsWith("Hunk") &&
        typeof params.patch === "string"
      ) {
        try {
          inspectedHunkPaths = await this.workspace.inspectGitApplyPatchPaths(
            lifecycleMutationWorkspaceId,
            params.patch,
          );
        } catch {
          // The service repeats the authoritative parse and returns its precise
          // validation error. An unparseable patch cannot mutate recognition,
          // so it does not needlessly retire live processes first.
        }
      }
      const recognitionMutationTarget =
        lifecycleMutationWorkspaceId &&
        workspaceOpCanChangeDesignRecognition(op, params, inspectedHunkPaths)
          ? (() => {
              const managed = getWorkspaceById(lifecycleMutationWorkspaceId);
              if (managed) return { ...managed, managed: true as const };
              const ownerPath = this.workspace.resolveReadCwd(
                lifecycleMutationWorkspaceId,
                hostRelay,
              );
              return {
                id: lifecycleMutationWorkspaceId,
                path: ownerPath,
                repoRoot: ownerPath,
                archivedAt: null,
                managed: false as const,
              };
            })()
          : null;
      const designDirOf = (target: { path: string }) =>
        path.join(
          target.path,
          ...designDirectoryNameFor(target.path).split("/"),
        );
      const stableManagedWorkspaceCreate = (() => {
        if (
          (op !== "workspace.create" && op !== "workspace.createFromBranch") ||
          typeof params.repoRoot !== "string"
        ) {
          return false;
        }
        try {
          // createWorkspace always places the new checkout below the stable
          // managed collection. It is safe to avoid the destructive global
          // transition only when the separately reachable main checkout was
          // already part of the admitted authority map (or is itself below a
          // pre-denied collection). Require the caller's physical spelling so
          // a symlink swap cannot turn this proof into a different owner.
          const requested = path.resolve(params.repoRoot);
          const physical = fs.realpathSync(requested);
          if (physical !== requested) return false;
          return (
            isProtectedManagedWorkspacePath(physical) ||
            registeredCodeTerritorySnapshot().owners.some(
              (owner) => owner.path === physical,
            )
          );
        } catch {
          // Registry/path uncertainty keeps the old fail-closed transition.
          // WorkspaceService will surface its precise validation error.
          return false;
        }
      })();
      const managedLifecycleRegistryTarget = (() => {
        if (
          op !== "workspace.archive" &&
          op !== "workspace.delete" &&
          op !== "workspace.deleteFromRepository" &&
          op !== "workspace.deleteMissing" &&
          op !== "workspace.restore" &&
          op !== "workspace.recover"
        ) {
          return null;
        }
        // These lifecycles own the barrier that lifecycleMutationWorkspaceId
        // feeds, so it is always null for them; their exact owner is the
        // request's workspaceId. The global gate would suspend Design tools in
        // every workspace's chats. A rowless owner (the cloud primary checkout)
        // keeps the global gate.
        const workspaceId = params.workspaceId;
        if (typeof workspaceId !== "string" || !workspaceId) return null;
        try {
          return getWorkspaceById(workspaceId);
        } catch {
          return null;
        }
      })();
      let changesDesignOwnerRegistry =
        DESIGN_OWNER_REGISTRY_CHANGE_OPS.has(op) &&
        !stableManagedWorkspaceCreate &&
        !managedLifecycleRegistryTarget;
      const isProjectRegistryMutation =
        op === "project.upsert" ||
        op === "project.bulkUpsert" ||
        op === "project.remove";
      if (changesDesignOwnerRegistry && isProjectRegistryMutation) {
        // Removing an external owner only leaves already-running immutable
        // boundaries more restrictive than the next admission. There is no
        // new write capability to revoke, so cancelling live work would serve
        // no containment purpose.
        if (op === "project.remove") {
          changesDesignOwnerRegistry = false;
        } else {
          changesDesignOwnerRegistry = await (async () => {
            const identity = (candidate: string) => {
              try {
                return fs.realpathSync(candidate);
              } catch {
                return path.resolve(candidate);
              }
            };
            let known: Set<string>;
            try {
              known = new Set(listKnownRepoRoots().map(identity));
            } catch {
              // A DB failure must choose the restrictive path. The service will
              // surface its own error if the mutation cannot subsequently land.
              return true;
            }
            const requested =
              op === "project.upsert"
                ? typeof params.repoRoot === "string"
                  ? [params.repoRoot]
                  : []
                : Array.isArray(params.projects)
                  ? params.projects.flatMap((entry) => {
                      const candidate = entry as
                        | Record<string, unknown>
                        | null
                        | undefined;
                      return typeof candidate?.repoRoot === "string"
                        ? [candidate.repoRoot]
                        : [];
                    })
                  : [];
            let registeredOwners: Set<string>;
            try {
              registeredOwners = new Set(
                registeredCodeTerritorySnapshot().owners.map((owner) =>
                  identity(owner.path),
                ),
              );
            } catch {
              return true;
            }
            for (const candidate of requested) {
              const owner = identity(candidate);
              if (known.has(owner) || registeredOwners.has(owner)) continue;
              // Every current actor already has the stable managed collection
              // denied, including paths that do not exist yet.
              if (isProtectedManagedWorkspacePath(owner)) continue;
              try {
                const prospective = await previewCodeAgentTerritory({
                  cwd: owner,
                  workspaceRoot: owner,
                  repoRoot: owner,
                });
                if (prospective) return true;
              } catch {
                // Invalid/ambiguous Design evidence is an authority change until
                // proven otherwise. The service will surface its precise error.
                return true;
              }
            }
            return false;
          })();
        }
      }
      const operation = managedLifecycleRegistryTarget
        ? (async () => {
            // A repeat or follow-up lifecycle for this owner (another window,
            // archive then restore) queues behind its transition, as it did
            // behind the app-wide gate, instead of failing the owner check.
            // Lifecycles never run inside a transition, so this cannot wait on
            // itself.
            while (
              this.designTerritoryTransitions.has(
                managedLifecycleRegistryTarget.id,
              )
            ) {
              await this.designTerritoryOwnerReleased();
            }
            return this.withDesignTerritoryTransition(
              [
                {
                  workspaceId: managedLifecycleRegistryTarget.id,
                  designDirectory: designDirOf(managedLifecycleRegistryTarget),
                },
              ],
              dispatch,
            );
          })()
        : changesDesignOwnerRegistry
          ? this.withGlobalDesignTerritoryTransition(dispatch)
          : recognitionMutationTarget
            ? (() => {
                const mutation = () =>
                  withDesignWorkspaceMutation(
                    recognitionMutationTarget.path,
                    async () => {
                      try {
                        return await dispatch();
                      } finally {
                        // A failed discard/clean/editor write can still have
                        // replaced settings or an index marker. Resolve the
                        // exact post-operation tree before admission reopens.
                        // A renamed or deleted folder has no such tree until it
                        // is committed, and staging it is no failure: the next
                        // admission resolves the territory again.
                        if (!(await hasDepartedDesignDirectory(recognitionMutationTarget.path)))
                          await resolveCodeAgentTerritory({
                            cwd: recognitionMutationTarget.path,
                            workspaceRoot: recognitionMutationTarget.path,
                            repoRoot: recognitionMutationTarget.repoRoot,
                          });
                        await fenceWorkspaceDesignDirectoryIfPresent(
                          recognitionMutationTarget,
                        );
                      }
                    },
                  );
                return recognitionMutationTarget.managed
                  ? this.withDesignTerritoryTransition(
                      [
                        {
                          workspaceId: recognitionMutationTarget.id,
                          designDirectory: designDirOf(
                            recognitionMutationTarget,
                          ),
                        },
                      ],
                      mutation,
                    )
                  : this.withGlobalDesignTerritoryTransition(mutation);
              })()
            : dispatch();
      // A registry-changing lifecycle owns either the global gate or its exact
      // managed-owner gate and has already drained the relevant pre-existing
      // start snapshot. Registering that outer promise in the owner-local set
      // would make archive/delete's process reaper wait on the operation that
      // invoked it. Other mutations remain tracked so a later lifecycle can
      // drain them normally.
      const result =
        lifecycleMutationWorkspaceId &&
        !changesDesignOwnerRegistry &&
        !managedLifecycleRegistryTarget
          ? await this.trackWorkspaceProcessStart(
              lifecycleMutationWorkspaceId,
              operation,
            )
          : await operation;
      const changed = dbChangedKinds(op, result);
      const workspaceIds = changed && changed.includes("codeReview") && typeof params.workspaceId === "string"
        ? [params.workspaceId]
        : changed?.includes("workspaces")
        ? dbChangedWorkspaceIds(params, result)
        : undefined;
      if (changed?.includes("workspaces")) {
        invalidateWorkspaceChangeProbes(workspaceIds);
      }
      let reply = result;
      if (pinned) {
        assertPageScope();
        reply = { ...result as object, localTranscript: params.localTranscript };
      } else if (metadata) {
        const live = writer();
        if (live) {
          const rows = op === "chats.bulkUpsert" && Array.isArray(params.chats) ? params.chats : [params.chat];
          const ids = op === "chats.list" ? undefined : rows.flatMap(row =>
            row && typeof row === "object" && "id" in row && typeof row.id === "string" ? [row.id] : []);
          reply = { ...result as object, localTranscripts: localScopes(live, ids) };
        }
      }
      const elapsedMs = Date.now() - startedAt;
      this.slowWorkspaceOperations.observe(op, elapsedMs, finishLoopObservation?.());
      // A resend can be queued as soon as the edit resolves. Retire the renderer's
      // previous route first so the reset notice cannot cancel that new send.
      const editing = op === "turns.reset" && params.edit === true;
      const respond = () => client.send(
        createMessage({
          type: "WORKSPACE_RESPONSE",
          source: "engine",
          requestId: msg.id,
          op,
          result: reply,
        }),
      );
      const created = op === "workspace.create" ? result as CreatedWorkspace | null : null;
      const setupSettled = created?.setupCommand && created.automation !== "off"
        ? this.workspace.holdSetup(created.workspaceId, { command: created.setupCommand }) : undefined;
      if (!editing) respond();
      // Kick off BACKGROUND setup for a freshly-created workspace: the
      // worktree already exists (create returned), so a slow `pnpm install` runs
      // in a PTY surfaced by the Setup tab — never on the create RPC. Local and
      // cloud use the same repo-code-task boundary; client placement does not
      // change the repository automation contract.
      if (op === "workspace.create") {
        if (created && created.automation !== "off") {
          // Gate on any pending LATE SEED PASS first (a seed scan cut short at
          // create time completes in the background — see worktree.ts). The
          // setup command and run-on-create actions may read seeded files
          // (.env, .npmrc, …), so they must observe the COMPLETE set. Resolves
          // immediately in the normal case (no pending pass); never rejects.
          void whenSeedingSettled(created.workspaceId)
            .then(() => this.fetchCreatedWorkspaceSubmodules(created.workspaceId))
            .then(() => {
              if (!this.workspaceAllowsProcessStart(created.workspaceId) ||
                  this.workspace.wasRestoredSinceCreation(created.workspaceId)) {
                return;
              }
              if (created.setupCommand) {
                return this.trackRepositoryCodeAuthorityStart(
                  created.workspaceId,
                  this.setup.start({
                    workspaceId: created.workspaceId,
                    command: created.setupCommand,
                    // run-on-create actions start once the install PASSES — a
                    // dev server before node_modules exists would just crash.
                    onPassed: () => {
                      if (!this.workspace.wasRestoredSinceCreation(created.workspaceId))
                        this.startRunOnCreateActions(created.workspaceId, true);
                    },
                  }),
                );
              }
              // No setup to wait on — start run-on-create actions right away.
              this.startRunOnCreateActions(created.workspaceId);
            })
            .catch((err) =>
              console.error(
                `[setup] failed to start for ${created.workspaceId}:`,
                err,
              ),
            ).finally(setupSettled);
        }
      }
      // Cross-device live sync: tell the other clients a list changed
      // so they refetch. The originator already has the change locally — except
      // for the ops dbChangedIncludesOriginator names, which broadcast to
      // EVERYONE (a refetch is idempotent + cheap on the happy path). See that
      // predicate for why each family is there.
      if (changed) {
        const deleted = op === "codeReview.deleteComment" ? result as CodeReviewDeleteCommentResult : undefined;
        const dbChangedMsg = createMessage({
          type: "DB_CHANGED",
          source: "engine",
          kinds: changed,
          ...(workspaceIds ? { workspaceIds } : {}),
          ...(deleted ? {
            reviewDeletion: {
              threadId: deleted.threadId,
              commentId: deleted.commentId,
            },
          } : {}),
        });
        if (dbChangedIncludesOriginator(op, result)) {
          this.router.broadcast(dbChangedMsg);
        } else {
          this.router.broadcastExcept(client.id, dbChangedMsg);
        }
      }
      // A transcript mutation (click-to-edit truncate/clear, or a turn
      // reset/undo) leaves no live stream for other devices — nudge them to
      // re-window the affected chat so it reflects everywhere. Context resets
      // also invalidate the originator's provider route. The
      // ["workspaces"] kind above only refreshes git/changes state; a chat
      // re-window needs ["messages"] + chatIds (sessions-provider's DB_CHANGED
      // handler returns early otherwise), so turns.reset/undoReset must emit
      // this too — they truncate / re-insert chat_messages via direct calls,
      // not the messages.* ops.
      let transcriptChat = "";
      if (
        op === "messages.clear" ||
        op === "messages.truncateFrom" ||
        op === "turns.reset"
      ) {
        transcriptChat = typeof params.chatId === "string" ? params.chatId : "";
      } else if (op === "turns.undoReset") {
        // undoReset's params carry only resetId; the handler returns the chatId
        // (and only re-inserts the transcript when it wasn't continued past the
        // reset — no re-window needed when it didn't).
        const r = result as {
          chatId?: unknown;
          transcriptRestored?: unknown;
        } | null;
        if (r && typeof r.chatId === "string" && r.transcriptRestored) {
          transcriptChat = r.chatId;
        }
      }
      if (takenBack !== null) this.localOrchestration?.service.onTakenBack(params.chatId as string, takenBack);
      if (transcriptChat) {
        const contextReset = (op === "turns.reset" && params.mode !== "filesOnly") || op === "turns.undoReset";
        const notification = createMessage({
            type: "DB_CHANGED",
            source: "engine",
            kinds: contextReset ? ["messages", "chats", "conversationContext",
              ...(editing || op === "turns.undoReset" && String(params.resetId).startsWith("edit:") ? ["edit"] : [])] : ["messages"],
            ...(op === "turns.undoReset" && { undoneEditId: (result as { undoneEditId?: string }).undoneEditId }),
            chatIds: [transcriptChat],
          });
        // Every surface, including the caller, must discard its live route and
        // reread the authoritative transcript after reset or transcript Undo.
        if (contextReset) this.router.broadcast(notification);
        else this.router.broadcastExcept(client.id, notification);
      }
      if (editing) respond();
    } catch (err) {
      const code = isGitError(err) || err instanceof CodeReviewError ? err.code : "WORKSPACE_OP_FAILED";
      const archive = (op === "workspace.archive" || (op === "workspace.get" && params.archiveCheck === true)) && isGitError(err) ? err.context : undefined;
      const unpushedHead = archive?.unpushedHead;
      const unsavedSubmodules = archive?.unsavedSubmodules;
      const archiveLoss = archive ? ArchiveLossSchema.safeParse(archive.archiveLoss).data : undefined;
      const githubHttpsOffer = isGitError(err) ? err.context?.githubHttpsOffer : undefined;
      client.send(
        createMessage({
          type: "WORKSPACE_ERROR",
          source: "engine",
          requestId: msg.id,
          op,
          code,
          message: err instanceof Error ? err.message : String(err),
          remediation: isGitError(err) ? err.remediation : undefined,
          ...(archive?.archiveInUse === true ? { context: { archiveInUse: true as const } } :
            typeof unpushedHead === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(unpushedHead)
              ? { context: { unpushedHead } }
              : Array.isArray(unsavedSubmodules) && unsavedSubmodules.every(name => typeof name === "string")
              ? { context: { unsavedSubmodules: unsavedSubmodules as string[], ...(archiveLoss ? { archiveLoss } : {}) } }
              : typeof githubHttpsOffer === "string" && /^[0-9a-f-]{36}$/.test(githubHttpsOffer)
                ? { context: { githubHttpsOffer } } : {}),
        }),
      );
      // Mutation failures are operationally important even when they are an
      // expected/user-correctable Git outcome (and therefore intentionally
      // excluded from error tracking). Keep a privacy-scrubbed breadcrumb in
      // main.log so a failed target change, rebase, stage, or GitHub action is
      // diagnosable from a support bundle instead of existing only as a toast.
      // `isWriteOp` is the REMOTE-security allowlist, so it misses the
      // local-only checkout mutations (working directories, and any future
      // sibling) — exactly the ops whose failure most needs a breadcrumb.
      // Widen to "anything that can rewrite a managed checkout", which is what
      // the sentence above actually means by "mutation".
      if (
        this.workspace.isWriteOp(op) ||
        this.workspace.lifecycleMutationWorkspaceId(op, params) !== null
      ) {
        const scrubbed = scrubError(err);
        console.error(
          `[workspace] ${op} failed (${code}): ${scrubbed.message}`,
        );
      }
      // Forward to error tracking (gap A) — scrubbed metadata; skips expected
      // git control-flow codes. Covers every git/file/workspace op, all surfaces.
      this.reportEngineError(client, `workspace:${op}`, err);
    } finally {
      finishLoopObservation?.();
    }
  }

  /** Authorize a remote client's WRITE / terminal op. Remote writes/terminal
   *  actions run without a per-op desktop prompt for shared workspaces. There is
   *  intentionally no per-op
   *  host-approval prompt (the old ApprovalBroker / WORKSPACE_APPROVAL_REQUEST
   *  had no desktop UI consumer, so it always timed out and silently broke remote
   *  writes; it has been removed). The single gate is the per-workspace
   *  remote-restriction list: an op targeting a RESTRICTED workspace is refused —
   *  those are hidden from the remote list and must stay non-operable.
   *  `params.workspaceId` is the opaque id the remote client carries; pty.create
   *  passes the same id here too. Returns true ⇒ the op may proceed. */
  private async authorizeRemoteWrite(
    op: string,
    params: Record<string, unknown>,
    from: TransportClient,
  ): Promise<boolean> {
    void op;
    void from;
    const targetWs =
      typeof params.workspaceId === "string" ? params.workspaceId : undefined;
    return !(targetWs && listRemoteRestrictedWorkspaceIds().has(targetWs));
  }

  /** Whether a remote client may NOT act on / receive a given session.
   *  MULTIPLAYER (remote == local): every connected client can watch shared
   *  sessions. The agent backend's per-turn "already running" check is the
   *  concurrency guard.
   *
   *  The ONE exception is the per-workspace restriction list: a session running
   *  in a remote-restricted workspace must be invisible and non-operable to
   *  remote clients. */
  private sessionRestrictedFromRemote(sessionId: string): boolean {
    const wsId = this.sessionWorkspace.get(sessionId);
    return !!(wsId && listRemoteRestrictedWorkspaceIds().has(wsId));
  }

  /** Authorize a route-less conversation lifecycle request. The cached
   * workspace id is normally present; deriving from the folder covers a row
   * written just before the cache backfill. A live mapping remains a second
   * source for legacy rows with no durable workspace cache. */
  private conversationRestrictedFromRemote(chatId: string): boolean {
    const liveExecutionId = this.conversationExecution.get(chatId);
    if (liveExecutionId && this.sessionRestrictedFromRemote(liveExecutionId)) {
      return true;
    }
    const location = getChatLocation(chatId);
    const workspaceId =
      location?.workspaceId ??
      this.workspace.workspaceIdForCwd(location?.folder ?? undefined);
    return !!(
      workspaceId && listRemoteRestrictedWorkspaceIds().has(workspaceId)
    );
  }

  /** The Local managed workspace and active Design directory an agent
   * execution writes into, or null. Cloud workers never ask. */
  private designAgentTarget(executionId: string): DesignAgentTarget | null {
    const chatId = this.sessionChat.get(executionId);
    if (!chatId) return null;
    let cwd: string | undefined;
    try {
      cwd = getChat(chatId)?.folder;
    } catch {
      return null;
    }
    if (!cwd) return null;
    const workspaceId = this.workspace.workspaceIdForCwd(cwd);
    if (!workspaceId || workspaceId === LOCAL_MAIN_WORKSPACE_ID) return null;
    let workspace: ReturnType<typeof getWorkspaceById>;
    try {
      workspace = getWorkspaceById(workspaceId);
    } catch {
      return null;
    }
    if (!workspace || workspace.archivedAt != null) return null;
    const directory = activeDesignDirectoryNameFor(workspace.path);
    if (!directory) return null;
    return { workspaceId, workspacePath: workspace.path, cwd, directory, chatId };
  }

  private createDesignAgentActivity(): DesignAgentActivity {
    return new DesignAgentActivity({
      target: (executionId) => this.designAgentTarget(executionId),
      compose: (target, file, html) =>
        withDesignDirectoryNameLease(target.workspacePath, target.directory, () =>
          composeDesignAgentDraftPreview(target.workspacePath, file, html),
        ),
      composeStylesheet: (target, file, css) =>
        withDesignDirectoryNameLease(target.workspacePath, target.directory, () =>
          composeDesignAgentStylesheetPreview(target.workspacePath, file, css),
        ),
      readSource: (target, file) =>
        withDesignDirectoryNameLease(target.workspacePath, target.directory, () =>
          readDesignAgentDraftBase(target.workspacePath, file),
        ),
      // Drafts carry authored content: only the trusted local desktop gets them.
      publish: (workspaceId, draft) =>
        this.router.broadcastLocal(
          createMessage({ type: "DESIGN_AGENT_DRAFT", source: "engine", workspaceId, draft }),
        ),
      // The same Design-only revalidation a rebuilt style output uses, ahead
      // of the worktree watcher (a 1.5 s stat poll in packaged builds).
      saved: (target) => {
        this.refreshDesignCanvas(target.workspacePath, target.workspaceId);
        // That refresh covers these files: the poller must not repeat it.
        void this.designChangePoller?.absorb(target.workspacePath);
      },
      // A shell command or script may have written Design files itself.
      toolSettled: (target) => void this.designChangePoller?.check(target.workspacePath),
    });
  }

  private createDesignChangePoller(): DesignChangePoller {
    return new DesignChangePoller({
      presentRoots: presentDesignStyleBuildRoots,
      directory: (root) => designSnapshotDirectory(root) ?? activeDesignDirectoryNameFor(root) ?? null,
      changed: (root) => this.refreshDesignCanvas(root, getWorkspaceByPath(root)?.id),
    });
  }

  /** Re-read one checkout's Design canvas now: the Design-only revalidation
   * a rebuilt style output uses, ahead of the worktree watcher. A checkout
   * without a workspace row (the main checkout) refreshes every canvas. */
  private refreshDesignCanvas(workspacePath: string, workspaceId: string | undefined): void {
    fenceDesignSnapshotReads(workspacePath);
    this.broadcast(
      createMessage({
        type: "DB_CHANGED",
        source: "engine",
        kinds: ["designStyles"],
        ...(workspaceId ? { workspaceIds: [workspaceId] } : {}),
      }),
    );
  }

  /** Publish prompt lifecycle independently of the request/response socket.
   * The current owner may be a renderer that adopted the session after the
   * prompt began, which is precisely why the original RPC response is not
   * sufficient. */
  private emitTurnState(
    prompt: ActivePromptContext,
    state: "running" | "completed" | "failed" | "cancelled",
    stopReason: StopReason | null = null,
  ): void {
    this.sessionUpdateBatcher?.flush(prompt.sessionId);
    if (state !== "running") this.designAgentActivity?.endExecution(prompt.sessionId);
    // Agents also change what no watcher reports (installed packages, ignored folders).
    if (state !== "running") void this.designFrameChanges?.verifyAll();
    const message = this.turnStateMessage(prompt, state, stopReason);
    this.routeSessionScoped(prompt.sessionId, message);
    const { update } = message.notification;
    if (update.sessionUpdate === "turn_state" && (state === "completed" || state === "failed")) {
      const failed = state === "failed" || isFailedTurnStop(stopReason);
      localAgentNotice(prompt, failed ? "failed" : "finished", this.publishAgentNotice, update);
    }
    this.localTurnState(prompt, state);
    if (state === "running" || !this.pullRequests) return;
    if (prompt.chatId) this.pullRequests.autoFix.turnEnded({ chatId: prompt.chatId, turnId: prompt.turnId, failureKind: prompt.failureKind ?? null });
    const workspaceId = this.sessionWorkspace.get(prompt.sessionId);
    if (workspaceId) this.pullRequests.watch.turnEnded(workspaceId);
  }

  private turnStateMessage(prompt: ActivePromptContext, state: "running" | "completed" | "failed" | "cancelled", stopReason: StopReason | null = null) {
    return createMessage({
      type: "AGENT_SESSION_UPDATE",
      source: "engine",
      agentId: prompt.agentId,
      executionId: prompt.sessionId,
      ...(prompt.chatId ? { chatId: prompt.chatId } : {}),
      notification: {
        executionId: prompt.sessionId,
        sessionId: prompt.sessionId,
        update: {
          sessionUpdate: "turn_state",
          ...((state === "completed" || state === "failed") && prompt.chatId
            ? this.localOrchestration?.service.localAlertHints(prompt.chatId, "done", prompt.turnId) : {}),
          turnId: prompt.turnId,
          state,
          startedAt: prompt.startedAt,
          ...(stopReason ? { stopReason } : {}),
        },
      },
    });
  }

  // ── Zeros Local CLI (local-orchestration/) ────────────────

  /** The service, its loopback endpoint and per-execution admission, over
   * ports that reuse this engine's own handlers (engine-ports.ts). */
  /** GetTerminalOutput and GetWorkspaceDiff for Local chats, scoped to the
   * same workspace owner as their review tools. */
  private createWorkspaceReadToolAdmissions(): WorkspaceReadToolAdmissions {
    return new WorkspaceReadToolAdmissions({
      scope: (input) => this.workspace.codeReviewAgentScope(input),
      terminalOutput: (scope, request) => {
        const owners = new Set([scope.workspaceId, this.workspace.workspaceIdForCwd(scope.workspacePath)]);
        owners.delete(null);
        return readLocalTerminalOutput({
          terminals: () => this.terminals.sessionIds().flatMap((sessionId) => {
            const terminal = this.terminals.get(sessionId);
            return terminal?.workspaceId != null && owners.has(terminal.workspaceId) ? [terminal] : [];
          }),
          outputAt: (sessionId) => this.pty.outputAt(sessionId),
          outputLines: (sessionId, maxLines, maxBytes) => this.pty.outputLines(sessionId, maxLines, maxBytes),
          runLog: (sessionId) => ({ ...this.runs.log(sessionId), endedAt: this.runs.endedAt(sessionId) }),
          setupLog: () => {
            for (const owner of owners) {
              const info = this.setup.info(owner as string);
              if (owner) {
                const status = this.setup.agentSetup(owner, this.workspace.pendingSetup.get(owner));
                const state = status?.state ?? info.state;
                if (state) return { ...info, setup: { state, exitCode: status?.exitCode } };
              }
              if (info.log) return info;
            }
            return null;
          },
        }, request);
      },
      diff: (scope, request) => agentDiff(scope.workspaceId, request),
    });
  }

  private createLocalOrchestration(): NonNullable<ZerosEngine["localOrchestration"]> {
    const ports = createLocalEnginePorts({
      elsewhere: { ...this.handoverLine, confirm: async (chatId, question, signal) => {
        const execution = this.localExecutionForChat(chatId);
        return execution ? this.agents.confirmHandover(execution, handoverQuestion(question, id => this.localAgentNames().get(id) ?? LOCAL_AGENT_NAMES[id] ?? id, catalogModelName), signal ?? new AbortController().signal) : null;
      } },
      askToGoOn: async (chatId, title, signal) => {
        const execution = this.localExecutionForChat(chatId), yes = execution ? await this.agents.confirmGoOn(execution, title, signal) : null;
        return yes === null ? null : yes ? "yes" : "no";
      },
      linkScheme: () => schemeForChannel(channel()),
      featureOpen: () => agentControlFeatureAvailable("localOrchestration"),
      executionForChat: (chatId) => this.localExecutionForChat(chatId),
      activePrompt: (executionId) => {
        const prompt = this.activePromptContexts.get(executionId);
        if (!prompt) return null;
        return {
          turnId: prompt.turnId,
          startedAt: prompt.startedAt,
          cancelled: prompt.cancelledByUser === true,
          ended: this.terminalPromptContexts.has(prompt) || !this.activePromptIsLive(prompt),
        };
      },
      session: (executionId) => this.sessionLoadResponses.get(executionId),
      chatForExecution: (executionId) => this.sessionChat.get(executionId) ?? null,
      activeChatIds: () => Array.from(this.activePromptContexts.values()).flatMap(prompt => prompt.chatId ? [prompt.chatId] : []),
      ownerStopped: chatId => { this.localOrchestration?.service.onHumanStop(chatId); this.pullRequests?.autoFix.stopped(chatId); },
      pendingPermissions: () => this.pendingPermissionRequests.entries(),
      pendingQuestions: () => this.pendingQuestionRequests.entries(),
      // Same bookkeeping as AGENT_PERMISSION_RESPONSE / AGENT_QUESTION_RESPONSE
      // from the desktop; the settle callbacks tell every renderer.
      answerPermission: (permissionId, executionId, response, answeredBy) => {
        const pending = this.pendingPermissionRequests.get(permissionId);
        if (!pending || pending.request.sessionId !== executionId) return false;
        this.permissionOwner.delete(permissionId);
        this.pendingPermissionRequests.delete(permissionId);
        if (answeredBy) this.localCardAnswerers.set(permissionId, answeredBy);
        const handled = this.agents.answerPermission(permissionId, response);
        if (handled) this.answeredLocalPlanRequests.add(pending.request);
        if (!handled) this.localCardAnswerers.delete(permissionId);
        return handled;
      },
      answerQuestion: (questionId, executionId, response, answeredBy, nativeRequestId) => {
        const pending = this.pendingQuestionRequests.get(questionId);
        if (!pending || pending.request.sessionId !== executionId) return false;
        this.questionOwner.delete(questionId);
        this.pendingQuestionRequests.delete(questionId);
        if (answeredBy) this.localCardAnswerers.set(questionId, answeredBy);
        const handled = this.agents.answerQuestion(questionId, response, nativeRequestId);
        if (!handled) this.localCardAnswerers.delete(questionId);
        return handled;
      },
      initializeSnapshot: (agentId) => this.agents.agentInitializeSnapshot(agentId),
      currentInitialize: (agentId) => this.agents.currentAgentInitialize(agentId),
      programVersion: (agentId) => this.agents.agentProgramVersion(agentId),
      warmInitialize: (agentId) => {
        void this.agents.initializeAgent(agentId).catch(() => {});
      },
      agentDisplayName: (agentId) =>
        this.localAgentNames().get(agentId) ?? LOCAL_AGENT_NAMES[agentId] ?? null,
      dispatchAgent: (message, client) => this.handleAgentMessage(message, client),
      dispatchWorkspace: (message, client) => this.handleWorkspaceMessage(message, client),
      chatsChanged: () =>
        this.router.broadcast(
          createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["chats"] }),
        ),
      markOrchestrationWorkspace: (workspaceId, created) => {
        if (created) this.localOrchestrationWorkspaces.add(workspaceId);
        else this.localOrchestrationWorkspaces.delete(workspaceId);
      },
      stagePresentation: (messageId, presentation) => {
        this.localPresentations.delete(messageId);
        this.localPresentations.set(messageId, presentation);
        while (this.localPresentations.size > 256) this.localPresentations.delete(this.localPresentations.keys().next().value!);
      },
      agentAccountConnected: (agentId) => this.agents.selectedAccountConnected(agentId),
      removeChat: (chatId) => {
        // Only a tab whose agent never ran: no turn, snapshot or tool lease.
        try {
          deleteChatRowsFor(chatId);
        } finally {
          this.router.broadcast(createMessage({ type: "DB_CHANGED", source: "engine", kinds: ["chats"] }));
        }
      },
    });
    const registry = new LocalCapabilityRegistry();
    const service = new LocalOrchestrationService(ports, {
      skillFile: () => deliveredLocalCliSkillFile(),
      isKnownAgent: (agentId) =>
        agentId in LOCAL_AGENT_NAMES || this.localAgentNames().has(agentId),
    });
    const server = new LocalOrchestrationServer(
      registry,
      (scope, body, signal) => {
        this.sessionUpdateBatcher.flush();
        return service.call(scope, body, signal);
      },
      () => ports.engineId(),
    );
    // A sandboxed shell cannot open the endpoint; it reaches the same
    // service through its execution's private drop folder.
    const dropbox = new LocalDropbox(
      registry,
      (scope, body, signal) => service.call(scope, body, signal),
      () => ports.engineId(),
    );
    const admissions = new LocalOrchestrationAdmissions({
      ports,
      service,
      registry,
      server,
      dropbox,
      binDir: () => this.localCliBinDir,
      skillFile: () => deliveredLocalCliSkillFile(),
    });
    return { ports, registry, service, server, dropbox, admissions };
  }

  /** The chat's live execution, repairing a missing reverse index the same way
   * AGENT_LOAD_SESSION does. */
  private localExecutionForChat(chatId: string): { executionId: string; agentId: string } | null {
    let executionId = this.conversationExecution.get(chatId);
    if (!executionId) {
      for (const [candidate, boundChatId] of this.sessionChat) {
        if (boundChatId === chatId && this.sessionAgent.has(candidate)) {
          executionId = candidate;
          break;
        }
      }
    }
    const agentId = executionId ? this.sessionAgent.get(executionId) : undefined;
    return executionId && agentId ? { executionId, agentId } : null;
  }

  /** Registry names (refreshed in the background at most once a minute). */
  private localAgentNames(): Map<string, string> {
    const now = Date.now();
    if (!this.localAgentRegistry || now - this.localAgentRegistry.at > 60_000) {
      const current = this.localAgentRegistry ?? { at: now, agents: new Map<string, string>() };
      current.at = now;
      this.localAgentRegistry = current;
      void this.agents
        .listAgents()
        .then((agents) => {
          current.agents = new Map(agents.map((agent) => [agent.id, agent.name] as const));
        })
        .catch(() => {});
    }
    return this.localAgentRegistry.agents;
  }

  private localUserMessagePersisted(
    executionId: string,
    messageId: string,
    prompt: ContentBlock[],
    client: TransportClient,
    bubble?: AgentPromptBubble,
  ): void {
    const local = this.localOrchestration;
    const chatId = this.sessionChat.get(executionId);
    if (!local || !chatId) return;
    const owner = localOwnerClaim(client);
    if (!isLocalOrchestrationReceiver(client)) local.ports.ownerQueue?.(chatId, "send");
    local.service.onUserMessagePersisted({
      chatId,
      messageId,
      // Replay and attachment expansion are provider context, not a share
      // written by the human. Match the displayed message we just persisted.
      text: bubble?.displayText ?? prompt.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
      human: !isLocalOrchestrationReceiver(client) || !!owner,
      allowsLink: owner ? owner.claim.allowsLink ?? (() => false) : undefined,
    });
  }

  private localHumanStop(executionId: string): void {
    const chatId = this.sessionChat.get(executionId);
    if (chatId) this.localStopChat(chatId);
  }

  private localStopChat(chatId: string) {
    this.localOrchestration?.ports.ownerQueue?.(chatId, "stop");
    this.localOrchestration?.service.onHumanStop(chatId);
    this.pullRequests?.autoFix.stopped(chatId);
  }

  /** The settle event's answerer when a Local CLI agent answered the card. */
  private localAnsweredBy(cardId: string): { answeredBy?: CardAnsweredBy } {
    const answeredBy = this.localCardAnswerers.get(cardId);
    this.localCardAnswerers.delete(cardId);
    return answeredBy ? { answeredBy } : {};
  }

  private localChatChanged(executionId: string): void {
    this.localOrchestration?.ports.ownerActivity?.();
    const chatId = this.sessionChat.get(executionId);
    if (chatId) this.localOrchestration?.service.onChatChanged(chatId);
  }

  private readonly publishAgentNotice = (notice: LocalAgentNotice) => {
    this.publishPrivateHostControl(`${JSON.stringify(notice)}\n`);
  };

  private localCardOpened(card: {
    id: string;
    type: "permission" | "question";
    agentId: string;
    executionId: string;
    permission?: RequestPermissionRequest;
    question?: QuestionRequest;
  }): void {
    const prompt = this.activePromptContexts.get(card.executionId);
    if (card.type === "permission") localAgentNotice(prompt, "approval", this.publishAgentNotice);
    else if (card.question?.blocking) {
      const pending = this.pendingQuestionRequests.get(card.id);
      localAgentNotice(prompt, "answer", this.publishAgentNotice, {
        localAlertAt: card.question.localAlertAt,
        stillOpen: () => !!pending && this.pendingQuestionRequests.get(card.id) === pending &&
          this.activePromptContexts.get(card.executionId) === prompt,
      });
    }
    const local = this.localOrchestration;
    if (!local) return;
    local.ports.ownerActivity?.();
    local.service.onCardOpened({ ...card, chatId: this.sessionChat.get(card.executionId) ?? null });
  }

  private localTurnState(
    prompt: ActivePromptContext,
    state: "running" | "completed" | "failed" | "cancelled",
  ): void {
    if (state === "running") this.terminalPromptContexts.delete(prompt);
    else {
      this.terminalPromptContexts.add(prompt);
      const settle = prompt.ownerSettled;
      if (settle) {
        delete prompt.ownerSettled;
        setImmediate(() => {
          try { settle(state); } catch { /* A stopped host reconciles the durable turn on restart. */ }
        });
      }
    }
    const local = this.localOrchestration;
    const chatId = prompt.chatId;
    if (!local || !chatId) return;
    local.ports.ownerActivity?.();
    if (state === "running") {
      local.service.onChatChanged(chatId);
      return;
    }
    local.ports.ownerQueue?.(chatId, "end");
    // After the prompt handler has released the turn, so a note for a
    // follower that just went idle can start its next turn.
    setImmediate(() =>
      local.service.onTurnTerminal({ chatId, turnId: prompt.turnId, status: state, ...(state === "failed" && { failure: prompt.workerFailure }) }),
    );
  }

  /** Re-send unresolved permission/question gates after renderer replacement.
   * The adapter-side promises never went away, so hiding these cards would
   * strand an otherwise healthy turn behind an invisible interaction. */
  private replayPendingAgentInteractions(
    sessionId: string,
    client: TransportClient,
  ): void {
    for (const [permissionId, pending] of this.pendingPermissionRequests) {
      if (pending.request.sessionId !== sessionId) continue;
      this.permissionOwner.set(permissionId, client.id);
      client.send(
        createMessage({
          type: "AGENT_PERMISSION_REQUEST",
          source: "engine",
          agentId: pending.agentId,
          permissionId,
          request: pending.request as never,
        }),
      );
    }
    for (const [questionId, pending] of this.pendingQuestionRequests) {
      if (pending.request.sessionId !== sessionId) continue;
      this.questionOwner.set(questionId, client.id);
      client.send(
        createMessage({
          type: "AGENT_QUESTION_REQUEST",
          source: "engine",
          agentId: pending.agentId,
          questionId,
          request: pending.request as never,
        }),
      );
    }
  }

  /** Record a sign of life for a session's in-flight prompt. Feeds only the
   *  staleness bound — cheap enough to call from every adapter push. */
  private touchActivePrompt(sessionId: string): void {
    const prompt = this.activePromptContexts.get(sessionId);
    if (prompt) prompt.lastActivityAt = Date.now();
  }

  /** Whether an accepted prompt still looks like the session's live turn: recent
   *  adapter activity, OR an unanswered permission/question gate — a gate can
   *  legitimately sit idle for hours while the user is away, and its resolver is
   *  proof the turn is alive. A turn whose ending the engine has already
   *  published is never live, however fresh its last chunk was. */
  private activePromptIsLive(prompt: ActivePromptContext): boolean {
    if (prompt.terminalPublished) return false;
    this.discountSleep();
    if (Date.now() - prompt.lastActivityAt < PROMPT_STALE_AFTER_MS) return true;
    return this.hasPendingAgentInteraction(prompt.sessionId);
  }

  /** Record a cancel for a session, on the SESSION and on the accepted turn.
   *
   *  The turn-scoped half is what makes a Stop unconditional: AGENT_PROMPT
   *  clears the session-wide intent before dispatching (it cannot tell a stale
   *  intent from one meant for the turn it is about to run), so a Stop clicked
   *  during the pre-dispatch window used to be lost by the engine AND by the
   *  adapter, which clears its own cancel flag as it enters prompt(). Also arms
   *  the settle deadline so the turn cannot stay "live" if the adapter never
   *  comes back. */
  private markCancelIntent(sessionId: string): void {
    this.sessionUpdateBatcher?.flush(sessionId);
    this.cancelRequested.add(sessionId);
    const prompt = this.activePromptContexts.get(sessionId);
    if (!prompt) return;
    prompt.cancelledByUser = true;
    this.armCancelSettleDeadline(prompt);
  }

  /** Publish a cancelled turn ourselves if the adapter hasn't settled within
   *  CANCEL_SETTLE_DEADLINE_MS. Bookkeeping only — the adapter's cancel was
   *  already dispatched; this is what keeps a reload from re-adopting a turn the
   *  user stopped. */
  private armCancelSettleDeadline(prompt: ActivePromptContext): void {
    if (prompt.cancelSettleTimer || prompt.adapterSettled) return;
    const timer = setTimeout(() => {
      prompt.cancelSettleTimer = undefined;
      void this.settleCancelledPrompt(prompt, CANCEL_SETTLE_DEADLINE_MS).catch(
        (error: unknown) => {
          console.warn(
            `[engine] cancelled prompt settlement failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
    }, CANCEL_SETTLE_DEADLINE_MS);
    // Never hold the engine's event loop open for a stop deadline.
    timer.unref?.();
    prompt.cancelSettleTimer = timer;
  }

  /** Make the stopped outcome authoritative while retaining ownership of a
   * wedged adapter promise. Used by both the general Stop watchdog and the
   * shorter explicit-lifecycle boundary. */
  private async settleCancelledPrompt(
    prompt: ActivePromptContext,
    acknowledgementWindowMs: number,
    opts: { warnIfUnacknowledged?: boolean } = {},
  ): Promise<void> {
    if (prompt.adapterSettled || prompt.terminalPublished) return;
    // A later prompt already owns this session (only reachable after a stale
    // release), so this record no longer speaks for it.
    if (this.activePromptContexts.get(prompt.sessionId) !== prompt) return;
    this.disarmCancelSettleDeadline(prompt);
    prompt.terminalPublished = true;
    if (opts.warnIfUnacknowledged !== false) {
      console.warn(
        `[agents] cancel not acknowledged within ` +
          `${Math.round(acknowledgementWindowMs / 1000)}s for session ` +
          `${prompt.sessionId.slice(0, 8)}…: settling the turn as cancelled`,
      );
    }
    // finishTurn is self-contained (it never throws) and owns the durable
    // half: the row this chat's footer reads as STOPPED BY USER after a reload.
    // Matched by REFERENCE, not by turn id — the record's id and beginTurn's are
    // derived separately and disagree whenever the client omitted
    // userMessageId, so an id comparison here skipped the write for exactly the
    // turns it was meant to close.
    const turnCtx = this.activeTurnSnapshots.get(prompt.sessionId);
    if (turnCtx && turnCtx === prompt.turnSnapshot) {
      this.activeTurnSnapshots.delete(prompt.sessionId);
      // Claim the durable half only now that we are performing it. A turn still
      // being PREPARED has no row here yet; leaving this false is what lets the
      // prompt handler finalize that row instead of skipping it forever.
      prompt.turnRowSettled = true;
      await this.finishTurn(turnCtx, "cancelled", "cancelled");
    }
    this.emitTurnState(prompt, "cancelled", "cancelled");
  }

  private disarmCancelSettleDeadline(prompt: ActivePromptContext): void {
    if (!prompt.cancelSettleTimer) return;
    clearTimeout(prompt.cancelSettleTimer);
    prompt.cancelSettleTimer = undefined;
  }

  private hasPendingAgentInteraction(sessionId: string): boolean {
    for (const pending of this.pendingPermissionRequests.values()) {
      if (pending.request.sessionId === sessionId) return true;
    }
    for (const pending of this.pendingQuestionRequests.values()) {
      if (pending.request.sessionId === sessionId && pending.request.blocking) return true;
    }
    return false;
  }

  private clearPendingAgentInteractions(sessionId: string, includeAsync = true): void {
    for (const [permissionId, pending] of this.pendingPermissionRequests) {
      if (pending.request.sessionId !== sessionId) continue;
      // Zeros' own question to the person outlasts the turn in which it came up.
      if (!includeAsync && pending.request.ownAnswers) continue;
      this.pendingPermissionRequests.delete(permissionId);
      this.permissionOwner.delete(permissionId);
    }
    for (const [questionId, pending] of this.pendingQuestionRequests) {
      if (pending.request.sessionId !== sessionId) continue;
      if (!includeAsync && !pending.request.blocking) continue;
      this.pendingQuestionRequests.delete(questionId);
      this.questionOwner.delete(questionId);
    }
  }

  private remoteMayNotActOnSession(
    sessionId: string,
    client: TransportClient,
    allowAdopt: boolean,
  ): boolean {
    void allowAdopt;
    // Local desktop is always allowed; remote clients are refused only for a
    // session whose workspace the owner restricted from remote.
    return (
      this.isHostRelayClient(client) &&
      this.sessionRestrictedFromRemote(sessionId)
    );
  }

  /** Route a session-scoped push (agent stream / permission prompt) honoring the
   *  per-workspace remote restriction. A restricted session goes to local
   *  clients only — its transcript + tool output must never reach a remote client.
   *  Everything else broadcasts to all connected clients (multiplayer). */
  private routeSessionScoped(sessionId: string, msg: EngineMessage): void {
    if (this.sessionRestrictedFromRemote(sessionId)) {
      this.router.broadcastLocal(msg);
    } else {
      // A cold cloud attachment does not yet know its native execution. The
      // engine-owned conversation identity lets it hold post-snapshot controls
      // before alias mapping without stalling other conversations.
      const chatId = undefined;
      const ownedMessage = chatId ? { ...msg, chatId } : msg;
      this.router.routeToSession(sessionId, ownedMessage);
    }
  }

  private refuseSessionAccess(
    requestId: string,
    agentId: string | undefined,
    client: TransportClient,
  ): void {
    client.send(
      createMessage({
        type: "AGENT_ERROR",
        source: "engine",
        requestId,
        agentId,
        code: "SESSION_RESTRICTED",
        message:
          "This session is restricted from remote access by the desktop owner.",
      }),
    );
  }

  // ── Account-binding (optional access token) ───────────

  /** Verify a relay client's access token on CONNECTED, if account-binding is
   *  configured. The token rode inside the E2EE channel (relay stays blind).
   *  On success, bind the client to its account id (audit). On failure — or a
   *  missing token when binding is REQUIRED — reject + close the client. Local
   *  clients (the trusted desktop) are never account-gated. */
  private async verifyAccountBinding(
    msg: Extract<EngineMessage, { type: "CONNECTED" }>,
    client: TransportClient,
  ): Promise<void> {
    if (!this.accountAuth) return;
    const token = typeof msg.authToken === "string" ? msg.authToken : "";

    // LOCAL client = the desktop's OWN renderer. It is the trusted desktop and
    // is NEVER gated, but its verified token ESTABLISHES the owner account (the
    // account signed into this Mac). Every remote device must then match it.
    if (client.kind === "local") {
      // The local desktop renderer ESTABLISHES the owner from its verified
      // token. A missing / expired / unverifiable LOCAL token leaves the current
      // owner intact (nextOwnerAccount keeps it) — a transient empty must never
      // lock out the trusted desktop or its remote devices; only an explicit
      // sign-out (OWNER_SIGNED_OUT → clearOwnerBinding) clears the owner.
      let sub: string | null = null;
      let verifiedName: string | undefined;
      if (token) {
        try {
          const claims = await this.verifyAccountToken(token);
          sub = claims.sub;
          verifiedName = codeReviewProfileName(claims);
        } catch {
          sub = null;
        }
      }
      const next = nextOwnerAccount(this.ownerAccountSub, {
        kind: "local-connected",
        sub,
      });
      if (this.ownerAccountSub && next !== this.ownerAccountSub) {
        console.log(
          `[Zeros] engine owner account changed ${this.ownerAccountSub.slice(0, 8)}… → ${next?.slice(0, 8) ?? "∅"}…`,
        );
      }
      if (next !== this.ownerAccountSub) {
        this.localCatalogBindingEpoch = (this.localCatalogBindingEpoch ?? 0) + 1;
        this.workspace?.retireUnauthorizedDesignPreviews?.();
      }
      this.ownerAccountSub = next;
      if (sub) this.ownerAccountName = verifiedName ?? null;
      return;
    }

    // REMOTE client (relay device, or a cloud-sandbox peer) — account-bound when
    // required; both reach this same branch (only LOCAL is handled above).
    if (!token) {
      if (this.accountAuth.required) {
        this.rejectConnection(
          client,
          "auth-required",
          "This engine requires an account-bound sign-in.",
        );
      }
      return; // optional + no token → allowed (pairing remains the auth)
    }

    let claims: VerifiedClaims;
    try {
      // Production: resolve the signing key by `kid` from the project JWKS
      // (rotation-safe, public-only). Falls back to the configured static key
      // (HS256 secret / pinned public key) for self-host / offline / tests.
      claims = await this.verifyAccountToken(token);
    } catch (err) {
      // Log the precise cause server-side for diagnostics, but send the remote
      // client a FIXED string — echoing the verifier's reason ("jwt expired" /
      // "invalid signature" / "JWKS fetch failed") back over the wire is a
      // verification oracle that distinguishes failure modes to a caller.
      console.warn(
        "[Zeros] relay account binding failed:",
        err instanceof Error ? err.message : err,
      );
      this.rejectConnection(
        client,
        "auth-invalid",
        "We couldn't verify your account for this desktop.",
      );
      return;
    }

    // OWNER CHECK: a remote client must be the SAME account that owns this
    // desktop (remoteAccountVerdict centralises the policy — future collaboration
    // widens it to invited, capability-scoped accounts).
    const verdict = remoteAccountVerdict({
      required: this.accountAuth.required,
      ownerSub: this.ownerAccountSub,
      clientSub: claims.sub,
    });
    if (verdict === "reject-owner-unknown") {
      // The desktop has no bound owner yet (still starting, OR the Mac operator
      // isn't signed in). RETRYABLE — the moment the desktop signs in, the owner
      // seeds and the next reconnect succeeds. Distinct reason so the web shows
      // "sign in on your Mac" instead of futilely refreshing its OWN (valid)
      // token in a loop — the client's token was never the problem.
      this.rejectConnection(
        client,
        "desktop-unbound",
        "Your Mac isn't signed in to Zeros yet (it may still be starting). Sign in to Zeros on your Mac, then retry.",
      );
      return;
    }
    if (verdict === "reject-wrong-account") {
      this.rejectConnection(
        client,
        "auth-wrong-account",
        "This desktop belongs to a different Zeros account. Sign in with the account that owns it.",
      );
      return;
    }
    this.clientAccount.set(client.id, claims.sub);
    const profileName = codeReviewProfileName(claims);
    if (profileName) this.clientAccountNames.set(client.id, profileName);
    else this.clientAccountNames.delete(client.id);
    if (typeof claims.exp === "number")
      this.clientTokenExp.set(client.id, claims.exp);
    this.ensureBindingSweep();
    appendSecurityAudit({
      type: "account-bound",
      clientId: client.id,
      accountSub: claims.sub,
    });
    console.log(
      `[Zeros] relay client ${client.id.slice(0, 8)}… bound to account ${claims.sub.slice(0, 8)}…`,
    );
  }

  /** The desktop owner signed out (OWNER_SIGNED_OUT, LOCAL clients only). Forget
   *  the bound owner account so a remote device holding a still-valid token for
   *  the old account can't keep — or regain — access under the old identity, and
   *  proactively drop connected relay devices so an OPEN session can't keep
   *  streaming after sign-out (the lazy remoteMustBindFirst gate otherwise only
   *  fires on the device's NEXT message). Relay devices are dropped with a
   *  RETRYABLE reason: they reconnect automatically the moment the desktop signs
   *  back in and re-seeds the owner. Until then remoteAccountVerdict returns
   *  reject-owner-unknown (also retryable) — the binding fails CLOSED.
   *
   *  Dropping is only meaningful when binding is ENFORCED: in pairing-only mode
   *  the owner doesn't gate access (remoteAccountVerdict allows any account), so a
   *  drop would be pointless reconnect churn. We still forget the owner in either
   *  mode so a later flip to required-mode starts from a clean slate. */
  private clearOwnerBinding(): void {
    this.localCatalogBindingEpoch = (this.localCatalogBindingEpoch ?? 0) + 1;
    this.workspace?.retireUnauthorizedDesignPreviews?.();
    this.ownerAccountSub = nextOwnerAccount(this.ownerAccountSub, {
      kind: "signed-out",
    });
    this.clientAccount.clear();
    this.clientAccountNames.clear();
    this.ownerAccountName = null;
    this.clientTokenExp.clear();
    appendSecurityAudit({ type: "owner-signed-out" });
    if (this.accountAuth?.required) {
      for (const remoteClient of this.router.remoteClients()) {
        this.rejectConnection(
          remoteClient,
          "auth-required",
          "The desktop owner signed out. Sign in again to reconnect.",
        );
      }
    }
  }

  /** Verify an access token via the configured path (JWKS-by-kid in
   *  production, or a static key for self-host / offline / tests). */
  private async verifyAccountToken(token: string): Promise<VerifiedClaims> {
    const cfg = this.accountAuth!.config;
    return cfg.jwksUrl
      ? await verifyAccountJwtViaJwks(token, cfg)
      : verifyAccountJwt(token, cfg);
  }

  /** Send CONNECTION_REJECTED + close a relay client (1008). */
  private rejectConnection(
    client: TransportClient,
    reason:
      | "auth-required"
      | "auth-invalid"
      | "auth-wrong-account"
      | "desktop-unbound",
    message: string,
  ): void {
    appendSecurityAudit({
      type: "account-rejected",
      clientId: client.id,
      reason,
    });
    client.send(
      createMessage({
        type: "CONNECTION_REJECTED",
        source: "engine",
        reason,
        message,
        engineProtocolVersion: PROTOCOL_VERSION,
        minProtocolVersion: MIN_SUPPORTED_PROTOCOL,
      }),
    );
    client.close(1008, reason);
  }

  /** Demote any remote client (relay or cloud) whose bound token has expired,
   *  so a session can't outlive the JWT it bound with. Rejected with a RETRYABLE
   *  reason — the client auto-refreshes its token and reconnects with a fresh one.
   *  Only meaningful in required mode (optional mode never gates on the account). */
  private sweepExpiredBindings(): void {
    if (!this.accountAuth?.required || this.clientTokenExp.size === 0) return;
    const skewMs = (this.accountAuth.config.clockSkewSec ?? 30) * 1000;
    const now = Date.now();
    for (const remoteClient of this.router.remoteClients()) {
      const exp = this.clientTokenExp.get(remoteClient.id);
      if (exp === undefined || now <= exp * 1000 + skewMs) continue;
      const sub = this.clientAccount.get(remoteClient.id);
      this.clientAccount.delete(remoteClient.id);
      this.clientAccountNames.delete(remoteClient.id);
      this.clientTokenExp.delete(remoteClient.id);
      appendSecurityAudit({
        type: "session-expired",
        clientId: remoteClient.id,
        accountSub: sub,
      });
      this.rejectConnection(
        remoteClient,
        "auth-invalid",
        "Your session expired. Sign in again to reconnect.",
      );
    }
  }

  /** Lazily start the token re-verification sweep on the first remote bind. unref so
   *  it never keeps the process alive; cleared in stop(). */
  private ensureBindingSweep(): void {
    if (this.bindingSweep) return;
    this.bindingSweep = setInterval(() => this.sweepExpiredBindings(), 60_000);
    this.bindingSweep.unref?.();
  }

  /** A non-local socket is not automatically a low-authority desktop relay.
   * In an attested cloud-worker deployment it is the owner's only workspace
   * UI and receives normal in-sandbox product authority after transport/account
   * authentication. The old host-relay policy remains deny-by-default when no
   * immutable cloud-worker admission is present. */
  private isHostRelayClient(client: TransportClient): boolean {
    return client.kind !== "local";
  }

  /** Credential invalidation carries method identity and reason only. In a
   * qualified cloud workspace the cloud UI is the owner-facing host and must
   * receive it so its credential coordinator can refresh/reseed the working
   * copy. On a desktop engine, preserve the legacy host-relay privacy boundary
   * and notify local Electron only. */
  private publishGithubCredentialChange(change: GithubCredentialChange): void {
    const message = createMessage({
      type: "GITHUB_CREDENTIAL_CHANGED",
      source: "engine",
      ...change,
    });
    this.router.broadcastLocal(message);
  }

  /** Whether `client` may drive a SHARED terminal (write/resize/kill). The local
   *  desktop is the trusted operator and may always act; a remote client may act
   *  only on a terminal in a KNOWN, non-restricted workspace (fail-closed). */
  private mayOperateTerminal(
    client: TransportClient,
    sessionId: string,
  ): boolean {
    if (!this.isHostRelayClient(client)) return true;
    return this.terminals.remoteMayOperate(
      sessionId,
      listRemoteRestrictedWorkspaceIds(),
    );
  }

  private bindTerminalOutput(): void {
    this.pty.onData((sessionId, data, part) => {
      // Shared terminals (multiplayer): fan PTY output to EVERY connected client
      // so the Mac AND the web watch the same shell live. Each client filters by
      // sessionId (it renders only terminals it has open). With deterministic
      // per-(folder,index) ids, both devices land on the SAME sessionId.
      // One that started with a command and isn't shown has only its viewers.
      this.publishTerminalData(sessionId, data, part);
      // Mirror setup-PTY output into the SetupManager buffer (no-op otherwise).
      this.setup.appendData(sessionId, data);
      // Same for run-action PTYs: a run that exits before the renderer attaches
      // has no other copy (its live mirror is disposed on exit), so buffer it
      // for the terminal's fast-exit replay (workspace.runLog).
      this.runs.appendData(sessionId, data);
    });
    this.pty.onExit((sessionId, exitCode, signal, reason) => {
      // `signal` matters as much as `exitCode`: node-pty reports a killed PTY as
      // `exitCode 0, signal N`, so a verdict read off the code alone scores an
      // OOM-killed or externally-killed install as a PASS.
      // Flip setup_state on a setup PTY's exit (no-op for normal terminals).
      this.setup.handleExit(sessionId, exitCode, signal);
      // Flip a run action's state on its PTY's exit (no-op otherwise).
      this.runs.handleExit(sessionId, exitCode, signal);
      const commandViewers = this.commands.viewers(sessionId);
      this.commands.exited(sessionId, exitCode, signal, reason);
      this.publishTerminal(
        commandViewers,
        createMessage({
          type: "PTY_EXIT",
          source: "engine",
          sessionId,
          exitCode,
          signal,
          ...(reason ? { reason } : {}),
        }),
      );
      this.commands.settled(sessionId);
      // Distinguish an EXPLICIT close from a natural shell exit:
      //  • explicit close (a client sent PTY_KILL) → remove the terminal so every
      //    device drops the tab (multiplayer close).
      //  • natural exit (the shell ran `exit` / the process died) → KEEP the
      //    entry, flagged exited, so every device shows "(exited)" and can
      //    restart it in place (the entry un-exits on the next PTY_CREATE).
      const wasExplicit = this.explicitlyClosing.delete(sessionId);
      const changed = wasExplicit
        ? this.terminals.remove(sessionId)
        : this.terminals.markExited(sessionId);
      if (changed) this.broadcastTerminalsChanged();
    });
  }

  /** `viewers`: null for a terminal that every device shares. */
  private publishTerminal(viewers: TransportClient[] | null, message: EngineMessage): void {
    if (!viewers) this.broadcast(message);
    else for (const viewer of viewers) viewer.send(message);
  }

  private publishTerminalData(sessionId: string, data: string, part?: TerminalCommandPart): void {
    this.publishTerminal(this.commands.viewers(sessionId), createMessage({
      type: "PTY_DATA", source: "engine", sessionId, data,
      ...(part?.end ? { commandEnd: part.end } : part?.command ? { command: true } : {}),
    }));
    if (part) this.commands.passed(sessionId, part);
  }

  /** Every copy the engine keeps, then every view, at the same point of the output. */
  private clearTerminal(sessionId: string): void {
    this.pty.clear(sessionId);
    this.runs.clearData(sessionId);
    this.broadcast(
      createMessage({ type: "PTY_DATA", source: "engine", sessionId, data: "", clear: true }),
    );
  }

  /** Notify every connected device that the shared terminal set changed (one was
   *  created or exited) so each re-fetches PTY_LIST and its tab strip stays in
   *  sync — multiplayer, like agent sessions. */
  private broadcastTerminalsChanged(): void {
    this.broadcast(
      createMessage({ type: "PTY_TERMINALS_CHANGED", source: "engine" }),
    );
  }

  /** Spawn a host PTY for a client. Remote creation is gated by the
   *  remote-restriction list (trusted device; no per-spawn host prompt). */
  private handlePtyCreate(msg: Extract<EngineMessage, { type: "PTY_CREATE" }>, client: TransportClient): Promise<void> {
    if (msg.command || this.commands.get(msg.sessionId)?.hidden) return this.handleCommandTerminal(msg, client);
    return this.handlePtyCreateOnce(msg, client);
  }

  private async handlePtyCreateOnce(
    msg: Extract<EngineMessage, { type: "PTY_CREATE" }>,
    client: TransportClient,
  ): Promise<void> {
    const ptyExit = () =>
      client.send(
        createMessage({
          type: "PTY_EXIT",
          source: "engine",
          sessionId: msg.sessionId,
          exitCode: null,
          signal: null,
        }),
      );

    // (#9) Resolve the cwd ONCE — reused for the approval prompt AND the spawn —
    // so a symlink swapped during the (awaited) approval can't make the spawned
    // cwd differ from the path the operator approved.
    const reattach = this.pty.has(msg.sessionId);

    // Shared-terminal reattach gate (multiplayer): a second device attaching to
    // an existing terminal is the intended behaviour — but a remote client may
    // only (re)attach to one in a KNOWN, non-restricted workspace. Gate on the
    // REGISTRY's stored workspace (authoritative), NOT the client-supplied cwd —
    // otherwise a remote client could attach to a restricted terminal by passing a shared
    // workspace id and leak its scrollback. (Fresh spawns have no registry entry
    // yet; they are gated below by the cwd check and restriction approval.)
    if (reattach && !this.mayOperateTerminal(client, msg.sessionId)) {
      ptyExit();
      return;
    }
    // Resolve the canonical managed workspace id for this terminal — from an
    // explicit workspaceId if sent, else from the cwd token (which may be a
    // workspace ID or a real host PATH). Drives the restriction gate + the shared
    // registry for both local (cwd is always a path) and remote (id or path).
    // Terminals run in every workspace regardless of view mode. Cloud human
    // launches share Host lifecycle ownership and the engine identity; the
    // watcher-only preload changes notifications, not their filesystem access.
    const canonicalWsId =
      (reattach ? this.terminals.get(msg.sessionId)?.workspaceId : null) ??
      this.workspace.workspaceIdForCwd(msg.workspaceId) ??
      this.workspace.workspaceIdForCwd(msg.cwd);

    // Publish the start barrier before any authorization/credential await.
    // Archive/delete either rejects this start at the lifecycle gate below or
    // waits for it to become enumerable, then reaps it; there is no gap where a
    // late PTY can appear after process enumeration.
    const start = Promise.resolve().then(() =>
      this.handlePtyCreateForWorkspace(
        msg,
        client,
        ptyExit,
        reattach,
        canonicalWsId,
      ),
    );
    return this.trackWorkspaceProcessStart(canonicalWsId, start);
  }

  private async handlePtyCreateForWorkspace(
    msg: Extract<EngineMessage, { type: "PTY_CREATE" }>,
    client: TransportClient,
    ptyExit: () => void,
    reattach: boolean,
    canonicalWsId: string | null,
  ): Promise<void> {
    if (msg.loginProvider && (client.kind !== "local" || !msg.ephemeral)) {
      ptyExit();
      return;
    }
    let cwdInput = msg.loginProvider ? PTY_AGENT_AUTH_CWD : msg.cwd;
    if (client.kind !== "local" && !reattach) {
      // A qualified cloud workspace runs the provider's own login CLI in a
      // repository-free cwd under the attested engine identity. The URL
      // is still opened by the renderer on the user's device. A remote caller
      // reaching a local desktop engine never receives this escape from the
      // managed-workspace cwd clamp.
      if (msg.cwd === PTY_AGENT_AUTH_CWD) {
        ptyExit();
        return;
      } else {
        // Fail closed: a new remote terminal must resolve to a known managed
        // workspace dir inside the PTY allowlist — never a shell at the engine
        // root from a bogus cwd. A reattach reuses the already-validated pty.
        let real: string | null = null;
        try {
          real = msg.cwd ? this.workspace.resolveCwd(msg.cwd) : null;
        } catch {
          real = msg.cwd ?? null; // not an id → candidate path, validated next
        }
        if (!real || !this.pty.isWithinAllowed(real)) {
          ptyExit();
          return;
        }
        cwdInput = real;
      }
    }
    const resolvedCwd = this.pty.resolveCwd(cwdInput);

    if (this.isHostRelayClient(client)) {
      // No per-spawn prompt for a trusted device — the terminal opens like local
      // for a SHARED workspace. The single gate is the restriction list, checked
      // on the RESOLVED workspace id so a restricted workspace is refused whether
      // the client sent its id OR its real path. (resolvedCwd is the real host
      // path the shell actually spawns in.)
      const approved = await this.authorizeRemoteWrite(
        "pty.create",
        { workspaceId: canonicalWsId ?? undefined, cwd: resolvedCwd, reattach },
        client,
      );
      if (!approved) {
        ptyExit();
        return;
      }
    }
    // Re-check after the awaited remote authorization. For local callers this
    // is also the final synchronous gate immediately before spawn/reattach.
    // The archive/delete flight is registered before its reaper runs, so a
    // late terminal cannot appear after that reaper enumerated the workspace.
    if (!this.workspaceAllowsProcessStart(canonicalWsId)) {
      ptyExit();
      return;
    }
    const fullHumanEnvironment = client.kind === "local";
    const env = !reattach && fullHumanEnvironment
      ? await this.humanTerminalEnvironment(resolvedCwd, canonicalWsId, !!msg.loginProvider)
      : undefined;
    // Local credential and Git config setup is asynchronous too. Avoid spawning at all when
    // archive/delete acquired the workspace while it was resolving.
    if (!this.workspaceAllowsProcessStart(canonicalWsId)) {
      ptyExit();
      return;
    }
    // A concurrent create may have published this id while admission awaited.
    // Never turn that race into a reattach to another actor's environment.
    if (!this.mayOperateTerminal(client, msg.sessionId)) { ptyExit(); return; }
    const loginProvider = msg.loginProvider;
    const loginBinary = loginProvider
      ? applyUserProviderConfig(this.root, loginProvider, {}).cliBinary ||
        process.env[
          loginProvider === "claude" ? "ZEROS_CLAUDE_CLI_PATH" : "ZEROS_CODEX_CLI_PATH"
        ] || loginProvider
      : undefined;
    const info = this.pty.create({
      sessionId: msg.sessionId,
      resolvedCwd,
      ...(loginProvider && loginBinary
        ? { command: providerLoginCommand(loginProvider, loginBinary) }
        : {}),
      cols: msg.cols,
      rows: msg.rows,
      ...(msg.scrollbackBytes === undefined ? {} : { scrollbackBytes: msg.scrollbackBytes }),
      scrubEnv: !fullHumanEnvironment,
      ...(env ? { env } : {}),
    });
    // Register a freshly-spawned terminal in the SHARED registry so every device
    // can discover + attach to it (PTY_LIST) and the restriction gate can scope
    // it. The workspace is resolved server-side from the cwd (id OR path), so a
    // DESKTOP terminal (local, always a path cwd) is correctly scoped too — no
    // null-workspace blind spot. null only for a genuinely unmanaged folder.
    //
    // EXCEPTION: an ephemeral one-shot (the composer's inline `claude /mcp`
    // runner) is NOT registered — it's a private, transient command terminal,
    // so it never shows in another device's PTY_LIST and leaves no "(exited)"
    // tab when its shell ends. The live PtyService session still exists (so
    // write/resize/kill + PTY_DATA/PTY_EXIT all work for the owning client);
    // only the multiplayer bookkeeping is skipped. On exit, markExited no-ops
    // (no entry) so no spurious terminals-changed broadcast fires.
    if (!info.reattached && !msg.ephemeral) {
      if (this.terminals.has(info.sessionId)) {
        // Restart in place of a previously-EXITED terminal (its old pty had died,
        // so this is a fresh spawn) — clear the exited flag so every device shows
        // it live again.
        if (this.terminals.markAlive(info.sessionId)) this.broadcastTerminalsChanged();
      } else {
        const added = this.terminals.add({
          sessionId: info.sessionId,
          workspaceId: canonicalWsId,
          cwd: info.cwd,
          createdAt: Date.now(),
        });
        if (added) this.broadcastTerminalsChanged();
      }
    }
    // On reattach (refresh / panel reopen / a second device), ship a serialized
    // scrollback snapshot so the client repaints the exact pre-existing screen
    // instead of a blank shell. Fresh spawns carry no replay. Best-effort — a
    // missing/expired mirror just yields an empty replay (live shell, no ghost).
    const snap = info.reattached
      ? await this.pty.snapshot(info.sessionId)
      : null;
    client.send(
      createMessage({
        type: "PTY_CREATED",
        source: "engine",
        requestId: msg.id,
        sessionId: info.sessionId,
        pid: info.pid,
        cwd: info.cwd,
        cols: info.cols,
        rows: info.rows,
        reattached: info.reattached === true,
        replay: snap?.data ?? "",
        ...(snap ? { replayObservedAt: snap.observedAt } : {}),
        replayTruncated: snap?.truncated ?? false,
        replayBytes: snap?.bytes ?? 0,
      }),
    );
  }

  /** What a terminal that the person opens on this computer gets. */
  private async humanTerminalEnvironment(cwd: string, workspaceId: string | null, signIn = false): Promise<Record<string, string>> {
    const workspace = workspaceId ? getWorkspaceById(workspaceId) : null;
    const shellEnv = await terminalGitCredentialEnvironment(
      workspaceId ? `workspace:${workspaceId}` : `folder:${cwd}`,
      buildPtyEnv({ scrub: false, cwd, workspaceId, workspace }),
    );
    return signIn ? shellEnv : workspacePushEnvironment(cwd, shellEnv, workspace);
  }

  /** A terminal that starts with a command (`PtyCreateMessage.command`). An ordinary create for one shows it. */
  private async handleCommandTerminal(
    msg: Extract<EngineMessage, { type: "PTY_CREATE" }>,
    client: TransportClient,
  ): Promise<void> {
    const { sessionId } = msg, asked = msg.command ?? { show: true };
    const refuse = (reason: PtyExitReason) => client.send(createMessage({
      type: "PTY_EXIT", source: "engine", sessionId, exitCode: null, signal: null, reason, requestId: msg.id,
    }));
    // A paired device has only the terminals this computer shares with it.
    if (this.isHostRelayClient(client)) return refuse("not-found");
    const held = this.commands.get(sessionId);
    let terminal = held;
    if (terminal) this.commands.attach(terminal, client);
    else if (!("run" in asked)) return refuse("not-found");
    else {
      const { run } = asked;
      // Never another folder than the one asked for, which a plain terminal may fall back to.
      const cwd = this.commandFolder(msg.cwd), workspaceId = this.workspace.workspaceIdForCwd(msg.workspaceId) ?? this.workspace.workspaceIdForCwd(msg.cwd);
      if (!cwd || !startsCommands() || this.pty.has(sessionId) || this.terminals.has(sessionId) || !this.workspaceAllowsProcessStart(workspaceId))
        return refuse("spawn-failed");
      terminal = this.commands.begin(sessionId, cwd, workspaceId, client, async (starting) => {
        const env = await this.humanTerminalEnvironment(cwd, workspaceId);
        if (starting.gone || !this.workspaceAllowsProcessStart(workspaceId)) return false;
        // Stopped in the meantime, which its viewers know already.
        if (starting.command.end) return true;
        this.pty.create({
          sessionId, resolvedCwd: cwd, cols: msg.cols, rows: msg.rows, env,
          ...(msg.scrollbackBytes === undefined ? {} : { scrollbackBytes: msg.scrollbackBytes }),
          startCommand: { text: run, token: starting.token, read: (data) => starting.command.read(data) },
          onSpawned: (pid) => { starting.pid = pid; },
        });
        return true;
      });
      void this.trackWorkspaceProcessStart(workspaceId, terminal.opening);
    }
    if (!await terminal.opening || this.commands.get(sessionId) !== terminal) return refuse("run" in asked ? "spawn-failed" : "not-found");
    const live = this.pty.has(sessionId), show = "show" in asked;
    if (show && terminal.hidden) {
      terminal.hidden = false;
      this.terminals.add({ sessionId, workspaceId: terminal.workspaceId, cwd: terminal.cwd, createdAt: Date.now(), ...(live ? {} : { exited: true }) });
      this.broadcastTerminalsChanged();
    }
    const info = live ? this.pty.create({ sessionId, ...(show ? { cols: msg.cols, rows: msg.rows, scrollbackBytes: msg.scrollbackBytes } : {}) }) : null;
    const snap = show && live ? await this.pty.snapshot(sessionId) : null;
    const command = terminal.command.state;
    client.send(createMessage({
      type: "PTY_CREATED", source: "engine", requestId: msg.id, sessionId,
      pid: info?.pid ?? 0, cwd: terminal.cwd, cols: info?.cols ?? msg.cols ?? 80, rows: info?.rows ?? msg.rows ?? 24,
      reattached: !!held,
      replay: show ? snap?.data ?? command.output : "",
      ...(snap ? { replayObservedAt: snap.observedAt } : {}),
      replayTruncated: snap?.truncated ?? (show && !!command.truncated),
      replayBytes: snap?.bytes ?? 0,
      command,
    }));
    if (show && !live) client.send(createMessage({ type: "PTY_EXIT", source: "engine", sessionId, exitCode: command.end?.exitCode ?? null, signal: null }));
  }

  private commandFolder(asked: string | undefined): string | null {
    try {
      const folder = fs.realpathSync(asked ?? "");
      return asked && fs.statSync(folder).isDirectory() && (this.pty.isWithinAllowed(folder) || isSyncedFolder(folder)) ? folder : null;
    } catch { return null; }
  }

  /** A client dropped: unregister it and cancel any agent sessions a REMOTE
   *  client owned (a remote agent run must not outlive its client). SHARED
   *  terminals are NOT torn down here — they're engine-owned and persist for the
   *  other devices (see the note at the end of this method). */
  private handleDisconnect(client: TransportClient): void {
    this.workspace.retireDesignCatalog(client.id);
    // Another window's empty snapshot may predate the owner's last journal
    // write, even if the owner disconnected before announcing it. Require a replay.
    const departing = this.localQueues.get(client.id);
    this.localQueues.delete(client.id);
    const owned = this.router.sessionsOwnedBy(client.id);
    const invalidate = (chat: string) => {
      for (const snapshot of this.localQueues.values())
        if (snapshot.get(chat) === false) snapshot.delete(chat);
    };
    if (departing) for (const [chat, pending] of departing) if (pending) invalidate(chat);
    if (this.localRuntimeClocks && client.kind === "local") for (const id of owned) {
      const chat = this.sessionChat.get(id);
      if (chat) invalidate(chat);
    }
    const hostRelay = this.isHostRelayClient(client);
    // A remote client that drops must not leave its agent sessions running —
    // they'd keep streaming updates and raising permission prompts to nobody.
    // Local renderer disconnects are transient reloads, so we deliberately
    // DON'T cancel those: the reconnecting desktop re-adopts the session via
    // the local-host fallback in routeToSession.
    if (hostRelay) {
      for (const sessionId of owned) {
        const agentId = this.sessionAgent.get(sessionId);
        if (agentId) {
          // Deliberate engine-policy cancel — mark the intent so a turn torn
          // down by it records "cancelled", not "failed" (same race as the
          // user Stop button; see cancelRequested).
          this.markCancelIntent(sessionId);
          void this.agents.cancel(agentId, sessionId).catch(() => {});
        }
      }
    } else {
      // (#3) A LOCAL disconnect is almost always a renderer reload: reserve its
      // sessions briefly so a connected remote client can't adopt the still-running
      // agent before the desktop reconnects. Prune expired entries (bounds the
      // map; this is the only place that grows it).
      const now = Date.now();
      for (const sessionId of owned)
        this.recentlyLocalOwned.set(sessionId, now);
      for (const [sid, ts] of this.recentlyLocalOwned) {
        if (now - ts > LOCAL_REOWN_GRACE_MS)
          this.recentlyLocalOwned.delete(sid);
      }
    }
    // A local renderer is only the VIEW onto an engine-owned session. Preserve
    // session→agent identity across its reload so workspace cleanup, cancel,
    // and prompt re-adoption can still address the live adapter. Remote-owned
    // sessions are deliberately cancelled above, so their ownership metadata
    // can be released with that client.
    if (hostRelay) {
      for (const sessionId of owned) this.sessionAgent.delete(sessionId);
    }
    for (const [permissionId, owner] of this.permissionOwner) {
      if (owner === client.id) this.permissionOwner.delete(permissionId);
    }
    for (const [questionId, owner] of this.questionOwner) {
      if (owner === client.id) this.questionOwner.delete(questionId);
    }
    this.clientAccount.delete(client.id);
    this.clientAccountNames.delete(client.id);
    this.clientTokenExp.delete(client.id);
    this.router.unregister(client.id);
    this.commands.detach(client.id);
    // NOTE: shared terminals deliberately PERSIST across a client disconnect.
    // They're engine-owned multiplayer resources — a relay disconnecting or
    // the desktop renderer reloading must NOT kill a shell another
    // device is still using (and the reattach snapshot restores it on
    // reconnect). Terminals end only on explicit PTY_KILL or engine shutdown
    // (killAllPty / killAll).
  }

  // ── Connection Handling ────────────────────────────────

  /** When a browser connects, send ENGINE_READY. */
  private async handleConnect(client: TransportClient): Promise<void> {
    console.log("[Zeros] Browser connected");

    // ENGINE_READY precedes account binding. Keep the Local path and boot ID on loopback.
    client.send(
      createMessage({
        type: "ENGINE_READY",
        source: "engine",
        version: VERSION,
        root: client.kind === "local" ? this.root : "",
        ...(client.kind === "local" ? { instanceId: this.local.instanceNonce } : {}),
        framework: this.framework,
        port: this.actualPort,
        protocolVersion: PROTOCOL_VERSION,
        minProtocolVersion: MIN_SUPPORTED_PROTOCOL,
        capabilities: [DESIGN_CATALOG_READ_CAPABILITY, CONVERSATION_REPLAY_CAPABILITY, ...(client.kind === "local" ? [DESIGN_PREVIEW_JOBS_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_SOURCE_SURFACES_CAPABILITY, DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_COMPONENT_IDENTITY_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_INSTANCE_SLOT_TEXT_CAPABILITY, DESIGN_COMPONENT_BINDINGS_CAPABILITY, DESIGN_COPY_PLACEMENT_CAPABILITY, DESIGN_LINKED_COMPONENT_COPY_CAPABILITY, DESIGN_CUT_PASTE_CAPABILITY, DESIGN_MUTATION_SNAPSHOTS_CAPABILITY, DESIGN_PAGE_SCOPED_MUTATIONS_CAPABILITY, DESIGN_THUMBNAILS_STORE_CAPABILITY, DESIGN_FRAMES_CHANGES_CAPABILITY,
          DESIGN_CANVAS_ITEMS_CAPABILITY, DESIGN_FRAMES_CONFIRM_CAPABILITY, DESIGN_DIRECTORIES_CAPABILITY,
          // Wide catalog batches are Local: a remote transport keeps 256 KB replies.
          DESIGN_CATALOG_WIDE_BATCHES_CAPABILITY,
          ...(this.localRuntimeClocks ? [LOCAL_QUEUE_CAPABILITY] : []),
          // Batch thumbnails need a capture host to draw them.
          ...(resolveDesignCaptureConfig() ? [DESIGN_THUMBNAILS_CAPABILITY, DESIGN_THUMBNAILS_PREPARE_CAPABILITY] : []),
          // Recordings need a host that can record, which it names at launch.
          ...(resolveDesignCaptureConfig()?.recorder ? [DESIGN_RECORDINGS_CAPABILITY,
            DESIGN_RECORDINGS_READ_FAILURES_CAPABILITY, DESIGN_RECORDINGS_COLOR_SCHEME_CAPABILITY] : [])] : []),
          CODE_REVIEW_DELETE_CAPABILITY,
          CODE_REVIEW_FILE_EDIT_CAPABILITY,
          ...(client.kind === "local" ? [WORKSPACE_TITLE_CODE_POINTS_FEATURE, ACP_RUNTIME_PREPARE_CAPABILITY] : []),
          ...(client.kind === "local" && startsCommands() ? [TERMINAL_COMMANDS_CAPABILITY] : []),
        ],
      }),
    );
    if (client.kind === "local") replayAcpInstalls((agentId, progress) => {
      client.send(createMessage({ type: "AGENT_INSTALL_PROGRESS", source: "engine", agentId, progress }));
    });
    // A window that opens while chats work here has to hear of each. It attaches to them and gets what they wait for.
    if (client.kind === "local") for (const prompt of this.activePromptContexts.values())
      if (prompt.chatId && !prompt.cancelledByUser && this.activePromptIsLive(prompt)) client.send(this.turnStateMessage(prompt, "running"));
  }

  // ── File Change Handling ───────────────────────────────

  private handleFileChange(
    filePath: string,
    type: string,
    fileType: "css" | "jsx" | "other",
  ): void {
    const relPath = path.relative(this.root, filePath);

    if (fileType === "css") {
      // The watcher keeps the CSS index fresh for the resolver and MCP
      // tools; it no longer broadcasts to the renderer (HMR is the dev
      // server's job, and no client consumed CSS_FILE_CHANGED).
      console.log(`[Zeros] CSS ${type}: ${relPath}`);
    }
  }

  // ── Busy marker (HMR-safe hot reload) ──────────────────
  //
  // The dev HMR watcher (apps/desktop/electron/sidecar.ts) respawns this engine on any
  // apps/desktop/src/engine change. Without coordination, a save mid-turn SIGTERMs the
  // engine and kills the in-flight agent response — the user sees "Agent is
  // responding…" forever with no reply (exactly the reported symptom). We
  // write the app-data runtime `busy` marker while any AGENT_PROMPT is in flight,
  // heartbeated every 10s so a long turn stays "fresh" while a crashed
  // engine's marker goes stale; the watcher defers respawn until it clears
  // or expires after a crash. Both main and engine reloaders honor it. Production builds
  // have no watcher, so this marker is simply ignored there.
  private readonly activePrompts = new Set<ActivePromptContext>();
  private busyHeartbeat: ReturnType<typeof setInterval> | null = null;
  private lastBusyBeatAt = 0;

  private busyFilePath(): string {
    return path.join(engineRuntimeDir(this.root), "busy");
  }
  private activeAgentExecutionCount(): number {
    return this.activeAgentExecutions().size;
  }
  /** The renderer owns paused follow-ups. A missing snapshot (including an
   * older client or a reconnect) cannot prove that this chat is idle. */
  private localRuntimeIdle(id: string, resumeId: string): boolean {
    const chat = this.sessionChat.get(id);
    if (!chat || this.conversationExecution.get(chat) !== id || this.conversationCloseFlights.has(chat)) return false;
    const owner = this.router.ownerOf(id);
    if (this.conversationBindTokens.has(chat) || !owner || this.router.getClient(owner)?.kind !== "local" ||
        this.localQueues.get(owner)?.get(chat) !== false) return false;
    for (const snapshot of this.localQueues.values()) if (snapshot.get(chat)) return false;
    const binding = this.sessionLoadResponses.get(id)?.providerBinding;
    return binding?.kind === "native" && binding.resumeId === resumeId && binding.providerId === this.sessionAgent.get(id) &&
      !this.activeAgentExecutions().has(id) && !this.activePromptContexts.has(id) &&
      !this.hasPendingAgentInteraction(id) &&
      ![...this.pendingQuestionRequests.values()].some(q => q.request.sessionId === id) &&
      !pendingLocalNotifications(chat).length;
  }

  private promptedExecutions(): Set<string> {
    return new Set([...this.promptSessions, ...[...this.activePrompts].map(prompt => prompt.sessionId)]);
  }

  private hasBackgroundWork(id: string): boolean {
    const background = this.sessionLoadResponses.get(id)?.backgroundTasks;
    return !!background?.tasks.length || !!background?.waiting ||
      background?.activity?.state === "running" || background?.activity?.state === "requires_action";
  }

  /** A retained provider's idle activity still protects it from watchdog restart. */
  private workingChatCount(): number {
    const executions = this.promptedExecutions();
    for (const id of this.sessionLoadResponses.keys()) {
      if (this.sessionAgent.has(id) && this.hasBackgroundWork(id)) executions.add(id);
    }
    for (const { request } of this.pendingPermissionRequests.values()) executions.add(request.sessionId);
    for (const { request } of this.pendingQuestionRequests.values()) if (request.blocking) executions.add(request.sessionId);
    const chats = new Set<string>();
    for (const id of executions) chats.add(this.sessionChat.get(id) ?? id);
    return chats.size;
  }

  private activeAgentExecutions(): Set<string> {
    const executions = this.promptedExecutions();
    for (const [executionId, response] of this.sessionLoadResponses) {
      if (!this.sessionAgent.has(executionId)) continue;
      const background = response.backgroundTasks;
      if (background && (background.tasks.length > 0 || background.activity != null)) {
        executions.add(executionId);
      }
    }
    return executions;
  }
  private enterPrompt(prompt: ActivePromptContext): void {
    if (this.activePrompts.has(prompt)) return;
    this.activePrompts.add(prompt);
    if (this.activePrompts.size === 1) {
      this.lastBusyBeatAt = Date.now();
      this.touchBusy();
      this.busyHeartbeat = setInterval(() => this.touchBusy(), BUSY_HEARTBEAT_MS);
      this.busyHeartbeat.unref?.();
    }
    this.activityHeartbeat.refresh();
  }
  private exitPrompt(prompt: ActivePromptContext): void {
    if (!this.activePrompts.delete(prompt)) return;
    if (this.activePrompts.size === 0) this.clearBusy();
    else this.activityHeartbeat.refresh();
  }
  private releasePromptContext(sessionId: string): void {
    const prompt = this.activePromptContexts.get(sessionId);
    this.activePromptContexts.delete(sessionId);
    // A retired adapter's promise may never settle. Release its own lease now;
    // its eventual finally is idempotent and cannot release a later turn.
    if (prompt) this.exitPrompt(prompt);
  }
  /** Beats stop while the computer sleeps. A late one means the agents slept
   * too, or the clock was set forward: neither is a turn's silence. */
  private discountSleep(): void {
    const now = Date.now();
    const late = now - this.lastBusyBeatAt - BUSY_HEARTBEAT_MS;
    this.lastBusyBeatAt = now;
    if (late <= 0) return;
    for (const prompt of this.activePrompts)
      prompt.lastActivityAt = Math.min(now, prompt.lastActivityAt + late);
  }
  private touchBusy(): void {
    this.discountSleep();
    try {
      const dir = engineRuntimeDir(this.root);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        this.busyFilePath(),
        String(this.activePrompts.size),
        "utf-8",
      );
    } catch {
      /* best-effort — explicit quit/restart remains available */
    }
  }
  private clearBusy(): void {
    this.activePrompts.clear();
    this.activityHeartbeat?.refresh();
    if (this.busyHeartbeat) {
      clearInterval(this.busyHeartbeat);
      this.busyHeartbeat = null;
    }
    try {
      const f = this.busyFilePath();
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
  }

  // ── Parent-death watchdog ──────────────────────────────
  //
  // When Electron dies without cleanly stopping the engine (crash, SIGKILL,
  // force-quit), the engine used to linger as an orphan until the NEXT app
  // launch reaped it (apps/desktop/electron/sidecar.ts orphan sweep). Self-exit instead:
  //
  //   1. stdin EOF — the engine's stdin is a pipe from Electron main (the
  //      host control channel); EOF means the parent is gone. Works on every
  //      platform, including Windows (where ppid goes stale, not reparented).
  //   2. ppid poll — on macOS/Linux an orphan is reparented (launchd/init),
  //      so `process.ppid` changing away from the spawning pid is definitive.
  //      Covers the case where some intermediary keeps the stdin pipe open.
  //
  // Armed ONLY when the host passes ZEROS_PARENT_PID (apps/desktop/electron/sidecar.ts).
  // Standalone `zeros serve` and cloud/CI runs don't set it — a supervisor
  // that spawns with stdin at /dev/null would otherwise see instant EOF and
  // the engine would kill itself at boot.
  private setupParentDeathWatchdog(): void {
    const raw = process.env.ZEROS_PARENT_PID?.trim();
    const parentPid = raw ? Number(raw) : NaN;
    if (!Number.isFinite(parentPid) || parentPid <= 0) return;

    const selfExit = (why: string): void => {
      if (this.parentDeathExiting || this.teardown) return;
      this.parentDeathExiting = true;
      console.log(`[Zeros] ${why} — engine self-exiting`);
      // Bounded graceful stop, mirroring cli.ts shutdown: a wedged adapter
      // dispose must not keep the orphan alive — that's the bug this fixes.
      void Promise.race([
        this.stop().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
      ]).then(() => process.exit(0));
    };

    const stdin = process.stdin;
    if (stdin && !stdin.isTTY) {
      stdin.on("end", () => selfExit("host closed stdin (parent gone)"));
      stdin.on("close", () => selfExit("host stdin closed (parent gone)"));
    }
    this.parentWatchTimer = setInterval(() => {
      if (process.ppid !== parentPid) {
        selfExit(
          `parent process ${parentPid} is gone (ppid now ${process.ppid})`,
        );
      }
    }, 15_000);
    // Never let the watchdog itself keep an otherwise-drained process alive.
    this.parentWatchTimer.unref?.();
  }

  // ── Host control channel (stdin) ───────────────────────
  //
  // Only the PARENT process (Electron main) can write to this process's stdin,
  // so it's a trusted host→engine channel. Used to courier the GitHub token
  // without passing through the renderer. Attached only when stdin is a
  // pipe (the sidecar) — never an interactive TTY (`zeros serve` in a terminal),
  // where it would swallow keystrokes.
  private setupHostControlChannel(): void {
    const stdin = process.stdin;
    if (!stdin || stdin.isTTY) return;
    let buf = "";
    try {
      stdin.setEncoding("utf-8");
    } catch {
      return;
    }
    stdin.on("data", (chunk: string) => {
      buf += chunk;
      // Defensive cap: control lines are tiny; drop a runaway no-newline blob.
      if (buf.length > 2 * 1024 * 1024) buf = "";
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.handleHostControlLine(line);
        nl = buf.indexOf("\n");
      }
    });
    stdin.on("error", () => {
      /* parent gone — ignore */
    });
    stdin.resume();
  }

  /** Learn the login behind the credential the host just seeded.
   *
   *  `cachedGithubLogin()` is process-local and starts null on every engine
   *  boot. Workspace creation reads it to build a `branch_prefix_type =
   *  "github"` branch name and must not block on the network, so it takes
   *  whatever is cached. Without this prime the first workspace created after
   *  a relaunch silently fell back to the default `zeros/` prefix while
   *  Settings still showed "GitHub username (…)", and nothing said why.
   *
   *  It hangs off the SEED rather than off startup because the credential
   *  arrives asynchronously over stdin — a probe fired at boot would run
   *  before there is anything to probe. This is not auto-adoption: it reads
   *  the credential the host explicitly selected and writes no token.
   *  Fire-and-forget, so offline just leaves the fallback in place. */
  private primeGithubLogin(): void {
    void getAuthStatus().catch(() => {
      /* best-effort — a failed probe just leaves the prefix fallback */
    });
  }

  private async retireOrganizationMcp(): Promise<void> {
    // Chats in a workspace this Mac owns keep This computer's sign-in servers (D91).
    const retire = this.organizationMcp.accountChanged();
    const stopProcesses = this.launchedMcp.removeWhere(entry => entry.organization);
    const sessions = new Set<string>();
    for (const [sessionId, workspaceId] of this.sessionWorkspace) {
      if (getWorkspaceById(workspaceId)?.organizationId) sessions.add(sessionId);
    }
    await this.cancelLiveAgentSessions(sessions);
    await Promise.allSettled([...sessions].map(async sessionId => {
      const agentId = this.sessionAgent.get(sessionId) ?? this.agents.sessionAgentId(sessionId);
      if (agentId) await this.agents.endSession(agentId, sessionId, { failClosed: true });
    }));
    await Promise.all([retire, stopProcesses]);
  }

  private handleHostControlLine(line: string): void {
    let msg: {
      type?: string;
      token?: string | null;
      method?: unknown;
      credential?: unknown;
      credentials?: unknown;
      agentCredentials?: unknown;
      requestId?: unknown;
      data?: unknown;
      availability?: unknown;
    };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (this.vaultConfirmation.accept(msg) || this.mcpHost.accept(msg) || this.handoverLine.accept(msg)) return;
    if (msg.type === "host.mcp.accountChanged") {
      this.mcpHost.reset();
      void this.retireOrganizationMcp().catch(() => {});
      return;
    }
    if (msg.type === "host.loginShellPending") {
      beginLoginShellRefresh();
      return;
    }
    if (msg.type === "host.loginShell") {
      applyLoginShellRefresh(msg.data);
      return;
    }
    if (msg.type === "host.githubToken") {
      seedGithubToken(typeof msg.token === "string" ? msg.token : null);
      this.primeGithubLogin();
      this.pullRequests?.watch.connectionChanged();
      return;
    }
    if (msg.type === "host.providerCredentials") {
      if (seedProviderCredentials(msg.credentials)) {
        if (typeof msg.requestId === "string" && /^[0-9a-f-]{36}$/i.test(msg.requestId)) {
          this.publishPrivateHostControl(`${JSON.stringify({ type: "engine.providerCredentialsApplied", requestId: msg.requestId })}\n`);
        }
        void this.agents.refreshRegistry().catch(() => {});
      }
      return;
    }
    if (msg.type === "host.agentControlAvailability") {
      // Control tools read this when they admit, route and run a call, so an
      // agent that starts after the confirmation sees the new rollout.
      const availability = readAgentControlAvailability(msg.availability);
      if (availability) {
        setAgentControlAvailability(availability);
        if (typeof msg.requestId === "string" && /^[0-9a-f-]{36}$/i.test(msg.requestId)) {
          this.publishPrivateHostControl(`${JSON.stringify({ type: "engine.agentControlAvailabilityApplied", requestId: msg.requestId })}\n`);
        }
      }
      return;
    }
    if (msg.type === "host.githubCredential") {
      seedGithubCredential(
        msg.credential && typeof msg.credential === "object"
          ? (msg.credential as never)
          : null,
        msg.method === "gh-cli" ||
          msg.method === "github-app" ||
          msg.method === "pat"
          ? msg.method
          : null,
      );
      // A host that predates the field keeps agents on the Zeros method.
      setAgentGitCredentials(msg.agentCredentials === "own" ? "own" : "zeros");
      this.primeGithubLogin();
      this.pullRequests?.watch.connectionChanged();
      return;
    }
    if (msg.type === MCP_VAULT_SEED_TYPE) {
      if (this.independent && (this.pendingVaultRevision !== undefined || this.vaultTransactionCount)) {
        // The last desktop may have left before confirming its encrypted write.
        // Only an acknowledgement for this exact revision makes its seed authoritative.
        this.scheduleVaultPersist();
        this.markMcpVaultSeeded();
        return;
      }
      // The host's durable OAuth vault (safeStorage), pushed at boot. Apply now if
      // the vault exists; otherwise buffer until ensureMcpVault() creates it (the
      // seed can arrive before the gateway starts). Never echoed back — restore is
      // not a write (the host is already the source).
      const data: VaultSnapshot =
        msg.data && typeof msg.data === "object" && !Array.isArray(msg.data)
          ? (msg.data as VaultSnapshot)
          : {};
      // An empty seed only says nothing is stored; it must not drop what this engine already minted.
      if (this.mcpVault) {
        // Restoring an identical snapshot advances the revisions held by
        // retained OAuth providers and would invalidate a live connection.
        if (Object.keys(data).length && (!this.independent || !isDeepStrictEqual(this.mcpVault.snapshot(), data)))
          this.mcpVault.restore(data);
        // A save from before this may still be on its way; what was restored has to follow it.
        if (this.pendingVaultRevision !== undefined) this.pendingVaultRevision = ++this.vaultRevision;
      } else this.mcpVaultSeed = data;
      this.markMcpVaultSeeded();
    }
  }

  // ── Port File ──────────────────────────────────────────

  private writePortFile(port: number): void {
    try {
      const dir = engineRuntimeDir(this.root);
      fs.mkdirSync(dir, { recursive: true });
      // The engine bootstrap manifest, in the app-data dir keyed per repo — NOT
      // `<root>/.zeros` in the served repo anymore. It contains discovery and
      // ownership metadata only. The loopback bearer deliberately never lands
      // on disk: Electron already owns it and gives it to the renderer over
      // trusted IPC, while coding agents must have no way to recover it.
      // `pid` lets a reader spot a dead engine; `root` is for reverse-lookup.
      const manifest = {
        pid: process.pid,
        ownerBootId: this.ownerBootId,
        port,
        // Bind the host's readiness/watchdog probes to THIS exact engine boot,
        // not merely to any process that returns `{status:"ok"}` on the port.
        instance: this.local.instanceNonce,
        protocolVersion: PROTOCOL_VERSION,
        root: this.root,
        startedAt: new Date().toISOString(),
      };
      fs.writeFileSync(
        path.join(dir, "engine.json"),
        JSON.stringify(manifest),
        {
          encoding: "utf-8",
          mode: 0o600,
        },
      );
    } catch (err) {
      console.error("[Zeros] Failed to write engine manifest:", err);
    }
    // One-time: clear the legacy runtime files this engine used to drop into the
    // served repo's `.zeros/`, so already-opened repos get cleaned up on boot.
    this.sweepLegacyDotZeros();
  }

  private removePortFile(): void {
    try {
      const manifest = path.join(engineRuntimeDir(this.root), "engine.json");
      if (fs.existsSync(manifest)) fs.unlinkSync(manifest);
    } catch {
      // Ignore cleanup errors
    }
  }

  /** One-time migration of the legacy `<root>/.zeros/{.port,.token,.busy}` the
   *  engine used to write into the served repo. Removes ONLY those runtime files
   *  and rmdir's `.zeros` if nothing else remains — never `.zeros/attachments`
   *  (old chats still reference those paths; new ones go to `.context/`) nor a
   *  user-committed `setup.sh`. Best-effort; no-ops once the repo is clean. */
  private sweepLegacyDotZeros(): void {
    try {
      const root = fs.realpathSync(this.root);
      const parent = openBoundedDirectorySync(root);
      try {
        const legacy = openBoundedDirectorySync(path.join(root, ".zeros"));
        try {
          for (const f of [".port", ".token", ".busy"]) {
            try { fs.unlinkSync(path.join(legacy.path, f)); }
            catch { /* Missing or changed entries remain untouched. */ }
          }
        } finally { legacy.close(); }
        // rmdir never follows the final symlink and the parent stays pinned.
        try { fs.rmdirSync(path.join(parent.path, ".zeros")); }
        catch { /* Preserve non-empty directories, replacements and links. */ }
      } finally { parent.close(); }
    } catch {
      /* best-effort */
    }
  }
}
