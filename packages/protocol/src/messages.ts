// WebSocket protocol between the renderer's runtime client and the Zeros engine
// sidecar (loopback base port 24193 prod, 24293 dev).

import type {
  AgentConfigurationProvenance,
  AgentGoal,
  AgentGoalStatus,
  AgentMemorySettings,
  AgentProviderQuota,
  ContentBlock,
  InitializeResponse,
  ListSessionsResponse,
  LoadSessionResponse,
  NewSessionResponse,
  PromptResponse,
  QuestionOutcome,
  QuestionRequest,
  QuestionResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  StopReason,
} from "./agent-events";
import type {
  AgentTextMessageAttachment,
  MessageContentSegment,
} from "./agent-messages";
import type { DesignAgentDraft } from "./design-agent-drafts";
import type {
  ConversationId,
  ExecutionId,
  ProviderBinding,
  WorkspaceId,
} from "./identities";
import type {
  ExecutionBoundaryPortsSnapshot,
  ExecutionBoundaryStatus,
} from "./containment";
import type { CloudFailure, CloudProviderFailure } from "./cloud-failure";
import type { TerminalCommandEnd, TerminalCommandRequest, TerminalCommandState } from "./terminal-command";

export const LOCAL_QUEUE_CAPABILITY = "local.chatQueue.v1";

export type MessageSource = "browser" | "engine";

// Browser-visible registry fields, redeclared so the browser bundle never
// imports the engine module; they track apps/desktop/src/engine/agents/registry.ts.

/** Per-provider account / subscription details shown in the Providers
 *  panel's connection block. Populated by the engine's account probe (the
 *  adapters' `getAccountInfo`); every field is optional so the UI degrades
 *  to a muted "—" while a fetch is pending or unsupported. */
export interface AccountDetails {
  /** Display name of the auth provider, e.g. "Anthropic API" / "OpenAI". */
  provider?: string;
  /** Subscription tier, e.g. "Max", "Pro". */
  plan?: string;
  /** Organization name (Claude only). */
  org?: string;
  /** Signed-in account email. */
  email?: string;
}

/** Presence/source of the Local engine's selected API key, never its value or
 * storage path. Subscription/CLI methods and older/cloud runtimes omit it.
 * Presence is independent of the provider's authentication verdict. */
export type ProviderApiKeySource = "saved" | "environment" | "none";

export interface BridgeRegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
  /** True when the agent's runtime (bundled, or a CLI on PATH) can start here. */
  installed?: boolean;
  /** CLI binary used by the Login-in-Terminal flow and the auth-state probe. */
  authBinary?: string;
  /** Arguments passed to `authBinary` by the Login-in-Terminal flow.
   *  Mirrored from the engine manifest's `loginCommand.args`. Required
   *  for agents whose login subcommand isn't literally `login` — e.g.
   *  a `<binary> auth login` form. Empty / missing = launch the bare
   *  binary (first-run OAuth pattern). */
  loginArgs?: string[];
  /** Install command + docs URL from the engine's manifest. Populated so the
   *  composer can render a "install this CLI" hint without hardcoding
   *  install strings in the UI. */
  installHint?: {
    command: string;
    docsUrl?: string;
  };
  /** The manifest's AuthProbe AND-ed with runtime availability (see
   *  `runtimeUnavailableReason`). The AND is load-bearing: a credential artifact
   *  stays present after its token is revoked or the runtime goes missing, and a
   *  build missing its bundled Claude Code binary once showed "Connected" while
   *  every send failed. */
  authenticated?: boolean;
  credentialOptional?: boolean;
  managedAcp?: boolean;
  /** Confirmed cloud credential/runtime failure; absent on Local registries. */
  cloud?: CloudProviderFailure;
  apiKeySource?: ProviderApiKeySource;
  /** Active Local Claude route. AWS credentials stay with the CLI. */
  bedrockRegion?: string;
  /** The same for Google Cloud Vertex AI. Google credentials stay with the CLI. */
  vertexRegion?: string;
  /** Present when Zeros could not execute the authentication probe. This is an
   * infrastructure result, not proof that the provider rejected credentials;
   * `authenticated` is intentionally absent in this state. */
  authenticationUnavailableReason?: string;
  /** Set when the agent's runtime cannot start at all, with a user-actionable
   *  reason, so "sign in" and "this build is missing the binary" stay distinct.
   *  Absent = the runtime resolved. */
  runtimeUnavailableReason?: string;
  /** Raw version string from `<cliBinary> --version` — lets the UI
   *  surface "installed: X.Y.Z" next to the agent name. */
  installedVersion?: string;
  /** Whether `installedVersion` is within the manifest's tested
   *  range. False shows an "update required" warning in the pill. */
  versionCompatible?: boolean;
  /** Min / max versions from the engine manifest. Used for the
   *  "supported versions" hint text. */
  minCliVersion?: string;
  maxCliVersion?: string;
  /** Surfaces a small "Beta" tag in the Agents UI and (combined with
   *  `useEnabledAgents`) keeps the agent off-by-default on first run.
   *  Mirrors the engine manifest's `beta` field. */
  beta?: boolean;
  /** Per-provider account / subscription details (provider, plan, org,
   *  email) for the Providers-panel connection block. Populated by the
   *  engine account probe; may be absent or partial, so the UI renders
   *  "—" for missing fields. */
  account?: AccountDetails;
}

// Engine-side registry shapes, with `installed` always populated.
// They live here so the engine imports them too; EnrichedRegistryAgent is
// assignable to BridgeRegistryAgent.

export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  icon?: string;
}

export interface EnrichedRegistryAgent extends RegistryAgent {
  installed: boolean;
  authBinary?: string;
  loginArgs?: string[];
  installHint?: {
    command: string;
    docsUrl?: string;
  };
  authenticated?: boolean;
  credentialOptional?: boolean;
  managedAcp?: boolean;
  apiKeySource?: ProviderApiKeySource;
  /** Active Local Claude route. AWS credentials stay with the CLI. */
  bedrockRegion?: string;
  /** The same for Google Cloud Vertex AI. Google credentials stay with the CLI. */
  vertexRegion?: string;
  /** See BridgeRegistryAgent.authenticationUnavailableReason. */
  authenticationUnavailableReason?: string;
  /** See BridgeRegistryAgent.runtimeUnavailableReason — set when the agent's own
   *  runtime can't be started, which is a different failure from "not signed
   *  in" and must not render as either "Connected" or "CLI not authenticated". */
  runtimeUnavailableReason?: string;
  installedVersion?: string;
  versionCompatible?: boolean;
  minCliVersion?: string;
  maxCliVersion?: string;
  beta?: boolean;
  account?: AccountDetails;
}

export interface BaseMessage {
  id: string;
  source: MessageSource;
  timestamp: number;
}

export interface EngineReadyMessage extends BaseMessage {
  type: "ENGINE_READY";
  version: string;
  root: string;
  framework: string;
  port: number;
  /** Engine's bridge protocol version + the oldest it accepts. Optional for
   *  back-compat; the engine always sets both so clients can negotiate. */
  protocolVersion?: number;
  minProtocolVersion?: number;
  /** Additive cloud backend contracts available over the workspace bridge. */
  capabilities?: string[];
  /** Per-boot identity of a Local engine or Cloud worker. Reconnecting to the same process preserves it. */
  instanceId?: string;
}

/** Engine → clients broadcast: a list-changing write hit the engine DB. Clients
 *  refetch the named lists so a change on one device shows up live on the others
 *  through cross-device synchronization. `kinds` names which lists or keyed
 *  surfaces changed (e.g. "chats", "projects", "setup"); optional opaque ids
 *  scope the pull, but row data is never sent in the event itself. */
export interface DesignFramesChange {
  directoryId: string;
  sequence: number;
  frames: string[];
  catalog: boolean;
  all: boolean;
}

