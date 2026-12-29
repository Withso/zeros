import { driveSettings, type DriveSettings } from "./drive/settings.js";
import type { CodexFingerprintKeys } from "./agent-credentials/codex-fingerprint-keys.js";
import { CloudAgentCredentialEnvSchema, loadCloudAgentCredentialConfig, type CloudAgentCredentialConfig } from "./agent-credentials/agent-credential-config.js";
// Authentication is WorkOS. Deployments supply the exact issuer/JWKS contract
// and both Application client IDs.

import { isIP } from "node:net";
import { createPublicKey } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { phoneClientIds } from "./auth-token-contract.js";

import { FEEDBACK_TYPES, type FeedbackType } from "./feedback-types.js";
import { validateDatabaseConnections } from "./database-config.js";
import type { DirectorySecret } from "./remote-hosts/directory-signer.js";
import { developmentIdentity, previewRouterProof, type DevelopmentIdentity } from "./development-environment.js";
import {parseDatabaseTarget, validateMigrationRole} from "./database-target.js";
import { cloudWorkspaceChannelEnabled } from "./cloud/channel-policy.js";
import { previewStorageCredentials, type CloudStorage, type PreviewCloudStorage } from "./cloud/storage-credentials.js";
import { loadZerosDevAuthConfig, type ZerosDevAuthConfig } from "./zeros-dev-auth-config.js";
import type { CleanMachinePolicy } from "./cloud/boat.js";
import type { BoatCredentials } from "./cloud/boat-client.js";
import { DEFAULT_SLOW_REQUEST_LOG_MS } from "./request-timing.js";
import { loadWorkerEventScheduling, loadWorkerPollIntervals, type WorkerPollIntervals } from "./worker-polling-config.js";
import { type ClientVersion, validateMinimumVersion, validateReleaseLedgerUrl } from "./client-compatibility.js";
import { readCloudTeamOwnership, readOrganizationPlans } from "./db-context.js";
import { CloudV2WorkerSigner } from "./cloud/worker-auth.js";
import { loadRuntimeCanaryPolicy, type RuntimeCanaryPolicy } from "./cloud/runtime-canary.js";
import { loadRuntimeRelease, type RuntimeRelease } from "./cloud/runtime-release.js";
import { trimmedBase } from "./base-url.js";

function containsAsciiControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0)!;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const EnvSchema = z.object({
  /** Runtime Postgres connection; production uses an unprivileged login. */
  DATABASE_URL: z.string().min(1),
  DATABASE_LISTEN_URL: z.string().min(1).optional(),
  DATABASE_MIGRATION_URL: z.string().min(1).optional(),
  DATABASE_MIGRATION_ROLE: z.string().min(1).optional(),
  ORGANIZATION_PLAN_OPS_ENABLED: z.enum(["true", "false"]).optional(),
  DATABASE_MIGRATIONS_ON_BOOT: z.enum(["true", "false"]).default("true"),
  DATABASE_MAINTENANCE_MODE: z.enum(["true", "false"]).default("false"),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(6),
  CONTROL_PLANE_PROCESS_ROLE: z.enum(["api", "worker", "realtime", "combined"]).default("combined"),
  /** Graceful drain window on SIGTERM; 0 keeps the immediate close. */
  CONTROL_PLANE_DRAIN_SECONDS: z.coerce.number().int().min(0).max(120).default(0),
  SLOW_REQUEST_LOG_MS: z.coerce.number().int().min(50).max(60_000).default(DEFAULT_SLOW_REQUEST_LOG_MS),
  SIGN_IN_NOTICES: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** In-memory sign-in verdicts per access token (sign-in-verdicts.ts). shadow keeps every check live and counts
   * refusals a kept verdict would have hidden. */
  AUTH_SIGN_IN_CACHE: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "shadow", "on"]).default("off"),
  ),
  /** Sign-in verdicts per session across token renewals (session-verdicts.ts). shadow keeps every check live and counts
   * differences a kept verdict would have hidden. */
  AUTH_SESSION_VERDICTS: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "shadow", "on"]).default("off"),
  ),
  /** note counts Cloud minutes and notes where a plan's limit would stop work (organization-limits.ts). Nothing is refused. */
  ORGANIZATION_LIMITS: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "note"]).default("off"),
  ),
  /** MCP resolve v2 (mcp/store.ts): a member's own server and an organization server of the same name both run.
   * Cloud turns follow this alone; a desktop also has to ask with both-run-v1. Default off. */
  MCP_BOTH_RUN: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** zeros_security_event wakes only the streams of the person or organization it names (0301). Default off. */
  SECURITY_EVENT_SCOPED_WAKES: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** /v1/auth/events waits for proven notices instead of rereading every minute (security-events.ts). Default off. */
  AUTH_EVENTS_PUSH: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** /v1/auth/events offers security-resume-v1: a desktop's planned token renewal reopens at its cursor without a
   * snapshot (security-events.ts). Default off. */
  AUTH_EVENTS_RESUME: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** /v1/auth/events offers catalog-delivery-v1: ready and heartbeats state whether delivery is proven, so a desktop
   * settles lifecycle waits on catalog hints while it is (security-events.ts). Default off. */
  AUTH_EVENTS_CATALOG_DELIVERY: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** /v1/auth/events withholds another person's pin hints and marks an upstream-only hint detail:false (0307). Default off. */
  AUTH_EVENTS_CATALOG_SCOPE: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** The account stream serves /v1/auth/events as its `security` topic (security-events.ts createSecurityEventTopic).
   * Served only with AUTH_EVENTS_PUSH and CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED also on. Default off. */
  AUTH_EVENTS_TOPIC: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  /** With AUTH_EVENTS_TOPIC: a topic whose socket reauthenticated the same session, while delivery stayed proven and
   * nothing woke it, carries on at its token change without a reread (security-events.ts). Default off. */
  AUTH_EVENTS_TOPIC_QUIET_RENEWAL: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.enum(["off", "on"]).default("off"),
  ),
  OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: z.string().optional(),
  CONTROL_PLANE_TRACE_SAMPLE_RATIO: z.coerce.number().min(0).max(1).default(0),
  DESKTOP_RELEASE_LEDGER_URL: z.string().optional(),
  IOS_MINIMUM_VERSION: z.string().optional(),
  ANDROID_MINIMUM_VERSION: z.string().optional(),
  /** WorkOS is the only provider. Like the desktop and Pages checks, an
   * omitted or empty value means WorkOS; case and surrounding space are ignored. */
  AUTH_PROVIDER: z.preprocess(
    (value) => typeof value === "string" ? value.trim().toLowerCase() || undefined : value,
    z.literal("workos").optional(),
  ),
  /** Exact `iss` claim of WorkOS access tokens. */
  AUTH_ISSUER: z.string().optional(),
  /** WorkOS JWKS URL for access-token signatures. */
  AUTH_JWKS_URL: z.string().url().optional(),
  /** Expected `aud` claim for this resource server. */
  AUTH_AUDIENCE: z.string().min(1),
  /** Allowed WorkOS Applications. */
  AUTH_WEB_CLIENT_ID: z.string().trim().min(1).optional(),
  AUTH_DESKTOP_CLIENT_ID: z.string().trim().min(1).optional(),
  AUTH_IOS_CLIENT_ID: z.string().optional(),
  AUTH_ANDROID_CLIENT_ID: z.string().optional(),
  /** Canonical browser application origin used for callbacks and cookies. */
  APP_ORIGIN: z.string().trim().min(1).optional(),
  /** Optional isolated staff console origin. */
  OPS_ORIGIN: z.string().trim().min(1).optional(),
  /** Exact browser landing page used in organization invitations. */
  INVITE_LINK_BASE: z.string().trim().min(1).optional(),
  /** Railway-only WorkOS browser-session credentials. */
  WORKOS_API_KEY: z.string().trim().min(1).optional(),
  WORKOS_COOKIE_PASSWORD: z.string().trim().min(32).optional(),
  WORKOS_WEBHOOK_SECRET: z.string().trim().min(16).optional(),
  /** Explicit escape from Zeros-hosted channel/domain assertions for templates. */
  ZEROS_SELF_HOSTED: z.enum(["true", "false"]).default("false"),
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.enum(["127.0.0.1", "0.0.0.0", "::"]).optional(),
  NODE_ENV: z.string().default("development"),
  /** Optional server-only key; never projected into desktop or cloud agents. */
  CHAT_TITLE_OPENAI_API_KEY: z.string().trim().max(512).refine((value) => !/\s/.test(value)).optional(),
});

// Missing or invalid GitHub configuration disables only that feature;
// unrelated APIs and health checks must still boot.

const GithubEnvSchema = z.object({
  /** Public numeric id of the environment-specific GitHub App registration. */
  GITHUB_APP_ID: z.coerce.number().int().positive(),
  /** Public OAuth client id. This is not the numeric App id. */
  GITHUB_APP_CLIENT_ID: z.string().trim().min(1),
  /** Confidential OAuth secret; backend-only, never shipped in the desktop. */
  GITHUB_APP_CLIENT_SECRET: z.string().min(1),
  /** Backend-only RSA private key used to mint one-hour installation tokens
   * for cloud workspaces. Optional so desktop OAuth remains independently
   * available when cloud Git has not been configured yet. */
  GITHUB_APP_PRIVATE_KEY: z
    .string()
    .min(1)
    .max(64 * 1024)
    .optional(),
  /** Public app slug used to build the installation URL. */
  GITHUB_APP_SLUG: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9-]+$/),
  /** Registered GitHub user-authorization callback. */
  GITHUB_OAUTH_CALLBACK_URL: z.string().url(),
  /** Hosted browser page that hands the completed flow back to the desktop. */
  GITHUB_COMPLETION_PAGE_URL: z
    .string()
    .url()
    .default("https://app.zeros.build/github/connected"),
  /** Refresh-binding HMAC key version 1. Required in Railway Alpha and
   * Production, so rotating the OAuth client secret leaves bindings valid. */
  GITHUB_REFRESH_BINDING_SECRET: z.string().min(16).optional(),
  /** Versioned refresh-binding keys, `{"<version>":"<secret>"}`. Bindings are
   * signed with the current version and verified with every listed one, so a
   * key rotates without asking anyone to reconnect. */
  GITHUB_REFRESH_BINDING_KEYS_JSON: z.string().trim().min(2).max(16_384).optional(),
  GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION: z.coerce.number().int().min(1).max(65_535).optional(),
  GITHUB_WEB_BASE_URL: z.string().url().default("https://github.com"),
  GITHUB_API_BASE_URL: z.string().url().default("https://api.github.com"),
  /** One GitHub App connection per Zeros account, held on the control plane. */
  GITHUB_ACCOUNT_CONNECTION_ENABLED: z.enum(["true", "false"]).optional(),
  NODE_ENV: z.string().default("development"),
});

const GITHUB_REQUIRED_KEYS = [
  "GITHUB_APP_ID",
  "GITHUB_APP_CLIENT_ID",
  "GITHUB_APP_CLIENT_SECRET",
  "GITHUB_APP_SLUG",
  "GITHUB_OAUTH_CALLBACK_URL",
] as const;

export type GithubBackendConfig = {
  appId: number;
  clientId: string;
  clientSecret: string;
  privateKey?: string;
  /** Refresh-binding HMAC keys by version. New bindings use the current
   *  version; every listed version still verifies the bindings it signed. */
  refreshBindingKeys: Readonly<Record<number, string>>;
  currentRefreshBindingKeyVersion: number;
  /** False only where development and self-hosted deployments still borrow
   *  the OAuth client secret, which rotates every binding with it. */
  refreshBindingKeysDedicated: boolean;
  appSlug: string;
  oauthCallbackUrl: string;
  completionPageUrl: string;
  webBaseUrl: string;
  apiBaseUrl: string;
  variantKey: "github.com";
  desktopSchemes: readonly ["zeros", "zeros-alpha", "zeros-dev"];
  /** The account's GitHub App connection routes and OAuth intents. Off unless set. */
  accountConnection?: boolean;
};

export type FeedbackBackendConfig = {
  intercom: {
    token: string;
    region: "us" | "eu" | "au";
    adminId: string | null;
    tagIds: Readonly<Partial<Record<FeedbackType, string>>>;
    appId: string | null;
  } | null;
  linear: {
    apiKey: string;
    teamId: string;
    labelIds: Readonly<Partial<Record<FeedbackType, string>>>;
  } | null;
  posthogProjectUrl: string | null;
};

export type IosScheme = "zeros-ios-alpha" | "zeros-ios";
export type AndroidScheme = "zeros-android-alpha" | "zeros-android";

