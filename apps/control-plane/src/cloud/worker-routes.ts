import { DRIVE_FEATURE, driveConfig } from "./drive-config.js";
import { DriveRequest, type DriveTickets } from "../drive/tickets.js";
import type { InstalledRuntime } from "./installed-runtime.js";
import { CLOUD_V2_HISTORY_GZIP_MAX_RATIO, DEV_FIXTURE_GIT_FEATURE, GITHUB_TOKEN_HOLD_FEATURE, GITHUB_TOKEN_LONG_HOLD_FEATURE, HISTORY_CADENCE_FEATURE, HISTORY_GZIP_FEATURE, MCP_KEEP_RUNNING_FEATURE, MCP_OFF_HERE_FEATURE, MCP_TOOL_PERMISSIONS_WORKER_FEATURE, REPOSITORY_RUN_ACTIONS_FEATURE, REVIEW_EFFORT_FEATURE, workerBehavior, type RuntimeMcpServer, MCP_MEMBER_TOOL_RULES_WORKER_FEATURE, MCP_ALWAYS_ALLOW_WORKER_FEATURE, MCP_TOOL_ACCOUNT_WORKER_FEATURE, AGENT_HANDOVERS_WORKER_FEATURE } from "./contract.js";
import { createHash } from "node:crypto";
import { gunzip } from "node:zlib";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { stopKeepingWrites } from "./boat-disk.js";
import type { CloudV2Compute } from "./boat.js";
import type { ProviderStopCheck } from "./provider-stop.js";
import { Hono, type Context } from "hono";
import type { CloudPromptPollBoot } from "./prompt-signals.js";
import { BotSourceSchema } from "./bot-source.js";
import { BotReplySchema, type BotCompletion, type CloudBotConversations } from "./bot-conversations.js";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { WorkerLoaded } from "./command-time.js";
import { QUIET_REPORT_FEATURE } from "./machine-activity.js";
import { HttpError } from "../authz.js";
import { createPrivateRateLimitKey, rateLimit } from "../ratelimit.js";
import { requireWorkspaceCreator } from "./workspace-access.js";
import type { Tx } from "../db.js";
import { PLAN_USAGE_FEATURE, CLOUD_V2_MAX_FRAME_BYTES, CloudV2WorkerActivitySchema, CloudV2WorkerHelloSchema, CloudV2WorkerHistorySchema, CloudV2WorkerTimingRequestSchema, CloudV2RenewRequestSchema, CloudV2TurnLeaseRequestSchema, CloudV2TerminalLeaseRequestSchema, CloudV2ClientLeaseRequestSchema, CloudV2BootstrapLeaseRequestSchema, CloudV2RetiredRequestSchema, CloudV2BootCleanRequestSchema, CloudV2AuthorityRequestSchema, ACTING_USER_FEATURE, BOOT_TIMINGS_FEATURE, CHECKOUT_FAILURE_CAUSE_FEATURE, CHECKOUT_UPSTREAM_FEATURE, DIRECT_GITHUB_FEATURE, CloudV2CheckoutFailureSchema, CloudV2TurnFailureSchema, MESSAGE_AUTHORITY_FEATURE, HISTORY_DIGEST_FEATURE, HISTORY_DIGEST_DELETIONS_FEATURE, HISTORY_BATCH_FEATURE, BEGIN_LEASE_FEATURE, INTERACTION_RESULT_FEATURE, TURN_EVENTS_FEATURE, LIVE_WAITING_FEATURE, WORKSPACE_REPOSITORIES_FEATURE, WORKSPACE_SUBMODULES_FEATURE, CHECKOUT_SOURCE_FEATURE, CloudV2WorkerHistoryBatchSchema, type CloudV2TurnEvent, type CloudV2ControlFrame } from "./contract.js";
import type { AuthorityPull } from "./execution/authority-pull.js";
import { withoutNewerCodeSetup } from "./workspace-repositories.js";
import { REPOSITORY_NAMES_FEATURE, SETUP_NEWER_CODE_FEATURE, SHARED_TURN_CONTEXT_HEADER, SHARED_TURN_FOLLOW_UPS_FEATURE, STOPPED_BY_PERSON_HEADER } from "./contract.js";
import { workerRuntimeMcpServers } from "../mcp/model.js";
import { emitCloudV2Timing, type CloudV2TimingRecord } from "./lifecycle.js";
import { HotPathMetrics } from "./hot-path-metrics.js";
import type { CloudStartRecords } from "./start-records.js";
import type { CloudV2Store, CloudV2WorkerSession, CloudV2Workspace } from "./store.js";
import { isCloudV2Token, hashCloudV2Token } from "./tokens.js";
import type { LiveRecoveryProofBinding } from "./live-recovery-signals.js";
import { BOT_FAILURE_REASON_HEADER, MODEL_OVERLOADED_HEADER, CLOUD_PROMPT_ACTIVITY_FEATURE, CLOUD_PROMPT_BEGIN_ACK_FEATURE, CLOUD_PROMPT_SENDER_NAME_FEATURE, CLOUD_PROMPT_SPEED_FEATURE, CLOUD_V2_PROMPT_POLL_MS, CloudV2PromptAckSchema, CloudV2PromptBeginSchema, CloudV2PromptOutcomeSchema, CloudV2PromptPullSchema, CloudV2PromptStopReplySchema, CloudV2PromptStopSchema, CloudV2PromptCounterSchema, type CloudV2PromptPullReply } from "./prompt-contract.js";
import { CloudGithubCheckoutSchema, type CloudGithubCheckout } from "./github-pr-contract.js";
import type { CloudSourceContinuation, CloudSourceProof } from "./source-authority.js";
import { cloudGithubFailure } from "./github-failure.js";
import { CloudEnvironmentReportSchema, CloudRepositoryEnvironmentReportSchema, ENVIRONMENT_RELOAD_FEATURE, EnvironmentReloadRequestSchema,
  type CloudEnvironmentReport, type EnvironmentReloadReply } from "./environment-contract.js";
import type { RuntimeAdoption } from "./runtime-adoption.js";
import type { RuntimeHandoffStore } from "./runtime-handoff-store.js";
import { CloudRuntimeUpdateRequestSchema } from "./runtime-update-contract.js";
import { DEVICE_COMMANDS_FEATURE, LOCAL_COMMANDS_FEATURE, LOCAL_COMMANDS_REASON_FEATURE, LocalCommandIdSchema, LocalCommandTargetsRequestSchema, LocalMacResultSchema, type LocalCommandReceipt } from "./local-commands/contract.js";
import { WORKSPACE_COMMANDS_FEATURE, WorkspaceCommandStartSchema } from "./local-commands/workspace-contract.js";
import type { CloudWorkspaceCommands } from "./local-commands/workspace-commands.js";
import { LocalCommandSubmissionSchema, localUnavailable, type CloudLocalCommands } from "./local-commands/requests.js";
import { localBody, localUuid, localRouteError } from "./local-commands/routes.js";
import { requestSignal, type CloudLocalCommandSignals } from "./local-commands/signals.js";
import { NOTIFY_USER_FEATURE, NotifyUserWorkerRequestSchema } from "./notify-user/contract.js";
import { NotificationRateLimit, type CloudNotifyUser } from "./notify-user/store.js";
import { createHandoverWorkerRoutes } from "../remote-hosts/handover-routes.js";
import type { AgentHandovers } from "../remote-hosts/handovers.js";
import { CloudV2RepositorySetupStatusSchema, CloudV2SetupStatusSchema } from "./setup-status-contract.js";
import type { RepositorySetupReport } from "./workspace-repository-setup.js";
import { CLOUD_RECOVERY_QUIESCE_FEATURE, CloudRecoveryRequestSchema, CloudRecoveryReplySchema,
  type CloudRecoveryHint, type CloudRecoveryRequest, type CloudRecoveryReply } from "./recovery-quiesce-contract.js";
import type { CloudWorkspaceSync } from "./workspace-sync/store.js";
import { DIRECT_GRANT_LIFE_FEATURE, DIRECT_READS_FEATURE, DIRECT_TERMINALS_FEATURE, SYNC_FEATURE, SYNC_CONTEXT_FEATURE, SYNC_REPOSITORIES_FEATURE } from "./workspace-sync/contract.js";
import { heldOpen } from "../request-timing.js";
import { credentialVerified } from "./credential-admission.js";

import type { CloudExecutionContexts } from "./execution/store.js";
import { ActorBusy, ExecutionActive, ExecutionInactive, executionWorkerRequired } from "./execution/errors.js";
import { BusyLog } from "./execution/busy-log.js";
import { activationBusy } from "./execution/activation-state.js";
import { workerGitIdentity } from "./worker-git-identity.js";
import { activityLoginRefresh } from "./activity-logins.js";
import { cachedWorkerSession, knownDigest, workerSessionBounds, workerSessionKey, workerSessionMismatch,
  type WorkerSessionCache } from "./worker-session-cache.js";

/** ListCommandTargets reads per worker and chat in a minute; a worker token is keyed only by a process-private HMAC. */
const TARGETS_PER_MINUTE = 20;
const targetsKey = createPrivateRateLimitKey();

