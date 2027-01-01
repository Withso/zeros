// Cloud workspace v2 relay contract.
//
// The Mac app speaks ordinary bridge frames (./messages) to the control plane,
// which forwards them verbatim to the workspace worker on its Boat VM. This file
// defines only the envelope between the control plane and the worker, plus the
// capabilities the shared UI reads to hide tabs a cloud workspace does not offer.
// The control plane mirrors these schemas (it deploys independently, on zod 3).
import { z } from "zod";
import { CloudAgentProviderSchema, cloudAgentProviderRecord } from "./agent-providers";
import { CloudWorkspaceEnvironmentSchema } from "./cloud-workspace-environment";
export * from "./cloud-workspace-environment";
export * from "./cloud-runtime-update";
export * from "./cloud-recovery-quiesce";
export * from "./cloud-workspace-resources";
import { MAX_BRIDGE_FRAME_BYTES } from "./schemas";
import {
  WorkspaceHistoryStateSchema as CloudV2HistoryStateSchema, WorkspaceMessageRowSchema,
} from "./workspace-transcript";
import { CloudV2ChatEditAckSchema, CloudV2PromptIdSchema, CloudV2PromptOutcomeSchema, CloudV2PromptStateSchema } from "./cloud-v2-prompts";
import { RepositorySetupPathSchema } from "./repository-setup";
import { FileLinkFolderListSchema, FileLinkNameListSchema, FileLinkRepositorySchema, FileLinkRoleSchema } from "./cloud-v2-file-links";
export { RepositorySetupPathSchema, REPOSITORY_SETUP_MAX_BYTES } from "./repository-setup";
export { CLOUD_MCP_REMOVED_CODE, CLOUD_MCP_SIGN_IN_WAIT_CODE, CLOUD_MCP_TOOL_CALL_CODE, CloudFailureSchema, CloudProviderFailureSchema, CloudMcpFailureSchema, cloudFailureMessage, mcpServerLabel, mcpServerNameFromNote } from "./cloud-failure";
export type { CloudFailure, CloudProviderFailure, CloudMcpFailure } from "./cloud-failure";

/** One run action as the Run actions editor saves it (a `[[scripts.run_actions]]` table). */
export const RepositoryRunActionSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(200),
  command: z.string().trim().min(1).max(16 * 1024),
  icon: z.string().max(64).optional(),
  run_on_create: z.boolean().optional(),
  default: z.boolean().optional(),
}).strict();
export const RepositoryBehaviorSchema = z.object({
  archive_on_merge: z.boolean().optional(),
  delete_branch_on_archive: z.boolean().optional(),
  auto_run_after_setup: z.boolean().optional(),
  review: z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[1m\])?$/).optional(),
  /** review-effort-v1: effort and Fast for reviews with the review model; absent, the chat's. */
  review_effort: z.string().regex(/^[a-z]{1,16}$/).optional(),
  review_fast: z.boolean().optional(),
  /** repository-run-actions-v1: the person's run actions for this repository, under the checkout's own files. */
  run_actions: z.array(RepositoryRunActionSchema).max(64).optional(),
}).strict();
/** A worker that layers behavior.run_actions under its checkout's run actions; older workers and desktops never receive them. */
export const REPOSITORY_RUN_ACTIONS_FEATURE = "repository-run-actions-v1";
export type RepositoryBehavior = z.infer<typeof RepositoryBehaviorSchema>;
/** Workers and desktops without it parse behavior strictly, so they never receive review_effort or review_fast. */
export const REVIEW_EFFORT_FEATURE = "review-effort-v1";
export function withoutReviewEffort<T extends RepositoryBehavior>(behavior: T): T {
  const { review_effort: _effort, review_fast: _fast, ...rest } = behavior;
  return rest as T;
}

export const CLOUD_V2_RELAY_PROTOCOL = 2;
export const CLOUD_V2_WORKER_PORT = 41783;
export const CLOUD_V2_WORKER_BRIDGE_PATH = "/v2/worker/bridge";
export const CLOUD_V2_WORKER_BRIDGE_PROTOCOL = "zeros.cloud.v2.worker";
export const CLOUD_V2_MAX_FRAME_BYTES = MAX_BRIDGE_FRAME_BYTES;
/** Rows per history frame; larger backfills are split by the sender. */
export const CLOUD_V2_MAX_HISTORY_ROWS = 500;

export const CloudV2AgentSchema = CloudAgentProviderSchema;
export type CloudV2Agent = z.infer<typeof CloudV2AgentSchema>;

/** What the shared UI may show. Cloud v2 never offers Design, the browser or
 * simulators; the UI gates those tabs on this object, not on placement. */
export const CloudV2CapabilitiesSchema = z.object({
  design: z.literal(false),
  browser: z.literal(false),
  simulators: z.literal(false),
  terminal: z.boolean(),
  files: z.boolean(),
  git: z.boolean(),
  agents: z.array(CloudV2AgentSchema).max(CloudV2AgentSchema.options.length),
  promptOutbox: z.literal(1).optional(),
  githubPullRequests: z.literal(1).optional(),
  /** Configuration delivery is sent only after a worker advertises this version. */
  mcp: z.literal(1).optional(),
}).strict();
export type CloudV2Capabilities = z.infer<typeof CloudV2CapabilitiesSchema>;

const clientId = z.uuid();

// ── Team sharing phase 2, slice B (team-sharing-2-wire.md "Slice B shapes") ──
/** Worker feature: leases, contexts and per-person execution. Only an activated workspace's capable boot uses it. */
export const ACTING_USER_FEATURE = "acting-user-v1";
/** Creator pays: the worker parses an activated config's agentLogins (which agents the current Creator can run). */
export const CREATOR_AGENT_LOGINS_FEATURE = "creator-agent-logins-v1";
/** §14.7: the desktop rolls its client token over on the SAME socket (CLOUD_CONNECTION_AUTH / RENEW / RENEWED). Sent as
 * X-Zeros-Client-Features on POST connect (with X-Zeros-Client-Instance) and offered as the subprotocol below. */
export const CLIENT_TOKEN_ROLLOVER_FEATURE = "client-token-rollover-v1";
export const CLIENT_TOKEN_ROLLOVER_PROTOCOL = "zeros.cloud.v2.client-token-rollover-v1";
const rolloverTime = z.number().int().nonnegative().max(8_640_000_000_000_000);
const rolloverSchedule = { expiresAt: rolloverTime, refreshAt: rolloverTime, retryUntil: rolloverTime };
/** Relay → desktop after handle admission: the accepted client JWT's deadline and when to roll it over (Unix ms). */
export const CloudConnectionAuthFrameSchema = z.object({ type: z.literal("CLOUD_CONNECTION_AUTH"), ...rolloverSchedule });
/** Desktop → relay: a fresh connect ticket (minted with wake:false, same instance) for the same socket. */
export const CloudConnectionRenewFrameSchema = z.object({
  type: z.literal("CLOUD_CONNECTION_RENEW"), id: z.uuid(), ticket: z.string().regex(/^zw2c_[A-Za-z0-9_-]{43}$/),
}).strict();
export const CloudConnectionRenewRefusalSchema = z.enum(["invalid_ticket", "binding_changed", "token_not_advanced", "temporarily_unavailable"]);
/** Relay → desktop: the renewal's answer, a fresh schedule or a closed refusal (no deadline change). */
export const CloudConnectionRenewedFrameSchema = z.union([
  z.object({ type: z.literal("CLOUD_CONNECTION_RENEWED"), requestId: z.uuid(), ...rolloverSchedule }),
  z.object({ type: z.literal("CLOUD_CONNECTION_RENEWED"), requestId: z.uuid(), error: z.object({ code: CloudConnectionRenewRefusalSchema }) }),
]);
/** Activated: the worker serves an activated config's agentModels (the current Creator's selectable model ids) as each
 * agent's picker list. */
