import { generateKeyPairSync, randomUUID } from "node:crypto";
import { CloudV2ControlFrameSchema } from "./contract.js";
import { CloudV2ControlFrameSchema as protocolConfig } from "../../../../packages/protocol/src/cloud-v2-relay.js";
import { expect, it } from "vitest";
import { loadConfig } from "../config.js";
import { workosTestEnv } from "../test-workos-env.js";
const env = {
  DATABASE_URL: "postgres://fixture@localhost/test_worker", DATABASE_MIGRATIONS_ON_BOOT: "false",
  ...workosTestEnv(), AUTH_AUDIENCE: "https://api.example.test", RAILWAY_ENVIRONMENT_NAME: "alpha",
  CLOUD_V2_ENABLED: "true", BOAT_API_KEY: "synthetic-unused-key",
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
it("uses the sender for Cloud commits only on explicit opt-in", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.actorCommits).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACTOR_COMMITS_ENABLED: "true" }).cloudV2?.actorCommits).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_ACTOR_COMMITS_ENABLED: "false" }).cloudV2?.actorCommits).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_ACTOR_COMMITS_ENABLED: "1" })).toThrow("CLOUD_V2_ACTOR_COMMITS_ENABLED");
});

it("keeps prompt delivery opt-in and refuses ambiguous rollout configuration", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.promptOutbox).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "true" }).cloudV2?.promptOutbox).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "enabled" })).toThrow("CLOUD_V2_PROMPT_OUTBOX_ENABLED");
});
it("keeps new-workspace acting-user mode off until the channel explicitly enables it", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ actingUserDefault: false });
  expect(loadConfig({ ...base, ZEROS_CLOUD_ACTING_USER_DEFAULT: "0" }).cloudV2).toMatchObject({ actingUserDefault: false });
  expect(loadConfig({ ...base, ZEROS_CLOUD_ACTING_USER_DEFAULT: "1" }).cloudV2).toMatchObject({ actingUserDefault: true });
  for (const value of ["true", "enabled", "2"]) expect(() => loadConfig({ ...base, ZEROS_CLOUD_ACTING_USER_DEFAULT: value })).toThrow("ZEROS_CLOUD_ACTING_USER_DEFAULT");
});
it("returns creates before their GitHub checks unless a deployment turns it off, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.asyncCreate).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_ASYNC_CREATE_ENABLED: " false " }).cloudV2?.asyncCreate).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ASYNC_CREATE_ENABLED: "TRUE" }).cloudV2?.asyncCreate).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_ASYNC_CREATE_ENABLED: "0" })).toThrow("CLOUD_V2_ASYNC_CREATE_ENABLED");
});
it("holds wakes failing the same way across workspaces unless a deployment turns it off, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.wakeBreaker).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_WAKE_BREAKER_ENABLED: " false " }).cloudV2?.wakeBreaker).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_WAKE_BREAKER_ENABLED: "0" })).toThrow("CLOUD_V2_WAKE_BREAKER_ENABLED");
});
it("keeps the silent worker stop off until a deployment opts in, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.silentWorkerStop).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_SILENT_WORKER_STOP_ENABLED: " TRUE " }).cloudV2?.silentWorkerStop).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_SILENT_WORKER_STOP_ENABLED: "false" }).cloudV2?.silentWorkerStop).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_SILENT_WORKER_STOP_ENABLED: "1" })).toThrow("CLOUD_V2_SILENT_WORKER_STOP_ENABLED");
});
it("requires explicit opt-in for agent progress and rejects ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.agentProgress).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_AGENT_PROGRESS_ENABLED: " TRUE " }).cloudV2?.agentProgress).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_AGENT_PROGRESS_ENABLED: "false" }).cloudV2?.agentProgress).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_AGENT_PROGRESS_ENABLED: "1" })).toThrow("CLOUD_V2_AGENT_PROGRESS_ENABLED");
});
it("keeps the worker watchdog off until a deployment opts in, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.workerWatchdog).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_WORKER_WATCHDOG_ENABLED: " TRUE " }).cloudV2?.workerWatchdog).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_WORKER_WATCHDOG_ENABLED: "false" }).cloudV2?.workerWatchdog).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_WORKER_WATCHDOG_ENABLED: "1" })).toThrow("CLOUD_V2_WORKER_WATCHDOG_ENABLED");
});
it("keeps provider-stop recovery off until a deployment opts in, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.providerStopRecovery).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_PROVIDER_STOP_RECOVERY: " Observe " }).cloudV2?.providerStopRecovery).toBe("observe");
  expect(loadConfig({ ...base, CLOUD_V2_PROVIDER_STOP_RECOVERY: "on" }).cloudV2?.providerStopRecovery).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_PROVIDER_STOP_RECOVERY: "true" })).toThrow("CLOUD_V2_PROVIDER_STOP_RECOVERY");
});
it("keeps execution token verdicts out of memory until a deployment opts in, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.executionAuthCache).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_EXECUTION_AUTH_CACHE: " Shadow " }).cloudV2?.executionAuthCache).toBe("shadow");
  expect(loadConfig({ ...base, CLOUD_V2_EXECUTION_AUTH_CACHE: "on" }).cloudV2?.executionAuthCache).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_EXECUTION_AUTH_CACHE: "true" })).toThrow("CLOUD_V2_EXECUTION_AUTH_CACHE");
  expect(loadConfig(base).cloudV2?.workerSessionCache).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_WORKER_SESSION_CACHE: " Shadow " }).cloudV2?.workerSessionCache).toBe("shadow");
  expect(loadConfig({ ...base, CLOUD_V2_WORKER_SESSION_CACHE: "on" }).cloudV2?.workerSessionCache).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_WORKER_SESSION_CACHE: "true" })).toThrow("CLOUD_V2_WORKER_SESSION_CACHE");
  expect(loadConfig(base).cloudV2?.authorityRevisionCache).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_AUTHORITY_REVISION_CACHE: " Shadow " }).cloudV2?.authorityRevisionCache).toBe("shadow");
  expect(loadConfig({ ...base, CLOUD_V2_AUTHORITY_REVISION_CACHE: "on" }).cloudV2?.authorityRevisionCache).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_AUTHORITY_REVISION_CACHE: "true" })).toThrow("CLOUD_V2_AUTHORITY_REVISION_CACHE");
  expect(loadConfig(base).cloudV2?.appAccessCache).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_APP_ACCESS_CACHE: " Shadow " }).cloudV2?.appAccessCache).toBe("shadow");
  expect(loadConfig({ ...base, CLOUD_V2_APP_ACCESS_CACHE: "on" }).cloudV2?.appAccessCache).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_APP_ACCESS_CACHE: "true" })).toThrow("CLOUD_V2_APP_ACCESS_CACHE");
});
it("keeps device events reading on every heartbeat until a deployment opts in, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.deviceEventsPush).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_EVENTS_PUSH: " On " }).cloudV2?.deviceEventsPush).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_EVENTS_PUSH: "off" }).cloudV2?.deviceEventsPush).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_EVENTS_PUSH: "true" })).toThrow("CLOUD_V2_DEVICE_EVENTS_PUSH");
});
it("keeps keyed device presence renewal off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.devicePresenceRenew).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_RENEW: " On " }).cloudV2?.devicePresenceRenew).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_RENEW: "off" }).cloudV2?.devicePresenceRenew).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_RENEW: "true" })).toThrow("CLOUD_V2_DEVICE_PRESENCE_RENEW");
});
it("keeps device presence leases off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.devicePresenceLease).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_LEASE: " On " }).cloudV2?.devicePresenceLease).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_LEASE: "off" }).cloudV2?.devicePresenceLease).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_PRESENCE_LEASE: "1" })).toThrow("CLOUD_V2_DEVICE_PRESENCE_LEASE");
});
it("keeps the device token-end handoff off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.deviceTokenHandoff).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_TOKEN_HANDOFF: " On " }).cloudV2?.deviceTokenHandoff).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_TOKEN_HANDOFF: "off" }).cloudV2?.deviceTokenHandoff).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_TOKEN_HANDOFF: "1" })).toThrow("CLOUD_V2_DEVICE_TOKEN_HANDOFF");
});
it("keeps device pairing off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.devicePairing).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_PAIRING: " On " }).cloudV2?.devicePairing).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_PAIRING: "yes" })).toThrow("CLOUD_V2_DEVICE_PAIRING must be off or on");
  expect(loadConfig(base).cloudV2?.deviceCommands).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_COMMANDS: "on" }).cloudV2?.deviceCommands).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_COMMANDS: "true" })).toThrow("CLOUD_V2_DEVICE_COMMANDS must be off or on");
  expect(loadConfig(base).cloudV2?.workspaceCommands).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_WORKSPACE_COMMANDS: "on" }).cloudV2?.workspaceCommands).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_WORKSPACE_COMMANDS: "1" })).toThrow("CLOUD_V2_WORKSPACE_COMMANDS must be off or on");
  expect(loadConfig(base).cloudV2?.agentHandovers).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_AGENT_HANDOVERS: "on" }).cloudV2?.agentHandovers).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_AGENT_HANDOVERS: "1" })).toThrow("CLOUD_V2_AGENT_HANDOVERS must be off or on");
  // On unless it says off: it does nothing without the switch before it.
  expect(loadConfig(base).cloudV2?.agentHandoverResults).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_AGENT_HANDOVER_RESULTS: " Off " }).cloudV2?.agentHandoverResults).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_AGENT_HANDOVER_RESULTS: "no" })).toThrow("CLOUD_V2_AGENT_HANDOVER_RESULTS must be off or on");
});
it("keeps file links off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.fileLinks).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_FILE_LINKS: " On " }).cloudV2?.fileLinks).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_FILE_LINKS: "yes" })).toThrow("CLOUD_V2_FILE_LINKS must be off or on");
});
it("keeps device sync hints off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.deviceSyncHints).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_SYNC_HINTS: " On " }).cloudV2?.deviceSyncHints).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_SYNC_HINTS: "yes" })).toThrow("CLOUD_V2_DEVICE_SYNC_HINTS must be off or on");
});
it("keeps the held-presence heartbeat off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.deviceHeldHeartbeat).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_HELD_HEARTBEAT: " On " }).cloudV2?.deviceHeldHeartbeat).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_HELD_HEARTBEAT: "yes" })).toThrow("CLOUD_V2_DEVICE_HELD_HEARTBEAT must be off or on");
});
it("keeps relay client leases off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.relayClientLease).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_RELAY_CLIENT_LEASE: " On " }).cloudV2?.relayClientLease).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_RELAY_CLIENT_LEASE: "off" }).cloudV2?.relayClientLease).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_RELAY_CLIENT_LEASE: "1" })).toThrow("CLOUD_V2_RELAY_CLIENT_LEASE");
});
it("keeps live runtime updates on until a deployment turns them off, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.runtimeLiveUpdates).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_LIVE_UPDATES: " Off " }).cloudV2?.runtimeLiveUpdates).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_RUNTIME_LIVE_UPDATES: "on" }).cloudV2?.runtimeLiveUpdates).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_RUNTIME_LIVE_UPDATES: "false" })).toThrow("CLOUD_V2_RUNTIME_LIVE_UPDATES must be off or on");
});
it("keeps clean machines off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.cleanMachines).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_CLEAN_MACHINES_ENABLED: "true" }).cloudV2?.cleanMachines).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_CLEAN_MACHINES_ENABLED: " FALSE " }).cloudV2?.cleanMachines).toBe(false);
  const first = randomUUID(), second = randomUUID();
  const policy = (value: string) => loadConfig({ ...base, CLOUD_V2_CLEAN_MACHINES_ENABLED: value }).cloudV2?.cleanMachines;
  expect(policy(first)).toEqual(new Set([first]));
  expect(policy(` ${first.toUpperCase()}, ${second} `)).toEqual(new Set([first, second]));
  for (const value of ["1", "*", `${first},`, `,${first}`, `${first}, ,${second}`, `${first},invalid`, `true,${first}`, `${first};${second}`]) {
    expect(() => policy(value)).toThrow("CLOUD_V2_CLEAN_MACHINES_ENABLED");
  }
});

