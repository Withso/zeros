import { DriveEmptying } from "./drive/emptying.js";
import { DriveRemovals } from "./drive/removals.js";
// Config → pools → migrations → HTTP and the v2 relay. Account background
// queues and cloud VM lifecycle run only in worker/combined processes.
import { serve } from "@hono/node-server";
import { createCloudV2 } from "./cloud/composition.js";
import { deployDrainWindowMs } from "./cloud/deploy-drain.js";
import { workerPollingOptions } from "./worker-polling-config.js";
import { WorkerWakeSource } from "./worker-scheduler.js";
import { startWorkerNotifications } from "./worker-notifications.js";
import { loadConfig } from "./config.js";
import { createMigrationPool } from "./db.js";
import { createServerPools } from "./server-pools.js";
import { assertHostedDatabaseOwnership, PREVIEW_LEASE_HEADER, previewLeaseAccepted } from "./development-environment.js";
import { runServiceBootMigrations, verifyMigrations, type ServiceBootMigrationResult } from "./migrate.js";
import { loadEmailConfig } from "./email.js";
import { GITHUB_OAUTH_CLEANUP_EVENT_MS, startGithubOauthCleanup } from "./github.js";
import { startRemovedMcpPurge } from "./mcp/store.js";
import { createApp } from "./app.js";
import { cloudAgentCredentialKeys } from "./agent-credentials/agent-credentials.js";
import { startUnlinkedCredentialCleanup } from "./agent-credentials/unlinked.js";
import { cloudGithubCredentialRetirement } from "./cloud/github-connections.js";
import { PostgresSecurityEventBroker, SecurityEventPublisher } from "./security-events.js";
import { directorySigner } from "./remote-hosts/directory-signer.js";
import { ADDING_CHANNEL, RemoteMachineAdding } from "./remote-hosts/adding.js";
import { RemoteMachineSignals } from "./remote-hosts/machine-signals.js";
import { remoteGithub } from "./remote-hosts/github-access.js";
import { previewGithub } from "./remote-hosts/preview-github.js";
import { RemoteMachines } from "./remote-hosts/machines.js";
import { startUsage, usageReader } from "./remote-hosts/usage.js";
import { relayIssuer } from "./remote-hosts/relay-issuer.js";
import { startRemovedPurge } from "./remote-hosts/removed.js";
import { startSignInVerdicts } from "./sign-in-verdicts.js";
import { startSessionVerdicts } from "./session-verdicts.js";
import { RailwayWorkOSProvider } from "./workos-provider.js";
import { startWorkOSSyncRuntime } from "./workos-sync-runtime.js";
import { configureControlPlaneTracing, createOtlpTraceExporter, shutdownControlPlaneTracing } from "./tracing.js";
import { switchesLine } from "./switches.js";

const config = loadConfig();
const processRole = config.processRole ?? "combined";
if (config.tracesUrl) {
  configureControlPlaneTracing({ exporter: createOtlpTraceExporter(config.tracesUrl), sampleRatio: config.traceSampleRatio ?? 0,
    processRole, deploymentChannel: config.deploymentChannel });
}
// `servesApi`: an interactive pool and the cloud services behind requests and
// WebSocket upgrades. Realtime replicas serve only upgrades; they never mount
// the HTTP API and never start durable queue consumers (realtime.md).
const servesApi = processRole !== "worker";
const servesHttpApi = processRole === "api" || processRole === "combined";
const { pool, workerPool, listenerPool, cloud: cloudPool, advisoryLockPool, leasePool: createLeasePool } = createServerPools(config, processRole);
if (config.development && "generation" in config.development) {
  await assertHostedDatabaseOwnership(pool, config.development);
}
const emailConfig = loadEmailConfig();

// AUTH_EVENTS_PUSH: the broker's beat goes through cloudPool, as every other deliveryProof consumer of listenerPool does.
const securityEventBroker = new PostgresSecurityEventBroker(listenerPool, { securityScopes: config.securityEventScopedWakes === true,
  ...(config.authEventsPush ? { deliveryProof: { pool: cloudPool } } : {}) });
const workosProvider = config.workos
  ? new RailwayWorkOSProvider(config.auth, config.workos)
  : undefined;