export const CREATOR_AGENT_MODELS_FEATURE = "creator-agent-models-v1";
/** Activated: every commit is authored as the current Creator (VM-wide identity); leases carry the person's name for review. */
export const CREATOR_COMMIT_IDENTITY_FEATURE = "creator-commit-identity-v1";
/** A workspace of several repositories: config.workspace.root and .repositories, and a repository on GitHub token requests. */
export const WORKSPACE_REPOSITORIES_FEATURE = "workspace-repositories-v1";
/** "Fetch submodules" on a project repository: config.workspace.submodules, each fetched into its checkout read-only, and
 * a submodule's repository on GitHub token requests. */
export const WORKSPACE_SUBMODULES_FEATURE = "workspace-submodules-v1";
/** config.workspace's (and each repository's) builtCommit: the setup beside it already ran in the build of that commit, and
 * runs once more in a new workspace whose code is newer. A worker without it gets neither. */
export const SETUP_NEWER_CODE_FEATURE = "setup-newer-code-v1";
/** config.workspace.repositoryNames: in a workspace of several repositories, the names of each one renamed on GitHub. */
export const REPOSITORY_NAMES_FEATURE = "repository-names-v1";
/** config.workspace.sourceExisting: the workspace branch is an existing GitHub branch (a picked branch or pull request
 * head), checked out from origin under its own name and tracking it. A worker without it gets baseBranch = branch. */
export const CHECKOUT_SOURCE_FEATURE = "checkout-source-v1";
export const DEV_FIXTURE_GIT_FEATURE = "dev-fixture-git-v1";
/** R1 push, not poll: with config pushSignals: 1 the worker long-polls prompts 60 s, reports busy/idle on change plus
 * every 5 min, sends its activity pulse every 5 min and checks for runtime updates on a pushed hint (15 min fallback). */
export const PUSH_SIGNALS_FEATURE = "push-signals-v1";
/** R2: the worker holds who may act from the control plane's authority freshness instead of renewing each context. */
export const MESSAGE_AUTHORITY_FEATURE = "message-authority-v1";
export const PUSH_SIGNALS_REPORT_MS = 300_000;
/** The worker refreshes a long GitHub grant five minutes before its expiresAt and drops it on a login revision change
 * or a reported failure, so the control plane may grant it a longer broker deadline than two minutes. */
export const GITHUB_TOKEN_HOLD_FEATURE = "github-token-hold-v1";
/** The worker also drops a held GitHub grant as soon as it sees a new login revision (an activity reply or a pushed
 * configuration), before that configuration applies, so the control plane may hold it for hours, as Conductor does. */
export const GITHUB_TOKEN_LONG_HOLD_FEATURE = "github-token-hold-v2";
export const PUSH_SIGNALS_RUNTIME_CHECK_MS = 900_000;
const creatorModelIds = z.array(z.string().max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*(?:\[1m\])?$/)).max(128)
  .refine(value => new Set(value).size === value.length, "Duplicate model ids");
/** A decimal bigint string, 1..9223372036854775806, never a JSON number. */
const GENERATION = /^[1-9][0-9]{0,18}$/;
// The regex is checked again inside the refine: zod still runs a refine after a failed regex, and BigInt() throws on non-digits.
export const CloudV2GenerationSchema = z.string().regex(GENERATION)
  .refine(value => GENERATION.test(value) && BigInt(value) <= 9223372036854775806n, "Generation out of range");
/** Why a context ended (renew refusals and revoke-context pushes). */
export const CloudV2ContextReasonSchema = z.enum(["completed", "cancelled", "access_revoked", "actor_changed", "expired", "worker_changed", "client_closed"]);
export type CloudV2ContextReason = z.infer<typeof CloudV2ContextReasonSchema>;
/** One bridge frame, opaque to the relay. Both ends parse it with ./schemas. */
const frame = z.unknown();

/** The same row Local persists from `applyUpdate` (engine db/messages). */
/** history-digest-v1 (not advertised until the control plane's half lands): on reconnect the worker reads each chat's
 * stored digest once and re-sends only chats whose content differs. Any doubt means today's full replacement. */
export const HISTORY_DIGEST_FEATURE = "history-digest-v1";
/** history-batch-v1: frames that queued together, from any chats, in one request and one control-plane transaction. */
export const HISTORY_BATCH_FEATURE = "history-batch-v1";
/** history-cadence-v1: a running turn's server copy follows the cadence the control plane names in config.historyCadence
 * ("turn-30s": at most once per 30 s plus boundaries); absent, today's timings. */
export const HISTORY_CADENCE_FEATURE = "history-cadence-v1";
/** history-gzip-v1: with config.historyGzip, the worker may send a history batch body with Content-Encoding: gzip. */
export const HISTORY_GZIP_FEATURE = "history-gzip-v1";
/** history-gzip-v1: a gzip batch may inflate to at most this many times its compressed size (and never past
 * CLOUD_V2_MAX_FRAME_BYTES). One frame may legitimately reach the frame cap alone, so the size cap cannot be lower; the
 * ratio keeps a sender's upload proportional to the inflation it asks for. Real transcript batches measured 2-5x, at
 * most 25x; the worker sends a batch past the ratio as plain JSON instead. */
export const CLOUD_V2_HISTORY_GZIP_MAX_RATIO = 32;
/** A worker that takes a new turn's lease from its begin reply (one request instead of two). */
export const BEGIN_LEASE_FEATURE = "begin-lease-v1";
export const CLOUD_V2_MAX_HISTORY_BATCH_FRAMES = 50;
/** boot-timings-v1: the worker reports when it listens, sends and gets its hello acknowledged, and first accepts an
 * inbound relay, so one wake reads on one timing line. Opt-in by config.bootTimings for workers that advertise it. */
export const BOOT_TIMINGS_FEATURE = "boot-timings-v1";
/** checkout-failure-cause-v1: a failed checkout names its Git step and a closed reason (never Git's output) on the
 * checkout-failed route, sent only with config.checkoutFailureCause. */
export const CHECKOUT_FAILURE_CAUSE_FEATURE = "checkout-failure-cause-v1";
/** checkout-upstream-v1: checkout reports carry the branch's upstream head, sent only with config.checkoutUpstream,
 * so a push the worker sees reaches every Mac as a catalog hint. */
export const CHECKOUT_UPSTREAM_FEATURE = "checkout-upstream-v1";
export const CloudV2CheckoutFailureSchema = z.object({
  step: z.enum(["clone", "fetch", "switch", "merge", "show-ref", "symbolic-ref", "rev-parse", "for-each-ref", "update-ref",
    "check-ref-format", "ls-remote", "cat-file", "status", "config", "merge-base", "other", "prepare"]),
  reason: z.enum(["local_changes", "untracked_files", "unmerged_index", "index_locked", "missing_ref", "already_exists",
    "auth_failed", "remote_unreachable", "timeout", "cancelled", "output_limit", "spawn_failed", "invalid_state", "unknown"]),
}).strict();
export type CloudV2CheckoutFailure = z.infer<typeof CloudV2CheckoutFailureSchema>;
const failureWord = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
/** One failed turn for the control plane's log: closed words, and the provider's own code and HTTP status. Never its text,
 * a chat or a person. An older control plane answers 404, which changes nothing. */
