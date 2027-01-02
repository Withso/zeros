import { activityChannels, signalActivity } from "./api/activity.js";
import { createAutomationRoutes } from "../automations/routes.js";
import { repositoryBehaviorRoutes } from "./repository-behavior.js";
import { z } from "zod";
import { githubRepositoryAccess } from "./github-repository-access.js";
import { otherRepositories, lifecycleCheckouts, workerRepositories, workspaceTokenSource, type WorkerRepositoryConfig } from "./workspace-repositories.js";
import { repositorySetupReports } from "./workspace-repository-setup.js";
import { authorizeWorkspaceMcpServer, keptForSignIn, keptWorkspaceMcpServers, recordWorkspaceMcpDelivery, resolveWorkspaceMcpConfiguration, resolveWorkspaceMcpTurn } from "./workspace-repository-mcp.js";
import type { CloudWorkspaceEnvironment } from "./environment-contract.js";
import { workspaceCheckoutPath } from "./workspace-layout.js";
import { readyCopyRestoreSource } from "./retention-restore-source.js";
import { recordProgramActivity } from "./machine-activity.js";
import { recordAgentProgress } from "./agent-progress.js";
import { startReleasedRuntime } from "./released-runtimes.js";
import { withExecutionLifetimeRetry } from "./execution/lifetime.js";
// Assembles cloud workspace v2 from configuration: one store, Boat, the relay
// (realtime role), the lifecycle loop (worker role), the HTTP routes and the
// model proxy (API role). index.ts only starts and stops what this returns.
import { createPendingSourceResolver } from "./pending-create.js";
import { startPromptReceiptNotifications } from "./prompt-receipts.js";
import { postgresNotificationSubscription } from "../postgres-notifications.js";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { workerSourceConfiguration } from "./worker-source.js";
import { withSystemTx, type Tx } from "../db.js";
import type { WorkerWakes } from "../worker-scheduler.js";
import type { PostgresSecurityEventBroker } from "../security-events.js";
import { startSignInVerdicts } from "../sign-in-verdicts.js";
import { startSessionVerdicts } from "../session-verdicts.js";
import type { Config } from "../config.js";
import { OrganizationLimits } from "../organization-limits.js";
import { HttpError } from "../authz.js";
import { recordWorkerPullRequest } from "./github-worker-pr.js";
import { isGithubAccessRevoked } from "../github-availability.js";
import { BoatApiClient } from "../cloud/boat-client.js";
import { cloudAgentCredentialKeys } from "../agent-credentials/agent-credentials.js";
import type { CloudAgentCredentialMaterial } from "../agent-credentials/agent-credential-envelope.js";
import { createCloudV2AgentLogins, createCloudV2CodexRefresh } from "./agent-logins.js";
import { BoatCloudV2Compute } from "./boat.js";
import { CloudMachineSizes, machineSizeByPlan } from "./machine-sizes.js";
import { CloudV2DeletionReceipts } from "./boat-deletions.js";
import type { CloudV2ControlFrame } from "./contract.js";
import { CLOUD_V2_AUTOMATIC_BASE_BUDGET, CloudV2ComputerBuilder, CloudV2Computers } from "./computer.js";
import { CloudV2SharedBaseResolver, CloudV2SharedBases, CloudV2SharedBaseSweeper } from "./shared-base.js";
import { CloudV2ReadyCopies, CloudV2ReadyCopyBuilder, CloudV2ReadyCopyForks } from "./ready-copies.js";
import { CloudV2ReadyCopySecrets } from "./ready-copy-secrets.js";
import { CloudRepositoryLevels } from "./repository-levels.js";
import { revokeGithubInstallationToken } from "../github-installation-tokens.js";
import { readBotSource } from "./bot-source.js";
import { CloudBotEvents } from "./bot-events.js";
import { CloudAgentHandoverReads } from "./agent-handover-reads.js";
import { CloudAgentHandovers } from "./agent-handovers.js";
import { CloudBotConversations } from "./bot-conversations.js";
import { CloudBots } from "./bots.js";
import { wakeRuntimeFeature } from "./wake-runtime-feature.js";
import { CLOUD_PROMPT_SPEED_FEATURE } from "./prompt-contract.js";
import { botClaude56Ready, readBotAgents } from "./bot-options.js";
import { CloudProjects, prepareProjects } from "./projects.js";
import { organizationCloneToken, organizationSubmoduleRepository } from "./organization-github.js";
import { readSubmoduleLevel } from "./submodules.js";
import { CloudGithubHttp, withGithubReadScope } from "./github-http.js";
import { readOnlyToken, resolveWorkspaceSubmodules, lifecycleSubmoduleToken, withoutReadOnlyToken, workerSubmodules, workspaceRepositoryToken, workspaceSubmoduleSource, type WorkspaceSubmoduleRepositoryInput } from "./workspace-submodules.js";
import { createCloudGithubServices } from "./github-composition.js";
import { CLOUD_V2_READY_CHANNEL, CLOUD_V2_BOOT_CHANNEL, WorkerReadySignals, notifyCloudV2WorkerBoot } from "./worker-ready.js";
import { hydrateCloudRepository, isRepositoryAccessDenied, type CloudSourceProof, type CloudSourceTarget } from "./source-authority.js";
import { createDevGithubChooser } from "./dev-github-chooser.js";
import { executeDevFixturePr } from "./dev-github-pr.js";
import { assertCloudGithubPrContext } from "./github-pr-service.js";
import { HISTORY_OPS, readCloudV2History, type HistoryStore } from "./history.js";
import { CLOUD_V2_HOME, CLOUD_V2_LIFECYCLE_CHANNEL, CloudV2Lifecycle, cloudV2CheckpointRetryDueTerm, cloudV2HealDueTerm, cloudV2LeasesDueTerm, cloudV2LifecycleDue,
  cloudV2MaintenanceWakeDueTerm, cloudV2ProviderStopDueTerm, type CloudV2TimingRecord } from "./lifecycle.js";
import { CloudV2SweepProbe } from "./sweep-probe.js";
import { cloudV2CheckpointStorage, openCheckpointKey, sealCheckpointKey } from "./checkpoint.js";
import { runtimeStorageClient } from "./runtime-source.js";
import { installedRuntime } from "./installed-runtime.js";
import { activeRuntimeQualification, readInstalledRuntimeCapabilities, readRuntimeCapabilities } from "./runtime-capabilities.js";
import { executionCreationRuntime } from "./execution/creation.js";
import { CLOUD_V2_PROXY_PREFIX, type CloudV2ProxyDeps } from "./proxy.js";
import { proxyTokenVerifier, startAuthorityRevisionCache } from "./authority-revision-cache.js";
import { appAccessReader, startAppAccessCache } from "./app-access-cache.js";
import { CloudV2Relay } from "./relay.js";
import { accountStreamSubscription } from "./account-stream.js";
import { accountStreamSecurityTopic, createAccountStream } from "./account-stream-runtime.js";
import { DeployDrain } from "./deploy-drain.js";
import { CloudLiveRecovery } from "./live-recovery.js";
import { silentWorkerProbe } from "./silent-worker-probe.js";
import { CloudRecovery } from "./recovery.js";
import { CloudRecoveryStore, RECOVERY_CHANNEL } from "./recovery-store.js";
import { recoveryWorkerReady } from "./recovery-ready.js";
import { LiveRecoverySignals } from "./live-recovery-signals.js";
import { LiveRecoveryStore } from "./live-recovery-store.js";
import { cloudV2Runtime } from "./runtime.js";
import type { CloudV2RouteDeps } from "./routes.js";
import { CloudStartRecords, START_CHANNEL } from "./start-records.js";
import { CloudV2StartQueue } from "./start-queue.js";
import { DevChatWriteProbe } from "./dev-chat-write-probe.js";
import { CLOUD_V2_LIFECYCLE_NEXT_DUE_MS, CloudV2Store, cloudV2SandboxUnclaimed, cloudV2WorkspaceFromRow, setCloudV2RetentionDocuments, setCloudV2SleepRuleDocuments, type CloudV2LifecycleWorkspace, type CloudV2WorkerSession, type CloudV2Workspace } from "./store.js";
import { CloudV2WorkerSigner } from "./worker-auth.js";
import { openPortToken, sealPortToken } from "./worker-port-token.js";
import { workerReroute, workerRouteQuestion } from "./worker-reroute.js";
import { SmallBackupStops } from "./small-backup/stop-store.js";
import { smallBackupRequests, signedObjects } from "./small-backup/requests.js";
import { BACKUP_WAKE_CHANNEL, StopBackups } from "./small-backup/stop.js";
import { SmallBackupWakes, WakeRestores } from "./small-backup/wake.js";
import type { CloudV2WorkerRouteDeps } from "./worker-routes.js";
import { cloudV2PreviewResourceScope, cloudV2ResourceOwner, cloudV2SandboxName } from "./resource-names.js";
import { CloudV2PromptSignals } from "./prompt-signals.js";
import { createMcpServices } from "../mcp/composition.js";
import { CLOUD_ENVIRONMENT_RELOAD_CHANNEL, CloudEnvironments } from "./environment-store.js";
import { RuntimeCanaryAuthority } from "./runtime-canary.js";
import { readRuntimeCanary, workspaceRuntimeResolver } from "./runtime-canary-store.js";
import { RuntimeHandoffStore } from "./runtime-handoff-store.js";
import { buildDrainActive } from "./runtime-build-drain.js";
import { RuntimeAdoption } from "./runtime-adoption.js";
import { CloudApiCredentials } from "./api/credentials.js";
import { CloudWorkspaceApiTokens } from "./api/workspace-tokens.js";
import { CloudApiService } from "./api/service.js";
import { CloudLocalDevices } from "./local-commands/devices.js";
import { CloudMachinePasses } from "./local-commands/machine-passes.js";
import { CloudDeviceMachines } from "./local-commands/machines.js";
import { CloudDevicePairings } from "./local-commands/pairings.js";
import { CloudLocalCommandSignals } from "./local-commands/signals.js";
import { PROCESS_LEASE_HOLDERS, ProcessLease } from "./process-lease.js";
import { CloudTeamSharing } from "./team-sharing/store.js";
import { CloudLocalCommands } from "./local-commands/requests.js";
import { CloudWorkspaceCommands } from "./local-commands/workspace-commands.js";
import { workspaceCommandWaits } from "./local-commands/workspace-targets.js";
import { startLocalCommandMaintenance } from "./local-commands/maintenance.js";
import { CloudNotifyUser } from "./notify-user/store.js";
import { CloudWorkspaceSync } from "./workspace-sync/store.js";
import { CloudWorkspaceGithubReadTokens } from "./workspace-sync/github-read-token.js";
import { CLOUD_V2_LIVE_ACCESS, requireWorkspaceCreator } from "./workspace-access.js";
import { AgentHandoverDelivery } from "../remote-hosts/handover-delivery.js";
import { AgentHandovers, handoverUpkeep, handsOver } from "../remote-hosts/handovers.js";
import { HandoverResults } from "../remote-hosts/handover-results.js";
import { RemoteMachineSignals } from "../remote-hosts/machine-signals.js";

import { executionWorkerRequired } from "./execution/errors.js";
import { CloudExecutionContexts, type CachedTokenContext } from "./execution/store.js";
import { ExecutionAuthorizationCache, authorizationHint } from "./execution/authorization-cache.js";
import { ProviderStopCheck } from "./provider-stop.js";
import type { WorkerRoute } from "./worker-connection.js";
import { lifecycleExecution } from "./execution/lifecycle.js";
import { claimExecutionRestore } from "./execution/restore.js";
import { CloudExecutionActivations, executionActivationRuntime } from "./execution/activation.js";
import { CloudExecutionAuthority } from "./execution/authority.js";
import { AuthorityBarrier } from "./execution/authority-barrier.js";
import { AuthorityPull } from "./execution/authority-pull.js";
import { CloudExecutionLogins } from "./execution/logins.js";
import { readCloudAgentOptions } from "./agent-options.js";
import { startWorkerSessionCache } from "./worker-session-cache.js";
import { activityLoginRefresh } from "./activity-logins.js";
import { CloudFileLinks } from "./file-links/store.js";
import { CloudFileLinkPasses, startFileLinkRunner } from "./file-links/passes.js";
import { fileLinkDialer } from "./file-links/worker-session.js";

const PROXY_TOKEN_TTL_MS = 24 * 60 * 60_000;

type ConfigFrame = Extract<CloudV2ControlFrame, { t: "config" }>;
type Login = CloudAgentCredentialMaterial | null | undefined;

/** As in Conductor: Claude and Cursor run with the organization's own
 * credential on the VM; Codex reaches the model through our proxy, because a
 * ChatGPT login's refresh token must stay with us. */
export async function cloudV2AgentConfig(logins: { codex?: Login; claude?: Login; cursor?: Login }, proxyBase: string,
  proxy: () => Promise<{ token: string; expiresAt: number }>): Promise<ConfigFrame["agents"]> {
  const agents: ConfigFrame["agents"] = {};
  if (logins.codex?.kind === "codex-chatgpt" || logins.codex?.kind === "codex-api-key") agents.codex = { baseUrl: `${proxyBase}/openai`, ...(await proxy()) };
  if (logins.claude?.kind === "claude-setup-token") agents.claude = { oauthToken: logins.claude.accessToken };
  else if (logins.claude?.kind === "claude-api-key") agents.claude = { apiKey: logins.claude.apiKey };
  if (logins.cursor?.kind === "cursor-api-key") agents.cursor = { apiKey: logins.cursor.apiKey };
  return agents;
}