/** A cloud worker's pushed CPU/memory/disk sample for a client watching `workspace.resources` (R1). */
export interface WorkspaceResourcesMessage extends BaseMessage {
  type: "WORKSPACE_RESOURCES";
  /** Set by the desktop's cloud wire to the workspace key; absent on the worker's own frame. */
  workspaceId?: string;
  result: unknown;
}

export interface DbChangedMessage extends BaseMessage {
  type: "DB_CHANGED";
  kinds: string[];
  /** A queued edit being undone. Leave all other waiting prompts in place. */
  undoneEditId?: string;
  reviewDeletion?: import("./code-review-contract").CodeReviewDeletion;
  /** For a "workspaces" change: opaque engine workspace ids whose Git/file
   * state changed. Omitted when the producer cannot identify an exact row
   * (for example a rowless primary checkout), which is the deliberate coarse
   * fallback. Host filesystem paths must never be sent here. */
  workspaceIds?: string[];
  /** True when the invalidation came from shared Git ref state (fetch,
   * branch create/delete/advance). Consumers can refresh branch catalogs
   * without doing that extra work for an ordinary source-file save. */
  gitRefsChanged?: boolean;
  /** True when a Design recognition marker was created, changed, or removed.
   * Consumers can refresh Design-directory targets without treating an
   * ordinary worktree edit as a repository-wide semantic change. */
  designRecognitionChanged?: boolean;
  /** For a "designFrames" change (design.frames.changes.v1, Local only): the
   * Design frames whose identity inputs changed. A consumer re-prepares
   * exactly `frames`, re-reads the catalog when `catalog`, and revalidates
   * everything as before when `all`. Sequences increase per engine launch. */
  designFrames?: DesignFramesChange;
  /** For a "messages" change: the chat ids whose transcripts changed, so a
   *  client reconciles ONLY those chats (re-windows them) instead of every open
   *  one. Omitted for list-only changes (chats/projects); clients pull those
   *  named lists. */
  chatIds?: string[];
}

/** Host → engine (local Electron or an attested cloud-workspace owner):
 * seed/refresh the in-memory GitHub token
 *  the engine's TokenStore reads for `gh.*` ops. The token stays encrypted at
 *  rest in Electron safeStorage on the host — this is just the working copy the
 *  engine (which can't call safeStorage) needs to talk to the GitHub API. The
 *  engine IGNORES this from a desktop relay client: a remote device must never
 *  be able to set the host's GitHub token. A qualified cloud transport is the
 *  workspace's owner-facing host, not that retired relay. `token: null` clears
 *  it. */
export interface GithubTokenSetMessage extends BaseMessage {
  type: "GITHUB_TOKEN_SET";
  token: string | null;
}

/** Engine → host (LOCAL clients only): the engine mutated the token out-of-band
 *  — e.g. a 401 auto-clear inside a PR op invalidated it — so the host should
 *  mirror the change into safeStorage (the durable store). Delivered via
 *  broadcastLocal so a relay device never receives the token value. */
export interface GithubTokenChangedMessage extends BaseMessage {
  type: "GITHUB_TOKEN_CHANGED";
  token: string | null;
}

/** Engine → owner credential coordinator: the selected credential was
 * invalidated. This event is intentionally secret-free; local Electron or the
 * qualified cloud coordinator refreshes/clears the addressed durable slot. */
export interface GithubCredentialChangedMessage extends BaseMessage {
  type: "GITHUB_CREDENTIAL_CHANGED";
  method: "gh-cli" | "github-app" | "pat";
  /** `credential-rejected`: GitHub rejected the credential again on the retry after a refresh. Older hosts treat it
   * as `credential-invalid`. */
  reason: "credential-invalid" | "credential-rejected";
}

/** Engine → browser: a caught, non-fatal engine error relayed for PostHog (the
 *  engine has no client of its own). Every field is scrubbed metadata
 *  (@zeros/protocol/scrub), never raw paths, prompts, diffs or secrets. Fatal
 *  crashes are reported by the sidecar ("engine-crash"). */
export interface EngineErrorMessage extends BaseMessage {
  type: "ENGINE_ERROR";
  /** Where it originated — handler/op name, e.g. "workspace:git.push". */
  origin: string;
  /** Error class/name. */
  name: string;
  /** Scrubbed, truncated message. */
  message: string;
  /** Scrubbed, truncated stack (optional). */
  stack?: string;
  /** Structured GitError code when applicable (a safe enum). */
  code?: string;
  /** Coarse severity for downstream routing (maps onto whatever priority scale
   *  the receiving tracker uses): "critical" | "major" | "minor". Metadata
   *  only — nothing in the engine branches on it. */
  severity?: string;
}

export interface ConnectedMessage extends BaseMessage {
  type: "CONNECTED";
  capabilities: string[];
  /** Bridge version required by this greeting. Absent = legacy, assumed compatible. */
  protocolVersion?: number;
  /** Access token for account-binding (relay clients; engine-verified post-
   *  decryption so the relay stays blind). */
  authToken?: string;
}

/** Engine refuses the connection — version skew or auth failure. The client
 *  should surface a clear "update" / "re-pair" message rather than retry blindly. */
export interface ConnectionRejectedMessage extends BaseMessage {
  type: "CONNECTION_REJECTED";
  reason:
    | "protocol-too-old"
    | "protocol-too-new"
    | "auth-invalid"
    | "auth-required"
    // The client authenticated as a DIFFERENT account than the one that owns
    // this desktop. Re-login as the owner account (or, in future, be an invited
    // collaborator). Not retryable with the same account.
    | "auth-wrong-account"
    // The DESKTOP has no bound owner yet: it's still starting, or its operator
    // isn't signed in to Zeros on the Mac. The client's OWN token is fine — a
    // token refresh won't help. Retryable: the moment the desktop signs in, the
    // owner seeds and the next reconnect succeeds. The web surfaces a "sign in
    // on your Mac" prompt instead of a futile "sign in again" loop.
    | "desktop-unbound";
  message: string;
  engineProtocolVersion: number;
  minProtocolVersion: number;
}

/** Host → engine (LOCAL clients only): the desktop owner signed out. The engine
 *  forgets the bound owner account (seeded from the local CONNECTED token) and
 *  drops connected relay devices, so a remote client holding a still-valid token
 *  for the now-signed-out account can't keep — or regain — access until a new
 *  owner is seeded by the next sign-in ("my account, my machine"). Fail-closed:
 *  until re-seeded, relay clients fail the owner check (retryable). IGNORED from
 *  a relay client — only the trusted desktop may clear its own owner binding. */
export interface OwnerSignedOutMessage extends BaseMessage {
  type: "OWNER_SIGNED_OUT";
}

export interface HeartbeatMessage extends BaseMessage {
  type: "HEARTBEAT";
}

// These mirror apps/desktop/src/engine/agents/types.ts; keep both sides in sync
// or the bridge message union becomes incomplete.

export interface AgentListAgentsMessage extends BaseMessage {
  type: "AGENT_LIST_AGENTS";
  force?: boolean;
}

export interface AgentNewSessionMessage extends BaseMessage {
  type: "AGENT_NEW_SESSION";
  agentId: string;
  /** Immutable execution actor. Omitted/"code" preserves the native Code
   * session path. "design" remains readable for archived Design-actor sessions;
   * new authoring follows composer context and placement policy. Workspace
   * view changes do not rewrite an existing session's recorded value. */
  agentRole?: "code" | "design";
  /** Required only for a Design actor. The engine resolves and snapshots this
   * document's current draft revision; callers never supply capability data. */
  designDocumentId?: string;
  /** The renderer chat this session belongs to. Lets the engine persist the
   *  transcript by chatId as it streams, so
   *  forks of the same chat aggregate under one transcript. */
  chatId?: ConversationId;
  cwd?: string;
  /** Engine workspace id when the chat lives in a Zeros-managed worktree.
   *  Lets the gateway map session → workspace (background branch-rename
   *  hook, lastActiveAt). Omitted for primary-checkout / foreign-worktree
   *  chats — the engine keys off `cwd` alone there. */
  workspaceId?: WorkspaceId;
  /** Env passed to the agent subprocess at spawn time. */
  env?: Record<string, string>;
  /** Optional CLI binary path override (Settings → Providers → Advanced).
   *  Overrides the registry default `cliBinary` for this session only.
   *  Falsy/missing = use the registry value (PATH lookup). */
  cliBinary?: string;
}