export const CloudV2TurnFailureSchema = z.object({
  agent: z.enum(["claude", "codex", "cursor"]), kind: failureWord, step: failureWord, reason: failureWord, cloud: failureWord.optional(),
  code: z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/).optional(), status: z.number().int().min(100).max(599).optional(),
  /** Whether the agent had written, thought or used a tool in this turn. */
  answered: z.boolean(),
}).strict();
export type CloudV2TurnFailure = z.infer<typeof CloudV2TurnFailureSchema>;
export const CLOUD_V2_MAX_DIGEST_CHATS = 4096;
export const CloudV2HistoryDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
/** history-digest-deletions-v1: the reply also names the control plane's soft-deleted chats (kept until the workspace
 * is deleted), sent only to a worker that advertised it. */
export const HISTORY_DIGEST_DELETIONS_FEATURE = "history-digest-deletions-v1";
export const CloudV2HistoryDigestsReplySchema = z.object({ chats: z.array(z.object({
  chatId: z.string().min(1).max(256), digest: CloudV2HistoryDigestSchema.nullable() }).strict()).max(CLOUD_V2_MAX_DIGEST_CHATS),
  deleted: z.array(z.string().min(1).max(256)).max(CLOUD_V2_MAX_DIGEST_CHATS).optional() }).strict()
  .refine(value => value.chats.length + (value.deleted?.length ?? 0) <= CLOUD_V2_MAX_DIGEST_CHATS, "Too many chats")
  .refine(value => { const live = new Set(value.chats.map(chat => chat.chatId)); return !(value.deleted ?? []).some(id => live.has(id)); },
    "A chat cannot be both live and deleted");
export type CloudV2HistoryDigestsReply = z.infer<typeof CloudV2HistoryDigestsReplySchema>;
export const INTERACTION_RESULT_FEATURE = "interaction-result-v1";
/** The choice made on the card, independent of later provider output or successful rule installation. */
export const PermissionRecordSchema = z.union([
  z.object({ state: z.literal("waiting") }).strict(),
  z.object({ state: z.enum(["allowed", "denied"]), scope: z.enum(["session", "chat", "project", "rule"]).optional() }).strict(),
]);
export type PermissionRecord = z.infer<typeof PermissionRecordSchema>;
export const InteractionResultSchema = z.union([
  z.object({ reason: z.literal("answered"), replyId: z.string().min(1).max(256).optional() }).strict(),
  z.object({ reason: z.enum(["expired", "stopped", "rule", "turn-ended", "parked"]) }).strict(),
]);
export type InteractionResult = z.infer<typeof InteractionResultSchema>;
export const CloudV2MessageRowSchema = WorkspaceMessageRowSchema.extend({ payload: z.string().max(1_000_000) });
export type CloudV2MessageRow = z.infer<typeof CloudV2MessageRowSchema>;
/** Optional history projection. Never part of the stored message payload. */
export type CloudV2ContextRow = CloudV2MessageRow & { contextFull?: true };

/** A chat row as `chats.list` returns it; validated by its readers. */
const chatRow = z.object({ id: z.string().min(1).max(256) }).loose();

/** A transcript cut retires older delivery bubbles, not their receipts. */
export { CloudV2HistoryStateSchema };
export type CloudV2HistoryState = z.infer<typeof CloudV2HistoryStateSchema>;

/** Durable mirror so the app can read history while the VM sleeps. */
export const CloudV2HistoryFrameSchema = z.object({
    t: z.literal("history"),
    chats: z.array(chatRow).max(CLOUD_V2_MAX_HISTORY_ROWS).optional(),
    chatDeletions: z.array(z.string().min(1).max(256)).max(CLOUD_V2_MAX_HISTORY_ROWS).optional(),
    messages: z.object({
      chatId: z.string().min(1).max(256),
      rows: z.array(CloudV2MessageRowSchema.extend({ result: InteractionResultSchema.optional(), permission: PermissionRecordSchema.optional() })).max(CLOUD_V2_MAX_HISTORY_ROWS),
      replace: z.literal(true).optional(),
      historyState: CloudV2HistoryStateSchema.optional(),
      /** history-digest-v1: only on the final frame of a chat's replacement (the control plane stamps it there). */
      digest: CloudV2HistoryDigestSchema.optional(),
    }).strict().refine(value => !value.historyState || value.replace === true, "History state requires replacement").optional(),
    /** chat-edit-v1 only: edits whose chat rows this same batch carries. */
    chatEditAcks: z.array(CloudV2ChatEditAckSchema).max(128).optional(),
  }).strict();

/** setup-status-v1: `POST /v2/cloud/worker/setup` body, and the workspace
 * document's top-level `setup`. Times are epoch milliseconds. No path, script
 * or log crosses the wire. */
export const CLOUD_V2_SETUP_STATES = ["running", "succeeded", "failed", "interrupted"] as const;
export const CloudV2SetupStatusSchema = z.object({
  state: z.enum(CLOUD_V2_SETUP_STATES),
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative().optional(),
  exitCode: z.number().int().optional(),
  reason: z.enum(["timed_out", "script_refused", "source_changed"]).optional(),
}).strict();
export type CloudV2SetupStatus = z.infer<typeof CloudV2SetupStatusSchema>;
/** workspace-repositories-v1: a repository after the first of a workspace of several reports its own setup. */
export const CloudV2RepositorySetupStatusSchema = z.object({
  repository: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/),
  status: CloudV2SetupStatusSchema,
}).strict();
export type CloudV2RepositorySetupStatus = z.infer<typeof CloudV2RepositorySetupStatusSchema>;

/** The workspace document's top-level `agentCost`: the running total of turns
 * whose mirrored prompt row carried `turnSummary.usage.totalCostUsd`. */
export const CloudV2AgentCostSchema = z.object({ totalUsd: z.number().nonnegative().finite(), estimated: z.boolean() }).strict();
export type CloudV2AgentCost = z.infer<typeof CloudV2AgentCostSchema>;

/** live-waiting-v1: chats whose running turn waits for a person, sent whole. */
export const CloudV2WaitingChatsSchema = z.array(z.string().min(1).max(256)).max(128);
/** `seq` counts this boot's sets from 0; the control plane applies a set only when its seq is newer than the last it applied. */
export const CloudV2WaitingSchema = z.object({ seq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), chats: CloudV2WaitingChatsSchema }).strict();
/** The reply's `waiting` echoes the seq the control plane accepted (applied or already superseded); without it the set stays pending. */
const WaitingAcceptedSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const CloudV2WorkerFrameSchema = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("hello"),
    protocol: z.literal(CLOUD_V2_RELAY_PROTOCOL),
    workerVersion: z.string().min(1).max(64),
    capabilities: CloudV2CapabilitiesSchema,
  }).strict(),
  /** `"*"` reaches every attached app connection. */
  z.object({ t: z.literal("frame"), clientId: z.union([clientId, z.literal("*")]), frame }).strict(),
  CloudV2HistoryFrameSchema,
  /** Idle means no running agent turn or recent terminal activity. */
  z.object({ t: z.literal("idle"), idle: z.boolean() }).strict(),
  /** Negotiated worker-push-v1 only; the socket supplies workspace authority. */
  z.object({ t: z.literal("activity"), id: z.uuid(), idle: z.boolean(), waiting: CloudV2WaitingSchema.optional() }).strict(),
  z.object({ t: z.literal("request"), id: z.uuid(), kind: z.literal("github-token"), purpose: z.enum(["git", "gh"]).optional(), failedTokenSha256: z.string().length(64).regex(/^[a-f0-9]{64}$/).optional(),
    /** Team sharing slice B (activated acting-user-v1 only): the execution context whose person's credential is asked for. */
    contextId: z.uuid().optional(),
    /** workspace-repositories-v1: which of the workspace's repositories the token is for; the first without one. */
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional() }).strict(),
  z.object({ t: z.literal("stop-ack"), id: z.uuid() }).strict(),
]);
export type CloudV2WorkerFrame = z.infer<typeof CloudV2WorkerFrameSchema>;

