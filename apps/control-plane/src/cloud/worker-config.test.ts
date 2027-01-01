import { retiredSwitches } from "../switches.js";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { CloudV2ControlFrameSchema } from "./contract.js";
import { CloudV2ControlFrameSchema as protocolConfig } from "../../../../packages/protocol/src/cloud-v2-relay.js";
import { expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { workosTestEnv } from "../test-workos-env.js";
const env = {
  DATABASE_URL: "postgres://fixture@localhost/test_worker", DATABASE_MIGRATIONS_ON_BOOT: "false",
  ...workosTestEnv(), AUTH_AUDIENCE: "https://api.example.test", RAILWAY_ENVIRONMENT_NAME: "alpha",
  REMOTE_DIRECTORY_SECRETS: `1:${"ab".repeat(32)}`, REMOTE_RELAY_SECRET: "cd".repeat(32),
  BOAT_API_KEY: "synthetic-unused-key",
  CLOUD_V2_API_URL: "https://api.example.test", CLOUD_V2_REALTIME_URL: "wss://realtime.example.test",
  CLOUD_V2_RUNTIME_SHA256: "a".repeat(64), CLOUD_V2_RUNTIME_STORE_ENDPOINT: "https://storage.example.test",
  CLOUD_V2_RUNTIME_STORE_BUCKET: "test", CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID: "fixture", CLOUD_V2_RUNTIME_STORE_SECRET_ACCESS_KEY: "fixture",
};
it("fails closed when v2 is enabled without a valid worker signing key", () => {
  expect(() => loadConfig(env)).toThrow("CLOUD_V2_WORKER_SIGNING_KEY");
  expect(() => loadConfig({ ...env, CLOUD_V2_WORKER_SIGNING_KEY: "invalid" })).toThrow("Invalid worker signing key");
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  expect(loadConfig({ ...env, CLOUD_V2_WORKER_SIGNING_KEY: key }).cloudV2).toMatchObject({ workerSigningKey: key });
});
// Independent snapshot of the pre-release config and worker polling inputs,
// plus the older token-hold name still set in Alpha. Do not derive it from the log.
const previousSettings = Object.fromEntries(Object.entries({
  "on": `AUTH_EVENTS_CATALOG_DELIVERY AUTH_EVENTS_CATALOG_SCOPE AUTH_EVENTS_PUSH AUTH_EVENTS_RESUME AUTH_EVENTS_TOPIC
    AUTH_EVENTS_TOPIC_QUIET_RENEWAL AUTH_SESSION_VERDICTS AUTH_SIGN_IN_CACHE CLOUD_V2_ACCOUNT_STREAM_WAKES
    CLOUD_V2_AGENT_HANDOVERS CLOUD_V2_AGENT_HANDOVER_RESULTS CLOUD_V2_APP_ACCESS_CACHE
    CLOUD_V2_AUTHORITY_REVISION_CACHE CLOUD_V2_DEVICE_COMMANDS CLOUD_V2_DEVICE_EVENTS_PUSH
    CLOUD_V2_DEVICE_HELD_HEARTBEAT CLOUD_V2_DEVICE_PAIRING CLOUD_V2_DEVICE_PRESENCE_LEASE
    CLOUD_V2_DEVICE_PRESENCE_RENEW CLOUD_V2_DEVICE_SYNC_HINTS CLOUD_V2_DEVICE_TOKEN_HANDOFF
    CLOUD_V2_DEVICE_TOPIC_HEARTBEAT CLOUD_V2_FILE_LINKS CLOUD_V2_RELAY_CLIENT_LEASE CLOUD_V2_WORKER_SESSION_CACHE
    REMOTE_MACHINES_ENABLED REMOTE_USAGE_ENABLED SECURITY_EVENT_SCOPED_WAKES SIGN_IN_NOTICES WORKER_EVENT_SCHEDULING`,
  "false": `CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED CLOUD_V2_ACTOR_COMMITS_ENABLED CLOUD_V2_CHECKPOINT_RETRY_ENABLED
    CLOUD_V2_READY_COPY_VERIFY_FORK CLOUD_V2_REPAIR_MISSING_BASES_ENABLED CLOUD_V2_SMALL_BACKUP_ENABLED CLOUD_V2_SYNC_REPOSITORIES_ENABLED
    CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED`,
  "true": `CLOUD_V2_ACCOUNT_STREAM_ENABLED CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED
    CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED CLOUD_V2_AGENT_PROGRESS_ENABLED
    CLOUD_V2_ASYNC_CREATE_ENABLED CLOUD_V2_BOTS_ENABLED CLOUD_V2_CHECKOUT_UPSTREAM_ENABLED
    CLOUD_V2_CLEAN_MACHINES_ENABLED CLOUD_V2_DEPLOY_DRAIN_ENABLED CLOUD_V2_DEVICE_TOPIC_ENABLED
    CLOUD_V2_DIRECT_DESIGN_ENABLED CLOUD_V2_DIRECT_GITHUB_ENABLED CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED
    CLOUD_V2_DIRECT_READS_ENABLED CLOUD_V2_DIRECT_TERMINALS_ENABLED CLOUD_V2_ENABLED
    CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED CLOUD_V2_FAILED_HEAL_ENABLED CLOUD_V2_FAST_WAKE_ENABLED
    CLOUD_V2_FREE_STARTS_ONLY_ENABLED CLOUD_V2_GITHUB_TOKEN_HOLD_ENABLED CLOUD_V2_HISTORY_GZIP_ENABLED
    CLOUD_V2_HISTORY_TAIL_RANGE CLOUD_V2_INSTALLED_RUNTIMES_ENABLED CLOUD_V2_MESSAGE_AUTHORITY_ENABLED
    CLOUD_V2_PERSONAL_CLOUD_ENABLED CLOUD_V2_PROMPT_OUTBOX_ENABLED CLOUD_V2_READY_COPIES_ENABLED
    CLOUD_V2_RETENTION_ENABLED CLOUD_V2_SILENT_WORKER_STOP_ENABLED CLOUD_V2_SLEEP_RULES_ENABLED
    CLOUD_V2_TEAM_CHANGE_PARTS CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION CLOUD_V2_WAKE_BREAKER_ENABLED
    CLOUD_V2_WORKER_WATCHDOG_ENABLED GITHUB_ACCOUNT_CONNECTION_ENABLED ORGANIZATION_PLANS_ENABLED
    ORGANIZATION_PLAN_OPS_ENABLED`,
  "shadow": `CLOUD_V2_EXECUTION_AUTH_CACHE`,
  "conductor": `CLOUD_V2_HISTORY_CADENCE`,
  "[]": `CLOUD_V2_LARGE_MACHINES_ENABLED`,
  "observe": `CLOUD_V2_PROVIDER_STOP_RECOVERY`,
  "off": `CLOUD_V2_RUNTIME_LIVE_UPDATES CLOUD_V2_SHARED_BASE_SNAPSHOT CLOUD_V2_WORKSPACE_COMMANDS MCP_BOTH_RUN
    REMOTE_USAGE_SLOW`,
  "note": `ORGANIZATION_LIMITS`,
  "everyone": `REMOTE_MACHINES_FOR`,
  "1": `REMOTE_MANY_DEVICES ZEROS_CLOUD_ACTING_USER_DEFAULT ZEROS_CLOUD_TEAM_OWNERSHIP`,
}).flatMap(([value, names]) => names.split(/\s+/).map(name => [name, value])));

it("includes every former setting in the startup report", () => {
  expect([...retiredSwitches].sort()).toEqual(Object.keys(previousSettings).sort());
});

it.each(["alpha", "production"])("ignores all retired settings in %s, including contradictory and malformed values", channel => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, RAILWAY_ENVIRONMENT_NAME: channel, CLOUD_V2_WORKER_SIGNING_KEY: key };
  const config = loadConfig(base);
  expect(config).toMatchObject({
    shutdownDrainMs: 25_000,
    signInCache: "on", sessionVerdicts: "on", signInNotices: true, mcpBothRun: false, workerEventScheduling: true,
    authEventsPush: true, authEventsResume: true, authEventsCatalogDelivery: true, authEventsCatalogScope: true,
    authEventsTopic: true, authEventsTopicQuietRenewal: true, securityEventScopedWakes: true,
    remoteMachines: { manyDevices: true, everyone: true, countUsage: true, slowUsage: true },
    cloudV2: {
      retention: true, ageRemoval: false, smallBackup: true, fastWake: true, sleepRules: true, installedRuntimes: true,
      cleanMachines: true, largeMachines: "plan", botsEnabled: true, readyCopies: true, sharedBaseOverride: null,
      readyCopyVerifyFork: false, executionAuthCache: "off", providerStopRecovery: "observe", runtimeLiveUpdates: false,
      teamOwnership: true, actingUserDefault: false, agentProgress: true, programActivity: true, agentHandovers: true, agentHandoverResults: true,
      accountStream: true, accountStreamDelta: false, accountStreamRenew: true, accountStreamWakes: "on", accountStreamLive: true,
      accountStreamTopics: true, accountStreamReauth: true, workerWatchdog: true, workerSessionCache: "on", wakeBreaker: true,
      authorityRevisionCache: "on", appAccessCache: "on", silentWorkerStop: true, failedHeal: true, freeStartsOnly: true,
      teamChangeParts: true, teamDetailOneTransaction: true, promptOutbox: true, messageAuthority: true, checkpointRetry: false,
      directDesign: true, directReads: true, directTerminals: true, directGithub: true, directGrantLife: true, fileLinks: true,
      deviceCommands: true, deviceEventsPush: true, deviceHeldHeartbeat: true, devicePairing: true, devicePresenceLease: true,
      devicePresenceRenew: true, deviceSyncHints: true, deviceTokenHandoff: true, deviceTopic: true, deviceTopicHeartbeat: true,
      personalCloud: true, asyncCreate: true, checkoutUpstream: true, relayClientLease: true, environmentReloadQuiet: true,
      deployDrain: true, historyCadence: "conductor", historyGzip: true, historyTailRange: true, actorCommits: false,
      workspaceCommands: false, syncRepositories: false, weeklyBaseRefresh: true, repairMissingBases: true,
    },
  });
  expect(loadConfig({ ...base, ...previousSettings })).toEqual(config);
  for (const value of ["", "nonsense", "false", "off", "0", "1", "on", "true", "shadow", "conductor", "paused", "observe", "note", "everyone"]) {
    const previous = Object.fromEntries([...retiredSwitches].map(name => [name, value]));
    expect(loadConfig({ ...base, ...previous })).toEqual(config);
  }
  expect(() => loadConfig({ ...base, CLOUD_V2_ENABLED: "false", BOAT_API_KEY: undefined })).toThrow("BOAT_API_KEY");
});