export type AuthBackendConfig = {
  provider: "workos";
  issuer: string;
  jwksUrl: string;
  audience: string;
  webClientId: string;
  desktopClientId: string;
} & (
  | { iosClientId: string; iosScheme: IosScheme }
  | { iosClientId?: never; iosScheme?: never }
) & (
  | { androidClientId: string; androidScheme: AndroidScheme }
  | { androidClientId?: never; androidScheme?: never }
);

export type WorkOSBackendConfig = {
  appOrigin: string;
  opsOrigin: string | null;
  apiKey: string;
  cookiePassword: string;
  webhookSecret: string;
};

export type Config = {
  drive?: DriveSettings;
  databaseUrl: string;
  databaseListenUrl?: string;
  /** Optional for embedders; loadConfig always supplies resolved defaults. */
  databaseMigrationUrl?: string;
  databaseMigrationRole?: string;
  databaseMigrationsOnBoot?: boolean;
  databasePoolMax?: number;
  organizationPlans?: boolean;
  organizationPlanOps?: boolean;
  organizationLimits?: "off" | "note";
  /** Combined preserves existing deployments; dedicated workers and realtime
   * replicas scale independently. */
  processRole?: "api" | "worker" | "realtime" | "combined";
  /** SIGTERM drain window for WebSocket sessions; 0 closes them at once. */
  shutdownDrainMs?: number;
  workerPollIntervalsMs?: WorkerPollIntervals;
  /** WORKER_EVENT_SCHEDULING: background workers poll at the safety interval while their LISTEN session is up. */
  workerEventScheduling?: boolean;
  /** Requests at least this slow are logged once by route template. */
  slowRequestLogMs?: number;
  signInCache?: "off" | "shadow" | "on";
  /** AUTH_SESSION_VERDICTS (session-verdicts.ts). Default off. */
  sessionVerdicts?: "off" | "shadow" | "on";
  /** MCP_BOTH_RUN (mcp/store.ts). */
  mcpBothRun?: boolean;
  /** SECURITY_EVENT_SCOPED_WAKES (security-events.ts, local-commands/signals.ts, team-sharing/signals.ts). */
  securityEventScopedWakes?: boolean;
  /** AUTH_EVENTS_PUSH: the security broker proves its LISTEN session (deliveryProof), and an idle /v1/auth/events
   * stream rereads only when woken or at its 10-minute safety read while that proof holds. */
  authEventsPush?: boolean;
  /** AUTH_EVENTS_RESUME: /v1/auth/events offers security-resume-v1. */
  authEventsResume?: boolean;
  /** AUTH_EVENTS_CATALOG_DELIVERY: /v1/auth/events offers catalog-delivery-v1. */
  authEventsCatalogDelivery?: boolean;
  /** AUTH_EVENTS_CATALOG_SCOPE: /v1/auth/events reads catalog hints with catalogScope. */
  authEventsCatalogScope?: boolean;
  /** AUTH_EVENTS_TOPIC: the account stream's `security` topic, while AUTH_EVENTS_PUSH is also on. */
  authEventsTopic?: boolean;
  /** AUTH_EVENTS_TOPIC_QUIET_RENEWAL: no reread at the topic's token change when nothing could have changed. */
  authEventsTopicQuietRenewal?: boolean;
  /** Absent when tracing is disabled; see `traceExportUrl`. */
  tracesUrl?: string;
  traceSampleRatio?: number;
  /** All application routes and background writers are disabled during cutover. */
  databaseMaintenanceMode?: boolean;
  auth: AuthBackendConfig;
  /** WorkOS secrets live only on Railway. Null only for embedders and tests
   * that run without WorkOS management credentials. */
  workos: WorkOSBackendConfig | null;
  previewWorkOS?: { id: string; proof: string; appOrigin: string };
  /** Fixed Alpha test identity; omitted/disabled everywhere else. No password. */
  zerosDevAuth?: ZerosDevAuthConfig | null;
  /** Exact, environment-bound invitation landing page (without a query). */
  inviteLinkBase: string;
  port: number;
  host?: string;
  development?: DevelopmentIdentity;
  /** A Zeros Dev preview's secret router proof; never published. */
  previewRouterProof?: string;
  signInNotices?: boolean;
  /** REMOTE_MACHINES_ENABLED: enrolled hosts and their signed directories (remote-hosts/machines.ts). Off unless set.
   * The secrets sign directories, newest last; an earlier one stays to vouch for the next (REMOTE_DIRECTORY_SECRETS).
   * `relaySecrets` (REMOTE_RELAY_SECRET): Alpha's or Production's Relay issuer; a preview derives its own. The last one signs.
   * The first one names each account to the Relay for good, so that a new one moves nobody's rooms.
   * `paused`: on, but nobody connects, as if a platform owner had paused it (remote-hosts/pause.ts).
   * `everyone` (REMOTE_MACHINES_FOR): not only staff may use them (remote-hosts/staff.ts). */
  remoteMachines?: { secrets: DirectorySecret[]; relaySecrets?: DirectorySecret[]; paused?: true; everyone?: true; manyDevices?: true; countUsage?: true; slowUsage?: true };
  /** A Zeros Dev preview whose enrolled hosts reach GitHub through Zeros Internal (remote-hosts/preview-github.ts). */
  previewGithub?: { id: string; proof: string; appId: number; clientId: string };
  isProduction: boolean;
  deploymentChannel: "development" | "alpha" | "production";
  desktopReleaseLedgerUrl?: string | null;
  iosMinimumVersion?: ClientVersion | null;
  androidMinimumVersion?: ClientVersion | null;
  /** Null when no GitHub App is registered for this environment. */
  github: GithubBackendConfig | null;
  /** Null when neither feedback destination is configured. */
  feedback: FeedbackBackendConfig | null;
  /** Dedicated server credential for automatic titles; absent disables titles. */
  chatTitleApiKey?: string | null;
  cloudAgentCredentials?: CloudAgentCredentialConfig | null;
  /** Cloud workspace v2: Boat VMs run by a small worker. Null unless enabled. */
  cloudV2?: CloudV2Config | null;
};

/** CLOUD_V2_SHARED_BASE_SNAPSHOT: off, a pinned name, or auto (the builder's own base; the default on hosted channels,
 * and what a Local control plane needs to build one at all). */
export type CloudV2SharedBaseOverride = { kind: "off" } | { kind: "auto" } | { kind: "name"; name: string };