/** Bridge history reads answered from the mirror while the VM is stopped. */
export async function answerCloudV2Offline(store: HistoryStore,
  workspace: CloudV2Workspace, frame: unknown): Promise<unknown | null> {
  const request = frame as { type?: unknown; id?: unknown; op?: unknown; params?: Record<string, unknown> } | null;
  if (request?.type !== "WORKSPACE_REQUEST" || typeof request.id !== "string" || typeof request.op !== "string") return null;
  const reply = { id: randomUUID(), source: "engine", timestamp: Date.now(), requestId: request.id, op: request.op };
  // A reader bounding its replies is told to read the mirror over HTTP instead of receiving one it cannot take:
  // the mirror has no parts, and a later part of a worker read cannot be served without the worker.
  const tooLarge = { ...reply, type: "WORKSPACE_ERROR", code: "history_too_large", message: "Read this transcript over HTTP." };
  if (request.op === "messages.windowPart" || request.op === "messages.rowPart") return tooLarge;
  if (!HISTORY_OPS.some(op => op === request.op)) return null;
  try {
    // A bounded reader takes any window over HTTP, where the mirror's rows are labeled as the mirror's.
    if (typeof request.params?.maxBytes === "number" && (request.op === "messages.window" || request.op === "messages.windowOlder")) return tooLarge;
    const result = await readCloudV2History(store, workspace.id, { op: request.op, params: request.params ?? {} });
    return { ...reply, type: "WORKSPACE_RESPONSE", result };
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    return { ...reply, type: "WORKSPACE_ERROR", code: error.code, message: error.message };
  }
}

/** The desktop copy of Zeros paired with this deployment, which a worker's
 * ZEROS_WORKSPACE_URL opens. */
export function workerLinkScheme(channel: Config["deploymentChannel"]): "zeros" | "zeros-alpha" | "zeros-dev" {
  return channel === "production" ? "zeros" : channel === "alpha" ? "zeros-alpha" : "zeros-dev";
}

/** How long a new replica waits before returning creates early. */
export const CLOUD_V2_ASYNC_CREATE_DELAY_MS = 10 * 60_000;

/** The device events route's own dependencies, for the account stream's device topic (CLOUD_V2_DEVICE_TOPIC): the topic
 * opens, holds and closes a stream exactly as the route does. It serves only lease-held streams (device-topic.ts), so it
 * is offered only with CLOUD_V2_DEVICE_PRESENCE_LEASE. */
export function deviceTopicRoutes<Routes>(v2: { accountStreamTopics?: boolean | undefined; deviceTopic?: boolean | undefined },
  presenceLease: unknown, routes: Routes): Routes | undefined {
  return v2.accountStreamTopics && v2.deviceTopic && presenceLease ? routes : undefined;
}

/** RunLocalCommand reaches an agent only with message delivery, so paired computers are its targets only then. */
export const machineTargets = (v2: { deviceCommands?: boolean | undefined; promptOutbox?: boolean | undefined }, pairings: unknown): boolean =>
  !!pairings && v2.deviceCommands === true && v2.promptOutbox === true;

