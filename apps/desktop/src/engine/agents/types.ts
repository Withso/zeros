// ──────────────────────────────────────────────────────────
// Agent runtime — common types
// ──────────────────────────────────────────────────────────
//
// AgentAdapter is the contract every per-CLI adapter implements. The
// gateway multiplexes adapters behind a single surface so the
// WebSocket wire protocol is consistent across every CLI.
//
// Wire shapes are owned in @zeros/protocol/agent-events (the portable wire
// contract) and shared by every process (type-only — erased at compile time).
//
// ──────────────────────────────────────────────────────────

import type {
  AgentConfigurationProvenance,
  AgentGoal,
  AgentGoalStatus,
  AgentMemorySettings,
  AgentProviderQuota,
  AvailableCommand,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
  QuestionAnswer,
  QuestionOption,
  QuestionOutcome,
  QuestionRequest,
  QuestionResponse,
  QuestionSpec,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionMode,
  SessionNotification,
  StopReason,
  TurnUsage,
} from "@zeros/protocol/agent-events";
import type { ProviderBinaryCause } from "@zeros/protocol/provider-notice-policy";
import type { ExecutionId, ProviderBinding } from "@zeros/protocol/identities";
import type {
  AccountDetails,
  SteerOutcome,
} from "@zeros/protocol/messages";
import type {
  ExecutionBoundaryPortsSnapshot,
  ExecutionBoundaryStatus,
} from "@zeros/protocol/containment";
import type { ExecutionBoundary, PreparedBoundary } from "./containment/types";
import type { BoundaryPreviewGatewayFactory } from "./containment/preview-gateway";

// ── Failure taxonomy ─────────────────────────────────────
//
// Mirrors BridgeAgentFailure in apps/desktop/src/renderer/platform/bridge/messages.ts. Kept name-
// compatible so the UI continues to route on `kind` without changes.

export type AgentFailureKind =
  | "timeout"
  | "auth-required"
  /** Native account verification or cloud credential setup requires user
   * action, not a Claude sign-in, model fallback, or automatic prompt replay. */
  | "verification-required"
  | "cloud-credentials-unavailable"
  | "subprocess-exited"
  | "protocol-error"
  | "transport-closed"
  /** The caller lost a local conversation-bind race to a newer create/load or
   *  to an explicit close. The provider conversation is still valid; callers
   *  must not discard its durable binding or cold-start a replacement. */
  | "lifecycle-superseded"
  /** Provider/account throttling, or an overloaded Codex server. Terminal for
   *  this send (we do not amplify a 429 with an immediate automatic replay),
   *  but the composer stays usable and the UI presents calm retry-later copy. */
  | "rate-limited"
  /** The kernel fence was installed, but the exact execution's asynchronous
   * behavioral proof failed. That process tree is stopped; sibling executions
   * and app-core/auth state remain untouched. */
  | "design-protection-failed"
  /** The persisted session
   *  identifier is gone from disk — most often because the agent's
   *  CLI deleted/cleaned up its rollout/session JSONL between
   *  Zeros sessions. Codex emits "thread/resume failed: no rollout
   *  found"; Claude logs "session not found"; the user can't resume
   *  this chat with this agent. UI shows a "Session expired" pill
   *  above the composer + disables input until the user resets. */
  | "session-expired";

export type AgentFailureStage =
  | "initialize"
  | "newSession"
  | "loadSession"
  | "forkSession"
  | "prompt"
  | "cancel"
  | "stopBackgroundTask"
  | "readBackgroundTaskOutput"
  | "setMode";

export interface AgentFailure {
  providerCode?: string;
  kind: AgentFailureKind;
  message: string;
  stage?: AgentFailureStage;
  agentId?: string;
  /** User-actionable next step, written for the END USER (not logs). The
   *  renderer suppresses technical `message` detail from toasts; when a
   *  classifier can name the fix (e.g. the cursor host crash-loop guard),
   *  it sets `advice` and the toast shows it as the description. */
  advice?: string;
  /** Epoch ms when a provider rate limit resets, when the provider said. */
  retryAt?: number;
  /** Epoch ms when the person's own usage limit resets, when the provider said. */
  limitResetsAt?: number;
  /** Set only where the adapter has evidence the provider runtime itself
   * failed, so an override binary can be named without guessing from `kind`. */
  runtimeCause?: ProviderBinaryCause;
  exit?: {
    code: number | null;
    signal: string | null;
    stderrTail: string;
  };
}