/** Exchange a redacted live-port id for a one-use browser admission URL. */
export interface AgentOpenBoundaryPortMessage extends BaseMessage {
  type: "AGENT_OPEN_BOUNDARY_PORT";
  agentId: string;
  executionId: ExecutionId;
  portId: string;
}

export interface AgentInitAgentMessage extends BaseMessage {
  type: "AGENT_INIT_AGENT";
  agentId: string;
  /** Optional conversation route for cloud account-scoped metadata. */
  chatId?: string;
}

export interface AgentAuthenticateMessage extends BaseMessage {
  type: "AGENT_AUTHENTICATE";
  agentId: string;
  methodId: string;
}

/** Validate a provider API key BEFORE the renderer persists it (Settings →
 *  Providers → Save). The engine asks the agent's adapter to make a cheap
 *  authenticated call (e.g. Cursor's models.list) with THIS key — not the
 *  stored one — so the user learns "key rejected" at save time instead of on
 *  their next prompt. The key rides the same local bridge that already
 *  carries it at session spawn (AGENT_NEW_SESSION.env); it is never logged
 *  or persisted engine-side. */
export interface AgentValidateKeyMessage extends BaseMessage {
  type: "AGENT_VALIDATE_KEY";
  agentId: string;
  apiKey: string;
}

/** Reply to AGENT_VALIDATE_KEY. `ok` is a tri-state: true = the provider
 *  accepted the key; false = the provider REJECTED it (401/403 — don't save
 *  without warning); null = inconclusive (no validator for this agent, or a
 *  network failure) — treat as "save normally". */
export interface AgentKeyValidatedMessage extends BaseMessage {
  type: "AGENT_KEY_VALIDATED";
  requestId: string;
  agentId: string;
  ok: boolean | null;
  /** Provider error detail when ok === false. */
  error?: string;
}

/** Retired title-generation wire contract, retained for older renderers.
 * Current engines return AGENT_TITLE_GENERATED with title=null without using
 * these inputs. New clients use the authenticated /v1/chat-titles endpoint. */
export interface AgentGenerateTitleMessage extends BaseMessage {
  type: "AGENT_GENERATE_TITLE";
  agentId: string;
  /** Curated-catalog model value (e.g. "claude-haiku-4-5"). */
  model: string;
  /** System instruction — the model's reply is used verbatim as the title. */
  systemPrompt: string;
  /** The user's first chat message (truncated renderer-side). */
  prompt: string;
  /** Provider auth env (deriveProviderEnv) so the one-shot rides the same
   *  auth as a normal chat spawn. Never logged or persisted engine-side. */
  env?: Record<string, string>;
}

/** Compatibility reply to AGENT_GENERATE_TITLE. Current engines return null;
 * older engines may return raw text. The caller retains its existing title. */
export interface AgentTitleGeneratedMessage extends BaseMessage {
  type: "AGENT_TITLE_GENERATED";
  requestId: string;
  agentId: string;
  title: string | null;
  error?: string;
}

/** Rich-bubble metadata for the user's turn, exactly as the composer rendered
 *  it. The agent sees only the wire `prompt`; `bubble` lets the engine persist
 *  a user message that re-renders inline pills on reopen. */
export interface AgentPromptBubble {
  /** Expanded request retained for explicit retry without re-reading mentions. */
  retryText?: string;
  /** Exactly what the composer showed (mention TOKENS, not their expansion).
   *  Falls back to the joined wire text blocks when omitted. */
  displayText?: string;
  /** Ordered text/mention/attachment pieces — see MessageContentSegment. */
  segments?: MessageContentSegment[];
  /** Attachment chip metadata for pre-segment fallback rendering. */
  attachments?: AgentTextMessageAttachment[];
  /** Set when Zeros auto-sent this prompt on the user's behalf (PR island
   *  buttons) — the action kind, persisted onto the user message so the
   *  bubble keeps its "sent by Zeros" treatment on reopen. See
   *  AgentTextMessage.autoAction. */
  autoAction?: string;
}

export interface AgentPromptMessage extends BaseMessage {
  type: "AGENT_PROMPT";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  prompt: ContentBlock[];
  /** Local loopback only. Explicit Send now may replace the provider process. */
  localBackgroundOverride?: true;
  /** When the user committed this send in the originating renderer. The
   *  engine carries this through admission, persistence, and turn-state
   *  updates so a delayed provider session cannot restart the elapsed timer.
   *  Older clients omit it; the engine then uses receipt time. */
  startedAt?: number;
  /** Optional faithful-bubble payload (segments/attachments/displayText).
   *  Older clients omit it; the engine then persists the plain wire text. */
  bubble?: AgentPromptBubble;
  /** The renderer's local user-message id for this turn. The engine persists the
   *  user message under THIS id (instead of minting its own) and keys the turn
   *  row on it, so the renderer's `turn.userPrompt.id` matches the engine's
   *  turn id without waiting for a transcript re-window (the turn-owning desktop
   *  ignores its own message-changed nudges, so otherwise the ids never converge
   *  in a live session). Older clients omit it → the engine mints an id as before. */
  userMessageId?: string;
  /** Renderer-authored correlation id for privacy-safe prompt telemetry. The
   *  engine keeps it on the active-turn record so a reloaded renderer can
   *  re-attach permission/finish events to the same prompt without replaying
   *  prompt text or durable chat ids. Older clients omit it. */
  promptId?: string;
}

export interface AgentCancelMessage extends BaseMessage {
  type: "AGENT_CANCEL";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  /** Cloud attachment owner; Local cancel messages keep their existing shape. */
  chatId?: ConversationId;
}

/** Stop one active background task without cancelling the parent turn or any
 * sibling task. The task id is provider-native and scoped by sessionId. */
export interface AgentStopBackgroundTaskMessage extends BaseMessage {
  type: "AGENT_STOP_BACKGROUND_TASK";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  taskId: string;
}

/** Read the end of one background shell task's output (read-only, no turn).
 * Answered by WORKSPACE_RESPONSE with a BackgroundTaskOutput result. */
export interface AgentBackgroundTaskOutputMessage extends BaseMessage {
  type: "AGENT_BACKGROUND_TASK_OUTPUT";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  taskId: string;
}

/** The newest part of a background task's output, as plain text. */
export interface BackgroundTaskOutput {
  taskId: string;
  /** The end of the output (the provider keeps the last few KiB); escape sequences included. */
  output: string;
  /** Bytes the whole output holds. */
  totalBytes: number;
  /** True when `output` is only the end of a longer output. */
  truncated: boolean;
}

/** Inject a user message into the RUNNING turn (mid-turn "steering") without
 *  cancelling it. Only valid while an AGENT_PROMPT for the same session is
 *  still in flight, and only for adapters that advertise
 *  `agentCapabilities.steering`. The engine persists the user message (like
 *  AGENT_PROMPT) but does NOT open a new turn — the in-flight turn's
 *  AGENT_PROMPT_COMPLETE covers the steered input. Replied to with
 *  AGENT_STEERED (ack) or an AGENT_ERROR envelope. */