export type CloudV2Config = {
  /** Applies only to new organization cloud workspaces on this channel. */
  actingUserDefault?: boolean;
  /** Enable ownership writes after every replica supports no-Creator rows. */
  teamOwnership?: boolean;
  /** Enable only after publishing the matching outbox-capable runtime. */
  promptOutbox?: boolean;
  /** account-stream-v1 (cloud/account-stream.ts) on realtime replicas, announced in the account events ready frame.
   * CLOUD_V2_ACCOUNT_STREAM_ENABLED=true; default off. */
  accountStream?: boolean;
  /** delta-v1 on the account stream: content for watched chats. CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED=true; default off. */
  accountStreamDelta?: boolean;
  /** A team workspace's detail read admits and builds its document in one transaction instead of two.
   * CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION=true; default off. */
  teamDetailOneTransaction?: boolean;
  /** Team events streams say which part changed (detail or history) in `changed`, from 0308's part notices:
   * CLOUD_V2_TEAM_CHANGE_PARTS=true; default off. */
  teamChangeParts?: boolean;
  /** live-v1 on the account stream: each chat's turn state, and the worker's waiting report that feeds it.
   * CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED=true; default off. */
  accountStreamLive?: boolean;
  /** renew-v1 on the account stream: in-band re-authentication before the token ends instead of a 4002 reconnect.
   * CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED=true; default off. */
  accountStreamRenew?: boolean;
  /** reauth-v1 on the account stream (cloud/account-stream.ts): `reauthenticate` on the open socket, served from
   * AUTH_SESSION_VERDICTS where it has a verdict, and sign-in hints that close a revoked socket at once.
   * CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED=true; default off. */
  accountStreamReauth?: boolean;
  /** topics-v1 on the account stream (cloud/account-stream.ts): the desktop's event streams as topics on its socket, and
   * the socket's URL in /v1/auth/snapshot so a desktop can open it first. Topics not yet served end `unavailable`.
   * CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED=true; default off. */
  accountStreamTopics?: boolean;
  /** SIGTERM ends account-stream sockets and device streams one by one over a jittered window inside
   * CONTROL_PLANE_DRAIN_SECONDS (cloud/deploy-drain.ts), keeping the process lease until they have ended.
   * CLOUD_V2_DEPLOY_DRAIN_ENABLED=true; default off. Railway's documents name 0 s between SIGTERM and SIGKILL, but a
   * replaced server lives at least 19 s without any setting, and RAILWAY_DEPLOYMENT_DRAINING_SECONDS changes nothing. */
  deployDrain?: boolean;
  /** The device topic on topics-v1 (cloud/local-commands/device-topic.ts): a Mac's device events on its account-stream
   * socket, with no reopen at each token renewal. Needs CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED.
   * CLOUD_V2_DEVICE_TOPIC_ENABLED=true; default off. */
  deviceTopic?: boolean;
  /** CLOUD_V2_DEVICE_TOPIC_HEARTBEAT: with deviceTopic, a held topic stream rereads every 30 minutes instead of 10 and
   * offers device-socket-liveness-v1, after which the Mac stops its heartbeat POST. Default off. */
  deviceTopicHeartbeat?: boolean;
  /** Wake coverage on the account stream. CLOUD_V2_ACCOUNT_STREAM_WAKES=off|shadow|on; default off. shadow listens on
   * the sign-in and stream-scope channels and logs what a 60 s proof would have released, still releasing on 5 s; on
   * releases under that proof, so a notice no wake has named needs no recheck transaction. */
  accountStreamWakes?: "off" | "shadow" | "on";
  /** direct-terminals-v1: hello records terminal-capable boots, and POST /workspaces/:id/terminal/grant mints a Mac's
   * terminal grant. CLOUD_V2_DIRECT_TERMINALS_ENABLED=true; default off. */
  directTerminals?: boolean;
  /** direct-reads-v1: hello records read-capable boots, and POST /workspaces/:id/read/grant mints a Mac's read grant.
   * CLOUD_V2_DIRECT_READS_ENABLED=true; default off. */
  directReads?: boolean;
  /** Enable creator-only Design grants, preview discovery and Chromium provisioning on new images. Default off. */
  directDesign?: boolean;
  actorCommits?: boolean;
  /** direct-grant-life-v1: hello records boots that keep a socket for its grant's `life`, and a terminal, read or Design grant
   * request that asks (x-zeros-grant-life) gets a 300 s life and its deadline. CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED=true;
   * default off. */
  directGrantLife?: boolean;
  /** sync-repositories-v1: hello records boots that check a sync grant's repository, GET /workspaces/:id/sync/repositories
   * lists a workspace's repositories, and a sync grant request that names one gets a grant for it.
   * CLOUD_V2_SYNC_REPOSITORIES_ENABLED=true; default off. */
  syncRepositories?: boolean;
  /** An environment-reload long poll that runs out with no wake, under a healthy LISTEN session, answers with no second
   * read. CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED=true; default off. */
  environmentReloadQuiet?: boolean;
  /** direct-github-v1: a creator-only workspace's worker that advertises it gets config.directGithub and answers its
   * owner's PR reads on the read socket with its own GitHub token. CLOUD_V2_DIRECT_GITHUB_ENABLED=true; default off. */
  directGithub?: boolean;
  /** history-cadence-v1: a worker that advertises it gets config.historyCadence "turn-30s" (a running turn's server copy at
   * most once per 30 s plus boundaries). CLOUD_V2_HISTORY_CADENCE=default|conductor; default "default". */
  historyCadence?: "default" | "conductor";
  /** messages.range answers `{ tail }` (the latest rows from one read) and history replies advertise `historyTail: 1`,
   * so a desktop fills a cold chat cache in one read. CLOUD_V2_HISTORY_TAIL_RANGE=true; default off. */
  historyTailRange?: boolean;
  /** history-gzip-v1: a worker that advertises it gets config.historyGzip and may send history batches gzipped (inflated
   * under the same byte cap). CLOUD_V2_HISTORY_GZIP_ENABLED=true; default off. */
  historyGzip?: boolean;
  /** checkout-upstream-v1: workers report their branch's upstream head, so a push becomes a catalog hint.
   * CLOUD_V2_CHECKOUT_UPSTREAM_ENABLED=true; default off. */
  checkoutUpstream?: boolean;
  /** R2 for new active boots that advertise it; off only with CLOUD_V2_MESSAGE_AUTHORITY_ENABLED=false. */
  messageAuthority?: boolean;
  /** Retries a stop's failed checkpoint on a fork of the stopped VM. Enable
   * only once forking a stopped VM is qualified on the deployment's Boat account. */
  checkpointRetry?: boolean;
  /** CLOUD_V2_FREE_STARTS_ONLY_ENABLED limits unattended Boat starts. */
  freeStartsOnly?: boolean;
  /** CLOUD_V2_CLEAN_MACHINES_ENABLED accepts true, false (default), or comma-separated organization UUIDs.
   * The shared base has no organization. Existing machines keep their environment on resume. */
  cleanMachines?: CleanMachinePolicy;
  /** CLOUD_V2_LARGE_MACHINES_ENABLED missing or false keeps today's Boat requests.
   * A comma-separated organization UUID list grows members and shrinks previously confirmed large machines outside it.
   * [] shrinks the last large machines at their next wake. */
  largeMachines?: false | ReadonlySet<string>;
  /** CLOUD_V2_FAILED_HEAL_ENABLED, on unless "false": recoverable failed workspaces are moved to stopped without a start. */
  failedHeal?: boolean;
  /** CLOUD_V2_WAKE_BREAKER_ENABLED, on unless "false": creates and wakes failing the same way across workspaces are
   * held and retried instead of failed, with one alert. */
  wakeBreaker?: boolean;
  /** CLOUD_V2_SILENT_WORKER_STOP_ENABLED=true; default off: a running workspace whose worker went silent with a message
   * waiting or a turn begun is stopped as an idle one is (cloud/lifecycle.ts CLOUD_V2_SILENT_WORKER_MS). */
  silentWorkerStop?: boolean;
  /** Optional evidence that a live turn is progressing, independent of machine or person activity. */
  agentProgress?: boolean;
  /** CLOUD_V2_WORKER_WATCHDOG_ENABLED=true; default off: runtime installs add a root timer that restarts a worker whose
   * heartbeat stopped advancing (cloud/runtime.ts WORKER_WATCHDOG_SERVICE); off removes it on each VM's next install. */
  workerWatchdog?: boolean;
  /** Creates return before their GitHub checks, which the lifecycle runs
   * before any VM exists. CLOUD_V2_ASYNC_CREATE_ENABLED=false keeps every
   * create synchronous; unset means enabled. */
  asyncCreate?: boolean;
  /** Ready copies (cloud/ready-copies.ts), CLOUD_V2_READY_COPIES_ENABLED=true. Default off: off,
   * Cloud Computer builds install every repository and creates clone as before.
   * On, a build makes the base only (runtime, Git LFS, install script), each
   * repository gets a stopped machine cloned and set up from it, and creates
   * fork that machine, falling back to the direct clone when none is ready. */
  readyCopies?: boolean;
  botsEnabled?: boolean;
  /** Before a ready copy is promoted, read its checkouts back through one throwaway fork of its archive,
   * CLOUD_V2_READY_COPY_VERIFY_FORK=true. Default off. */
  readyCopyVerifyFork?: boolean;
  /** Retention (cloud/lifecycle.ts), CLOUD_V2_RETENTION_ENABLED=true. Default off: off,
   * stop, checkpoint, wake, archive and delete behave as before. On, a stop
   * uploads nothing: it switches the worker service off and probes for work not
   * on GitHub, and about an hour later a smaller backup (no agent sessions or
   * chat attachments) is taken on a fork of the stopped VM, only when the probe
   * found work or could not tell. Every retention clock starts when it first
   * applies to a workspace, never from history. */
  retention?: boolean;
  /** CLOUD_V2_SMALL_BACKUP_ENABLED. Reserved for the isolated v2 writer. No lifecycle caller yet. */
  smallBackup?: boolean;
  /** CLOUD_V2_SLEEP_RULES_ENABLED. Keep off until the shorter idle timeout and wake controls ship together. */
  sleepRules?: boolean;
  /** CLOUD_V2_FAST_WAKE_ENABLED. Shorter retries, a wake that starts its worker before it switches services
   * on, and for a plain wake one command on the stored address. */
  fastWake?: boolean;
  /** CLOUD_V2_INSTALLED_RUNTIMES_ENABLED. Admit recent, compatible channel releases already on disk at wake. */
  installedRuntimes?: boolean;
  /** Cloud in each user's Personal organization, for Pro (cloud_organization_enabled, 0262),
   * CLOUD_V2_PERSONAL_CLOUD_ENABLED=true. Every transaction sets app.cloud_personal to match
   * (db-context.ts); nothing is written. Default off: no Personal organization has cloud, as
   * before. On, cloud there follows the owner's Pro, read live; turning it off takes effect at once. */
  personalCloud?: boolean;
  /** CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR: retention's cap on backup forks begun per hour
   * across the deployment (1-200). Unset uses the lifecycle's default of 20. */
  backupForksPerHour?: number;
  /** CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR / _PER_DAY: the shared budget of maintenance machine
   * starts (10-day wakes and backup forks) against Boat's creation-request limits; unset uses 20 and 120. */
  maintenancePerHour?: number;
  maintenancePerDay?: number;
  /** CLOUD_V2_AUTOMATIC_BASE_PER_HOUR / _PER_DAY: automatic base builds that start a machine (ready copies, no shared
   * base or an install script), beside retention's maintenance budget; a create waiting on one is never held back.
   * Unset uses 4 and 30 (computer.ts CLOUD_V2_AUTOMATIC_BASE_BUDGET). */
  automaticBasePerHour?: number;
  automaticBasePerDay?: number;
  /** CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED. Reuse healthy images across worker releases for up to a week. */
  weeklyBaseRefresh?: boolean;
  /** CLOUD_V2_REPAIR_MISSING_BASES_ENABLED. Otherwise only observe and report confirmed losses. */
  repairMissingBases?: boolean;
  /** CLOUD_V2_SHARED_BASE_SNAPSHOT when it names a snapshot: the Boat named snapshot organizations
   * without an install script start from when ready copies are on. Unset (or off),
   * each organization builds its own base. */
  sharedBaseSnapshot?: string;
  /** CLOUD_V2_SHARED_BASE_SNAPSHOT read as an override of the shared base the builder makes
   * (cloud/shared-base.ts): a name pins that snapshot, off turns the shared base off; null when unset. */
  sharedBaseOverride?: CloudV2SharedBaseOverride | null;
  /** Execution token verdicts served from memory (cloud/execution/authorization-cache.ts). Default off. */
  executionAuthCache?: "off" | "shadow" | "on";
  /** CLOUD_V2_DEVICE_EVENTS_PUSH: a device events stream reads the database on hints, not on every heartbeat
   * (cloud/local-commands/routes.ts). Default off. */
  deviceEventsPush?: boolean;
  /** Worker session verdicts for environment-reload (cloud/worker-session-cache.ts). CLOUD_V2_WORKER_SESSION_CACHE; default off. */
  workerSessionCache?: "off" | "shadow" | "on";
  /** Tests only: the worker session cache's deliveryProof beat interval (default 10 s, shared by the listener). */
  workerSessionHeartbeatMs?: number;
  /** Proxy-token verdicts for the creator's model proxy (cloud/authority-revision-cache.ts). CLOUD_V2_AUTHORITY_REVISION_CACHE;
   * default off. */
  authorityRevisionCache?: "off" | "shadow" | "on";
  /** Relay app-room authority verdicts (cloud/app-access-cache.ts). CLOUD_V2_APP_ACCESS_CACHE; default off. */
  appAccessCache?: "off" | "shadow" | "on";
  /** CLOUD_V2_DEVICE_PRESENCE_RENEW: with deviceEventsPush, a stream renews required presence with one keyed write
   * instead of its full snapshot (cloud/local-commands/routes.ts). Default off. */
  devicePresenceRenew?: boolean;
  /** CLOUD_V2_DEVICE_PRESENCE_LEASE: a device stream is held by this process's lease (cloud/process-lease.ts), so its
   * presence needs no per-connection renewal. Default off. */
  devicePresenceLease?: boolean;
  /** CLOUD_V2_DEVICE_TOKEN_HANDOFF: with devicePresenceLease, a held device stream ending at its token's end skips its close
   * write; the Mac's reopen rewrites the row (cloud/local-commands/routes.ts). Default off. */
  deviceTokenHandoff?: boolean;
  /** CLOUD_V2_DEVICE_SYNC_HINTS: a device stream that opts in sends `sync` for each forwarded change of its Mac's
   * connections (device-sync-hints-v1), so the Mac rereads them only then. Default off. */
  deviceSyncHints?: boolean;
  /** CLOUD_V2_DEVICE_HELD_HEARTBEAT: with devicePresenceLease, an opted-in desktop whose stream the lease holds is told to
   * heartbeat every 30 minutes instead of 5. Default off. */
  deviceHeldHeartbeat?: boolean;
  /** CLOUD_V2_DEVICE_PAIRING: paired machines (cloud/local-commands/machines.ts). Default off. */
  devicePairing?: boolean;
  /** CLOUD_V2_DEVICE_COMMANDS: with devicePairing, a local command may name a paired machine (`device`), whose own key
   * claims it (cloud/local-commands/requests.ts). Default off. */
  deviceCommands?: boolean;
  /** Commands an agent runs in another Cloud workspace of the same person; only with deviceCommands. */
  workspaceCommands?: boolean;
  /** CLOUD_V2_AGENT_HANDOVERS: an agent in a Cloud workspace hands work to one on its person's computer
   * (remote-hosts/handovers.ts); only with REMOTE_MACHINES_ENABLED. Default off. */
  agentHandovers?: boolean;
  /** CLOUD_V2_AGENT_HANDOVER_RESULTS: a chat goes on by itself once that work is over (remote-hosts/handover-results.ts).
   * Default on; only with agentHandovers. */
  agentHandoverResults?: boolean;
  /** CLOUD_V2_FILE_LINKS: server-side file links between a person's personal workspaces (cloud/file-links).
   * Default off: no routes, no runner and no query. */
  fileLinks?: boolean;
  /** CLOUD_V2_RELAY_CLIENT_LEASE: a relay app client's runtime admission is held by this process's lease
   * (cloud/runtime-handoff-store.ts), so the relay's 30 s renewal writes nothing. Default off. */
  relayClientLease?: boolean;
  /** Finish the stop when Boat archives a running VM on its own (cloud/provider-stop.ts). Default off. */
  providerStopRecovery?: "off" | "observe" | "on";
  /** CLOUD_V2_RUNTIME_LIVE_UPDATES: a running worker may move to a newer pin in place (cloud/runtime-adoption.ts).
   * Off, a pin reaches a VM only when it is created or woken. Default on. */
  runtimeLiveUpdates?: boolean;
  /** How long after start a replica waits before async creates. Defaults to
   * one lifecycle scan interval, or none on the development channel. */
  asyncCreateDelayMs?: number;
  boat: BoatCredentials;
  /** https:// origin of the API service; agents reach the model proxy here. */
  apiUrl: string;
  /** wss:// origin of the realtime service; the Mac app connects here. */
  realtimeUrl: string;
  workerSigningKey: string;
  workerSigningKeyPrevious?: string;
  /** The ordinary channel runtime pin and its storage. */
  runtime: { sha256: string; release?: RuntimeRelease; previousSha256?: string; store: CloudStorage };
  previewCheckpoints?: PreviewCloudStorage;
  runtimeCanary?: RuntimeCanaryPolicy;
};

function machineOrganizations(name: string, value: string, choices: string): ReadonlySet<string> {
  const organizations = z.array(z.uuid()).safeParse(value.split(",").map(id => id.trim()));
  if (!organizations.success) throw new Error(`Invalid environment: ${name} must be ${choices} or a comma-separated list of organization UUIDs`);
  return new Set(organizations.data);
}

function largeMachinePolicy(raw: string | undefined): false | ReadonlySet<string> {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "false") return false;
  if (value === "[]") return new Set();
  return machineOrganizations("CLOUD_V2_LARGE_MACHINES_ENABLED", value, "false, []");
}

function cleanMachinePolicy(raw: string | undefined): CleanMachinePolicy {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "false") return false;
  if (value === "true") return true;
  return machineOrganizations("CLOUD_V2_CLEAN_MACHINES_ENABLED", value, "true, false");
}

