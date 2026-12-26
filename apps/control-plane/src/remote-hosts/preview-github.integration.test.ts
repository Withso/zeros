import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { remoteGithubSigned } from "./github-contract.js";
import { previewGithub } from "./preview-github.js";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
const host = pair(), device = pair(), hostId = randomUUID(), profileId = randomUUID(), user = randomUUID(), machine = randomUUID();
const project = "zeros-dev-tester-1/zd-fixture-shared", proof = "d".repeat(64), base = "https://internal.zeros.build/dev-github/v1/fixture/remote/ab12cd34";
const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
const test = it.runIf(!!process.env.TEST_DATABASE_URL);
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  await resetMigratedTestDatabase(pool);
  await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [user, user + "@example.test"]);
  await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
    VALUES ($1,$2,$3,$4,$5,'Test','allowed',NULL)`, [machine, user, hostId, profileId, host.key]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES ($1,$2)", [machine, user]);
  await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES ($1,$2,$3)", [machine, user, device.key]);
});
afterAll(() => pool.end());

const signed = (context: Parameters<typeof remoteGithubSigned>[0], payload: string, by = device) => sign(null, remoteGithubSigned(context, payload), by.privateKey).toString("base64url");
const byHost = (context: "request" | "use", payload: string) => ({ payload, keyId: createHash("sha256").update(host.key).digest("base64url").slice(0, 16), signature: signed(context, payload, host) });
function request() {
  const text = JSON.stringify({ format: 1, hostId, profileId, operationId: randomUUID(), use: "push", project, at: Date.now() });
  return byHost("request", JSON.stringify({ format: 1, hostId, profileId, intent: { payload: text, deviceKey: device.key, signature: signed("intent", text) } }));
}

test("sends a push's requests to Zeros Internal, naming the person and holding no secret", async () => {
  const calls: [string, string | null, unknown][] = [];
  const access = previewGithub(pool, keys, { id: "ab12cd34", proof, appId: 1234, clientId: "Iv1.synthetic" }, async (url, init) => {
    calls.push([(init?.method ?? "GET") + " " + url, new Headers(init?.headers).get("authorization"), init?.body && JSON.parse(String(init.body))]);
    if (String(url).endsWith("/token/scoped")) return Response.json({ token: "ghu_scoped_synthetic", expires_at: null });
    if (String(url).includes("/user/installations")) return Response.json({ total_count: 1, installations: [
      { app_id: 1234, account: { login: "zeros-dev-tester-1" }, permissions: {} }] });
    return Response.json({ id: 42, full_name: project });
  });
  // Someone who never signed in to this preview through WorkOS has no GitHub here.
  expect(await access.access(request())).toEqual({ state: "refused", reason: "github-app-required" });
  expect(calls).toEqual([]);
  await pool.query("INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link) VALUES ($1,'workos','user_A',$2)", [user, user + "@example.test"]);
  expect(await access.access(request())).toMatchObject({ state: "token", token: "ghu_scoped_synthetic" });
  const handle = `zrg.${proof}.user_A`;
  expect(calls).toEqual([
    [`GET ${base}/repos/${project}`, "Bearer " + handle, undefined],
    [`GET ${base}/user/installations?per_page=100&page=1`, "Bearer " + handle, undefined],
    [`POST ${base}/applications/Iv1.synthetic/token/scoped`, "Basic " + Buffer.from("Iv1.synthetic:" + proof).toString("base64"),
      { access_token: handle, target: "zeros-dev-tester-1", repositories: ["zd-fixture-shared"], permissions: { metadata: "read", contents: "write" } }],
    [`GET ${base}/repos/${project}`, "Bearer ghu_scoped_synthetic", undefined],
  ]);
});

test("asks Zeros Internal for a standing access with exactly the rights it gives", async () => {
  const rights = { metadata: "read", checks: "read", statuses: "read", deployments: "read", contents: "write", pull_requests: "write", workflows: "write", actions: "write", issues: "write" };
  await pool.query("INSERT INTO user_identities(user_id,provider,provider_sub,email_at_link) VALUES ($1,'workos','user_A',$2) ON CONFLICT DO NOTHING", [user, user + "@example.test"]);
  const asked: unknown[] = [];
  const access = previewGithub(pool, keys, { id: "ab12cd34", proof, appId: 1234, clientId: "Iv1.synthetic" }, async (url, init) => {
    if (String(url).endsWith("/token/scoped")) { asked.push(JSON.parse(String(init!.body))); return Response.json({ token: "ghu_scoped_synthetic", expires_at: null }); }
    if (String(url).includes("/user/installations")) return Response.json({ total_count: 1, installations: [{ app_id: 1234, account: { login: "zeros-dev-tester-1" }, permissions: rights }] });
    return Response.json({ id: 42, full_name: project });
  });
  const text = JSON.stringify({ format: 1, hostId, profileId, project, at: Date.now() });
  const reply = await access.use(byHost("use", JSON.stringify({ format: 1, hostId, profileId, operationId: randomUUID(), at: Date.now(),
    standing: { payload: text, deviceKey: device.key, signature: signed("standing", text) } })));
  expect(reply).toMatchObject({ state: "token", token: "ghu_scoped_synthetic" });
  expect(asked).toEqual([{ access_token: `zrg.${proof}.user_A`, target: "zeros-dev-tester-1", repositories: ["zd-fixture-shared"], permissions: rights }]);
});