export const CLOUD_V2_WORKER_API = "/v2/cloud/worker";
type ConfigFrame = Extract<CloudV2ControlFrame, { t: "config" }>;
export type CloudV2WorkerRouteDeps = {
  starts?: Pick<CloudStartRecords, "firstWords">;
  programActivity?: (workspace: string, boot: string) => Promise<void>;
  agentProgress?: (workspace: string, boot: string, delivery: string) => Promise<void>;
  botConversations?: Pick<CloudBotConversations, "source" | "reply" | "assignment" | "advance">;
  outboundProof?(binding: LiveRecoveryProofBinding): Promise<void>;
  /** One Boat read about 75 s after each hello (cloud/provider-stop.ts). */
  providerStop?: Pick<ProviderStopCheck, "afterWake">;
  compute?: Pick<CloudV2Compute, "inspect" | "stop">;
  recovery?: {
    pull(token: string, bootId: string, id: string): Promise<{ hold: boolean; hint?: CloudRecoveryHint }>;
    request(token: string, bootId: string, input: CloudRecoveryRequest): Promise<CloudRecoveryReply>;
    hello(token: string, bootId: string, runtime: string, capable: boolean, id: string): Promise<boolean>;
    setup(token: string, bootId: string, id: string, report: z.infer<typeof CloudV2SetupStatusSchema>): Promise<void>;
  };
  store: Pick<CloudV2Store, "beginWorkerHello" | "acceptWorkerHello" | "workerSession" | "accessEpoch" | "loginRevision" | "markActive" | "writeWorkerHistory" | "failWorkerCheckout"> & Partial<Pick<CloudV2Store, "prompts" | "workerHelloIdentity" | "chatEdits" | "reportWorkerSetup" | "workerHistoryDigests" | "refuseWorkerRuntime" | "refuseWorkerConfiguration" | "refusedBootCurrent" | "writeWorkerHistoryBatch" | "workerSessionIn" | "workerActivity">>;
  runtimeSha256: string;
  /** R2: new active boots that advertise message-authority-v1 take it (CLOUD_V2_MESSAGE_AUTHORITY_ENABLED). */
  messageAuthority?: boolean;
  authority?: Pick<AuthorityPull, "reply">;
  /** The pin the channel's release replaced; a wake may start it from disk. */
  previousRuntimeSha256?: string;
  installedRuntime?: InstalledRuntime;
  execution?: CloudExecutionContexts;
  /** `channel`: the workspace runs the channel runtime itself, not a pin that equals it. */
  runtimeSha256ForWorkspace?(workspace: CloudV2Workspace): Promise<string | { sha256: string; channel: boolean }>;
  runtimeUpdates?: RuntimeAdoption;
  runtimeHandoffs?: RuntimeHandoffStore;
  smallBackup?: ReturnType<typeof import("./small-backup/requests.js").smallBackupRequests>;
  promptOutbox?: boolean;
  /** live-waiting-v1: activity reports may name the chats waiting for a person (live flag and prompt outbox). */
  liveWaiting?: boolean;
  checkoutUpstream?: boolean;
  /** CLOUD_V2_DIRECT_GITHUB_ENABLED: config.directGithub for a creator-only workspace's worker that advertises direct-github-v1. */
  directGithub?: boolean;
  localCommands?: { requests: CloudLocalCommands; signals: CloudLocalCommandSignals; workspaces?: CloudWorkspaceCommands };
  /** CLOUD_V2_AGENT_HANDOVERS: an agent hands work to one on its person's computer. */
  agentHandovers?: AgentHandovers;
  notifications?: CloudNotifyUser;
  workspaceSync?: Pick<CloudWorkspaceSync, "advertise">;
  /** workspace-repositories-v1: a repository after the first reports its own setup status. */
  repositorySetup?: RepositorySetupReport;
  wakeSamples?: { workerLoaded(id: string, boot: string, sample: z.infer<typeof WorkerLoaded>): void };
  timing?: (record: CloudV2TimingRecord) => void;
  appliedReady?(workspaceId: string, bootId: string): Promise<void>;
  helloTransaction?<T>(work: (tx?: Tx) => Promise<T>): Promise<T>;
  logger?: Pick<Console, "warn">;
  /** `woken`: whether a wake, not the timer, an abort or a dispose, ended the wait (CloudV2PromptSignals). */
  waitForPrompts?(workspaceId: string, waitMs: number, signal: AbortSignal, boot: CloudPromptPollBoot): { wait: Promise<void>; dispose(): void; woken?(): boolean };
  config(workspace: CloudV2Workspace, mode?: "admission" | "continuation", proof?: CloudSourceProof): Promise<ConfigFrame>;
  apiConfiguration?(workspaceId: string): Promise<ConfigFrame["api"]>;
  authorizeSource?(workspace: CloudV2Workspace): Promise<void>;
  continueSource?(workspace: CloudV2Workspace, proof?: CloudSourceProof): Promise<CloudSourceContinuation>;
  /** `repository`: one of the workspace's repositories (workspace-repositories-v1); the first without one. `holdMs`: the
   * broker deadline for a worker that drops a held credential on revocation signals (github-token-hold-v1). */
  githubToken(workspace: CloudV2Workspace, purpose?: "git" | "gh", failedTokenSha256?: string, repository?: string, holdMs?: number): Promise<{ token: string; expiresAt: number }>;
  /** githubToken's common case (the first repository, no refused credential) in two transactions, each opened by
   * `session` (the worker's session read): the authority read, and the recheck after GitHub confirmed access. A due
   * source verification first runs the route's own continueSource step, then the authority read again. Null, with
   * nothing granted, when `session` declines, a credential renewal is due or the source still needs verifying:
   * githubToken serves it. */
  githubWorkerToken?(session: (tx: Tx) => Promise<CloudV2WorkerSession | null>, purpose: "git" | "gh", holdMs?: number): Promise<{ token: string; expiresAt: number } | null>;
  /** CLOUD_V2_HISTORY_CADENCE=conductor: config.historyCadence "turn-30s" for workers that advertise history-cadence-v1. */
  historyCadence?: boolean;
  /** CLOUD_V2_HISTORY_GZIP_ENABLED: config.historyGzip for batching workers that advertise history-gzip-v1. */
  historyGzip?: boolean;
  githubCheckout?(token: string, bootId: string, value: CloudGithubCheckout): Promise<void>;
  /** The worker's agent created a PR: run the control plane's own lookup for the branch, as `userId`, which selects and
   * records it (`repository`: one after the first, by its configured name). */
  githubPullRequest?(input: { workspace: CloudV2WorkerSession; userId: string; repository?: string }): Promise<{ prNumber: number | null }>;
  environmentReport?(token: string, bootId: string, value: CloudEnvironmentReport): Promise<void>;
  environmentReload?: {
    read(workspace: CloudV2Workspace, known: readonly string[]): Promise<EnvironmentReloadReply["updates"]>;
    /** The first read with the worker's session read as the first statement of its transaction. */
    readWith?<W extends CloudV2Workspace>(session: (tx: Tx) => Promise<W | null>, admit: (workspace: W) => boolean, known: readonly string[]): Promise<{ workspace: W; updates: EnvironmentReloadReply["updates"] } | null>;
    wait(workspaceId: string, waitMs: number, signal: AbortSignal): { wait: Promise<void>; dispose(): void; woken?(): boolean };
    /** CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED: the LISTEN session carrying the reload channel is healthy. Absent or
     * false, a held poll always reads again when its wait ends. */
    listening?(): boolean;
  };
  /** workspace-repositories-v1: a repository after the first reports its own seeding. */
  repositoryEnvironmentReport?(token: string, bootId: string, repository: string, value: CloudEnvironmentReport): Promise<void>;
  mcpAuthorization?(workspace: CloudV2Workspace, id: string, force: boolean): Promise<{ headers: Record<string, string>; expiresAt?: number }>;
  /** CLOUD_V2_WORKER_SESSION_CACHE (shadow or on): environment-reload's session and quiet-read verdicts. */
  workerSessionCache?: WorkerSessionCache;
};
const unauthorized = () => new HttpError(401, "worker_unauthorized", "Worker authorization is no longer current");
/** A hold-capable worker drops its credential on a login revision change (pushed, else seen by its next activity pulse),
 * a refused session or a GitHub refusal; this deadline bounds a worker that hears none of them. github-token-hold-v1
 * drops it only once the new configuration applies (a failing configuration read keeps it): 15 minutes. */
export const CLOUD_V2_GITHUB_TOKEN_HOLD_MS = 15 * 60_000;
/** github-token-hold-v2 drops it as soon as it sees the new revision, so it holds as Conductor's worker does: about two
 * hours of an eight-hour GitHub user token (Conductor refreshes under six hours left), never within
 * GITHUB_HELD_TOKEN_MARGIN_MS of its own expiry. */
export const CLOUD_V2_GITHUB_TOKEN_LONG_HOLD_MS = 2 * 60 * 60_000;
/** A worker's broker deadline for its GitHub credential, by what it advertises; without either feature, two minutes. */
export function githubTokenHoldMs(features: ReadonlySet<string>): number | undefined {
  return features.has(GITHUB_TOKEN_LONG_HOLD_FEATURE) ? CLOUD_V2_GITHUB_TOKEN_LONG_HOLD_MS
    : features.has(GITHUB_TOKEN_HOLD_FEATURE) ? CLOUD_V2_GITHUB_TOKEN_HOLD_MS : undefined;
}
/** Pull request reports per worker token: a burst of this many, then one per this long. */
const PR_REPORT_BURST = 3, PR_REPORT_REFILL_MS = 60_000;
function assertLegacyMaterial(workspace: CloudV2WorkerSession) {
  if (workspace.executionMode !== "active" && workspace.executionTransitionId) throw activationBusy();
}
function sameMaterialAuthority(before: CloudV2WorkerSession, after: CloudV2WorkerSession | null): boolean {
  return after !== null && before.accessEpoch === after.accessEpoch && before.executionMode === after.executionMode &&
    (after.executionMode === "active" || !after.executionTransitionId);
}
const workerFeatures = (c: Context) => new Set((c.req.header("x-zeros-worker-features") ?? "").split(",").map(value => value.trim()));
/** Configurations and leases keep each server's `tool_permissions` (with Ask
 * also listed in `disabled_tools`), the person's `member_tool_permissions` and
 * their account's name (`account`); a worker gets only what it reads. */
const workerMcpServers = (features: ReadonlySet<string>, servers: RuntimeMcpServer[]) => workerRuntimeMcpServers(servers,
  { toolPermissions: features.has(MCP_TOOL_PERMISSIONS_WORKER_FEATURE), memberToolRules: features.has(MCP_MEMBER_TOOL_RULES_WORKER_FEATURE),
    account: features.has(MCP_TOOL_ACCOUNT_WORKER_FEATURE) });