function loadCloudV2Config(env: NodeJS.ProcessEnv, channel: string, development: DevelopmentIdentity | undefined, routerProof?: string): CloudV2Config | null {
  const enabled = env.CLOUD_V2_ENABLED?.trim().toLowerCase();
  if (enabled !== "true") {
    if (enabled && enabled !== "false") throw new Error("Invalid environment: CLOUD_V2_ENABLED must be true or false");
    return null;
  }
  const apiKey = env.BOAT_API_KEY?.trim();
  const billingOrg = env.BOAT_BILLING_ORG?.trim();
  const preview = development && "kind" in development && development.kind === "preview" ? development : undefined;
  let boat: BoatCredentials;
  if (preview) {
    const proof = env.ZEROS_PREVIEW_BOAT_PROOF ?? "";
    if (channel !== "development" || !/^[0-9a-f]{64}$/.test(proof) || apiKey || billingOrg)
      throw new Error("Invalid environment: preview Boat requires the lease credential");
    boat = { preview: { id: preview.id, proof } };
  } else {
    if (env.ZEROS_PREVIEW_BOAT_PROOF) throw new Error("Invalid environment: unexpected preview Boat credential");
    if (!apiKey) throw new Error("Invalid environment: CLOUD_V2_ENABLED requires BOAT_API_KEY");
    boat = { apiKey, ...(billingOrg ? { billingOrg } : {}) };
  }
  const promptOutbox = env.CLOUD_V2_PROMPT_OUTBOX_ENABLED?.trim().toLowerCase();
  if (promptOutbox && !["true", "false"].includes(promptOutbox)) throw new Error("Invalid environment: CLOUD_V2_PROMPT_OUTBOX_ENABLED must be true or false");
  const accountStream = env.CLOUD_V2_ACCOUNT_STREAM_ENABLED?.trim().toLowerCase();
  if (accountStream && !["true", "false"].includes(accountStream)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_ENABLED must be true or false");
  const teamDetailOneTransaction = env.CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION?.trim().toLowerCase();
  if (teamDetailOneTransaction && !["true", "false"].includes(teamDetailOneTransaction)) throw new Error("Invalid environment: CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION must be true or false");
  const teamChangeParts = env.CLOUD_V2_TEAM_CHANGE_PARTS?.trim().toLowerCase();
  if (teamChangeParts && !["true", "false"].includes(teamChangeParts)) throw new Error("Invalid environment: CLOUD_V2_TEAM_CHANGE_PARTS must be true or false");
  const accountStreamDelta = env.CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED?.trim().toLowerCase();
  if (accountStreamDelta && !["true", "false"].includes(accountStreamDelta)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED must be true or false");
  const accountStreamLive = env.CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED?.trim().toLowerCase();
  if (accountStreamLive && !["true", "false"].includes(accountStreamLive)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED must be true or false");
  const accountStreamWakes = env.CLOUD_V2_ACCOUNT_STREAM_WAKES?.trim().toLowerCase();
  if (accountStreamWakes && !["off", "shadow", "on"].includes(accountStreamWakes)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_WAKES must be off, shadow or on");
  const accountStreamRenew = env.CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED?.trim().toLowerCase();
  const accountStreamReauth = env.CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED?.trim().toLowerCase();
  if (accountStreamReauth && !["true", "false"].includes(accountStreamReauth)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED must be true or false");
  const accountStreamTopics = env.CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED?.trim().toLowerCase();
  if (accountStreamTopics && !["true", "false"].includes(accountStreamTopics)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED must be true or false");
  const deployDrain = env.CLOUD_V2_DEPLOY_DRAIN_ENABLED?.trim().toLowerCase();
  if (deployDrain && !["true", "false"].includes(deployDrain)) throw new Error("Invalid environment: CLOUD_V2_DEPLOY_DRAIN_ENABLED must be true or false");
  const deviceTopic = env.CLOUD_V2_DEVICE_TOPIC_ENABLED?.trim().toLowerCase();
  if (deviceTopic && !["true", "false"].includes(deviceTopic)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_TOPIC_ENABLED must be true or false");
  if (accountStreamRenew && !["true", "false"].includes(accountStreamRenew)) throw new Error("Invalid environment: CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED must be true or false");
  const directTerminals = env.CLOUD_V2_DIRECT_TERMINALS_ENABLED?.trim().toLowerCase();
  if (directTerminals && !["true", "false"].includes(directTerminals)) throw new Error("Invalid environment: CLOUD_V2_DIRECT_TERMINALS_ENABLED must be true or false");
  const actorCommits = env.CLOUD_V2_ACTOR_COMMITS_ENABLED?.trim().toLowerCase();
  if (actorCommits && !["true", "false"].includes(actorCommits)) throw new Error("Invalid environment: CLOUD_V2_ACTOR_COMMITS_ENABLED must be true or false");
  const directDesign = env.CLOUD_V2_DIRECT_DESIGN_ENABLED?.trim().toLowerCase();
  if (directDesign && !["true", "false"].includes(directDesign)) throw new Error("Invalid environment: CLOUD_V2_DIRECT_DESIGN_ENABLED must be true or false");
  const directReads = env.CLOUD_V2_DIRECT_READS_ENABLED?.trim().toLowerCase();
  if (directReads && !["true", "false"].includes(directReads)) throw new Error("Invalid environment: CLOUD_V2_DIRECT_READS_ENABLED must be true or false");
  const directGrantLife = env.CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED?.trim().toLowerCase();
  if (directGrantLife && !["true", "false"].includes(directGrantLife)) throw new Error("Invalid environment: CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED must be true or false");
  const syncRepositories = env.CLOUD_V2_SYNC_REPOSITORIES_ENABLED?.trim().toLowerCase();
  if (syncRepositories && !["true", "false"].includes(syncRepositories)) throw new Error("Invalid environment: CLOUD_V2_SYNC_REPOSITORIES_ENABLED must be true or false");
  const environmentReloadQuiet = env.CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED?.trim().toLowerCase();
  if (environmentReloadQuiet && !["true", "false"].includes(environmentReloadQuiet)) throw new Error("Invalid environment: CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED must be true or false");
  const directGithub = env.CLOUD_V2_DIRECT_GITHUB_ENABLED?.trim().toLowerCase();
  if (directGithub && !["true", "false"].includes(directGithub)) throw new Error("Invalid environment: CLOUD_V2_DIRECT_GITHUB_ENABLED must be true or false");
  const historyCadence = env.CLOUD_V2_HISTORY_CADENCE?.trim().toLowerCase();
  if (historyCadence && !["default", "conductor"].includes(historyCadence)) throw new Error("Invalid environment: CLOUD_V2_HISTORY_CADENCE must be default or conductor");
  const historyTailRange = env.CLOUD_V2_HISTORY_TAIL_RANGE?.trim().toLowerCase();
  if (historyTailRange && !["true", "false"].includes(historyTailRange)) throw new Error("Invalid environment: CLOUD_V2_HISTORY_TAIL_RANGE must be true or false");
  const historyGzip = env.CLOUD_V2_HISTORY_GZIP_ENABLED?.trim().toLowerCase();
  if (historyGzip && !["true", "false"].includes(historyGzip)) throw new Error("Invalid environment: CLOUD_V2_HISTORY_GZIP_ENABLED must be true or false");
  const checkoutUpstream = env.CLOUD_V2_CHECKOUT_UPSTREAM_ENABLED?.trim().toLowerCase();
  if (checkoutUpstream && !["true", "false"].includes(checkoutUpstream)) throw new Error("Invalid environment: CLOUD_V2_CHECKOUT_UPSTREAM_ENABLED must be true or false");
  const messageAuthority = env.CLOUD_V2_MESSAGE_AUTHORITY_ENABLED?.trim().toLowerCase();
  if (messageAuthority && !["true", "false"].includes(messageAuthority)) throw new Error("Invalid environment: CLOUD_V2_MESSAGE_AUTHORITY_ENABLED must be true or false");
  const cleanMachines = cleanMachinePolicy(env.CLOUD_V2_CLEAN_MACHINES_ENABLED);
  const freeStartsOnly = env.CLOUD_V2_FREE_STARTS_ONLY_ENABLED?.trim().toLowerCase();
  if (freeStartsOnly && !["true", "false"].includes(freeStartsOnly)) throw new Error("Invalid environment: CLOUD_V2_FREE_STARTS_ONLY_ENABLED must be true or false");
  const checkpointRetry = env.CLOUD_V2_CHECKPOINT_RETRY_ENABLED?.trim().toLowerCase();
  if (checkpointRetry && !["true", "false"].includes(checkpointRetry)) throw new Error("Invalid environment: CLOUD_V2_CHECKPOINT_RETRY_ENABLED must be true or false");
  const failedHeal = env.CLOUD_V2_FAILED_HEAL_ENABLED?.trim().toLowerCase();
  if (failedHeal && !["true", "false"].includes(failedHeal)) throw new Error("Invalid environment: CLOUD_V2_FAILED_HEAL_ENABLED must be true or false");
  const wakeBreaker = env.CLOUD_V2_WAKE_BREAKER_ENABLED?.trim().toLowerCase();
  if (wakeBreaker && !["true", "false"].includes(wakeBreaker)) throw new Error("Invalid environment: CLOUD_V2_WAKE_BREAKER_ENABLED must be true or false");
  const agentProgress = env.CLOUD_V2_AGENT_PROGRESS_ENABLED?.trim().toLowerCase();
  if (agentProgress && !["true", "false"].includes(agentProgress))
    throw new Error("Invalid environment: CLOUD_V2_AGENT_PROGRESS_ENABLED must be true or false");
  const silentWorkerStop = env.CLOUD_V2_SILENT_WORKER_STOP_ENABLED?.trim().toLowerCase();
  if (silentWorkerStop && !["true", "false"].includes(silentWorkerStop))
    throw new Error("Invalid environment: CLOUD_V2_SILENT_WORKER_STOP_ENABLED must be true or false");
  const workerWatchdog = env.CLOUD_V2_WORKER_WATCHDOG_ENABLED?.trim().toLowerCase();
  if (workerWatchdog && !["true", "false"].includes(workerWatchdog))
    throw new Error("Invalid environment: CLOUD_V2_WORKER_WATCHDOG_ENABLED must be true or false");
  const asyncCreate = env.CLOUD_V2_ASYNC_CREATE_ENABLED?.trim().toLowerCase();
  if (asyncCreate && !["true", "false"].includes(asyncCreate)) throw new Error("Invalid environment: CLOUD_V2_ASYNC_CREATE_ENABLED must be true or false");
  const bots = env.CLOUD_V2_BOTS_ENABLED?.trim().toLowerCase();
  if (bots && !["true", "false"].includes(bots)) throw new Error("Invalid environment: CLOUD_V2_BOTS_ENABLED must be true or false");
  const repairMissingBases = env.CLOUD_V2_REPAIR_MISSING_BASES_ENABLED?.trim().toLowerCase();
  if (repairMissingBases && !["true", "false"].includes(repairMissingBases)) throw new Error("Invalid environment: CLOUD_V2_REPAIR_MISSING_BASES_ENABLED must be true or false");
  const readyCopies = env.CLOUD_V2_READY_COPIES_ENABLED?.trim().toLowerCase();
  if (readyCopies && !["true", "false"].includes(readyCopies)) throw new Error("Invalid environment: CLOUD_V2_READY_COPIES_ENABLED must be true or false");
  const readyCopyVerifyFork = env.CLOUD_V2_READY_COPY_VERIFY_FORK?.trim().toLowerCase();
  if (readyCopyVerifyFork && !["true", "false"].includes(readyCopyVerifyFork)) throw new Error("Invalid environment: CLOUD_V2_READY_COPY_VERIFY_FORK must be true or false");
  const personalCloud = env.CLOUD_V2_PERSONAL_CLOUD_ENABLED?.trim().toLowerCase();
  if (personalCloud && !["true", "false"].includes(personalCloud)) throw new Error("Invalid environment: CLOUD_V2_PERSONAL_CLOUD_ENABLED must be true or false");
  const installedRuntimes = env.CLOUD_V2_INSTALLED_RUNTIMES_ENABLED?.trim().toLowerCase();
  if (installedRuntimes && !["true", "false"].includes(installedRuntimes))
    throw new Error("Invalid environment: CLOUD_V2_INSTALLED_RUNTIMES_ENABLED must be true or false");
  const fastWake = env.CLOUD_V2_FAST_WAKE_ENABLED?.trim().toLowerCase();
  if (fastWake && !["true", "false"].includes(fastWake)) throw new Error("Invalid environment: CLOUD_V2_FAST_WAKE_ENABLED must be true or false");
  const sleepRules = env.CLOUD_V2_SLEEP_RULES_ENABLED?.trim().toLowerCase();
  if (sleepRules && !["true", "false"].includes(sleepRules)) throw new Error("Invalid environment: CLOUD_V2_SLEEP_RULES_ENABLED must be true or false");
  const smallBackup = env.CLOUD_V2_SMALL_BACKUP_ENABLED?.trim().toLowerCase();
  if (smallBackup && !["true", "false"].includes(smallBackup)) throw new Error("Invalid environment: CLOUD_V2_SMALL_BACKUP_ENABLED must be true or false");
  const retention = env.CLOUD_V2_RETENTION_ENABLED?.trim().toLowerCase();
  if (retention && !["true", "false"].includes(retention)) throw new Error("Invalid environment: CLOUD_V2_RETENTION_ENABLED must be true or false");
  const maintenanceLimit = (name: string, max: number): number | undefined => {
    const value = env[name]?.trim();
    if (!value) return undefined;
    if (!/^\d{1,4}$/.test(value) || Number(value) < 1 || Number(value) > max) throw new Error(`Invalid environment: ${name} must be an integer from 1 to ${max}`);
    return Number(value);
  };
  const maintenancePerHour = maintenanceLimit("CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR", 720);
  const maintenancePerDay = maintenanceLimit("CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY", 9999);
  const automaticBasePerHour = maintenanceLimit("CLOUD_V2_AUTOMATIC_BASE_PER_HOUR", 720);
  const automaticBasePerDay = maintenanceLimit("CLOUD_V2_AUTOMATIC_BASE_PER_DAY", 9999);
  const backupForks = env.CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR?.trim();
  if (backupForks && (!/^\d{1,3}$/.test(backupForks) || Number(backupForks) < 1 || Number(backupForks) > 200))
    throw new Error("Invalid environment: CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR must be an integer from 1 to 200");
  const weeklyBaseRefresh = env.CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED?.trim().toLowerCase();
  if (weeklyBaseRefresh && !["true", "false"].includes(weeklyBaseRefresh)) throw new Error("Invalid environment: CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED must be true or false");
  const sharedBaseSetting = env.CLOUD_V2_SHARED_BASE_SNAPSHOT?.trim() || undefined;
  if (sharedBaseSetting && sharedBaseSetting !== "off" && sharedBaseSetting !== "auto" && !/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(sharedBaseSetting))
    throw new Error("Invalid environment: CLOUD_V2_SHARED_BASE_SNAPSHOT must be a Boat snapshot name, off or auto");
  const sharedBaseSnapshot = sharedBaseSetting === "off" || sharedBaseSetting === "auto" ? undefined : sharedBaseSetting;
  // Zeros Internal makes a preview no copy: a project's workspaces then check out directly. Its Bots need the setting off (below).
  if (preview && ((readyCopies === "true" && bots === "true") || (sharedBaseSetting && sharedBaseSetting !== "off")))
    throw new Error("Invalid environment: preview Boat takes Bots or ready copies, not both, and the shared base off");
  const sharedBaseOverride: CloudV2SharedBaseOverride | null = preview || sharedBaseSetting === "off" ? { kind: "off" }
    : sharedBaseSetting === "auto" ? { kind: "auto" } : sharedBaseSetting ? { kind: "name", name: sharedBaseSetting } : null;
  const executionAuthCache = env.CLOUD_V2_EXECUTION_AUTH_CACHE?.trim().toLowerCase() || "off";
  if (!["off", "shadow", "on"].includes(executionAuthCache)) throw new Error("Invalid environment: CLOUD_V2_EXECUTION_AUTH_CACHE must be off, shadow or on");
  const deviceEventsPush = env.CLOUD_V2_DEVICE_EVENTS_PUSH?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceEventsPush)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_EVENTS_PUSH must be off or on");
  const workerSessionCache = env.CLOUD_V2_WORKER_SESSION_CACHE?.trim().toLowerCase() || "off";
  if (!["off", "shadow", "on"].includes(workerSessionCache)) throw new Error("Invalid environment: CLOUD_V2_WORKER_SESSION_CACHE must be off, shadow or on");
  const authorityRevisionCache = env.CLOUD_V2_AUTHORITY_REVISION_CACHE?.trim().toLowerCase() || "off";
  if (!["off", "shadow", "on"].includes(authorityRevisionCache)) throw new Error("Invalid environment: CLOUD_V2_AUTHORITY_REVISION_CACHE must be off, shadow or on");
  const appAccessCache = env.CLOUD_V2_APP_ACCESS_CACHE?.trim().toLowerCase() || "off";
  if (!["off", "shadow", "on"].includes(appAccessCache)) throw new Error("Invalid environment: CLOUD_V2_APP_ACCESS_CACHE must be off, shadow or on");
  const devicePresenceRenew = env.CLOUD_V2_DEVICE_PRESENCE_RENEW?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(devicePresenceRenew)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_PRESENCE_RENEW must be off or on");
  const devicePresenceLease = env.CLOUD_V2_DEVICE_PRESENCE_LEASE?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(devicePresenceLease)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_PRESENCE_LEASE must be off or on");
  const deviceTokenHandoff = env.CLOUD_V2_DEVICE_TOKEN_HANDOFF?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceTokenHandoff)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_TOKEN_HANDOFF must be off or on");
  const deviceSyncHints = env.CLOUD_V2_DEVICE_SYNC_HINTS?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceSyncHints)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_SYNC_HINTS must be off or on");
  const deviceTopicHeartbeat = env.CLOUD_V2_DEVICE_TOPIC_HEARTBEAT?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceTopicHeartbeat)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_TOPIC_HEARTBEAT must be off or on");
  const deviceHeldHeartbeat = env.CLOUD_V2_DEVICE_HELD_HEARTBEAT?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceHeldHeartbeat)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_HELD_HEARTBEAT must be off or on");
  const devicePairing = env.CLOUD_V2_DEVICE_PAIRING?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(devicePairing)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_PAIRING must be off or on");
  const deviceCommands = env.CLOUD_V2_DEVICE_COMMANDS?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(deviceCommands)) throw new Error("Invalid environment: CLOUD_V2_DEVICE_COMMANDS must be off or on");
  const workspaceCommands = env.CLOUD_V2_WORKSPACE_COMMANDS?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(workspaceCommands)) throw new Error("Invalid environment: CLOUD_V2_WORKSPACE_COMMANDS must be off or on");
  const agentHandovers = env.CLOUD_V2_AGENT_HANDOVERS?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(agentHandovers)) throw new Error("Invalid environment: CLOUD_V2_AGENT_HANDOVERS must be off or on");
  const agentHandoverResults = env.CLOUD_V2_AGENT_HANDOVER_RESULTS?.trim().toLowerCase() || "on";
  if (!["off", "on"].includes(agentHandoverResults)) throw new Error("Invalid environment: CLOUD_V2_AGENT_HANDOVER_RESULTS must be off or on");
  const fileLinks = env.CLOUD_V2_FILE_LINKS?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(fileLinks)) throw new Error("Invalid environment: CLOUD_V2_FILE_LINKS must be off or on");
  const relayClientLease = env.CLOUD_V2_RELAY_CLIENT_LEASE?.trim().toLowerCase() || "off";
  if (!["off", "on"].includes(relayClientLease)) throw new Error("Invalid environment: CLOUD_V2_RELAY_CLIENT_LEASE must be off or on");
  const providerStopRecovery = env.CLOUD_V2_PROVIDER_STOP_RECOVERY?.trim().toLowerCase() || "off";
  if (!["off", "observe", "on"].includes(providerStopRecovery)) throw new Error("Invalid environment: CLOUD_V2_PROVIDER_STOP_RECOVERY must be off, observe or on");
  const runtimeLiveUpdates = env.CLOUD_V2_RUNTIME_LIVE_UPDATES?.trim().toLowerCase() || "on";
  if (!["off", "on"].includes(runtimeLiveUpdates)) throw new Error("Invalid environment: CLOUD_V2_RUNTIME_LIVE_UPDATES must be off or on");
  const actingUserDefault = env.ZEROS_CLOUD_ACTING_USER_DEFAULT?.trim();
  if (actingUserDefault && !["0", "1"].includes(actingUserDefault)) throw new Error("Invalid environment: ZEROS_CLOUD_ACTING_USER_DEFAULT must be 0 or 1");
  const teamOwnership = readCloudTeamOwnership(env.ZEROS_CLOUD_TEAM_OWNERSHIP);
  const basePath = preview ? `/p/${preview.slot}/${preview.lease}` : "";
  const origin = (name: string, protocol: "https:" | "wss:") => {
    const raw = env[name]?.trim();
    const invalid = () => new Error(`Invalid environment: ${name} must be a ${protocol}// ${preview ? "base URL for this preview lease" : "origin"}`);
    let url: URL;
    try { url = new URL(raw ?? ""); } catch { throw invalid(); }
    const local = protocol === "wss:" ? url.protocol === "ws:" : url.protocol === "http:";
    if ((url.protocol !== protocol && !(!preview && local && ["localhost", "127.0.0.1"].includes(url.hostname))) ||
        url.pathname.replace(/\/+$/, "") !== basePath ||
        url.search || url.hash || url.username || url.password)
      throw invalid();
    return trimmedBase(url);
  };
  const sha256 = env.CLOUD_V2_RUNTIME_SHA256?.trim() ?? "";
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error("Invalid environment: CLOUD_V2_RUNTIME_SHA256 must name a published worker runtime");
  // The release keeps the pin it replaced; a wake may start it from disk. Clearing it withdraws that permission.
  const previousSha256 = env.CLOUD_V2_RUNTIME_PREVIOUS_SHA256?.trim() || undefined;
  if (previousSha256 !== undefined && !/^[0-9a-f]{64}$/.test(previousSha256))
    throw new Error("Invalid environment: CLOUD_V2_RUNTIME_PREVIOUS_SHA256 must name a published worker runtime");
  const required = (name: string) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`Invalid environment: CLOUD_V2_ENABLED requires ${name}`);
    return value;
  };
  const endpoint = required("CLOUD_V2_RUNTIME_STORE_ENDPOINT");
  if (!endpoint.startsWith("https://")) throw new Error("Invalid environment: CLOUD_V2_RUNTIME_STORE_ENDPOINT must be https");
  const storage = { endpoint, bucket: required("CLOUD_V2_RUNTIME_STORE_BUCKET") };
  const previewStore = (purpose: "runtime" | "checkpoints") => {
    if (!preview || !routerProof) throw new Error("Missing verified preview storage identity");
    return { ...storage, credentialProvider: previewStorageCredentials(preview, routerProof, purpose) };
  };
  const workerSigningKey = required("CLOUD_V2_WORKER_SIGNING_KEY"), previous = env.CLOUD_V2_WORKER_SIGNING_KEY_PREVIOUS?.trim();
  const workerSigner = new CloudV2WorkerSigner(workerSigningKey, previous);
  if (env.CLOUD_V2_RUNTIME_CANARY_PRIVATE_KEY) throw new Error("Invalid environment: the API must not receive a runtime canary signing key");
  const runtimeCanary = loadRuntimeCanaryPolicy(env.CLOUD_V2_RUNTIME_CANARY_CONFIG, channel);
  const workerPublicKeys = new Set(workerSigner.publicKeys.map(key => createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64")));
  if (runtimeCanary?.keys.some(key => workerPublicKeys.has(key.publicKey))) throw new Error("Invalid environment: runtime canaries require a dedicated signing key");
  const release = loadRuntimeRelease(env.CLOUD_V2_RUNTIME_RELEASE_METADATA);
  return {
    boat,
    promptOutbox: promptOutbox === "true",
    accountStream: accountStream === "true",
    accountStreamDelta: accountStreamDelta === "true",
    teamDetailOneTransaction: teamDetailOneTransaction === "true",
    teamChangeParts: teamChangeParts === "true",
    accountStreamLive: accountStreamLive === "true",
    accountStreamRenew: accountStreamRenew === "true",
    accountStreamReauth: accountStreamReauth === "true",
    accountStreamTopics: accountStreamTopics === "true",
    deployDrain: deployDrain === "true",
    deviceTopic: deviceTopic === "true",
    deviceTopicHeartbeat: deviceTopicHeartbeat === "on",
    accountStreamWakes: accountStreamWakes === "shadow" || accountStreamWakes === "on" ? accountStreamWakes : "off",
    directTerminals: directTerminals === "true",
    directDesign: directDesign === "true",
    actorCommits: actorCommits === "true",
    directReads: directReads === "true",
    directGrantLife: directGrantLife === "true",
    syncRepositories: syncRepositories === "true",
    environmentReloadQuiet: environmentReloadQuiet === "true",
    directGithub: directGithub === "true",
    historyCadence: historyCadence === "conductor" ? "conductor" : "default",
    historyTailRange: historyTailRange === "true",
    historyGzip: historyGzip === "true",
    checkoutUpstream: checkoutUpstream === "true",
    messageAuthority: messageAuthority !== "false",
    checkpointRetry: checkpointRetry === "true",
    freeStartsOnly: freeStartsOnly === "true",
    cleanMachines,
    largeMachines: largeMachinePolicy(env.CLOUD_V2_LARGE_MACHINES_ENABLED),
    failedHeal: failedHeal !== "false",
    wakeBreaker: wakeBreaker !== "false",
    agentProgress: agentProgress === "true",
    silentWorkerStop: silentWorkerStop === "true",
    workerWatchdog: workerWatchdog === "true",
    repairMissingBases: repairMissingBases === "true",
    readyCopies: readyCopies === "true",
    // Leased Dev previews support projectless parents only, with ready copies and shared bases off.
    botsEnabled: bots === "true" && (readyCopies === "true" || !!preview),
    ...(readyCopyVerifyFork === "true" ? { readyCopyVerifyFork: true } : {}),
    retention: retention === "true",
    smallBackup: smallBackup === "true",
    fastWake: fastWake === "true",
    installedRuntimes: installedRuntimes === "true",
    sleepRules: sleepRules === "true",
    personalCloud: personalCloud === "true",
    ...(backupForks ? { backupForksPerHour: Number(backupForks) } : {}),
    ...(maintenancePerHour ? { maintenancePerHour } : {}), ...(maintenancePerDay ? { maintenancePerDay } : {}),
    ...(automaticBasePerHour ? { automaticBasePerHour } : {}), ...(automaticBasePerDay ? { automaticBasePerDay } : {}),
    ...(sharedBaseSnapshot ? { sharedBaseSnapshot } : {}),
    weeklyBaseRefresh: weeklyBaseRefresh === "true",
    sharedBaseOverride,
    asyncCreate: asyncCreate !== "false",
    executionAuthCache: executionAuthCache as "off" | "shadow" | "on",
    deviceEventsPush: deviceEventsPush === "on",
    workerSessionCache: workerSessionCache as "off" | "shadow" | "on",
    authorityRevisionCache: authorityRevisionCache as "off" | "shadow" | "on",
    appAccessCache: appAccessCache as "off" | "shadow" | "on",
    devicePresenceRenew: devicePresenceRenew === "on",
    devicePresenceLease: devicePresenceLease === "on",
    deviceTokenHandoff: deviceTokenHandoff === "on",
    deviceSyncHints: deviceSyncHints === "on",
    deviceHeldHeartbeat: deviceHeldHeartbeat === "on",
    devicePairing: devicePairing === "on",
    deviceCommands: deviceCommands === "on",
    workspaceCommands: workspaceCommands === "on",
    agentHandovers: agentHandovers === "on",
    agentHandoverResults: agentHandoverResults === "on",
    fileLinks: fileLinks === "on",
    relayClientLease: relayClientLease === "on",
    providerStopRecovery: providerStopRecovery as "off" | "observe" | "on",
    runtimeLiveUpdates: runtimeLiveUpdates === "on",
    actingUserDefault: actingUserDefault === "1",
    teamOwnership,
    workerSigningKey, ...(previous ? { workerSigningKeyPrevious: previous } : {}),
    apiUrl: origin("CLOUD_V2_API_URL", "https:"),
    realtimeUrl: origin("CLOUD_V2_REALTIME_URL", "wss:"),
    ...(runtimeCanary ? { runtimeCanary } : {}),
    ...(preview ? { previewCheckpoints: previewStore("checkpoints") } : {}),
    runtime: { sha256, ...(release ? { release } : {}), ...(previousSha256 && previousSha256 !== sha256 ? { previousSha256 } : {}), store: preview ? previewStore("runtime") : {
      ...storage,
      accessKeyId: required("CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID"), secretAccessKey: required("CLOUD_V2_RUNTIME_STORE_SECRET_ACCESS_KEY"),
    } },
  };
}

function validatedServiceUrl(
  raw: string,
  name: string,
  options: { allowPath: boolean },
): string {
  const url = new URL(raw);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (!options.allowPath && url.pathname !== "/")
  ) {
    throw new Error(
      `Invalid environment: ${name} must be a credential-free HTTPS ${
        options.allowPath ? "base URL" : "origin"
      }`,
    );
  }
  return url.toString().replace(/\/+$/, "");
}

