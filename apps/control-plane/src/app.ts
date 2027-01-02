import { usageRoutes } from "./drive/usage.js";
import { DriveRequest, DriveTickets, MacRequest } from "./drive/tickets.js";

import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { routePath } from "hono/route";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { isIP } from "node:net";
import type pg from "pg";

import type { Config } from "./config.js";
import { configureCloudPersonal, configureCloudTeamOwnership, configureRemoteAccessOpen, configureRemoteAccessPaused } from "./db-context.js";
import { DatabaseAcquireTimeoutError } from "./db.js";
import { createReleaseIdentityRoutes } from "./release-identity.js";
import { ClientCompatibility, createClientCompatibilityMiddleware } from "./client-compatibility.js";
import { createRemoteProviderRoutes } from "./agent-credentials/remote-provider.js";
import { relayIssuer, type RelayIssuer } from "./remote-hosts/relay-issuer.js";
import { createRelayIssuerRoutes } from "./remote-hosts/relay-routes.js";
import { githubRoute, githubSourcesRoute, githubSwitchRoute, pullRequestRoute, type RemoteGithubAccess } from "./remote-hosts/github-access.js";
import type { AgentHandoverDelivery } from "./remote-hosts/handover-delivery.js";
import { createHandoverAppRoutes } from "./remote-hosts/handover-routes.js";
import type { RemoteMachineAdding } from "./remote-hosts/adding.js";
import { createRemoteDirectoryRoute, createRemoteMachineRoutes } from "./remote-hosts/machine-routes.js";
import { createRemotePauseRoutes } from "./remote-hosts/pause.js";
import type { RemoteMachines } from "./remote-hosts/machines.js";
import { createAuthMiddleware } from "./auth.js";
import type { SignInVerdicts } from "./sign-in-verdicts.js";
import type { SessionVerdicts } from "./session-verdicts.js";
import { createAccountSessionRoutes, deviceSignsOut, takeOtherDevicesOff } from "./account-sessions.js";
import { createIosPushRoutes } from "./ios-push/routes.js";
import { ACCOUNT_STREAM_PATH } from "./cloud/account-stream-contract.js";
import { mountPreviewGithubReceivers, previewGithubRouter } from "./github-preview-oauth.js";
import { createDevGithubChooser } from "./cloud/dev-github-chooser.js";
import { createMachinePassRoute, machinePassAuth } from "./cloud/local-commands/machine-passes.js";
import { createCloudV2ProxyRoutes, CLOUD_V2_PROXY_PREFIX, type CloudV2ProxyDeps } from "./cloud/proxy.js";
import { createCloudV2Routes, type CloudV2RouteDeps } from "./cloud/routes.js";
import { createMcpServices } from "./mcp/composition.js";
import { createCloudApiMcpRoutes } from "./cloud/api/mcp.js";
import { createMcpPublicRoutes, createMcpRoutes } from "./mcp/routes.js";
import { createCloudV2WorkerRoutes, CLOUD_V2_WORKER_API, type CloudV2WorkerRouteDeps } from "./cloud/worker-routes.js";
import { createPrivateRateLimitKey, rateLimit } from "./ratelimit.js";
import { proxyCredentialAdmission, UnprovenRequests, workerCredentialAdmission } from "./cloud/credential-admission.js";
import { clientAddress } from "./client-address.js";
import { createChatTitleRoutes } from "./chat-titles.js";
import { createRoutes } from "./routes.js";
import { HttpError } from "./authz.js";
import type { EmailConfig } from "./email.js";
import {
  createGithubPublicRoutes,
  createGithubRoutes,
  createGithubUnconfiguredRoutes,
} from "./github.js";
import { createFeedbackRoutes } from "./feedback.js";
import {
  PostgresWorkOSBrowserSessionRepository,
  WorkOSBrowserSessions,
  createWorkOSBrowserSessionRoutes,
} from "./workos-browser-sessions.js";
import {
  createWorkOSNativeRevocationRoutes,
  enqueueSessionsRevokedNotification,
} from "./workos-desktop-revocation.js";
import { createWorkOSNativeAuthorizationRoutes } from "./workos-desktop-authorization.js";
import { previewDesktopAuthorization } from "./preview-workos.js";
import { createDevAuthConfigurationRoutes } from "./dev-auth-configuration.js";
import { createZerosDevAuthRoutes, zerosDevAuthEnabled, ZEROS_DEV_AUTH_PATHS, type ZerosDevAuthDependencies } from "./zeros-dev-auth.js";
import { DatabaseZerosDevAuthRepository } from "./zeros-dev-auth-repository.js";
import { ZerosDevWorkOSPasswordProvider } from "./zeros-dev-auth-workos.js";
import { RailwayWorkOSProvider } from "./workos-provider.js";
import { createAccountRecoveryRoutes } from "./account-recovery.js";
import { createDeletionLifecycleRoutes } from "./deletion-lifecycle.js";
import { createOpsRoutes } from "./ops.js";
import { createOpsPlanRoutes } from "./ops-plans.js";
import {
  PostgresSecurityEventBroker,
  createSecurityEventRoutes,
} from "./security-events.js";
import { createWorkOSManagementEventRoutes } from "./workos-sync-events.js";
import type { MigrationStatus } from "./migrate.js";
import { DEFAULT_SLOW_REQUEST_LOG_MS, observeBackgroundDatabaseTiming, requestTiming, type RequestCostObserverStatus, type RequestDatabaseCost } from "./request-timing.js";
import { createDatabaseTimingReporter } from "./database-timing.js";
import { observeDatabaseWireActivity, takeDatabaseWireCensus } from "./database-wire-census.js";
import { observeDatabaseTiming, tracingMiddleware } from "./tracing.js";
import { cloudAgentCredentialKeys } from "./agent-credentials/agent-credentials.js";
import { createCloudApiRoutes, type CloudApiDependencies } from "./cloud/api/routes.js";
import { createCloudApiManagementRoutes } from "./cloud/api/management-routes.js";
import { isLocalCommandResultPath } from "./cloud/local-commands/routes.js";
import { AgentLoginRequired } from "./cloud/execution/errors.js";
import { PREVIEW_LEASE_HEADER, PREVIEW_ROUTER_CHALLENGE_HEADER, previewLeaseAccepted, previewRouterAnswer } from "./development-environment.js";

