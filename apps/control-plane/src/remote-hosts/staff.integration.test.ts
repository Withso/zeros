import { hostedTestEnv } from "../test-hosted-env.js";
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
import { AgentHandoverDelivery } from "./handover-delivery.js";
import { RemoteMachines } from "./machines.js";
import { RemoteMachineSignals } from "./machine-signals.js";
import { relayIssuer } from "./relay-issuer.js";

/** What belongs to connected computers, by its address. */
const OURS = /^\/v1\/(?:remote-hosts\/|cloud-v2\/(?:.*\/)?(?:machines|device-pairings|device-approvals|device-approvers|command-approvals|file-links)(?:\/|$))/;
/** A computer asks these with its own key and no person's sign-in: what each answers follows the role by itself. */
const BY_KEY = ["POST /v1/cloud-v2/machines/pass", "POST /v1/remote-hosts/directory", "POST /v1/remote-hosts/github-access", "POST /v1/remote-hosts/github-use", "POST /v1/remote-hosts/handovers",
  "POST /v1/remote-hosts/handovers/report", "POST /v1/remote-hosts/room"];
/** All that somebody without the role can still do: take something away. */
const ENDING = [
  "DELETE /v1/cloud-v2/device-approvers/:keyId",
  "DELETE /v1/cloud-v2/device-pairings/:pairingId",
  "DELETE /v1/cloud-v2/file-links/:id",
  "DELETE /v1/cloud-v2/machines/:machineId",
  "DELETE /v1/cloud-v2/workspaces/:id/device-pairings/:pairingId",
  "DELETE /v1/cloud-v2/workspaces/:id/machines/:machineId",
  "DELETE /v1/remote-hosts/github",
  "DELETE /v1/remote-hosts/machines/:machine",
  "DELETE /v1/remote-hosts/machines/:machine/people/:person",
  "POST /v1/cloud-v2/file-links/:id/pause",
  "POST /v1/remote-hosts/machines/:machine/devices/remove",
  "POST /v1/remote-hosts/machines/:machine/release",
  "POST /v1/remote-hosts/relay/remove",
];
/** GitHub as this person, without any computer: a pause of their connections is no matter here. */
const APART = ["POST /v1/remote-hosts/pull-request", "POST /v1/remote-hosts/pull-request/act"];
/** The switch for everybody, for a platform owner alone. */
const SWITCH = ["GET /v1/remote-hosts/pause", "PUT /v1/remote-hosts/pause"];