/** The realtime service origin engines dial for the uplink: a
 * credential-free HTTPS/WSS origin, normalized to `wss`. */
function validatedBrowserUrl(
  raw: string,
  name: string,
  nodeEnv: string,
): string {
  const url = new URL(raw);
  const devLoopback =
    nodeEnv !== "production" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "localhost");
  if (
    (url.protocol !== "https:" && !devLoopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `Invalid environment: ${name} must use HTTPS (or dev loopback HTTP) and contain no credentials, query, or fragment`,
    );
  }
  return url.toString();
}

function validatedAuthUrl(raw: string, name: string, nodeEnv: string): string {
  const value = raw.trim();
  const url = new URL(value);
  const devLoopback =
    nodeEnv !== "production" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "localhost");
  if (
    (url.protocol !== "https:" && !devLoopback) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `Invalid environment: ${name} must use HTTPS (or dev loopback HTTP) and contain no credentials, query, or fragment`,
    );
  }
  // The issuer is an exact JWT string contract, including trailing slashes.
  // Preserve the operator-provided spelling after URL validation.
  return value;
}

function requiredAuthValue(value: string | undefined, name: string): string {
  const normalized = value?.trim();
  if (!normalized) {
    throw new Error(`Invalid environment: ${name} is required`);
  }
  return normalized;
}

