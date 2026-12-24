import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type CreateAppDependencies } from "../app.js";
import { CloudFileLinks } from "../cloud/file-links/store.js";
import { CloudLocalDevices } from "../cloud/local-commands/devices.js";
import { CloudDeviceMachines } from "../cloud/local-commands/machines.js";
import { CloudMachinePasses } from "../cloud/local-commands/machine-passes.js";
import { CloudDevicePairings } from "../cloud/local-commands/pairings.js";
import { CloudLocalCommands } from "../cloud/local-commands/requests.js";
import { CloudWorkspaceCommands } from "../cloud/local-commands/workspace-commands.js";
import { CloudV2Store } from "../cloud/store.js";
import { loadConfig } from "../config.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { workosTestEnv } from "../test-workos-env.js";
import { directorySigner } from "./directory-signer.js";
import { RemoteGithubAccess } from "./github-access.js";
import { RemoteMachines } from "./machines.js";
import { RemoteMachineSignals } from "./machine-signals.js";

/** What belongs to connected computers, by its address. */
const OURS = /^\/v1\/(?:remote-hosts\/|cloud-v2\/(?:.*\/)?(?:machines|device-pairings|device-approvals|device-approvers|command-approvals|file-links)(?:\/|$))/;
/** A computer asks these with its own key and no person's sign-in: what each answers follows the role by itself. */
const BY_KEY = ["POST /v1/cloud-v2/machines/pass", "POST /v1/remote-hosts/directory", "POST /v1/remote-hosts/github-access", "POST /v1/remote-hosts/room"];
/** All that somebody without the role can still do: take something away. */
const ENDING = [
  "DELETE /v1/cloud-v2/device-approvers/:keyId",
  "DELETE /v1/cloud-v2/device-pairings/:pairingId",
  "DELETE /v1/cloud-v2/file-links/:id",
  "DELETE /v1/cloud-v2/machines/:machineId",
  "DELETE /v1/cloud-v2/workspaces/:id/device-pairings/:pairingId",
  "DELETE /v1/cloud-v2/workspaces/:id/machines/:machineId",
  "DELETE /v1/remote-hosts/machines/:machine",
  "DELETE /v1/remote-hosts/machines/:machine/people/:person",
  "POST /v1/cloud-v2/file-links/:id/pause",
  "POST /v1/remote-hosts/machines/:machine/devices/remove",
  "POST /v1/remote-hosts/machines/:machine/release",
  "POST /v1/remote-hosts/relay/remove",
];