const migrationResult = await (async (): Promise<ServiceBootMigrationResult> => {
  // Maintenance deliberately works against both sides of a schema cutover.
  // It does no DDL or ledger repair and never claims the schema is current.
  if (config.databaseMaintenanceMode) return { ran: [], status: { state: "maintenance" } };
  if (config.databaseMigrationsOnBoot === false) return verifyMigrations(pool);
  const migrationPool = createMigrationPool(config.databaseMigrationUrl ?? config.databaseUrl, {
    maxConnections: 1,
    applicationName: "zeros-migrator",
    ...(config.databaseMigrationRole ? {role: config.databaseMigrationRole} : {}),
  });
  try {
    return await runServiceBootMigrations(migrationPool, {
      cloudWorkspacesEnabled: false,
    });
  } finally { await migrationPool.end(); }
})();
if (migrationResult.status.state === "controlled_migration_pending") {
  console.warn(
    `[migrate] service boot stopped before ${migrationResult.status.migration}; ` +
      `${migrationResult.status.dependentRuntime} runtime is disabled. ` +
      "Service boot ignores approval values; run the strict one-shot migrator " +
      "during a drained window before enabling it.",
  );
}
const stopGithubCleanup = config.github && workerPool && !config.databaseMaintenanceMode
  ? startGithubOauthCleanup(workerPool, config.workerEventScheduling ? GITHUB_OAUTH_CLEANUP_EVENT_MS : undefined) : () => {};
// Event scheduling: the shared worker LISTEN session (startWorkerNotifications) reports its health here. Until it
// attaches and connects, every worker keeps its one-minute fallback.
const workerWakes = config.workerEventScheduling ? new WorkerWakeSource() : undefined;
const githubCredentialKeys = cloudAgentCredentialKeys(config.cloudAgentCredentials ?? null);
const workosSync = workosProvider && workerPool && !config.databaseMaintenanceMode
  ? startWorkOSSyncRuntime({
      pool: workerPool,
      provider: workosProvider,
      email: emailConfig,
      ...workerPollingOptions(config.workerPollIntervalsMs, "workos"),
      ...(workerWakes ? { wakes: workerWakes } : {}),
      deletionLifecycleEnabled:
        migrationResult.status.state !== "controlled_migration_pending",
      ...(githubCredentialKeys && config.github
        ? { retireGithubCredentials: cloudGithubCredentialRetirement(githubCredentialKeys, config.github) } : {}),
    })
  : null;
if (workosSync) {
  console.log(
    migrationResult.status.state === "controlled_migration_pending"
      ? "[control-plane] WorkOS reconciliation and security outboxes enabled; deletion lifecycle paused at controlled migration boundary"
      : "[control-plane] WorkOS reconciliation, security outboxes, and deletion lifecycle enabled",
  );
}
const runtimeReady = !config.databaseMaintenanceMode && migrationResult.status.state === "current";
const cloudV2Lifecycle = processRole === "worker" || processRole === "combined";
const driveRemovals = runtimeReady && workerPool && config.drive ? new DriveRemovals(workerPool, config.drive) : undefined;
const driveEmptying = runtimeReady && workerPool && config.drive ? new DriveEmptying(workerPool, config.drive) : undefined;
const stopRemovedMcpPurge = runtimeReady && workerPool ? startRemovedMcpPurge(workerPool) : () => {};
const usageEnvironment = config.deploymentChannel === "production" ? "production" : "alpha";
const stopUsage = runtimeReady && workerPool && config.remoteMachines?.countUsage && config.remoteMachines.relaySecrets && !config.remoteMachines.paused
  ? startUsage(workerPool, usageReader(relayIssuer(config.remoteMachines.relaySecrets.map(({ secret }) => secret), usageEnvironment),
    usageEnvironment === "production" ? "https://relay.zeros.build" : "https://zeros-relay-alpha.zeros-build.workers.dev"))
  : null;
const stopRemovedPurge = runtimeReady && workerPool ? startRemovedPurge(workerPool, !!config.cloudV2?.agentHandovers && !!config.remoteMachines) : async () => {};
const stopUnlinkedCredentials = runtimeReady && workerPool ? startUnlinkedCredentialCleanup(workerPool) : async () => {};
// Cloud Computer builds hold an advisory lock for their whole run. Their own
// two connections, one build and one cleanup, keep those locks out of the
// worker pool's query slots.
const computerLockPool = runtimeReady && config.cloudV2 && cloudV2Lifecycle
  ? advisoryLockPool() : null;