export type CreateAppDependencies = {
  cloudApi?: CloudApiDependencies;
  /** Cloud workspace v2: creator routes under /v1 and the worker model proxy. */
  cloudV2?: { routes: CloudV2RouteDeps; proxy: CloudV2ProxyDeps; workers: CloudV2WorkerRouteDeps };
  zerosDevAuth?: ZerosDevAuthDependencies;
  requestCostObserver?: (cost: RequestDatabaseCost) => void | Promise<void>;
  clientCompatibility?: ClientCompatibility;
  securityEventBroker?: PostgresSecurityEventBroker;
  signInVerdicts?: SignInVerdicts;
  /** AUTH_SESSION_VERDICTS (session-verdicts.ts). */
  sessionVerdicts?: SessionVerdicts;
  workosProvider?: RailwayWorkOSProvider;
  migrationStatus?: MigrationStatus;
  /** REMOTE_MACHINES_ENABLED: absent, none of its routes exist. */
  remoteMachines?: RemoteMachines;
  remoteGithub?: RemoteGithubAccess;
  /** CLOUD_V2_AGENT_HANDOVERS, beside remoteMachines. */
  agentHandovers?: AgentHandoverDelivery;
  /** Adding a personal computer from its row. */
  remoteAdding?: RemoteMachineAdding;
};

export type ControlPlaneApp = Hono & {
  readonly requestCostObserverStatus?: () => RequestCostObserverStatus;
};

const cloudTokenBucket = createPrivateRateLimitKey();
// HttpError codes are strings, so even a syntactically valid code can contain
// upstream or request data. Diagnostics admit only known causes.
const CLOUD_DIAGNOSTIC_CODES = new Set([
  "agent_credentials_unavailable",
  "auth_unavailable", "authentication_temporarily_unavailable", "boat_credit_limit", "bot_source_unverified",
  "cloud_agent_credential_busy", "cloud_github_unavailable", "configuration_changing",
  "github_bad_response", "github_cloud_not_configured", "github_invalid_response", "github_not_configured",
  "github_oauth_failed", "github_refresh_pending", "github_refresh_uncertain", "github_repository_invalid",
  "github_timeout", "github_unavailable", "github_verification_busy", "github_verification_expired",
  "github_verification_failed", "mcp_auth_busy", "request_cancelled",
]);