export interface AgentSteerMessage extends BaseMessage {
  type: "AGENT_STEER";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  prompt: ContentBlock[];
  /** Faithful-bubble payload — same contract as AGENT_PROMPT.bubble. */
  bubble?: AgentPromptBubble;
  /** Renderer's local user-message id — same contract as
   *  AGENT_PROMPT.userMessageId. */
  userMessageId?: string;
  /** Local reload only. A missing attempt must never start a new delivery. */
  receiptOnly?: boolean;
  /** Stable across retries of one steering attempt, new after a queued receipt. */
  attemptId?: string;
  /** Send now: Claude may move a command it waits for to the background, so
   * that it reads this at once. Missing, the message waits as it always did. */
  sendNow?: boolean;
}

/** "queued" proves the provider did not consume the input. "interrupted"
 * means delivery was not confirmed before transport/Stop ended the attempt;
 * retain the attempt in its original turn instead of automatically duplicating it. */
export type SteerOutcome = "delivered" | "queued" | "interrupted";

/** Terminal steering receipt. An absent outcome is a legacy delivered ack. */
export interface AgentSteeredMessage extends BaseMessage {
  type: "AGENT_STEERED";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  outcome?: SteerOutcome;
  /** Opening user-message id for the provider turn that accepted this steer.
   *  Lets the renderer keep a separate steer bubble without inventing a
   *  second persisted turn/footer. Absent for mixed-version engines. */
  turnId?: string;
}

/** Stop a conversation's current work and tear down its engine-side execution
 * resources. The engine replies with AGENT_SESSION_CLOSED after disposal;
 * `chatId` is sufficient while creation/resume is still in flight and no
 * execution route has been published yet. */
export interface AgentCloseSessionMessage extends BaseMessage {
  type: "AGENT_CLOSE_SESSION";
  agentId: string;
  sessionId?: string;
  executionId?: ExecutionId;
  chatId?: ConversationId;
  /** Local loopback only. Close this execution for a settings refresh if idle. */
  localCapabilityRefresh?: true;
  /** The user pressed Stop while the provider was still starting, so there
   * is no execution to cancel yet. Records the user's Stop like AGENT_CANCEL
   * (Local CLI agents may not restart the chat until the user writes again).
   * Cleanup closes (timeouts, tab close) omit it; older engines ignore it. */
  userStop?: true;
}

/** Correlated acknowledgement emitted only after cancellation and adapter
 * disposal have completed for every execution attached to the conversation. */
export interface AgentSessionClosedMessage extends BaseMessage {
  type: "AGENT_SESSION_CLOSED";
  requestId: string;
  agentId: string;
  sessionId?: string;
  executionId?: ExecutionId;
  chatId?: ConversationId;
}

export interface AgentPermissionResponseMessage extends BaseMessage {
  type: "AGENT_PERMISSION_RESPONSE";
  /** Required for cloud replies; Local retains its resolver/transport owner. */
  chatId?: ConversationId;
  executionId?: ExecutionId;
  permissionId: string;
  response: RequestPermissionResponse;
}

/** Answer to a blocking user-input question (twin of AGENT_PERMISSION_RESPONSE).
 *  Routes back to the engine resolver keyed by questionId. */
export interface AgentQuestionResponseMessage extends BaseMessage {
  type: "AGENT_QUESTION_RESPONSE";
  chatId?: ConversationId;
  executionId?: ExecutionId;
  questionId: string;
  response: QuestionResponse;
  /** Vendor correlation id off the original QuestionRequest — the adapters'
   *  FALLBACK resolver key when questionId went stale (an SDK replay /
   *  session rebuild re-raised the same ask under a fresh questionId while
   *  the renderer deduped on nativeRequestId and kept the original). */
  nativeRequestId?: string;
}

/** Change the agent's session mode (protocol-level `session/set_mode`).
 *  Used by the composer permissions pill. Fire-and-forget —
 *  engine replies with AGENT_MODE_CHANGED (ack) or AGENT_ERROR. */
export interface AgentSetModeMessage extends BaseMessage {
  type: "AGENT_SET_MODE";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  modeId: string;
  /** A person chose it just now. A chat that asks for a device changes for nothing else. */
  picked?: true;
}

export interface AgentModeChangedMessage extends BaseMessage {
  type: "AGENT_MODE_CHANGED";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  modeId: string;
}

/** Run a real context compaction on the live session —
 *  Codex `thread/compact/start`. Triggered by `/compact` in a Codex chat
 *  and by the context gauge's "Compact now". Fire-and-forget: progress
 *  surfaces in the transcript as the two-state compaction row streamed by
 *  the agent (contextCompaction item); errors surface via AGENT_ERROR.
 *  (Claude never sends this — its CLI intercepts the literal `/compact`
 *  prompt natively.) */
export interface AgentCompactMessage extends BaseMessage {
  type: "AGENT_COMPACT";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
}

/** Change the model of a LIVE session without rebuilding it. Used by the
 *  composer model picker. Fire-and-forget: the adapter applies it to the
 *  next turn (Claude SDK: query.setModel). Adapters that don't support live
 *  model changes ignore it (the choice still applies on the next session). */
export interface AgentSetModelMessage extends BaseMessage {
  type: "AGENT_SET_MODEL";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  model: string;
}

/** Apply a mid-session config change (effort / fast / ultracode /
 *  additionalDirectories / allow-deny / maxTurns) to a LIVE session without
 *  rebuilding it. Used by the composer pills + slash commands. Fire-and-forget:
 *  the adapter retains it for the next turn; Codex also updates effort/Fast
 *  on the exact active turn when native support allows it. Adapters that don't
 *  support live config changes ignore it (the choice still applies on the next
 *  session). `env` is the full composer env map (the same `ZEROS_*` encoding
 *  session-creation uses). */
export interface AgentUpdateConfigMessage extends BaseMessage {
  type: "AGENT_UPDATE_CONFIG";
  option?: { configId: string; value: string | boolean; revision?: number };
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  env: Record<string, string>;
}

/** Read or update harness-native memory using a narrow Zeros product surface.
 * The renderer supplies no path, config key, or native method name. */
export interface AgentMemorySettingsReadMessage extends BaseMessage {
  type: "AGENT_MEMORY_SETTINGS_READ";
  agentId: string;
}

export interface AgentMemorySettingsUpdateMessage extends BaseMessage {
  type: "AGENT_MEMORY_SETTINGS_UPDATE";
  agentId: string;
  settings: Partial<
    Pick<
      AgentMemorySettings,
      "localMemoriesEnabled" | "toolAssistedGenerationEnabled"
    >
  >;
}

export interface AgentMemorySettingsMessage extends BaseMessage {
  type: "AGENT_MEMORY_SETTINGS";
  requestId: string;
  agentId: string;
  settings: AgentMemorySettings;
}

export interface AgentMemoryResetMessage extends BaseMessage {
  type: "AGENT_MEMORY_RESET";
  agentId: string;
}

export interface AgentMemoryResetCompleteMessage extends BaseMessage {
  type: "AGENT_MEMORY_RESET_COMPLETE";
  requestId: string;
  agentId: string;
}

/** Read-only product diagnostics. These intentionally expose no provider
 * operation name, arbitrary params, raw config, or account credentials. */
export interface AgentConfigurationProvenanceReadMessage extends BaseMessage {
  type: "AGENT_CONFIGURATION_PROVENANCE_READ";
  agentId: string;
  cwd?: string;
}

export interface AgentConfigurationProvenanceMessage extends BaseMessage {
  type: "AGENT_CONFIGURATION_PROVENANCE";
  requestId: string;
  agentId: string;
  provenance: AgentConfigurationProvenance;
}

export interface AgentProviderQuotaReadMessage extends BaseMessage {
  type: "AGENT_PROVIDER_QUOTA_READ";
  agentId: string;
}

export interface AgentProviderQuotaMessage extends BaseMessage {
  type: "AGENT_PROVIDER_QUOTA";
  requestId: string;
  agentId: string;
  quota: AgentProviderQuota | null;
}