const database = process.env.TEST_DATABASE_URL;
describe.skipIf(!database)("connected computers in Alpha", () => {
  let pool: pg.Pool, jwks: Server, privateKey: CryptoKey, env: Record<string, string>;
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const key = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [key] })));
    await new Promise<void>(done => jwks.listen(0, "127.0.0.1", done));
    env = { ...workosTestEnv(), DATABASE_URL: database!, NODE_ENV: "test", RAILWAY_ENVIRONMENT_NAME: "alpha", AUTH_AUDIENCE: "https://api.example.test",
      AUTH_JWKS_URL: `http://127.0.0.1:${(jwks.address() as { port: number }).port}/jwks.json`,
      REMOTE_MACHINES_ENABLED: "on", REMOTE_DIRECTORY_SECRETS: `1:${randomBytes(32).toString("hex")}`, REMOTE_RELAY_SECRET: randomBytes(32).toString("hex") };
    pool = new pg.Pool({ connectionString: database, max: 8 });
  });
  afterAll(async () => { await pool.end(); await new Promise(done => jwks.close(done)); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  function service() {
    const config = loadConfig(env), keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    const devices = new CloudLocalDevices(pool), requests = new CloudLocalCommands(pool, keys, devices), machines = new CloudDeviceMachines(pool);
    requests.machineTargets = requests.workspaceTargets = true;
    return createApp(config, pool, { from: null, token: null, apiUrl: "", inviteLinkBase: "" }, {
      remoteMachines: new RemoteMachines(pool, directorySigner(config.remoteMachines!.secrets), new RemoteMachineSignals(pool)),
      remoteGithub: new RemoteGithubAccess(pool, keys, { appId: 1, apiBaseUrl: "https://github.example.test", clientId: "id", clientSecret: "secret" }, async () => null),
      cloudV2: { routes: { store: new CloudV2Store(pool), computers: {}, bridgeBaseUrl: "wss://api.example.test", promptOutbox: true, machinePasses: new CloudMachinePasses(pool),
        deviceMachines: machines, devicePairings: new CloudDevicePairings(pool, devices), fileLinks: new CloudFileLinks(pool),
        deviceApprovals: { requests, machines, workspaces: new CloudWorkspaceCommands(requests, async () => {}) } },
      workers: { store: {} }, proxy: { store: {}, logins: () => {} } },
    } as unknown as CreateAppDependencies);
  }
  async function person(app: ReturnType<typeof service>) {
    const subject = "user_" + randomUUID();
    const bearer = await new SignJWT({ sid: randomUUID(), client_id: env.AUTH_DESKTOP_CLIENT_ID, "https://zeros.build/email": `${subject}@example.test`, "https://zeros.build/email_verified": true })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(env.AUTH_ISSUER!).setAudience(env.AUTH_AUDIENCE!).setSubject(subject).setJti(randomUUID()).setIssuedAt().setExpirationTime("1h").sign(privateKey);
    const call = async (method: string, path: string) => {
      const reply = await app.request(path, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: "{}" }) });
      return { status: reply.status, body: await reply.json().catch(() => null) as { error?: { code?: string }; user?: { id: string } } | null };
    };
    return { call, id: (await call("GET", "/v1/me")).body!.user!.id };
  }

  it("ask for the staff role on every route, except where something is only taken away", async () => {
    const app = service(), routes = [...new Set(app.routes.filter(route => route.method !== "ALL" && OURS.test(route.path)).map(route => `${route.method} ${route.path}`))].sort();
    expect(routes).toEqual(expect.arrayContaining([...BY_KEY, ...ENDING, "GET /v1/remote-hosts/machines", "GET /v1/remote-hosts/relay/issuer", "POST /v1/remote-hosts/pull-request",
      "GET /v1/cloud-v2/machines", "GET /v1/cloud-v2/device-approvals", "GET /v1/cloud-v2/file-links", "POST /v1/cloud-v2/device-pairings/redeem"]));
    const refused = async (role: string | null) => {
      const { id, call } = await person(app);
      await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [id, role]);
      const found: string[] = [];
      for (const route of routes) {
        const [method, path] = route.split(" ") as [string, string];
        const { status, body } = await call(method, path.replace(/:[a-z]+/gi, () => randomUUID()));
        if (body?.error?.code === "remote_machines_not_available") { expect(status).toBe(403); found.push(route); }
      }
      return found;
    };
    const asking = routes.filter(route => !BY_KEY.includes(route) && !ENDING.includes(route));
    expect(await refused(null)).toEqual(asking);
    expect(await refused("support_admin")).toEqual(asking);
    expect(await refused("developer")).toEqual([]);
    expect(await refused("platform_owner")).toEqual([]);
  }, 60_000);

  it("read the role at each request, and have an issuer that calls itself Alpha's", async () => {
    const app = service(), { id, call } = await person(app), may = async () => (await call("GET", "/v1/remote-hosts/relay/issuer")).body;
    expect(await may()).toMatchObject({ error: { code: "remote_machines_not_available", message: "Your account can't connect computers yet." } });
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [id]);
    expect(await may()).toMatchObject({ environment: "alpha" });
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [id]);
    expect(await may()).toMatchObject({ error: { code: "remote_machines_not_available" } });
  });
});
