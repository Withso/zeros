import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { CloudGithubConnectionStore } from "../cloud/github-connections-store.js";
import type { GithubBackendConfig } from "../config.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { githubRoute, remoteGithub } from "./github-access.js";
import { remoteGithubSigned } from "./github-contract.js";

// Whose GitHub connection a push uses. A Zeros Dev preview looks it up in another way (preview-github.ts), so no run there shows this.
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }), id = randomUUID;
const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const test = it.runIf(!!process.env.TEST_DATABASE_URL), github = "https://api.github.test";
const person = { id: "123", login: "person" }, other = { id: "456", login: "somebody-else" };
const app = (accessToken: string) => ({ method: "github-app" as const, accessToken, refreshToken: "refresh-" + accessToken, expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 });
const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
beforeAll(async () => { if (process.env.TEST_DATABASE_URL) await resetMigratedTestDatabase(pool); });
afterEach(() => { vi.unstubAllGlobals(); });
afterAll(() => pool.end());

/** A person with an account and a team, and one computer: their own or the team's. Nobody here has Pro, and Cloud for Personal is off. */
async function world(computer: "own" | "team", { cloud = true, accountConnection = true } = {}) {
  const user = id(), team = id(), personal = id(), machine = id(), project = id(), hostId = id(), profileId = id(), host = pair(), device = pair(), own = computer === "own";
  await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [user, user + "@example.test"]);
  await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
    VALUES ($1,$2,'Team',$3,false,$6),($4,$5,'Personal',$3,true,false)`, [team, "team-" + team, user, personal, "personal-" + personal, cloud]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$3,'owner'),($2,$3,'owner')", [team, personal, user]);
  await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES ($1,$2,'Web','organization')", [project, team]);
  await pool.query(`INSERT INTO remote_machines(id,org_id,owner_user_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
    VALUES ($1,$2,$3,$4,$5,$6,'Test','prohibited',$7)`, [machine, own ? null : team, own ? user : null, hostId, profileId, host.key, own ? null : 900_000]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3)", [machine, user, own ? null : team]);
  await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES ($1,$2,$3)", [machine, user, device.key]);
  if (!own) await pool.query(`INSERT INTO remote_machine_projects(machine_id,user_id,project_id,revision,capabilities,other_workspaces)
    VALUES ($1,$2,$3,1,ARRAY['read','push-publish'],true)`, [machine, user, project]);
  /** With which connection GitHub was asked for a pass. */
  const used: string[] = [], state = { onRepository: async () => {} };
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/user") return Response.json({ id: Number(person.id), login: person.login });
    if (path === "/user/installations") return Response.json({ total_count: 0, installations: [] });
    if (path === "/repos/owner/web") { await state.onRepository(); return Response.json({ id: 42, full_name: "owner/web" }); }
    if (!path.endsWith("/token/scoped")) throw new Error("Unexpected request " + path);
    used.push(JSON.parse(String(init!.body)).access_token);
    return Response.json({ token: "ghu_scoped_token", expires_at: new Date(Date.now() + 3_600_000).toISOString() });
  });
  const config = { appId: 99, clientId: "client", clientSecret: "secret", apiBaseUrl: github, accountConnection } as GithubBackendConfig;
  const store = new CloudGithubConnectionStore(pool, keys, { accountConnection }), scope = { userId: user, organizationId: team };
  const push = async () => {
    const text = JSON.stringify({ format: 1, hostId, profileId, operationId: id(), use: "push", project: "owner/web", at: Date.now() });
    const intent = { payload: text, deviceKey: device.key, signature: sign(null, remoteGithubSigned("intent", text), device.privateKey).toString("base64url") };
    const payload = JSON.stringify({ format: 1, hostId, profileId, intent });
    const response = await githubRoute(remoteGithub(pool, keys, config)).request("/v1/remote-hosts/github-access", { method: "POST", body: JSON.stringify({
      payload, keyId: createHash("sha256").update(host.key).digest("base64url").slice(0, 16), signature: sign(null, remoteGithubSigned("request", payload), host.privateKey).toString("base64url") }) });
    const answer = await response.json().catch(() => ({})) as { state?: string; reason?: string };
    return [response.status, answer.reason ?? answer.state];
  };
  return { used, state, store, scope, push,
    connect: (as = person, token = "account-token", intent: "connect" | "switch" = "connect") => store.saveAccount(user, { intent, select: true }, as, app(token)),
    choose: async () => store.select(scope, await store.fingerprint(scope), "github-app", async () => {}) };
}

test("someone's own computer uses their account's connection, without Pro and without Cloud", async () => {
  const w = await world("own");
  expect(await w.push()).toEqual([200, "github-app-required"]);
  await w.connect();
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["account-token"]);
});

test("a connection that changes while their own computer asks gives nothing", async () => {
  const w = await world("own");
  await w.connect();
  w.state.onRepository = async () => { w.state.onRepository = async () => {}; await w.connect(other, "other-token", "switch"); };
  expect(await w.push()).toEqual([200, "github-app-required"]);
  expect(w.used).toEqual([]);
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["other-token"]);
});

test.each([["with", true], ["without", false]] as const)("the computer of a team %s Cloud uses the same connection, also when nothing was chosen for the team", async (_, cloud) => {
  const w = await world("team", { cloud });
  expect(await w.push()).toEqual([200, "github-app-required"]);
  await w.connect();
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["account-token"]);
});

test("a no for one team counts there, also while the computer asks", async () => {
  const w = await world("team"), stop = async () => w.store.disconnect(w.scope, await w.store.fingerprint(w.scope), "github-app");
  await w.connect();
  await w.choose();
  w.state.onRepository = async () => { w.state.onRepository = async () => {}; await stop(); };
  expect(await w.push()).toEqual([200, "github-app-required"]);
  expect(await w.push()).toEqual([200, "github-app-required"]);
  expect(w.used).toEqual([]);
  await w.choose();
  expect(await w.push()).toEqual([200, "token"]);
  await w.store.save(w.scope, await w.store.fingerprint(w.scope), person, { method: "pat", accessToken: "personal-token", expiresAt: null });
  await w.store.select(w.scope, await w.store.fingerprint(w.scope), "pat", async () => {});
  expect(await w.push()).toEqual([200, "github-app-required"]);
  expect(w.used).toEqual(["account-token"]);
});

test("a server with one connection for each organization keeps using the team's own", async () => {
  const w = await world("team", { accountConnection: false });
  await w.connect();
  expect(await w.push()).toEqual([200, "github-app-required"]);
  await w.store.save(w.scope, await w.store.fingerprint(w.scope), person, app("team-token"));
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["team-token"]);
});

test("someone's own computer uses their account's connection also on a server with one connection for each organization", async () => {
  const w = await world("own", { accountConnection: false });
  expect(await w.push()).toEqual([200, "github-app-required"]);
  await w.connect();
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["account-token"]);
});

test("turning the account connection on moves nothing for somebody whose account has one, so turning it off finds the team's own again", async () => {
  const w = await world("team", { accountConnection: false });
  await w.connect();
  await w.store.save(w.scope, await w.store.fingerprint(w.scope), person, app("team-token"));
  const rows = async () => (await pool.query("SELECT id,org_id,version,generation FROM cloud_github_credentials WHERE owner_user_id=$1 ORDER BY id", [w.scope.userId])).rows;
  const before = await rows(), on = new CloudGithubConnectionStore(pool, keys, { accountConnection: true });
  expect(before).toHaveLength(2);
  expect((await on.account(w.scope.userId))?.row?.login).toBe(person.login);
  expect(await on.fingerprint(w.scope)).not.toBe(await w.store.fingerprint(w.scope));
  expect((await on.status(w.scope)).selectedMethod).toBe("github-app");
  expect(await rows()).toEqual(before);
  expect(await w.push()).toEqual([200, "token"]);
  expect(w.used).toEqual(["team-token"]);
});