/** Account-scoped local-desktop push from a live provider notification. */
export interface AgentProviderQuotaUpdatedMessage extends BaseMessage {
  type: "AGENT_PROVIDER_QUOTA_UPDATED";
  agentId: string;
  /** null invalidates a previously confirmed account snapshot (for example,
   * immediately after the provider reports logout). */
  quota: AgentProviderQuota | null;
}

/** Engine → trusted local desktop only: a transient preview of a Local
 * agent's in-flight native edit of the active Design directory. Never
 * persisted, journaled, replayed or relayed; older clients ignore the type. */
export interface DesignAgentDraftMessage extends BaseMessage {
  type: "DESIGN_AGENT_DRAFT";
  /** Opaque engine workspace id (the Design snapshot owner). */
  workspaceId: string;
  draft: DesignAgentDraft;
}

/** Goal lifecycle stays session-scoped and provider-neutral. */
export interface AgentGoalSetMessage extends BaseMessage {
  type: "AGENT_GOAL_SET";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  /** Explicit GoalCard action; omitted by automatic and legacy callers. */
  origin?: "user";
  update: {
    objective?: string;
    status?: AgentGoalStatus;
    tokenBudget?: number | null;
  };
}

export interface AgentGoalClearMessage extends BaseMessage {
  type: "AGENT_GOAL_CLEAR";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  origin?: "user";
}

export interface AgentGoalChangedMessage extends BaseMessage {
  type: "AGENT_GOAL_CHANGED";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  goal: AgentGoal | null;
}

/** Retry one engine-retained denied action. `retryId` is opaque to clients. */
export interface AgentRetrySafetyReviewMessage extends BaseMessage {
  type: "AGENT_RETRY_SAFETY_REVIEW";
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  retryId: string;
}

export interface AgentSafetyReviewRetriedMessage extends BaseMessage {
  type: "AGENT_SAFETY_REVIEW_RETRIED";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  retryId: string;
}

export interface AgentListSessionsMessage extends BaseMessage {
  type: "AGENT_LIST_SESSIONS";
  agentId: string;
  cwd?: string;
  cursor?: string | null;
}

export interface AgentLoadSessionMessage extends BaseMessage {
  type: "AGENT_LOAD_SESSION";
  agentId: string;
  /** Deprecated legacy locator/live route. New clients send providerBinding
   * and let the engine re-adopt by conversation or mint an execution. */
  sessionId?: string;
  executionId?: ExecutionId;
  providerBinding?: ProviderBinding;
  /** See AgentNewSessionMessage.chatId — the engine persists this resumed
   *  session's transcript under the chat. */
  chatId?: ConversationId;
  cwd?: string;
  /** Engine workspace id — see AgentNewSessionMessage.workspaceId. */
  workspaceId?: WorkspaceId;
  env?: Record<string, string>;
  /** Optional CLI binary path override (Settings → Providers →
   *  Advanced). Mirrors AgentNewSessionMessage.cliBinary. */
  cliBinary?: string;
  /** Re-adopt a live engine execution for this conversation, but do NOT mint one
   *  if there is none. A surfaced-but-unfocused chat restored at app start uses
   *  this: adoption is free (the engine already owns the execution), while
   *  minting is a full boundary admission for a pane nobody has touched. On a
   *  miss the engine answers `session-expired` without preparing anything and
   *  the renderer keeps the persisted transcript on screen, re-asking without
   *  the flag on focus / keystroke / send. Older engines ignore the field and
   *  simply behave as before (they mint). */
  adoptOnly?: boolean;
}

/** Fork a durable provider conversation into a Zeros-owned destination
 * conversation. The caller creates/persists the destination chat first; the
 * engine reads the source binding from its own chat row and attaches the
 * provider's returned opaque binding to the destination. Provider thread ids
 * are intentionally not accepted as request input. */
export interface AgentForkConversationMessage extends BaseMessage {
  type: "AGENT_FORK_CONVERSATION";
  agentId: string;
  sourceChatId: ConversationId;
  destinationChatId: ConversationId;
  /** Engine workspace id for the destination conversation. Remote clients must
   * supply it; the engine still verifies it against the persisted chat. */
  workspaceId?: WorkspaceId;
  /** Spawn configuration couriers. The engine discards these for untrusted
   * remote clients and always resolves cwd from the destination chat. */
  env?: Record<string, string>;
  cliBinary?: string;
}

/** The provider fork has been attached to the already-existing Zeros
 * destination conversation. No execution is created by this command; ordinary
 * AGENT_LOAD_SESSION resumes the returned binding when the destination opens. */
export interface AgentConversationForkedMessage extends BaseMessage {
  type: "AGENT_CONVERSATION_FORKED";
  requestId: string;
  agentId: string;
  sourceChatId: ConversationId;
  destinationChatId: ConversationId;
  providerBinding: ProviderBinding;
}

export interface AgentSessionsListMessage extends BaseMessage {
  type: "AGENT_SESSIONS_LIST";
  requestId: string;
  agentId: string;
  sessions: ListSessionsResponse["sessions"];
  nextCursor?: string | null;
}

export interface AgentSessionLoadedMessage extends BaseMessage {
  type: "AGENT_SESSION_LOADED";
  actingUserId?: string;
  /** Cloud context-compact-v1, sampled at session adoption. */
  canCompact?: boolean;
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId: ExecutionId;
  response: LoadSessionResponse;
  /** Engine-owned prompt state at the exact moment this session was adopted.
   * Optional for compatibility with older engines. */
  promptActive?: boolean;
  /** Original engine prompt start, used to preserve the live elapsed clock. */
  activeTurnStartedAt?: number;
  /** Correlation id for the still-running prompt, when `promptActive` is true.
   * Optional for compatibility with older engines/clients. */
  promptId?: string;
}

export interface AgentAgentsListMessage extends BaseMessage {
  type: "AGENT_AGENTS_LIST";
  requestId: string;
  agents: BridgeRegistryAgent[];
}

export interface AgentSessionCreatedMessage extends BaseMessage {
  type: "AGENT_SESSION_CREATED";
  /** Cloud context-compact-v1, sampled at session adoption. */
  canCompact?: boolean;
  requestId: string;
  agentId: string;
  session: NewSessionResponse;
  initialize: InitializeResponse;
}

export interface AgentAuthCompletedMessage extends BaseMessage {
  type: "AGENT_AUTH_COMPLETED";
  requestId: string;
  agentId: string;
  methodId: string;
}

export interface AgentAgentInitializedMessage extends BaseMessage {
  type: "AGENT_AGENT_INITIALIZED";
  requestId: string;
  agentId: string;
  initialize: InitializeResponse;
}

export interface AgentSessionUpdateMessage extends BaseMessage {
  type: "AGENT_SESSION_UPDATE";
  requestId?: string;
  agentId: string;
  notification: SessionNotification;
  executionId?: ExecutionId;
  /** Engine-authoritative chat binding for this update. The renderer routes by it
   *  when present, so an update is never dropped because its executionId index
   *  is momentarily stale (mid-respawn, during create/load, or before the
   *  executionId is stored). Optional for older engines. */
  chatId?: string;
}

export const ACP_RUNTIME_PREPARE_CAPABILITY = "acp.runtime.prepare";
export type AgentInstallProgress = number | "downloading" | "installing" | null;

export interface AgentInstallProgressMessage extends BaseMessage {
  type: "AGENT_INSTALL_PROGRESS";
  agentId: string;
  progress: AgentInstallProgress;
}

/** Owner-routed, redacted health for one live execution. This is diagnostic
 * state only and cannot grant or replay a boundary capability. */
export interface AgentBoundaryStatusChangedMessage extends BaseMessage {
  type: "AGENT_BOUNDARY_STATUS_CHANGED";
  agentId: string;
  executionId: ExecutionId;
  chatId?: ConversationId;
  status: ExecutionBoundaryStatus;
}