function leaseReply<T extends { gitIdentity: { name: string } | null; personName?: string | undefined; mcpServers?: RuntimeMcpServer[] | undefined; mcpEditable?: string[] | undefined; agentHandovers?: 1 | undefined }>(c: Context, lease: T) {
  // Persisted material remains readable by a control plane without this field.
  const { personName: _personName, mcpEditable, agentHandovers, ...value } = lease;
  const features = workerFeatures(c), personName = features.has("creator-commit-identity-v1") ? lease.gitIdentity?.name : undefined;
  // mcp-always-allow-v1: a worker that does not offer Always allow parses leases strictly, so it never gets `mcpEditable`.
  return { ...value, ...(value.mcpServers ? { mcpServers: workerMcpServers(features, value.mcpServers) } : {}), ...(personName ? { personName } : {}),
    ...(mcpEditable?.length && value.mcpServers && features.has(MCP_ALWAYS_ALLOW_WORKER_FEATURE) ? { mcpEditable } : {}),
    ...(agentHandovers && features.has(AGENT_HANDOVERS_WORKER_FEATURE) ? { agentHandovers } : {}) };
}
function bearer(c: Context): string {
  const header = c.req.header("authorization") ?? "";
  if (!header.startsWith("Bearer ")) throw unauthorized();
  const token = header.slice(7);
  if (!isCloudV2Token(token, "worker")) throw unauthorized();
  return token;
}
async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try { raw = await c.req.json(); } catch { throw new HttpError(400, "invalid_request", "Invalid worker request"); }
  return valid(raw, schema);
}
function valid<T>(raw: unknown, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid worker request");
  return parsed.data;
}
const gunzipAsync = promisify(gunzip);
/** At most `limit` inflated bytes (zlib stops at the limit), or null past it. */
async function inflated(compressed: Buffer, limit: number): Promise<Buffer | null> {
  try { return await gunzipAsync(compressed, { maxOutputLength: limit }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") return null;
    throw new HttpError(400, "invalid_request", "Invalid worker request");
  }
}
const historyGzipOffered = (deps: CloudV2WorkerRouteDeps, features: ReadonlySet<string>): boolean =>
  !!deps.historyGzip && features.has(HISTORY_GZIP_FEATURE) && features.has(HISTORY_BATCH_FEATURE) && !!deps.store.writeWorkerHistoryBatch;
/** history-gzip-v1: bodyLimit has bounded the compressed bytes; the inflated JSON keeps the plain body's cap and every
 * check after it. Like a plain body, no more than SMALL_WORKER_BODY_BYTES is parsed for a caller whose session is
 * unproven: a larger inflation reads the session first, so a small bomb costs an unauthenticated caller nothing more. */
async function historyBatchRequest(c: Context, deps: CloudV2WorkerRouteDeps, features: ReadonlySet<string>) {
  const encoding = c.req.header("content-encoding")?.trim().toLowerCase();
  if (!encoding || encoding === "identity") return { auth: await historyCredentials(c, deps), input: await body(c, CloudV2WorkerHistoryBatchSchema) };
  if (encoding !== "gzip" || !historyGzipOffered(deps, features)) throw new HttpError(415, "unsupported_encoding", "Unsupported worker request encoding");
  const length = Number(c.req.header("content-length"));
  let proven = !(Number.isFinite(length) && length <= SMALL_WORKER_BODY_BYTES);
  let auth = await historyCredentials(c, deps);
  const compressed = Buffer.from(await c.req.arrayBuffer());
  const limit = Math.min(CLOUD_V2_MAX_FRAME_BYTES, compressed.byteLength * CLOUD_V2_HISTORY_GZIP_MAX_RATIO);
  let json = await inflated(compressed, proven ? limit : Math.min(limit, SMALL_WORKER_BODY_BYTES));
  if (!json && !proven && limit > SMALL_WORKER_BODY_BYTES) {
    const { token, bootId } = await session(c, deps);
    auth = { token, bootId }; proven = true;
    json = await inflated(compressed, limit);
  }
  if (!json) throw new HttpError(413, "payload_too_large", "Worker request is too large");
  let raw: unknown;
  try { raw = JSON.parse(json.toString("utf8")); } catch { throw new HttpError(400, "invalid_request", "Invalid worker request"); }
  return { auth, input: valid(raw, CloudV2WorkerHistoryBatchSchema) };
}
async function currentSession(deps: CloudV2WorkerRouteDeps, token: string, bootId: string, handoff?: string): Promise<CloudV2WorkerSession | null> {
  if (handoff) {
    if (!z.string().uuid().safeParse(handoff).success || !deps.runtimeUpdates) return null;
    return deps.runtimeUpdates.session(token, bootId, handoff);
  }
  return deps.store.workerSession(token, bootId);
}
/** The worker's bearer and boot, unchecked: only for handlers that verify both again inside their own transaction (the
 * outbox's worker lock, the history write), so a separate session read would cost a transaction and prove nothing. */
/** A body small enough to parse before authentication, with its length declared. */
function smallWorkerBody(c: Context): boolean {
  const declared = c.req.header("content-length"), length = Number(declared);
  return declared !== undefined && declared !== "" && Number.isSafeInteger(length) && length >= 0 && length <= SMALL_WORKER_BODY_BYTES;
}
function credentials(c: Context): { token: string; bootId: string } {
  const token = bearer(c), bootId = c.req.header("x-zeros-worker-boot");
  if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
  // These routes carry small bodies: never parse a large one from a caller not yet authenticated.
  if (Number(c.req.header("content-length") ?? 0) > SMALL_WORKER_BODY_BYTES) throw new HttpError(413, "payload_too_large", "Worker request is too large");
  return { token, bootId };
}
const SMALL_WORKER_BODY_BYTES = 64 * 1024;
/** History bodies can be large: above the small bound (or of unknown size) the credential is read before the body. */
async function historyCredentials(c: Context, deps: CloudV2WorkerRouteDeps): Promise<{ token: string; bootId: string }> {
  const length = Number(c.req.header("content-length"));
  if (Number.isFinite(length) && length <= SMALL_WORKER_BODY_BYTES) return credentials(c);
  const { token, bootId } = await session(c, deps);
  return { token, bootId };
}
async function session(c: Context, deps: CloudV2WorkerRouteDeps, privateBoot = false): Promise<{ token: string; bootId: string; workspace: CloudV2WorkerSession }> {
  const token = bearer(c), bootId = c.req.header("x-zeros-worker-boot");
  if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
  const workspace = await currentSession(deps, token, bootId, privateBoot ? c.req.header("x-zeros-runtime-handoff") : undefined);
  if (!workspace) throw unauthorized();
  credentialVerified(c);
  return { token, bootId, workspace };
}
function supportsParent(features: ReadonlySet<string>, parent: NonNullable<CloudV2WorkerSession["botParent"]>) {
  return features.has("bot-parent-v1") && features.has("agent-interactions-v1") &&
    (!parent.projectless || features.has("bot-projects-v1"));
}

/** `current`: the session this request has just read or bound (hello's bind, the config route's own session read), used as
 * the first attempt's snapshot instead of reading it again. */
async function configuration(driveEnabled: boolean, deps: CloudV2WorkerRouteDeps, workspace: CloudV2WorkerSession, token: string, bootId: string, features: ReadonlySet<string>, mode: "admission" | "continuation" = "admission", handoff?: string, current?: CloudV2WorkerSession): Promise<ConfigFrame> {
  assertLegacyMaterial(workspace);
  const active = workspace.executionMode === "active";
  if (workspace.botParent && (active || !deps.botConversations || !supportsParent(features, workspace.botParent)))
    throw new HttpError(409, "worker_runtime_mismatch", "Bot delivery requires a compatible runtime.");
  if (active && !features.has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
  let fence: Promise<CloudV2WorkerSession | null> | undefined = current ? Promise.resolve(current) : currentSession(deps, token, bootId, handoff);
  fence.catch(() => {});
  for (let attempt = 0; attempt < 8; attempt++) {
    const before = await (fence ?? currentSession(deps, token, bootId, handoff));
    fence = undefined;
    if (!before) throw unauthorized();
    assertLegacyMaterial(before);
    let config: ConfigFrame;
    let localCommandsEnabled = false, agentHandovers = false, offers: Awaited<ReturnType<CloudLocalCommands["offers"]>> | undefined;
    try {
      config = await deps.config(before, mode, before);
      if (before.botParent && !config.botParent) throw unauthorized();
      if (!before.botParent && !active && features.has("workspace-api-v1") && deps.apiConfiguration) {
        const api = await deps.apiConfiguration(before.id);
        if (api) config = { ...config, api };
      }
      localCommandsEnabled = Boolean(!before.botParent && features.has(LOCAL_COMMANDS_FEATURE) && deps.promptOutbox &&
        (active ? config.localCommands === 1 : await deps.localCommands?.requests.enabled(before.id)));
      if (localCommandsEnabled && (features.has(DEVICE_COMMANDS_FEATURE) || features.has(WORKSPACE_COMMANDS_FEATURE))) offers = await deps.localCommands?.requests.offers(before.id);
      agentHandovers = !before.botParent && !active && features.has(AGENT_HANDOVERS_WORKER_FEATURE) && await deps.agentHandovers?.offered(before.id) === true;
    }
    catch (error) {
      if (!(error instanceof HttpError) || error.code !== "github_authorization_changed") throw error;
      const current = await currentSession(deps, token, bootId, handoff);
      if (!current || current.accessEpoch !== before.accessEpoch) throw unauthorized();
      if (current.loginRevision === before.loginRevision) throw error;
      continue;
    }
    const after = await currentSession(deps, token, bootId, handoff);
    if (!after || !sameMaterialAuthority(before, after)) throw unauthorized();
    const revision = active ? config.loginRevision ?? before.loginRevision : before.loginRevision;
    if (revision === after.loginRevision) {
      const { drive: _drive, api, agentLogins, agentModels, localCommands: _localCommands, localCommandReason: _localCommandReason, deviceCommands: _deviceCommands, notifyUser: _notifyUser, mcpServers, mcpKeepRunning, mcpOffHere, githubPullRequests, githubUserTokens, gitIdentity: _gitIdentity, gitIdentitySource: _gitIdentitySource, agentInteractions, codeReview, historyReplacement: _historyReplacement, historyDigest: _historyDigest, bootTimings: _bootTimings, environment, environmentReload: _environmentReload, runtimeUpdate: _runtimeUpdate, pushSignals, ...legacy } = config;
      if (environment && !features.has("workspace-environment-v1"))
        throw new HttpError(409, "cloud_environment_runtime_required", "Update the cloud runtime before opening this workspace.");
      if (config.workspace.devFixture && !features.has(DEV_FIXTURE_GIT_FEATURE))
        throw new HttpError(409, "worker_runtime_mismatch", "Dev fixture Git requires an updated cloud runtime.");
      const { setup, setupScript, baseCommit, github, root, repositories, repositoryNames, submodules, behavior, sourceExisting, ...workspaceConfig } =
        features.has(SETUP_NEWER_CODE_FEATURE) ? config.workspace : withoutNewerCodeSetup(config.workspace);
      const supports = { behavior: features.has("repository-behavior-v1"), reviewEffort: features.has(REVIEW_EFFORT_FEATURE),
        runActions: features.has(REPOSITORY_RUN_ACTIONS_FEATURE) };
      const primaryBehavior = workerBehavior(behavior, supports);
      if (setupScript !== undefined && !features.has("repository-setup-v1"))
        throw new HttpError(409, "cloud_repository_setup_runtime_required", "Update the cloud runtime before opening this workspace.");
      // A workspace of several repositories needs a worker that holds them all.
      if (repositories && !before.botParent?.projectless && !features.has(WORKSPACE_REPOSITORIES_FEATURE))
        throw new HttpError(409, "cloud_repositories_runtime_required", "Update the cloud runtime before opening this workspace.");
      return { ...legacy, workspace: { ...workspaceConfig, ...(primaryBehavior ? { behavior: primaryBehavior } : {}),
        ...(before.botParent?.projectless ? { repositories: [] } : {}),
        ...(root && repositories ? { root, repositories: repositories.map(entry => ({ ...entry,
          behavior: workerBehavior(entry.behavior, supports),
          ...(features.has("github-pr-v1") ? {} : { github: undefined }),
          ...(features.has("workspace-setup-v1") ? {} : { setup: undefined }),
          ...(features.has("checkout-v2") ? {} : { baseCommit: undefined }) })).map(entry => Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined)) as typeof entry) } : {}),
        ...(repositoryNames && features.has(REPOSITORY_NAMES_FEATURE) ? { repositoryNames } : {}),
        ...(setupScript !== undefined ? { setupScript } : {}),
        // An older worker opens the workspace without them (and keeps a fork's at the copy's commits).
        ...(submodules && features.has(WORKSPACE_SUBMODULES_FEATURE) ? { submodules } : {}),
        // An older worker would create the branch from the default base: it starts from the branch itself instead.
        ...(sourceExisting ? features.has(CHECKOUT_SOURCE_FEATURE) ? { sourceExisting } : { baseBranch: workspaceConfig.branch } : {}),
        ...(features.has("github-pr-v1") && github ? { github } : {}),
        ...(features.has("workspace-setup-v1") && setup !== undefined ? { setup } : {}),
        ...(features.has("checkout-v2") && baseCommit !== undefined ? { baseCommit } : {}) },
        ...(features.has("agent-interactions-v1") && agentInteractions === 1 ? { agentInteractions } : {}),
        ...(active && features.has("creator-agent-logins-v1") && agentLogins ? { agentLogins } : {}),
        ...(active && features.has("creator-agent-models-v1") && agentModels ? { agentModels } : {}),
        ...(features.has("workspace-api-v1") && api ? { api } : {}),
        ...(localCommandsEnabled ? { localCommands: 1 } : {}),
        ...(localCommandsEnabled && features.has(LOCAL_COMMANDS_REASON_FEATURE) ? { localCommandReason: 1 } : {}),
        ...(localCommandsEnabled && features.has(DEVICE_COMMANDS_FEATURE) && offers?.devices ? { deviceCommands: 1 } : {}),
        ...(localCommandsEnabled && features.has(WORKSPACE_COMMANDS_FEATURE) && offers?.workspaces ? { workspaceCommands: 1 } : {}),
        ...(agentHandovers ? { agentHandovers: 1 } : {}),
        ...(!before.botParent && features.has(NOTIFY_USER_FEATURE) && deps.promptOutbox && deps.notifications ? { notifyUser: 1 } : {}),
        ...(environment ? { environment } : {}),
        ...(!before.botParent && !active && deps.environmentReload && features.has(ENVIRONMENT_RELOAD_FEATURE) ? { environmentReload: 1 } : {}),
        ...(features.has(BOOT_TIMINGS_FEATURE) ? { bootTimings: 1 } : {}),
        ...(features.has(CHECKOUT_FAILURE_CAUSE_FEATURE) ? { checkoutFailureCause: 1 } : {}),
        ...(deps.checkoutUpstream && features.has(CHECKOUT_UPSTREAM_FEATURE) ? { checkoutUpstream: 1 } : {}),
        ...driveConfig(before, driveEnabled && features.has(DRIVE_FEATURE)),
        ...(!before.botParent && !active && deps.directGithub && features.has(DIRECT_GITHUB_FEATURE) ? { directGithub: 1 } : {}),
        ...(!before.botParent?.projectless && features.has("runtime-update-v1") && deps.runtimeUpdates ? { runtimeUpdate: 1 } : {}),
        ...(features.has("push-signals-v1") && deps.promptOutbox && pushSignals === 1 ? { pushSignals } : {}),
        loginRevision: revision, ...(features.has("history-replace-v1") ? { historyReplacement: 1 } : {}),
        ...(features.has("history-replace-v1") && features.has(HISTORY_DIGEST_FEATURE) && deps.store.workerHistoryDigests ? { historyDigest: 1 } : {}),
        ...(features.has(HISTORY_BATCH_FEATURE) && deps.store.writeWorkerHistoryBatch ? { historyBatch: 1 } : {}),
        ...(features.has(INTERACTION_RESULT_FEATURE) ? { interactionResults: 1 } : {}),
        ...(turnEventsOffered(deps, features) ? { turnEvents: 1 } : {}),
        ...(deps.historyCadence && features.has(HISTORY_CADENCE_FEATURE) ? { historyCadence: "turn-30s" as const } : {}),
        ...(historyGzipOffered(deps, features) ? { historyGzip: 1 } : {}),
        ...(liveWaitingOffered(deps, features) ? { liveWaiting: 1 } : {}),
        ...(!before.botParent && deps.store.workerActivity && features.has(PLAN_USAGE_FEATURE) ? { planUsage: 1 } : {}),
        ...workerGitIdentity(config, features.has("git-identity-v1"), features.has("creator-commit-identity-v1")),
        ...(features.has("code-review-v1") && codeReview ? { codeReview } : {}),
        ...(features.has("github-user-token-v1") && githubUserTokens === 1 ? { githubUserTokens } : {}),
        ...(features.has("github-pr-v1") && githubPullRequests === 1 ? { githubPullRequests } : {}), ...(features.has("mcp-v1") && mcpServers ? { mcpServers: workerMcpServers(features, mcpServers) } : {}),
        // An older worker drops every left-out server at once, as before D87.
        ...(features.has("mcp-v1") && features.has(MCP_KEEP_RUNNING_FEATURE) && mcpServers && mcpKeepRunning?.length ? { mcpKeepRunning } : {}),
        // An older worker lists only the servers it runs.
        ...(features.has("mcp-v1") && features.has(MCP_OFF_HERE_FEATURE) && mcpOffHere?.length ? { mcpOffHere } : {}),
        ...(workspace.authorityMode === "message-authority-v1" ? { messageAuthority: 1 } : {}),
        ...(deps.promptOutbox ? { promptOutbox: 1 } : {}) };
    }
  }
  throw new HttpError(503, "configuration_changing", "Worker configuration is changing");
}

export function liveWaitingOffered(deps: Pick<CloudV2WorkerRouteDeps, "promptOutbox" | "liveWaiting">, features: ReadonlySet<string>): boolean {
  return features.has(LIVE_WAITING_FEATURE) && !!deps.promptOutbox && !!deps.liveWaiting;
}

/** turn-events-v1 rides on history batches; outcomes need the prompt outbox. */
export function turnEventsOffered(deps: Pick<CloudV2WorkerRouteDeps, "store" | "promptOutbox">, features: ReadonlySet<string>): boolean {
  return features.has(TURN_EVENTS_FEATURE) && features.has(HISTORY_BATCH_FEATURE) && !!deps.store.writeWorkerHistoryBatch && !!deps.promptOutbox && !!deps.store.prompts;
}

/** Each event in its own savepoint, answered as its own route would: a refusal (4xx) rolls back only that event; anything
 * else fails the batch, which the worker replays whole (every event is idempotent). */