it("limits paid sizes to an explicit organization list, including an empty list for removals", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const policy = (value?: string) => loadConfig({ ...env, CLOUD_V2_WORKER_SIGNING_KEY: key, CLOUD_V2_LARGE_MACHINES_ENABLED: value }).cloudV2?.largeMachines;
  expect(policy()).toBe(false);
  expect(policy(" FALSE ")).toBe(false);
  expect(policy(" [] ")).toEqual(new Set());
  const a = randomUUID(), b = randomUUID();
  expect(policy(` ${a.toUpperCase()}, ${b} `)).toEqual(new Set([a, b]));
  for (const bad of ["*", "true", "invalid", `${a},`, `${a},invalid`]) expect(() => policy(bad)).toThrow("CLOUD_V2_LARGE_MACHINES_ENABLED");
});

it("keeps checkpoint retries off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.checkpointRetry).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_CHECKPOINT_RETRY_ENABLED: "true" }).cloudV2?.checkpointRetry).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_CHECKPOINT_RETRY_ENABLED: " FALSE " }).cloudV2?.checkpointRetry).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_CHECKPOINT_RETRY_ENABLED: "1" })).toThrow("CLOUD_V2_CHECKPOINT_RETRY_ENABLED");
});

it("keeps the team detail read in two transactions until a deployment enables one, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.teamDetailOneTransaction).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION: "true" }).cloudV2?.teamDetailOneTransaction).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION: "1" })).toThrow("CLOUD_V2_TEAM_DETAIL_ONE_TRANSACTION");
});