/** Owner-routed, redacted listener state for one live execution. It is not an
 * authority grant and intentionally carries no host endpoint or broker token. */
export interface AgentBoundaryPortsChangedMessage extends BaseMessage {
  type: "AGENT_BOUNDARY_PORTS_CHANGED";
  agentId: string;
  executionId: ExecutionId;
  chatId?: ConversationId;
  snapshot: ExecutionBoundaryPortsSnapshot;
}

export interface AgentBoundaryPortOpenedMessage extends BaseMessage {
  type: "AGENT_BOUNDARY_PORT_OPENED";
  requestId: string;
  executionId: ExecutionId;
  portId: string;
  /** Safe URL retained by the Browser tab after admission. */
  url: string;
  /** One-use, short-lived URL. Renderer code must never persist it. */
  admissionUrl: string;
  /** Absolute deadline for renewing the volatile browser admission. */
  expiresAt: number;
}

export interface AgentPermissionRequestMessage extends BaseMessage {
  type: "AGENT_PERMISSION_REQUEST";
  actingUserId?: string;
  agentId: string;
  permissionId: string;
  request: RequestPermissionRequest;
  chatId?: ConversationId;
}

/** Who answered a card when it was not the person at this chat: another
 * Local chat's agent, through the Zeros Local CLI. Engine-derived from the
 * answering execution, never supplied by the agent. */
export interface CardAnsweredBy {
  kind: "agent";
  chatId: ConversationId;
  title: string;
  link: string;
}

/** A permission resolver settled engine-side (response, timeout, or abort).
 * The renderer uses this receipt to evict a card whose resolver no longer
 * exists and advance any concurrently queued helper gate. */
export interface AgentPermissionSettledMessage extends BaseMessage {
  type: "AGENT_PERMISSION_SETTLED";
  permission?: import("./cloud-v2-relay").PermissionRecord;
  result?: import("./cloud-v2-relay").InteractionResult;
  agentId: string;
  permissionId: string;
  sessionId: string;
  executionId?: ExecutionId;
  chatId?: ConversationId;
  /** Present only when an agent answered (Zeros Local CLI). */
  answeredBy?: CardAnsweredBy;
}

/** A blocking user-input question from the agent (twin of
 *  AGENT_PERMISSION_REQUEST). The renderer parks it in the interaction queue
 *  and answers via AGENT_QUESTION_RESPONSE. */
export interface AgentQuestionRequestMessage extends BaseMessage {
  type: "AGENT_QUESTION_REQUEST";
  actingUserId?: string;
  agentId: string;
  questionId: string;
  request: QuestionRequest;
  /** Same role as on SessionNotification — lets the renderer route by chatId
   *  when its sessionId→chatId index is momentarily stale. */
  chatId?: string;
}

/** A pending question settled ENGINE-SIDE — the adapter's response timeout
 *  fired, the turn was aborted, or another client answered it. The renderer
 *  must evict the parked composer card (its resolver is gone; an answer sent
 *  into it would be dropped) and stamp the transcript record with the outcome
 *  ("skipped" on dismissal/timeout). No-op for questions the local client
 *  already dequeued by answering. */
export interface AgentQuestionSettledMessage extends BaseMessage {
  type: "AGENT_QUESTION_SETTLED";
  result?: import("./cloud-v2-relay").InteractionResult;
  agentId: string;
  questionId: string;
  outcome: QuestionOutcome;
  chatId?: ConversationId;
  /** Present only when an agent answered (Zeros Local CLI). */
  answeredBy?: CardAnsweredBy;
}

export interface AgentPromptCompleteMessage extends BaseMessage {
  type: "AGENT_PROMPT_COMPLETE";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  stopReason: StopReason;
  response: PromptResponse;
}

export interface AgentPromptFailedMessage extends BaseMessage {
  type: "AGENT_PROMPT_FAILED";
  requestId: string;
  agentId: string;
  sessionId: string;
  executionId?: ExecutionId;
  error: string;
  /** Local loopback only. No prompt was persisted and the caller may retry. */
  localPromptDeferred?: "background-restart";
  /** Mirrors the engine's AgentPromptFailedMessage.failure, so the renderer routes
   *  on `kind` instead of matching the message. Optional for back-compat; the
   *  AGENT_ERROR envelope carries it too. */
  failure?: BridgeAgentFailure;
  /** Set when this prompt was not admitted because another turn is already
   *  running on the session (another window's send, or an agent's message
   *  through the Zeros Local CLI). Nothing was delivered or persisted; the
   *  sender may queue the prompt behind this turn. Published only while the
   *  turn's terminal `turn_state` is still pending, so that update follows. */
  activeTurn?: { turnId: string; startedAt: number };
}

export interface AgentAgentStderrMessage extends BaseMessage {
  type: "AGENT_AGENT_STDERR";
  agentId: string;
  line: string;
}

export interface AgentAgentExitedMessage extends BaseMessage {
  type: "AGENT_AGENT_EXITED";
  agentId: string;
  /** When set, the exit is scoped to a single session — Codex runs one
   *  `codex app-server` child per chat, so one child dying must flip only
   *  THAT chat to reconnecting, not every open chat on the agent. Absent
   *  (undefined/null) means an agent-wide exit (a shared subprocess). */
  sessionId?: string | null;
  executionId?: ExecutionId | null;
  code: number | null;
  signal: string | null;
}

/** Discriminated-union payload mirroring the engine's AgentFailure.
 *  Lets the UI route deterministically instead of regex-matching
 *  `message`. The string `message` field stays populated as a
 *  fallback / log-friendly description. */
export interface BridgeAgentFailure {
  providerCode?: string;
  cloud?: CloudFailure;
  kind:
    | "timeout"
    | "auth-required"
    | "verification-required"
    | "cloud-credentials-unavailable"
    | "subprocess-exited"
    | "protocol-error"
    | "transport-closed"
    /** A newer local lifecycle operation owns this conversation bind. This is
     *  not evidence that the provider-side conversation expired. */
    | "lifecycle-superseded"
    | "rate-limited"
    | "design-protection-failed"
    /** Mirrors AgentFailureKind in apps/desktop/src/engine/agents/types.ts.
     *  The persisted session is gone — most
     *  often Codex "no rollout found", Claude "session not found". */
    | "session-expired";
  message: string;
  stage?:
    | "initialize"
    | "newSession"
    | "loadSession"
    | "forkSession"
    | "prompt"
    | "cancel"
    | "stopBackgroundTask"
    | "readBackgroundTaskOutput"
    | "setMode";
  agentId?: string;
  /** A user-actionable next step written for the end user. Toasts suppress
   *  technical `message` detail; `advice`, when set, is shown as the description
   *  even for prompt-stage failures. */
  advice?: string;
  /** Epoch ms when a provider rate limit resets, when the provider said. */
  retryAt?: number;
  /** Epoch ms when the person's own usage limit resets, when the provider said. */
  limitResetsAt?: number;
  exit?: {
    code: number | null;
    signal: string | null;
    stderrTail: string;
  };
}

export interface AgentErrorMessage extends BaseMessage {
  type: "AGENT_ERROR";
  requestId?: string;
  agentId?: string;
  code: string;
  message: string;
  /** Local loopback only. The settings refresh did not close the execution. */
  localCapabilityRefreshDeferred?: true;
  /** Structured classification; older engines omit it and the UI falls back to
   *  `message` + `code`. */
  failure?: BridgeAgentFailure;
}

// One RPC pair carries the whole workspace surface, keyed by an `op` string
// (e.g. "file.read", "git.status"); the engine dispatches to its git and files
// modules.

