import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type pg from "pg";
import { expect } from "vitest";
import type { AuthedUser } from "../../auth.js";
import type { PhonePlatform } from "../../auth-token-contract.js";
import { HttpError } from "../../authz.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { grantTestPro } from "../../test-pro.js";
import type { CloudFileLinks } from "../file-links/store.js";
import { createCloudGithubServices } from "../github-composition.js";
import { CloudTeamSharing } from "../team-sharing/store.js";
import { CloudV2Store } from "../store.js";
import { CloudV2Computers } from "../computer.js";
import { createCloudV2Routes } from "../routes.js";
import type { ProcessLease } from "../process-lease.js";
import type { DeployDrain } from "../deploy-drain.js";
import { CloudLocalDevices } from "./devices.js";
import { CloudDeviceMachines } from "./machines.js";
import { CloudDevicePairings } from "./pairings.js";
import { CloudLocalCommandSignals } from "./signals.js";
import type { LocalDevice } from "./contract.js";
import { CloudLocalCommands } from "./requests.js";
import { CloudWorkspaceCommands } from "./workspace-commands.js";
import { CloudNotifyUser } from "../notify-user/store.js";

/** `teamSharing`: a workspace says who may read and write in it, as on a server. `proofMs`: with `push`, the deliveryProof beat's interval (default 10 s). `listenerPool`: LISTEN on a pool of its own. */
export async function localCommandsFixture(pool: pg.Pool, options: { push?: boolean; proofMs?: number; listenerPool?: pg.Pool; presenceLease?: ProcessLease;
  tokenHandoff?: boolean; drain?: DeployDrain; deviceCommands?: boolean; workspaceCommands?: boolean; fileLinks?: CloudFileLinks; teamSharing?: boolean } = {}) {
  await resetMigratedTestDatabase(pool);
  const store = new CloudV2Store(pool), devices = new CloudLocalDevices(pool), signals = new CloudLocalCommandSignals(options.listenerPool ?? pool, { signIn: options.push === true,
    ...(options.push ? { deliveryProof: { pool, ...(options.proofMs ? { intervalMs: options.proofMs } : {}) } } : {}) });
  const requests = new CloudLocalCommands(pool,{ currentKeyVersion: 1, keys: { 1: Buffer.alloc(32,23).toString("base64url") } },devices);
  if (options.deviceCommands) requests.machineTargets = true;
  if (options.workspaceCommands) requests.workspaceTargets = true;
  const workspaces = options.workspaceCommands ? new CloudWorkspaceCommands(requests, (tx, id, user) => store.wakeForCommand(tx, id, user)) : undefined;
  const notifications = new CloudNotifyUser(pool,devices), machines = new CloudDeviceMachines(pool), pairings = new CloudDevicePairings(pool, devices);
  async function actor(): Promise<AuthedUser> {
    const id = randomUUID(), subject = `user_${id}`, sessionId = `session_${randomUUID()}`;
    const row = (await pool.query("INSERT INTO users(id,email,display_name,staff_role) VALUES($1,$2,'Fixture','developer') RETURNING auth_revision", [id, `${id}@example.test`])).rows[0];
    await grantTestPro(pool, id);
    await pool.query("INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link) VALUES($1,'workos',$2,$3)", [id, subject, `${id}@example.test`]);
    await pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
      VALUES('workos',$1,$2,$3,'desktop','active',now()+interval '1 day')`, [sessionId, subject, id]);
    return { id, identity: { provider: "workos", subject }, email: `${id}@example.test`, displayName: "Fixture", avatarUrl: null,
      accountRevision: Number(row.auth_revision), accountStatus: "active", staffRole: null,
      authentication: { sessionId, clientKind: "desktop", authTime: Math.floor(Date.now()/1000), tokenExpiresAt: Math.floor(Date.now()/1000)+3600 } };
  }
  const owner = await actor(), other = await actor(), organizationId = randomUUID();
  /** The owner signed in on a phone too: same person, a separate authenticated session (`x-test-client: ios` or
   * `android`). Its session row is created on first use, so suites that count the owner's sessions see only the desktop one. */
  const onPhone = (clientKind: PhonePlatform): AuthedUser =>
    ({ ...owner, authentication: { ...owner.authentication, sessionId: `session_${randomUUID()}`, clientKind } });
  const phones = { ios: onPhone("ios"), android: onPhone("android") };
  const phoneSessions: Partial<Record<PhonePlatform, Promise<unknown>>> = {};
  const signInPhone = (phone: PhonePlatform) => phoneSessions[phone] ??= pool.query(`INSERT INTO auth_sessions(provider,provider_session_id,provider_sub,user_id,client_kind,status,provider_session_expires_at)
    VALUES('workos',$1,$2,$3,$4,'active',now()+interval '1 day')`, [phones[phone].authentication.sessionId, owner.identity.subject, owner.id, phone]);
  await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
    VALUES($1,$2,'Fixture',$3,false,true)`, [organizationId, `org-${organizationId}`, owner.id]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [organizationId, owner.id, other.id]);
  const workspace = await store.createWorkspace({ id: randomUUID(), organizationId, creatorUserId: owner.id, name: "Fixture",
    repository: "example/project", ...(options.teamSharing ? { sourceRepositoryId: "42" } : {}), branch: "work", baseBranch: "main", computerBuildId: null });
  const workspaceId = workspace.id;
  await store.transition(workspaceId, ["creating"], "stopped");
  const github = options.teamSharing ? createCloudGithubServices(pool, null, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32,27).toString("base64url") } }, store,
    async () => { throw new Error("Unexpected GitHub request"); }) : undefined;
  /** One control-plane process's routes; another call is another process on the same database. */
  const routes = (presenceLease: ProcessLease | null | undefined = options.presenceLease, drain: DeployDrain | null | undefined = options.drain, promptOutbox = true) => {
    const app = new Hono();
    app.use("*", async (c, next) => {
      // Signed in before these routes, as with a paired machine's pass.
      if (c.get("user")) return next();
      const phone = c.req.header("x-test-client");
      const user = c.req.header("x-test-actor") === other.id ? other : phone === "ios" || phone === "android" ? phones[phone] : owner;
      // `x-test-session`: another login of the same person on the same client (a suite creates its auth_sessions row).
      const sessionId = c.req.header("x-test-session");
      c.set("user", sessionId ? { ...user, authentication: { ...user.authentication!, sessionId } } : user); await next(); });
    app.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ error: { code: error.code } }, error.status);
      throw error;
    });
    app.route("/", createCloudV2Routes({ store, computers: new CloudV2Computers(pool), promptOutbox,
      localDevices: { devices, signals, requests, notifications, ...(options.push ? { push: true } : {}),
        ...(presenceLease ? { presenceLease } : {}), ...(options.tokenHandoff ? { tokenHandoff: true } : {}), ...(drain ? { drain } : {}) }, remoteHead: async () => null,
      deviceMachines: machines, devicePairings: pairings, ...(options.deviceCommands ? { deviceApprovals: { requests, machines, ...(workspaces ? { workspaces } : {}) } } : {}), ...(options.fileLinks ? { fileLinks: options.fileLinks } : {}),
      ...(github ? { github, teamSharing: new CloudTeamSharing(pool, store, github) } : {}), bridgeBaseUrl: "wss://api.example.test", installedRepositories: async () => [] }));
    return app;
  };
  const app = routes();
  const call = (path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => app.request(path, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  async function register(deviceId = randomUUID(), user = owner, requestId = randomUUID(), name = "Fixture Mac", features = "") {
    const input = { requestId, name, capabilities: ["local-commands-v1"] };
    const response = await call(`/v1/cloud-v2/devices/${deviceId}`, "PUT", input, { "x-test-actor": user.id, ...(features ? { "x-zeros-client-features": features } : {}) });
    expect(response.status).toBe(200);
    const result = await response.json() as { device: LocalDevice };
    const headers = { "x-test-actor": user.id, "x-zeros-device-id": deviceId,
      "x-zeros-device-registration": result.device.registrationId, "x-zeros-device-instance": result.device.instanceId };
    return { ...result, headers, input };
  }
  const prompt = (chatId = "chat", userMessageId = randomUUID()) => ({ chatId, userMessageId, agentId: "codex" as const,
    prompt: [{ type: "text" as const, text: "Fixture prompt" }], startedAt: 1234 });
  const submit = (input = prompt(), headers: Record<string, string> = {}) => call(`/v1/cloud-v2/workspaces/${workspaceId}/prompts`, "POST", input, headers);
  const submitFromPhone = async (phone: PhonePlatform, input = prompt(), headers: Record<string, string> = {}) => {
    await signInPhone(phone);
    return submit(input, { ...headers, "x-test-client": phone });
  };
  return { pool, store, devices, machines, pairings, signals, requests, workspaces, notifications, owner, other, submitFromPhone, organizationId, workspaceId, app, routes, call, register, prompt, submit };
}
export type LocalCommandsFixture = Awaited<ReturnType<typeof localCommandsFixture>>;

export async function localDeviceStream(f: LocalCommandsFixture, mac: Awaited<ReturnType<LocalCommandsFixture["register"]>>, app = f.app) {
  const controller = new AbortController();
  const response = await app.request(`/v1/cloud-v2/devices/${mac.device.deviceId}/events`, { headers: mac.headers, signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader(), decoder = new TextDecoder();
  let buffered = "";
  return {
    async event(name: string): Promise<any> {
      for (;;) {
        const end = buffered.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffered.slice(0,end); buffered = buffered.slice(end+2);
          if (frame.includes(`event: ${name}\n`)) return JSON.parse(frame.split("data: ")[1]!);
        } else {
          const value = await reader.read();
          if (value.done) throw new Error("channel ended before expected event");
          buffered += decoder.decode(value.value,{ stream: true });
        }
      }
    },
    async close() { controller.abort(); await reader.cancel(); },
  };
}