function validatedAppOrigin(
  value: string,
  nodeEnv: string,
  name = "APP_ORIGIN",
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid environment: ${name} must be an exact origin`);
  }
  const devLoopback =
    nodeEnv !== "production" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "localhost");
  if (
    (url.protocol !== "https:" && !devLoopback) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `Invalid environment: ${name} must be an HTTPS origin (or dev loopback HTTP) with no path, credentials, query, or fragment`,
    );
  }
  return url.origin;
}

function loadInviteLinkBase(
  raw: string | undefined,
  appOrigin: string,
  nodeEnv: string,
): string {
  const candidate = raw?.trim() || `${appOrigin}/invite`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(
      "Invalid environment: INVITE_LINK_BASE must be an exact /invite URL",
    );
  }
  const devLoopback =
    nodeEnv !== "production" &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "localhost");
  if (
    (url.protocol !== "https:" && !devLoopback) ||
    url.username ||
    url.password ||
    url.pathname.replace(/\/+$/, "") !== "/invite" ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      "Invalid environment: INVITE_LINK_BASE must use HTTPS (or dev loopback HTTP) and be an exact, credential-free /invite URL with no query or fragment",
    );
  }
  if (url.origin !== appOrigin) {
    throw new Error(
      "Invalid environment: INVITE_LINK_BASE must use the exact APP_ORIGIN",
    );
  }
  return `${url.origin}/invite`;
}

function loadWorkOSBackendConfig(
  env: z.infer<typeof EnvSchema>,
  appOrigin: string | null,
): WorkOSBackendConfig {
  if (appOrigin === null) {
    throw new Error("Invalid environment: APP_ORIGIN is required");
  }
  return {
    appOrigin,
    opsOrigin: env.OPS_ORIGIN
      ? validatedAppOrigin(env.OPS_ORIGIN, env.NODE_ENV, "OPS_ORIGIN")
      : null,
    apiKey: requiredAuthValue(env.WORKOS_API_KEY, "WORKOS_API_KEY"),
    cookiePassword: requiredAuthValue(
      env.WORKOS_COOKIE_PASSWORD,
      "WORKOS_COOKIE_PASSWORD",
    ),
    webhookSecret: requiredAuthValue(
      env.WORKOS_WEBHOOK_SECRET,
      "WORKOS_WEBHOOK_SECRET",
    ),
  };
}

function validateWorkOSOriginSeparation(
  auth: AuthBackendConfig,
  backend: Pick<WorkOSBackendConfig, "appOrigin" | "opsOrigin">,
): void {
  let audienceOrigin: string | null = null;
  try {
    audienceOrigin = new URL(auth.audience).origin;
  } catch {
    // OAuth audiences may be non-URL identifiers. Hosted Zeros environments
    // apply their stricter exact-audience matrix below.
  }
  if (audienceOrigin === backend.appOrigin) {
    throw new Error(
      "Invalid environment: APP_ORIGIN and the WorkOS API audience must use separate origins",
    );
  }
  if (backend.opsOrigin === backend.appOrigin) {
    throw new Error(
      "Invalid environment: OPS_ORIGIN and APP_ORIGIN must be separate origins",
    );
  }
  if (audienceOrigin !== null && audienceOrigin === backend.opsOrigin) {
    throw new Error(
      "Invalid environment: OPS_ORIGIN and the WorkOS API audience must use separate origins",
    );
  }
}

function loadAuthConfig(env: z.infer<typeof EnvSchema>): AuthBackendConfig {
  const issuerValues = requiredAuthValue(env.AUTH_ISSUER, "AUTH_ISSUER")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (issuerValues.length !== 1) {
    throw new Error(
      "Invalid environment: AUTH_ISSUER must contain exactly one issuer",
    );
  }
  const webClientId = requiredAuthValue(
    env.AUTH_WEB_CLIENT_ID,
    "AUTH_WEB_CLIENT_ID",
  );
  const desktopClientId = requiredAuthValue(
    env.AUTH_DESKTOP_CLIENT_ID,
    "AUTH_DESKTOP_CLIENT_ID",
  );
  if (webClientId === desktopClientId) {
    throw new Error(
      "Invalid environment: AUTH_WEB_CLIENT_ID and AUTH_DESKTOP_CLIENT_ID must be different",
    );
  }
  return {
    provider: "workos",
    issuer: validatedAuthUrl(issuerValues[0]!, "AUTH_ISSUER", env.NODE_ENV),
    jwksUrl: validatedAuthUrl(
      requiredAuthValue(env.AUTH_JWKS_URL, "AUTH_JWKS_URL"),
      "AUTH_JWKS_URL",
      env.NODE_ENV,
    ),
    audience: env.AUTH_AUDIENCE,
    webClientId,
    desktopClientId,
  };
}

function configurePhoneApplications(
  auth: AuthBackendConfig,
  raw: { AUTH_IOS_CLIENT_ID?: string | undefined; AUTH_ANDROID_CLIENT_ID?: string | undefined },
  channel: Config["deploymentChannel"],
  workos: WorkOSBackendConfig | null,
  diagnostics: ConfigDiagnostics,
): AuthBackendConfig {
  if (!workos || channel === "development") {
    for (const name of ["AUTH_IOS_CLIENT_ID", "AUTH_ANDROID_CLIENT_ID"] as const) {
      if (raw[name]?.trim()) diagnostics.warn(`[config] ${name} is ignored outside the Alpha or Production WorkOS service`);
    }
    return auth;
  }
  const { iosClientId, androidClientId } = phoneClientIds(
    { iosClientId: raw.AUTH_IOS_CLIENT_ID, androidClientId: raw.AUTH_ANDROID_CLIENT_ID }, auth.webClientId, auth.desktopClientId);
  const alpha = channel === "alpha";
  const withIos: AuthBackendConfig = iosClientId ? { ...auth, iosClientId, iosScheme: alpha ? "zeros-ios-alpha" : "zeros-ios" } : auth;
  return androidClientId ? { ...withIos, androidClientId, androidScheme: alpha ? "zeros-android-alpha" : "zeros-android" } : withIos;
}

/** A refresh-binding key problem in an official deployment. It fails the boot
 *  so `/healthz` keeps the previous deployment serving; disabling GitHub
 *  instead would strand every connected desktop. */
class RefreshBindingKeyError extends Error {}

function parseRefreshBindingKeys(
  e: z.infer<typeof GithubEnvSchema>,
): Pick<GithubBackendConfig, "refreshBindingKeys" | "currentRefreshBindingKeyVersion" | "refreshBindingKeysDedicated"> {
  const keys: Record<number, string> = {};
  const add = (version: number, secret: unknown, name: string) => {
    // The same rule GITHUB_REFRESH_BINDING_SECRET always had, so a key that
    // signs today's bindings can never newly fail to load.
    if (typeof secret !== "string" || secret.length < 16)
      throw new RefreshBindingKeyError(`${name} must be at least 16 characters`);
    if (keys[version] !== undefined && keys[version] !== secret)
      throw new RefreshBindingKeyError(`conflicting refresh-binding key version ${version}`);
    keys[version] = secret;
  };
  if (e.GITHUB_REFRESH_BINDING_KEYS_JSON) {
    let document: unknown;
    try { document = JSON.parse(e.GITHUB_REFRESH_BINDING_KEYS_JSON); }
    catch { throw new RefreshBindingKeyError("GITHUB_REFRESH_BINDING_KEYS_JSON must be a JSON object"); }
    if (!document || typeof document !== "object" || Array.isArray(document) ||
      Object.keys(document).length < 1 || Object.keys(document).length > 32)
      throw new RefreshBindingKeyError("GITHUB_REFRESH_BINDING_KEYS_JSON must contain 1-32 key versions");
    for (const [version, secret] of Object.entries(document)) {
      if (!/^[1-9][0-9]{0,4}$/.test(version) || Number(version) > 65_535)
        throw new RefreshBindingKeyError("refresh-binding key versions must be integers from 1 through 65535");
      add(Number(version), secret, `GITHUB_REFRESH_BINDING_KEYS_JSON.${version}`);
    }
  }
  if (e.GITHUB_REFRESH_BINDING_SECRET) add(1, e.GITHUB_REFRESH_BINDING_SECRET, "GITHUB_REFRESH_BINDING_SECRET");
  const versions = Object.keys(keys).map(Number);
  if (versions.length === 0)
    return { refreshBindingKeys: { 1: e.GITHUB_APP_CLIENT_SECRET }, currentRefreshBindingKeyVersion: 1, refreshBindingKeysDedicated: false };
  const current = e.GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION ?? (versions.length === 1 ? versions[0]! : null);
  if (current === null)
    throw new RefreshBindingKeyError("GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION is required for a multi-version keyring");
  if (keys[current] === undefined)
    throw new RefreshBindingKeyError("GITHUB_REFRESH_BINDING_CURRENT_KEY_VERSION is not present in the keyring");
  return { refreshBindingKeys: keys, currentRefreshBindingKeyVersion: current, refreshBindingKeysDedicated: true };
}

/** Resolve the optional GitHub App block. Throws so `loadConfig` can turn the
 *  reason into a warning; only an official deployment's refresh-binding key
 *  problem fails the boot. */
function parseGithubConfig(
  env: NodeJS.ProcessEnv,
  options: { official: boolean },
): GithubBackendConfig {
  const parsed = GithubEnvSchema.safeParse(env);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    const bindingKeyIssue = parsed.error.issues.some((i) =>
      String(i.path[0]).startsWith("GITHUB_REFRESH_BINDING_"));
    throw options.official && bindingKeyIssue
      ? new RefreshBindingKeyError(message)
      : new Error(message);
  }
  const e = parsed.data;
  let bindingKeys: ReturnType<typeof parseRefreshBindingKeys>;
  try {
    bindingKeys = parseRefreshBindingKeys(e);
  } catch (error) {
    if (options.official && error instanceof RefreshBindingKeyError) throw error;
    throw new Error(error instanceof Error ? error.message : String(error));
  }
  if (options.official && !bindingKeys.refreshBindingKeysDedicated)
    throw new RefreshBindingKeyError(
      "GITHUB_REFRESH_BINDING_SECRET or GITHUB_REFRESH_BINDING_KEYS_JSON is required; " +
        "seed it with the value that signs today's bindings (GITHUB_APP_CLIENT_SECRET when no binding key was set)",
    );
  const privateKey = e.GITHUB_APP_PRIVATE_KEY?.includes("\\n")
    ? e.GITHUB_APP_PRIVATE_KEY.replaceAll("\\n", "\n").trim()
    : e.GITHUB_APP_PRIVATE_KEY?.trim();
  return {
    appId: e.GITHUB_APP_ID,
    clientId: e.GITHUB_APP_CLIENT_ID,
    clientSecret: e.GITHUB_APP_CLIENT_SECRET,
    ...(privateKey ? { privateKey } : {}),
    ...bindingKeys,
    appSlug: e.GITHUB_APP_SLUG,
    oauthCallbackUrl: validatedBrowserUrl(
      e.GITHUB_OAUTH_CALLBACK_URL,
      "GITHUB_OAUTH_CALLBACK_URL",
      e.NODE_ENV,
    ),
    completionPageUrl: validatedBrowserUrl(
      e.GITHUB_COMPLETION_PAGE_URL,
      "GITHUB_COMPLETION_PAGE_URL",
      e.NODE_ENV,
    ),
    webBaseUrl: validatedServiceUrl(
      e.GITHUB_WEB_BASE_URL,
      "GITHUB_WEB_BASE_URL",
      { allowPath: false },
    ),
    apiBaseUrl: validatedServiceUrl(
      e.GITHUB_API_BASE_URL,
      "GITHUB_API_BASE_URL",
      { allowPath: true },
    ),
    variantKey: "github.com",
    desktopSchemes: ["zeros", "zeros-alpha", "zeros-dev"],
    accountConnection: e.GITHUB_ACCOUNT_CONNECTION_ENABLED === "true",
  };
}

type ConfigDiagnostics = Pick<Console, "error" | "warn">;

function parseFeedbackMap(
  raw: string | undefined,
  name: string,
  diagnostics: ConfigDiagnostics,
): Readonly<Partial<Record<FeedbackType, string>>> {
  if (!raw?.trim()) return {};
  try {
    const parsed = z.record(z.string(), z.string().trim().min(1)).parse(JSON.parse(raw));
    const unknown = Object.keys(parsed).filter(
      (key) =>
        key !== "issue" &&
        !FEEDBACK_TYPES.includes(key as (typeof FEEDBACK_TYPES)[number]),
    );
    if (unknown.length > 0) {
      diagnostics.error(
        `[config] ${name} ignores unknown feedback types: ${unknown.join(", ")}`,
      );
    }
    const normalized: Partial<Record<FeedbackType, string>> = {};
    for (const type of FEEDBACK_TYPES) {
      const value = parsed[type];
      if (value) normalized[type] = value;
    }
    if (parsed.issue) {
      diagnostics.warn(
        `[config] ${name} maps legacy "issue" to "bug"; update the variable to use "bug".`,
      );
      normalized.bug ??= parsed.issue;
    }
    return normalized;
  } catch (error) {
    diagnostics.error(
      `[config] ${name} is invalid and feedback tagging is DISABLED: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return {};
  }
}