export interface WorkspaceRequestMessage extends BaseMessage {
  type: "WORKSPACE_REQUEST";
  op: string;
  params?: Record<string, unknown>;
}
export interface WorkspaceResponseMessage extends BaseMessage {
  type: "WORKSPACE_RESPONSE";
  requestId: string;
  op: string;
  result: unknown;
}
export interface WorkspaceErrorMessage extends BaseMessage {
  type: "WORKSPACE_ERROR";
  requestId: string;
  op: string;
  /** GitErrorCode when available (e.g. WORKSPACE_NOT_FOUND), else a generic code. */
  code: string;
  message: string;
  remediation?: string;
  /** Local archive feedback. Older engines omit this. */
  context?: { archiveInUse: true } | { unpushedHead: string } | {
    /** Submodules with files or commits an archive can't keep. Answer with `confirmedSubmodules`. */
    unsavedSubmodules: string[];
    archiveLoss?: import("./remote-archive").ArchiveLoss;
  } | {
    /** Local only: GitHub over SSH was blocked and HTTPS can be offered. Answer with `git.githubHttps`. */
    githubHttpsOffer: string;
  };
  /** Cloud worker, activated workspace only: which step of a person's operation refused (closed, diagnostic). */
  failure?: ClientOperationFailure;
  /** Cloud worker: why a Git command failed (closed: credential_missing, auth_rejected, permission_denied, repository_not_found,
   * protected_branch, hook_declined, remote_rejected, network, timeout, other). Never stderr, a URL or a token. */
  detail?: string;
}
export const CLIENT_OPERATION_FAILURES = ["no_person", "lease_refused", "lease_person_mismatch", "operation_failed"] as const;
export type ClientOperationFailure = typeof CLIENT_OPERATION_FAILURES[number];
// Remote writes are gated by the per-workspace remote-restriction list; there
// is no per-op approval message.

// The engine owns node-pty sessions; clients drive them over the bridge, and
// PTY_DATA / PTY_EXIT route to the owning client.

/** Local-only cwd token for hidden agent-auth PTYs. The engine resolves this
 *  to an app-owned directory outside every project so a CLI trust prompt can
 *  never approve repository-controlled configuration. Remote clients are
 *  denied before cwd resolution. */
export const PTY_AGENT_AUTH_CWD = "__zeros_agent_auth__";

export interface PtyCreateMessage extends BaseMessage {
  type: "PTY_CREATE";
  sessionId: string;
  cwd?: string;
  /** The managed workspace this terminal belongs to. Lets the engine scope the
   *  shared terminal LIST + apply the per-workspace remote-restriction gate. A
   *  relay client's `cwd` IS the workspace id (resolved server-side), so this is
   *  primarily for LOCAL callers that send a raw path cwd. */
  workspaceId?: string;
  cols?: number;
  rows?: number;
  /** Ephemeral one-shot terminal (e.g. the composer's inline `claude /mcp`
   *  runner): spawned like any other PTY but NOT added to the shared
   *  multiplayer registry, so it never appears in another device's PTY_LIST and
   *  leaves no "(exited)" tab behind. The owning client disposes it explicitly
   *  (PTY_KILL) or it auto-disposes when its shell exits. */
  ephemeral?: boolean;
  /** Local, provider-owned one-shot sign-in. No renderer-supplied command. */
  loginProvider?: "claude" | "codex";
  /** Cloud: a plain user shell that should come back after its worker
   *  restarts (a wake or a runtime update). The worker keeps its last screen
   *  and directory and answers the next create for this id with a new shell
   *  there, as a reattach carrying that screen. Run, setup and agent terminals
   *  never set it, because their launch command must run again. The Local
   *  engine ignores it. */
  restore?: true;
  /** Cloud: resume an attached view after a dropped connection. Both come from the last PTY_CREATED or PTY_DATA
   *  this client applied for this id. When the worker still holds the output since then, PTY_CREATED answers
   *  `resumed` with only that output; otherwise it answers with the usual snapshot. Older workers ignore both. */
  outputStream?: string;
  outputOffset?: number;
  /** The client's scrollback size per terminal (see terminal-scrollback). The
   *  mirror keeps that much history and sizes its reattach replay from it; the
   *  latest create for an id sets it. Absent or unknown values use the default. */
  scrollbackBytes?: number;
  /** A terminal that starts with a command and stays out of every list until it is shown. Only for an engine that
   *  announced TERMINAL_COMMANDS_CAPABILITY: an older one would open an ordinary shell. */
  command?: TerminalCommandRequest;
}
export interface PtyCreatedMessage extends BaseMessage {
  type: "PTY_CREATED";
  requestId: string;
  sessionId: string;
  pid: number;
  cwd: string;
  cols: number;
  rows: number;
  /** True when the engine handed back an EXISTING pty (page refresh / panel
   *  reopen / a second device attaching) instead of spawning a fresh shell. */
  reattached?: boolean;
  /** Serialized resolved-grid snapshot (visible screen + bounded scrollback) to
   *  write verbatim into a fresh same-size xterm so a reattach restores what was
   *  on screen. Empty/omitted on a fresh spawn. */
  replay?: string;
  /** Unix timestamp in milliseconds of the latest PTY output in the replay. */
  replayObservedAt?: number;
  /** True when scrollback was trimmed to fit the snapshot byte budget — the
   *  visible screen is always intact. */
  replayTruncated?: boolean;
  /** UTF-8 byte length of `replay` (diagnostics). */
  replayBytes?: number;
  /** Cloud: this shell's output identity and the offset at the end of `replay`. A new shell for the same id (a
   *  worker restart, a restored shell) has a new stream, and offsets restart at 0. */
  outputStream?: string;
  outputOffset?: number;
  /** Cloud: `replay` is the output after the create's `outputOffset`, to append to the view the client kept, not a
   *  snapshot to write into a fresh one. */
  resumed?: true;
  /** For a create with `command`: what the command printed so far, and how it ended. Its later output follows in
   *  PTY_DATA. When its shell is gone, `replay` holds the same output. */
  command?: TerminalCommandState;
}
export interface PtyWriteMessage extends BaseMessage {
  type: "PTY_WRITE";
  sessionId: string;
  data: string;
  /** Older clients omit this field, and their writes count as person activity. */
  inputSource?: "user" | "auto";
  /** Clear the terminal's screen, history and saved output before writing `data`. Sent with empty `data` and no
   *  `inputSource`: an older engine or worker then writes nothing, and the relay never joins it to typed input. */
  clear?: true;
}
export interface PtyResizeMessage extends BaseMessage {
  type: "PTY_RESIZE";
  sessionId: string;
  cols: number;
  rows: number;
}
export interface PtyKillMessage extends BaseMessage {
  type: "PTY_KILL";
  sessionId: string;
  /** Ends only the command this terminal started with, like Ctrl+C and for good if that doesn't help. The terminal
   *  stays, unless that took its shell too. */
  stop?: true;
}
export interface PtyDataMessage extends BaseMessage {
  type: "PTY_DATA";
  sessionId: string;
  data: string;
  /** Cloud: the stream offset at the end of `data`, counted in UTF-16 code units of every PTY_DATA of this
   *  stream. Only offsets a frame carried can be resumed from. */
  outputOffset?: number;
  /** The terminal was cleared at this point of its output; `data` is empty. */
  clear?: true;
  /** The command this terminal started with printed `data`, not the shell before or after it. */
  command?: true;
  /** That command ended at this point of the output; `data` is empty. */
  commandEnd?: TerminalCommandEnd;
}
/** Infrastructure failures are distinct from a shell that ran and exited.
 *  Optional for backward compatibility with older engines/clients, where an
 *  absent reason means an ordinary process exit. */
export type PtyExitReason = "spawn-failed" | "host-unavailable" | "host-lost"
  /** Answers a create that only attaches or shows: there is no such terminal. */
  | "not-found";
/** Cloud worker only, with spawn-failed: why the shell could not start (closed, diagnostic; never a value or path). */
export const PTY_SPAWN_FAILURES = ["invalid_request", "no_person", "private", "limit", "lease_refused", "lease_person_mismatch",
  "personal_env_failed", "environment_invalid", "cwd_unavailable", "pty_unavailable", "io_error"] as const;