export class AgentFailureError extends Error {
  readonly failure: AgentFailure;
  declare readonly rawMessage?: string;
  constructor(failure: AgentFailure, rawMessage?: string) {
    super(failure.message);
    this.name = "AgentFailureError";
    this.failure = failure;
    // The engine explicitly retains this for diagnostics. Generic error serialization is public copy.
    if (rawMessage !== undefined) Object.defineProperty(this, "rawMessage", { value: rawMessage });
  }
}

// ── Gateway-facing event channel ─────────────────────────
//
// Every adapter emits into this channel. The gateway translates to
// AGENT_* wire messages and broadcasts over the WebSocket.

/** One streamed piece of a tool call's arguments, before the provider
 * finishes the call's input. Engine-local and transient: it is never routed to
 * clients or persisted, and the transcript keeps its complete-input contract. */
export interface AgentToolInputEvent {
  /** Provider-native tool call id. */
  nativeToolId: string;
  /** Zeros transcript tool call id, when already minted. */
  toolCallId?: string;
  name: string;
  /** Native parent for subagent calls. */
  parentToolUseId?: string;
  phase: "start" | "delta" | "stop";
  chunk?: string;
}

export interface AgentGatewayEvents {
  onSessionUpdate: (agentId: string, notification: SessionNotification) => void;
  /** Optional observer of streamed tool arguments (see AgentToolInputEvent). */
  onToolInput?: (
    agentId: string,
    sessionId: string,
    event: AgentToolInputEvent,
  ) => void;
  /** Engine-authoritative status for the exact live execution. Contains only
   * stable categories and counts, never paths, endpoints, refs, or errors. */
  onBoundaryStatusChanged?: (
    agentId: string,
    executionId: string,
    status: ExecutionBoundaryStatus,
  ) => void;
  /** Engine-authoritative, owner-routed listener snapshot. It contains no host
   * endpoint, policy token, generation, or raw discovery error. */
  onBoundaryPortsChanged?: (
    agentId: string,
    executionId: string,
    snapshot: ExecutionBoundaryPortsSnapshot,
  ) => void;
  /** Local-desktop account diagnostic. The engine never routes this through a
   * session owner or relay because quotas apply to the host provider account. */
  onProviderQuotaUpdated?: (
    agentId: string,
    quota: AgentProviderQuota | null,
  ) => void;
  onPermissionRequest: (
    agentId: string,
    permissionId: string,
    request: RequestPermissionRequest,
  ) => void;
  /** A pending permission no longer has a live engine resolver. This receipt
   * lets the renderer evict/advance its single-card helper approval queue. */
  onPermissionSettled?: (
    agentId: string,
    permissionId: string,
    sessionId: string,
  ) => void;
  /** A blocking user-input question (twin of onPermissionRequest). */
  onQuestionRequest: (
    agentId: string,
    questionId: string,
    request: QuestionRequest,
  ) => void;
  /** A pending question settled engine-side (response timeout, turn abort, or
   *  an answer from another client). Lets the renderer evict a parked card
   *  whose resolver is gone and stamp the record "skipped". Optional so test
   *  harness event stubs don't all need it; adapters call it defensively. */
  onQuestionSettled?: (
    agentId: string,
    questionId: string,
    sessionId: string,
    outcome: QuestionOutcome,
  ) => void;
  onAgentStderr: (agentId: string, line: string) => void;
  onAgentExit: (
    agentId: string,
    code: number | null,
    signal: NodeJS.Signals | string | null,
    /** Present when the exit belongs to a single session (Codex: one
     *  app-server child per chat). Lets the renderer scope the
     *  "reconnecting" flip to that chat instead of the whole agent. */
    sessionId?: string | null,
  ) => void;
}

// ── MCP server registration (matches current AgentSessionManager API) ─

/** One MCP server Zeros registers with every agent. A discriminated union over
 *  `stdio` (a local subprocess), `http` (Streamable HTTP), and `sse`
 *  (HTTP with a separate server-sent event stream). Secrets never live here — `env`
 *  values + header values are non-secret or reference env-var names; real
 *  credentials stay in the keychain. */
export type McpServerRegistration =
  | {
      name: string;
      transport: "stdio";
      command: string;
      /** Server process folder; relative paths resolve against the chat workspace. */
      cwd?: string;
      args?: string[];
      env?: Record<string, string>;
      /** Server variable → opaque session environment reference; never a value. */
      envFromEnv?: Record<string, string>;
      /** Native vault identity; never serialized into provider configuration. */
      credentialKey?: string;
      listenUrl?: string;
    }
  | McpRemoteServerRegistration<"http">
  | McpRemoteServerRegistration<"sse">;