it("keeps team change parts off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.teamChangeParts).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_TEAM_CHANGE_PARTS: "true" }).cloudV2?.teamChangeParts).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_TEAM_CHANGE_PARTS: "1" })).toThrow("CLOUD_V2_TEAM_CHANGE_PARTS");
});

it("keeps account-stream content off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.accountStreamDelta).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED: "true" }).cloudV2?.accountStreamDelta).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED: " FALSE " }).cloudV2?.accountStreamDelta).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED: "1" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_DELTA_ENABLED");
  expect(loadConfig(base).cloudV2?.accountStreamLive).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED: "true" }).cloudV2?.accountStreamLive).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED: "on" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_LIVE_ENABLED");
  expect(loadConfig(base).cloudV2?.accountStreamRenew).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED: "true" }).cloudV2?.accountStreamRenew).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED: "yes" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_RENEW_ENABLED");
  expect(loadConfig(base).cloudV2?.accountStreamReauth).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED: " True " }).cloudV2?.accountStreamReauth).toBe(true);
  expect(loadConfig(base).cloudV2?.accountStreamTopics).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED: "true" }).cloudV2?.accountStreamTopics).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED: "yes" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_TOPICS_ENABLED must be true or false");
  expect(loadConfig(base).cloudV2?.deployDrain).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEPLOY_DRAIN_ENABLED: " True " }).cloudV2?.deployDrain).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEPLOY_DRAIN_ENABLED: "on" })).toThrow("CLOUD_V2_DEPLOY_DRAIN_ENABLED must be true or false");
  expect(loadConfig(base).cloudV2?.deviceTopic).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_TOPIC_ENABLED: "true" }).cloudV2?.deviceTopic).toBe(true);
  expect(loadConfig(base).cloudV2?.deviceTopicHeartbeat).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DEVICE_TOPIC_HEARTBEAT: " On " }).cloudV2?.deviceTopicHeartbeat).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_TOPIC_HEARTBEAT: "yes" })).toThrow("CLOUD_V2_DEVICE_TOPIC_HEARTBEAT must be off or on");
  expect(() => loadConfig({ ...base, CLOUD_V2_DEVICE_TOPIC_ENABLED: "1" })).toThrow("CLOUD_V2_DEVICE_TOPIC_ENABLED must be true or false");
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED: "on" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_REAUTH_ENABLED");
  expect(loadConfig(base).cloudV2?.directGrantLife).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED: " TRUE " }).cloudV2?.directGrantLife).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED: "300" })).toThrow("CLOUD_V2_DIRECT_GRANT_LIFE_ENABLED");
  expect(loadConfig(base).cloudV2?.syncRepositories).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_SYNC_REPOSITORIES_ENABLED: " TRUE " }).cloudV2?.syncRepositories).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_SYNC_REPOSITORIES_ENABLED: "yes" })).toThrow("CLOUD_V2_SYNC_REPOSITORIES_ENABLED");
  expect(loadConfig(base).cloudV2?.environmentReloadQuiet).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED: "true" }).cloudV2?.environmentReloadQuiet).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED: "on" })).toThrow("CLOUD_V2_ENVIRONMENT_RELOAD_QUIET_ENABLED");
  expect(loadConfig(base).cloudV2?.accountStreamWakes).toBe("off");
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_WAKES: " Shadow " }).cloudV2?.accountStreamWakes).toBe("shadow");
  expect(loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_WAKES: "on" }).cloudV2?.accountStreamWakes).toBe("on");
  expect(() => loadConfig({ ...base, CLOUD_V2_ACCOUNT_STREAM_WAKES: "true" })).toThrow("CLOUD_V2_ACCOUNT_STREAM_WAKES");
});