const leasePool = runtimeReady && (config.cloudV2?.devicePresenceLease || config.cloudV2?.relayClientLease) ? createLeasePool() : null;
// Before cloud v2: its account stream joins this process's one cache (startSignInVerdicts is per listener pool).
const signInVerdicts = runtimeReady && servesApi ? startSignInVerdicts(config.signInCache, listenerPool, console, { pool: cloudPool }) : undefined;
const sessionVerdicts = runtimeReady && servesApi ? startSessionVerdicts(config.sessionVerdicts, listenerPool, { pool: cloudPool }) : undefined;
const cloudV2 = runtimeReady ? createCloudV2(config, cloudPool, {
  relay: processRole === "realtime" || processRole === "combined",
  lifecycle: cloudV2Lifecycle,
}, securityEventBroker, listenerPool, ...(leasePool ? [computerLockPool ?? undefined, leasePool] : computerLockPool ? [computerLockPool] : [])) : null;
// Apply the last Cloud Computer edits before this server can plan the first ready copy.
if (cloudV2?.projectsPrepared) {
  // A lock in one organization cannot hold every replica out of service.
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      console.warn("[cloud-v2] project preparation still running after 20 seconds, continuing startup");
      resolve();
    }, 20_000);
  });
  try { await Promise.race([cloudV2.projectsPrepared, deadline]); }
  finally { clearTimeout(timer); }
}
const stopCloudV2Lifecycle = cloudV2?.lifecycle?.start() ?? (async () => {});
const stopLocalCommands = cloudV2?.startLocalCommands(workerWakes) ?? (async () => {});
const stopAuthority = cloudV2?.startAuthority() ?? (async () => {});
const stopOrganizationLimits = cloudV2?.startOrganizationLimits() ?? (async () => {});
const remoteMachineSignals = runtimeReady && servesHttpApi && config.remoteMachines ? new RemoteMachineSignals(listenerPool, [ADDING_CHANNEL]) : null;
// Without it a host still hears of a change when its question ends, within 25 seconds.
void remoteMachineSignals?.start().catch(() => console.error("[remote-machines] notifications_unavailable"));
const githubAccess = !remoteMachineSignals || !githubCredentialKeys ? null
  : config.previewGithub ? previewGithub(pool, githubCredentialKeys, config.previewGithub)
  : config.github ? remoteGithub(pool, githubCredentialKeys, config.github) : null;
const stopRevocations = githubAccess?.revocations.start();
const app = createApp(config, pool, emailConfig, {
  ...(githubAccess ? { remoteGithub: githubAccess } : {}),
  ...(remoteMachineSignals ? { remoteMachines: new RemoteMachines(pool, directorySigner(config.remoteMachines!.secrets), remoteMachineSignals, { manyDevices: config.remoteMachines?.manyDevices === true, countUsage: config.remoteMachines?.countUsage === true, slowUsage: config.remoteMachines?.slowUsage === true }) } : {}),
  ...(remoteMachineSignals ? { remoteAdding: new RemoteMachineAdding(pool, remoteMachineSignals) } : {}),
  ...(cloudV2?.handoverDelivery ? { agentHandovers: cloudV2.handoverDelivery } : {}),
  ...(cloudV2 && servesHttpApi ? { cloudV2: { routes: cloudV2.routes, proxy: cloudV2.proxy, workers: cloudV2.workers }, cloudApi: cloudV2.api } : {}),
  securityEventBroker,
  ...(signInVerdicts ? { signInVerdicts: signInVerdicts.verdicts } : {}),
  ...(sessionVerdicts ? { sessionVerdicts: sessionVerdicts.verdicts } : {}),
  migrationStatus: migrationResult.status,
  ...(workosProvider ? { workosProvider } : {}),
});