const proxy = z.object({ baseUrl: z.url(), token: z.string().min(16).max(4096), expiresAt: z.number().int() }).strict();
const secret = z.string().min(16).max(16384);
/** A commit identity (config, and phase 2 leases). */
export const CloudV2GitIdentitySchema = z.object({
  name: z.string().trim().min(1).max(256).refine(value => !/[<>\p{Cc}]/u.test(value)),
  email: z.string().regex(/^[1-9][0-9]{0,15}\+[A-Za-z0-9_.-]{1,100}@users\.noreply\.github\.com$/),
}).strict();
/** Agent logins by provider (config, and phase 2 turn leases with exactly one key). */
export const CloudV2AgentLoginsSchema = z.object({
  codex: proxy.optional(),
  claude: z.union([z.object({ oauthToken: secret }).strict(), z.object({ apiKey: secret }).strict()]).optional(),
  cursor: z.object({ apiKey: z.string().min(1).max(4096) }).strict().optional(),
}).strict();

const mcpValues = z.record(z.string().min(1).max(256), z.string().max(16384))
  .refine(value => Object.keys(value).length <= 128, "Too many MCP values");
const mcpToolMode = z.enum(["off", "ask", "allow"]);
/** Per-tool Off, Ask or Allow. Sent only to a consumer that negotiated it;
 * older consumers parse this schema strictly and receive `disabled_tools`. */
export const McpToolPermissionsSchema = z.object({
  v: z.literal(1),
  defaults: z.object({ read_only: mcpToolMode.optional(), changes: mcpToolMode.optional() }).strict().optional(),
  tools: z.record(z.string().min(1).max(256).refine(name => name !== "__proto__"), mcpToolMode)
    .refine(value => Object.keys(value).length <= 1024, "Too many MCP tools").optional(),
}).strict();
export type McpToolPermissions = z.infer<typeof McpToolPermissionsSchema>;
/** `member_tool_permissions` (U9): the delivering person's own stricter rules for an organization server, beside the
 * admin's `tool_permissions`. The runtime applies the stricter of the two modes for each tool, Off over Ask over Allow. */
/** `account` (mcp-tool-account-v1): the delivering person's account on the server, by its address or label, for the chat's
 * Ask card ("· as ada@acme.example"). Display only: never a token, never used to choose a credential. */