it.each([["production", 30], ["alpha", 9], ["development", 9]] as const)(
  "uses the daily maintenance budget for %s unless explicitly set", (channel, budget) => {
    const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    const base = { ...env, RAILWAY_ENVIRONMENT_NAME: channel, CLOUD_V2_WORKER_SIGNING_KEY: key,
      ...(channel === "development" ? { REMOTE_RELAY_SECRET: undefined, REMOTE_DIRECTORY_SECRETS: undefined } : {}) };
    expect(loadConfig(base).cloudV2?.maintenancePerDay).toBe(budget);
    expect(loadConfig({ ...base, CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY: "13" }).cloudV2?.maintenancePerDay).toBe(13);
  });

// Ready copies' automatic bases have their own budget beside maintenance.
it.each([["production", 4, 30], ["alpha", 1, 1], ["development", 4, 30]] as const)(
  "builds automatic bases within %s's own limits unless explicitly set", (channel, perHour, perDay) => {
    const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
    const base = { ...env, RAILWAY_ENVIRONMENT_NAME: channel, CLOUD_V2_WORKER_SIGNING_KEY: key,
      ...(channel === "development" ? { REMOTE_RELAY_SECRET: undefined, REMOTE_DIRECTORY_SECRETS: undefined } : {}) };
    expect(loadConfig(base).cloudV2).toMatchObject({ automaticBasePerHour: perHour, automaticBasePerDay: perDay });
    expect(loadConfig({ ...base, CLOUD_V2_AUTOMATIC_BASE_PER_HOUR: "6" }).cloudV2).toMatchObject({ automaticBasePerHour: 6, automaticBasePerDay: perDay });
    expect(loadConfig({ ...base, CLOUD_V2_AUTOMATIC_BASE_PER_HOUR: "6", CLOUD_V2_AUTOMATIC_BASE_PER_DAY: "48" }).cloudV2)
      .toMatchObject({ automaticBasePerHour: 6, automaticBasePerDay: 48 });
  });