it("weekly base refresh is opt-in", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.weeklyBaseRefresh).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED: " TRUE " }).cloudV2?.weeklyBaseRefresh).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED: "yes" })).toThrow("CLOUD_V2_WEEKLY_BASE_REFRESH_ENABLED");
});

it("only repairs a missing private base when explicitly enabled", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.repairMissingBases).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_REPAIR_MISSING_BASES_ENABLED: "true" }).cloudV2?.repairMissingBases).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_REPAIR_MISSING_BASES_ENABLED: "1" })).toThrow("CLOUD_V2_REPAIR_MISSING_BASES_ENABLED");
});

it("keeps ready copies off until a deployment enables them, and validates the shared base", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ readyCopies: false });
  expect(loadConfig(base).cloudV2).not.toHaveProperty("sharedBaseSnapshot");
  expect(loadConfig({ ...base, CLOUD_V2_READY_COPIES_ENABLED: " TRUE ", CLOUD_V2_SHARED_BASE_SNAPSHOT: "zeros-base-1" }).cloudV2)
    .toMatchObject({ readyCopies: true, sharedBaseSnapshot: "zeros-base-1" });
  expect(() => loadConfig({ ...base, CLOUD_V2_READY_COPIES_ENABLED: "1" })).toThrow("CLOUD_V2_READY_COPIES_ENABLED");
  // The throwaway-fork read-back of a copy's archive: off unless a channel turns it on.
  expect(loadConfig(base).cloudV2).not.toHaveProperty("readyCopyVerifyFork");
  expect(loadConfig({ ...base, CLOUD_V2_READY_COPY_VERIFY_FORK: "true" }).cloudV2).toMatchObject({ readyCopyVerifyFork: true });
  expect(loadConfig({ ...base, CLOUD_V2_READY_COPY_VERIFY_FORK: "false" }).cloudV2).not.toHaveProperty("readyCopyVerifyFork");
  expect(() => loadConfig({ ...base, CLOUD_V2_READY_COPY_VERIFY_FORK: "yes" })).toThrow("CLOUD_V2_READY_COPY_VERIFY_FORK");
  expect(() => loadConfig({ ...base, CLOUD_V2_SHARED_BASE_SNAPSHOT: "Not A Name" })).toThrow("CLOUD_V2_SHARED_BASE_SNAPSHOT");
});