export const McpAccountNameSchema = z.string().min(1).max(128).refine(value => [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const mcpIdentity = { id: z.uuid(), name: z.string().min(1).max(128), tool_permissions: McpToolPermissionsSchema.optional(),
  member_tool_permissions: McpToolPermissionsSchema.optional(), account: McpAccountNameSchema.optional() };
/** Private delivery only. These values must never enter history or diagnostics. */
export const RuntimeMcpServerSchema = z.discriminatedUnion("transport", [
  z.object({ ...mcpIdentity, transport: z.literal("stdio"), command: z.string().min(1).max(4096),
    args: z.array(z.string().max(8192)).max(128).optional(), cwd: z.string().max(4096).optional(),
    env: mcpValues.optional(), listen_url: z.string().min(1).max(4096).optional(),
  }).strict(),
  ...(["http", "sse"] as const).map(transport => z.object({ ...mcpIdentity, transport: z.literal(transport),
    url: z.string().min(1).max(4096), headers: mcpValues.optional(), auth: z.enum(["none", "header", "oauth"]).optional(),
    disabled_tools: z.array(z.string().min(1).max(256)).max(1024).optional(),
  }).strict()),
]);
export type RuntimeMcpServer = z.infer<typeof RuntimeMcpServerSchema>;

export const CloudV2ControlFrameSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("push"), prompts: z.boolean(), runtimeUpdate: z.literal(true).optional() }).strict(),
  z.object({ t: z.literal("activity-reply"), id: z.uuid(), prompts: z.boolean(),
    loginRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    state: z.enum(["creating", "starting", "running", "stopping", "stopped", "failed", "deleting", "deleted"]),
    waiting: WaitingAcceptedSchema.optional(),
  }).strict(),
  z.object({ t: z.literal("prompts") }).strict(),
  /** passive (Order 3): a syncing Mac; never activity, never in the census, sync reads only. */
  z.object({ t: z.literal("open"), clientId, cutRevision: z.literal(true).optional(), attachmentResume: z.literal(true).optional(), fileSizes: z.literal(true).optional(), interactionResults: z.literal(true).optional(), setupRerun: z.literal(true).optional(), mcpFormFields: z.literal(true).optional(), contextCompact: z.literal(true).optional(), passive: z.literal(true).optional(),
    /** The worker's own inbound bridge only: the syncing Mac's device id (never from the control plane). */
    device: z.string().uuid().optional(),
    /** The worker's own inbound bridge only: a Mac's direct terminal socket, limited to `PTY_*` frames. */
    terminal: z.literal(true).optional(),
    /** The worker's own inbound bridge only: a Mac's direct read socket, limited to the read list (direct-reads-v1). */
    reader: z.literal(true).optional(),
    /** The worker's own inbound bridge only (sync-repositories-v1): the one repository a syncing client's grant names. */
    repository: z.object({ position: z.number().int().min(0).max(9), repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
      folder: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/) }).strict().optional(),
    /** The worker's own inbound bridge only (file-link-v1): the link client a verified `link-open` grant opened, never sent by
     * the control plane as an `open`. Served its role's operations on exactly these paths, and never activity. */
    link: z.object({ id: z.uuid(), role: FileLinkRoleSchema, userId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
      epoch: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), paths: FileLinkNameListSchema.optional(), folders: FileLinkFolderListSchema.optional(), v: z.literal(2).optional(),
      repository: FileLinkRepositorySchema.optional() }).strict().optional(),
    /** The worker's own inbound bridge only: the control plane's id for this client, its lease authority, kept beside the per-carrier local routing id. */
    authorityClientId: clientId.optional(),
    /** Activated acting-user-v1 only: the CP-authored person and client context; a worker never trusts a client's claim. */
    userId: z.uuid().optional(), contextId: z.uuid().optional() }).strict(),
  /** Activated acting-user-v1 only: end that context now (a lost push is caught by renew or expiry). */
  z.object({ t: z.literal("revoke-context"), contextId: z.uuid(), reason: CloudV2ContextReasonSchema }).strict(),
  z.object({ t: z.literal("close"), clientId }).strict(),
  z.object({ t: z.literal("frame"), clientId, frame }).strict(),
  z.object({ t: z.literal("stop"), archive: z.literal(true).optional(), id: z.uuid() }).strict(),
  /** Sent after hello and again before any proxy token expires or a login
   * changes. HTTPS revision polling repairs a missed push. The control plane
   * owns proxy token refresh. */
  z.object({
    t: z.literal("config"),
    botParent: z.object({ chatId: z.uuid(), fast: z.boolean(), projectless: z.literal(true).optional() }).strict().optional(),
    environment: CloudWorkspaceEnvironmentSchema.optional(),
    environmentReload: z.literal(1).optional(),
    promptOutbox: z.literal(1).optional(),
    messageAuthority: z.literal(1).optional(),
    runtimeUpdate: z.literal(1).optional(),
    pushSignals: z.literal(1).optional(),
    /** live-waiting-v1: activity reports may name the chats whose turn waits for a person. */
    liveWaiting: z.literal(1).optional(),
    planUsage: z.literal(1).optional(),
    agentInteractions: z.literal(1).optional(),
    codeReview: z.object({
      userId: z.uuid(),
      userName: z.string().min(1).max(256).refine(value => !!value.trim() && !/[\u0000-\u001f\u007f]/.test(value)).optional(),
    }).strict().optional(),
    historyReplacement: z.literal(1).optional(),
    /** history-digest-v1: the control plane stores per-chat digests and serves history/digests. */
    historyDigest: z.literal(1).optional(),
    /** history-batch-v1: the control plane accepts history/batch. */
    historyBatch: z.literal(1).optional(),
    /** turn-events-v1: outcomes and retirements ride in the history batch (only with historyBatch). */
    turnEvents: z.literal(1).optional(),
    interactionResults: z.literal(1).optional(),
    /** history-cadence-v1: the running turn's server-copy cadence (CLOUD_V2_HISTORY_CADENCE=conductor). */
    historyCadence: z.literal("turn-30s").optional(),
    /** history-gzip-v1: history/batch accepts a gzip body (CLOUD_V2_HISTORY_GZIP_ENABLED). */
    historyGzip: z.literal(1).optional(),
    /** boot-timings-v1: the control plane accepts CloudV2WorkerBootTimingSchema on the timing route. */
    bootTimings: z.literal(1).optional(),
    /** checkout-failure-cause-v1: the checkout-failed route accepts CloudV2CheckoutFailureSchema. */
    checkoutFailureCause: z.literal(1).optional(),
    /** checkout-upstream-v1: the github-checkout route accepts upstreamSha. */
    checkoutUpstream: z.literal(1).optional(),
    /** direct-github-v1: the worker answers github.prRead on its read sockets (CLOUD_V2_DIRECT_GITHUB_ENABLED). */
    directGithub: z.literal(1).optional(),
    /** drive-v1: only a project binding. The worker obtains its own short-lived ticket. */
    drive: z.strictObject({ project: z.uuid(), private: z.boolean() }).optional(),
    gitIdentity: CloudV2GitIdentitySchema.nullable().optional(),
    /** creator-commit-identity-v1 only: "creator" = gitIdentity is the current Creator's (null: none stored, commits refuse);
     * "actor" = no Creator, each context commits as its own person. Absent: N−1 behaviour. */
    gitIdentitySource: z.enum(["creator", "actor"]).optional(),
  githubPullRequests: z.literal(1).optional(),
    githubUserTokens: z.literal(1).optional(),
    /** local-commands-v1 workers only, while the organization allows local
     * commands (provisional until the control plane's design is final). */
    localCommands: z.literal(1).optional(),
    /** Wire v1.3: RunLocalCommand offers and sends `reason`. */
    localCommandReason: z.literal(1).optional(),
    /** device-commands-v1 workers with local commands, while paired-computer commands are on: RunLocalCommand offers
     * `device` and ListCommandTargets joins it. */
    deviceCommands: z.literal(1).optional(),
    workspaceCommands: z.literal(1).optional(),
    /** agent-handovers-v1, in a workspace without acting users: its owner has a computer. */
    agentHandovers: z.literal(1).optional(),
    /** notify-user-v1: NotifyUser on zeros_workspace (batch B1). */
    notifyUser: z.literal(1).optional(),
    loginRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
    /** Activated team sharing: personal material comes only from leases (agents {}, gitIdentity null here). */
    actingUser: z.literal(1).optional(),
    /** The persisted create/start/restart/wake initiator's setup context (bootstrap lease). */
    bootstrapContextId: z.uuid().optional(),
    /** Creator pays (creator-agent-logins-v1 only): the agents the CURRENT Creator has a selected login for, true-only and
     * sparse, fenced by loginRevision. Presentation only, never a credential; {} is known-empty, absent is unknown. */
    agentLogins: cloudAgentProviderRecord(z.literal(true)).optional(),
    /** creator-agent-models-v1 only: the CURRENT Creator's selectable model ids per agent, from the same snapshot and
     * loginRevision as agentLogins. Sparse; no login, no entry. Ids only, never a credential. */
    agentModels: cloudAgentProviderRecord(creatorModelIds).optional(),
    /** Sent only to workers advertising workspace-api-v1 whose workspace has
     * API access. The token is fixed for one VM run (create or wake until stop). */
    api: z.object({
      url: z.url({ protocol: /^https$/ }).max(2048),
      token: z.string().regex(/^zw2a_[A-Za-z0-9_-]{43}$/),
    }).strict().optional(),
    mcpServers: z.array(RuntimeMcpServerSchema).max(128).optional(),
    /** mcp-keep-running-v1 (D87): servers this configuration leaves out only because of a member's choice (turn-off, Used
     * in). A turn already running may keep calling one it started with until it ends; a turn that starts later never gets
     * it. Any other server the configuration leaves out (admin off, delete, scope) goes at once. */
    mcpKeepRunning: z.array(z.uuid()).max(128).optional(),
    /** mcp-off-here-v1 (U6): servers the person's Used in leaves out of the workspace's repositories, by name, for the
     * chat's Tools list ("Off for this repository"). Names only: the worker never starts them. */
    mcpOffHere: z.array(z.string().min(1).max(256)).max(128).optional(),
    workspace: z.object({
      id: z.uuid(),
      organizationId: z.uuid(),
      checkoutPath: z.string().min(1).max(1024),
      repository: z.string().min(1).max(512),
      devFixture: z.object({
        url: z.string().regex(/^https:\/\/dev-api\.zeros\.build\/p\/zd-[a-z0-9]{8}\/[0-9a-f]{12}\/v1\/github\/fixture\/git$/),
        capability: z.string().regex(/^[a-f0-9]{64}$/),
      }).strict().optional(),
      github: z.object({ repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
        repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
        previousRepositories: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)).max(102),
      }).strict().optional(),
      /** Created from the locally available baseCommit, else the on-disk baseBranch. */
      branch: z.string().min(1).max(255),
      baseBranch: z.string().min(1).max(255),
      /** Delivered only with checkout-v2; the base head recorded at creation. */
      baseCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
      /** Delivered only with checkout-source-v1: a missing branch is created from origin/<branch>, tracking it,
       * instead of from the base; baseCommit is then that branch's head at creation. */
      sourceExisting: z.literal(true).optional(),
      /** Delivered only with workspace-setup-v1; runs once after a new checkout. */
      setup: z.string().max(8000).optional(),
      setupScript: RepositorySetupPathSchema.optional(),
      /** Delivered only with setup-newer-code-v1. */
      builtCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
      behavior: RepositoryBehaviorSchema.optional(),
      /** workspace-repositories-v1, a workspace of several repositories: the project folder, where agents and
       * terminals start and every workspace path is relative to. Absent: the checkout is the root. */
      root: z.string().min(1).max(1024).optional(),
      /** workspace-repositories-v1: every repository in position order, the first equal to the fields above. */
      repositories: z.array(z.object({
        repository: z.string().min(1).max(512),
        checkoutPath: z.string().min(1).max(1024),
        github: z.object({ repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
          repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
          previousRepositories: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)).max(102),
        }).strict().optional(),
        branch: z.string().min(1).max(255),
        baseBranch: z.string().min(1).max(255),
        baseCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
        setup: z.string().max(8000).optional(),
        setupScript: RepositorySetupPathSchema.optional(),
        builtCommit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
      behavior: RepositoryBehaviorSchema.optional(),
        /** Creator path: this repository's own pinned environment, seeded into its checkout. */
        environment: CloudWorkspaceEnvironmentSchema.optional(),
      }).strict()).max(10).optional(),
      /** Delivered only with repository-names-v1: each repository renamed on GitHub, by its number. Its name now comes first,
       * then the earlier ones it still answers to. `repository` above stays its key between worker and control plane. */
      repositoryNames: z.array(z.object({
        repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/),
        names: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/)).min(1).max(102),
      }).strict()).min(1).max(10).optional(),
      /** workspace-submodules-v1: the submodules to bring each repository's checkout to (position 0 is the first). The
       * worker checks every field again; a submodule's token is read-only, so pushing from one is refused. */
      submodules: z.array(z.object({
        position: z.number().int().min(0).max(9),
        path: z.string().min(1).max(1024),
        repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/),
        commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/),
        gitDir: z.string().regex(/^modules\/[0-9a-f]{64}(\/modules\/[0-9a-f]{64}){0,2}$/),
        /** GitHub reported it public at create: fetched with no credential (no helper, no prompt, no token). */
        public: z.literal(true).optional(),
      }).strict()).min(1).max(320).optional(),
    }).strict(),
    agents: CloudV2AgentLoginsSchema,
  }).strict(),
  z.object({ t: z.literal("reply"), id: z.uuid(), token: z.string().min(1).max(8192), expiresAt: z.number().int() }).strict(),
  z.object({ t: z.literal("refusal"), id: z.uuid(), code: z.string().min(1).max(64) }).strict(),
]).refine(frame => {
  if (frame.t !== "config") return true;
  const { botParent, workspace, ...config } = frame;
  if (!botParent?.projectless) return workspace.repositories === undefined || workspace.repositories.length >= 2;
  return workspace.repositories?.length === 0 && workspace.repository === "bot" && workspace.branch === "bot"
    && workspace.baseBranch === "bot" && workspace.checkoutPath === "/home/user/bot"
    && Object.keys(workspace).every(key => ["id", "organizationId", "repository", "branch", "baseBranch", "checkoutPath", "repositories"].includes(key))
    && !config.environment && !config.actingUser && !config.api && !config.mcpServers && !config.githubUserTokens && !config.githubPullRequests;
});
export type CloudV2ControlFrame = z.infer<typeof CloudV2ControlFrameSchema>;