function loadFeedbackConfig(
  env: NodeJS.ProcessEnv,
  diagnostics: ConfigDiagnostics,
): FeedbackBackendConfig | null {
  const intercomKeys = [
    "INTERCOM_TOKEN",
    "INTERCOM_REGION",
    "INTERCOM_ADMIN_ID",
    "INTERCOM_TAG_IDS",
    "INTERCOM_APP_ID",
  ] as const;
  const intercomSupplied = intercomKeys.filter(
    (key) => (env[key] ?? "").trim().length > 0,
  );
  const intercomToken = env.INTERCOM_TOKEN?.trim();
  let intercom: FeedbackBackendConfig["intercom"] = null;
  if (intercomToken) {
    const region = (env.INTERCOM_REGION?.trim().toLowerCase() ||
      "us") as string;
    if (region === "us" || region === "eu" || region === "au") {
      const adminId = env.INTERCOM_ADMIN_ID?.trim() || null;
      const tagIds = parseFeedbackMap(env.INTERCOM_TAG_IDS, "INTERCOM_TAG_IDS", diagnostics);
      if (
        (adminId && Object.keys(tagIds).length === 0) ||
        (!adminId && Object.keys(tagIds).length > 0)
      ) {
        diagnostics.error(
          "[config] Intercom feedback tags require BOTH INTERCOM_ADMIN_ID and INTERCOM_TAG_IDS; conversations remain enabled without tags.",
        );
      }
      intercom = {
        token: intercomToken,
        region,
        adminId,
        tagIds,
        appId: env.INTERCOM_APP_ID?.trim() || null,
      };
    } else {
      diagnostics.error(
        `[config] Intercom feedback is DISABLED — INTERCOM_REGION must be us, eu, or au (received ${JSON.stringify(region)}).`,
      );
    }
  } else if (intercomSupplied.length > 0) {
    diagnostics.error(
      "[config] Intercom feedback is DISABLED — INTERCOM_TOKEN is missing.",
    );
  }

  const linearKey = env.LINEAR_API_KEY?.trim();
  const linearTeam = env.LINEAR_TEAM_ID?.trim();
  const linearSupplied = [
    "LINEAR_API_KEY",
    "LINEAR_TEAM_ID",
    "LINEAR_LABEL_IDS",
  ].filter((key) => (env[key] ?? "").trim().length > 0);
  let linear: FeedbackBackendConfig["linear"] = null;
  if (linearKey && linearTeam) {
    linear = {
      apiKey: linearKey,
      teamId: linearTeam,
      labelIds: parseFeedbackMap(env.LINEAR_LABEL_IDS, "LINEAR_LABEL_IDS", diagnostics),
    };
  } else if (linearSupplied.length > 0) {
    diagnostics.error(
      "[config] Linear feedback is DISABLED — LINEAR_API_KEY and LINEAR_TEAM_ID must both be set.",
    );
  }

  let posthogProjectUrl: string | null = null;
  if (env.POSTHOG_PROJECT_URL?.trim()) {
    try {
      posthogProjectUrl = validatedServiceUrl(
        env.POSTHOG_PROJECT_URL.trim(),
        "POSTHOG_PROJECT_URL",
        { allowPath: true },
      );
    } catch (error) {
      diagnostics.error(
        `[config] POSTHOG_PROJECT_URL is ignored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return intercom || linear ? { intercom, linear, posthogProjectUrl } : null;
}

const HOSTED_ENVIRONMENTS = {
  alpha: {
    audience: "https://api-alpha.zeros.build",
    appOrigin: "https://app-alpha.zeros.build",
    opsOrigin: "https://ops-alpha.zeros.build",
    branch: "main",
  },
  production: {
    audience: "https://api.zeros.build",
    appOrigin: "https://app.zeros.build",
    opsOrigin: "https://ops.zeros.build",
    branch: "release/",
  },
} as const;

function validateRailwayEnvironment(
  env: NodeJS.ProcessEnv,
  audience: string,
  appOrigin: string,
  inviteLinkBase: string,
  opsOrigin: string | null,
  selfHosted: boolean,
): void {
  // Railway injects these values. Local processes and non-Railway hosts have no
  // project id and intentionally skip this deployment-topology assertion.
  if (!env.RAILWAY_PROJECT_ID) return;
  // This branch has already passed the stricter workspace/source/database
  // contract. Release names cannot enter it, even when the Dev flag is set.
  if (env.ZEROS_DEV_ENVIRONMENT === "hosted" || env.ZEROS_DEV_ENVIRONMENT === "preview") {
    developmentIdentity(env);
    return;
  }
  // Public templates use installer-owned WorkOS credentials and Railway
  // domains, so the Zeros-hosted channel matrix does not apply. This opt-out
  // is explicit; official deployments keep the fail-closed assertions below.
  if (selfHosted) return;
  const name = (env.RAILWAY_ENVIRONMENT_NAME ?? "").trim().toLowerCase();
  const expected =
    HOSTED_ENVIRONMENTS[name as keyof typeof HOSTED_ENVIRONMENTS];
  if (!expected) {
    throw new Error(
      "Invalid environment: Railway environment must be named alpha or production",
    );
  }
  if (audience !== expected.audience) {
    throw new Error(
      `Invalid environment: AUTH_AUDIENCE must be ${expected.audience} in Railway ${name}`,
    );
  }
  if (appOrigin !== expected.appOrigin) {
    throw new Error(
      `Invalid environment: APP_ORIGIN must be ${expected.appOrigin} in Railway ${name}`,
    );
  }
  if (opsOrigin !== expected.opsOrigin) {
    throw new Error(
      `Invalid environment: OPS_ORIGIN must be ${expected.opsOrigin} in Railway ${name}`,
    );
  }
  const expectedInviteLinkBase = `${expected.appOrigin}/invite`;
  if (inviteLinkBase !== expectedInviteLinkBase) {
    throw new Error(
      `Invalid environment: INVITE_LINK_BASE must be ${expectedInviteLinkBase} in Railway ${name}`,
    );
  }
  const branch = (env.RAILWAY_GIT_BRANCH ?? "").trim();
  if (!branch) {
    throw new Error(
      `Invalid environment: Railway ${name} requires a Git-connected deployment with RAILWAY_GIT_BRANCH metadata`,
    );
  }
  const validReleaseBranch = /^release\/\d+\.\d+\.\d+$/.test(branch);
  if (name === "alpha" ? branch !== expected.branch : !validReleaseBranch) {
    throw new Error(
      `Invalid environment: Railway ${name} cannot deploy Git branch ${JSON.stringify(
        branch,
      )}; expected ${name === "alpha" ? "main" : "release/X.Y.Z"}`,
    );
  }
}

function traceExportUrl(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT must be a URL"); }
  const privateHttp = url.protocol === "http:" &&
    (url.hostname.endsWith(".railway.internal") || url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if ((url.protocol !== "https:" && !privateHttp) || url.username || url.password || url.search || url.hash)
    throw new Error("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT must be https (or http on a Railway private host) without credentials or a query");
  return url.toString();
}

/** Null for one that isn't `<number>:<64 hex characters>`, separated by commas. The caller's refusal never repeats it. */
function numberedSecrets(value: string): DirectorySecret[] | null {
  const secrets = value.split(",").map(part => /^([1-9][0-9]{0,5}):([0-9a-f]{64})$/.exec(part.trim()));
  return secrets.every(match => match !== null) ? secrets.map(match => ({ sequence: Number(match[1]), secret: Buffer.from(match[2]!, "hex") })) : null;
}

function loadRelaySecrets(value: string): DirectorySecret[] {
  const secrets = numberedSecrets(/^[0-9a-f]{64}$/.test(value) ? `1:${value}` : value);
  if (!secrets) throw new Error("Invalid environment: REMOTE_RELAY_SECRET must be 64 hex characters, or <number>:<64 hex characters> separated by commas");
  if (secrets.some(({ sequence }, index) => index ? sequence <= secrets[index - 1]!.sequence : sequence !== 1))
    throw new Error("Invalid environment: REMOTE_RELAY_SECRET must begin with number 1, which stays, and end with the newest");
  return secrets;
}

function loadRemoteMachines(env: NodeJS.ProcessEnv, channel: Config["deploymentChannel"], previewProof: string | undefined): Config["remoteMachines"] {
  const enabled = env.REMOTE_MACHINES_ENABLED?.trim().toLowerCase() || "off";
  if (!["off", "on", "paused"].includes(enabled)) throw new Error("Invalid environment: REMOTE_MACHINES_ENABLED must be off, on or paused");
  if (enabled === "off") return undefined;
  const whom = env.REMOTE_MACHINES_FOR?.trim().toLowerCase() || "staff";
  if (whom !== "staff" && whom !== "everyone") throw new Error("Invalid environment: REMOTE_MACHINES_FOR must be staff or everyone");
  const relay = env.REMOTE_RELAY_SECRET?.trim(), said = { ...(env.REMOTE_MANY_DEVICES === "1" && { manyDevices: true as const }), ...(enabled === "paused" && { paused: true as const }), ...(whom === "everyone" && { everyone: true as const }) };
  if (channel === "development" && relay !== undefined) throw new Error("Invalid environment: REMOTE_RELAY_SECRET is for Alpha and Production only");
  const relaySecrets = channel === "development" ? undefined : loadRelaySecrets(relay ?? "");
  const configured = env.REMOTE_DIRECTORY_SECRETS?.trim();
  // A preview has one secret; the signer derives this key from it under its own label.
  if (!configured && previewProof) return { secrets: [{ sequence: 1, secret: Buffer.from(previewProof, "hex") }], ...said };
  const secrets = numberedSecrets(configured ?? "");
  if (!secrets) throw new Error("Invalid environment: REMOTE_DIRECTORY_SECRETS must be <number>:<64 hex characters>, separated by commas");
  return { secrets, ...(relaySecrets && { relaySecrets }), ...(relaySecrets && env.REMOTE_USAGE_ENABLED === "on" && { countUsage: true as const, ...(env.REMOTE_USAGE_SLOW === "on" && { slowUsage: true as const }) }), ...said };
}

function loadPreviewGithub(env: NodeJS.ProcessEnv, channel: Config["deploymentChannel"], development: DevelopmentIdentity | undefined,
  remoteMachines: Config["remoteMachines"]): Config["previewGithub"] {
  const proof = env.ZEROS_PREVIEW_GITHUB_PROOF;
  if (proof === undefined) return undefined;
  const preview = development && "kind" in development && development.kind === "preview" ? development : undefined;
  if (channel !== "development" || !preview) throw new Error("Invalid environment: ZEROS_PREVIEW_GITHUB_PROOF is for Zeros Dev previews only");
  const app = GithubEnvSchema.pick({ GITHUB_APP_ID: true, GITHUB_APP_CLIENT_ID: true }).safeParse(env);
  if (!/^[0-9a-f]{64}$/.test(proof) || !remoteMachines || !app.success || env.GITHUB_APP_CLIENT_SECRET || env.GITHUB_APP_PRIVATE_KEY)
    throw new Error("Invalid environment: ZEROS_PREVIEW_GITHUB_PROOF requires enrolled hosts and the public GitHub App ids, without its secrets");
  return { id: preview.id, proof, appId: app.data.GITHUB_APP_ID, clientId: app.data.GITHUB_APP_CLIENT_ID };
}

const RETIRED_RAILWAY_ENVIRONMENTS = new Set(["beta"]);

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  diagnostics: ConfigDiagnostics = console,
  options: { migrationOnly?: boolean } = {},
): Config {
  const development = developmentIdentity(env);
  const routerProof = previewRouterProof(env);
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const missing = parsed.error.issues
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid environment: ${missing}`);
  }
  const e = parsed.data;
  const channel = (env.RAILWAY_ENVIRONMENT_NAME ?? "development").trim().toLowerCase();
  // A retired release name must not fall through to Development (and Ops).
  if (RETIRED_RAILWAY_ENVIRONMENTS.has(channel))
    throw new Error(`Invalid environment: the "${channel}" Railway environment is retired`);
  const deploymentChannel = channel === "alpha" || channel === "production" ? channel : "development";
  const cloudChannel = cloudWorkspaceChannelEnabled(deploymentChannel);
  const drive = driveSettings(env);
  const remoteMachines = loadRemoteMachines(env, deploymentChannel, routerProof);
  const previewGithub = loadPreviewGithub(env, deploymentChannel, development, remoteMachines);
  validateDatabaseConnections(e);
  const migrationRole = validateMigrationRole(e.DATABASE_MIGRATION_ROLE);
  const baseAuth = loadAuthConfig(e);
  const appOrigin = e.APP_ORIGIN
    ? validatedAppOrigin(e.APP_ORIGIN, e.NODE_ENV)
    : null;
  const preview = development && "kind" in development && development.kind === "preview" ? development : null;
  const workos = preview ? null : loadWorkOSBackendConfig(e, appOrigin);
  const auth = configurePhoneApplications(baseAuth, e, deploymentChannel, workos, diagnostics);
  const proof = env.ZEROS_PREVIEW_WORKOS_PROOF;
  if (preview && (env.WORKOS_API_KEY !== undefined || env.WORKOS_DEV_API_KEY !== undefined)) {
    throw new Error("Invalid environment: Dev preview must not have a WorkOS API key");
  }
  if (preview && !options.migrationOnly && !/^[0-9a-f]{64}$/.test(proof ?? "")) {
    throw new Error("Invalid environment: ZEROS_PREVIEW_WORKOS_PROOF is required");
  }
  const origins = workos ?? { appOrigin: appOrigin!, opsOrigin: null };
  const inviteLinkBase = loadInviteLinkBase(
    e.INVITE_LINK_BASE,
    origins.appOrigin,
    e.NODE_ENV,
  );
  validateWorkOSOriginSeparation(auth, origins);
  validateRailwayEnvironment(
    env,
    e.AUTH_AUDIENCE,
    origins.appOrigin,
    inviteLinkBase,
    origins.opsOrigin,
    e.ZEROS_SELF_HOSTED === "true",
  );

  // An entirely absent App block is normal; report partial or invalid settings
  // while keeping the rest of the control plane available.
  const supplied = GITHUB_REQUIRED_KEYS.filter(
    (key) => (env[key] ?? "").trim().length > 0,
  );
  // Same scope as validateRailwayEnvironment's channel assertions.
  const officialRailway = Boolean(env.RAILWAY_PROJECT_ID) &&
    env.ZEROS_DEV_ENVIRONMENT !== "hosted" && env.ZEROS_DEV_ENVIRONMENT !== "preview" && e.ZEROS_SELF_HOSTED !== "true";
  let github: GithubBackendConfig | null = null;
  if (supplied.length > 0) {
    try {
      github = parseGithubConfig(env, { official: officialRailway });
    } catch (error) {
      if (error instanceof RefreshBindingKeyError)
        throw new Error(`Invalid environment: Railway ${channel} GitHub App: ${error.message}`);
      diagnostics.error(
        "[config] GitHub App sign-in is DISABLED — its configuration is " +
          `incomplete or invalid: ${
            error instanceof Error ? error.message : String(error)
          }. Every other control-plane feature is unaffected; the GitHub ` +
          "routes will answer github_not_configured.",
      );
    }
    if (github && !github.refreshBindingKeysDedicated && env.RAILWAY_PROJECT_ID)
      diagnostics.warn(
        "[config] GitHub refresh bindings are signed with GITHUB_APP_CLIENT_SECRET. " +
          "Set GITHUB_REFRESH_BINDING_SECRET to that value before rotating the client secret, " +
          "or every connected desktop must reconnect.",
      );
  }

  const tracesUrl = traceExportUrl(e.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT);
  return {
    databaseUrl: parseDatabaseTarget(e.DATABASE_URL).toString(),
    ...(e.DATABASE_LISTEN_URL ? {databaseListenUrl: parseDatabaseTarget(e.DATABASE_LISTEN_URL).toString()} : {}),
    databaseMigrationUrl: parseDatabaseTarget(e.DATABASE_MIGRATION_URL ?? e.DATABASE_URL).toString(),
    ...(migrationRole ? {databaseMigrationRole: migrationRole} : {}),
    databaseMigrationsOnBoot: e.DATABASE_MIGRATIONS_ON_BOOT === "true",
    databasePoolMax: e.DATABASE_POOL_MAX,
    organizationPlanOps: e.ORGANIZATION_PLAN_OPS_ENABLED === undefined
      ? deploymentChannel !== "production" : e.ORGANIZATION_PLAN_OPS_ENABLED === "true",
    organizationPlans: readOrganizationPlans(env.ORGANIZATION_PLANS_ENABLED),
    organizationLimits: e.ORGANIZATION_LIMITS,
    processRole: e.CONTROL_PLANE_PROCESS_ROLE,
    shutdownDrainMs: e.CONTROL_PLANE_DRAIN_SECONDS * 1_000,
    workerPollIntervalsMs: loadWorkerPollIntervals(env),
    workerEventScheduling: loadWorkerEventScheduling(env),
    slowRequestLogMs: e.SLOW_REQUEST_LOG_MS,
    signInCache: e.AUTH_SIGN_IN_CACHE,
    sessionVerdicts: e.AUTH_SESSION_VERDICTS,
    mcpBothRun: e.MCP_BOTH_RUN === "on",
    securityEventScopedWakes: e.SECURITY_EVENT_SCOPED_WAKES === "on",
    authEventsPush: e.AUTH_EVENTS_PUSH === "on",
    authEventsResume: e.AUTH_EVENTS_RESUME === "on",
    authEventsCatalogDelivery: e.AUTH_EVENTS_CATALOG_DELIVERY === "on",
    authEventsCatalogScope: e.AUTH_EVENTS_CATALOG_SCOPE === "on",
    authEventsTopic: e.AUTH_EVENTS_TOPIC === "on",
    authEventsTopicQuietRenewal: e.AUTH_EVENTS_TOPIC_QUIET_RENEWAL === "on",
    ...(tracesUrl ? { tracesUrl } : {}),
    traceSampleRatio: e.CONTROL_PLANE_TRACE_SAMPLE_RATIO,
    databaseMaintenanceMode: e.DATABASE_MAINTENANCE_MODE === "true",
    auth,
    workos,
    ...(preview && proof && { previewWorkOS: { id: preview.id, proof, appOrigin: origins.appOrigin } }),
    zerosDevAuth: loadZerosDevAuthConfig(env, deploymentChannel, auth),
    inviteLinkBase,
    port: e.PORT,
    ...(e.HOST ? { host: e.HOST } : {}),
    ...(development ? { development } : {}),
    ...(routerProof ? { previewRouterProof: routerProof } : {}),
    signInNotices: e.SIGN_IN_NOTICES === "on",
    ...(remoteMachines ? { remoteMachines } : {}),
    ...(drive ? { drive } : {}),
    ...(previewGithub ? { previewGithub } : {}),
    isProduction: e.NODE_ENV === "production",
    desktopReleaseLedgerUrl: validateReleaseLedgerUrl(e.DESKTOP_RELEASE_LEDGER_URL),
    iosMinimumVersion: auth.iosScheme ? validateMinimumVersion("IOS_MINIMUM_VERSION", e.IOS_MINIMUM_VERSION) : null,
    androidMinimumVersion: auth.androidScheme ? validateMinimumVersion("ANDROID_MINIMUM_VERSION", e.ANDROID_MINIMUM_VERSION) : null,
    deploymentChannel,
    github,
    feedback: loadFeedbackConfig(env, diagnostics),
    chatTitleApiKey: e.CHAT_TITLE_OPENAI_API_KEY || null,
    cloudAgentCredentials: cloudChannel ? loadCloudAgentCredentialConfig(env) : null,
    cloudV2: cloudChannel ? loadCloudV2Config(env, deploymentChannel, development, routerProof) : null,
  };
}