it("reads CLOUD_V2_SHARED_BASE_SNAPSHOT as the shared base override: a name pins it, off turns it off, auto asks for the builder's", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.sharedBaseOverride).toBeNull();
  expect(loadConfig({ ...base, CLOUD_V2_SHARED_BASE_SNAPSHOT: "zeros-alpha-base-1a2b3c4d5e6f" }).cloudV2)
    .toMatchObject({ sharedBaseSnapshot: "zeros-alpha-base-1a2b3c4d5e6f", sharedBaseOverride: { kind: "name", name: "zeros-alpha-base-1a2b3c4d5e6f" } });
  const off = loadConfig({ ...base, CLOUD_V2_SHARED_BASE_SNAPSHOT: " off " }).cloudV2;
  expect(off?.sharedBaseOverride).toEqual({ kind: "off" });
  // Older readers of sharedBaseSnapshot see no shared base, never a snapshot called "off".
  expect(off).not.toHaveProperty("sharedBaseSnapshot");
  expect(() => loadConfig({ ...base, CLOUD_V2_SHARED_BASE_SNAPSHOT: "OFF" })).toThrow("CLOUD_V2_SHARED_BASE_SNAPSHOT");
  // auto: the builder's own shared base (what a Local control plane needs to build one); never a snapshot called "auto".
  const auto = loadConfig({ ...base, CLOUD_V2_SHARED_BASE_SNAPSHOT: "auto" }).cloudV2;
  expect(auto?.sharedBaseOverride).toEqual({ kind: "auto" });
  expect(auto).not.toHaveProperty("sharedBaseSnapshot");
});

it("only admits older installed releases when explicitly enabled", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.installedRuntimes).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_INSTALLED_RUNTIMES_ENABLED: " TRUE " }).cloudV2?.installedRuntimes).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_INSTALLED_RUNTIMES_ENABLED: "false" }).cloudV2?.installedRuntimes).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_INSTALLED_RUNTIMES_ENABLED: "1" })).toThrow("CLOUD_V2_INSTALLED_RUNTIMES_ENABLED");
});