/** Worker-only HTTPS inputs. Bearer tokens scope them to one workspace; the
 * boot id fences a prior process after wake. History retries reuse sequence. */
export const CloudV2WorkerHelloSchema = z.object({
  protocol: z.literal(CLOUD_V2_RELAY_PROTOCOL),
  runtimeSha256: z.string().regex(/^[0-9a-f]{64}$/), bootId: z.uuid(),
}).strict();
export const CloudV2WorkerHistorySchema = CloudV2HistoryFrameSchema.extend({ bootId: z.uuid(), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const CLOUD_V2_MAX_TURN_EVENTS = 50;
export const CloudV2WorkerHistoryBatchSchema = z.object({ bootId: z.uuid(), sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - CLOUD_V2_MAX_HISTORY_BATCH_FRAMES),
  frames: z.array(CloudV2HistoryFrameSchema.omit({ t: true }).strict()).max(CLOUD_V2_MAX_HISTORY_BATCH_FRAMES),
  /** turn-events-v1 (config.turnEvents): prompt outcomes and context retirements, applied after the frames in the same
   * transaction, each in its own savepoint. A batch may carry only events (no frames; the sequence does not move). */
  events: z.array(z.lazy(() => CloudV2TurnEventSchema)).max(CLOUD_V2_MAX_TURN_EVENTS).optional() }).strict()
  .refine(value => value.frames.length > 0 || (value.events?.length ?? 0) > 0, "A batch carries frames or events");
/** turn-events-v1: what Conductor's worker sends as session notifications, here in the history batch. */
export const TURN_EVENTS_FEATURE = "turn-events-v1";
/** live-waiting-v1 (config.liveWaiting): an activity report may carry `waiting`, the complete set of chats whose running
 * turn waits for a person. Absent means no information; an empty set clears. */
export const LIVE_WAITING_FEATURE = "live-waiting-v1";
/** mcp-keep-running-v1: the worker parses config.mcpKeepRunning and keeps those servers only for turns already running. */
export const MCP_KEEP_RUNNING_FEATURE = "mcp-keep-running-v1";
/** mcp-off-here-v1: the worker parses config.mcpOffHere and lists those servers as off for this repository. */
export const MCP_OFF_HERE_FEATURE = "mcp-off-here-v1";
/** mcp-tool-permissions-v1: the worker enforces each server's `tool_permissions` (Off, Ask through the chat, Allow, with
 * Read-only and Can make changes defaults) for every transport. Without it a worker gets no `tool_permissions`, Ask as Off in
 * `disabled_tools`, and no server whose rules `disabled_tools` cannot carry (non-Allow defaults, stdio tool rules). */
export const MCP_TOOL_PERMISSIONS_WORKER_FEATURE = "mcp-tool-permissions-v1";
/** mcp-member-tool-rules-v1 (U9): the worker applies each server's `member_tool_permissions` beside its `tool_permissions`,
 * the stricter mode winning for each tool. Without it the control plane folds them into `tool_permissions` and
 * `disabled_tools`, never looser. */
export const MCP_MEMBER_TOOL_RULES_WORKER_FEATURE = "mcp-member-tool-rules-v1";
/** mcp-always-allow-v1: the worker reads a turn lease's `mcpEditable` and, for those servers only, offers Always allow on the
 * chat's Ask card, saved through the worker's `mcp/:id/always-allow` as the turn's person. Without it the control plane
 * leaves `mcpEditable` out, and the card offers Allow once and Deny. */
export const MCP_ALWAYS_ALLOW_WORKER_FEATURE = "mcp-always-allow-v1";
/** mcp-tool-account-v1: the worker parses each server's `account` and names it on the chat's Ask card. Without it the
 * control plane leaves `account` out. */
export const MCP_TOOL_ACCOUNT_WORKER_FEATURE = "mcp-tool-account-v1";
/** agent-handovers-v1: the worker offers its agents the person's own computers (`agentHandovers` in the configuration, or in the
 * turn's lease where each turn has its person). Without it both leave the field out. */
export const AGENT_HANDOVERS_WORKER_FEATURE = "agent-handovers-v1";
export const CloudV2TurnEventSchema = z.discriminatedUnion("t", [
  z.object({ t: z.literal("outcome"), outcome: CloudV2PromptOutcomeSchema }).strict(),
  z.object({ t: z.literal("retired"), contextId: z.uuid(), retired: z.lazy(() => CloudV2RetiredRequestSchema) }).strict(),
]);
export type CloudV2TurnEvent = z.infer<typeof CloudV2TurnEventSchema>;
/** One result per event, in order: its reply, or the refusal its own route would have answered (4xx only). */
export const CloudV2TurnEventResultSchema = z.union([
  z.object({ ok: z.literal(true), value: z.record(z.string(), z.unknown()) }).strict(),
  z.object({ ok: z.literal(false), status: z.number().int().min(400).max(499), code: z.string().regex(/^[a-z0-9_]{1,64}$/).optional() }).strict(),
]);
export const CloudV2WorkerHistoryBatchReplySchema = z.object({ sequence: z.number().int().nonnegative(),
  events: z.array(CloudV2TurnEventResultSchema).max(CLOUD_V2_MAX_TURN_EVENTS).optional() }).strict();
export const PLAN_USAGE_FEATURE = "plan-usage-v1";
const usageTime = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const usageId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
/** Only the private HTTP activity request carries readings. The server determines the payer and whether a login has plan limits. */
const CloudPlanObservationSchema = z.object({
  provider: z.enum(["claude", "codex"]), loginRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/), contextId: z.uuid().optional(),
  observedAt: usageTime, plan: usageId.nullable(),
  windows: z.array(z.object({ id: usageId, usedPercent: z.number().min(0).max(100).nullable(), resetsAt: usageTime.nullable() }).strict()).min(1).max(2).nullable(),
}).strict();
export type CloudPlanObservation = z.infer<typeof CloudPlanObservationSchema>;
export const CloudV2WorkerActivitySchema = z.object({ idle: z.boolean(), waiting: CloudV2WaitingSchema.optional(),
  planUsage: z.array(CloudPlanObservationSchema).min(1).max(8).optional() }).strict();