export function createCloudV2(config: Config, pool: pg.Pool, roles: { relay: boolean; lifecycle: boolean }, securityEvents?: PostgresSecurityEventBroker, listenerPool: pg.Pool = pool, lockPool: pg.Pool = pool, leasePool: pg.Pool = pool) {
  const v2 = config.cloudV2;
  if (!v2) return null;
  // Only advertise dates and Keep when age-based removal is active.
  setCloudV2RetentionDocuments(v2.ageRemoval === true);
  setCloudV2SleepRuleDocuments(v2.sleepRules === true);
  const owner = cloudV2ResourceOwner(config.development);
  const preview = typeof owner === "object" ? owner : undefined;
  const verifiedPreview = preview && config.deploymentChannel === "development" && v2.boat.preview?.id === preview.id ? preview : undefined;
  const previewBotHomes = !!verifiedPreview && v2.botsEnabled === true && !v2.readyCopies && v2.sharedBaseOverride?.kind === "off";
  const previewScope = preview ? cloudV2PreviewResourceScope(preview) : undefined;
  const keys = cloudAgentCredentialKeys(config.cloudAgentCredentials ?? null);
  if (!keys) throw new Error("Cloud v2 requires the credential encryption keyring");
  const devChatWrites = preview && { lease: preview.lease, probe: new DevChatWriteProbe(pool, preview) };
  const starts = new CloudStartRecords(pool);
  const organizationLimits = new OrganizationLimits(pool, console);
  const store = new CloudV2Store(pool, keys, devChatWrites?.probe, organizationLimits, v2.agentProgress, previewBotHomes, v2.programActivity);
  const recoveryStore = new CloudRecoveryStore(pool);
  const runtime = cloudV2Runtime(v2.runtime.sha256, v2.runtime.store, previewScope);
  const installed = v2.installedRuntimes && !preview && (config.deploymentChannel === "alpha" || config.deploymentChannel === "production")
    ? installedRuntime(pool, v2.runtime, async pin =>
        (await readInstalledRuntimeCapabilities(pin, v2.runtime.store, undefined, AbortSignal.timeout(3000)))?.features)
    : undefined;
  const activeCreateRuntime = activeRuntimeQualification(config.deploymentChannel, v2.runtime, preview);
  const runtimeCanary = config.deploymentChannel === "alpha" && v2.runtimeCanary ? new RuntimeCanaryAuthority(v2.runtimeCanary) : undefined;
  const defaultRuntimeForWorkspace = workspaceRuntimeResolver(pool, runtime, runtimeCanary?.policy);
  const runtimeForWorkspace = async (workspace: CloudV2Workspace & { executionTransitionId?: string; recoveryAttemptId?: string; executionMode?: CloudV2WorkerSession["executionMode"] }) => {
    if (workspace.recoveryAttemptId) {
      const sha256 = await recoveryStore.runtime(workspace.id);
      if (!sha256) throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
      return { sha256, url: () => runtime.url(sha256) };
    }
    const activation = workspace.executionTransitionId ? await executionActivationRuntime(pool, workspace.id, runtime) : null;
    if (activation) return activation;
    const selected = await defaultRuntimeForWorkspace(workspace);
    if (workspace.executionMode && workspace.executionMode !== "active") return selected;
    return await executionCreationRuntime(pool, workspace.id, selected, activeCreateRuntime) ?? selected;
  };
  const largeMachines = !preview && v2.largeMachines;
  const deletions = preview ? undefined : new CloudV2DeletionReceipts(pool);
  const checkPrivateBases = !preview && v2.readyCopies ? (name?: string): Promise<void> =>
    computers.checkPrivateBases(compute, { channel: config.deploymentChannel, owner,
      warn: line => console.warn(line), info: line => console.info(line) }, name) : undefined;
  const startQueue = new CloudV2StartQueue();
  const compute = new BoatCloudV2Compute(new BoatApiClient({
    ...v2.boat, timeoutMs: 120_000,
  }), undefined, undefined, { channel: config.deploymentChannel, ...(previewScope ? { previewScope } : {}), cleanMachines: v2.cleanMachines ?? false,
    ...(checkPrivateBases ? { snapshotRefused: checkPrivateBases } : {}),
    freeStartsOnly: v2.freeStartsOnly === true, peopleWait: () => startQueue.waiting(),
    ...(largeMachines ? { largeMachines: largeMachines === "plan" ? machineSizeByPlan(pool) : largeMachines } : {}),
    ...(deletions ? { recordDeletion: (op, machine) => deletions.record(op, machine) } : {}),
    unclaimed: id => cloudV2SandboxUnclaimed(pool, id) });
  // Preview storage is scoped to v1 checkpoints. It cannot grant this separate namespace.
  const backups = v2.smallBackup === true && !preview && !("credentialProvider" in v2.runtime.store)
    ? { store: new SmallBackupStops(pool), objects: signedObjects(v2.runtime.store) } : undefined;
  const savesSmall = async (pin: string, signal?: AbortSignal) => (await readInstalledRuntimeCapabilities(pin, v2.runtime.store, undefined, signal))
    ?.features.includes("small-backup-v2") === true;
  const stopBackups = roles.lifecycle && backups ? new StopBackups(backups.store, compute.exec.bind(compute), v2.apiUrl,
    savesSmall, line => console.info(line)) : undefined;
  const wakeRestores = roles.lifecycle && backups ? new WakeRestores(new SmallBackupWakes(pool), backups.objects, keys, compute.execLong.bind(compute),
    savesSmall, line => console.info(line)) : undefined;
  const machineSizes = roles.lifecycle && largeMachines ? new CloudMachineSizes(pool, compute, largeMachines) : undefined;
  const apiCredentials = new CloudApiCredentials(pool), apiTokens = new CloudWorkspaceApiTokens(pool, keys);
  const localDevices = new CloudLocalDevices(pool), localCommandSignals = new CloudLocalCommandSignals(listenerPool, { signIn: v2.deviceEventsPush === true,
    securityScopes: config.securityEventScopedWakes === true,
    // Device pushes and event-scheduled maintenance both trust silence on this session.
    ...(v2.deviceEventsPush || config.workerEventScheduling ? { deliveryProof: { pool } } : {}) });
  const localCommands = new CloudLocalCommands(pool,keys,localDevices);
  // One lease per process, whichever flags use it.
  const processLease = v2.devicePresenceLease || v2.relayClientLease ? new ProcessLease(leasePool, PROCESS_LEASE_HOLDERS, { logger: console }) : undefined;
  const presenceLease = v2.devicePresenceLease ? processLease : undefined;
  const deployDrain = v2.deployDrain ? new DeployDrain({ log: line => console.log(line) }) : undefined;
  const notifications = new CloudNotifyUser(pool,localDevices);
  // Paired machines, commands on them and file links belong to connected computers: in Alpha they are on only with those.
  const handovers = v2.agentHandovers === true && !!config.remoteMachines;
  const connected = !!config.previewWorkOS || config.deploymentChannel === "alpha" && !!config.remoteMachines;
  const devicePairings = connected && v2.devicePairing ? new CloudDevicePairings(pool, localDevices) : undefined;
  // Commands to a paired machine need its pairing routes too.
  localCommands.machineTargets = machineTargets(v2, devicePairings);
  localCommands.workspaceTargets = localCommands.machineTargets && v2.workspaceCommands === true;
  const workspaceCommands = localCommands.workspaceTargets ? new CloudWorkspaceCommands(localCommands, (tx, id, user) => store.wakeForCommand(tx, id, user)) : undefined;
  const deviceMachines = devicePairings ? new CloudDeviceMachines(pool) : undefined;
  // Off, nothing below is built, so no route answers and no runner queries.
  const fileLinks = connected && v2.fileLinks ? new CloudFileLinks(pool) : undefined;
  const apiConfiguration = async (workspaceId: string) => {
    const token = await apiTokens.token(workspaceId);
    return token ? { url: `${v2.apiUrl}/api/v0`, token } : undefined;
  };
  const signer = new CloudV2WorkerSigner(v2.workerSigningKey, v2.workerSigningKeyPrevious);
  const logins = createCloudV2AgentLogins(pool, keys);
  const github = createCloudGithubServices(pool, config.github, keys, store, fetch, config);
  const devGithub = createDevGithubChooser(config, github.connections.store);
  const isDevFixture = (workspace: CloudV2Workspace) => !!devGithub?.isFixtureRepository(workspace.repository) && devGithub.ownsBranch(workspace.branch);
  const fixtureRun = async (workspace: CloudV2Workspace) => {
    requireWorkspaceCreator(workspace);
    const target = await github.identities.primary(workspace);
    return devGithub!.run({ organizationId: workspace.organizationId, userId: workspace.creatorUserId },
      { ...target, branch: workspace.branch, baseBranch: workspace.baseBranch });
  };
  const devFixturePr = async (id: string, userId: string, body: unknown) => {
    if (!devGithub) return;
    const row = await withSystemTx(pool, async tx => (await tx.query<{ repository: string; branch: string }>(
      "SELECT repository,branch FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0]);
    if (!row || !devGithub.isFixtureRepository(row.repository) || !devGithub.ownsBranch(row.branch)) return;
    const workspace = await store.get(id, userId);
    const run = await fixtureRun(workspace);
    const context = await github.metadata.context(id, userId);
    const current = async () => {
      const live = await store.get(id, userId);
      const receipt = await fixtureRun(live);
      if (receipt.capability !== run.capability) throw new HttpError(409, "github_authorization_changed", "The Dev fixture connection changed.");
      assertCloudGithubPrContext(context, await github.metadata.context(id, userId));
    };
    return executeDevFixturePr(devGithub, run, context, body, current,
      (result, generation) => github.metadata.recordPr(context, result, generation));
  };
  const environments = new CloudEnvironments(pool, keys, github.connections.authorizeRepositoryConfiguration.bind(github.connections));
  const botAssignment = async (workspace: CloudV2Workspace) => {
    if (!routes.bots?.conversations) throw new HttpError(409, "bot_delivery_unavailable", "Bot delivery is unavailable.");
    return routes.bots.conversations.assignment(workspace);
  };
  const githubToken = async (workspace: CloudV2Workspace, purpose: "git" | "gh" = "git", failedTokenSha256?: string, repository?: string, holdMs?: number) => {
    if (isDevFixture(workspace)) throw new HttpError(403, "github_access_denied", "This Dev fixture uses the assigned broker.");
    if (workspace.botParent) {
      const bot = await botAssignment(workspace);
      const target = bot.repositories.find(r => r.repository === (repository ?? workspace.repository).toLowerCase());
      if (purpose !== "git" || !target) throw new HttpError(403, "github_access_denied", "This operation is unavailable.");
      // Only an installation token restricted to reading this one checkout may enter the parent VM.
      return github.token({ organizationId: bot.organizationId, userId: bot.ownerUserId },
        { repository: target.repository, repositoryId: target.repositoryId }, "read", "sync", async () => { await botAssignment(workspace); });
    }
    if (!repository || repository.toLowerCase() === workspace.repository.toLowerCase())
      return github.workspaceToken(workspace, "user", purpose, failedTokenSha256, ...(holdMs ? [holdMs] : []));
    // Another repository of a workspace of several, checked as its creator, or a submodule it fetches (read-only).
    return workspaceRepositoryToken(pool, github.token, workspace, repository, purpose, () => authorizeSource(workspace), failedTokenSha256, holdMs);
  };
  const githubWorkerToken: NonNullable<CloudV2WorkerRouteDeps["githubWorkerToken"]> = (session, purpose, holdMs) => {
    let first: CloudV2WorkerSession | undefined;
    return github.workerToken(async tx => {
      const workspace = await session(tx);
      first ??= workspace ?? undefined;
      return workspace?.creatorUserId && !workspace.botParent && !isDevFixture(workspace) ? { workspaceId: workspace.id, userId: workspace.creatorUserId } : null;
    }, purpose, holdMs, async () => {
      // The route's own source step before githubToken, with the session's revisions as the proof; a stopping workspace
      // has none and is served there.
      if (!first || first.state === "stopping") return false;
      await continueSource(first, first);
      return true;
    });
  };
  const proxyBase = `${v2.apiUrl}${CLOUD_V2_PROXY_PREFIX}`;
  // The builder and project copies share one resolver, cached for a minute.
  const weeklyRefresh = !preview && v2.weeklyBaseRefresh === true;
  const sharedBaseScope = { channel: config.deploymentChannel, owner, weeklyRefresh };
  const sharedBases = new CloudV2SharedBases(pool);
  const sharedBase = new CloudV2SharedBaseResolver(sharedBases, { ...sharedBaseScope, runtimeSha256: runtime.sha256, override: v2.sharedBaseOverride ?? null });
  // Whether Boat has a shared base, asked at most once a minute per name (a base made from it costs no machine).
  const sharedBaseSeen = new Map<string, { at: number; present: boolean }>();
  const sharedBaseAvailable = async (name?: string) => {
    if (!name || !compute.snapshotExists) return false;
    const seen = sharedBaseSeen.get(name);
    if (seen && Date.now() - seen.at < 60_000) return seen.present;
    const present = await compute.snapshotExists(name).catch(() => false);
    sharedBaseSeen.set(name, { at: Date.now(), present });
    return present;
  };
  const computers = new CloudV2Computers(pool, lockPool, github.resolveRepository, github.resolveRecentRepository,
    { readyCopies: v2.readyCopies === true, previewBotHomes, sharedBase, weeklyRefresh,
      repairMissingBases: !!checkPrivateBases && v2.repairMissingBases === true,
      ...(v2.readyCopies === true ? { sharedBaseAvailable, runtimeSha256: runtime.sha256 } : {}),
      ...(v2.automaticBasePerHour || v2.automaticBasePerDay ? { automaticBaseBudget: { perHour: v2.automaticBasePerHour ?? CLOUD_V2_AUTOMATIC_BASE_BUDGET.perHour,
        perDay: v2.automaticBasePerDay ?? CLOUD_V2_AUTOMATIC_BASE_BUDGET.perDay } } : {}) });
  const readyCopies = v2.readyCopies === true ? new CloudV2ReadyCopies(pool) : null;
  const readyCopySecrets = readyCopies ? new CloudV2ReadyCopySecrets(pool, keys) : null;
  // Projects and GitHub at two levels ride the same setting.
  const repositoryLevels = readyCopies ? new CloudRepositoryLevels(pool) : null;
  const projects = readyCopies ? new CloudProjects(pool) : null;
  const memberGithub = (organizationId: string, userId: string) => github.connections.access({ organizationId, userId });
  const resolveMemberRepository = async (organizationId: string, userId: string, repository: string) => {
    const identity = await (await memberGithub(organizationId, userId)).api.repository({ repository });
    return { repository: identity.repository.toLowerCase(), repositoryId: identity.repositoryId, defaultBranch: identity.defaultBranch, private: identity.private };
  };
  const InstallationsPage = z.object({ installations: z.array(z.object({ id: z.number().int().positive(), app_id: z.number().int(),
    account: z.object({ login: z.string().max(100), type: z.string().max(40).optional() }), suspended_at: z.string().nullable().optional() }).passthrough()).max(100) }).passthrough();
  const InstallationRepositoriesPage = z.object({ repositories: z.array(z.object({ id: z.number().int().positive(), full_name: z.string().max(201),
    default_branch: z.string().max(512), private: z.boolean(),
    permissions: z.object({ admin: z.boolean(), maintain: z.boolean(), push: z.boolean(), pull: z.boolean() }).partial().optional() }).passthrough()).max(100) }).passthrough();
  const projectRoutes = repositoryLevels && projects ? {
    levels: repositoryLevels,
    projects,
    // The same named check a project create runs, so Create can show which repository is out of reach.
    warm: (organizationId: string, userId: string, targets: readonly CloudSourceTarget[]) =>
      github.source.targets(organizationId, userId, targets, true, { nameDenied: true, parallel: true }),
    resolveMemberRepository,
    visibleInstallation: async (organizationId: string, userId: string, installationId: number) => {
      const http = (await memberGithub(organizationId, userId)).api.http;
      for (let page = 1; page <= 10; page++) {
        const rows = (await http.json(`/user/installations?per_page=100&page=${page}`, InstallationsPage)).installations;
        const found = rows.find(row => row.id === installationId && row.app_id === config.github?.appId);
        if (found) return { accountLogin: found.account.login, suspended: !!found.suspended_at };
        if (rows.length < 100) break;
      }
      throw new HttpError(404, "github_installation_not_visible", "Your GitHub sign-in can't see this installation of the Zeros App.");
    },
    visibleInstallations: async (organizationId: string, userId: string) => {
      const http = (await memberGithub(organizationId, userId)).api.http, found: { installationId: number; accountLogin: string; accountType?: "User" | "Organization"; suspended: boolean }[] = [];
      for (let page = 1; page <= 10; page++) {
        const rows = (await http.json(`/user/installations?per_page=100&page=${page}`, InstallationsPage)).installations;
        for (const row of rows) if (row.app_id === config.github?.appId) found.push({ installationId: row.id, accountLogin: row.account.login,
          ...(row.account.type === "User" || row.account.type === "Organization" ? { accountType: row.account.type } : {}), suspended: !!row.suspended_at });
        if (rows.length < 100) break;
      }
      return found;
    },
    installationRepositories: async (organizationId: string, userId: string, installationId: number, page: number) => {
      const http = (await memberGithub(organizationId, userId)).api.http;
      const rows = (await http.json(`/user/installations/${installationId}/repositories?per_page=100&page=${page}`, InstallationRepositoriesPage)).repositories;
      return { repositories: rows.map(row => ({ id: String(row.id), repository: row.full_name, defaultBranch: row.default_branch, private: row.private,
        access: githubRepositoryAccess(row.permissions) })),
        nextPage: rows.length === 100 && page < 100 ? page + 1 : null };
    },
    ...(readyCopies && readyCopySecrets ? { readyCopies: { copies: readyCopies, secrets: readyCopySecrets,
      changed: async (organizationId: string, projectId: string, change: Parameters<CloudV2ReadyCopyBuilder["reconcile"]>[2]) => {
        // A project's copy needs a base: made sure of first, so it never waits on a button.
        await computers.ensureBase(organizationId).catch(() => undefined);
        await readyCopyBuilder?.reconcile(organizationId, projectId, change);
      },
      base: (organizationId: string) => computers.baseState(organizationId),
      buildNow: async (organizationId: string, projectId: string, userId: string) => {
        if (!readyCopyBuilder) throw new HttpError(503, "ready_copies_unavailable", "Ready copies are not built on this server.");
        return readyCopyBuilder.buildNow(organizationId, projectId, userId);
      },
      retryNow: async (organizationId: string, projectId: string, userId: string) => readyCopyBuilder?.retryNow(organizationId, projectId, userId),
    } } : {}),
  } : null;
  const source = github.source;
  // A create's submodules: read with the creator's own GitHub, each repository's access checked as theirs.
  const projectSubmodules = (organizationId: string, userId: string, projectId: string, repositories: readonly WorkspaceSubmoduleRepositoryInput[]) =>
    withGithubReadScope(async () => {
      const copy = await readyCopies!.forkable(organizationId, projectId, new Date());
      let access: ReturnType<typeof memberGithub> | undefined;
      const member = async () => (await (access ??= memberGithub(organizationId, userId))).api.http;
      const rows = await Promise.all(repositories.map(entry => {
        const built = copy?.result?.[entry.position];
        return resolveWorkspaceSubmodules({ ...entry, copy: built && built.repositoryId === entry.repositoryId
          ? { commit: built.commit, submodules: built.submodules ?? [] } : null }, {
          level: async (repository, commit) => readyCopies!.submoduleLevel(organizationId, repository, commit,
            async () => readSubmoduleLevel(await member(), repository, commit)),
          // The same read says whether GitHub reports it public: then it needs no access of the creator's own.
          resolve: async repository => {
            const { api } = await memberGithub(organizationId, userId);
            try {
              const identity = await api.repository({ repository });
              return { repositoryId: identity.repositoryId, public: identity.private === false };
            } catch (error) { if (isRepositoryAccessDenied(error)) return null; throw error; }
          },
          readable: target => source.targets(organizationId, userId, [target], false, { parallel: true }),
          // By id with the creator's own GitHub, on every create: a repository that turned private is private.
          visibility: async target => {
            const identity = await (await (access ??= memberGithub(organizationId, userId))).api.repository(target);
            return identity.private === false && identity.repositoryId === target.repositoryId ? "public" : "private";
          },
        });
      }));
      const method = rows.some(entry => entry.some(row => row.status === "fetch"))
        ? await (access ??= memberGithub(organizationId, userId)).then(grant => grant.material.method, () => null) : null;
      return withoutReadOnlyToken(rows.flat(), method === "pat");
    });
  const authorizeRepository = async (org: string, user: string, repository: string) => {
    await source.repository(org, user, repository);
  };
  const authorizeRepositories = async (org: string, user: string, repositories: readonly string[]) => {
    await source.repositories(org, user, repositories);
  };
  const authorizeSourceTargets = async (org: string, user: string, targets: readonly CloudSourceTarget[], options?: { renew?: boolean }) => {
    await source.targets(org, user, targets, options?.renew);
  };
  const authorizeBuildRepository = async (org: string, user: string, buildId: string, repository: string, options?: { fresh?: boolean; renew?: boolean }) => {
    const target = await computers.resolveBuildRepository(org, user, buildId, repository, options?.fresh ? { fresh: true } : undefined);
    await authorizeSourceTargets(org, user, [target], options?.renew ? { renew: true } : undefined);
    return target;
  };
  const authorizeSource: typeof github.authorizeSource = async (workspace, options) => {
    if (workspace.botParent?.projectless) { await botAssignment(workspace); return; }
    if (isDevFixture(workspace)) { await fixtureRun(workspace); return; }
    return github.authorizeSource(workspace, options);
  };
  const runtimeHandoffs = new RuntimeHandoffStore(pool, v2.relayClientLease && processLease ? { lease: processLease } : {});
  const runtimeUpdates = new RuntimeAdoption({ handoffs: runtimeHandoffs, store, compute, runtimeForWorkspace,
    drainActive: () => buildDrainActive(pool), logger: console, liveUpdates: v2.runtimeLiveUpdates !== false });
  const continueSource: typeof github.continueSource = async (workspace, proof) => {
    if (workspace.botParent?.projectless) {
      await botAssignment(workspace);
      return { recheckAt: Date.now() + 60_000 };
    }
    if (isDevFixture(workspace)) {
      const run = await fixtureRun(workspace);
      return { recheckAt: Math.min(run.expiresAt, Date.now() + 60_000) };
    }
    return github.continueSource(workspace, proof);
  };
  const workspaceSync = new CloudWorkspaceSync(pool, localDevices, store, keys, signer, continueSource);
  workspaceSync.terminals = v2.directTerminals === true;
  workspaceSync.design = v2.directDesign === true;
  workspaceSync.reads = v2.directReads === true;
  workspaceSync.grantLife = v2.directGrantLife === true;
  workspaceSync.repositories = v2.syncRepositories === true;
  const workspaceGithubReadTokens = new CloudWorkspaceGithubReadTokens(pool, localDevices, github.token,
    config.github?.accountConnection === true);
  workspaceGithubReadTokens.repositories = v2.syncRepositories === true;
  const mcp = createMcpServices(pool, config, github.connections.authorizeRepositoryConfiguration.bind(github.connections));
  const storedGitIdentity = (tx: Tx, scope: { organizationId: string; userId: string }) => github.connections.store.gitAuthor(scope, tx, verifiedPreview);
  const execution: CloudExecutionContexts = new CloudExecutionContexts(pool, {
    authority: new CloudExecutionAuthority(pool, source, github.connections.store, v2.agentProgress), logins: new CloudExecutionLogins(pool, keys), keys,
    apiUrl: `${v2.apiUrl}/api/v0`, proxyBase, agentConfig: cloudV2AgentConfig,
    ...(handovers ? { handsOver } : {}),
    githubToken: async (context, check, purpose, failed, repository) => {
      const target = await withSystemTx(pool, async tx => {
        await check(tx);
        // The workspace's first repository, or the one named, which must be one of its own.
        const row = await workspaceTokenSource(tx, context.workspace_id, repository ?? null);
        if (row) return { ...row, submodule: false };
        // Or a submodule it fetches, read-only and for Git alone.
        const submodule = repository && purpose === "git" ? await workspaceSubmoduleSource(tx, context.workspace_id, repository) : null;
        if (!submodule) throw new HttpError(409, "actor_changed", "Execution source changed");
        return { ...submodule, submodule: true };
      });
      await check();
      const scope = { organizationId: context.org_id, userId: context.user_id! }, { submodule, ...repositoryTarget } = target;
      return submodule ? readOnlyToken(await github.token(scope, repositoryTarget, "read", "sync", () => check(), failed))
        : github.token(scope, repositoryTarget, "user", purpose, () => check(), failed);
    },
    ...(mcp ? { mcpAuthorization: async (context, check, id, force, startedWith, account) => {
      const { workspace } = await execution.workspace(context.workspace_id, context.user_id!);
      const target = await github.identities.primary(workspace); await check();
      const result = await authorizeWorkspaceMcpServer(mcp, workspace, context.user_id!, target, id, force, startedWith,
        account !== undefined ? { account } : {});
      await check(); return result;
    } } satisfies Pick<import("./execution/store.js").ExecutionDeps, "mcpAuthorization"> : {}),
    // The same save, and the same authority check, as the organization route's Always allow.
    ...(mcp ? { mcpAlwaysAllow: async (context, id, input) => {
      return mcp.store.allowTool(context.org_id, context.user_id!, id, input);
    } } satisfies Pick<import("./execution/store.js").ExecutionDeps, "mcpAlwaysAllow"> : {}),
    material: (context, check, transaction) => {
      const read = async (tx: Tx) => {
        const row = (await tx.query<Parameters<typeof cloudV2WorkspaceFromRow>[0]>(
          "SELECT * FROM cloud_v2_workspaces WHERE id=$1", [context.workspace_id])).rows[0];
        if (!row) throw new HttpError(409, "actor_changed", "Execution workspace changed");
        const workspace = cloudV2WorkspaceFromRow(row);
        const gitIdentity = await storedGitIdentity(tx, { organizationId: context.org_id, userId: context.user_id! });
        const environment = context.kind === "client" ? undefined : await environments.resolveExecution(workspace, context.user_id!, context.id, tx);
        // A workspace of several repositories: each repository's servers, together, with the account each signs in with.
        const mcpTurn = context.kind === "turn" && mcp ? await resolveWorkspaceMcpTurn(mcp.store, tx, workspace, context.user_id!,
          await github.identities.primary(workspace, tx), line => console.warn(line)) : undefined;
        await check(tx);
        return { ...(environment ? { environment } : {}), ...(mcpTurn ? { mcpServers: mcpTurn.servers, mcpAccounts: mcpTurn.accounts } : {}), gitIdentity };
      };
      return transaction ? read(transaction) : withSystemTx(pool, read);
    },
  });
  store.prompts.execution = execution;
  store.api.execution = execution;
  apiCredentials.execution = execution;
  localCommands.execution = execution;
  notifications.execution = execution;
  localDevices.execution = execution;
  workspaceSync.execution = execution;
  const timing = (record: CloudV2TimingRecord) => console.log(`[cloud-v2] timing ${JSON.stringify(record)}`);
  const readySignals = new WorkerReadySignals();

  /** Several repositories: the project folder and each repository, the first with the binding the config already names. */
  const repositoriesConfig = (layout: Awaited<ReturnType<typeof workerRepositories>>, first: WorkerRepositoryConfig["github"] | undefined,
    environments?: ReadonlyMap<string, CloudWorkspaceEnvironment>) =>
    layout.root && layout.repositories ? { root: layout.root, repositories: layout.repositories.map((entry, index) => {
      if (index === 0) return { ...entry, ...(first ? { github: first } : {}), ...(layout.firstSetup ?? {}) };
      const environment = entry.github ? environments?.get(entry.github.repositoryId) : undefined;
      return environment ? { ...entry, environment } : entry;
    }), repositoryNames: layout.repositoryNames } : {};
  const workerConfig = async (workspace: CloudV2Workspace & Partial<Pick<CloudV2WorkerSession, "loginRevision" | "executionMode">>, mode: "admission" | "continuation" = "admission",
    proof?: CloudSourceProof): Promise<ConfigFrame> => {
    if (workspace.botParent) {
      const { chatId, fast, agent } = workspace.botParent;
      if (workspace.executionMode === "active" || !workspace.loginRevision) throw executionWorkerRequired();
      const bot = await botAssignment(workspace);
      const login = await logins(bot.ownerUserId, bot.organizationId, agent);
      const agents = await cloudV2AgentConfig({ [agent]: login }, proxyBase, async () => { throw executionWorkerRequired(); });
      if (!agents[agent]) throw new HttpError(409, "bot_model_unavailable", "Reconnect the Bot's agent.");
      if (workspace.botParent.projectless) return {
        t: "config", botParent: { chatId, fast, projectless: true }, agents, loginRevision: workspace.loginRevision,
        agentInteractions: 1, promptOutbox: 1, pushSignals: 1,
        workspace: {
          id: workspace.id, organizationId: workspace.organizationId, repository: "bot",
          checkoutPath: "/home/user/bot", branch: "bot", baseBranch: "bot", repositories: [],
        },
      };
      const { layout, primary, baseCommit } = await withSystemTx(pool, async tx => ({
        layout: await workerRepositories(tx, workspace, { forked: false }),
        primary: await github.identities.primary(workspace, tx),
        baseCommit: await store.baseCommit(workspace.id, tx),
      }), { consistentRead: true });
      const first = { ...primary, previousRepositories: [workspace.repository] };
      const repos = repositoriesConfig(layout, first);
      return {
        t: "config", botParent: { chatId, fast }, agents, loginRevision: workspace.loginRevision,
        agentInteractions: 1, promptOutbox: 1, pushSignals: 1,
        workspace: {
          id: workspace.id, organizationId: workspace.organizationId, repository: workspace.repository,
          checkoutPath: workspaceCheckoutPath(workspace), branch: workspace.branch, baseBranch: workspace.baseBranch,
          github: first, ...(baseCommit ? { baseCommit } : {}),
          ...(repos.repositories ? { root: repos.root, repositories: repos.repositories.map(
            ({ repository, checkoutPath, branch, baseBranch, github, baseCommit }) => ({
              repository, checkoutPath, branch, baseBranch, ...(github ? { github } : {}), ...(baseCommit ? { baseCommit } : {}),
            })) } : {}),
        },
      };
    }
    const fixture = isDevFixture(workspace) ? await fixtureRun(workspace) : undefined;
    const devFixture = fixture ? { url: devGithub!.gitUrl, capability: fixture.capability } : undefined;
    if (workspace.executionMode === "active" || workspace.executionMode === undefined && await execution.active(workspace.id)) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          return await withExecutionLifetimeRetry(() => withSystemTx(pool, async tx => {
            const bootstrapContextId = await execution.bootstrap(workspace.id, tx);
            // Presentation refresh requires serializable isolation; keep its
            // bounded retry around the complete database-only configuration.
            const availability = await execution.deps.logins.refreshPresentation(workspace.id, tx);
            // A relay room can retain its workspace snapshot across Reassign.
            const { setup, target, baseCommit, creatorUserId, localCommandsEnabled: commandsAllowed, behavior } = await workerSourceConfiguration(tx, workspace);
            const commitOwner = v2.actorCommits ? null : creatorUserId;
            const gitIdentity = commitOwner ? await storedGitIdentity(tx, { organizationId: workspace.organizationId, userId: commitOwner })
              .catch(error => {
                // An N-1 membership writer can leave the old Creator until maintenance.
                if (error instanceof HttpError && error.status === 404 && error.code === "not_found") return null;
                throw error;
              }) : null;
            const localCommandsEnabled = v2.promptOutbox && commandsAllowed;
            const layout = await workerRepositories(tx, workspace, { forked: await readyCopies?.isForkSandbox(workspace) ?? false });
            return { t: "config", actingUser: 1, bootstrapContextId, agents: {}, ...availability?.presentation, gitIdentity,
              gitIdentitySource: commitOwner ? "creator" : "actor",
              loginRevision: availability?.loginRevision ?? workspace.loginRevision ?? "0",
              promptOutbox: 1, pushSignals: 1, notifyUser: 1, githubPullRequests: 1, githubUserTokens: 1, agentInteractions: 1, runtimeUpdate: 1,
              ...(localCommandsEnabled ? { localCommands: 1 } : {}),
              workspace: { id: workspace.id, organizationId: workspace.organizationId, repository: workspace.repository,
                checkoutPath: workspaceCheckoutPath(workspace), branch: workspace.branch, baseBranch: workspace.baseBranch,
                ...(devFixture && { devFixture }),
                ...(behavior ? { behavior } : {}),
                github: { ...target, previousRepositories: [workspace.repository] }, ...(setup ?? layout.firstSetup ?? {}), ...(baseCommit ? { baseCommit } : {}),
                ...(workspace.sourceExisting ? { sourceExisting: true as const } : {}),
                ...repositoriesConfig(layout, { ...target, previousRepositories: [workspace.repository] }), ...workerSubmodules(layout) } } satisfies ConfigFrame;
          }, { serializable: true }));
        } catch (error) {
          if (!(error && typeof error === "object" && "code" in error && error.code === "40001") || attempt === 2) throw error;
        }
      }
      throw new HttpError(503, "configuration_changing", "Worker configuration is changing");
    }
    requireWorkspaceCreator(workspace);
    const proxy = async () => {
      const issued = await store.issueToken({ workspaceId: workspace.id, kind: "proxy", userId: null, ttlMs: PROXY_TOKEN_TTL_MS });
      return { token: issued.token, expiresAt: issued.expiresAt.getTime() };
    };
    // The stored Git identity is read last so its final membership and
    // configuration fence also covers login, environment and tool reads.
    const [access, setup] = await Promise.all([github.workerConfiguration(workspace), github.workspaceSetup(workspace, computers)]);
    const { repositoryBinding, behavior } = access;
    const forked = await readyCopies?.isForkSandbox(workspace) ?? false;
    const { selectedLogins, baseCommit, environment, mcp: mcpConfiguration, layout, repositoryEnvironments } = await withSystemTx(pool, async tx => ({
      layout: await workerRepositories(tx, workspace, { forked }),
      // Creator path: each later repository's own pinned environment.
      repositoryEnvironments: await environments.resolveRepositories(workspace, tx),
      selectedLogins: await logins.all(workspace.creatorUserId, workspace.organizationId, tx),
      baseCommit: await store.baseCommit(workspace.id, tx),
      environment: await environments.resolve(workspace, tx),
      mcp: mcp ? await resolveWorkspaceMcpConfiguration(mcp.store, tx, workspace, workspace.creatorUserId, repositoryBinding, line => console.warn(line)) : undefined,
    }), { consistentRead: true });
    const mcpServers = mcpConfiguration?.servers;
    // D87: of the servers the creator's choices leave out, those this worker had; a running turn may keep calling them.
    const mcpKeepRunning = mcpConfiguration ? await withSystemTx(pool, tx => recordWorkspaceMcpDelivery(tx, workspace.id,
      mcpConfiguration.servers.map(server => server.id), mcpConfiguration.leftOut)) : [];
    const agents = await cloudV2AgentConfig(selectedLogins, proxyBase, proxy);
    const gitIdentity = await access.gitIdentity();
    return {
      t: "config",
      gitIdentity,
      codeReview: { userId: workspace.creatorUserId, ...(gitIdentity?.name ? { userName: gitIdentity.name } : {}) },
      githubPullRequests: 1,
      githubUserTokens: 1,
      agentInteractions: 1,
      environmentReload: 1,
      runtimeUpdate: 1,
      ...(v2.promptOutbox ? { promptOutbox: 1 as const, pushSignals: 1 as const, notifyUser: 1 as const } : {}),
      loginRevision: access.loginRevision,
      workspace: {
        id: workspace.id, organizationId: workspace.organizationId, repository: workspace.repository,
        checkoutPath: workspaceCheckoutPath(workspace), branch: workspace.branch, baseBranch: workspace.baseBranch,
        ...(devFixture && { devFixture }),
        github: repositoryBinding,
        ...(behavior ? { behavior } : {}),
        ...(setup ?? layout.firstSetup ?? {}),
        ...(baseCommit ? { baseCommit } : {}),
        ...(workspace.sourceExisting ? { sourceExisting: true as const } : {}),
        ...repositoriesConfig(layout, repositoryBinding, repositoryEnvironments),
        ...workerSubmodules(layout),
      },
      agents,
      ...(environment ? { environment } : {}),
      ...(mcpServers ? { mcpServers } : {}),
      ...(mcpKeepRunning.length ? { mcpKeepRunning } : {}),
      ...(mcpConfiguration?.offHere.length ? { mcpOffHere: mcpConfiguration.offHere } : {}),
    };
  };

  // A draining replica would refuse a pending create's row, so a new one waits
  // a lifecycle scan interval before returning creates early, as for #903.
  const asyncCreateFrom = Date.now() + (v2.asyncCreateDelayMs ?? (config.deploymentChannel === "development" ? 0 : CLOUD_V2_ASYNC_CREATE_DELAY_MS));
  const teamSharing = new CloudTeamSharing(pool,store,github,listenerPool,undefined,{ ownership: v2.teamOwnership === true,
    securityScopes: config.securityEventScopedWakes === true, detailOneTransaction: v2.teamDetailOneTransaction === true,
    changeParts: v2.teamChangeParts === true });
  // Proxy-token verdicts on this process's own LISTEN subscription (authority-revision-cache.ts); undefined when off. The
  // same flag folds a send's two checks into one statement (routes.ts promptGate).
  const authorityRevisions = startAuthorityRevisionCache(v2.authorityRevisionCache, listenerPool, pool,
    v2.workerSessionHeartbeatMs ? { heartbeatMs: v2.workerSessionHeartbeatMs } : {});
  const botEvents = (projects && v2.botsEnabled) || previewBotHomes ? new CloudBotEvents(pool, previewBotHomes) : undefined;
  const runtimeFeatures = async (pin: string) =>
    (await readRuntimeCapabilities(pin, v2.runtime.store, undefined, AbortSignal.timeout(3000), verifiedPreview))?.features;
  const claude56Ready = botClaude56Ready(v2.runtime, runtimeFeatures);
  const noBotProject = (): never => { throw new HttpError(404, "project_not_found", "Project not found."); };
  const routes: CloudV2RouteDeps = {
    promptSpeedReady: wakeRuntimeFeature(v2.runtime, runtimeFeatures, CLOUD_PROMPT_SPEED_FEATURE),
    ...(botEvents ? { botEvents } : {}),
    ...(v2.automations ? { automations: createAutomationRoutes() } : {}),
    ...(v2.authorityRevisionCache === "on" || v2.authorityRevisionCache === "shadow" ? { promptGate: v2.authorityRevisionCache,
      promptGateMismatch: (id: string, reason: string) => authorityRevisions?.cache.mismatch(id, reason) } : {}),
    ...(devChatWrites ? { devChatWrites } : {}),
    retention: v2.ageRemoval === true,
    actingUserDefault: v2.actingUserDefault === true,
    activeCreateRuntime,
    teamSharing,
    ...(mcp ? { chatTools: mcp.store } : {}),
    execution,
    store,
    computers,
    ...(v2.asyncCreate !== false ? { asyncCreate: () => Date.now() >= asyncCreateFrom } : {}),
    installedRepositories: organizationId => store.installedRepositories(organizationId),
    ...(projects && projectRoutes ? { projects, resolveMemberRepository, projectRoutes, projectAccess: github.projectAccess } : {}),
    ...(botEvents ? { bots: {
      previewBotHomes,
      store: new CloudBots(pool, previewBotHomes),
      agentChange: v2.promptOutbox === true && (config.deploymentChannel !== "development" || !!verifiedPreview),
      listProjects: (org, user) => projects ? projects.list(org, user) : Promise.resolve([]),
      readSource: async (bot, target, query, revision, check) => {
        if (!projects) noBotProject();
        if (!config.github) throw new HttpError(503, "github_unavailable", "GitHub is unavailable.");
        const { repository, repositoryId } = target;
        const { token, expiresAt } = await github.token({ organizationId: bot.organizationId, userId: bot.ownerUserId },
          { repository, repositoryId }, "read", "sync", check);
        try {
          // The installation grant is bound to one repository. Intermediate Git objects stay here.
          // The turn and project are checked again before any bytes reach the worker.
          const http = new CloudGithubHttp({ apiBaseUrl: config.github.apiBaseUrl, token, assertCurrent: async () => {
            if (Date.now() >= expiresAt) throw new HttpError(409, "github_authorization_expired", "Try the project read again.");
          } });
          return await readBotSource(http, target, query, revision);
        } finally {
          await revokeGithubInstallationToken(fetch, config.github, token).catch(() => {});
        }
      },
      getProject: (org: string, user: string, id: string) => projects ? projects.get(org, user, id) : noBotProject(),
      authorize: (org: string, user: string, targets: readonly CloudSourceTarget[]) =>
        projects ? github.source.targets(org, user, targets, true, { nameDenied: true, parallel: true }) : noBotProject(),
      options: (org, user, existing) => readBotAgents(pool, org, user, claude56Ready, existing, previewBotHomes),
      // Synthetic Dev preview owners hold no staff role.
    } } : {}),
    ...(projects && readyCopies ? { projectSubmodules } : {}),
    ...(readyCopies ? { readyCopies: { status: (organizationId: string, viewer?: string | null) => readyCopies.status(organizationId, viewer ?? null),
      failures: (organizationId: string) => readyCopies.failureSummaries(organizationId, new Date()),
      changed: async (organizationId: string, projectId: string, change: "project_created" | "repositories_changed" | "setup_changed" | "submodules_changed" | "branch_changed") => {
        // A project's copy needs a base: made sure of first, so it never waits on a button.
        await computers.ensureBase(organizationId).catch(() => undefined);
        await readyCopyBuilder?.reconcile(organizationId, projectId, change);
      } } } : {}),
    authorizeRepository, authorizeRepositories, authorizeSourceTargets, authorizeBuildRepository, authorizeSource, continueSource,
    remoteHead: (org, user, target, branch) => github.remoteHead(org, user, target.repository, branch, target.repositoryId, true),
    githubDefaultBranch: (org, user, target) => github.defaultBranch(org, user, target),
    github: { service: github.service, documents: github.documents, mergedPulls: github.mergedPulls },
    githubConnections: github.connections,
    ...(devGithub && { devGithub, devFixturePr }),
    environments,
    repositoryBehavior: repositoryBehaviorRoutes(pool, github.connections.authorizeRepositoryConfiguration.bind(github.connections)),
    ...(runtimeCanary ? { runtimeCanary, runtimeCanaryStatus: (userId: string, grantId: string) => readRuntimeCanary(pool, runtimeCanary.policy, userId, grantId) } : {}),
    bridgeBaseUrl: v2.realtimeUrl,
    promptOutbox: v2.promptOutbox === true,
    ...(v2.historyTailRange ? { historyTailRange: true } : {}),
    localDevices: { devices: localDevices, signals: localCommandSignals, requests: localCommands, notifications,
      ...(v2.deviceEventsPush ? { push: true } : {}), ...(v2.devicePresenceRenew ? { renewPresence: true } : {}),
      ...(presenceLease ? { presenceLease } : {}), ...(presenceLease && v2.deviceTokenHandoff ? { tokenHandoff: true } : {}),
      ...(v2.deviceSyncHints ? { syncHints: true } : {}),
      ...(presenceLease && v2.deviceHeldHeartbeat ? { heldHeartbeat: true } : {}), ...(deployDrain ? { drain: deployDrain } : {}) },
    workspaceSync,
    ...(config.previewWorkOS ? { cliMirrors: true } : {}),
    ...(devicePairings && deviceMachines ? { deviceMachines, devicePairings, machinePasses: new CloudMachinePasses(pool) } : {}),
    // Approving a paired machine's commands from the Zeros app: only with commands to paired machines on.
    ...(deviceMachines && localCommands.machineTargets ? { deviceApprovals: { requests: localCommands, machines: deviceMachines, ...(workspaceCommands ? { workspaces: workspaceCommands } : {}) } } : {}),
    ...(fileLinks ? { fileLinks } : {}),
    workspaceGithubReadTokens,
    agentOptions: (workspaceId, user, features) => readCloudAgentOptions({ pool, logins: execution.deps.logins, execution, planUsage: store.planUsage }, workspaceId, user, features),
  };
  const proxy: CloudV2ProxyDeps = { store: proxyTokenVerifier(pool, store, authorityRevisions?.cache), execution, logins, authorizeSource, continueSource, ...(keys ? { refreshCodex: createCloudV2CodexRefresh(pool, keys) } : {}) };
  const observer = new CloudV2PromptSignals();
  if (routes.bots) routes.bots.conversations = new CloudBotConversations(pool, store, routes, routes.bots);
  const api = { credentials: apiCredentials,
    service: new CloudApiService({ store, routes, observer, credentials: apiCredentials, appBaseUrl: new URL(config.inviteLinkBase).origin }) };
  const workerRoute = async (id: string) => {
    const route = await store.workerRoute(id);
    if (!route) return null;
    const handoff = await runtimeHandoffs.route(id);
    return { ...route, bootId: handoff.blocked ? null : route.bootId, ...(handoff.stopBootIds ? { stopBootIds: handoff.stopBootIds } : {}),
      token: route.portToken ? openPortToken(route.portToken, id, keys) : null };
  };
  const askRoute = { compute, store, sealPortToken: (token: string, id: string) => sealPortToken(token, id, keys) };
  // A plain wake tries the stored address first.
  const confirmRoute = v2.fastWake === true ? workerRouteQuestion(askRoute) : undefined;
  const fileLinkPasses = fileLinks && roles.lifecycle ? new CloudFileLinkPasses({ store: fileLinks, route: workerRoute,
    dial: fileLinkDialer((id, boot) => signer.mint(id, boot)), ...(confirmRoute ? { confirm: route => confirmRoute(route) } : {}), mintLink: (id, boot, claims) => signer.mintLink(id, boot, claims), logger: console }) : undefined;
  const liveSignals = new LiveRecoverySignals(pool, listenerPool);
  const liveStore = new LiveRecoveryStore(pool);
  const liveRecovery = roles.relay ? new CloudLiveRecovery({ route: workerRoute,
    witness: (binding, until) => liveSignals.watch(binding, until),
    condition: (route, failed) => liveStore.condition(route, failed),
    rebuild: async route => !!await recoveryStore.begin(route), ...(confirmRoute ? { confirm: confirmRoute } : {}),
    recovered: route => recoveryStore.cancel(route.recoveryAttemptId!, route),
    mint: (id, boot) => signer.mint(id, boot), ready: id => connections?.hintReady(id), logger: console }) : null;
  void liveSignals.start().catch(() => {});
  // Boat sometimes archives a resumed VM on its own; finish that stop and wake for waiting messages (provider-stop.ts).
  const providerStop = (v2.providerStopRecovery ?? "off") === "off" ? undefined
    : new ProviderStopCheck({ mode: v2.providerStopRecovery!, compute, store, logger: console });
  const providerStopRoute = (route: WorkerRoute) => {
    if (!providerStop || !route.workspace.boatSandboxId || !route.bootId || !route.workerTokenHash) return;
    void providerStop.check({ workspaceId: route.workspace.id, sandboxId: route.workspace.boatSandboxId, bootId: route.bootId,
      workerTokenHash: route.workerTokenHash, accessEpoch: route.accessEpoch }, "dial").catch(() => {});
  };
  // Worker session verdicts on this process's own LISTEN subscription (worker-session-cache.ts); undefined when off.
  const workerSessions = startWorkerSessionCache(v2.workerSessionCache, listenerPool, pool,
    v2.workerSessionHeartbeatMs ? { heartbeatMs: v2.workerSessionHeartbeatMs } : {});
  const refreshActivityLogins = activityLoginRefresh(execution.deps.logins, workerSessions?.cache);
  // App-room authority verdicts on this process's own LISTEN subscription (app-access-cache.ts); undefined when off.
  const appAccessCache = roles.relay ? startAppAccessCache(v2.appAccessCache, listenerPool, pool,
    v2.workerSessionHeartbeatMs ? { heartbeatMs: v2.workerSessionHeartbeatMs } : {}) : undefined;
  const connections = roles.relay || roles.lifecycle ? new CloudV2Relay({
    driveEnabled: !!config.drive, starts,
    apiConfiguration, execution, ...(providerStop ? { providerStop: providerStopRoute } : {}), ...(deployDrain ? { drain: deployDrain } : {}),
    localCommandsEnabled: id => localCommands.enabled(id), commandOffers: id => localCommands.offers(id), handoversOffered: async id => await agentHandovers?.offered(id) ?? false, historyBatch: true, turnEvents: v2.promptOutbox === true,
    liveWaiting: v2.promptOutbox === true && v2.accountStreamLive === true, checkoutUpstream: v2.checkoutUpstream === true, directGithub: v2.directGithub === true,
    historyCadence: v2.historyCadence === "conductor",
    historyGzip: v2.historyGzip === true,
    promptReceipts: v2.promptOutbox === true && !!roles.relay,
    retireLocalSender: (id, userId, epoch, sessionId) => store.prompts.retireLocalSender(id, userId, epoch, sessionId),
    store, timing, authorizeSource, continueSource, ...(securityEvents ? { securityEvents } : {}),
    ...(appAccessCache ? { appAccess: appAccessReader(pool, store, appAccessCache.cache) } : {}),
    runtimeAdmission: runtimeHandoffs,
    ...(liveRecovery ? { liveRecovery } : {}),
    rerouteStored: v2.fastWake === true,
    reroute: confirmRoute ? async route => await confirmRoute(route) !== "unknown" : workerReroute(askRoute),
    config: workerConfig,
    workerRoute,
    waitReady: (workspace, signal, ms) => readySignals.wait(workspace.id, Date.parse(workspace.updatedAt), workspace.state !== "running", signal, ms),
    ...(readyCopies ? { firstCommitPublished: async (workspace: CloudV2Workspace, repository: string) => {
      await readyCopies.markStale(workspace.organizationId, { repository });
    } } : {}),
    workerActivity: async (binding, idle, waiting, quietReports) => {
      const current = await store.relayActivity(binding, idle, waiting, quietReports);
      if (!current) return null;
      const loginRevision = current.executionMode === "active" ? await refreshActivityLogins(current) : null;
      return { state: current.state, loginRevision: loginRevision ?? current.loginRevision, prompts: current.promptsPending };
    },
    mintWorkerToken: (id, boot) => signer.mint(id, boot),
    wake: async workspace => { await store.transition(workspace.id, ["stopped"], "starting"); },
    answerOffline: (workspace, frame) => answerCloudV2Offline(store, workspace, frame),
    logger: console,
  }) : null;
  const relay = roles.relay ? connections : null;
  const handoverSignals = handovers ? new RemoteMachineSignals(listenerPool, ["zeros_agent_handover"], () => handoverChecks?.notify()) : undefined;
  const handoverResults = handoverSignals && v2.promptOutbox && v2.agentHandoverResults !== false ? new HandoverResults(pool, store.prompts) : undefined;
  const agentHandovers = handoverSignals && new AgentHandovers(pool, keys, handoverSignals, execution, { comeBack: !!handoverResults });
  if (agentHandovers && v2.promptOutbox) {
    routes.agentHandovers = new CloudAgentHandovers({ pool, routes, prompts: store.prompts, store });
    routes.agentHandoverReads = new CloudAgentHandoverReads({ pool, api: store.api, observer, projects: !!routes.projects, comeBack: !!handoverResults });
  }
  const handoverDelivery = handoverSignals && new AgentHandoverDelivery(pool, keys, handoverSignals, { comeBack: !!handoverResults });
  if (handoverDelivery) localDevices.alsoWaiting = (tx, userId) => handoverDelivery.waiting(tx, userId);
  const handoverChecks = agentHandovers && roles.lifecycle ? handoverUpkeep(agentHandovers, handoverResults) : undefined;
  // Without it a change is still seen when a question ends, within 25 seconds.
  void handoverSignals?.start().catch(() => console.error("[agent-handovers] notifications_unavailable"));
  const promptSignals = new CloudV2PromptSignals({ singleLongPollPerKey: true });
  const environmentSignals = new CloudV2PromptSignals();
  // Every instance answers worker pulls from its own barrier; its scans run only while workers pull it (at most one per 5 s).
  const authorityBarrier = new AuthorityBarrier(pool, undefined, console);
  const authorityPull = new AuthorityPull(pool, authorityBarrier, v2.agentProgress);
  const workers: CloudV2WorkerRouteDeps = {
    ...(backups ? { smallBackup: smallBackupRequests(backups.store, backups.objects, keys) } : {}),
    compute, ...(workerSessions ? { workerSessionCache: workerSessions.cache } : {}), store, execution, timing, logger: console, authorizeSource, continueSource, config: workerConfig, githubToken, githubWorkerToken, runtimeSha256: v2.runtime.sha256, messageAuthority: v2.messageAuthority !== false, authority: authorityPull, ...(v2.runtime.previousSha256 ? { previousRuntimeSha256: v2.runtime.previousSha256 } : {}),
    ...(routes.bots?.conversations && v2.promptOutbox ? { botConversations: routes.bots.conversations } : {}),
    starts,
    helloTransaction: work => withSystemTx(pool, work),
    appliedReady: async (id, boot) => {
      readySignals.applied(id, boot);
      await withSystemTx(pool, tx => notifyCloudV2WorkerBoot(tx, id, boot, "applied"));
    },
    ...(v2.fastWake === true ? { wakeSamples: starts } : {}),
    ...(v2.programActivity ? { programActivity: (workspace, boot) =>
      recordProgramActivity(pool, workspace, boot, v2.agentProgress) } : {}),
    ...(v2.agentProgress ? { agentProgress: (workspace, boot, delivery) =>
      recordAgentProgress(pool, workspace, boot, delivery) } : {}),
    recovery: recoveryStore,
    outboundProof: binding => { connections?.workerActive(binding.workspaceId); return liveSignals.worker(binding); },
    ...(providerStop ? { providerStop } : {}),
    apiConfiguration,
    localCommands: { requests: localCommands, signals: localCommandSignals, ...(workspaceCommands ? { workspaces: workspaceCommands } : {}) },
    ...(agentHandovers ? { agentHandovers } : {}),
    notifications,
    workspaceSync,
    repositorySetup: repositorySetupReports(pool),
    runtimeUpdates, runtimeHandoffs,
    ...(installed ? { installedRuntime: installed } : {}),
    runtimeSha256ForWorkspace: async workspace => {
      const selected = await runtimeForWorkspace(workspace);
      return { sha256: selected.sha256, channel: selected === runtime && !isDevFixture(workspace) };
    },
    environmentReport: (token, bootId, value) => environments.report(token, bootId, value),
    environmentReload: {
      read: (workspace, known) => environments.reload(workspace, known),
      readWith: (session, admit, known) => environments.reloadWith(session, admit, known),
      wait: (id, ms, signal) => environmentSignals.wait(id, ms, signal),
      ...(v2.environmentReloadQuiet ? { listening: () => loginListener.healthy() && environmentReloadProof?.healthy() === true } : {}),
    },
    repositoryEnvironmentReport: (token, bootId, repository, value) => environments.reportRepository(token, bootId, repository, value),
    githubCheckout: (token,bootId,value) => github.metadata.checkout(token,bootId,value),
    githubPullRequest: ({ workspace, ...input }) => recordWorkerPullRequest((id, userId, value) => github.service.execute(id, userId, value),
      { workspaceId: workspace.id, ...input }),
    ...(mcp ? { mcpAuthorization: async (workspace, id, force) => {
      requireWorkspaceCreator(workspace);
      const first = await github.identities.primary(workspace);
      const authorize = (kept?: ReadonlySet<string>) => authorizeWorkspaceMcpServer(mcp, workspace, workspace.creatorUserId, first, id, force, kept);
      try { return await authorize(); } catch (error) {
        if (!(error instanceof HttpError && error.code === "not_found")) throw error;
        // D87: a server its creator's choices left out signs in only while the worker may keep it for a running turn.
        // Read only once the choices refuse it, so an ordinary sign-in costs no extra query.
        const kept = keptForSignIn(await withSystemTx(pool, tx => keptWorkspaceMcpServers(tx, workspace.id)), id);
        if (!kept) throw error;
        return authorize(kept);
      }
    } } : {}),
    promptOutbox: v2.promptOutbox === true, liveWaiting: v2.promptOutbox === true && v2.accountStreamLive === true, checkoutUpstream: v2.checkoutUpstream === true, directGithub: v2.directGithub === true,
    historyCadence: v2.historyCadence === "conductor",
    historyGzip: v2.historyGzip === true,
    waitForPrompts: promptSignals.wait.bind(promptSignals) };
  const promptChanges = v2.promptOutbox ? postgresNotificationSubscription(listenerPool, {
    channels: ["zeros_cloud_v2_prompts", ...activityChannels, ...(botEvents?.channels ?? [])],
    onReady: () => { botEvents?.wakeAll(); observer.wakeAll(); promptSignals.wakeAll(); connections?.promptNotifications(true); },
    onDisconnect: () => { botEvents?.wakeAll(); connections?.promptNotifications(false); observer.wakeAll(); promptSignals.wakeAll(); },
    onNotification: notice => {
      if (botEvents?.channels.includes(notice.channel)) return botEvents.notify(notice.channel, notice.payload);
      if (notice.channel !== "zeros_cloud_v2_prompts") return signalActivity(observer, notice.channel, notice.payload);
      if (!/^[a-f0-9-]{36}$/.test(notice.payload ?? "")) return;
      promptSignals.wake(notice.payload!); connections?.hintPrompts(notice.payload!);
    },
  }) : null;
  void promptChanges?.start().catch(() => {});
  const receiptChanges = v2.promptOutbox && relay ? startPromptReceiptNotifications(listenerPool, relay) : null;
  const accountStream = v2.accountStream && roles.relay ? createAccountStream(config, pool, teamSharing.authority,
    { receipts: v2.promptOutbox === true, delta: v2.accountStreamDelta === true, live: v2.accountStreamLive === true,
      renew: v2.accountStreamRenew === true, reauth: v2.accountStreamReauth === true, topics: v2.accountStreamTopics === true,
      wakes: v2.accountStreamWakes ?? "off", ...(deployDrain ? { drain: deployDrain } : {}),
      security: accountStreamSecurityTopic(config, pool, securityEvents) },
    startSignInVerdicts(config.signInCache, listenerPool, console, { pool })?.verdicts,
    // The process's one runtime: index.ts starts it first on this listener pool, with this pool's proof.
    v2.accountStreamReauth ? startSessionVerdicts(config.sessionVerdicts, listenerPool, { pool })?.verdicts : undefined,
    deviceTopicRoutes(v2, presenceLease, routes.localDevices), { heartbeat: v2.deviceTopicHeartbeat === true }) : null;
  const accountStreamChanges = accountStream ? postgresNotificationSubscription(listenerPool, accountStreamSubscription(accountStream,
    { live: v2.accountStreamLive === true && v2.promptOutbox === true, wakes: v2.accountStreamWakes ?? "off", reauth: v2.accountStreamReauth === true },
    { pool })) : null;
  void accountStreamChanges?.start().catch(() => {});
  const executionHints = new Map<string, { pending: boolean; flight: Promise<void> }>();
  let executionClosing = false;
  const executionHint = (id: string) => {
    if (executionClosing) return Promise.resolve();
    const previous = executionHints.get(id);
    if (previous) { previous.pending = true; return previous.flight; }
    const entry = { pending: true, flight: Promise.resolve() };
    entry.flight = Promise.resolve().then(async () => {
      do {
        entry.pending = false;
        await execution.maintenance.publish(id, async (workspaceId, frames) => { await connections?.revokeContexts(workspaceId, frames); });
      } while (entry.pending && !executionClosing);
    }).catch(() => {}).finally(() => executionHints.delete(id));
    executionHints.set(id, entry);
    return entry.flight;
  };
  const executionSweep = async () => { for (const id of await execution.maintenance.due()) await executionHint(id); };
  const executionScope = async (scope: { userId?: string; organizationId?: string }) => {
    let after: string | undefined;
    while (!executionClosing) {
      const ids = await execution.maintenance.affected(scope, after);
      for (const id of ids) await executionHint(id);
      if (ids.length < 128) break;
      after = ids.at(-1);
    }
  };
  // A quiet environment reload trusts silence on this session, so it also needs the session proven to hear (deliveryProof),
  // without deferring the login listener's own replays to that proof.
  const environmentReloadProof = v2.environmentReloadQuiet ? postgresNotificationSubscription(listenerPool, {
    channels: [CLOUD_ENVIRONMENT_RELOAD_CHANNEL], deliveryProof: { pool }, onNotification: () => {},
    onReady: () => environmentSignals.wakeAll(), onDisconnect: () => environmentSignals.wakeAll(),
  }) : undefined;
  const loginListener = postgresNotificationSubscription(listenerPool, {
    // The existing shared LISTEN connection carries these hints. No connection
    // or polling loop is added for permission-cache invalidation or readiness.
    channels: [...(relay ? ["zeros_cloud_v2_authorization"] : []), "zeros_cloud_v2_logins", "zeros_cloud_github_access", "zeros_cloud_v2_execution", CLOUD_V2_READY_CHANNEL, CLOUD_V2_BOOT_CHANNEL, CLOUD_ENVIRONMENT_RELOAD_CHANNEL],
    // With quiet environment reloads, a held poll trusts the LISTEN session: losing it wakes them to read again.
    ...(v2.environmentReloadQuiet ? { onDisconnect: () => environmentSignals.wakeAll() } : {}),
    onReady: () => { environmentSignals.wakeAll(); source.invalidate(); relay?.revalidateSources({}); void relay?.refreshLogins(); void executionScope({}).catch(() => {}); void executionSweep().catch(() => {}); },
    onNotification: notice => {
      // The relay keeps a short authority window even when the longer app cache is off.
      if (notice.channel === "zeros_cloud_v2_authorization") {
        const hint = authorizationHint(notice.channel, notice.payload);
        if (typeof hint === "object" && hint.organizationId) relay?.revalidateSources({ organizationId: hint.organizationId });
        return;
      }
      if (notice.channel === CLOUD_V2_BOOT_CHANNEL) {
        // A new boot's hello ends a relay connect waiting out a boot that refused its grant (an in-VM worker restart).
        const hello = readySignals.notification(notice.payload ?? "");
        if (hello) connections?.hintBoot(hello);
        return;
      }
      if (notice.channel === CLOUD_ENVIRONMENT_RELOAD_CHANNEL) {
        if (/^[a-f0-9-]{36}$/.test(notice.payload ?? "")) environmentSignals.wake(notice.payload!);
        return;
      }
      if (notice.channel === "zeros_cloud_v2_execution") {
        try {
          const value = JSON.parse(notice.payload ?? "");
          if (typeof value.workspaceId === "string" && /^[a-f0-9-]{36}$/.test(value.workspaceId)) void executionHint(value.workspaceId);
          else {
            const scope = { ...(typeof value.userId === "string" && /^[a-f0-9-]{36}$/.test(value.userId) ? { userId: value.userId } : {}),
              ...(typeof value.organizationId === "string" && /^[a-f0-9-]{36}$/.test(value.organizationId) ? { organizationId: value.organizationId } : {}) };
            void executionScope(scope).catch(() => {}); void executionSweep().catch(() => {});
          }
        } catch { /* A notification is only a hint; durable leases remain authoritative. */ }
        return;
      }
      if (notice.channel === CLOUD_V2_READY_CHANNEL) {
        if (notice.payload && /^[a-f0-9-]{36}$/.test(notice.payload)) {
          readySignals.ready(notice.payload);
          connections?.hintReady(notice.payload);
          void machineSizes?.confirm(notice.payload);
        }
        return;
      }
      try {
        const scope = JSON.parse(notice.payload ?? "");
        if ((typeof scope?.ownerUserId === "string" || scope?.ownerUserId === null) && (scope.organizationId === null || typeof scope.organizationId === "string")) {
          const identity = { ...(typeof scope.ownerUserId === "string" ? { ownerUserId: scope.ownerUserId } : {}), ...(scope.organizationId ? { organizationId: scope.organizationId } : {}) };
          if (notice.channel === "zeros_cloud_v2_logins" && scope.availabilityOnly === true) {
            void relay?.refreshLogins(identity);
            return;
          }
          source.invalidate({ ...(identity.ownerUserId ? { userId: identity.ownerUserId } : {}), ...(identity.organizationId ? { organizationId: identity.organizationId } : {}),
            ...(notice.channel === "zeros_cloud_github_access" && typeof scope.claimId === "string" ? { claimId: scope.claimId } : {}) });
          relay?.revalidateSources(identity);
          if (notice.channel === "zeros_cloud_v2_logins") void relay?.refreshLogins(identity);
        }
      } catch { /* Invalid wake hints carry no authority. */ }
    },
  });
  // Token verdicts in memory, dropped by the commit-time hints of removals, Stop, outcomes and the settings in 0255.
  const authorizationMode = v2.executionAuthCache ?? "off";
  const authorizationListener = authorizationMode === "off" ? undefined : postgresNotificationSubscription(listenerPool, {
    channels: ["zeros_cloud_v2_execution", "zeros_cloud_v2_prompts", "zeros_cloud_v2_authorization"],
    onReady: () => execution.authorizations?.flush(),
    onDisconnect: () => execution.authorizations?.flush(),
    onNotification: notice => {
      const hint = authorizationHint(notice.channel, notice.payload);
      if (hint === "flush") execution.authorizations?.flush();
      else if (hint !== "ignore") execution.authorizations?.invalidate(hint);
    },
  });
  let authorizationReport: NodeJS.Timeout | undefined;
  if (authorizationListener) {
    const authorizations = new ExecutionAuthorizationCache<CachedTokenContext>({ mode: authorizationMode, healthy: () => authorizationListener.healthy() });
    execution.authorizations = authorizations;
    authorizationReport = setInterval(() => {
      const counters = { ...authorizations.counters };
      if (!Object.values(counters).some(Boolean)) return;
      for (const key of Object.keys(authorizations.counters) as (keyof typeof counters)[]) authorizations.counters[key] = 0;
      console.log(`[cloud-v2] authorization-cache ${JSON.stringify({ mode: authorizationMode, entries: authorizations.size, ...counters })}`);
    }, 60_000);
    authorizationReport.unref();
  }
  // direct-reads-v1: grants minted and refused by code, per minute, while the flag is on (log only).
  const readReport = workspaceSync.reads ? setInterval(() => {
    const census = workspaceSync.takeReadCensus();
    if (census) console.log(`[cloud-v2] direct-reads ${JSON.stringify(census)}`);
  }, 60_000) : undefined;
  readReport?.unref();
  const loginChanges = { start: async () => { await Promise.all([loginListener.start(), authorizationListener?.start(), environmentReloadProof?.start()]); }, stop: async () => {
    executionClosing = true; clearInterval(authorizationReport); clearInterval(readReport);
    await Promise.all([loginListener.stop(), authorizationListener?.stop(), workerSessions?.stop(), environmentReloadProof?.stop(), authorityRevisions?.stop(), appAccessCache?.stop()]);
    await Promise.all([...executionHints.values()].map(value => value.flight));
  } };
  void loginChanges?.start().catch(() => {}); // The shared listener retries and re-reads onReady.
  const remoteHeads = github.remoteHead;
  /** A token for one of a workspace of several's repositories after the first: as its initiator
   * in shared execution, else as its creator; only ever one of the workspace's own sources. */
  const otherRepositoryToken = async (workspace: CloudV2LifecycleWorkspace, repository: string) => {
    const actor = await lifecycleExecution(execution, workspace);
    if (!actor) return githubToken(workspace, "git", undefined, repository);
    const target = await withSystemTx(pool, tx => workspaceTokenSource(tx, workspace.id, repository));
    if (!target) throw new HttpError(403, "github_repository_access_required", "This repository is not part of this workspace.");
    return github.token({ organizationId: workspace.organizationId, userId: actor.userId }, target, "read", "computer", actor.check);
  };
  const lifecycleSource = async (workspace: CloudV2LifecycleWorkspace, purpose: "git" | "computer" = "git", recoveryId?: string) => {
    const actor = await lifecycleExecution(execution, workspace, recoveryId ? { recoveryId } : undefined);
    if (!actor) return null;
    try {
      const target = await github.identities.primary(workspace); await actor.check();
      const scope = { organizationId: workspace.organizationId, userId: actor.userId };
      const access = await github.connections.access(scope); await actor.check();
      const binding = await access.api.repository(target); await actor.check();
      const credential = await github.token(scope, binding, "read", purpose, actor.check); await actor.check();
      return { ...actor, credential, repository: binding.repository };
    } catch (error) {
      if (purpose === "computer" && workspace.checkpoint && isGithubAccessRevoked(error)) {
        await actor.check();
        throw new HttpError(403, "github_access_required", "The workspace initiator needs access to its repository");
      }
      throw error;
    }
  };
  const checkpointStore = v2.previewCheckpoints ?? v2.runtime.store;
  const checkpoints = {
    storage: cloudV2CheckpointStorage(runtimeStorageClient(checkpointStore), checkpointStore, previewScope),
    seal: (key: Buffer, id: string, object: string) => sealCheckpointKey(key, id, object, keys),
    open: (sealed: unknown, id: string, object: string) => openCheckpointKey(sealed, id, object, keys),
  };
  const recovery = roles.lifecycle ? new CloudRecovery({
    store: recoveryStore, compute, runtime, publicKeys: signer.publicKeys, workerWatchdog: v2.workerWatchdog === true, checkpoints,
    ...(config.workerEventScheduling ? { listener: { healthy: (): boolean => lifecycleChanges?.healthy() === true } } : {}),
    authorize: async workspace => {
      if (!workspace.recoveryAttemptId || !await lifecycleExecution(execution, workspace, { recoveryId: workspace.recoveryAttemptId }))
        throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
    },
    githubToken: async (workspace, repository) => {
      if (!workspace.recoveryAttemptId) throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
      const actor = await lifecycleSource(workspace, "computer", workspace.recoveryAttemptId);
      if (!actor) throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
      if (!repository) return actor.credential;
      // A repository after the first: the recovery actor's own token for it, as prepareRepository mints it.
      return github.token({ organizationId: workspace.organizationId, userId: actor.userId },
        { repository: repository.repository.toLowerCase(), repositoryId: repository.repositoryId }, "read", "git", actor.check);
    },
    repositories: workspace => withSystemTx(pool, tx => otherRepositories(tx, workspace)),
    // C4B: its capture and restore take the fetched submodules as a stop's do; each private one's token is the
    // recovery actor's, as its repositories' are.
    checkouts: lifecycleCheckouts(pool),
    submoduleToken: lifecycleSubmoduleToken(pool, async (workspace: CloudV2LifecycleWorkspace, target) => {
      if (!workspace.recoveryAttemptId) throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
      const actor = await lifecycleSource(workspace, "computer", workspace.recoveryAttemptId);
      if (!actor) throw new HttpError(409, "recovery_binding_changed", "Workspace recovery changed.");
      return github.token({ organizationId: workspace.organizationId, userId: actor.userId }, target, "read", "sync", actor.check);
    }),
    recordUnrestoredSubmodules: (id, change) => store.recordUnrestoredSubmodules(id, change),
    bootEnv: async (workspace, selected) => ({ CLOUD_V2_API_URL: v2.apiUrl, CLOUD_V2_RUNTIME_SHA256: selected.sha256, ZEROS_WORKSPACE_ID: workspace.id,
      CLOUD_V2_LINK_SCHEME: workerLinkScheme(config.deploymentChannel) }),
    sandboxName: (workspace, attempt) => `${cloudV2SandboxName(config.deploymentChannel, "ws", workspace.id, owner)}-r${attempt.slice(0, 8)}`,
    sealToken: (token, id) => sealPortToken(token, id, keys), openToken: (envelope, id) => openPortToken(envelope, id, keys),
    ready: async (workspace, attempt) => {
      const route = await workerRoute(workspace.id);
      return !!route && route.workspace.boatSandboxId === attempt.replacement_sandbox_id &&
        route.bootId === attempt.replacement_boot_id && route.workerTokenHash === attempt.replacement_token_hash?.toString("hex") &&
        route.recoveryAttemptId === attempt.id && await recoveryWorkerReady(route, signer.mint(workspace.id, route.bootId!));
    },
    logger: console,
  }) : null;
  const builder = roles.lifecycle ? new CloudV2ComputerBuilder({
    designPreview: v2.directDesign === true,
    computers, compute, channel: config.deploymentChannel, owner, runtime, publicKeys: signer.publicKeys, workerWatchdog: v2.workerWatchdog === true,
    cloneToken: async (organizationId, userId, target) => {
      return (await github.token({ organizationId, userId }, target, "read", "computer",
        () => authorizeSourceTargets(organizationId, userId, [target]))).token;
    },
    ...(devGithub ? { fixtureCheckout: async (organizationId: string, userId: string, target: CloudSourceTarget) => {
      if (!devGithub.isFixtureRepository(target.repository.toLowerCase())) return undefined;
      const run = await devGithub.run({ organizationId, userId }, target);
      return { url: devGithub.gitUrl, capability: run.capability };
    } } : {}),
    ...(remoteHeads ? { remoteHead: (org: string, user: string, target: CloudSourceTarget, branch: string) =>
      remoteHeads(org, user, target.repository, branch, target.repositoryId, true) } : {}),
    defaultBranch: github.defaultBranch,
    ...(readyCopies ? { onActivated: async ({ organizationId, reason }: { organizationId: string; reason: string }) => {
      if (readyCopyBuilder) await readyCopyBuilder.baseActivated(organizationId, reason);
      else await readyCopies.markStale(organizationId);
    } } : {}),
    // The shared base: refreshed when due, organizations re-pointed onto it, missing ones repaired, old ones
    // deleted once nothing refers to them, and Boat's named snapshots inventoried daily (shared-base.ts).
    sharedBases: new CloudV2SharedBaseSweeper({ bases: sharedBases, compute, pool, scope: sharedBaseScope, runtime, publicKeys: signer.publicKeys,
      ...(checkPrivateBases ? { checkPrivateBases } : {}),
      workerWatchdog: v2.workerWatchdog === true, designPreview: v2.directDesign === true,
      ...(v2.runtime.previousSha256 ? { previousRuntimeSha256: v2.runtime.previousSha256 } : {}), override: v2.sharedBaseOverride ?? null, logger: console }),
    logger: console,
  }) : null;
  const copyCloneToken = async (organizationId: string, userId: string, target: CloudSourceTarget) =>
    (await github.token({ organizationId, userId }, target, "read", "computer",
      () => authorizeSourceTargets(organizationId, userId, [target]))).token;
  // Every role queues generations through it (Build now, Retry now, saves); only the lifecycle role runs its loop.
  const readyCopyBuilder = readyCopies ? new CloudV2ReadyCopyBuilder({
    copies: readyCopies, compute, channel: config.deploymentChannel, owner, runtime, publicKeys: signer.publicKeys, workerWatchdog: v2.workerWatchdog === true,
    cloneToken: copyCloneToken, ...(v2.readyCopyVerifyFork ? { verifyArchiveByFork: true } : {}),
    ...(repositoryLevels ? { sharedCloneToken: organizationCloneToken({ levels: repositoryLevels, config: config.github ?? null }) } : {}),
    ...(readyCopySecrets ? { secrets: (organizationId: string, projectId: string) => readyCopySecrets.open(organizationId, projectId) } : {}),
    // Submodules (C4): each level read with the token of its own repository, each repository reached as the project's clones are.
    githubHttp: (token: string) => new CloudGithubHttp({ apiBaseUrl: config.github?.apiBaseUrl ?? "https://api.github.com", token, assertCurrent: async () => {} }),
    submoduleRepository: async (organizationId: string, project: { level: "organization" | "personal"; ownerUserId: string | null }, repository: string) => {
      if (project.level === "personal") {
        const identity = await resolveMemberRepository(organizationId, project.ownerUserId!, repository).catch(() => null);
        if (!identity) return null;
        const target = { repository: identity.repository, repositoryId: identity.repositoryId };
        return { repositoryId: identity.repositoryId, token: await copyCloneToken(organizationId, project.ownerUserId!, target) };
      }
      return repositoryLevels ? organizationSubmoduleRepository({ levels: repositoryLevels, config: config.github ?? null })(organizationId, repository) : null;
    },
    logger: console,
  }) : null;
  // A base made inline (the shared one, by ensureBase) queues first copies as one the builder made does.
  if (readyCopies) computers.baseActivated = async (organizationId: string) => {
    if (readyCopyBuilder) await readyCopyBuilder.baseActivated(organizationId, "manual");
  };
  const creatorCheckout = (workspace: CloudV2LifecycleWorkspace) =>
    workspace.botParent ? githubToken(workspace) : github.workspaceToken(workspace);
  const readyCopyForks = roles.lifecycle && readyCopies ? new CloudV2ReadyCopyForks({
    copies: readyCopies, compute,
    ...(readyCopyBuilder ? { queueFirst: (organizationId: string, projectId: string) => readyCopyBuilder.queueFirst(organizationId, projectId) } : {}),
    githubToken: async (workspace: CloudV2LifecycleWorkspace, repository?: string) => repository ? otherRepositoryToken(workspace, repository)
      : (await lifecycleSource(workspace, "computer"))?.credential ?? creatorCheckout(workspace),
    // Only for a create of the creator's own (the lifecycle asks for no other). A Dev fixture's branch is not at GitHub.
    newestCommit: async (workspace: CloudV2LifecycleWorkspace, repository: string | undefined, branch: string) => {
      const target = isDevFixture(workspace) || !workspace.creatorUserId ? null : await withSystemTx(pool, tx => workspaceTokenSource(tx, workspace.id, repository ?? null));
      return target && remoteHeads(workspace.organizationId, workspace.creatorUserId!, target.repository, branch, target.repositoryId);
    },
    logger: console,
  }) : null;
  const projectsPrepared = roles.lifecycle ? prepareProjects(pool, v2.readyCopies === true, console) : undefined;
  const lifecycle = roles.lifecycle ? new CloudV2Lifecycle({
    fastWake: v2.fastWake === true, portKeyVersion: keys.currentKeyVersion,
    starts,
    ...(machineSizes ? { machineSizes } : {}),
    ...(providerStop ? { providerStop } : {}),
    ...(recovery ? { recovery } : {}),
    executionActivations: new CloudExecutionActivations(pool, execution),
    runtimeUpdates,
    // Always wired: rows created before async creates were disabled still resolve.
    resolvePendingSource: createPendingSourceResolver({
      activeComputer: organizationId => store.activeComputer(organizationId),
      authorizeBuildRepository: (org, user, buildId, repository, options) => authorizeBuildRepository(org, user, buildId, repository, options),
      remoteHead: (org, user, target, branch) => github.remoteHead(org, user, target.repository, branch, target.repositoryId, true),
      resolve: (id, input) => store.resolvePendingSource(id, input),
    }),
    ...(builder ? { builds: builder } : {}),
    ...(readyCopyForks ? { readyCopies: readyCopyForks } : {}),
    ...(computers.options.repairMissingBases ? { waitForReplacement: computers.waitForReplacement.bind(computers) } : {}),
    ...(readyCopyBuilder ? { readyCopyBuilds: readyCopyBuilder } : {}),
    ...(config.workerEventScheduling ? { probeClaims: true } : {}),
    sweepProbe: new CloudV2SweepProbe(pool, { lifecycle: now => cloudV2LifecycleDue(now, v2.agentProgress, previewBotHomes, v2.programActivity), leases: cloudV2LeasesDueTerm, heal: cloudV2HealDueTerm,
      providerStop: cloudV2ProviderStopDueTerm, checkpointRetry: () => cloudV2CheckpointRetryDueTerm(v2.retention === true),
      maintenanceWake: cloudV2MaintenanceWakeDueTerm,
      ...(builder ? { computers: () => builder.due(), bases: () => builder.basesDue(), sharedBase: now => builder.sharedBaseDue(now) } : {}),
      ...(readyCopyBuilder ? { readyCopies: () => readyCopyBuilder.due() } : {}) }, CLOUD_V2_LIFECYCLE_NEXT_DUE_MS),
    store,
    timing,
    compute,
    runtime,
    ...(v2.runtime.previousSha256 ? { previousRuntimeSha256: v2.runtime.previousSha256 } : {}),
    ...(installed ? { installedRuntime: installed } : {}),
    ...(workspaceCommands ? { commandWaits: (id: string) => withSystemTx(pool, tx => workspaceCommandWaits(tx, id)) } : {}),
    runtimeForWorkspace,
    authorizeWorkspace: async workspace => {
      if (workspace.botParent) {
        await botAssignment(workspace);
        return;
      }
      if (await lifecycleExecution(execution, workspace)) return;
      requireWorkspaceCreator(workspace);
      await store.get(workspace.id, workspace.creatorUserId);
      if (workspace.state === "creating") await authorizeSource(workspace, { renew: true });
    },
    assertExecution: async workspace => { await lifecycleExecution(execution, workspace); },
    claimExecutionRestore: (workspace,sandboxId) => claimExecutionRestore(pool,workspace,sandboxId),
    fixtureImage: workspace => isDevFixture(workspace) ? { from: null, prune: [], checkout: false } : undefined,
    prepareRepository: async (workspace, sandboxId) => {
      if (isDevFixture(workspace)) {
        const run = await fixtureRun(workspace);
        const result = await compute.execLong(sandboxId, hydrateCloudRepository(workspace, run.repository, devGithub!.gitUrl),
          900, `Authorization: Bearer ${run.capability}\n`);
        if (result.exitCode !== 0) throw new HttpError(409, "cloud_source_checkout_failed", "The Dev fixture checkout could not be prepared.");
        return;
      }
      const actor = await lifecycleSource(workspace);
      const credential = actor?.credential ?? await creatorCheckout(workspace);
      // A private parent cannot use the ordinary workspace metadata endpoint.
      const repository = actor?.repository ?? (workspace.botParent
        ? (await github.identities.primary(workspace)).repository
        : (await github.binding(workspace)).repository);
      const input = `Authorization: Basic ${Buffer.from(`x-access-token:${credential.token}`).toString("base64")}\n`;
      await actor?.check();
      const result = await compute.execLong(sandboxId, hydrateCloudRepository(workspace, repository), 900, input);
      await actor?.check();
      if (result.exitCode !== 0) throw new HttpError(409, "cloud_source_checkout_failed", "The repository checkout could not be prepared. Existing files were retained.");
      // A workspace of several repositories: each other repository in its folder, with its own token.
      for (const other of await withSystemTx(pool, tx => otherRepositories(tx, workspace))) {
        const target = { repository: other.repository.toLowerCase(), repositoryId: other.repositoryId };
        const token = actor ? await github.token({ organizationId: workspace.organizationId, userId: actor.userId }, target, "read", "git", actor.check)
          : await githubToken(workspace, "git", undefined, other.repository);
        await actor?.check();
        const cloned = await compute.execLong(sandboxId, hydrateCloudRepository({ ...workspace, repository: other.repository, checkoutFolder: other.checkoutFolder },
          other.repository), 900, `Authorization: Basic ${Buffer.from(`x-access-token:${token.token}`).toString("base64")}\n`);
        await actor?.check();
        if (cloned.exitCode !== 0)
          throw new HttpError(409, "cloud_source_checkout_failed", `${other.repository} could not be checked out. Existing files were retained.`);
      }
      if (!actor) await authorizeSource(workspace);
    },
    prompts: store.prompts, stopIdle: (id, before) => store.stopIdle(id, before),
    pruneEnvironments: () => environments.prune(),
    checkpointRetry: v2.checkpointRetry === true,
    healFailed: v2.failedHeal !== false,
    startQueue, wakeBreaker: v2.wakeBreaker !== false,
    ...(v2.silentWorkerStop === true ? { silentWorkerStop: true,
      silentWorkerAbsent: silentWorkerProbe({ route: workerRoute, mint: (id, boot) => signer.mint(id, boot),
        ...(confirmRoute ? { confirm: route => confirmRoute(route) } : {}) }) } : {}),
    // Saving and maintenance wakes can run without age-based removal.
    ...(v2.retention === true ? { retention: true, ageRemoval: v2.ageRemoval === true, ...(v2.backupForksPerHour ? { backupForksPerHour: v2.backupForksPerHour } : {}),
      ...(v2.maintenancePerHour ? { maintenancePerHour: v2.maintenancePerHour } : {}), ...(v2.maintenancePerDay ? { maintenancePerDay: v2.maintenancePerDay } : {}),
      ...(readyCopies ? { restoreSource: readyCopyRestoreSource(readyCopies) } : {}) } : {}),
    publicKeys: signer.publicKeys, workerWatchdog: v2.workerWatchdog === true, sealPortToken: (token, id) => sealPortToken(token, id, keys),
    stopWorker: workspace => connections!.stopWorkspace(workspace),
    ...(stopBackups ? { smallBackup: async (workspace: CloudV2LifecycleWorkspace, sandboxId: string): Promise<void> => {
      if (lifecycleChanges?.healthy()) await stopBackups.run(workspace, sandboxId);
    }, reportSmallBackups: () => stopBackups.report() } : {}),
    ...(wakeRestores ? { smallRestore: (workspace: CloudV2LifecycleWorkspace, sandboxId: string, pin: string) => wakeRestores.run(workspace, sandboxId, pin) } : {}),
    bootEnv: async (workspace, selected) => ({ CLOUD_V2_API_URL: v2.apiUrl,
      CLOUD_V2_RUNTIME_SHA256: (selected ?? await runtimeForWorkspace(workspace)).sha256, ZEROS_WORKSPACE_ID: workspace.id,
      CLOUD_V2_LINK_SCHEME: workerLinkScheme(config.deploymentChannel) }),
    sandboxName: workspace => cloudV2SandboxName(config.deploymentChannel, "ws", workspace.id, owner),
    checkpoints,
    remoteHead: async workspace => {
      if (isDevFixture(workspace)) return null;
      const actor = await lifecycleExecution(execution, workspace);
      const target = await github.identities.primary(workspace); await actor?.check();
      const userId = actor?.userId ?? workspace.creatorUserId;
      if (!userId) throw new HttpError(409,"workspace_creator_required","This workspace has no execution initiator");
      // A continued branch starts from its own head, not its target's.
      const head = await remoteHeads(workspace.organizationId, userId, workspace.repository,
        workspace.sourceExisting ? workspace.branch : workspace.baseBranch, target.repositoryId);
      await actor?.check(); return head;
    },
    githubToken: async (workspace, repository) => repository ? otherRepositoryToken(workspace, repository)
      : (await lifecycleSource(workspace,"computer"))?.credential ?? creatorCheckout(workspace),
    repositories: workspace => withSystemTx(pool, tx => otherRepositories(tx, workspace)),
    // C4: the same repositories and the submodules it fetched, in one statement (no query without either).
    checkouts: lifecycleCheckouts(pool),
    submoduleToken: lifecycleSubmoduleToken(pool, async (workspace: CloudV2LifecycleWorkspace, target) => {
      const actor = await lifecycleExecution(execution, workspace);
      if (actor) return github.token({ organizationId: workspace.organizationId, userId: actor.userId }, target, "read", "sync", actor.check);
      requireWorkspaceCreator(workspace);
      return github.token({ organizationId: workspace.organizationId, userId: workspace.creatorUserId }, target, "read", "sync", () => authorizeSource(workspace));
    }),
    logger: console,
  }) : null;
  // Lifecycle rows notify on change; a notice's sweep probes which categories are due. Reconnecting sweeps every
  // category once, covering any notice lost meanwhile; the shared LISTEN session carries the channel.
  const lifecycleChanges = lifecycle ? postgresNotificationSubscription(listenerPool, {
    channels: [CLOUD_V2_LIFECYCLE_CHANNEL, RECOVERY_CHANNEL, START_CHANNEL, ...(stopBackups ? [BACKUP_WAKE_CHANNEL] : [])],
    onReady: () => { lifecycle.wake(); recovery?.wake(); void starts.reconnect(); },
    // Event scheduling: recovery's scan at rest trusts this session, so it must be proven to hear (deliveryProof); losing
    // proof or the session returns that scan to each minute, and proof returning replays through onReady.
    ...(config.workerEventScheduling ? { deliveryProof: { pool } } : {}),
    onDisconnect: () => { if (config.workerEventScheduling) recovery?.wake(); stopBackups?.disconnect(); },
    onNotification: notice => {
      if (notice.channel === BACKUP_WAKE_CHANNEL) stopBackups?.wake(notice.payload ?? "");
      else if (notice.channel === START_CHANNEL) starts.notice(notice.payload);
      else if (notice.channel === RECOVERY_CHANNEL) recovery?.wake();
      else lifecycle.notice();
    },
  }) : null;
  void lifecycleChanges?.start().catch(() => {});
  return { store, execution, authorityBarrier, projectsPrepared, compute, routes, proxy, authorityRevisions, workers, api, relay, connections, lifecycle, runtimeUpdates, loginChanges, promptChanges, receiptChanges, accountStream, accountStreamChanges, lifecycleChanges, promptSignals, localCommandSignals, teamSharing,
    processLease, deployDrain, fileLinkPasses,
    stopLiveRecovery: async () => { await liveRecovery?.close(); await liveSignals.stop(); },
    startAuthority: () => () => authorityBarrier.close(),
    organizationLimits,
    startOrganizationLimits: () => organizationLimits.start({ count: roles.lifecycle }),
    startLocalCommands: (wakes?: WorkerWakes) => {
      if (!roles.lifecycle) return async () => {};
      const local = startLocalCommandMaintenance(localCommands,localCommandSignals,console,notifications,config.workerEventScheduling === true,devicePairings);
      const acting = execution.maintenance.start(async (id, frames) => { await connections?.revokeContexts(id, frames); }, console, wakes);
      const links = fileLinkPasses ? startFileLinkRunner(fileLinkPasses) : async () => {};
      const stopDeletions = deletions?.start(compute);
      const stopReleased = startReleasedRuntime(pool, v2.runtime.sha256);
      handoverChecks?.start();
      return async () => { await Promise.all([local(), acting(), links(), stopDeletions?.(), stopReleased(), handoverChecks?.stop()]); };
    },
    handoverDelivery,
    stopHandoverSignals: async () => { await handoverSignals?.stop(); } };
}