async function applyTurnEvents(deps: CloudV2WorkerRouteDeps, tx: Tx, auth: { token: string; bootId: string }, events: readonly CloudV2TurnEvent[],
  features: ReadonlySet<string>, completed: BotCompletion[]) {
  const results: Array<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; code?: string }> = [];
  for (const event of events) {
    await tx.query("SAVEPOINT turn_event");
    try {
      let value: Record<string, unknown>, bot: BotCompletion | undefined;
      if (event.t === "outcome") value = await deps.store.prompts!.outcomeIn(tx, auth.token, auth.bootId, event.outcome, features.has(SHARED_TURN_FOLLOW_UPS_FEATURE), value => { bot = value; });
      else {
        if (!deps.execution) throw new HttpError(404, "not_found", "Not found");
        if (!features.has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
        value = await deps.execution.retiredIn(tx, auth, event.contextId, event.retired);
      }
      await tx.query("RELEASE SAVEPOINT turn_event");
      if (bot) completed.push(bot);
      results.push({ ok: true, value });
    } catch (error) {
      if (!(error instanceof HttpError) || error.status < 400 || error.status >= 500) throw error;
      await tx.query("ROLLBACK TO SAVEPOINT turn_event");
      results.push({ ok: false, status: error.status, ...(/^[a-z0-9_]{1,64}$/.test(error.code) ? { code: error.code } : {}) });
    }
  }
  return results;
}

/** Mounted before user authentication. Every request is scoped by the worker
 * credential and current boot, never by an id supplied in the body. */