export const CloudV2WorkerActivityReplySchema = z.object({
  loginRevision: z.string().regex(/^(0|[1-9][0-9]{0,19})$/),
  state: z.enum(["creating", "starting", "running", "stopping", "stopped", "failed", "deleting", "deleted"]),
  prompts: z.boolean().optional(),
  waiting: WaitingAcceptedSchema.optional(),
}).strict();

/** Optional diagnostics travel on their own HTTPS endpoint, never in a strict
 * hello/history frame. No command, path, provider output or credential values. */
export const CloudV2WorkerTimingSchema = z.object({
  phase: z.enum(["worker_checkout", "worker_checkout_fetch", "worker_checkout_switch", "worker_session_store", "worker_services", "worker_configure",
    "worker_services_review", "worker_services_workspace", "worker_services_mcp", "worker_reconfigure", "worker_reconfigure_workspace", "worker_reconfigure_mcp", "worker_reconfigure_ready",
    "worker_workspace_state", "worker_workspace_metadata", "worker_workspace_remote", "worker_workspace_poll", "worker_workspace_watch"]),
  durationMs: z.number().int().nonnegative().max(3_600_000),
}).strict();
export type CloudV2WorkerTiming = z.infer<typeof CloudV2WorkerTimingSchema>;
/** The inbound upgrade outcomes the worker itself returns (101 accepted; the rest are its refusals). */
export const CLOUD_V2_INBOUND_STATUSES = [101, 400, 401, 404, 429, 503] as const;
const inboundStatus = z.union([z.literal(101), z.literal(400), z.literal(401), z.literal(404), z.literal(429), z.literal(503)]);
/** boot-timings-v1 marks, on the worker's own clocks: uptimeMs since process start, atMs its wall clock, the boot id and
 * the hello attempt they belong to. worker_first_inbound is the first ACCEPTED (101) relay; firstStatus and refusedBefore
 * tell it apart from earlier refusals. */
export const CloudV2WorkerBootTimingSchema = z.object({
  phase: z.enum(["worker_listening", "worker_hello_sent", "worker_hello_acked", "worker_applied_ready", "worker_first_inbound"]),
  uptimeMs: z.number().int().nonnegative().max(86_400_000),
  atMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  bootId: z.uuid(),
  helloSequence: z.number().int().positive().max(1_000_000),
  firstStatus: inboundStatus.optional(),
  refusedBefore: z.number().int().nonnegative().max(1_000_000).optional(),
}).strict().refine(value => value.phase === "worker_first_inbound"
  ? value.firstStatus !== undefined && value.refusedBefore !== undefined
  : value.firstStatus === undefined && value.refusedBefore === undefined, "Only worker_first_inbound carries inbound outcomes");
export type CloudV2WorkerBootTiming = z.infer<typeof CloudV2WorkerBootTimingSchema>;
/** The timing route's body: today's single duration record, or (with config.bootTimings) one boot mark or a batch of
 * 1..32 duration records and boot marks. worker_applied_ready is a diagnostic hint, never authority. */
export const CloudV2WorkerTimingRequestSchema = z.union([
  CloudV2WorkerTimingSchema,
  CloudV2WorkerBootTimingSchema,
  z.object({ records: z.array(z.union([CloudV2WorkerTimingSchema, CloudV2WorkerBootTimingSchema])).min(1).max(32) }).strict(),
]);
export type CloudV2WorkerTimingRequest = z.infer<typeof CloudV2WorkerTimingRequestSchema>;

// ── Team sharing phase 2, slice B: leases (team-sharing-2-wire.md "Slice B shapes") ──
const epochMs = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const contextApi = z.object({ url: z.url({ protocol: /^https$/ }).max(2048), token: z.string().regex(/^zw2x_[A-Za-z0-9_-]{43}$/) }).strict();
export const SHARED_TURN_FOLLOW_UPS_FEATURE = "shared-turn-follow-ups-v1";
export const SHARED_TURN_CONTEXT_HEADER = "x-zeros-turn-context";
/** On a machine's Stop that a person asked for: it also stops chats by itself. A header, because an earlier control plane refuses an unknown field. */
export const STOPPED_BY_PERSON_HEADER = "x-zeros-stopped-by-person";
/** The dispatch's person, generation and user message (the parent message for a steer). */
export const CloudV2ActorSchema = z.object({ userId: z.uuid(), generation: CloudV2GenerationSchema, userMessageId: CloudV2PromptIdSchema }).strict();
export type CloudV2Actor = z.infer<typeof CloudV2ActorSchema>;
/** prompts/begin reply: the legacy shape, or an activated dispatch with its actor and context. */
export const CloudV2BeginLegacyReplySchema = z.object({ state: CloudV2PromptStateSchema, dispatch: z.boolean() }).strict();
export const CloudV2BeginActiveReplySchema = z.object({
  dispatch: z.literal(true), state: CloudV2PromptStateSchema, actingUser: CloudV2ActorSchema, contextId: z.uuid(),
  mode: z.enum(["prompt", "steer", "follow-up"]), parentContextId: z.uuid().optional(),
  /** begin-lease-v1: a new turn's lease, issued in the same request. Absent: lease with turn-lease as before. */
  lease: z.lazy(() => CloudV2TurnLeaseSchema).optional(),
}).strict().refine(value => value.mode === "prompt" ? value.parentContextId === undefined : value.parentContextId === value.contextId,
  "A reused context must match the parent context")
  .refine(value => value.mode !== "follow-up" || !value.lease, "A follow-up uses the lease already held by the worker");
/** Exactly one agent key: the active turn's. */
const oneAgent = CloudV2AgentLoginsSchema.refine(value => Object.keys(value).length === 1, "Exactly one agent");
export const CloudV2TurnLeaseRequestSchema = z.object({ chatId: CloudV2PromptIdSchema, userMessageId: CloudV2PromptIdSchema, dispatchId: z.uuid(),
  generation: CloudV2GenerationSchema, contextId: z.uuid() }).strict();
/** Every lease's optional personName (creator-commit-identity-v1): the person's name for review authorship, never the
 * commit identity (which is the Creator's in an activated workspace). */
export const CloudV2TurnLeaseSchema = z.object({
  contextId: z.uuid(), userId: z.uuid(), generation: CloudV2GenerationSchema, expiresAt: epochMs, agents: oneAgent,
  personName: CloudV2GitIdentitySchema.shape.name.optional(), gitIdentity: CloudV2GitIdentitySchema.nullable(), environment: CloudWorkspaceEnvironmentSchema.optional(),
  mcpServers: z.array(RuntimeMcpServerSchema).max(128).optional(), api: contextApi.optional(),
  /** mcp-always-allow-v1: the IDs of `mcpServers` whose tool rules the turn's person may change (their own; the
   * organization's while they are an admin), so its Ask card offers Always allow for those alone. */
  mcpEditable: z.array(z.uuid()).max(128).optional(),
  /** agent-handovers-v1: the turn's person has a computer. */
  agentHandovers: z.literal(1).optional(),
}).strict();
export type CloudV2TurnLease = z.infer<typeof CloudV2TurnLeaseSchema>;
export const CloudV2TerminalLeaseRequestSchema = z.object({ clientId: z.uuid(), terminalId: CloudV2PromptIdSchema, requestId: CloudV2PromptIdSchema }).strict();
export const CloudV2TerminalLeaseSchema = z.object({ contextId: z.uuid(), userId: z.uuid(), expiresAt: epochMs,
  personName: CloudV2GitIdentitySchema.shape.name.optional(), gitIdentity: CloudV2GitIdentitySchema.nullable(), environment: CloudWorkspaceEnvironmentSchema.optional(), api: contextApi.optional() }).strict();