let shuttingDown = false;
let stopSecurityEventPublisher = async () => {};
let stopWorkerNotifications = async () => {};
const server = serve({ fetch: app.fetch, port: config.port, ...(config.host ? { hostname: config.host } : {}) }, info => {
  if (shuttingDown) return;
  if (runtimeReady && workerPool) {
    const publisher = new SecurityEventPublisher(workerPool, console, { ...workerPollingOptions(config.workerPollIntervalsMs, "security"),
      ...(workerWakes ? { wakes: workerWakes } : {}) });
    stopSecurityEventPublisher = publisher.start();
    driveRemovals?.notify();
    driveEmptying?.start();
    // deliveryProof: one query pool per listener, and the cloud consumers already beat on cloudPool (the worker pool here).
    stopWorkerNotifications = startWorkerNotifications(listenerPool, {
      security: () => publisher.notify(),
      ...(driveRemovals ? { drive: () => driveRemovals.notify() } : {}),
      ...(workosSync ? { workos: () => workosSync.notify() } : {}),
      ...(workerWakes && cloudV2 && cloudV2Lifecycle ? { executionDue: (at: number) => cloudV2.execution.maintenance.dueAt(at) } : {}),
    }, console, workerWakes, workerWakes ? { pool: cloudPool } : undefined);
  }
  console.log(`[control-plane] listening on :${info.port}`);
  console.log(switchesLine(process.env));
});
server.on("upgrade", (request, socket, head) => {
  if (!servesApi || shuttingDown || !runtimeReady) { socket.destroy(); return; }
  const lease = request.headers[PREVIEW_LEASE_HEADER];
  if (!previewLeaseAccepted(config.development, new URL(request.url ?? "/", "http://upgrade").pathname, typeof lease === "string" ? lease : null)) { socket.destroy(); return; }
  if (cloudV2?.accountStream?.handleUpgrade(request, socket, head)) return;
  if (!cloudV2?.relay?.handleUpgrade(request, socket, head)) socket.destroy();
});

function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[control-plane] ${signal}; draining`);
  const deadline = setTimeout(() => process.exit(1), 15_000 + (config.shutdownDrainMs ?? 0));
  deadline.unref();
  const drainMs = cloudV2?.deployDrain ? deployDrainWindowMs(config.shutdownDrainMs) : 0;
  if (!drainMs) { stop(deadline); return; }
  // CLOUD_V2_DEPLOY_DRAIN: upgrades are refused from here, while account-stream sockets, device streams and relay rooms
  // with a Mac attached end one by one across the window with everything they rely on still running (a device stream
  // opened meanwhile ends with the window; a room's Stop in flight is waited for). The lease outlives them, so a Mac stays
  // reachable until it reopens on another replica; only then does the rest stop.
  console.log(`[control-plane] spreading closes over ${drainMs} ms`);
  cloudV2!.processLease?.drain();
  void cloudV2!.deployDrain!.start(drainMs).then(() => stop(deadline));
}

function stop(deadline: ReturnType<typeof setTimeout>): void {
  stopGithubCleanup();
  stopRemovedMcpPurge();
  cloudV2?.runtimeUpdates.close();
  cloudV2?.connections?.close();
  cloudV2?.accountStream?.close();
  cloudV2?.promptSignals.wakeAll();
  const backgroundStopped = Promise.allSettled([
    // What this process held stops counting now; the Macs reopen on another replica.
    cloudV2?.processLease?.expire() ?? Promise.resolve(),
    cloudV2?.stopLiveRecovery() ?? Promise.resolve(),
    cloudV2?.api.credentials.close() ?? Promise.resolve(),
    cloudV2?.localCommandSignals.close() ?? Promise.resolve(),
    cloudV2?.stopHandoverSignals() ?? Promise.resolve(),
    cloudV2?.teamSharing.signals.close() ?? Promise.resolve(),
    remoteMachineSignals?.stop() ?? Promise.resolve(),
    stopRevocations?.() ?? Promise.resolve(), stopUsage?.() ?? Promise.resolve(), stopRemovedPurge(), stopUnlinkedCredentials(),
    stopLocalCommands(),
    stopAuthority(), stopOrganizationLimits(),
    driveRemovals?.stop(), driveEmptying?.stop(), stopCloudV2Lifecycle(), stopWorkerNotifications(), cloudV2?.loginChanges?.stop() ?? Promise.resolve(),
    cloudV2?.promptChanges?.stop() ?? Promise.resolve(), cloudV2?.receiptChanges?.stop() ?? Promise.resolve(), cloudV2?.accountStreamChanges?.stop() ?? Promise.resolve(), cloudV2?.lifecycleChanges?.stop() ?? Promise.resolve(),
    workosSync?.stop() ?? Promise.resolve(), securityEventBroker.stop(), stopSecurityEventPublisher(),
    signInVerdicts?.stop() ?? Promise.resolve(),
    sessionVerdicts?.stop() ?? Promise.resolve(),
  ]);
  server.close(() => {
    void backgroundStopped.then(async () => {
      await shutdownControlPlaneTracing(2_000);
      const pools = new Set([pool, listenerPool]);
      if (workerPool) pools.add(workerPool);
      if (computerLockPool) pools.add(computerLockPool);
      if (leasePool) pools.add(leasePool);
      await Promise.all([...pools].map(value => value.end()));
    }).finally(() => { clearTimeout(deadline); process.exit(0); });
  });
}
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