it("keeps maintenance limits bounded and configurable", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).not.toHaveProperty("backupForksPerHour");
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR: "8" }).cloudV2).toMatchObject({ backupForksPerHour: 8 });
  for (const value of ["0", "201", "2.5", "many"])
    expect(() => loadConfig({ ...base, CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR: value })).toThrow("CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR");
  expect(loadConfig(base).cloudV2).not.toHaveProperty("maintenancePerHour");
  expect(loadConfig(base).cloudV2).toHaveProperty("maintenancePerDay", 9);
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR: " 40 ", CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY: "900" }).cloudV2)
    .toMatchObject({ maintenancePerHour: 40, maintenancePerDay: 900 });
  for (const [name, values] of [["CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR", ["0", "721", "2.5", "-1", "many"]],
    ["CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY", ["0", "10000", "1e3", "many"]]] as const)
    for (const value of values) expect(() => loadConfig({ ...base, [name]: value })).toThrow(name);
  for (const value of ["0", "721", "many"]) expect(() => loadConfig({ ...base, CLOUD_V2_AUTOMATIC_BASE_PER_HOUR: value })).toThrow("CLOUD_V2_AUTOMATIC_BASE_PER_HOUR");
});

it("uses only a dedicated public canary key on Alpha and never accepts the worker signing key for that authority", () => {
  const worker = generateKeyPairSync("ed25519"), canary = generateKeyPairSync("ed25519"), previous = generateKeyPairSync("ed25519");
  const key = worker.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const oldKey = previous.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const policy = (pair: typeof worker) => JSON.stringify({ keys: [{ id: "release", publicKey: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64") }],
    fixture: { creatorUserId: randomUUID(), organizationId: randomUUID(), repositoryId: "42" } });
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key, CLOUD_V2_WORKER_SIGNING_KEY_PREVIOUS: oldKey };
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_CANARY_CONFIG: policy(canary) }).cloudV2?.runtimeCanary).toBeDefined();
  for (const pair of [worker, previous]) expect(() => loadConfig({ ...base, CLOUD_V2_RUNTIME_CANARY_CONFIG: policy(pair) })).toThrow("dedicated");
  expect(() => loadConfig({ ...base, CLOUD_V2_RUNTIME_CANARY_PRIVATE_KEY: "synthetic-private-key" })).toThrow("API must not receive");
  for (const channel of ["production"]) expect(() => loadConfig({ ...base, RAILWAY_ENVIRONMENT_NAME: channel, CLOUD_V2_RUNTIME_CANARY_CONFIG: policy(canary) })).toThrow("Alpha-only");
  expect(() => loadConfig({ ...base, RAILWAY_ENVIRONMENT_NAME: "development", REMOTE_RELAY_SECRET: undefined, CLOUD_V2_RUNTIME_CANARY_CONFIG: policy(canary) })).toThrow("Alpha-only");
});
it("reads the release's previous runtime pin only when it is a distinct published digest", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.runtime.previousSha256).toBeUndefined();
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_PREVIOUS_SHA256: "" }).cloudV2?.runtime.previousSha256).toBeUndefined();
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_PREVIOUS_SHA256: "b".repeat(64) }).cloudV2?.runtime.previousSha256).toBe("b".repeat(64));
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_PREVIOUS_SHA256: "a".repeat(64) }).cloudV2?.runtime.previousSha256).toBeUndefined();
  expect(() => loadConfig({ ...base, CLOUD_V2_RUNTIME_PREVIOUS_SHA256: "previous" })).toThrow("CLOUD_V2_RUNTIME_PREVIOUS_SHA256");
});