it("only checks for free starts when explicitly enabled", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.freeStartsOnly).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_FREE_STARTS_ONLY_ENABLED: " TRUE " }).cloudV2?.freeStartsOnly).toBe(true);
  expect(() => loadConfig({ ...base, CLOUD_V2_FREE_STARTS_ONLY_ENABLED: "yes" })).toThrow("CLOUD_V2_FREE_STARTS_ONLY_ENABLED");
});

it("leaves the shorter wake off unless enabled explicitly", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ fastWake: false });
  expect(loadConfig({ ...base, CLOUD_V2_FAST_WAKE_ENABLED: " TRUE " }).cloudV2).toMatchObject({ fastWake: true, retention: false });
  expect(loadConfig({ ...base, CLOUD_V2_FAST_WAKE_ENABLED: "false" }).cloudV2).toMatchObject({ fastWake: false });
  expect(() => loadConfig({ ...base, CLOUD_V2_FAST_WAKE_ENABLED: "1" })).toThrow("CLOUD_V2_FAST_WAKE_ENABLED");
});

it("leaves the sleep rules off unless enabled explicitly", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ sleepRules: false });
  expect(loadConfig({ ...base, CLOUD_V2_SLEEP_RULES_ENABLED: " TRUE " }).cloudV2).toMatchObject({ sleepRules: true, retention: false });
  expect(loadConfig({ ...base, CLOUD_V2_SLEEP_RULES_ENABLED: "false" }).cloudV2).toMatchObject({ sleepRules: false });
  expect(() => loadConfig({ ...base, CLOUD_V2_SLEEP_RULES_ENABLED: "1" })).toThrow("CLOUD_V2_SLEEP_RULES_ENABLED");
});

it("requires an explicit opt-in for small backups independently of retention", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.smallBackup).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_SMALL_BACKUP_ENABLED: "false", CLOUD_V2_RETENTION_ENABLED: "true" }).cloudV2?.smallBackup).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_SMALL_BACKUP_ENABLED: " TRUE " }).cloudV2).toMatchObject({ smallBackup: true, retention: false });
  expect(() => loadConfig({ ...base, CLOUD_V2_SMALL_BACKUP_ENABLED: "1" })).toThrow("CLOUD_V2_SMALL_BACKUP_ENABLED");
});