/** Keep distinct discriminants so transport-specific grants can use Extract. */
export interface McpRemoteServerRegistration<T extends "http" | "sse"> {
  name: string;
  transport: T;
  url: string;
  headers?: Record<string, string>;
  /** HTTP header name -> session environment variable name. This keeps
   * short-lived capabilities out of provider argv/config literals while
   * still allowing providers that support env-backed MCP headers to use
   * their native mechanism. Adapters without that mechanism materialize
   * the value only in their in-memory SDK options. */
  headersFromEnv?: Record<string, string>;
  /** Provider wait for one tool call. Only Codex has a short default (60 s);
   * other providers already wait for the server. */
  toolTimeoutSec?: number;
  /** Engine-registered servers that make their own allow/deny decision (Zeros
   * Local, computer, browser and simulator use) skip the provider's per-call
   * approval. Never set from user or repository configuration. */
  defaultToolsApproval?: "approve";
  /** Served by a Zeros per-server gateway route, which also serves a
   * schema dialect (`?schema=re2`) for agents that need one. Never set from
   * user or repository configuration. */
  zerosRoute?: true;
  /** The server's own registration, kept for a provider that cannot take an
   * HTTP server: it launches this directly instead, and says why. */
  direct?: McpServerRegistration;
}

// ── Gateway construction shape (drop-in with AgentSessionManager) ──

export interface AgentGatewayOptions {
  setupNotice?: (sessionId: string, turnId: string) => string;
  /** Only the Local desktop engine owns these clocks. */
  localRuntimeIdle?: (executionId: string, resumeId: string) => boolean;
  localRuntimeClocks?: import("./local-runtime-idle").LocalRuntimeClocks;
  projectRoot: string;
  events: AgentGatewayEvents;
  /** Production injects the engine-wide actor router: Code runs on the native
   * host. Composer mode does not select an execution backend. */
  executionBoundary?: ExecutionBoundary;
  /** Browser-preview ingress. Local sessions use loopback. */
  previewGatewayFactory?: BoundaryPreviewGatewayFactory;
  /** Engine-owned product tools, scoped to one native Code execution. */
  sessionToolFactory?: import("./session-tools").AgentSessionToolFactory;
  /** See AgentAdapterContext.personAnswersPermissions. */
  personAnswersPermissions?: boolean;
  /** Set only by a remote host running sessions for a controller; absent for Local. */
  hostPolicy?: import("./host-policy").AgentHostPolicy;
  /** See AgentAdapterContext.cursorHost. */
  cursorHost?: AgentAdapterContext["cursorHost"];
}

// ── AgentAdapter — the per-CLI contract ──────────────────
//
// One instance per agent id, lives for the engine's lifetime. Each
// adapter owns any number of concurrent sessions; session state is
// internal to the adapter.

export interface AgentAdapterContext {
  /** Only the Local desktop engine owns these clocks. */
  localRuntimeIdle?: (executionId: string, resumeId: string) => boolean;
  localRuntimeClocks?: import("./local-runtime-idle").LocalRuntimeClocks;
  projectRoot: string;
  /** Private host-selected authentication identity for account-scoped caches.
   * Never serialize or log this fingerprint. */
  authenticationContext?: () => string;
  /** MCP servers to register with the agent (passed via agent-specific config). */
  mcpServers: McpServerRegistration[];
  /** Exact-endpoint revision of an engine-owned MCP catalog, if any. Read
   * lazily; an empty published catalog still matters to existing sessions. */
  mcpCatalogRevision?: (server: McpServerRegistration) => string | undefined;
  /** Per-session state directory root. Adapter-owned subdirs inside. */
  sessionDirRoot: string;
  /** Emit events up to the gateway. */
  emit: AgentGatewayEvents;
  /** Gateway approvals can block a turn outside the provider process. */
  watchToolApprovals?: (executionId: string, listener: (waiting: boolean) => void) => () => void;
  /** Every onPermissionRequest reaches a person. Providers may then ask about calls their own safety check could
   * not judge. Hosts that answer prompts automatically leave this unset. */
  personAnswersPermissions?: boolean;
  /** A remote host's sessions, whatever mode they run in: they stay in their own checkout. */
  onHost?: true;
  /** Set only for a remote host's sessions: what the provider's own sandbox
   * must hide from its commands (AgentHostPolicy.sandboxDenied). Absent for
   * Local, and for a host's session in a mode without it, whose sessions
   * keep each provider's ordinary sandbox modes. */
  hostSandboxDenied?: () => readonly string[];
  /** What Claude's sandbox lets its commands read in there all the same (AgentHostPolicy.sandboxShown). */
  hostSandboxShown?: () => readonly string[];
  /** Whether Claude's own rules decide what this session asks about on a host without a sandbox for it, as in Local. Asked for each call. */
  hostOwnRules?: (sessionId: string) => boolean;
  /** The files a Cursor session host runs, named by a remote host for the
   * SDK entry a session was given; unset, Cursor finds them as Local does. */
  cursorHost?: (sdkEntry?: string) => import("./adapters/cursor-sdk/host/host-client").CursorHostFiles | undefined;
}