it("accepts a router path only as a Zeros Dev preview's own base, and origins exactly as before", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ apiUrl: "https://api.example.test", realtimeUrl: "wss://realtime.example.test" });
  expect(loadConfig({ ...base, CLOUD_V2_API_URL: "https://api.example.test/", CLOUD_V2_REALTIME_URL: "wss://realtime.example.test/" }).cloudV2)
    .toMatchObject({ apiUrl: "https://api.example.test", realtimeUrl: "wss://realtime.example.test" });
  for (const apiUrl of ["https://api.example.test/p/zd-1/0123456789ab", "https://api.example.test/p?lease=1",
    "https://api.example.test/p#lease", "https://user@api.example.test/p", "http://api.example.test/p"])
    expect(() => loadConfig({ ...base, CLOUD_V2_API_URL: apiUrl })).toThrow("CLOUD_V2_API_URL");
  const database = new URL("postgresql://aws-eu-central-1-1.pg.psdb.cloud:5432/postgres?sslmode=verify-full");
  database.username = "pscale_api_runtime.zdab12cd34"; database.password = "synthetic-test-password";
  const preview = { ...base, REMOTE_RELAY_SECRET: undefined, REMOTE_DIRECTORY_SECRETS: undefined, BOAT_API_KEY: undefined, ZEROS_PREVIEW_BOAT_PROOF: "c".repeat(64), NODE_ENV: "production", HOST: "0.0.0.0", RAILWAY_PROJECT_ID: "eb9b82dc-f117-48f1-8806-e63e9d2984c6",
    WORKOS_API_KEY: undefined, ZEROS_PREVIEW_WORKOS_PROOF: "d".repeat(64),
    RAILWAY_ENVIRONMENT_NAME: "zd-ab12cd34", DATABASE_URL: database.toString(), DATABASE_MIGRATIONS_ON_BOOT: "false",
    ZEROS_DEV_ENVIRONMENT: "preview", ZEROS_PREVIEW_ID: "ab12cd34", ZEROS_PREVIEW_LEASE: "0123456789ab", ZEROS_PREVIEW_COMMIT: "a".repeat(40), ZEROS_PREVIEW_ROUTER_PROOF: "b".repeat(64), AUTH_PROVIDER: "workos",
    AUTH_AUDIENCE: "https://dev-api.zeros.build", APP_ORIGIN: "https://dev-app.zeros.build", INVITE_LINK_BASE: "https://dev-app.zeros.build/invite",
    CLOUD_V2_API_URL: "https://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab",
    CLOUD_V2_REALTIME_URL: "wss://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab" };
  expect(loadConfig(preview).cloudV2).toMatchObject({ boat: { preview: { id: preview.ZEROS_PREVIEW_ID, proof: preview.ZEROS_PREVIEW_BOAT_PROOF } },
    readyCopies: false, sharedBaseOverride: { kind: "off" } });
  for (const value of ["true", "false", "unexpected"]) {
    expect(loadConfig({ ...preview, CLOUD_V2_READY_COPIES_ENABLED: value, CLOUD_V2_SHARED_BASE_SNAPSHOT: value,
      CLOUD_V2_BOTS_ENABLED: value, CLOUD_V2_FREE_STARTS_ONLY_ENABLED: value }).cloudV2)
      .toMatchObject({ botsEnabled: true, promptOutbox: true, readyCopies: false, largeMachines: false, freeStartsOnly: false, sharedBaseOverride: { kind: "off" } });
  }
  expect(loadConfig({ ...preview, ZEROS_PREVIEW_BOAT_PROOF: undefined }).cloudV2).toBeNull();
  for (const extra of [{ BOAT_API_KEY: "direct-provider-key" }, { BOAT_BILLING_ORG: "team_fixture" }, { ZEROS_PREVIEW_BOAT_PROOF: "" }])
    expect(() => loadConfig({ ...preview, ...extra })).toThrow("preview Boat");
  expect(() => loadConfig({ ...base, ZEROS_PREVIEW_BOAT_PROOF: preview.ZEROS_PREVIEW_BOAT_PROOF })).toThrow("unexpected preview Boat");
  for (const suffix of ["", "/"])
    expect(loadConfig({ ...preview, CLOUD_V2_API_URL: preview.CLOUD_V2_API_URL + suffix,
      CLOUD_V2_REALTIME_URL: preview.CLOUD_V2_REALTIME_URL + suffix }).cloudV2)
      .toMatchObject({ apiUrl: preview.CLOUD_V2_API_URL, realtimeUrl: preview.CLOUD_V2_REALTIME_URL });
  const noStaticKeys = { ...preview, CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID: "", CLOUD_V2_RUNTIME_STORE_SECRET_ACCESS_KEY: "" };
  for (const input of [preview, noStaticKeys]) {
    const config = loadConfig(input).cloudV2!;
    const storage = { endpoint: env.CLOUD_V2_RUNTIME_STORE_ENDPOINT, bucket: env.CLOUD_V2_RUNTIME_STORE_BUCKET, credentialProvider: expect.any(Function) };
    expect(config.runtime.store).toEqual(storage);
    expect(config.previewCheckpoints).toEqual(storage);
    expect(config.previewCheckpoints).not.toEqual(config.runtime.store);
  }
  expect(loadConfig(base).cloudV2?.runtime.store).toMatchObject({ accessKeyId: "fixture", secretAccessKey: "fixture" });
  expect(loadConfig(base).cloudV2?.previewCheckpoints).toBeUndefined();
  expect(() => loadConfig({ ...base, CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID: "" })).toThrow("CLOUD_V2_RUNTIME_STORE_ACCESS_KEY_ID");
  for (const path of ["", "/p/zd-other001/0123456789ab", "/p/zd-ab12cd34/ffffffffffff", "/p/zd-ab12cd34/0123456789ab/extra"]) {
    expect(() => loadConfig({ ...preview, CLOUD_V2_API_URL: `https://dev-api.zeros.build${path}` })).toThrow("CLOUD_V2_API_URL");
    expect(() => loadConfig({ ...preview, CLOUD_V2_REALTIME_URL: `wss://dev-api.zeros.build${path}` })).toThrow("CLOUD_V2_REALTIME_URL");
  }
  expect(() => loadConfig({ ...preview, ZEROS_PREVIEW_ID: "../other" })).toThrow(/preview/i);
});
it("ignores the retired worker GitHub credential hold switch, whatever a deployment still sets it to", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  const expected = loadConfig(base).cloudV2;
  for (const value of ["true", " TRUE ", "false", "1", ""])
    expect(loadConfig({ ...base, CLOUD_V2_GITHUB_TOKEN_HOLD_ENABLED: value }).cloudV2).toEqual(expected);
  expect(expected).not.toHaveProperty("githubTokenHold");
});

it("only permits an empty repository list on an explicitly projectless Bot home", () => {
  const parent = { chatId: randomUUID(), fast: true, projectless: true };
  const workspace = { id: randomUUID(), organizationId: randomUUID(), checkoutPath: "/home/user/bot",
    repository: "bot", branch: "bot", baseBranch: "bot", repositories: [] };
  const frame = { t: "config", loginRevision: "0", agents: {}, workspace, botParent: parent };
  for (const schema of [CloudV2ControlFrameSchema, protocolConfig]) {
    expect(schema.safeParse(frame).success).toBe(true);
    for (const change of [{ botParent: undefined }, { botParent: { chatId: parent.chatId, fast: true } },
      { workspace: { ...workspace, repositories: undefined } }, { workspace: { ...workspace, repository: "org/repo" } },
      { workspace: { ...workspace, setup: "echo setup" } }])
      expect(schema.safeParse({ ...frame, ...change }).success).toBe(false);
  }
});