const database = process.env.TEST_DATABASE_URL;
describe.skipIf(!database)("connected computers in Alpha", () => {
  let pool: pg.Pool, jwks: Server, privateKey: CryptoKey, env: Record<string, string>;
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const key = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [key] })));
    await new Promise<void>(done => jwks.listen(0, "127.0.0.1", done));
    env = { ...workosTestEnv(), DATABASE_URL: database!, NODE_ENV: "test", ...hostedTestEnv(), RAILWAY_ENVIRONMENT_NAME: "alpha", AUTH_AUDIENCE: "https://api.example.test",
      AUTH_JWKS_URL: `http://127.0.0.1:${(jwks.address() as { port: number }).port}/jwks.json`,
      REMOTE_MACHINES_ENABLED: "on", REMOTE_DIRECTORY_SECRETS: `1:${randomBytes(32).toString("hex")}`, REMOTE_RELAY_SECRET: randomBytes(32).toString("hex") };
    pool = new pg.Pool({ connectionString: database, max: 8 });
  });
  afterAll(async () => { await pool.end(); await new Promise(done => jwks.close(done)); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  function service(on = pool, handovers = true, policy: "legacy" | "current" | "paused" = "legacy") {
    const config = loadConfig(env), keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
    // Keep exercising the older staff-only and per-server pause paths independently of boot settings.
    if (policy === "legacy") {
      delete config.remoteMachines!.everyone;
      delete config.remoteMachines!.countUsage;
    } else if (policy === "paused") config.remoteMachines!.paused = true;
    const devices = new CloudLocalDevices(on), requests = new CloudLocalCommands(on, keys, devices), machines = new CloudDeviceMachines(on);
    requests.machineTargets = requests.workspaceTargets = true;
    return createApp(config, on, { from: null, token: null, apiUrl: "", inviteLinkBase: "" }, {
      remoteMachines: new RemoteMachines(on, directorySigner(config.remoteMachines!.secrets), new RemoteMachineSignals(on)),
      ...(handovers && { agentHandovers: new AgentHandoverDelivery(on, keys, new RemoteMachineSignals(on)) }),
      remoteGithub: new RemoteGithubAccess(on, keys, { appId: 1, apiBaseUrl: "https://github.example.test", clientId: "id", clientSecret: "secret" }, async () => null),
      cloudV2: { routes: { store: new CloudV2Store(on), computers: {}, bridgeBaseUrl: "wss://api.example.test", promptOutbox: true, machinePasses: new CloudMachinePasses(on),
        deviceMachines: machines, devicePairings: new CloudDevicePairings(on, devices), fileLinks: new CloudFileLinks(on),
        deviceApprovals: { requests, machines, workspaces: new CloudWorkspaceCommands(requests, async () => {}) } },
      workers: { store: {} }, proxy: { store: {}, logins: () => {} } },
    } as unknown as CreateAppDependencies);
  }
  async function person(app: ReturnType<typeof service>) {
    const subject = "user_" + randomUUID();
    const bearer = await new SignJWT({ sid: randomUUID(), client_id: env.AUTH_DESKTOP_CLIENT_ID, "https://zeros.build/email": `${subject}@example.test`, "https://zeros.build/email_verified": true })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(env.AUTH_ISSUER!).setAudience(env.AUTH_AUDIENCE!).setSubject(subject).setJti(randomUUID()).setIssuedAt().setExpirationTime("1h").sign(privateKey);
    const call = async (method: string, path: string, body: unknown = {}) => {
      const reply = await app.request(path, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
      return { status: reply.status, body: await reply.json().catch(() => null) as { error?: { code?: string }; user?: { id: string } } | null };
    };
    return { call, id: (await call("GET", "/v1/me")).body!.user!.id };
  }

  const routesOf = (app: ReturnType<typeof service>) =>
    [...new Set(app.routes.filter(route => route.method !== "ALL" && OURS.test(route.path)).map(route => `${route.method} ${route.path}`))].sort();
  /** Which routes answer this person with `code`. */
  async function answering(app: ReturnType<typeof service>, role: string | null, code: string) {
    const { id, call } = await person(app), found: string[] = [], statuses = new Set<number>();
    await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [id, role]);
    for (const route of routesOf(app)) {
      const [method, path] = route.split(" ") as [string, string];
      const { status, body } = await call(method, path.replace(/:[a-z]+/gi, () => randomUUID()));
      if (body?.error?.code === code) { statuses.add(status); found.push(route); }
    }
    return { found, statuses: [...statuses] };
  }

  it("ask for the staff role on every route, except where something is only taken away", async () => {
    const app = service(), routes = routesOf(app);
    expect(routes).toEqual(expect.arrayContaining([...BY_KEY, ...ENDING, ...SWITCH, "GET /v1/remote-hosts/machines", "GET /v1/remote-hosts/relay/issuer", ...APART,
      "POST /v1/remote-hosts/handovers/answer", "POST /v1/remote-hosts/handovers/questions",
      "GET /v1/cloud-v2/machines", "GET /v1/cloud-v2/device-approvals", "GET /v1/cloud-v2/file-links", "POST /v1/cloud-v2/device-pairings/redeem"]));
    const refused = (role: string | null) => answering(app, role, "remote_machines_not_available");
    const asking = { found: routes.filter(route => ![...BY_KEY, ...ENDING, ...SWITCH].includes(route)), statuses: [403] };
    expect(await refused(null)).toEqual(asking);
    expect(await refused("support_admin")).toEqual(asking);
    expect(await refused("developer")).toEqual({ found: [], statuses: [] });
    expect(await refused("platform_owner")).toEqual({ found: [], statuses: [] });
  }, 60_000);

  it("open to everybody by the server's own setting, and the account says so before anything else is asked", async () => {
    const own = new pg.Pool({ connectionString: database, max: 8 }), held = new pg.Pool({ connectionString: database, max: 2 }), closed = service();
    try {
      const open = service(own, true, "current"), says = async (app: typeof open, role: string | null) => {
        const { id, call } = await person(app);
        await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [id, role]);
        return ((await call("GET", "/v1/me")).body as { capabilities?: object }).capabilities;
      };
      expect(await says(open, "developer")).toHaveProperty("remoteUsage", true);
      const may = { remoteMachines: true };
      for (const role of [null, "support_admin", "developer"]) {
        expect((await answering(open, role, "remote_machines_not_available")).found).toEqual([]);
        expect(await says(open, role)).toMatchObject(may);
      }
      // The same database, and a server without the setting: as before.
      expect((await answering(closed, null, "remote_machines_not_available")).found).toContain("POST /v1/remote-hosts/relay/ticket");
      expect(await says(closed, null)).not.toHaveProperty("remoteMachines");
      expect(await says(closed, "support_admin")).not.toHaveProperty("remoteMachines");
      expect(await says(closed, "developer")).toMatchObject(may);
      // A pause holds everybody then, and says so rather than that they may not.
      const paused = service(held, true, "paused");
      expect((await (await person(paused)).call("POST", "/v1/remote-hosts/relay/ticket")).body).toMatchObject({ error: { code: "remote-access-paused" } });
      expect(await says(paused, null)).toMatchObject(may);
    } finally { await Promise.all([own.end(), held.end()]); }
  }, 60_000);

  it.each(["legacy", "current"] as const)("honor the platform owner’s database pause on every route (%s)", async policy => {
    const app = service(pool, true, policy), routes = routesOf(app), owner = await person(app), other = await person(app), path = "/v1/remote-hosts/pause";
    await pool.query("UPDATE users SET staff_role='platform_owner', display_name='Arun' WHERE id=$1", [owner.id]);
    for (const role of [null, "support_admin", "developer"]) {
      await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [other.id, role]);
      expect([(await other.call("GET", path)).status, (await other.call("PUT", path, { paused: true, reason: null })).status]).toEqual([404, 404]);
    }
    expect((await owner.call("GET", path)).body).toEqual({ paused: false, byServer: false, changedAt: null, changedBy: null, reason: null });
    expect((await owner.call("PUT", path, { paused: true })).status).toBe(400);

    const paused = await owner.call("PUT", path, { paused: true, reason: "A rehearsal" });
    expect(paused).toMatchObject({ status: 200, body: { paused: true, byServer: false, changedAt: expect.any(String), changedBy: "Arun", reason: "A rehearsal" } });
    const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
    const protocol = await import(new URL("remote-machines.ts", root).href) as { RemoteAccessPauseSchema: { parse(value: unknown): unknown } };
    expect(protocol.RemoteAccessPauseSchema.parse(paused.body)).toEqual(paused.body);
    // Pressed again, it still says who paused it first, and since when.
    expect((await owner.call("PUT", path, { paused: true, reason: "Again" })).body).toEqual(paused.body);
    // A paired computer's own reading waits too, as its stream does.
    const own = "GET /v1/cloud-v2/machines/:machineId/approver-revocations";
    const still = { found: routes.filter(route => (route === own || !route.startsWith("GET ")) && ![...BY_KEY, ...ENDING, ...SWITCH, ...APART].includes(route)), statuses: [503] };
    expect(still.found).toEqual(expect.arrayContaining(["POST /v1/remote-hosts/relay/ticket", "POST /v1/cloud-v2/device-pairings/redeem", "POST /v1/cloud-v2/file-links/:id/resume"]));
    expect(await answering(app, "developer", "remote-access-paused")).toEqual(still);
    expect(await answering(app, "platform_owner", "remote-access-paused")).toEqual(still);
    expect((await answering(app, null, "remote-access-paused")).found).toEqual(policy === "current" ? still.found : []);

    expect((await owner.call("PUT", path, { paused: false, reason: null })).body).toMatchObject({ paused: false, reason: null });
    expect((await answering(app, "developer", "remote-access-paused")).found).toEqual([]);
  }, 60_000);

  it("are paused by the server's own setting too, which the switch can't end", async () => {
    const open = service();
    const own = new pg.Pool({ connectionString: database, max: 2 });
    try {
      const app = service(own, true, "paused"), owner = await person(app);
      await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [owner.id]);
      expect((await owner.call("PUT", "/v1/remote-hosts/pause", { paused: false, reason: null })).body).toMatchObject({ paused: false, byServer: true });
      expect((await owner.call("POST", "/v1/remote-hosts/relay/ticket")).body).toMatchObject({ error: { code: "remote-access-paused" } });
      // A service without the setting isn't.
      expect((await answering(open, "developer", "remote-access-paused")).found).toEqual([]);
    } finally { await own.end(); }
  }, 60_000);

  it("hear nothing of agents' work from a server without that switch, with a person's sign-in or a computer's own key", async () => {
    const asks = async (app: ReturnType<typeof service>, path: string) => {
      const { call } = await person(app), nobody = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      return [(await call("POST", path)).status, nobody.status];
    };
    const without = service(pool, false), paths = routesOf(service()).filter(route => !routesOf(without).includes(route)).map(route => route.split(" ")[1]!);
    expect(paths).toEqual(["/v1/remote-hosts/handovers", "/v1/remote-hosts/handovers/answer", "/v1/remote-hosts/handovers/go-on", "/v1/remote-hosts/handovers/questions", "/v1/remote-hosts/handovers/report"]);
    for (const path of paths) expect([path, await asks(without, path)]).toEqual([path, [404, 401]]);
    for (const path of ["/v1/remote-hosts/handovers", "/v1/remote-hosts/handovers/report"]) expect([path, await asks(service(), path)]).toEqual([path, [400, 400]]);
  });

  it.each([["alpha", 1], ["production", 2]] as const)("read the role at each request, and have an issuer of %s's own", async (place, secrets) => {
    const before = { ...env }, all = Array.from({ length: secrets }, () => randomBytes(32));
    Object.assign(env, { RAILWAY_ENVIRONMENT_NAME: place, REMOTE_RELAY_SECRET: secrets === 1 ? all[0]!.toString("hex") : all.map((secret, index) => `${index + 1}:${secret.toString("hex")}`).join(",") });
    const app = service(), { id, call } = await person(app), may = async () => (await call("GET", "/v1/remote-hosts/relay/issuer")).body;
    expect(await may()).toMatchObject({ error: { code: "remote_machines_not_available", message: "Your account can't connect computers yet." } });
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [id]);
    const issuer = relayIssuer(all, place), roomKey = randomBytes(32).toString("base64url"), roomId = randomBytes(16).toString("base64url");
    expect(await may()).toEqual({ environment: place, requestKey: issuer.publicKeys.request, ticketKey: issuer.publicKeys.ticket });
    const { request } = (await call("POST", "/v1/remote-hosts/relay/reserve", { roomId, roomKey })).body as unknown as { request: { body: string } };
    expect(JSON.parse(request.body)).toMatchObject({ environment: place, owner: relayIssuer(all[0]!, place).owner(id), roomId, roomKey });
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [id]);
    expect(await may()).toMatchObject({ error: { code: "remote_machines_not_available" } });
    Object.assign(env, before);
  });
});