it("keeps retention off until a deployment enables it", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ retention: false });
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_ENABLED: " TRUE " }).cloudV2).toMatchObject({ retention: true });
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_ENABLED: "false" }).cloudV2).toMatchObject({ retention: false });
  expect(() => loadConfig({ ...base, CLOUD_V2_RETENTION_ENABLED: "1" })).toThrow("CLOUD_V2_RETENTION_ENABLED");
  expect(loadConfig(base).cloudV2).not.toHaveProperty("backupForksPerHour");
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR: "8" }).cloudV2).toMatchObject({ backupForksPerHour: 8 });
  for (const value of ["0", "201", "2.5", "many"])
    expect(() => loadConfig({ ...base, CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR: value })).toThrow("CLOUD_V2_RETENTION_BACKUP_FORKS_PER_HOUR");
  // S2's shared maintenance budget: the lifecycle's 20/hour and 120/day unless set.
  expect(loadConfig(base).cloudV2).not.toHaveProperty("maintenancePerHour");
  expect(loadConfig(base).cloudV2).not.toHaveProperty("maintenancePerDay");
  expect(loadConfig({ ...base, CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR: " 40 ", CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY: "900" }).cloudV2)
    .toMatchObject({ maintenancePerHour: 40, maintenancePerDay: 900 });
  for (const [name, values] of [["CLOUD_V2_RETENTION_MAINTENANCE_PER_HOUR", ["0", "721", "2.5", "-1", "many"]],
    ["CLOUD_V2_RETENTION_MAINTENANCE_PER_DAY", ["0", "10000", "1e3", "many"]]] as const)
    for (const value of values) expect(() => loadConfig({ ...base, [name]: value })).toThrow(name);
  // Ready copies' automatic bases: their own budget beside maintenance, the code's 4/hour and 30/day unless set.
  expect(loadConfig(base).cloudV2).not.toHaveProperty("automaticBasePerHour");
  expect(loadConfig({ ...base, CLOUD_V2_AUTOMATIC_BASE_PER_HOUR: "6", CLOUD_V2_AUTOMATIC_BASE_PER_DAY: "48" }).cloudV2)
    .toMatchObject({ automaticBasePerHour: 6, automaticBasePerDay: 48 });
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
  expect(() => loadConfig({ ...base, RAILWAY_ENVIRONMENT_NAME: "development", CLOUD_V2_RUNTIME_CANARY_CONFIG: policy(canary) })).toThrow("Alpha-only");
});
it("requires Cloud projects for Bot identity outside hosted previews", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key, CLOUD_V2_READY_COPIES_ENABLED: "true" };
  expect(loadConfig(base).cloudV2?.botsEnabled).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_BOTS_ENABLED: "true" }).cloudV2?.botsEnabled).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_BOTS_ENABLED: "true", CLOUD_V2_READY_COPIES_ENABLED: "false" }).cloudV2?.botsEnabled).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_BOTS_ENABLED: "maybe" })).toThrow("CLOUD_V2_BOTS_ENABLED");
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
  const preview = { ...base, BOAT_API_KEY: undefined, ZEROS_PREVIEW_BOAT_PROOF: "c".repeat(64), NODE_ENV: "production", HOST: "0.0.0.0", RAILWAY_PROJECT_ID: "eb9b82dc-f117-48f1-8806-e63e9d2984c6",
    WORKOS_API_KEY: undefined, ZEROS_PREVIEW_WORKOS_PROOF: "d".repeat(64),
    RAILWAY_ENVIRONMENT_NAME: "zd-ab12cd34", DATABASE_URL: database.toString(), DATABASE_MIGRATIONS_ON_BOOT: "false",
    ZEROS_DEV_ENVIRONMENT: "preview", ZEROS_PREVIEW_ID: "ab12cd34", ZEROS_PREVIEW_LEASE: "0123456789ab", ZEROS_PREVIEW_COMMIT: "a".repeat(40), ZEROS_PREVIEW_ROUTER_PROOF: "b".repeat(64), AUTH_PROVIDER: "workos",
    AUTH_AUDIENCE: "https://dev-api.zeros.build", APP_ORIGIN: "https://dev-app.zeros.build", INVITE_LINK_BASE: "https://dev-app.zeros.build/invite",
    CLOUD_V2_API_URL: "https://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab",
    CLOUD_V2_REALTIME_URL: "wss://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab" };
  expect(loadConfig(preview).cloudV2).toMatchObject({ boat: { preview: { id: preview.ZEROS_PREVIEW_ID, proof: preview.ZEROS_PREVIEW_BOAT_PROOF } },
    readyCopies: false, sharedBaseOverride: { kind: "off" } });
  expect(loadConfig(preview).cloudV2).toMatchObject({ botsEnabled: false, promptOutbox: false });
  const botsPreview = { ...preview, CLOUD_V2_BOTS_ENABLED: "true" };
  expect(loadConfig(botsPreview).cloudV2).toMatchObject({ botsEnabled: true, promptOutbox: false, readyCopies: false, sharedBaseOverride: { kind: "off" } });
  expect(loadConfig({ ...botsPreview, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "true" }).cloudV2).toMatchObject({ botsEnabled: true, promptOutbox: true });
  expect(() => loadConfig({ ...botsPreview, CLOUD_V2_READY_COPIES_ENABLED: "true" })).toThrow("preview Boat");
  expect(() => loadConfig({ ...botsPreview, CLOUD_V2_SHARED_BASE_SNAPSHOT: "auto" })).toThrow("preview Boat");
  const projectsPreview = { ...preview, CLOUD_V2_READY_COPIES_ENABLED: "true" };
  expect(loadConfig(projectsPreview).cloudV2).toMatchObject({ readyCopies: true, botsEnabled: false, sharedBaseOverride: { kind: "off" } });
  expect(() => loadConfig({ ...projectsPreview, CLOUD_V2_SHARED_BASE_SNAPSHOT: "auto" })).toThrow("preview Boat");
  expect(loadConfig({ ...preview, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "true" }).cloudV2?.promptOutbox).toBe(true);
  expect(loadConfig({ ...preview, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "false" }).cloudV2?.promptOutbox).toBe(false);
  expect(() => loadConfig({ ...preview, CLOUD_V2_PROMPT_OUTBOX_ENABLED: "unexpected" })).toThrow("CLOUD_V2_PROMPT_OUTBOX_ENABLED");
  expect(loadConfig({ ...preview, CLOUD_V2_ENABLED: "false", ZEROS_PREVIEW_BOAT_PROOF: undefined }).cloudV2).toBeNull();
  for (const extra of [{ BOAT_API_KEY: "direct-provider-key" }, { BOAT_BILLING_ORG: "team_fixture" }, { ZEROS_PREVIEW_BOAT_PROOF: "" },
    { CLOUD_V2_SHARED_BASE_SNAPSHOT: "auto" },
    { CLOUD_V2_SHARED_BASE_SNAPSHOT: "zeros-dev-ab12cd34-0123456789ab-base-aaaaaaaaaaaa" },
    { CLOUD_V2_SHARED_BASE_SNAPSHOT: "zeros-alpha-base-aaaaaaaaaaaa" }])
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
it("keeps cloud in Personal organizations off until a deployment enables it", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2).toMatchObject({ personalCloud: false });
  expect(loadConfig({ ...base, CLOUD_V2_PERSONAL_CLOUD_ENABLED: " TRUE " }).cloudV2).toMatchObject({ personalCloud: true });
  expect(loadConfig({ ...base, CLOUD_V2_PERSONAL_CLOUD_ENABLED: "false" }).cloudV2).toMatchObject({ personalCloud: false });
  expect(() => loadConfig({ ...base, CLOUD_V2_PERSONAL_CLOUD_ENABLED: "1" })).toThrow("CLOUD_V2_PERSONAL_CLOUD_ENABLED");
});