export type AgentRole = "code";

/** Semantic write territory for one Code session. Native Code execution keeps
 * its normal host authority; these paths drive Design recognition, lifecycle
 * checks, and the Code-agent instruction rather than an OS write fence. */
export interface AgentWriteCapabilities {
  workspace: "write";
  deniedPaths: readonly string[];
}

/** Filesystem territory attached to one Code session. It is intentionally
 * independent of workspace `viewMode`: switching UI surfaces never changes a
 * running process's role or selects a different execution backend. */
export interface AgentFilesystemTerritory {
  agentRole: AgentRole;
  workspaceRoot: string;
  /** Active Design document used for orientation and Design-surface identity. */
  designDirectory: string;
  /** Every recognized Design document covered by the Code-agent behavioral
   * contract. Kept explicit so lifecycle reconciliation can compare semantic
   * territory without guessing which denied path is Design, Git, or policy. */
  protectedDesignDirectories: readonly string[];
  /** Files that decide whether those folders are recognized as Design: repo
   * `.zeros` settings plus each folder's canvas marker. Host parity leaves the
   * committed settings native so tree-level Git can update them; sticky engine
   * recognition prevents an edit from de-registering an existing Design root,
   * while the marker remains unwritable inside that root. Kept explicit for
   * lifecycle comparison and Design identity checks. */
  designRecognitionPaths: readonly string[];
  /** Complete semantic Design protection set discovered for this Code
   * territory and qualified contained policies. Canonical Git metadata
   * remains writable to a native Code actor. */
  writeCapabilities: AgentWriteCapabilities;
}

/** Provider-native browser capability for one agent session: Claude Code's
 * official Chrome integration through the Agent SDK, when the user chose it.
 * Codex and Cursor use the Zeros browser tools; Codex's built-in browser
 * plugins are disabled on every thread. This descriptor never contains tool
 * definitions or an execute callback, so adapters cannot turn it into a Zeros
 * MCP/custom-tool namespace. */
export type AgentBrowserUse = {
  readonly kind: "claude-agent-sdk";
};

/** Narrow, engine-owned capability ports. The gateway consumes these product
 * domains rather than reaching into a provider's generic protocol surface.
 * Optional direct members on AgentAdapter remain as a compatibility shim while
 * existing adapters migrate; resolveAgentCapabilityPorts is the only engine
 * entry point that may read those legacy members. */