export function createCloudV2WorkerRoutes(deps: CloudV2WorkerRouteDeps, tickets?: Pick<DriveTickets,"cloud">): Hono {
  const busy = new BusyLog(deps.logger);
  const app = new Hono();
  const logins = deps.execution?.deps.logins;
  const refreshLogins = logins ? activityLoginRefresh(logins, deps.workerSessionCache) : null;
  // The VM can read its bearer token. Do not trust its client-side diagnostic
  // throttle; bound both log volume per boot and retained admission state.
  const timingBoots = new Map<string, Set<string>>();
  const historyMetrics = new HotPathMetrics("history_window", deps.timing);
  /** History writes verify the workspace inside their transaction, so the route only has the boot: an opaque "b:" key. */
  const historyKey = (bootId: string) => `b:${createHash("sha256").update(bootId).digest("hex").slice(0, 6)}`;
  /** Recorded whole at completion, in one window. A refused worker credential records nothing, so unverified boots
   * cannot occupy the bounded keys. */
  const measureHistory = async <T>(bootId: string, frames: ReadonlyArray<{ chats?: unknown[] | undefined; messages?: unknown; chatDeletions?: unknown[] | undefined }>,
    write: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const record = (failed: boolean) => {
      const key = historyKey(bootId);
      historyMetrics.count(key, "requests"); historyMetrics.count(key, "frames", frames.length);
      historyMetrics.count(key, "chatOnlyFrames", frames.filter(frame => frame.chats?.length && !frame.messages && !frame.chatDeletions?.length).length);
      if (failed) historyMetrics.count(key, "failures");
      historyMetrics.duration(key, "write", performance.now() - started);
    };
    try {
      const result = await write();
      record(false);
      return result;
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 401)) record(true);
      throw error;
    }
  };
  app.use(`${CLOUD_V2_WORKER_API}/*`, bodyLimit({ maxSize: CLOUD_V2_MAX_FRAME_BYTES, onError: c => c.json({ error: { code: "payload_too_large" } }, 413) }));
  app.use(`${CLOUD_V2_WORKER_API}/*`, async (c, next) => { bearer(c); c.header("Cache-Control", "no-store"); await next(); });
  if (tickets) app.post(`${CLOUD_V2_WORKER_API}/drive/ticket`, async c => {
    const { workspace } = await session(c, deps);
    return c.json(await tickets.cloud(workspace, await body(c, DriveRequest)));
  });

  const backup = deps.smallBackup;
  if (backup) app.post(`${CLOUD_V2_WORKER_API}/small-backup`, async c => {
    // The ordinary worker session has ended. Each phase checks the bearer,
    // boot and single-use reservation on the stopping machine under the lock.
    if (!smallWorkerBody(c)) throw unauthorized();
    try {
      const grant = await backup(bearer(c), await c.req.json(), AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(5000)]));
      credentialVerified(c);
      return c.json(grant);
    } catch { throw unauthorized(); }
  });
  if (deps.execution) {
    const execution = deps.execution;
    app.post(`${CLOUD_V2_WORKER_API}/execution-leases/boot-clean`, async c => {
      const auth = await session(c, deps);
      if (!workerFeatures(c).has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
      const input = await body(c, CloudV2BootCleanRequestSchema);
      return c.json(await execution.boots.clean(auth, input, deps.logger));
    });
    app.post(`${CLOUD_V2_WORKER_API}/turn-lease`, async c => {
      // Like bootstrap-lease: turnLease verifies the worker in its own first transaction.
      const auth = credentials(c);
      if (!workerFeatures(c).has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
      return c.json(leaseReply(c, await execution.turnLease(auth, await body(c, CloudV2TurnLeaseRequestSchema))));
    });
    app.post(`${CLOUD_V2_WORKER_API}/terminal-lease`, async c => {
      const auth = await session(c, deps);
      return c.json(leaseReply(c, await execution.clients.terminalLease(auth, await body(c, CloudV2TerminalLeaseRequestSchema))));
    });
    app.post(`${CLOUD_V2_WORKER_API}/client-lease`, async c => {
      const auth = await session(c, deps);
      return c.json(leaseReply(c, await execution.clients.operationLease(auth, await body(c, CloudV2ClientLeaseRequestSchema))));
    });
    app.post(`${CLOUD_V2_WORKER_API}/execution-leases/renew`, async c => {
      const auth = await session(c, deps);
      if (!workerFeatures(c).has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
      const input = await body(c, CloudV2RenewRequestSchema);
      return c.json(await execution.renew(auth, input.contextIds, workerFeatures(c).has(SHARED_TURN_FOLLOW_UPS_FEATURE)));
    });
    app.post(`${CLOUD_V2_WORKER_API}/bootstrap-lease`, async c => {
      const token = bearer(c), bootId = c.req.header("x-zeros-worker-boot");
      if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
      if (!workerFeatures(c).has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
      const input = await body(c, CloudV2BootstrapLeaseRequestSchema);
      return c.json(leaseReply(c, await execution.bootstrapLease({ token, bootId }, input.contextId)));
    });
    app.post(`${CLOUD_V2_WORKER_API}/execution-leases/:id/retired`, async c => {
      // retired() verifies the worker under its own workspace lock.
      const auth = credentials(c);
      if (!workerFeatures(c).has(ACTING_USER_FEATURE)) throw executionWorkerRequired();
      const id = z.uuid().safeParse(c.req.param("id"));
      if (!id.success) throw new HttpError(400, "invalid_request", "Invalid execution context");
      return c.json(await execution.retired(auth, id.data, await body(c, CloudV2RetiredRequestSchema)));
    });
  }
  if (deps.notifications) {
    const notifications = deps.notifications, path = `${CLOUD_V2_WORKER_API}/notifications`;
    const route = new Hono().onError((error,c) => {
      if (!(error instanceof HttpError)) console.error("[notify-user] request_failed");
      const failure = error instanceof HttpError ? error : new HttpError(503,"notifications_unavailable","Notifications are temporarily unavailable");
      if (failure.status === 429) c.header("Retry-After",String(error instanceof NotificationRateLimit ? error.retryAfter : 60));
      return c.json({ error: { code: failure.code,message: failure.message } },failure.status);
    });
    route.use(path,bodyLimit({ maxSize: 16*1024,onError: c => c.json({ error: { code: "payload_too_large",message: "Request is too large" } },413) }));
    route.post(path,async c => {
      if (!deps.promptOutbox || !workerFeatures(c).has(NOTIFY_USER_FEATURE)) throw unauthorized();
      const auth = await session(c,deps), input = await body(c,NotifyUserWorkerRequestSchema);
      await notifications.accept({ token: auth.token,bootId: auth.bootId,workspaceId: auth.workspace.id,accessEpoch: auth.workspace.accessEpoch },input);
      return c.body(null,202);
    });
    app.route("/",route);
  }
  if (deps.localCommands) {
    const local = new Hono().onError(localRouteError);
    const { requests, signals } = deps.localCommands, path = `${CLOUD_V2_WORKER_API}/local-commands`, empty = z.object({}).strict();
    const authority = async (c: Context) => {
      if (!deps.promptOutbox || !workerFeatures(c).has(LOCAL_COMMANDS_FEATURE)) throw unauthorized();
      return session(c,deps);
    };
    // An older worker refuses the whole receipt for a field it doesn't know.
    const readable = (c: Context, receipt: LocalCommandReceipt): LocalCommandReceipt => {
      if (receipt.result?.mayHaveRun === undefined || workerFeatures(c).has(DEVICE_COMMANDS_FEATURE)) return receipt;
      const { mayHaveRun: _mayHaveRun, ...result } = receipt.result;
      return { ...receipt, result };
    };
    local.use(`${path}*`, bodyLimit({ maxSize: 256*1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } },413) }));
    local.use(`${path}*`, async (c,next) => {
      await next();
      if (c.res.status === 429 && !c.res.headers.has("Retry-After")) c.header("Retry-After","60");
    });
    local.post(`${path}/targets`, async c => {
      const auth = await authority(c), input = await localBody(c,LocalCommandTargetsRequestSchema);
      if (!workerFeatures(c).has(DEVICE_COMMANDS_FEATURE)) throw new HttpError(404,"not_found","Not found");
      // A model in a loop must not hammer it: per worker and chat, as fixed as the create budget.
      await rateLimit("local-command-targets",TARGETS_PER_MINUTE,60_000,() => `${targetsKey(auth.token)}:${input.chatId}`)(c,async () => {});
      return c.json(await requests.targets(auth.token,auth.bootId,input.chatId,input.contextId,workerFeatures(c).has(WORKSPACE_COMMANDS_FEATURE)));
    });
    local.post(path, async c => {
      const auth = await authority(c), input = await localBody(c,LocalCommandSubmissionSchema);
      // Only a worker that offers paired computers may name one.
      if (input.input.device !== undefined && !workerFeatures(c).has(DEVICE_COMMANDS_FEATURE)) throw new HttpError(400,"invalid_request","Invalid local command");
      if (input.input.workspace !== undefined && !workerFeatures(c).has(WORKSPACE_COMMANDS_FEATURE)) throw new HttpError(400,"invalid_request","Invalid local command");
      const result = await requests.create(auth.token,auth.bootId,input);
      return c.json(readable(c,result.receipt),result.replay ? 200 : 201);
    });
    local.post(`${path}/retire-sender`, async c => {
      const auth = await authority(c), input = await localBody(c,z.object({ chatId: LocalCommandIdSchema, executionId: LocalCommandIdSchema }).strict());
      await requests.retireSender(auth.token,auth.bootId,input.chatId); return c.json({ ok: true });
    });
    local.get(`${path}/:requestId`, async c => {
      const query = z.object({ waitMs: z.coerce.number().int().min(0).max(25_000).default(0) }).strict().safeParse(c.req.query());
      if (!query.success) throw new HttpError(400,"invalid_request","Invalid local command wait");
      const id = localUuid(c.req.param("requestId")), deadline = Date.now()+query.data.waitMs;
      let auth = await authority(c), firstState: string | undefined;
      if (query.data.waitMs) { try { await signals.start(); } catch { throw localUnavailable(); } }
      for (;;) {
        const waiter = query.data.waitMs ? signals.wait(requestSignal(auth.workspace.id,id),Math.max(0,deadline-Date.now()),c.req.raw.signal) : undefined;
        try {
          const current = await requests.read(auth.token,auth.bootId,id), receipt = current.receipt;
          const waits = current.unsaid && !!waiter && signals.healthy();
          if (!waits && (receipt.state === "terminal" || (firstState !== undefined && receipt.state !== firstState)) || Date.now() >= deadline) return c.json(readable(c,receipt));
          firstState = receipt.state;
          if (!waiter || !signals.healthy() || c.req.raw.signal.aborted) throw localUnavailable();
          // A passive projection also observes deadlines if a maintenance
          // replica is down; no connection is held during either wait.
          let timer: NodeJS.Timeout | undefined;
          try { await Promise.race([waiter.wait,new Promise<void>(resolve => { timer = setTimeout(resolve,Math.max(0,current.wakeAt-Date.now())); timer.unref(); })]); }
          finally { clearTimeout(timer); }
          if (c.req.raw.signal.aborted) throw localUnavailable();
          auth = await authority(c);
        } finally { waiter?.dispose(); }
      }
    });
    local.post(`${path}/:requestId/cancel`, async c => {
      const auth = await authority(c); await localBody(c,empty,true);
      return c.json(readable(c,await requests.cancel(auth.token,auth.bootId,localUuid(c.req.param("requestId")))));
    });
    local.post(`${path}/:requestId/ack`, async c => {
      const auth = await authority(c); await localBody(c,empty,true);
      await requests.ack(auth.token,auth.bootId,localUuid(c.req.param("requestId"))); return c.body(null,204);
    });
    const { workspaces } = deps.localCommands;
    if (workspaces) {
      const runs = `${CLOUD_V2_WORKER_API}/workspace-commands`, one = `${runs}/:workspaceId/:requestId`;
      const runner = async (c: Context) => {
        if (!workerFeatures(c).has(WORKSPACE_COMMANDS_FEATURE)) throw unauthorized();
        return authority(c);
      };
      local.use(`${runs}*`, bodyLimit({ maxSize: 16*1024*1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } },413) }));
      local.post(`${runs}/start`, async c => {
        const auth = await runner(c);
        return c.json(await workspaces.start(auth.token,auth.bootId,(await localBody(c,WorkspaceCommandStartSchema)).startId));
      });
      local.get(one, async c => {
        const auth = await runner(c), workspaceId = localUuid(c.req.param("workspaceId")), requestId = localUuid(c.req.param("requestId"));
        try { await signals.start(); } catch { throw localUnavailable(); }
        const waiter = signals.wait(requestSignal(workspaceId,requestId),25_000,c.req.raw.signal);
        try {
          const state = await workspaces.running(auth.token,auth.bootId,workspaceId,requestId);
          if (!state.running) return c.json(state);
          await waiter.wait;
          if (!signals.healthy() || c.req.raw.signal.aborted) throw localUnavailable();
          return c.json(await workspaces.running(auth.token,auth.bootId,workspaceId,requestId));
        } finally { waiter.dispose(); }
      });
      local.post(`${one}/result`, async c => {
        const auth = await runner(c);
        await workspaces.result(auth.token,auth.bootId,localUuid(c.req.param("workspaceId")),localUuid(c.req.param("requestId")),await localBody(c,LocalMacResultSchema));
        return c.body(null,204);
      });
    }
    app.route("/",local);
  }
  if (deps.agentHandovers) app.route("/", createHandoverWorkerRoutes(`${CLOUD_V2_WORKER_API}/agent-handovers`, deps.agentHandovers, c => session(c, deps)));
  if (deps.botConversations) app.post(`${CLOUD_V2_WORKER_API}/bot-source`, bodyLimit({ maxSize: 16 * 1024 }), async c => {
    const { token, bootId, workspace } = await session(c, deps);
    if (!workspace.botParent?.projectless || !supportsParent(workerFeatures(c), workspace.botParent)) throw unauthorized();
    c.header("Cache-Control", "no-store");
    return c.json(await deps.botConversations!.source(workspace, token, bootId, await body(c, BotSourceSchema)));
  });
  if (deps.botConversations) app.post(`${CLOUD_V2_WORKER_API}/bot-reply`, bodyLimit({ maxSize: 640 * 1024 }), async c => {
    const { token, bootId, workspace } = await session(c, deps);
    const input = await body(c, BotReplySchema);
    await deps.botConversations!.reply(workspace, token, bootId, input);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/hello`, async c => {
    const input = await body(c, CloudV2WorkerHelloSchema);
    const token = bearer(c);
    const features = workerFeatures(c);
    const transaction = <T>(work: (tx?: Tx) => Promise<T>) => deps.helloTransaction ? deps.helloTransaction(work) : work();
    const advertise = async (handoff?: string, tx?: Tx) => {
      if (deps.workspaceSync && !await deps.workspaceSync.advertise(token, input.bootId, features.has(SYNC_FEATURE), handoff,
        features.has(SYNC_CONTEXT_FEATURE) && features.has(ACTING_USER_FEATURE), tx, features.has(DIRECT_TERMINALS_FEATURE),
        features.has(DIRECT_READS_FEATURE), features.has(DIRECT_GRANT_LIFE_FEATURE), features.has(SYNC_REPOSITORIES_FEATURE))) throw unauthorized();
      if (deps.store.chatEdits && !await deps.store.chatEdits.advertise(token, input.bootId, features.has("chat-edit-v1"), handoff, tx)) throw unauthorized();
      if (deps.localCommands && features.has(LOCAL_COMMANDS_FEATURE)
        && !await deps.localCommands.requests.advertise(token, input.bootId, true, handoff, tx, features.has(WORKSPACE_COMMANDS_FEATURE))) throw unauthorized();
    };
    const handoff = c.req.header("x-zeros-runtime-handoff");
    if (handoff) {
      if (!workerFeatures(c).has("runtime-update-v1") || !z.string().uuid().safeParse(handoff).success || !deps.runtimeUpdates) throw unauthorized();
      const identity = await deps.runtimeUpdates.session(token, input.bootId, handoff, input.runtimeSha256);
      if (!identity) throw unauthorized();
      credentialVerified(c);
      await transaction(tx => advertise(handoff, tx));
      return c.json({ config: await configuration(!!tickets, deps, identity, token, input.bootId, workerFeatures(c), "admission", handoff) });
    }
    let runtimeSha256 = deps.runtimeSha256, channel = true, identity: CloudV2WorkerSession | null = null;
    if (deps.runtimeSha256ForWorkspace) {
      if (!deps.store.workerHelloIdentity) throw new HttpError(503, "worker_runtime_unavailable", "Worker runtime could not be verified");
      identity = await deps.store.workerHelloIdentity(token);
      if (!identity) throw unauthorized();
      credentialVerified(c);
      const selected = await deps.runtimeSha256ForWorkspace(identity);
      runtimeSha256 = typeof selected === "string" ? selected : selected.sha256;
      channel = typeof selected === "string" ? selected === deps.runtimeSha256 : selected.channel;
    }
    // A block or feature requirement may have changed since the machine started.
    const older = channel && !identity?.botParent?.projectless && input.runtimeSha256 !== runtimeSha256;
    const installed = older && deps.installedRuntime && identity &&
      (identity.state === "creating" || identity.state === "starting" || identity.state === "running") &&
      !identity.executionTransitionId && !identity.recoveryAttemptId ? identity : null;
    const previous = deps.installedRuntime
      ? installed !== null && installed.errorCode !== "worker_runtime_mismatch" &&
        await deps.installedRuntime(installed.id, !!installed.botParent, { sha256: input.runtimeSha256, features }) === input.runtimeSha256
      : older && input.runtimeSha256 === deps.previousRuntimeSha256;
    const outdated = async () => {
      if (installed?.state === "running" && installed.observedBootId)
        await deps.store.refuseWorkerRuntime?.(token, { bootId: installed.observedBootId, sha256: input.runtimeSha256 });
      else await deps.store.refuseWorkerRuntime?.(token);
      return new HttpError(409, "worker_runtime_mismatch", "Worker runtime requires an update");
    };
    // A recorded boot cannot bypass a new block on an ordinary installed release.
    // Explicit runtime handoffs have their own admission above.
    if (input.runtimeSha256 !== runtimeSha256 && !previous && (installed || !(features.has("runtime-update-v1") && deps.runtimeHandoffs &&
        await deps.runtimeHandoffs.runtime(token, input.bootId) === input.runtimeSha256)))
      throw await outdated();
    if (deps.promptOutbox && !(c.req.header("x-zeros-worker-features") ?? "").split(",").map(value => value.trim()).includes("prompt-outbox-v1"))
      throw await outdated();
    if (identity?.botParent && !supportsParent(features, identity.botParent)) throw await outdated();
    const recoveryCapable = workerFeatures(c).has(CLOUD_RECOVERY_QUIESCE_FEATURE);
    if (identity?.recoveryAttemptId && (!deps.recovery || !await deps.recovery.hello(token, input.bootId, input.runtimeSha256, recoveryCapable, identity.recoveryAttemptId)))
      throw unauthorized();
    const workspace = await transaction(async tx => {
      const bound = await deps.store.beginWorkerHello(token, input.bootId, features.has(ACTING_USER_FEATURE), input.runtimeSha256,
        features.has(SYNC_CONTEXT_FEATURE), recoveryCapable, features.has(BOOT_TIMINGS_FEATURE), tx,
        deps.messageAuthority === true && features.has(MESSAGE_AUTHORITY_FEATURE));
      if (!bound) throw unauthorized();
      credentialVerified(c);
      await advertise(undefined, tx);
      return bound;
    });
    const configStarted = Date.now();
    let config: ConfigFrame;
    try {
      config = await configuration(!!tickets, deps, workspace, token, input.bootId, features, "admission", undefined, workspace);
    } catch (error) {
      if (workspace.state === "creating" || workspace.state === "starting") {
        const failed = await deps.store.refuseWorkerConfiguration?.(workspace, token, input.bootId, error, previous && input.runtimeSha256 !== runtimeSha256);
        const { compute, store } = deps;
        if (failed && compute && workspace.boatSandboxId) {
          // The failure is already visible. Check again after waiting for the disk, immediately before Stop.
          const superseded = new Error("Workspace start superseded the stop");
          void stopKeepingWrites({
            inspect: id => compute.inspect(id),
            stop: async id => {
              if (!await store.refusedBootCurrent?.(workspace.id, id, input.bootId)) throw superseded;
              await compute.stop(id);
            },
          }, workspace.boatSandboxId, { sleep }).catch(reason => {
            if (reason !== superseded) deps.logger?.warn("[cloud-v2] could not confirm stop after a refused boot");
          });
        }
      }
      throw error;
    }
    const configMs = Math.max(0, Date.now() - configStarted);
    const ready = await transaction(async tx => {
      const accepted = await deps.store.acceptWorkerHello(token, input.bootId, {
        accessEpoch: workspace.accessEpoch, loginRevision: config.loginRevision ?? workspace.loginRevision,
      }, tx);
      if (!accepted) throw unauthorized();
      if (features.has("runtime-update-v1")) await deps.runtimeHandoffs?.recordRuntime(token, input.bootId, input.runtimeSha256, tx,
        !!backup && features.has("small-backup-v2"));
      return accepted;
    });
    if (ready.helloTiming) emitCloudV2Timing(deps.timing, { workspaceId: ready.id.slice(0, 8), phase: "worker_hello", ...ready.helloTiming, configMs });
    if (ready.boatSandboxId) deps.providerStop?.afterWake({ workspaceId: ready.id, sandboxId: ready.boatSandboxId, bootId: input.bootId,
      workerTokenHash: hashCloudV2Token(token).toString("hex"), accessEpoch: workspace.accessEpoch });
    if (ready.boatSandboxId) void deps.outboundProof?.({ workspaceId: ready.id, bootId: input.bootId,
      sandboxId: ready.boatSandboxId, accessEpoch: workspace.accessEpoch }).catch(() => {});
    // The envelope, outside the strict configuration, is ignored by older workers.
    return c.json({ config, ...(deps.programActivity && { programActivity: true }), ...(deps.agentProgress && { agentProgress: true }), ...(deps.starts && ready.startRequestedAt && { firstWordsUntil: ready.startRequestedAt + 60_000 }) });
  });
  app.post(`${CLOUD_V2_WORKER_API}/program-activity`, async c => {
    const { workspace, bootId } = await session(c, deps);
    await body(c, z.object({}).strict());
    await deps.programActivity?.(workspace.id, bootId);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/agent-progress`, async c => {
    const { workspace, bootId } = await session(c, deps);
    const { deliveryId } = await body(c, z.object({ deliveryId: z.string().uuid() }).strict());
    await deps.agentProgress?.(workspace.id, bootId, deliveryId);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/first-words`, async c => {
    const at = Date.now();
    const { workspace, bootId } = await session(c, deps);
    const { deliveryId } = await body(c, z.object({ deliveryId: z.string().uuid() }).strict());
    deps.starts?.firstWords(workspace.id, bootId, deliveryId, at);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/execution-leases/authority`, async c => {
    if (!workerFeatures(c).has(MESSAGE_AUTHORITY_FEATURE) || !deps.authority) throw new HttpError(404, "not_found", "Authority freshness is unavailable.");
    const token = bearer(c), bootId = c.req.header("x-zeros-worker-boot");
    if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
    const reply = await deps.authority.reply(token, bootId, await body(c, CloudV2AuthorityRequestSchema), workerFeatures(c).has(SHARED_TURN_FOLLOW_UPS_FEATURE));
    // Not in this instance's barrier even after its scan (a boot not yet bound, a stale boot): no freshness.
    return c.json(reply ?? { sequence: "0", fresh: false, ageMs: 0, untilMs: 0, ended: [] });
  });
  app.post(`${CLOUD_V2_WORKER_API}/runtime`, async c => {
    if (!workerFeatures(c).has("runtime-update-v1") || !deps.runtimeUpdates) throw new HttpError(404, "not_found", "Runtime update is unavailable.");
    const token = bearer(c), bootId = c.req.header("x-zeros-worker-boot");
    if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
    return c.json(await deps.runtimeUpdates.request(token, bootId, await body(c, CloudRuntimeUpdateRequestSchema)));
  });
  app.post(`${CLOUD_V2_WORKER_API}/recovery`, async c => {
    if (!workerFeatures(c).has(CLOUD_RECOVERY_QUIESCE_FEATURE) || !deps.recovery)
      throw new HttpError(404, "not_found", "Recovery is unavailable.");
    const auth = await session(c, deps), input = await body(c, CloudRecoveryRequestSchema);
    return c.json(CloudRecoveryReplySchema.parse(await deps.recovery.request(auth.token, auth.bootId, input)));
  });
  app.post(`${CLOUD_V2_WORKER_API}/wake-sample`, async c => {
    const { workspace, bootId } = await session(c, deps);
    const sample = await body(c, WorkerLoaded);
    deps.wakeSamples?.workerLoaded(workspace.id, bootId, sample);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/timing`, async c => {
    const auth = await session(c, deps), input = await body(c, CloudV2WorkerTimingRequestSchema);
    const records = "records" in input ? input.records : [input];
    if (("records" in input || records.some(record => "bootId" in record)) && !workerFeatures(c).has(BOOT_TIMINGS_FEATURE)) throw unauthorized();
    if (records.some(record => "bootId" in record && record.bootId.toLowerCase() !== auth.bootId.toLowerCase())) throw unauthorized();
    const key = `${auth.workspace.id}:${auth.bootId}`;
    let phases = timingBoots.get(key);
    if (!phases) {
      if (timingBoots.size >= 1024) timingBoots.delete(timingBoots.keys().next().value!);
      phases = new Set(); timingBoots.set(key, phases);
    }
    for (const record of records) {
      if (phases.has(record.phase)) continue;
      phases.add(record.phase);
      emitCloudV2Timing(deps.timing, { workspaceId: auth.workspace.id.slice(0, 8), ...record });
      if (record.phase === "worker_applied_ready") await deps.appliedReady?.(auth.workspace.id, auth.bootId).catch(() => {});
    }
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/checkout-failed`, async c => {
    const auth = await session(c, deps);
    const input = await body(c, z.union([CloudV2CheckoutFailureSchema, z.object({}).strict()]));
    if (!await deps.store.failWorkerCheckout(auth.token, auth.bootId)) throw unauthorized();
    // Closed values only (the schema admits no Git output, path or branch name).
    if ("step" in input) deps.logger?.warn("[cloud-v2] worker checkout failed", { workspaceId: auth.workspace.id.slice(0, 8), step: input.step, reason: input.reason });
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/turn-failed`, async c => {
    const auth = await session(c, deps), failure = await body(c, CloudV2TurnFailureSchema);
    // One line: the console prints an object of this size over ten, and the host stores each as an entry of its own.
    deps.logger?.warn(`[cloud-v2] turn failed ${JSON.stringify({ workspaceId: auth.workspace.id.slice(0, 8), ...failure })}`);
    return c.json({ ok: true });
  });
  app.post(`${CLOUD_V2_WORKER_API}/environment`, async c => {
    const auth = await session(c, deps, true), report = await body(c, CloudEnvironmentReportSchema);
    const handoff = c.req.header("x-zeros-runtime-handoff");
    if (handoff && await deps.runtimeUpdates?.environment(auth.token, auth.bootId, handoff, report)) return c.json({ sequence: report.sequence });
    if (!deps.environmentReport) throw new HttpError(404, "not_found", "Environment status is unavailable.");
    await deps.environmentReport(auth.token, auth.bootId, report);
    return c.json({ sequence: report.sequence });
  });
  app.post(`${CLOUD_V2_WORKER_API}/repository-environment`, async c => {
    if (!workerFeatures(c).has(WORKSPACE_REPOSITORIES_FEATURE) || !deps.repositoryEnvironmentReport)
      throw new HttpError(404, "not_found", "Environment status is unavailable.");
    const auth = await session(c, deps, true), input = await body(c, CloudRepositoryEnvironmentReportSchema);
    await deps.repositoryEnvironmentReport(auth.token, auth.bootId, input.repository, input.report);
    return c.json({ sequence: input.report.sequence });
  });
  app.post(`${CLOUD_V2_WORKER_API}/setup`, async c => {
    if (!workerFeatures(c).has("setup-status-v1") || !deps.store.reportWorkerSetup)
      throw new HttpError(404, "not_found", "Setup status is unavailable.");
    const auth = await session(c, deps, true), report = await body(c, CloudV2SetupStatusSchema);
    const handoff = c.req.header("x-zeros-runtime-handoff");
    await deps.store.reportWorkerSetup(auth.token, auth.bootId, report,
      { accessEpoch: auth.workspace.accessEpoch, ...(handoff ? { handoff } : {}) });
    if (auth.workspace.recoveryAttemptId) await deps.recovery?.setup(auth.token, auth.bootId, auth.workspace.recoveryAttemptId, report);
    return c.body(null, 204);
  });
  app.post(`${CLOUD_V2_WORKER_API}/repository-setup`, async c => {
    const features = workerFeatures(c);
    if (!features.has("setup-status-v1") || !features.has(WORKSPACE_REPOSITORIES_FEATURE) || !deps.repositorySetup)
      throw new HttpError(404, "not_found", "Setup status is unavailable.");
    const auth = await session(c, deps, true), report = await body(c, CloudV2RepositorySetupStatusSchema);
    const handoff = c.req.header("x-zeros-runtime-handoff");
    await deps.repositorySetup(auth.token, auth.bootId, report.repository, report.status,
      { accessEpoch: auth.workspace.accessEpoch, ...(handoff ? { handoff } : {}) });
    return c.body(null, 204);
  });
  app.post(`${CLOUD_V2_WORKER_API}/history`, async c => {
    // writeWorkerHistory checks the token, boot, state and live access under the workspace lock.
    const auth = await historyCredentials(c, deps), input = await body(c, CloudV2WorkerHistorySchema);
    if (input.bootId !== auth.bootId) throw unauthorized();
    if (input.chatEditAcks !== undefined && !workerFeatures(c).has("chat-edit-v1"))
      throw new HttpError(400, "invalid_request", "Unsupported worker history fields");
    if (input.messages?.digest !== undefined && (!workerFeatures(c).has(HISTORY_DIGEST_FEATURE) || !workerFeatures(c).has("history-replace-v1")))
      throw new HttpError(400, "invalid_request", "Unsupported worker history fields");
    const { t: _t, bootId, sequence, ...history } = input;
    await measureHistory(bootId, [history], () => deps.store.writeWorkerHistory(auth.token, bootId, sequence, history,
      workerFeatures(c).has(HISTORY_DIGEST_FEATURE) && workerFeatures(c).has("history-replace-v1"), workerFeatures(c).has(INTERACTION_RESULT_FEATURE)));
    return c.json({ sequence });
  });
  /** Batches being read or written, per worker token and boot, in this process. */
  const historyBatches = new Set<string>();
  app.post(`${CLOUD_V2_WORKER_API}/history/batch`, async c => {
    const features = workerFeatures(c);
    if (!features.has(HISTORY_BATCH_FEATURE) || !deps.store.writeWorkerHistoryBatch) throw new HttpError(404, "not_found", "History batches are unavailable");
    // A worker sends one batch at a time, so anyone holding its token (any agent in the VM) gets no more: inflation and
    // parsing stay one batch deep per boot. The token's hash is in the key, so a caller who only knows a boot id cannot
    // hold that boot's slot. For the worker a 429 is an ordinary retry of the same batch after backoff.
    const slot = `${hashCloudV2Token(bearer(c)).toString("hex")}:${c.req.header("x-zeros-worker-boot") ?? ""}`;
    if (historyBatches.has(slot)) throw new HttpError(429, "history_batch_busy", "Another history batch from this boot is in progress");
    historyBatches.add(slot);
    try {
      // writeWorkerHistoryBatch checks the token, boot, state and live access under the workspace lock, per frame.
      const { auth, input } = await historyBatchRequest(c, deps, features);
      if (input.bootId !== auth.bootId) throw unauthorized();
      const digests = features.has(HISTORY_DIGEST_FEATURE) && features.has("history-replace-v1");
      for (const frame of input.frames) {
        if (frame.chatEditAcks !== undefined && !features.has("chat-edit-v1")) throw new HttpError(400, "invalid_request", "Unsupported worker history fields");
        if (frame.messages?.digest !== undefined && !digests) throw new HttpError(400, "invalid_request", "Unsupported worker history fields");
      }
      const events = input.events ?? [];
      if (events.length && !turnEventsOffered(deps, features)) throw new HttpError(400, "invalid_request", "Unsupported worker history fields");
      const completed: BotCompletion[] = [];
      const results = await measureHistory(input.bootId, input.frames, () => deps.store.writeWorkerHistoryBatch!(auth.token, input.bootId, input.sequence, input.frames, digests,
        events.length ? tx => applyTurnEvents(deps, tx, auth, events, features, completed) : undefined, features.has(INTERACTION_RESULT_FEATURE)));
      for (const bot of completed) await deps.botConversations?.advance(bot);
      return c.json({ sequence: input.sequence + input.frames.length - 1, ...(results ? { events: results } : {}) });
    } finally { historyBatches.delete(slot); }
  });
  app.post(`${CLOUD_V2_WORKER_API}/history/digests`, async c => {
    const features = workerFeatures(c);
    if (!features.has(HISTORY_DIGEST_FEATURE) || !features.has("history-replace-v1") || !deps.store.workerHistoryDigests)
      throw new HttpError(404, "not_found", "History digests are unavailable");
    const bootId = c.req.header("x-zeros-worker-boot");
    if (!bootId || !z.string().uuid().safeParse(bootId).success) throw unauthorized();
    await body(c, z.object({}).strict());
    const reply = await deps.store.workerHistoryDigests(bearer(c), bootId, features.has(HISTORY_DIGEST_DELETIONS_FEATURE));
    if (!reply) throw unauthorized();
    return c.json(reply);
  });
  app.post(`${CLOUD_V2_WORKER_API}/activity`, async c => {
    // Activity releases no source or credential. Its current worker/boot proof
    // still applies, but a GitHub outage must never turn a busy VM into idle.
    // A private (handoff) boot reports from its first configuration, before readiness promotes it. It records nothing:
    // the recorded boot still owns idle and waiting state, and its waiting set stays unconfirmed until promotion.
    const privateActivity = async (token: string, bootId: string) => {
      const handoff = c.req.header("x-zeros-runtime-handoff");
      const current = handoff ? await currentSession(deps, token, bootId, handoff) : null;
      if (!current) throw unauthorized();
      credentialVerified(c);
      return c.json({ loginRevision: current.loginRevision, state: current.state });
    };
    if (deps.store.workerActivity) {
      const { token, bootId } = credentials(c), report = await body(c, CloudV2WorkerActivitySchema);
      // live-waiting-v1: a set this worker was not offered is ignored and left unconfirmed; the worker keeps it pending.
      const waiting = report.waiting && liveWaitingOffered(deps, workerFeatures(c)) ? report.waiting : undefined;
      const readings = report.planUsage && workerFeatures(c).has(PLAN_USAGE_FEATURE) ? report.planUsage : undefined;
      const workspace = await deps.store.workerActivity(token, bootId, report.idle, waiting, readings, workerFeatures(c).has(QUIET_REPORT_FEATURE));
      if (!workspace) return privateActivity(token, bootId);
      credentialVerified(c);
      const loginRevision = workspace.executionMode === "active" ? await refreshLogins?.(workspace) : null;
      return c.json({ loginRevision: loginRevision ?? workspace.loginRevision, state: workspace.state,
        ...(readings ? { prompts: workspace.promptsPending } : {}), ...(waiting ? { waiting: waiting.seq } : {}) });
    }
    const auth = await session(c, deps), { idle } = await body(c, CloudV2WorkerActivitySchema);
    if (!idle) await deps.store.markActive(auth.workspace.id);
    const loginRevision = auth.workspace.executionMode === "active" ? await refreshLogins?.(auth.workspace) : null;
    return c.json({ loginRevision: loginRevision ?? auth.workspace.loginRevision, state: auth.workspace.state });
  });
  app.post(`${CLOUD_V2_WORKER_API}/environment-reload`, async c => {
    const reload = deps.environmentReload;
    if (!reload || !workerFeatures(c).has(ENVIRONMENT_RELOAD_FEATURE))
      throw new HttpError(404, "not_found", "Environment reload is unavailable");
    c.header("Cache-Control", "no-store");
    // As for prompt pulls: a small body of declared length folds the session read into the first pins read, and the wait
    // registers inside that transaction once the boot is known current. A private (handoff) boot reads its session first.
    const fold = !c.req.header("x-zeros-runtime-handoff") && !!reload.readWith && !!deps.store.workerSessionIn && smallWorkerBody(c);
    let workspace: CloudV2WorkerSession, token: string, bootId: string, first: EnvironmentReloadReply["updates"] | undefined;
    let known: readonly string[], waiter: ReturnType<typeof reload.wait> | undefined;
    // Before the first read: a notice committed after it can only arrive while this session is listening.
    const listening = reload.listening?.() === true;
    if (fold) {
      ({ token, bootId } = credentials(c));
      const request = await body(c, EnvironmentReloadRequestSchema);
      known = request.known;
      const sessions = deps.workerSessionCache;
      const key = sessions ? workerSessionKey(token, bootId) : "", digest = sessions ? knownDigest(known) : "";
      const cached = sessions?.peek(key, digest);
      let waited = false;
      if (cached && sessions!.mode === "on") {
        // A verdict this process holds while it has had delivery proof throughout: the session and the empty read
        // stand until a notice for one of their inputs, a clock boundary or the age limit. The wait ends early on a
        // notice; whatever ended it, the entry is re-checked before the poll is answered without a read.
        credentialVerified(c);
        if (cached.session.executionMode === "active") return c.json({ updates: [] });
        if (request.waitMs) {
          const held = reload.wait(cached.session.id, request.waitMs, c.req.raw.signal);
          try { await heldOpen(held.wait); } finally { held.dispose(); }
          waited = true;
        }
        if (sessions!.still(key, cached)) return c.json({ updates: [] });
      }
      const started = sessions?.begin();
      let bounds: Awaited<ReturnType<typeof workerSessionBounds>> | undefined;
      const read = await reload.readWith!(async tx => {
        const current = await deps.store.workerSessionIn!(tx, token, bootId);
        if (current) credentialVerified(c);
        if (current && sessions && current.creatorUserId) bounds = await workerSessionBounds(tx, current as typeof current & { creatorUserId: string });
        return current;
      }, current => {
        assertLegacyMaterial(current);
        if (current.executionMode === "active") return false;
        if (request.waitMs && !waited) waiter = reload.wait(current.id, request.waitMs, c.req.raw.signal);
        return true;
      }, known).catch(error => { waiter?.dispose(); throw error; });
      if (cached && sessions!.mode === "shadow") {
        const reason = workerSessionMismatch(cached.session, read?.workspace ?? null, read?.updates.length ?? 0);
        if (reason) { sessions!.mismatch(cached.session.id, reason); sessions!.drop(key); }
      }
      if (!read) { waiter?.dispose(); throw unauthorized(); }
      workspace = read.workspace; first = read.updates;
      if (sessions && started && bounds && workspace.creatorUserId && !first.length)
        sessions.store(key, started, { session: cachedWorkerSession(workspace), known: workspace.executionMode === "active" ? "*" : digest,
          scopes: { workspaceId: workspace.id, organizationId: workspace.organizationId,
            userIds: [...new Set([workspace.creatorUserId, ...(bounds.ownerUserId ? [bounds.ownerUserId] : [])])] }, remainingMs: bounds.remainingMs });
      if (workspace.executionMode === "active") return c.json({ updates: [] });
    } else {
      ({ workspace, token, bootId } = await session(c, deps, true));
      assertLegacyMaterial(workspace);
      if (workspace.executionMode === "active") return c.json({ updates: [] });
      const request = await body(c, EnvironmentReloadRequestSchema);
      known = request.known;
      waiter = request.waitMs ? reload.wait(workspace.id, request.waitMs, c.req.raw.signal) : undefined;
    }
    try {
      let updates = first ?? await reload.read(workspace, known);
      if (!updates.length && waiter) {
        await heldOpen(waiter.wait);
        // A wait that ran out with no wake, under a LISTEN session healthy from before the first read until now, saw
        // no change: a save notifies this workspace, and a LISTEN loss or recovery wakes every waiter. It needs no read.
        const quiet = listening && waiter.woken?.() === false && reload.listening?.() === true;
        if (!quiet) updates = await reload.read(workspace, known);
      }
      if (updates.length) {
        await deps.continueSource?.(workspace, workspace);
        const current = await currentSession(deps, token, bootId, c.req.header("x-zeros-runtime-handoff"));
        if (!sameMaterialAuthority(workspace, current) || current?.creatorUserId !== workspace.creatorUserId) throw unauthorized();
      }
      return c.json({ updates });
    } finally { waiter?.dispose(); }
  });
  app.get(`${CLOUD_V2_WORKER_API}/config`, async c => {
    const auth = await session(c, deps, true);
    return c.json({ config: await configuration(!!tickets, deps, auth.workspace, auth.token, auth.bootId, workerFeatures(c), "continuation", c.req.header("x-zeros-runtime-handoff"), auth.workspace) });
  });
  app.post(`${CLOUD_V2_WORKER_API}/mcp/:id/authorization`, async c => {
    const auth = await session(c, deps), input = await body(c, z.object({ force: z.boolean().optional(), contextId: z.uuid().optional() }).strict());
    if (auth.workspace.botParent) throw unauthorized();
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (auth.workspace.executionMode === "active") {
      if (!id.success) throw new HttpError(400, "invalid_request", "Invalid MCP server");
      return c.json(await deps.execution!.mcpAuthorization(auth, input.contextId, id.data, input.force ?? false));
    }
    assertLegacyMaterial(auth.workspace);
    if (!id.success || !deps.mcpAuthorization) throw new HttpError(404, "not_found", "MCP server not found");
    const result = await deps.mcpAuthorization(auth.workspace, id.data, input.force ?? false);
    if (!sameMaterialAuthority(auth.workspace, await deps.store.workerSession(auth.token, auth.bootId))) throw unauthorized();
    return c.json(result);
  });
  // Always allow from a turn's Ask card (mcp-always-allow-v1), as that turn's person. Only an activated workspace's
  // turns act for a person; a workspace without acting users has nobody to act for, so it is refused.
  app.post(`${CLOUD_V2_WORKER_API}/mcp/:id/always-allow`, async c => {
    const auth = await session(c, deps), input = await body(c, z.object({ contextId: z.uuid(), tool: z.string().min(1).max(256),
      readOnly: z.boolean().optional() }).strict());
    const id = z.string().uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new HttpError(400, "invalid_request", "Invalid MCP server");
    if (auth.workspace.executionMode !== "active" || !deps.execution)
      throw new HttpError(403, "mcp_always_allow_unavailable", "Always allow needs the person who sent this message");
    const { contextId, tool, readOnly } = input;
    return c.json(await deps.execution.mcpAlwaysAllow(auth, contextId, id.data, { tool, ...(readOnly === undefined ? {} : { readOnly }) }));
  });
  const GithubTokenRequestSchema = z.object({ purpose: z.enum(["git", "gh"]).optional(), failedTokenSha256: z.string().length(64).regex(/^[a-f0-9]{64}$/).optional(), contextId: z.uuid().optional(),
    // workspace-repositories-v1: one of the workspace's repositories; the first without one.
    repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional() }).strict();
  app.post(`${CLOUD_V2_WORKER_API}/github-token`, async c => {
    const unavailable = (error: unknown, workspace: CloudV2WorkerSession) => {
      const failure = cloudGithubFailure(error);
      if (workspace.executionMode === "active" && failure.kind !== "http") throw error;
      deps.logger?.warn("[cloud-v2] GitHub credential unavailable", { workspaceId: workspace.id.slice(0, 8), ...failure });
      return c.json({ error: { code: "github_token_unavailable", reason: failure.reason } }, 409);
    };
    const holdMs = githubTokenHoldMs(workerFeatures(c));
    let auth: Awaited<ReturnType<typeof session>> | undefined, input: z.infer<typeof GithubTokenRequestSchema>;
    if (deps.githubWorkerToken && deps.store.workerSessionIn && smallWorkerBody(c)) {
      const { token, bootId } = credentials(c);
      input = await body(c, GithubTokenRequestSchema);
      if (!input.repository && !input.failedTokenSha256 && !input.contextId) {
        // The session is read first in the authority read and again in the final recheck, as the route's own reads
        // before and after githubToken were. A creator-only workspace's session is the only one this serves.
        let first: CloudV2WorkerSession | undefined, refusal: unknown;
        const read = async (tx: Tx) => {
          try {
            const current = await deps.store.workerSessionIn!(tx, token, bootId);
            if (first) {
              if (!sameMaterialAuthority(first, current) || current?.creatorUserId !== first.creatorUserId) throw unauthorized();
              return current;
            }
            if (!current) throw unauthorized();
            assertLegacyMaterial(current);
            first = current;
            return current.botParent || current.executionMode === "active" ? null : current;
          } catch (error) { refusal = error; throw error; }
        };
        try {
          const granted = await deps.githubWorkerToken(read, input.purpose ?? "git", holdMs);
          if (granted) return c.json(granted);
        } catch (error) {
          if (error === refusal || !first) throw error;
          return unavailable(error, first);
        }
        if (first) auth = { token, bootId, workspace: first };
      }
    } else {
      auth = await session(c, deps);
      input = await body(c, GithubTokenRequestSchema);
    }
    auth ??= await session(c, deps);
    assertLegacyMaterial(auth.workspace);
    if (auth.workspace.botParent && (auth.workspace.botParent.projectless || input.purpose === "gh"))
      throw new HttpError(403, "github_access_denied", "This operation is unavailable.");
    let granted: { token: string; expiresAt: number };
    try {
      if (auth.workspace.executionMode === "active") return c.json(await deps.execution!.githubToken(auth, input.contextId, input.purpose ?? "git", input.failedTokenSha256, input.repository));
      if (auth.workspace.state !== "stopping") {
        if (deps.continueSource) await deps.continueSource(auth.workspace, auth.workspace);
        else await deps.authorizeSource?.(auth.workspace);
      }
      granted = input.repository ? await deps.githubToken(auth.workspace, input.purpose ?? "git", input.failedTokenSha256, input.repository, ...(holdMs ? [holdMs] : []))
        : holdMs ? await deps.githubToken(auth.workspace, input.purpose ?? "git", input.failedTokenSha256, undefined, holdMs)
        : await deps.githubToken(auth.workspace, input.purpose ?? "git", ...(input.failedTokenSha256 ? [input.failedTokenSha256] : []));
    } catch (error) {
      return unavailable(error, auth.workspace);
    }
    if (!sameMaterialAuthority(auth.workspace, await deps.store.workerSession(auth.token, auth.bootId))) throw unauthorized();
    return c.json(granted);
  });
  app.post(`${CLOUD_V2_WORKER_API}/github-checkout`, async c => {
    const auth = await session(c, deps);
    if (auth.workspace.botParent?.projectless) throw unauthorized();
    if (!deps.githubCheckout) throw new HttpError(404, "not_found", "Cloud pull requests are not available.");
    const input = await body(c, CloudGithubCheckoutSchema);
    await deps.githubCheckout(auth.token, auth.bootId, input);
    return c.json({ sequence: input.sequence });
  });
  // An untrusted hint, from any process on the VM, naming no PR: it only prompts the control plane's own lookup. Bounded
  // per presented token before the session check (which it needs no state from); concurrent reports share one lookup.
  const reportBuckets = new Map<string, { tokens: number; at: number }>(), lookups = new Map<string, Promise<{ prNumber: number | null }>>();
  app.post(`${CLOUD_V2_WORKER_API}/github-pull-request`, async c => {
    if (!deps.githubPullRequest) throw new HttpError(404, "not_found", "Cloud pull requests are not available.");
    const key = createHash("sha256").update(bearer(c)).digest("hex"), now = Date.now();
    const bucket = reportBuckets.get(key) ?? { tokens: PR_REPORT_BURST, at: now };
    bucket.tokens = Math.min(PR_REPORT_BURST, bucket.tokens + (now - bucket.at) / PR_REPORT_REFILL_MS); bucket.at = now;
    reportBuckets.delete(key); reportBuckets.set(key, bucket);
    while (reportBuckets.size > 1024) reportBuckets.delete(reportBuckets.keys().next().value!);
    if (bucket.tokens < 1) throw new HttpError(429, "rate_limited", "Too many pull request reports.");
    bucket.tokens -= 1;
    const auth = await session(c, deps);
    if (auth.workspace.botParent?.projectless) throw unauthorized();
    const input = await body(c, z.object({ repository: z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/).optional(),
      contextId: z.uuid().optional() }).strict());
    assertLegacyMaterial(auth.workspace);
    // Whose GitHub runs it, as for the worker's GitHub tokens: in a shared workspace the person whose turn ran
    // `gh pr create` (never the payer), otherwise the creator. Any process on the VM can name a live context; the
    // `github-token` route already hands out that person's token on the same claim, and the VM is the isolation boundary.
    let userId: string;
    if (auth.workspace.executionMode === "active") {
      if (!input.contextId || !deps.execution) throw new HttpError(409, "actor_changed", "Execution context required");
      userId = await deps.execution.githubActor(auth, input.contextId);
    } else {
      requireWorkspaceCreator(auth.workspace);
      userId = auth.workspace.creatorUserId;
    }
    const flight = JSON.stringify([auth.workspace.id, input.repository?.toLowerCase() ?? null]);
    let lookup = lookups.get(flight);
    if (!lookup) {
      lookup = deps.githubPullRequest({ workspace: auth.workspace, userId, ...(input.repository ? { repository: input.repository } : {}) });
      const settled = lookup;
      lookups.set(flight, settled);
      void settled.catch(() => {}).finally(() => { if (lookups.get(flight) === settled) lookups.delete(flight); });
    }
    return c.json(await lookup);
  });
  if (deps.promptOutbox) {
    const outbox = deps.store.prompts;
    if (!outbox) throw new Error("Cloud prompt store is required");
    let promptPullOrder = 0;
    // The execution mode this process last saw for a worker (token hash and boot), from its pull's session read or a
    // begin. A hint only: a worker hinted legacy begins through the outbox with refuseActive, which reads the mode
    // under the workspace lock and, if active, falls back to execution's begin, so a stale hint costs a transaction,
    // never a different answer. Without the hint, begin tries execution first, as before.
    const legacyWorkers = new Set<string>();
    const noteMode = (token: string, bootId: string, mode: string | undefined) => {
      const key = workerSessionKey(token, bootId);
      legacyWorkers.delete(key);
      if (mode === "active") return;
      legacyWorkers.add(key);
      if (legacyWorkers.size > 4_096) legacyWorkers.delete(legacyWorkers.values().next().value!);
    };
    app.post(`${CLOUD_V2_WORKER_API}/prompts/pull`, async c => {
      // An older boot's slow auth or body read must not evict a successor's poll.
      const requestOrder = ++promptPullOrder;
      // A small body of declared length is parsed before authentication; the session is then the first statement of the
      // pull's transaction. A larger or unsized body authenticates first and is parsed with the route's own limit.
      const fold = !!deps.store.workerSessionIn && smallWorkerBody(c);
      let auth: Awaited<ReturnType<typeof session>> = fold ? { ...credentials(c), workspace: undefined! } : await session(c, deps);
      const { waitMs, held } = await body(c, CloudV2PromptPullSchema);
      const features = workerFeatures(c);
      if (waitMs > CLOUD_V2_PROMPT_POLL_MS && !features.has("push-signals-v1"))
        throw new HttpError(400, "invalid_request", "Longer delivery polls require push signal support");
      const beginAcks = features.has(CLOUD_PROMPT_BEGIN_ACK_FEATURE) ? true as const : undefined;
      const forWorker = async ({ settled: _settled, ...read }: CloudV2PromptPullReply & { settled?: boolean }): Promise<CloudV2PromptPullReply> => {
        let batch: CloudV2PromptPullReply = read;
        // A queued prompt may have waited through a project or account change.
        // Check after the claim commits, before returning any text to the worker.
        if (auth.workspace.botParent && read.prompts.length) {
          if (!deps.botConversations || !supportsParent(features, auth.workspace.botParent)) throw unauthorized();
          try {
            await deps.botConversations.assignment(auth.workspace, read.prompts);
          } catch (error) {
            if (!(error instanceof HttpError) || ![401, 403, 404, 409, 422].includes(error.status)) throw error;
            for (const { payload, deliveryId } of read.prompts)
              await outbox.outcome(auth.token, auth.bootId, { userMessageId: payload.userMessageId, deliveryId, state: "failed" });
            batch = { ...batch, prompts: [] };
          }
        }
        if (!features.has("chat-edit-v1")) { const { chatEdits: _edits, ...legacy } = batch; batch = legacy; }
        if (!features.has("session-name-v1")) batch = { ...batch, prompts: batch.prompts.map(({ sessionName: _name, ...item }) => item) };
        if (!features.has(CLOUD_PROMPT_ACTIVITY_FEATURE)) batch = { ...batch, prompts: batch.prompts.map(({ personActivity: _activity, ...item }) => item) };
        if (!features.has(CLOUD_PROMPT_SENDER_NAME_FEATURE)) batch = { ...batch, prompts: batch.prompts.map(({ senderName: _name, ...item }) => item) };
        const prompts: CloudV2PromptPullReply["prompts"] = [];
        for (const item of batch.prompts) {
          // Even explicit Off cannot be stripped: an older worker would inherit the chat's previous speed.
          if (item.payload.speed !== undefined && !features.has(CLOUD_PROMPT_SPEED_FEATURE) ||
              item.payload.planReview && (!features.has("plan-review-v1") || !features.has("agent-interactions-v1"))) {
            await outbox.outcome(auth.token, auth.bootId, { userMessageId: item.payload.userMessageId, deliveryId: item.deliveryId, state: "failed" });
            continue;
          }
          if (features.has("agent-interactions-v1")) { prompts.push(item); continue; }
          // Older workers reject unknown payload fields. Explicit Plan can
          // never be stripped into a full-access dispatch.
          if (item.payload.permissionMode === "plan") {
            await outbox.outcome(auth.token, auth.bootId, { userMessageId: item.payload.userMessageId, deliveryId: item.deliveryId, state: "failed" });
          } else {
            const { permissionMode: _mode, ...payload } = item.payload;
            prompts.push({ ...item, payload });
          }
        }
        return { ...batch, prompts, ...(beginAcks ? { beginAcks } : {}) };
      };
      let waiter: ReturnType<NonNullable<typeof deps.waitForPrompts>> | undefined;
      // Registered once the boot is known current and before the first outbox read: a wake can never fall between.
      const register = (workspaceId: string) => {
        if (waitMs && !waiter) waiter = deps.waitForPrompts?.(workspaceId, waitMs, c.req.raw.signal, { id: auth.bootId.toLowerCase(), requestOrder });
      };
      if (!fold) register(auth.workspace.id);
      const options = (mode: "new" | "due") => ({ ...(features.has("chat-edit-v1") ? { chatEdits: mode } : {}), settle: !!waitMs && !!deps.waitForPrompts,
        commands: !!deps.localCommands?.workspaces && features.has(WORKSPACE_COMMANDS_FEATURE) });
      const afterSession = async (mode: "new" | "due"): Promise<CloudV2PromptPullReply & { settled?: boolean }> => {
        if (auth.workspace.recoveryAttemptId && deps.recovery) {
          const state = await deps.recovery.pull(auth.token, auth.bootId, auth.workspace.recoveryAttemptId);
          if (state.hold) return { prompts: [], stops: [],
            ...(state.hint && features.has(CLOUD_RECOVERY_QUIESCE_FEATURE) ? { recovery: state.hint } : {}) };
        }
        return outbox.pull(auth.token, auth.bootId, held, options(mode));
      };
      // The same session statement as session(), now the first statement of the pull's transaction. The admission clock is
      // that transaction's start, as at main (whose pull transaction also begins before its worker lock). A recovery
      // attempt still answers before the outbox is touched: the pull rolls back and the recovery path runs as before.
      const pull = async (mode: "new" | "due"): Promise<CloudV2PromptPullReply & { settled?: boolean }> => {
        if (!fold) return afterSession(mode);
        let recovering = false;
        try {
          return await outbox.pull(auth.token, auth.bootId, held, options(mode), async tx => {
            const workspace = await deps.store.workerSessionIn!(tx, auth.token, auth.bootId);
            if (!workspace) throw unauthorized();
            credentialVerified(c);
            auth = { token: auth.token, bootId: auth.bootId, workspace };
            if (workspace.recoveryAttemptId && deps.recovery) { recovering = true; throw new HttpError(503, "worker_retry", "Recovery first"); }
            register(workspace.id);
          });
        } catch (error) {
          if (!recovering) throw error;
          register(auth.workspace.id);
          return afterSession(mode);
        }
      };
      const reply = async (batch: CloudV2PromptPullReply & { settled?: boolean }) => {
        if (deps.execution) noteMode(auth.token, auth.bootId, auth.workspace.executionMode);
        const value = await forWorker(batch);
        if (auth.workspace.boatSandboxId) void deps.outboundProof?.({ workspaceId: auth.workspace.id, bootId: auth.bootId,
          sandboxId: auth.workspace.boatSandboxId, accessEpoch: auth.workspace.accessEpoch }).catch(() => {});
        return c.json(value);
      };
      try {
        const first = await pull(waitMs && deps.waitForPrompts ? "new" : "due");
        if (!waiter || first.prompts.length || first.stops.length || first.chatEdits?.length || first.recovery || first.commands) return await reply(first);
        await heldOpen(waiter.wait);
        // The worker ended its own poll: its relay attached, so delivery moved to the push channel (HybridTransport aborts
        // held polls then), or it stopped. Nobody reads this answer; the first read claimed nothing, so it reads nothing
        // more and answers empty rather than as a server failure.
        if (c.req.raw.signal.aborted) return c.json({ prompts: [], stops: [], ...(first.chatEdits ? { chatEdits: [] } : {}) });
        // Run out with no wake after a settled read: anything that could change this answer notifies (a send, Stop, an
        // outcome, an edit, recovery), and the worker's next pull reads at once in any case, so a second read here would
        // only repeat that one.
        if (first.settled && waiter.woken?.() === false) return await reply({ prompts: [], stops: [], ...(first.chatEdits ? { chatEdits: [] } : {}) });
        if (!fold) auth = await session(c, deps);
        return await reply(await pull("due"));
      } finally { waiter?.dispose(); }
    });
    app.post(`${CLOUD_V2_WORKER_API}/prompts/ack`, async c => {
      const auth = credentials(c);
      return c.json(await outbox.ack(auth.token, auth.bootId, await body(c, CloudV2PromptAckSchema)));
    });
    app.post(`${CLOUD_V2_WORKER_API}/prompts/begin`, async c => {
      // Both begins verify the worker in their own first transaction (worker-credentials.integration.test.ts).
      const auth = credentials(c);
      const input = await body(c, CloudV2PromptBeginSchema);
      const features = workerFeatures(c);
      const reuseContextId = deps.execution && features.has(SHARED_TURN_FOLLOW_UPS_FEATURE) ? c.req.header(SHARED_TURN_CONTEXT_HEADER) : undefined;
      if (reuseContextId !== undefined && !z.uuid().safeParse(reuseContextId).success) throw new HttpError(400, "invalid_request", "Invalid worker request");
      // The delivery and boot still have to match: a begin can acknowledge only this worker's own delivery.
      const acknowledges = features.has(CLOUD_PROMPT_BEGIN_ACK_FEATURE);
      if (deps.execution && legacyWorkers.has(workerSessionKey(auth.token, auth.bootId))) {
        try { return c.json(await outbox.begin(auth.token, auth.bootId, input, { refuseActive: true, acknowledges })); }
        catch (error) { if (!(error instanceof ExecutionActive)) throw error; noteMode(auth.token, auth.bootId, "active"); }
      }
      if (deps.execution) {
        try {
          const attempt = { ...input, ...(reuseContextId ? { reuseContextId } : {}), ...(acknowledges ? { acknowledges } : {}) };
          if (!features.has(BEGIN_LEASE_FEATURE)) return c.json(await deps.execution.begin(auth, attempt));
          const { reply, missed } = await deps.execution.beginWithLease(auth, attempt);
          // A begin that could not carry its lease costs the old path plus a wasted attempt: make that visible.
          if (missed) busy.record("begin_lease", missed.workspaceId, missed.code);
          return c.json("lease" in reply && reply.lease ? { ...reply, lease: leaseReply(c, reply.lease) } : reply);
        } catch (error) {
          if (error instanceof ActorBusy && error.workspaceId) busy.record("begin", error.workspaceId, error.reason);
          if (!(error instanceof ExecutionInactive)) throw error;
          noteMode(auth.token, auth.bootId, "legacy");
        }
      }
      return c.json(await outbox.begin(auth.token, auth.bootId, input, { acknowledges }));
    });
    app.post(`${CLOUD_V2_WORKER_API}/prompts/outcome`, async c => {
      const auth = credentials(c);
      let completed: BotCompletion | undefined;
      const outcome = await body(c, CloudV2PromptOutcomeSchema);
      const result = await outbox.outcome(auth.token, auth.bootId, {
        ...outcome,
        ...(outcome.state === "failed" && c.req.header(BOT_FAILURE_REASON_HEADER) === "auth-required" ? { botFailureReason: "auth-required" } : {}),
        ...(outcome.state === "failed" && c.req.header(MODEL_OVERLOADED_HEADER) === "1" ? { modelOverloaded: true } : {}),
      },
        workerFeatures(c).has(SHARED_TURN_FOLLOW_UPS_FEATURE), bot => { completed = bot; });
      if (completed) await deps.botConversations?.advance(completed);
      return c.json(result);
    });
    app.post(`${CLOUD_V2_WORKER_API}/prompts/stop-ack`, async c => {
      const auth = credentials(c);
      await outbox.ackStop(auth.token, auth.bootId, await body(c, CloudV2PromptStopReplySchema));
      return c.json({ ok: true });
    });
    const workerStop = CloudV2PromptStopSchema.extend({
      expectedSequence: CloudV2PromptCounterSchema.optional(), checkOnly: z.literal(true).optional(),
    }).refine(value => !value.checkOnly || value.expectedSequence !== undefined);
    app.post(`${CLOUD_V2_WORKER_API}/prompts/stop`, async c => {
      const auth = credentials(c);
      return c.json(await outbox.stopWorker(auth.token, auth.bootId, await body(c, workerStop), c.req.header(STOPPED_BY_PERSON_HEADER) === "1"));
    });
  }
  return app;
}