export type PtySpawnFailure = typeof PTY_SPAWN_FAILURES[number];
export interface PtyExitMessage extends BaseMessage {
  type: "PTY_EXIT";
  sessionId: string;
  exitCode: number | null;
  signal: number | null;
  reason?: PtyExitReason;
  failure?: PtySpawnFailure;
  /** The create with `command` that this refuses. */
  requestId?: string;
}

/** One shared terminal in the engine registry. */
export interface PtyTerminalInfo {
  sessionId: string;
  workspaceId: string | null;
  cwd: string;
  createdAt: number;
  /** True when the shell exited in place (kept as "(exited)", restartable) vs a
   *  live shell. An explicitly-closed terminal is removed from the registry, so
   *  it never appears here. */
  exited?: boolean;
}
/** Client → engine: list the shared terminals this client may see (optionally
 *  scoped to one workspace). The engine answers PTY_LIST_RESULT, filtered for a
 *  relay client to non-restricted workspaces. */
export interface PtyListMessage extends BaseMessage {
  type: "PTY_LIST";
  workspaceId?: string;
}
export interface PtyListResultMessage extends BaseMessage {
  type: "PTY_LIST_RESULT";
  requestId: string;
  terminals: PtyTerminalInfo[];
  /** OS roots for every live PtyService session, including Run, Setup, and
   * ephemeral command terminals. Local-only; names, session IDs, cwd, and argv
   * are deliberately omitted. Purely additive and therefore wire-compatible in
   * both directions — an old client ignores the field, and a new client treats
   * its absence as "census unavailable" rather than zero PTYs — so this
   * deliberately does NOT bump PROTOCOL_VERSION, which would strand an updated
   * remote peer against a desktop engine that has not shipped yet. */
  processPids?: number[];
  /** Local-only, additive like processPids: the numbered workspace that owns
   *  each terminal or agent process-group root, as `w-310 · zeros`. Never a
   *  title, path or session ID; roots outside a numbered workspace are absent. */
  processWorkspaces?: PtyProcessWorkspace[];
}
export interface PtyProcessWorkspace {
  pid: number;
  workspace: string;
}
/** Engine → all clients: the shared terminal set changed (one was created or
 *  exited). Clients re-fetch PTY_LIST so every device's tab strip stays in
 *  sync — multiplayer, like agent sessions. */
export interface PtyTerminalsChangedMessage extends BaseMessage {
  type: "PTY_TERMINALS_CHANGED";
}

// Inline embedded-terminal commands (`claude /mcp`, …) must use the CLI the user
// runs, resolved host-side: an absolute path, or the bare name for login-shell
// PATH resolution. LOCAL only; a relay client is never told a host binary path.

/** Client → engine: resolve the on-disk CLI binary path for an agent. */
export interface ResolveAgentBinaryMessage extends BaseMessage {
  type: "RESOLVE_AGENT_BINARY";
  agentId: string;
  /** Resolve only the trusted user or managed executable override. */
  configuredOnly?: boolean;
}
/** Engine → client: the resolved binary. `path` is an absolute path when one
 *  was found, else the bare binary name (the login-shell PATH resolves it at
 *  exec — the always-works fallback). */
export interface AgentBinaryResolvedMessage extends BaseMessage {
  type: "AGENT_BINARY_RESOLVED";
  requestId: string;
  agentId: string;
  path: string;
  /** Where the path came from (diagnostics). NB: named `resolvedVia`, not
   *  `source`, to avoid clashing with `BaseMessage.source` (browser|engine). */
  resolvedVia: "override" | "well-known" | "path" | "fallback";
}

export type BridgeMessage =
  | ConnectedMessage
  | ConnectionRejectedMessage
  | OwnerSignedOutMessage
  | HeartbeatMessage
  | EngineReadyMessage
  | DbChangedMessage
  | WorkspaceResourcesMessage
  | GithubTokenSetMessage
  | GithubTokenChangedMessage
  | GithubCredentialChangedMessage
  | EngineErrorMessage
  // Agent (browser → engine)
  | AgentListAgentsMessage
  | AgentNewSessionMessage
  | AgentOpenBoundaryPortMessage
  | AgentInitAgentMessage
  | AgentAuthenticateMessage
  | AgentPromptMessage
  | AgentCancelMessage
  | AgentStopBackgroundTaskMessage
  | AgentBackgroundTaskOutputMessage
  | AgentSteerMessage
  | AgentCloseSessionMessage
  | AgentPermissionResponseMessage
  | AgentQuestionResponseMessage
  | AgentSetModeMessage
  | AgentSetModelMessage
  | AgentCompactMessage
  | (BaseMessage & { type: "LOCAL_CHAT_QUEUE_STATE"; chatId: string; pending: boolean })
  | AgentUpdateConfigMessage
  | AgentMemorySettingsReadMessage
  | AgentMemorySettingsUpdateMessage
  | AgentMemoryResetMessage
  | AgentConfigurationProvenanceReadMessage
  | AgentProviderQuotaReadMessage
  | AgentGoalSetMessage
  | AgentGoalClearMessage
  | AgentRetrySafetyReviewMessage
  | AgentListSessionsMessage
  | AgentLoadSessionMessage
  | AgentForkConversationMessage
  | AgentValidateKeyMessage
  | AgentGenerateTitleMessage
  // Agent (engine → browser)
  | AgentAgentsListMessage
  | AgentKeyValidatedMessage
  | AgentTitleGeneratedMessage
  | AgentSessionCreatedMessage
  | AgentSessionClosedMessage
  | AgentAgentInitializedMessage
  | AgentAuthCompletedMessage
  | AgentSessionUpdateMessage
  | AgentInstallProgressMessage
  | AgentBoundaryStatusChangedMessage
  | AgentBoundaryPortsChangedMessage
  | AgentBoundaryPortOpenedMessage
  | AgentPermissionRequestMessage
  | AgentPermissionSettledMessage
  | AgentQuestionRequestMessage
  | AgentQuestionSettledMessage
  | AgentModeChangedMessage
  | AgentMemorySettingsMessage
  | AgentMemoryResetCompleteMessage
  | AgentConfigurationProvenanceMessage
  | AgentProviderQuotaMessage
  | AgentProviderQuotaUpdatedMessage
  | DesignAgentDraftMessage
  | AgentGoalChangedMessage
  | AgentSafetyReviewRetriedMessage
  | AgentSteeredMessage
  | AgentSessionsListMessage
  | AgentSessionLoadedMessage
  | AgentConversationForkedMessage
  | AgentPromptCompleteMessage
  | AgentPromptFailedMessage
  | AgentAgentStderrMessage
  | AgentAgentExitedMessage
  | AgentErrorMessage
  // Remote workspace
  | WorkspaceRequestMessage
  | WorkspaceResponseMessage
  | WorkspaceErrorMessage
  // Terminal (PTY)
  | PtyCreateMessage
  | PtyCreatedMessage
  | PtyWriteMessage
  | PtyResizeMessage
  | PtyKillMessage
  | PtyDataMessage
  | PtyExitMessage
  | PtyListMessage
  | PtyListResultMessage
  | PtyTerminalsChangedMessage
  // Agent binary resolution
  | ResolveAgentBinaryMessage
  | AgentBinaryResolvedMessage;

export function createMessageId(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

export function createMessage<M extends BridgeMessage["type"]>(
  msg: { type: M } & Omit<
    Extract<BridgeMessage, { type: M }>,
    "id" | "timestamp" | "type"
  >,
): Extract<BridgeMessage, { type: M }> {
  return {
    ...msg,
    id: createMessageId(),
    timestamp: Date.now(),
  } as Extract<BridgeMessage, { type: M }>;
}