function isCloudWorkspaceApiPath(path: string): boolean {
  return path === "/api/v0" || path.startsWith("/api/v0/") || path === "/api/mcp" ||
    /^\/v1\/organizations\/[^/]+\/api-keys(?:\/|$)/.test(path) ||
    path === "/v1/auth/snapshot" || path === "/v1/auth/events" || path.startsWith("/v1/cloud-v2/") || path.startsWith("/v2/cloud/") ||
    path === "/v1/cloud-agent-credentials" || path.startsWith("/v1/cloud-agent-credentials/") ||
    /^\/v1\/organizations\/[^/]+\/agent-connections(?:\/|$)/.test(path);
}

export function createApp(
  config: Config,
  pool: pg.Pool,
  emailConfig: EmailConfig,
  dependencies: CreateAppDependencies = {},
): ControlPlaneApp {
  configureCloudTeamOwnership(pool, config.cloudV2?.teamOwnership === true);
  configureCloudPersonal(pool, config.cloudV2?.personalCloud === true);
  configureRemoteAccessPaused(pool, config.remoteMachines?.paused === true);
  configureRemoteAccessOpen(pool, config.remoteMachines?.everyone === true);
  const app: ControlPlaneApp = new Hono();
  const tickets = config.drive && new DriveTickets(pool, config.drive);
  const databaseTimingReporter = createDatabaseTimingReporter({ wire: takeDatabaseWireCensus });
  // Background loops, timers and stream callbacks report beside requests, so every transaction has an owner.
  observeBackgroundDatabaseTiming(summary => databaseTimingReporter.observe(summary));
  // Every transaction this process sends, helper or not, per pool: a commit burst outside the helpers names its code.
  observeDatabaseWireActivity(databaseTimingReporter.arm);
  const timing = requestTiming({ slowMs: config.slowRequestLogMs ?? DEFAULT_SLOW_REQUEST_LOG_MS,
    timingObserver: summary => { databaseTimingReporter.observe(summary); observeDatabaseTiming(summary); },
    ...(dependencies.requestCostObserver ? { costObserver: dependencies.requestCostObserver, databasePool: pool } : {}) });
  // Tracing wraps request timing so database spans join the request's trace.
  app.use("*", tracingMiddleware);
  app.use("*", timing);
  if (config.development && "kind" in config.development) {
    const identity = config.development;
    app.use("*", async (c, next) => {
      if (previewLeaseAccepted(identity, c.req.path, c.req.header(PREVIEW_LEASE_HEADER))) return next();
      c.header("Cache-Control", "no-store");
      return c.json({ error: "preview_lease_ended" }, 410);
    });
  }
  if (dependencies.requestCostObserver) {
    Object.defineProperty(app, "requestCostObserverStatus", { value: timing.costObserverStatus });
  }
  // A disabled test-only endpoint stays absent, including during maintenance.
  // Stale settings on another channel must not reveal an authentication path.
  if (!zerosDevAuthEnabled(config)) {
    for (const path of Object.values(ZEROS_DEV_AUTH_PATHS)) app.all(path, c => c.notFound());
  }
  const { iosScheme, androidScheme } = config.auth;
  const pushKeys = iosScheme ? cloudAgentCredentialKeys(config.cloudAgentCredentials ?? null) : null;
  const disabled = (c: Context) => c.json({ error: "not_found" }, 404, { "Cache-Control": "no-store" });
  for (const platform of [...(iosScheme ? [] : ["ios"]), ...(androidScheme ? [] : ["android"])]) {
    app.get(`/auth/${platform}/start`, disabled);
    app.post(`/auth/${platform}-revoke`, disabled);
  }
  if (!iosScheme) app.all("/v1/ios/push/*", disabled);
  // Readiness stays public even during maintenance; /healthz remains liveness.
  app.route("/", createReleaseIdentityRoutes(config, pool, dependencies));
  if (config.databaseMaintenanceMode) {
    // A restored database may contain deliverable outboxes and live sessions.
    // Do not even assemble provider/auth routers while fencing its writers.
    app.use("*", async c => {
      c.header("Cache-Control", "no-store");
      if ((c.req.method === "GET" || c.req.method === "HEAD") && c.req.path === "/healthz") {
        try {
          await pool.query("SELECT 1");
          return c.json({ ok: true, maintenance: true });
        } catch (error) {
          if (error instanceof DatabaseAcquireTimeoutError) c.header("Retry-After", "1");
          return c.json({ ok: false, maintenance: true }, 503);
        }
      }
      c.header("Retry-After", "30");
      return c.json({ error: "maintenance", message: "Service is temporarily unavailable" }, 503);
    });
    return app;
  }
  if (config.processRole === "worker" || config.processRole === "realtime") {
    // Worker replicas publish health/readiness but never serve user or engine
    // requests. Their two query slots remain available to the queues they own.
    // Realtime replicas serve only WebSocket upgrades (index.ts) besides this.
    app.get("/healthz", async c => {
      c.header("Cache-Control", "no-store");
      try { await pool.query("SELECT 1"); return c.json({ ok: true }); }
      catch (error) {
        if (error instanceof DatabaseAcquireTimeoutError) c.header("Retry-After", "1");
        return c.json({ ok: false }, 503);
      }
    });
    return app;
  }
  const pendingMigration =
    dependencies.migrationStatus?.state === "controlled_migration_pending"
      ? dependencies.migrationStatus
      : null;
  // A deferred 0025 means later cloud columns (starting in 0026) do not exist.
  // Keep the complete public and internal cloud surface behind one first-in-
  // chain barrier so neither auth nor a router can touch that partial schema.
  // Unrelated control-plane APIs remain available for the safe boot mode.
  if (pendingMigration) {
    app.use("*", async (c, next) => {
      if (!isCloudWorkspaceApiPath(c.req.path)) {
        await next();
        return;
      }
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");
      return c.json(
        {
          error: {
            code: "controlled_migration_pending",
            message:
              "This service is temporarily unavailable until the pending controlled migration is applied",
            migration: pendingMigration.migration,
          },
        },
        503,
      );
    });
  }
  if (config.drive) app.route("/", usageRoutes(pool, config.drive));
  if (dependencies.cloudApi) {
    app.route("/api/v0", createCloudApiRoutes(dependencies.cloudApi));
    app.route("/api/mcp", createCloudApiMcpRoutes(dependencies.cloudApi));
  }
  if (dependencies.cloudV2) {
    // Before the per-token limiters, so a refused request creates no bucket. Worker and proxy share the process's slots.
    const unproven = new UnprovenRequests();
    app.use(`${CLOUD_V2_WORKER_API}/*`, workerCredentialAdmission(unproven));
    app.use(`${CLOUD_V2_WORKER_API}/*`, rateLimit("cloud-v2-worker", 600, 60_000,
      c => cloudTokenBucket(c.req.header("authorization") ?? "")));
    app.route("/", createCloudV2WorkerRoutes(dependencies.cloudV2.workers, tickets));
    // Workspace proxy tokens, not user sessions, authenticate the model proxy.
    // Keyed per workspace token: many VMs can share one provider egress address.
    app.use(`${CLOUD_V2_PROXY_PREFIX}/*`, proxyCredentialAdmission(unproven));
    app.use(`${CLOUD_V2_PROXY_PREFIX}/*`, rateLimit("cloud-v2-proxy", 600, 60_000,
      c => cloudTokenBucket(c.req.header("authorization") ?? c.req.header("x-api-key") ?? "")));
    app.route("/", createCloudV2ProxyRoutes(dependencies.cloudV2.proxy));
  }
  const workosProvider = config.workos
    ? (dependencies.workosProvider ??
      new RailwayWorkOSProvider(config.auth, config.workos))
    : undefined;

  // Health: no auth (Railway healthcheck), proves DB reachability.
  app.get("/healthz", async (c) => {
    try {
      await pool.query("SELECT 1");
      const development = config.development ? { development: config.development } : {};
      const migrationState =
        dependencies.migrationStatus?.state === "controlled_migration_pending"
          ? { migrations: dependencies.migrationStatus }
          : {};
      const routerProof = previewRouterAnswer(config.previewRouterProof, c.req.header(PREVIEW_ROUTER_CHALLENGE_HEADER));
      return c.json({ ok: true, ...migrationState, ...development, ...(routerProof ? { routerProof } : {}) });
    } catch (error) {
      c.header("Cache-Control", "no-store");
      if (error instanceof DatabaseAcquireTimeoutError) c.header("Retry-After", "1");
      return c.json({ ok: false }, 503);
    }
  });

  // Dev discovery exposes only the anonymous public-client configuration.
  app.route("/", createDevAuthConfigurationRoutes(config));
  if (!pendingMigration && zerosDevAuthEnabled(config) && config.workos) {
    app.route("/", createZerosDevAuthRoutes(config, dependencies.zerosDevAuth ?? {
      repository: new DatabaseZerosDevAuthRepository(pool),
      provider: new ZerosDevWorkOSPasswordProvider(config.auth, config.workos),
    }));
  }

  // Hosted auth precedes /v1 bearer middleware. Each native revoke route pins
  // its own application, including when it authorizes an account-wide sign-out.
  if (config.workos && workosProvider) {
    const phones = [
      ...(iosScheme ? [{ platform: "ios" as const, scheme: iosScheme }] : []),
      ...(androidScheme ? [{ platform: "android" as const, scheme: androidScheme }] : []),
    ];
    const sessions = new WorkOSBrowserSessions(
      new PostgresWorkOSBrowserSessionRepository(pool),
      workosProvider,
      config.workos.appOrigin,
    );
    app.route(
      "/",
      createWorkOSBrowserSessionRoutes(sessions, config.workos.appOrigin, {
        socialProviders: true,
      }),
    );
    if (config.workos.opsOrigin) {
      const opsSessions = new WorkOSBrowserSessions(
        new PostgresWorkOSBrowserSessionRepository(pool),
        workosProvider,
        config.workos.opsOrigin,
      );
      // The external callback remains /auth/callback on the isolated Ops host;
      // its Pages facade forwards only to this separate upstream namespace.
      app.route(
        "/ops",
        createWorkOSBrowserSessionRoutes(opsSessions, config.workos.opsOrigin),
      );
    }
    app.route(
      "/",
      createWorkOSNativeAuthorizationRoutes(
        workosProvider,
        config.workos.appOrigin,
        phones.map(phone => ({ ...phone, authorizationUrl: options => workosProvider.phoneAuthorizationUrl(phone.platform, options) })),
      ),
    );
    app.route(
      "/",
      createWorkOSNativeRevocationRoutes(workosProvider, {
        phones: phones.map(({ platform }) => ({ platform, verifyBearer: token => workosProvider.verifyPhoneBearer(platform, token) })),
        otherDevicesOff: (subject, sessionId) => takeOtherDevicesOff(pool, subject, sessionId),
        signsOut: (subject, sessionId) => deviceSignsOut(pool, subject, sessionId),
        onAllSessionsRevoked: async ({ providerSubject }) => {
          const queued = await enqueueSessionsRevokedNotification(
            pool,
            providerSubject,
          );
          if (!queued) {
            console.warn(
              "[auth] sessions-revoked notification has no linked recipient",
            );
          }
        },
      }),
    );
    app.route(
      "/",
      createWorkOSManagementEventRoutes(
        pool,
        workosProvider,
        config.workos.webhookSecret,
      ),
    );
  }

  if (config.previewWorkOS) {
    app.route("/", createWorkOSNativeAuthorizationRoutes(
      previewDesktopAuthorization(config.auth),
      config.previewWorkOS.appOrigin,
    ));
  }

  // /v1 uses explicit bearer tokens, with credentialed CORS disabled;
  // wildcard origins grant no ambient cookie authentication.
  app.use(
    "/v1/*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: [
        "authorization",
        "content-type",
        "x-zeros-client",
        "x-zeros-client-features",
        "x-zeros-client-instance",
        "x-zeros-team-sharing",
        "x-zeros-team-ownership",
        "x-zeros-sync",
        "x-zeros-sync-wanted",
        "idempotency-key",
        "traceparent",
        "x-zeros-device-id",
        "x-zeros-device-registration",
        "x-zeros-device-instance",
      ],
      exposeHeaders: ["Retry-After"],
      maxAge: 86400,
    }),
  );

  app.use("/v1/*", createClientCompatibilityMiddleware(
    dependencies.clientCompatibility ?? new ClientCompatibility({
      deploymentChannel: config.deploymentChannel,
      ledgerUrl: config.desktopReleaseLedgerUrl ?? null,
      iosMinimumVersion: config.iosMinimumVersion ?? null,
      androidMinimumVersion: config.androidMinimumVersion ?? null,
    }),
  ));

  // GitHub responses carry authentication state or credentials. Set no-store
  // before routing and auth so failures inherit the same cache boundary.
  for (const path of ["/v1/github/*", "/v1/cloud-v2/github/*"]) {
    app.use(path, async (c, next) => {
      c.header("Cache-Control", "no-store");
      c.header("Pragma", "no-cache");
      await next();
    });
  }

  // GitHub's browser callback authenticates by single-use state, not the desktop
  // bearer. Mount it before auth, including the unconfigured 503 response;
  // remaining GitHub routes keep normal auth, body limits and per-user limits.
  const cloudGithub = dependencies.cloudV2?.routes.githubConnections;
  const devGithubChooser = cloudGithub && createDevGithubChooser(config, cloudGithub.store);
  const previewRouter = previewGithubRouter(config, app, !!devGithubChooser);
  if (config.github) {
    app.route("/", createGithubPublicRoutes(pool, config.github, cloudGithub
      ? { cloudGithub, cloudCallback: (state,code,denied,setupAction) => cloudGithub.callback(state,code,denied,setupAction) } : {},
      previewRouter));
  } else {
    if (previewRouter) mountPreviewGithubReceivers(app, previewRouter);
    console.warn(
      "[control-plane] GitHub App sign-in is not configured — " +
        "/v1/github/* answers 503 github_not_configured.",
    );
    app.route("/", createGithubUnconfiguredRoutes());
  }

  const mcp = createMcpServices(pool, config, cloudGithub?.authorizeRepositoryConfiguration.bind(cloudGithub));
  if (mcp) app.route("/", createMcpPublicRoutes(mcp.oauth));

  if (dependencies.remoteMachines) {
    app.route("/", createRemoteDirectoryRoute(dependencies.remoteMachines, dependencies.agentHandovers, dependencies.remoteAdding));
    if (dependencies.remoteGithub) app.route("/", githubRoute(dependencies.remoteGithub));
  }

  const machinePasses = dependencies.cloudV2?.routes.machinePasses;
  if (machinePasses) app.route("/", createMachinePassRoute(machinePasses));

  // Bound anonymous work by Railway's X-Real-IP before body buffering or JWT
  // verification. Invalid/missing IPs share one bucket rather than arbitrary keys.
  // Logs that follow a message have their own buckets, so attaching them
  // never spends the sender's feedback allowance.
  const feedbackRoutes = [
    { path: "/v1/feedback", bucket: "feedback" },
    { path: "/v1/feedback/logs", bucket: "feedback-logs" },
  ] as const;
  for (const { path, bucket } of feedbackRoutes) {
    const preAuthLimit = rateLimit(`${bucket}-preauth`, 5, 60_000, (c) => {
      const clientIp = c.req.header("X-Real-IP")?.trim() ?? "";
      return isIP(clientIp) ? clientIp : "unknown";
    });
    app.use(path, (c, next) =>
      c.req.method === "POST" ? preAuthLimit(c, next) : next(),
    );
  }

  // Larger bodies are limited by their routes after authentication, so
  // anonymous requests cannot make us buffer them. Stop keeps the default.
  const promptPath = /^\/v1\/cloud-v2\/workspaces\/[0-9a-fA-F-]{36}\/prompts$/;
  const defaultBodyLimit = bodyLimit({ maxSize: 256 * 1024 });
  const pushBodyLimit = bodyLimit({ maxSize: 4096, onError: c =>
    c.json({ error: { code: "payload_too_large", message: "Request is too large." } }, 413) });
  const feedbackBodyLimit = bodyLimit({ maxSize: 2 * 1024 * 1024 });
  app.use("/v1/*", async (c, next) => {
    if (c.req.path.startsWith("/v1/ios/push/")) return pushBodyLimit(c, next);
    if (feedbackRoutes.some(({ path }) => c.req.path === path) ||
        (c.req.method === "POST" && (isLocalCommandResultPath(c.req.path) || promptPath.test(c.req.path)))) {
      await next();
      return;
    }
    await defaultBodyLimit(c, next);
  });

  // Everything under /v1 requires a verified WorkOS access token.
  const signIn = createAuthMiddleware(config, pool, dependencies.signInVerdicts, dependencies.sessionVerdicts);
  app.use("/v1/*", machinePasses ? machinePassAuth(machinePasses, signIn) : signIn);

  // Key the blanket mutation limit by verified user identity, after auth.
  // Sensitive routes retain tighter limits.
  app.use("/v1/*", rateLimit("global", 240, 60_000));
  // Only an authenticated, rate-limited sender may attach the deliberate
  // 500k-character, secret-scrubbed log tail. Two MiB covers worst-case UTF-8
  // plus JSON framing without granting that buffer to anonymous traffic.
  // Feedback reaches paid APIs and accepts larger bodies, so tighten its per-user limit.
  for (const { path, bucket } of feedbackRoutes) {
    app.use(path, rateLimit(bucket, 5, 60_000));
    app.use(path, feedbackBodyLimit);
  }

  if (tickets) app.post("/v1/drive/ticket", async c => {
    c.header("Cache-Control", "no-store");
    const input = DriveRequest.or(MacRequest).safeParse(await c.req.json().catch(() => null));
    if (!input.success) throw new HttpError(400, "invalid_request", "Invalid Drive request");
    if ("repositories" in input.data) return c.json(await tickets.repositories(c.get("user"), input.data));
    return c.json(await tickets.desktop(c.get("user"), input.data));
  });

  let relay: RelayIssuer | undefined;
  if (config.development && "kind" in config.development && config.development.kind === "preview") {
    const keys = cloudAgentCredentialKeys(config.cloudAgentCredentials ?? null);
    if (keys) {
      const remote = createRemoteProviderRoutes({ pool, keys, requireOwnerSession: true });
      app.route("/", remote.owner);
      app.route("/", remote.host);
    }
    // A preview's one deployment secret. Its HKDF labels keep these keys apart
    // from the router's HMAC answers, which accept only a hex challenge.
    if (config.previewRouterProof)
      app.route("/", createRelayIssuerRoutes({ pool, issuer: relay = relayIssuer(Buffer.from(config.previewRouterProof, "hex"), "staging") }));
  } else if (dependencies.remoteMachines && config.remoteMachines?.relaySecrets)
    app.route("/", createRelayIssuerRoutes({ pool, countUsage: config.remoteMachines.countUsage === true, issuer: relay = relayIssuer(config.remoteMachines.relaySecrets.map(({ secret }) => secret),
      config.deploymentChannel === "production" ? "production" : "alpha") }));

  if (dependencies.remoteMachines) {
    app.route("/", createRemoteMachineRoutes(dependencies.remoteMachines, relay, dependencies.remoteAdding));
    app.route("/", createRemotePauseRoutes(pool));
    if (dependencies.agentHandovers) app.route("/", createHandoverAppRoutes(dependencies.agentHandovers));
    if (dependencies.remoteGithub) {
      app.route("/", pullRequestRoute(dependencies.remoteGithub));
      app.route("/", githubSourcesRoute(dependencies.remoteGithub));
      app.route("/", githubSwitchRoute(dependencies.remoteGithub));
    }
  }
  app.route("/", createFeedbackRoutes(config.feedback));
  app.route("/", createChatTitleRoutes(config.chatTitleApiKey));
  if (mcp) app.route("/", createMcpRoutes(mcp.store, mcp.oauth));
  app.route("/", createAccountRecoveryRoutes(pool));
  app.route("/", createAccountSessionRoutes(pool, workosProvider, !!config.previewWorkOS));
  if (iosScheme) app.route("/", createIosPushRoutes(pool, iosScheme, pushKeys));
  app.route("/", createDeletionLifecycleRoutes(pool));
  if (config.workos?.opsOrigin) {
    app.route("/", createOpsPlanRoutes(pool));
    app.route("/", createOpsRoutes(pool, config.deploymentChannel));
  }
  app.route(
    "/",
    createSecurityEventRoutes(
      pool,
      dependencies.securityEventBroker ?? new PostgresSecurityEventBroker(pool),
      { iosPushRegistration: !!pushKeys, ...(config.authEventsResume ? { resume: true } : {}),
        ...(config.authEventsCatalogDelivery ? { delivery: true } : {}),
        ...(config.authEventsCatalogScope ? { catalogScope: true } : {}),
        ...(config.cloudV2?.accountStreamTopics ? { topics: true } : {}),
        ...(config.cloudV2?.accountStream ? { accountStreamUrl: `${config.cloudV2.realtimeUrl.replace(/\/+$/, "")}${ACCOUNT_STREAM_PATH}` } : {}) },
    ),
  );
  if (dependencies.cloudV2) app.route("/", createCloudV2Routes(dependencies.cloudV2.routes, devGithubChooser));
  if (dependencies.cloudApi) app.route("/", createCloudApiManagementRoutes(dependencies.cloudApi.credentials));
  app.route(
    "/",
    createRoutes(pool, emailConfig, {
      cloudAgentCredentialKeys: cloudAgentCredentialKeys(config.cloudAgentCredentials ?? null),
      workosEnabled: config.workos !== null,
      ...(workosProvider ? { workosProvider } : {}),
      inviteLinkBase: config.inviteLinkBase,
      remoteMachines: !!dependencies.remoteMachines,
      remoteUsage: config.remoteMachines?.countUsage === true,
    }),
  );
  if (config.github) app.route("/", createGithubRoutes(pool, config.github, cloudGithub ? { cloudGithub } : {}));

  app.onError((err, c) => {
    if (err instanceof DatabaseAcquireTimeoutError) {
      c.header("Cache-Control", "no-store");
      c.header("Retry-After", "1");
      return c.json({ error: { code: "service_busy", message: "Service is temporarily busy" } }, 503);
    }
    // Preserve framework statuses such as bodyLimit's 413 instead of masking them as 500.
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof HttpError) {
      if (c.req.path.startsWith("/v1/cloud-v2/") && err.status >= 500) {
        console.error("[cloud-v2] request failed", { code: CLOUD_DIAGNOSTIC_CODES.has(err.code) ? err.code : "unclassified", status: err.status });
        if (err.status === 503 && err.code === "agent_credentials_unavailable")
          return c.json({ error: { code: "agent_credentials_unavailable", message: "Execution credentials are temporarily unavailable" } }, 503);
        // Nothing was saved: the sender can choose another speed, which an outage wouldn't tell it.
        if (err.status === 503 && err.code === "prompt_speed_unavailable")
          return c.json({ error: { code: "prompt_speed_unavailable", message: "Speed selection is unavailable. Try again after the worker update." } }, 503);
        if (err.status === 503 && err.code === "bot_source_unverified")
          return c.json({ error: { code: "bot_source_unverified", message: "Couldn’t verify repository access. Try again." } }, 503);
        return c.json({ error: { code: "cloud_workspace_unavailable", message: "The cloud workspace is temporarily unavailable" } }, err.status);
      }
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err instanceof AgentLoginRequired ? { agent: err.agent, loginRequiredFrom: err.loginRequiredFrom } : {}),
            ...(err.details ? { details: err.details } : {}),
          },
        },
        err.status,
      );
    }
    // Driver errors may contain SQL, identity data and bound values. Retain
    // only a bounded SQLSTATE for diagnosis; unknown errors stay private in
    // every deployment channel, including development and qualification.
    const sqlState = "code" in err && typeof err.code === "string" &&
      /^[A-Z0-9]{5}$/.test(err.code) ? err.code : undefined;
    if (sqlState === "55P03" && "where" in err && typeof err.where === "string" &&
      /(?:^|\n)PL\/pgSQL function (?:public\.)?track_cloud_prompt_cache\(\) line [0-9]+ at /.test(err.where)) {
      console.warn("[cloud-v2] prompt_cache_workspace_fence_missed", {
        method: /^[A-Z]{3,7}$/.test(c.req.method) ? c.req.method : "OTHER", route: routePath(c) || "unmatched", sqlState,
      });
    }
    console.error("[error]", { code: "internal", ...(sqlState ? { sqlState } : {}) });
    return c.json(
      {
        error: {
          code: "internal",
          message: "Internal error",
        },
      },
      500,
    );
  });

  app.notFound((c) =>
    c.json({ error: { code: "not_found", message: "Not found" } }, 404),
  );

  return app;
}
