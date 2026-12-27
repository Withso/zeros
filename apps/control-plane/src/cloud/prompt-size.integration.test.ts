import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp, type CreateAppDependencies } from "../app.js";
import { loadConfig } from "../config.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { workosTestEnv } from "../test-workos-env.js";
import { CloudV2Store } from "./store.js";

const database = process.env.TEST_DATABASE_URL;
describe.skipIf(!database)("a large cloud message through the whole app", () => {
  let pool: pg.Pool, jwks: Server, privateKey: CryptoKey, env: Record<string, string>;
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey;
    const key = { ...await exportJWK(keys.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
    jwks = createServer((_request, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [key] })));
    await new Promise<void>(done => jwks.listen(0, "127.0.0.1", done));
    env = { ...workosTestEnv(), DATABASE_URL: database!, NODE_ENV: "test", RAILWAY_ENVIRONMENT_NAME: "alpha", AUTH_AUDIENCE: "https://api.example.test",
      AUTH_JWKS_URL: `http://127.0.0.1:${(jwks.address() as { port: number }).port}/jwks.json` };
    pool = new pg.Pool({ connectionString: database, max: 5 });
  });
  afterAll(async () => { await pool.end(); await new Promise(done => jwks.close(done)); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  it("takes a signed-in person's message with a picture in it, up to the message's own ceiling", async () => {
    const store = new CloudV2Store(pool);
    const app = createApp(loadConfig(env), pool, { from: null, token: null, apiUrl: "", inviteLinkBase: "" }, {
      cloudV2: { routes: { store, computers: {}, bridgeBaseUrl: "wss://api.example.test", promptOutbox: true },
        workers: { store }, proxy: { store: {}, logins: () => {} } },
    } as unknown as CreateAppDependencies);
    const subject = `user_${randomUUID()}`;
    const bearer = await new SignJWT({ sid: randomUUID(), client_id: env.AUTH_DESKTOP_CLIENT_ID,
      "https://zeros.build/email": `${subject}@example.test`, "https://zeros.build/email_verified": true })
      .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(env.AUTH_ISSUER!).setAudience(env.AUTH_AUDIENCE!)
      .setSubject(subject).setJti(randomUUID()).setIssuedAt().setExpirationTime("1h").sign(privateKey);
    const call = (method: string, path: string, body?: unknown) => app.request(path, { method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

    const userId = (await (await call("GET", "/v1/me")).json() as { user: { id: string } }).user.id, organizationId = randomUUID();
    await grantTestPro(pool, userId);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,false,true)",
      [organizationId, `org-${organizationId}`, userId]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, userId]);
    const workspace = await store.createWorkspace({ id: randomUUID(), organizationId, creatorUserId: userId,
      repository: "example/project", branch: "topic", baseBranch: "main", name: "Project", computerBuildId: null });

    const path = `/v1/cloud-v2/workspaces/${workspace.id}/prompts`;
    const message = (bytes: number) => ({ chatId: "native-chat", userMessageId: randomUUID(), agentId: "claude", startedAt: 1234,
      prompt: [{ type: "text", text: "What is in this picture?" }, { type: "image", data: "A".repeat(bytes), mimeType: "image/jpeg" }] });
    const photo = message(300 * 1024), sent = await call("POST", path, photo);
    expect([sent.status, await sent.json()]).toMatchObject([201, { receipt: { userMessageId: photo.userMessageId } }]);
    const { items } = await (await call("GET", `${path}?chatId=native-chat`)).json() as { items: { payload: { prompt: unknown } }[] };
    expect(items.map(item => item.payload.prompt)).toEqual([photo.prompt]);

    const tooLarge = await call("POST", path, message(9 * 1024 * 1024));
    expect([tooLarge.status, await tooLarge.json()]).toEqual([413, { error: { code: "payload_too_large" } }]);
  });
});
