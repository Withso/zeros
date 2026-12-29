import { generateKeyPairSync, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { Hono, type ErrorHandler } from "hono";
import type pg from "pg";
import { vi } from "vitest";
import type { AuthedUser } from "../../auth.js";
import { createApp } from "../../app.js";
import { loadConfig, type Config } from "../../config.js";
import { hostedTestEnv } from "../../test-hosted-env.js";
import { workosTestEnv, workosTestAuth } from "../../test-workos-env.js";
import { DatabaseCloudAgentCredentialService } from "../../agent-credentials/agent-credentials.js";
import { cloudAgentModels } from "../../agent-credentials/agent-models.js";
import { createCloudV2 } from "../composition.js";
import { createCloudV2Routes } from "../routes.js";
import { createCloudV2WorkerRoutes } from "../worker-routes.js";
import { createCloudApiRoutes } from "../api/routes.js";
import { createCloudApiMcpRoutes } from "../api/mcp.js";
import { CloudV2PromptPullReplySchema } from "../prompt-contract.js";
import { CloudV2BeginActiveReplySchema } from "../contract.js";
import { teamSharingFixture } from "../team-sharing/test-fixture.js";
import { executionIntentAuthority } from "./authority.js";

export async function executionFixture(pool: pg.Pool, options: { releaseDefaults?: boolean; cliMirrors?: boolean; lifecycle?: boolean; relay?: boolean; actingUserDefault?: boolean; runtimeCanaryKey?: string; teamOwnership?: boolean; personal?: boolean; live?: boolean; authCache?: "off" | "shadow" | "on"; readyCopies?: boolean; botsEnabled?: boolean; environmentReloadQuiet?: boolean; workerSessionCache?: "off" | "shadow" | "on"; workerSessionHeartbeatMs?: number;
  preview?: { promptDelivery: boolean }; deploymentChannel?: Config["deploymentChannel"];
  authorityRevisionCache?: "off" | "shadow" | "on";
  /** The LISTEN session's own pool, so a suite can end that session alone (others share the test database). */
  listenerPool?: pg.Pool;
  /** WORKER_EVENT_SCHEDULING: background scans at rest trust the (proven) LISTEN session. */
  workerEventScheduling?: boolean;
  /** CLOUD_V2_SILENT_WORKER_STOP_ENABLED. */
  silentWorkerStop?: boolean;
  agentProgress?: boolean;
  /** CLOUD_V2_FILE_LINKS, with connected computers. */
  fileLinks?: boolean;
  /** CLOUD_V2_FAST_WAKE_ENABLED. */
  fastWake?: boolean;
  /** Let the builder make Zeros's shared base (one builder machine): off by default, so a suite's Boat calls are its own. */
  sharedBase?: boolean;
  /** CLOUD_V2_HISTORY_GZIP_ENABLED. */
  historyGzip?: boolean;
  /** CLOUD_V2_AGENT_HANDOVERS, with connected computers unless they are switched off. */
  agentHandovers?: boolean; noComputers?: boolean; agentHandoverResults?: boolean;
  /** ORGANIZATION_LIMITS. */
  organizationLimits?: "off" | "note" } = {}) {
  const release = options.releaseDefaults ? loadConfig({ ...workosTestEnv(), ...hostedTestEnv(), DATABASE_URL: "postgres://fixture@localhost/unused",
    RAILWAY_ENVIRONMENT_NAME: options.deploymentChannel ?? "production", AUTH_AUDIENCE: "https://api.example.test" }) : undefined;
  const seed = await teamSharingFixture(pool, { ownership: release?.cloudV2?.teamOwnership ?? options.teamOwnership === true, personal: options.personal === true });
  const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 27).toString("base64url") } };
  const signing = generateKeyPairSync("ed25519");
  vi.stubGlobal("fetch", seed.fetcher);
  const preview = options.preview && { kind: "preview" as const, slot: "zd-1", id: "ab12cd34", lease: "0123456789ab", commit: "a".repeat(40) };
  const config = {
    ...release, github: null, deploymentChannel: options.deploymentChannel ?? release?.deploymentChannel ?? (preview ? "development" : "alpha"), ...(preview ? { development: preview } : {}), ...(options.workerEventScheduling ? { workerEventScheduling: true } : {}),
    // TEST_ORGANIZATION_LIMITS=note measures a turn, a boot and a wake with the limits asked (db-cost.measure.ts).
    organizationLimits: (options.organizationLimits ?? release?.organizationLimits ?? process.env.TEST_ORGANIZATION_LIMITS ?? "off") as "off" | "note", inviteLinkBase: "https://app.example.test/invite",
    cloudAgentCredentials: { settingsSecretKeyV1: keys.keys[1] }, ...((options.agentHandovers || options.fileLinks) && !options.noComputers ? { remoteMachines: { secrets: [{ sequence: 1, secret: Buffer.alloc(32, 29) }] } } : {}),
    cloudV2: { ...release?.cloudV2, boat: preview ? { preview: { id: preview.id, proof: "c".repeat(64) } } : { apiKey: "synthetic-boat-credential" },
      apiUrl: "https://api.example.test", realtimeUrl: "https://rt.example.test", promptOutbox: options.preview?.promptDelivery ?? true,
      ...(options.actingUserDefault === undefined ? {} : { actingUserDefault: options.actingUserDefault }),
      ...(options.teamOwnership === undefined ? {} : { teamOwnership: options.teamOwnership }),
      ...(options.personal ? { personalCloud: true } : {}),
      ...(options.agentProgress ? { agentProgress: true } : {}),
      ...(options.live ? { accountStream: true, accountStreamLive: true } : {}),
      ...(options.readyCopies ? { readyCopies: true } : {}),
      ...(options.botsEnabled ? { botsEnabled: true } : {}),
      ...(options.silentWorkerStop ? { silentWorkerStop: true } : {}),
      ...(options.fastWake ? { fastWake: true } : {}),
      ...(options.fileLinks ? { fileLinks: true } : {}),
      ...(options.historyGzip ? { historyGzip: true } : {}),
      ...(options.agentHandovers ? { agentHandovers: true } : {}), ...(options.agentHandoverResults === undefined ? {} : { agentHandoverResults: options.agentHandoverResults }),
      ...(options.environmentReloadQuiet ? { environmentReloadQuiet: true } : {}),
      ...(options.workerSessionHeartbeatMs ? { workerSessionHeartbeatMs: options.workerSessionHeartbeatMs } : {}),
      // TEST_WORKER_SESSION_CACHE=on measures a turn with worker session verdicts served from memory (db-cost.measure.ts).
      ...((options.workerSessionCache ?? process.env.TEST_WORKER_SESSION_CACHE) ? { workerSessionCache: (options.workerSessionCache ?? process.env.TEST_WORKER_SESSION_CACHE) as "off" | "shadow" | "on" } : {}),
      ...(options.authorityRevisionCache ? { authorityRevisionCache: options.authorityRevisionCache } : {}),
      ...(options.sharedBase || release ? {} : { sharedBaseOverride: { kind: "off" as const } }),
      // TEST_EXECUTION_AUTH_CACHE=on reruns every execution suite with token verdicts served from memory.
      ...((options.authCache ?? process.env.TEST_EXECUTION_AUTH_CACHE) ? { executionAuthCache: (options.authCache ?? process.env.TEST_EXECUTION_AUTH_CACHE) as "off" | "shadow" | "on" } : {}),
      ...(options.runtimeCanaryKey ? { runtimeCanary: { keys: [{ id: "fixture", publicKey: options.runtimeCanaryKey }],
        fixture: { creatorUserId: seed.creator.id, organizationId: seed.organizationId, repositoryId: "42" } } } : {}),
      workerSigningKey: signing.privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
      runtime: { sha256: "b".repeat(64), store: { endpoint: "https://store.example.test", bucket: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture" } } },
  } as Config;
  const cp = createCloudV2(config, pool, { relay: options.relay ?? false, lifecycle: options.lifecycle ?? false }, undefined, options.listenerPool ?? pool)!;
  if (options.botsEnabled && !preview) {
    const { rows } = await pool.query("UPDATE users SET staff_role='developer' WHERE id=ANY($1::uuid[]) RETURNING id,auth_revision", [[...seed.actors.keys()]]);
    for (const row of rows) Object.assign(seed.actors.get(row.id)!, { staffRole: "developer", accountRevision: Number(row.auth_revision) });
  }
  const app = new Hono();
  const assembled = createApp({ ...config, auth: workosTestAuth(), workos: null }, pool, { from: null, apiKey: null } as never);
  app.onError((assembled as unknown as { errorHandler: ErrorHandler }).errorHandler);
  app.route("/", createCloudV2WorkerRoutes(cp.workers));
  app.route("/api/v0", createCloudApiRoutes(cp.api));
  app.route("/api/mcp", createCloudApiMcpRoutes(cp.api));
  app.use("*", async (c, next) => { c.set("user", seed.actors.get(c.req.header("x-test-actor") ?? "") ?? seed.creator); await next(); });
  if (options.cliMirrors) cp.routes.cliMirrors = true;
  app.route("/", createCloudV2Routes(cp.routes));
  const call = (path: string, method = "GET", body?: unknown, user: AuthedUser = seed.creator, headers: Record<string, string> = {}) => app.request(path, {
    method, headers: { "x-test-actor": user.id, ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const features = "prompt-outbox-v1,workspace-environment-v1,repository-setup-v1,mcp-v1,github-pr-v1,git-identity-v1,workspace-api-v1,local-commands-v1,notify-user-v1,acting-user-v1";
  await pool.query("UPDATE cloud_v2_workspaces SET state='starting',boat_sandbox_id='bx_fixture1234' WHERE id=$1", [seed.workspace.id]);
  const token = await cp.store.rotateWorkerToken(seed.workspace.id), boot = randomUUID();
  // Like the worker's fetch, a body carries its Content-Length (history routes read the session first without one).
  const worker = (path: string, body?: unknown, options: { botFailureReason?: string; features?: string; token?: string; boot?: string; method?: string; reuseContextId?: string; gzip?: boolean } = {}) => {
    const json = body === undefined ? undefined : JSON.stringify(body);
    const payload = json !== undefined && options.gzip ? gzipSync(json) : json;
    return app.request(`/v2/cloud/worker/${path}`, {
      method: options.method ?? "POST", headers: { authorization: `Bearer ${options.token ?? token}`, "x-zeros-worker-boot": options.boot ?? boot,
        "x-zeros-worker-features": options.features ?? features,
        ...(options.botFailureReason ? { "x-zeros-bot-failure-reason": options.botFailureReason } : {}),
        ...(options.reuseContextId ? { "x-zeros-turn-context": options.reuseContextId } : {}),
        ...(options.gzip ? { "content-encoding": "gzip" } : {}),
        ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }) },
      ...(payload === undefined ? {} : { body: payload }),
    });
  };
  const retirementId = randomUUID();
  const hello = async (capabilities = features) => {
    const response = await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) }, { features: capabilities });
    const result = response.ok ? await response.clone().json() as { config: { actingUser?: 1 } } : null;
    if (result?.config.actingUser) {
      const clean = await worker("execution-leases/boot-clean", { retirementId, processes: 0, legacyMaterial: "none" });
      if (!clean.ok) throw new Error(`boot cleanup: ${clean.status}`);
    }
    return response;
  };
  const vault = new DatabaseCloudAgentCredentialService(pool, keys);
  const login = async (user = seed.creator, provider: "claude" | "codex" | "cursor" = "claude") => {
    await pool.query("UPDATE user_identities SET email_verified_at=clock_timestamp() WHERE user_id=$1", [user.id]);
    const id = randomUUID(), secret = `synthetic-${provider}-${user.id}`;
    await vault.put({ ownerUserId: user.id, organizationId: seed.organizationId, credentialId: id, operationId: randomUUID(), expectedRevision: 0,
      displayName: "Fixture", material: { kind: `${provider}-api-key`, apiKey: secret } });
    await vault.setOrganizationConnection(user.id, seed.organizationId, provider, { expectedRevision: 0, credentialId: id, credentialRevision: 1,
      models: [cloudAgentModels(provider)[0]], consent: "zeros-managed" });
    return { id, secret };
  };
  const activate = async (user = seed.creator) => {
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active',execution_initiator_user_id=$2,execution_intent_id=$3 WHERE id=$1",
      [seed.workspace.id, user.id, randomUUID()]);
    const proof = await cp.execution.deps.authority.admit(seed.workspace.id, user.id);
    await pool.query("UPDATE cloud_v2_workspaces SET execution_intent_authority=$2 WHERE id=$1", [seed.workspace.id, executionIntentAuthority(proof)]);
  };
  const prompt = (userMessageId = randomUUID(), extra: Record<string, unknown> = {}) => ({ chatId: "chat", userMessageId,
    agentId: "claude", startedAt: 123, prompt: [{ type: "text", text: "A context-bound turn" }], ...extra });
  const send = (input = prompt(), user = seed.creator) => call(`/v1/cloud-v2/workspaces/${seed.workspace.id}/prompts`, "POST", input, user, { "X-Zeros-Team-Sharing": "1" });
  const dispatch = async (input = prompt(), user = seed.creator) => {
    const sent = await send(input, user);
    if (![200, 201].includes(sent.status)) throw new Error(`prompt admission: ${sent.status} ${await sent.text()}`);
    const pulled = await worker("prompts/pull", { waitMs: 0, held: [] });
    const delivery = CloudV2PromptPullReplySchema.parse(await pulled.json()).prompts.find(value => value.payload.userMessageId === input.userMessageId);
    if (!delivery) throw new Error("prompt was not offered");
    const acknowledged = await worker("prompts/ack", { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId });
    if (acknowledged.status !== 200) throw new Error(`prompt inbox: ${acknowledged.status}`);
    const begin = { userMessageId: input.userMessageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() };
    const response = await worker("prompts/begin", begin);
    if (response.status !== 200) throw new Error(`prompt begin: ${response.status} ${await response.text()}`);
    const begun = CloudV2BeginActiveReplySchema.parse(await response.json());
    return { input, begin, begun, lease: { chatId: input.chatId, userMessageId: input.userMessageId, dispatchId: begin.dispatchId,
      generation: begun.actingUser.generation as string, contextId: begun.contextId as string } };
  };
  const close = async () => {
    cp.connections?.close();
    await cp.lifecycleChanges?.stop();
    cp.runtimeUpdates.close(); await cp.api.credentials.close(); await cp.loginChanges.stop();
    await cp.promptChanges?.stop(); await cp.receiptChanges?.stop(); await cp.localCommandSignals.close(); await cp.stopHandoverSignals(); await cp.stopLiveRecovery();
  };
  // Initial LISTEN readiness invalidates source observations. Complete it
  // before a test starts an admission flight against the assembled router.
  await cp.loginChanges.start();
  return { ...seed, cp, app, call, token, boot, features, worker, hello, login, vault, keys, activate, prompt, send, dispatch, close,
    setActorCommits(enabled: boolean) { Object.assign(config.cloudV2!, { actorCommits: enabled }); },
    workerPublicKeys: [signing.publicKey.export({ type: "spki", format: "pem" }).toString()] };
}
export type ExecutionFixture = Awaited<ReturnType<typeof executionFixture>>;