export type CloudV2TerminalLease = z.infer<typeof CloudV2TerminalLeaseSchema>;
/** Closed list of worker operations that may require a person's credentials. */
export const CLOUD_V2_CLIENT_OPERATIONS = ["git.status", "git.prepareGithub", "git.stage", "git.unstage", "git.discard", "git.clean", "git.commit", "git.push",
  "git.pull", "git.rebase", "git.fetch", "git.stashSave", "git.stashPop", "git.stashApply", "git.stashDrop", "git.checkoutBranch", "git.createBranch",
  "git.renameBranch", "git.changeTarget", "git.merge", "git.cherryPick", "git.revert", "git.continue", "git.abort", "git.deleteBranch",
  "git.tagCreate", "git.tagDelete", "workspace.prepareGithub", "workspace.rerunSetup", "file.write", "attachment.write", "git.reset", "git.restore",
  "git.repoBranchCatalog", "codeReview.create", "codeReview.reply", "codeReview.setResolved", "codeReview.deleteComment", "turns.reset", "turns.undoReset",
  "messages.truncateFrom", "codeReview.editComment"] as const;
export const CloudV2ClientOperationSchema = z.enum(CLOUD_V2_CLIENT_OPERATIONS);
export const CloudV2ClientLeaseRequestSchema = z.object({ clientId: z.uuid(), requestId: CloudV2PromptIdSchema, operation: CloudV2ClientOperationSchema }).strict();
export const CloudV2ClientLeaseSchema = z.object({ contextId: z.uuid(), userId: z.uuid(), expiresAt: epochMs, personName: CloudV2GitIdentitySchema.shape.name.optional(), gitIdentity: CloudV2GitIdentitySchema.nullable() }).strict();
export type CloudV2ClientLease = z.infer<typeof CloudV2ClientLeaseSchema>;
export const CloudV2BootstrapLeaseRequestSchema = z.object({ contextId: z.uuid() }).strict();
export const CloudV2BootstrapLeaseSchema = z.object({ contextId: z.uuid(), userId: z.uuid(), expiresAt: epochMs,
  personName: CloudV2GitIdentitySchema.shape.name.optional(), gitIdentity: CloudV2GitIdentitySchema.nullable(), environment: CloudWorkspaceEnvironmentSchema.optional() }).strict();
export type CloudV2BootstrapLease = z.infer<typeof CloudV2BootstrapLeaseSchema>;
export const CloudV2RenewRequestSchema = z.object({ contextIds: z.array(z.uuid()).min(1).max(128) }).strict()
  .refine(value => new Set(value.contextIds).size === value.contextIds.length, "Unique context ids");
export const CloudV2RenewReplySchema = z.object({ leases: z.array(z.union([
  z.object({ contextId: z.uuid(), expiresAt: epochMs }).strict(),
  z.object({ contextId: z.uuid(), refused: CloudV2ContextReasonSchema }).strict(),
])).min(1).max(128) }).strict();
export type CloudV2RenewReply = z.infer<typeof CloudV2RenewReplySchema>;
/** R2 pull: the boot's acknowledged authority sequence and the contexts it holds; the reply carries freshness and any of
 * those contexts that have ended. Times are durations so the two clocks never meet. */
export const CloudV2AuthorityRequestSchema = z.object({
  acked: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  contextIds: z.array(z.uuid()).max(128),
  /** Some listed contexts were tracked after the last reply: report any that have ended even with nothing to acknowledge. */
  check: z.literal(true).optional(),
}).strict().refine(value => new Set(value.contextIds).size === value.contextIds.length, "Unique context ids");
export const CloudV2AuthorityReplySchema = z.object({
  sequence: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  fresh: z.boolean(),
  ageMs: z.number().int().nonnegative().max(86_400_000),
  untilMs: z.number().int().min(-86_400_000).max(86_400_000),
  ended: z.array(z.object({ contextId: z.uuid(), reason: CloudV2ContextReasonSchema }).strict()).max(128),
}).strict();
export type CloudV2AuthorityReply = z.infer<typeof CloudV2AuthorityReplySchema>;
export const CloudV2RetirementReasonSchema = z.enum(["outcome", "stop", "revoked", "generation_changed", "terminal_closed", "operation_done", "expired", "setup_done"]);
export const CloudV2RetiredRequestSchema = z.object({ retirementId: z.uuid(), reason: CloudV2RetirementReasonSchema,
  processes: z.number().int().min(0).max(2147483647) }).strict();
export const CloudV2RetiredReplySchema = z.object({ retired: z.literal(true) }).strict();
/** §7a: once per boot, before any begin or lease. The boot is the authenticated X-Zeros-Worker-Boot; processes 0 is the clean attestation. */
/** Why a boot's cleanup is unproven or refused: closed classes only, never paths or values. */
export const CLOUD_V2_BOOT_CLEAN_REFUSALS = ["proc_unreadable", "cgroup_unavailable", "cgroup_root", "cgroup_unreadable", "survivors", "contexts_erase_failed",
  "state_dir_linked", "state_dir_foreign", "checkout_linked", "checkout_foreign", "seed_journal_invalid", "seed_journal_incomplete",
  "seed_journal_outdated", "seed_target_modified", "seed_target_not_regular", "git_identity_linked", "git_identity_foreign", "git_identity_not_regular", "git_identity_changed",
  "terminal_dir_linked", "terminal_entry_foreign", "shm_linked", "restore_token_dir_invalid", "io_error"] as const;
export const CloudV2BootCleanRefusalSchema = z.enum(CLOUD_V2_BOOT_CLEAN_REFUSALS);
export type CloudV2BootCleanRefusal = z.infer<typeof CloudV2BootCleanRefusalSchema>;
export const CloudV2BootCleanRequestSchema = z.object({ retirementId: z.uuid(), processes: z.number().int().min(0).max(2147483647),
  /** Slice D (Q-D2): the phase-1 Creator material this boot removed; the control plane activates only on none/removed (missing = refused). */
  legacyMaterial: z.enum(["none", "removed", "refused"]).optional(),
  /** Each class that made the cleanup unproven or refused (diagnostics; present only when non-empty). */
  refusals: z.array(CloudV2BootCleanRefusalSchema).min(1).max(CLOUD_V2_BOOT_CLEAN_REFUSALS.length)
    .refine(values => values.every((value, index) => index === 0 || values[index - 1]! < value), "Each class once, sorted").optional() }).strict()
  // Consistent with the result: a clean boot names no class. Classes stay optional otherwise (an older worker sends none).
  .refine(body => !(body.processes === 0 && (body.legacyMaterial === "none" || body.legacyMaterial === "removed") && body.refusals), "A clean boot names no class");
export const CloudV2BootCleanReplySchema = z.object({ retired: z.number().int().min(0) }).strict();
/** Context refusal codes (409/403/503 bodies {error:{code,message,agent?}}). */
export const CloudV2ContextErrorCodeSchema = z.enum(["actor_changed", "actor_busy", "worker_update_required", "workspace_stopping",
  "agent_login_required", "member_access_revoked", "agent_credentials_unavailable", "execution_not_retired",
  /** Creator pays: no (eligible) Creator, so no agent login can run this turn. */
  "workspace_creator_required"]);