export interface AgentConversationCapabilityPort {
  forkProviderBinding?(opts: {
    providerBinding: ProviderBinding;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<{ providerBinding: ProviderBinding }>;
}

export interface AgentBrowserCapabilityPort {
  /** This harness has an official browser session channel. The marker is
   * needed for session-start-bound providers such as Codex, which require no
   * separate mid-session update operation. */
  readonly nativeSession: true;
  updateUse?(opts: {
    sessionId: string;
    browserUse?: AgentBrowserUse;
  }): Promise<void> | void;
}

export interface AgentBackgroundWorkCapabilityPort {
  stopTask?(opts: { sessionId: string; taskId: string }): Promise<void>;
  /** Read-only tail of one background task's output. */
  readTaskOutput?(opts: { sessionId: string; taskId: string }): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput>;
  /** Work owned by the current native process and whether this send reuses it. */
  promptAdmission?(opts: { sessionId: string; browserEnabled: boolean; /** As if the session already ran in this mode. */ modeId?: string }): "reuse" | "restart" | undefined;
}

/** What is still at work in a session of all that began since `begin`. */
export interface StartedSince {
  /** The agent itself, on a turn or on a run of its own. */
  running: boolean;
  /** `agent`: something that takes steps of its own or wakes the agent, such as a subagent or a monitor. `command` does neither. */
  work: "none" | "command" | "agent";
}

/** A session that asks before each step for a while, whatever its chat's own mode is. */
export interface AgentEachStepCapabilityPort {
  begin(opts: { sessionId: string }): Promise<void> | void;
  end(opts: { sessionId: string }): void;
  since?(opts: { sessionId: string }): StartedSince;
}

export interface AgentTurnControlCapabilityPort {
  steer?(opts: { sessionId: string; prompt: ContentBlock[]; gatewayPrefixLength?: number; sendNow?: boolean }): Promise<SteerOutcome | void>;
  setMode?(opts: { sessionId: string; modeId: string }): Promise<void>;
  compactContext?(opts: { sessionId: string }): Promise<void>;
}

/** The host's current provider connection for one live Local execution. */
export interface ProviderCredentialUpdate {
  sessionId: string;
  /** Every provider credential variable this update owns. A name in `keys`
   * but absent from `env` is removed from the execution's environment. */
  keys: readonly string[];
  env: Readonly<Record<string, string>>;
  cliBinary?: string;
  /** Private account identity for account-scoped caches. Never logged. */
  authenticationContext: string;
}

export interface AgentRuntimeConfigurationCapabilityPort {
  setConfigOption?(opts: { sessionId: string; configId: string; value: string | boolean; revision?: number }): Promise<{ configOptions: import("@zeros/protocol/agent-events").AgentSessionConfigOption[]; configRevision: number }>;
  setModel?(opts: { sessionId: string; model: string }): Promise<void>;
  updateConfig?(opts: {
    sessionId: string;
    env: Record<string, string>;
  }): Promise<void>;
  /** Local only: adopt a changed API key, CLI login or saved account without
   * a reconnect. A running turn keeps the process it started with; the next
   * turn runs under the new connection and resumes the same provider
   * conversation. */
  updateCredentials?(opts: ProviderCredentialUpdate): Promise<void>;
}

export interface AgentInteractionCapabilityPort {
  respondToPermission?(opts: {
    permissionId: string;
    response: RequestPermissionResponse;
  }): boolean | void;
  respondToQuestion?(opts: {
    questionId: string;
    response: QuestionResponse;
    nativeRequestId?: string;
  }): boolean;
}

export interface AgentAccountCapabilityPort {
  validateApiKey?(
    apiKey: string,
    opts?: {
      cwd: string;
      env?: Record<string, string>;
      executionBoundary?: PreparedBoundary;
    },
  ): Promise<{ ok: boolean | null; error?: string }>;
  getAccountInfo?(opts?: {
    liveOnly?: boolean;
    env?: Record<string, string>;
    executionBoundary?: PreparedBoundary;
  }): Promise<AccountDetails | null>;
  readQuota?(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentProviderQuota | null>;
}

export interface AgentConfigurationCapabilityPort {
  manageProviders?(opts: { cwd: string; env?: Record<string, string>; cliBinary?: string; executionBoundary?: PreparedBoundary },
    command: import("@zeros/protocol/codex-providers").CodexProviderCommand,
    handoff?: import("./adapters/codex/provider-device").DeviceHandoff): Promise<import("@zeros/protocol/codex-providers").ProviderResult>;
  readProvenance(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentConfigurationProvenance>;
}

export interface AgentMemoryCapabilityPort {
  readSettings(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<AgentMemorySettings>;
  updateSettings(opts: {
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
  }): Promise<AgentMemorySettings>;
  reset(opts: {
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    executionBoundary?: PreparedBoundary;
  }): Promise<void>;
}

export interface AgentGoalCapabilityPort {
  get(opts: { sessionId: string }): Promise<AgentGoal | null>;
  set(opts: {
    sessionId: string;
    origin?: "user";
    update: {
      objective?: string;
      status?: AgentGoalStatus;
      tokenBudget?: number | null;
    };
  }): Promise<AgentGoal>;
  clear(opts: { sessionId: string; origin?: "user" }): Promise<void>;
}

export interface AgentSafetyCapabilityPort {
  retryDeniedAction(opts: {
    sessionId: string;
    retryId: string;
  }): Promise<void>;
}

export interface AgentSessionToolsCapabilityPort {
  inventory?(opts: {
    sessionId: string;
  }): Promise<import("@zeros/protocol/agent-extensions").SessionToolsInventorySnapshot>;
  list(opts: {
    sessionId: string;
  }): Promise<import("@zeros/protocol/agent-extensions").SessionToolsSnapshot>;
  authenticate?(opts: {
    sessionId: string;
    toolId: string;
  }): Promise<{ authorizationUrl: string }>;
}

export interface AgentCapabilityPorts {
  readonly sessionTools?: AgentSessionToolsCapabilityPort;
  readonly extensions?: {
    list(opts: {
      category: import("@zeros/protocol/agent-extensions").ExtensionCategory;
      cwd: string;
      scope?: "user" | "repo";
      env?: Record<string, string>;
      cliBinary?: string;
      executionBoundary?: PreparedBoundary;
    }): Promise<
      import("@zeros/protocol/agent-extensions").ExtensionInventory | null
    >;
  };
  readonly conversation?: AgentConversationCapabilityPort;
  readonly browser?: AgentBrowserCapabilityPort;
  readonly backgroundWork?: AgentBackgroundWorkCapabilityPort;
  readonly eachStep?: AgentEachStepCapabilityPort;
  readonly turnControl?: AgentTurnControlCapabilityPort;
  readonly runtimeConfiguration?: AgentRuntimeConfigurationCapabilityPort;
  readonly interaction?: AgentInteractionCapabilityPort;
  readonly account?: AgentAccountCapabilityPort;
  readonly configuration?: AgentConfigurationCapabilityPort;
  readonly memory?: AgentMemoryCapabilityPort;
  readonly goal?: AgentGoalCapabilityPort;
  readonly safety?: AgentSafetyCapabilityPort;
}

/** Observed native boundaries only; dispatch/enqueue is not a native receipt. */
export type NativePromptStage = "native_write" | "native_acceptance_ack" | "sdk_run_created";
/** Output from the original native foreground run, never a generic session
 * notification relabeled as the current turn. Observation grants no authority. */
export type NativePromptOutputKind = "text" | "tool";

export interface AgentAdapter {
  readonly agentId: string;

  /** Preferred adapter surface for optional product behavior. Explicit ports
   * take precedence over same-named legacy methods during migration. */
  readonly capabilityPorts?: AgentCapabilityPorts;

  /** Receives the count of engine-authored leading blocks so advertised slash
   * commands can use the native command channel without treating user text as instructions. */
  readonly acceptsGatewayPrefixLength?: boolean;

  /** Declares that this adapter delivers Zeros' first-turn system instruction
   *  over the agent's NATIVE instruction channel (e.g. Codex
   *  `thread/start.developerInstructions`) when the gateway passes
   *  `systemInstruction` to newSession/loadSession. The gateway then skips the
   *  in-band <system_instruction> block it would otherwise prepend to the
   *  first user prompt — the native channel survives compaction and never
   *  masquerades as user speech. Absent/false → mechanism A (in-band). */
  readonly nativeSystemInstruction?: boolean;

  /** One-time prep (probe version, boot the SDK/app-server runtime, etc.). */
  initialize(): Promise<InitializeResponse>;

  /** Read metadata for an existing execution without starting a native process.
   * Cloud account catalogs must not populate provider-wide Local metadata. */
  discoverProviderModels?(launch: Parameters<AgentAdapter["newSession"]>[0]): Promise<import("@zeros/protocol/agent-events").AdvertisedModel[]>;
  initializeSession?(sessionId: string): Promise<InitializeResponse>;

  /** Start a new session. Returns the session metadata the UI needs.
   *  `cliBinary` overrides the registry-declared command for this
   *  session only (Settings → Providers → Advanced); omit to use the
   *  default from PATH. `mcpServers` is the per-session MCP registry the
   *  gateway resolved for this cwd (user + repo + workspace layers, RCE-gated);
   *  omit to fall back to the adapter's global `ctx.mcpServers`.
   *  `systemInstruction` is the assembled first-turn instruction body — passed
   *  ONLY to adapters declaring `nativeSystemInstruction` (see above). */
  newSession(opts: {
    /** Private authentication fingerprint captured before admission awaits. */
    authenticationContext?: string;
    /** Zeros-owned ephemeral route. Gateway always supplies this; optional only
     * for direct adapter test/back-compat callers. */
    executionId?: ExecutionId;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    browserUse?: AgentBrowserUse;
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    /** Zeros-owned outer process boundary. Adapters must route every process
     * root they create for this execution through it. */
    executionBoundary?: PreparedBoundary;
  }): Promise<{ session: NewSessionResponse; initialize: InitializeResponse }>;

  /** Resume a prior provider binding into a fresh Zeros execution.
   * `systemInstruction` as in newSession —
   *  native-channel adapters attach it on resume too (refreshes the thread's
   *  instructions, and covers the degraded resume-→-fresh-thread fallback,
   *  whose new thread would otherwise have no orientation at all). */
  loadSession(opts: {
    hasLocalTranscript?: boolean;
    /** Private authentication fingerprint captured before admission awaits. */
    authenticationContext?: string;
    executionId?: ExecutionId;
    providerBinding?: ProviderBinding;
    /** @deprecated Pre-identity-model locator accepted during migration. */
    sessionId?: string;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    browserUse?: AgentBrowserUse;
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<LoadSessionResponse>;

  /** Fork one durable provider conversation reference. This operation creates
   * no Zeros execution and owns no product chat lifecycle; the engine attaches
   * the returned opaque binding to a destination conversation it created
   * separately. Optional because not every provider exposes native fork. */
  forkProviderBinding?(opts: {
    providerBinding: ProviderBinding;
    cwd: string;
    env?: Record<string, string>;
    cliBinary?: string;
    mcpServers?: McpServerRegistration[];
    designSkill?: boolean;
    systemInstruction?: string;
    territory?: AgentFilesystemTerritory;
    executionBoundary?: PreparedBoundary;
  }): Promise<{ providerBinding: ProviderBinding }>;

  /** List resumable sessions the CLI knows about. */
  listSessions(opts: {
    cwd?: string;
    cursor?: string | null;
    /** Provider-backed discovery is a code actor too. The gateway supplies a
     * fresh one-shot boundary; direct adapter tests may omit it. */
    env?: Record<string, string>;
    executionBoundary?: PreparedBoundary;
  }): Promise<ListSessionsResponse>;

  /** Send a turn. Streaming events fan out via emit.onSessionUpdate. */
  prompt(opts: {
    sessionId: string;
    /** Stable Zeros-owned turn identity. Harness adapters may hash/project it
     * into a native idempotency token; they must not treat it as provider
     * session identity. Older/internal callers may omit it. */
    turnId?: string;
    prompt: ContentBlock[];
    /** Set only by the gateway, after it has assembled the outgoing prompt. */
    gatewayPrefixLength?: number;
    /** Trusted nonblocking observer. Adapters may ignore it. Carries no native
     * identity, payload, credentials or clock values. */
    onNativePromptStage?: (stage: NativePromptStage) => void;
    /** Optional original arrival sample from this engine process's monotonic
     * performance clock, retained when ownership is proved after the frame. */
    onNativeOutput?: (kind: NativePromptOutputKind, receivedAtMs?: number) => void;
  }): Promise<{ stopReason: StopReason; response: PromptResponse }>;

  /** Reconcile a provider-owned, process-scoped browser capability before a
   * turn. Claude uses this to stage the current `--chrome`/`--no-chrome`
   * choice on a cold execution whose durable binding does not exist yet.
   * Optional because Codex binds its native Browser plugin at thread start and
   * Cursor exposes no native browser contract. */
  updateBrowserUse?(opts: {
    sessionId: string;
    browserUse?: AgentBrowserUse;
  }): Promise<void> | void;

  /** Abort the current turn. A foreground prompt may still be in engine preparation. */
  cancel(opts: { sessionId: string; foregroundPrompt?: boolean }): Promise<void>;

  /** Stop one provider-owned background task without interrupting the parent
   * turn or sibling work. Optional for providers with no background-task API. */
  stopBackgroundTask?(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<void>;

  /** Read the end of one background task's output without a turn. Optional. */
  readBackgroundTaskOutput?(opts: {
    sessionId: string;
    taskId: string;
  }): Promise<import("@zeros/protocol/messages").BackgroundTaskOutput>;

  /** Offer input to a running turn without cancelling it. A native receipt
   * establishes delivered/queued/interrupted; local enqueue alone is not an
   * acknowledgement. Idle or rejected-before-submission input returns queued.
   * Only adapters advertising agentCapabilities.steering implement this.
   * Legacy adapters returning void retain their delivered-ack behavior.
   * `sendNow`: this message may move what holds up the turn to the background;
   * adapters that can't do that ignore it. */
  steer?(opts: { sessionId: string; prompt: ContentBlock[]; gatewayPrefixLength?: number; sendNow?: boolean }): Promise<SteerOutcome | void>;

  /** Switch session mode (e.g. plan/default/accept-edits). */
  setMode?(opts: { sessionId: string; modeId: string }): Promise<void>;

  /** Run a real context compaction on the live session.
   *  Codex → `thread/compact/start`; progress streams back as the
   *  contextCompaction item (the two-state transcript row). Optional —
   *  Claude compacts via its CLI-native `/compact` prompt instead, and
   *  Cursor's SDK has no compaction call. */
  compactContext?(opts: { sessionId: string }): Promise<void>;

  /** Check a provider API key against the vendor's backend with a cheap
   *  authenticated call (Settings → Providers → Save-time validation).
   *  Tri-state result: ok=true accepted, ok=false REJECTED (401/403),
   *  ok=null inconclusive (network error — caller saves normally).
   *  Optional — only API-key-only adapters (Cursor) implement it. The key
   *  must never be logged or stored by the implementation. */
  validateApiKey?(
    apiKey: string,
    opts?: {
      cwd: string;
      env?: Record<string, string>;
      /** Save-time validation must not create a shared/global provider host. */
      executionBoundary?: PreparedBoundary;
    },
  ): Promise<{ ok: boolean | null; error?: string }>;

  /** Change the model of a LIVE session without rebuilding it. Optional —
   *  only the Claude SDK adapter implements it today (`query.setModel`).
   *  Adapters that bake the model into session-creation env simply omit
   *  this; the model choice then applies on the next session instead. */
  setModel?(opts: { sessionId: string; model: string }): Promise<void>;

  /** Apply a mid-session config change (effort / fast / ultracode /
   *  additionalDirectories / allow-deny / maxTurns) to a LIVE session
   *  without rebuilding it. The new values arrive as the full composer
   *  env map (the same `ZEROS_*` encoding session-creation uses), so the
   *  adapter decodes whichever knobs it honours. Optional — only the
   *  Claude SDK adapter implements it today; adapters that bake config
   *  into session-creation env simply omit this and the change applies on
   *  the next session instead. */
  updateConfig?(opts: {
    sessionId: string;
    env: Record<string, string>;
  }): Promise<void>;

  /** Respond to a permission prompt the adapter previously raised. Optional:
   * adapters without a host-answerable permission channel must omit it rather
   * than provide a no-op. Compatibility member; gateway code uses the
   * interaction capability port. */
  respondToPermission?(opts: {
    permissionId: string;
    response: RequestPermissionResponse;
  }): boolean | void;

  /** Answer a blocking user-input question the adapter previously raised.
   *  Optional — only adapters with a blocking question channel implement it
   *  (Claude via onUserDialog/canUseTool, Codex via requestUserInput).
   *
   *  `nativeRequestId` is the vendor correlation id off the original
   *  QuestionRequest — the FALLBACK resolver key when `questionId` misses
   *  (an SDK replay/session rebuild minted a fresh questionId while the
   *  renderer deduped and kept the original). Returns true when a pending
   *  question was found and settled — the gateway logs an unhandled answer
   *  so a dropped one is never silent. */
  respondToQuestion?(opts: {
    questionId: string;
    response: QuestionResponse;
    nativeRequestId?: string;
  }): boolean;

  /** Tear down a SINGLE session's resources (subprocess / server child /
   *  SDK agent + session dir) without disposing the whole
   *  adapter. Called by the gateway when a chat tab is closed. Optional —
   *  adapters that hold no per-session resources can omit it; the gateway
   *  still clears its routing maps. Must be idempotent (a no-op for an
   *  unknown id). */
  disposeSession?(sessionId: string): Promise<void>;

  /** Read the signed-in account's details (provider / plan / org / email)
   *  for the Providers panel's connection block. Optional — only providers
   *  with a queryable account implement it (Claude via the SDK, Codex via
   *  the app-server); others (Cursor) omit it. Returns null when unavailable
   *  (not signed in, API-key mode, no live runtime, or fetch failed). */
  getAccountInfo?(opts?: {
    /** Never create provider work merely to decorate registry UI. */
    liveOnly?: boolean;
    /** Complete provider environment prepared at the trusted gateway edge. */
    env?: Record<string, string>;
    /** Fresh boundary for any fallback/throwaway provider runtime. */
    executionBoundary?: PreparedBoundary;
  }): Promise<AccountDetails | null>;

  /** Release resources: kill subprocesses, close sockets. */
  dispose(): Promise<void>;
}

// ── Re-exports — convenience for adapter modules ─────────

export type {
  AvailableCommand,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
  QuestionAnswer,
  QuestionOption,
  QuestionOutcome,
  QuestionRequest,
  QuestionResponse,
  QuestionSpec,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionMode,
  SessionNotification,
  StopReason,
  TurnUsage,
};