it("keeps direct GitHub reads off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.directGithub).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_DIRECT_GITHUB_ENABLED: " TRUE " }).cloudV2?.directGithub).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_DIRECT_GITHUB_ENABLED: "false" }).cloudV2?.directGithub).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_DIRECT_GITHUB_ENABLED: "1" })).toThrow("CLOUD_V2_DIRECT_GITHUB_ENABLED");
});

it("keeps the running turn's history cadence at today's timings until a deployment names conductor, and refuses other values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.historyCadence).toBe("default");
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_CADENCE: " Conductor " }).cloudV2?.historyCadence).toBe("conductor");
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_CADENCE: "default" }).cloudV2?.historyCadence).toBe("default");
  for (const value of ["true", "turn-30s", "1"])
    expect(() => loadConfig({ ...base, CLOUD_V2_HISTORY_CADENCE: value })).toThrow("Invalid environment: CLOUD_V2_HISTORY_CADENCE must be default or conductor");
});

it("keeps gzip history batches off until a deployment enables them, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.historyGzip).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_GZIP_ENABLED: " TRUE " }).cloudV2?.historyGzip).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_GZIP_ENABLED: "false" }).cloudV2?.historyGzip).toBe(false);
  for (const value of ["1", "yes", "gzip"])
    expect(() => loadConfig({ ...base, CLOUD_V2_HISTORY_GZIP_ENABLED: value })).toThrow("Invalid environment: CLOUD_V2_HISTORY_GZIP_ENABLED must be true or false");
});

it("ignores the retired worker GitHub credential hold switch, whatever a deployment still sets it to", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  const expected = loadConfig(base).cloudV2;
  for (const value of ["true", " TRUE ", "false", "1", ""])
    expect(loadConfig({ ...base, CLOUD_V2_GITHUB_TOKEN_HOLD_ENABLED: value }).cloudV2).toEqual(expected);
  expect(expected).not.toHaveProperty("githubTokenHold");
});

it("keeps the one-read history tail off until a deployment enables it, and refuses ambiguous values", () => {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
  const base = { ...env, CLOUD_V2_WORKER_SIGNING_KEY: key };
  expect(loadConfig(base).cloudV2?.historyTailRange).toBe(false);
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_TAIL_RANGE: " TRUE " }).cloudV2?.historyTailRange).toBe(true);
  expect(loadConfig({ ...base, CLOUD_V2_HISTORY_TAIL_RANGE: "false" }).cloudV2?.historyTailRange).toBe(false);
  expect(() => loadConfig({ ...base, CLOUD_V2_HISTORY_TAIL_RANGE: "1" })).toThrow("Invalid environment: CLOUD_V2_HISTORY_TAIL_RANGE");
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
