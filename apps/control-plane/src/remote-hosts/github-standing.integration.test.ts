import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { githubRoute, githubSwitchRoute, RemoteGithubAccess } from "./github-access.js";
import { REMOTE_GITHUB_STANDING_MS, remoteGithubSigned } from "./github-contract.js";
import { purgeRemoved } from "./removed.js";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
type Pair = ReturnType<typeof pair>;
const id = randomUUID, DAY = 24 * 60 * 60_000;
const host = pair(), office = pair(), user = id(), colleague = id(), org = id();
const own = { machine: id(), hostId: id(), profileId: id() }, shared = { machine: id(), hostId: id(), profileId: id() };
const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const config = { appId: 1234, apiBaseUrl: "https://api.github.test", clientId: id(), clientSecret: id() };
const ALL = { metadata: "read", checks: "read", statuses: "read", deployments: "read", contents: "write", pull_requests: "write", workflows: "write", actions: "write", issues: "write" };
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
const test = it.runIf(!!process.env.TEST_DATABASE_URL);
let device: Pair, connection: string;

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  await resetMigratedTestDatabase(pool);
  for (const person of [user, colleague]) await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [person, person + "@example.test"]);
  await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES ($1,$2,'Test',$3)", [org, "org-" + org, user]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
  await pool.query("INSERT INTO cloud_github_selections(org_id,owner_user_id,selected_method) VALUES ($1,$2,'github-app')", [org, user]);
  await pool.query(`INSERT INTO remote_machines(id,org_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
    VALUES ($1,$2,$3,$4,$5,'Office','prohibited',900000)`, [shared.machine, org, shared.hostId, shared.profileId, office.key]);
});
beforeEach(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  device = pair(); connection = id();
  for (const table of ["remote_github_off", "remote_github_revocations", "remote_github_access", "remote_github_claims", "remote_access_pause", "cloud_github_credentials"]) await pool.query(`DELETE FROM ${table}`);
  await pool.query("DELETE FROM remote_machines WHERE id=$1", [own.machine]);
  await pool.query("UPDATE users SET staff_role='developer', auth_status='active'");
  await pool.query("INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES ($1,$2,$3,$4,$5,'Tower','allowed')", [own.machine, user, own.hostId, own.profileId, host.key]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES ($1,$2)", [own.machine, user]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [shared.machine, user, org]);
  for (const machine of [own.machine, shared.machine]) await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES ($1,$2,$3)", [machine, user, device.key]);
  await pool.query(`INSERT INTO cloud_github_credentials(id,org_id,owner_user_id,method,github_user_id,github_login,key_version,nonce,ciphertext,auth_tag)
    VALUES ($1,$2,$3,'github-app','101','tester',1,$4,$5,$6)`, [connection, org, user, randomBytes(12), randomBytes(32), randomBytes(16)]);
});
afterAll(() => pool.end());

const signed = (context: Parameters<typeof remoteGithubSigned>[0], payload: string, by: Pair) => sign(null, remoteGithubSigned(context, payload), by.privateKey).toString("base64url");
interface Change { standing?: object; use?: object; device?: Pair; host?: Pair; where?: typeof own; as?: "intent"; ask?: "request" }
/** One request of the computer, under what the device signed. */
function request(change: Change = {}) {
  const { hostId, profileId } = change.where ?? own, by = change.host ?? host;
  const text = JSON.stringify({ format: 1, hostId, profileId, project: "owner/web", at: Date.now() - DAY, ...change.standing });
  const standing = { payload: text, deviceKey: device.key, signature: signed(change.as ?? "standing", text, change.device ?? device) };
  const payload = JSON.stringify({ format: 1, hostId, profileId, operationId: id(), at: Date.now(), standing, ...change.use });
  return JSON.stringify({ payload, keyId: createHash("sha256").update(by.key).digest("base64url").slice(0, 16), signature: signed(change.ask ?? "use", payload, by) });
}

function setup(rights: object | null = ALL) {
  const token = randomBytes(32).toString("hex"), account = randomBytes(32).toString("hex"), asked: { permissions: object }[] = [], revoked: string[] = [];
  const state = { repository: 200, scoped: 200, main: "main" as string | undefined, meanwhile: async () => {} };
  const source = vi.fn(async () => ({ accessToken: account, connectionId: connection, assertCurrent: async () => {} }));
  const fetcher: typeof fetch = async (url, init) => {
    const path = String(url).slice(config.apiBaseUrl.length);
    if (init?.method === "DELETE") { revoked.push(JSON.parse(String(init.body)).access_token); return new Response(null, { status: 204 }); }
    if (path.startsWith("/user/installations?")) return Response.json({ total_count: 1, installations: rights ? [{ app_id: 1234, account: { login: "Owner" }, permissions: { ...rights, members: "read" } }] : [] });
    if (path === "/repos/owner/web") return state.repository === 200 ? Response.json({ id: 42, full_name: "owner/web", default_branch: state.main }) : new Response(null, { status: state.repository });
    const { access_token, ...body } = JSON.parse(String(init?.body));
    if (access_token !== account) throw new Error("Wrong connection");
    asked.push(body);
    await state.meanwhile();
    return state.scoped === 200 ? Response.json({ token, expires_at: new Date(Date.now() + 8 * 3_600_000).toISOString() }) : Response.json({ message: "No" }, { status: state.scoped });
  };
  const access = new RemoteGithubAccess(pool, keys, config, source, fetcher);
  const send = async (body: string, path = "github-use") => {
    const reply = await githubRoute(access).request("/v1/remote-hosts/" + path, { method: "POST", body });
    return { status: reply.status, cache: reply.headers.get("cache-control"), answer: await reply.json().catch(() => null) as { state: string; token: string; reason?: string; expiresInMs: number } | null };
  };
  return { send, asked, revoked, token, source, state, sweep: () => access.revocations.sweep() };
}
const reasonOf = async (f: ReturnType<typeof setup>, change?: Change) => { const { answer } = await f.send(request(change)); return answer?.reason ?? answer?.state; };
const audit = async () => (await pool.query("SELECT result,standing,repository_id,user_id,machine_id FROM remote_github_access ORDER BY created_at")).rows;
/** What the person does elsewhere, and how they undo it. */
const pressed = { off: "INSERT INTO remote_github_off(user_id) VALUES ($1)", on: "DELETE FROM remote_github_off WHERE user_id=$1" };

test("gives one repository's access with what a Cloud workspace may do there, for minutes and once", async () => {
  const f = setup(), body = request(), first = await f.send(body);
  expect(first).toMatchObject({ status: 200, cache: "no-store", answer: { state: "token" } });
  expect(first.answer!.token === f.token).toBe(true);
  expect(first.answer!.expiresInMs).toBeGreaterThan(8 * 60_000);
  expect(first.answer!.expiresInMs).toBeLessThanOrEqual(8.5 * 60_000);
  expect(f.asked).toEqual([{ target: "owner", repositories: ["web"], permissions: ALL }]);
  // The same request again gives nothing, and another one gives the next.
  expect((await f.send(body)).status).toBe(409);
  expect(f.asked).toHaveLength(1);
  expect(await reasonOf(f)).toBe("token");
  expect(await audit()).toEqual(Array(2).fill({ result: "issued", standing: true, repository_id: "42", user_id: user, machine_id: own.machine }));
  expect(f.source).toHaveBeenCalledWith(user, null);
});

test.each([
  ["what a smaller installation has", { metadata: "read", contents: "write", issues: "read", checks: "write", secrets: "write" }, { metadata: "read", contents: "write", issues: "read", checks: "read" }],
  ["no write where the App only reads", { metadata: "read", contents: "read", pull_requests: "read" }, { metadata: "read", contents: "read", pull_requests: "read" }],
])("asks for %s, instead of failing", async (_, has, asks) => {
  const f = setup(has);
  expect(await reasonOf(f)).toBe("token");
  expect(f.asked.map(({ permissions }) => permissions)).toEqual([asks]);
});

test("refuses a push to a branch that a workspace goes on with once it is the default one, and the permission stays", async () => {
  const f = setup(), push = () => reasonOf(f, { use: { branch: "next" } });
  expect(await push()).toBe("token");
  f.state.main = "next";
  expect([await push(), f.asked.length]).toEqual(["default-branch", 1]);
  expect((await audit()).map(row => row.result)).toEqual(["issued", "repository-refused"]);
  expect(await reasonOf(f)).toBe("token");
  f.state.main = undefined;
  expect((await f.send(request({ use: { branch: "next" } }))).status).toBe(503);
});

test("says that the repository isn't reachable where the App isn't installed, or not for this repository", async () => {
  const none = setup(null);
  expect([await reasonOf(none), none.asked]).toEqual(["repository-refused", []]);
  const unchosen = setup();
  unchosen.state.scoped = 422;
  expect(await reasonOf(unchosen)).toBe("repository-refused");
  const unseen = setup();
  unseen.state.repository = 404;
  expect([await reasonOf(unseen), unseen.asked]).toEqual(["repository-refused", []]);
  unseen.state.repository = 500;
  expect((await unseen.send(request())).status).toBe(503);
  unseen.source.mockRejectedValueOnce(new HttpError(409, "github_reconnect_required", "x"));
  expect(await reasonOf(unseen)).toBe("github-app-required");
});

test("asks GitHub for nothing where the App has none of these rights: without a list it could give all it has", async () => {
  const f = setup({ administration: "write", secrets: "read" });
  expect(await reasonOf(f)).toBe("repository-refused");
  expect(f.asked).toEqual([]);
});

test("takes only what this device signed for this computer, asked by this computer", async () => {
  const f = setup();
  for (const change of [{ host: pair() }, { device: pair() }, { standing: { hostId: shared.hostId } }, { standing: { profileId: id() } }, { standing: { project: "owner" } },
    { standing: { use: "push" } }, { as: "intent" }, { ask: "request" }, { use: { hostId: id() } }, { use: { operationId: "1" } }] satisfies Change[]) {
    expect((await f.send(request(change))).status, JSON.stringify(Object.keys(change))).toBe(403);
  }
  // Neither kind of signed text is good at the other's door.
  expect((await f.send(request(), "github-access")).status).toBe(403);
  expect([f.asked, f.source.mock.calls, await audit()]).toEqual([[], [], []]);
});

test("ends after thirty days, and with a clock that is wrong gives nothing", async () => {
  const f = setup(), at = (standing: number, use = 0) => reasonOf(f, { standing: { at: Date.now() + standing }, use: { at: Date.now() + use } });
  expect(await at(-REMOTE_GITHUB_STANDING_MS - 1_000)).toBe("ended");
  expect(await at(310_000)).toBe("device-clock-wrong");
  for (const off of [-310_000, 310_000]) expect(await at(-DAY, off)).toBe("computer-clock-wrong");
  expect(f.asked).toEqual([]);
  expect(await at(-REMOTE_GITHUB_STANDING_MS + 60_000)).toBe("token");
});

const LOSSES: [string, string, () => Promise<unknown>][] = [
  ["the device is taken off that computer", "ended", () => pool.query("DELETE FROM remote_machine_devices WHERE device_key=$1", [device.key])],
  ["the computer belongs to somebody else", "ended", async () => {
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES ($1,$2)", [own.machine, colleague]);
    await pool.query("UPDATE remote_machines SET owner_user_id=$2 WHERE id=$1", [own.machine, colleague]);
  }],
  ["the person may connect no computers", "ended", () => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [user])],
  ["their account is closed", "ended", () => pool.query("UPDATE users SET auth_status='deleted' WHERE id=$1", [user])],
  ["GitHub is switched off for their computers", "switched-off", () => pool.query(pressed.off, [user])],
];
test.each(LOSSES)("gives nothing once %s, and takes back what is out", async (_, reason, lose) => {
  const f = setup();
  expect(await reasonOf(f)).toBe("token");
  await f.sweep();
  expect(f.revoked).toEqual([]);
  await lose();
  expect(await reasonOf(f)).toBe(reason);
  expect([f.asked.length, f.source.mock.calls.length]).toEqual([1, 1]);
  await f.sweep();
  expect(f.revoked.map(token => token === f.token)).toEqual([true]);
  await f.sweep();
  expect(f.revoked).toHaveLength(1);
});

test.each(LOSSES)("gives nothing when, while GitHub answers, %s", async (_, reason, lose) => {
  const f = setup();
  f.state.meanwhile = async () => { await lose(); };
  expect(await reasonOf(f)).toBe(reason);
  expect((await audit()).map(({ result }) => result)).toEqual(["not-allowed"]);
  await f.sweep();
  expect(f.revoked.map(token => token === f.token)).toEqual([true]);
});

test("takes back what is out when the computer is removed or the GitHub connection ends", async () => {
  const f = setup();
  await f.send(request());
  await pool.query("DELETE FROM cloud_github_credentials WHERE id=$1", [connection]);
  await f.sweep();
  expect(f.revoked).toHaveLength(1);
  connection = id();
  await pool.query(`INSERT INTO cloud_github_credentials(id,org_id,owner_user_id,method,github_user_id,github_login,key_version,nonce,ciphertext,auth_tag)
    VALUES ($1,$2,$3,'github-app','101','tester',1,$4,$5,$6)`, [connection, org, user, randomBytes(12), randomBytes(32), randomBytes(16)]);
  expect(await reasonOf(f)).toBe("token");
  await f.sweep();
  expect(f.revoked).toHaveLength(1);
  await pool.query("UPDATE remote_machines SET released_at=now(), name=NULL WHERE id=$1", [own.machine]);
  expect((await f.send(request())).status).toBe(403);
  await f.sweep();
  expect(f.revoked).toHaveLength(2);
});

test("never stands on an organization's computer, also for its owner", async () => {
  const f = setup();
  expect(await reasonOf(f, { where: shared, host: office })).toBe("ended");
  expect([f.asked, await audit()]).toEqual([[], []]);
});

test("waits during a pause, without using the request up", async () => {
  const f = setup(), body = request();
  await f.send(request());
  await pool.query("INSERT INTO remote_access_pause(paused) VALUES (true)");
  expect(await f.send(body)).toMatchObject({ status: 503, answer: { error: { code: "remote-access-paused" } } });
  await f.sweep();
  expect(f.revoked).toHaveLength(1);
  await pool.query("DELETE FROM remote_access_pause");
  expect((await f.send(body)).answer).toMatchObject({ state: "token" });
});

test("stops a computer that keeps asking, for that hour and that computer alone", async () => {
  const f = setup(), body = request();
  await pool.query(`INSERT INTO remote_github_access(claim,machine_id,user_id,repository_id,result,standing)
    SELECT decode(lpad(to_hex(n),64,'0'),'hex'),$1,$2,42,'issued',true FROM generate_series(1,240) n`, [own.machine, user]);
  expect((await f.send(body)).status).toBe(503);
  expect(f.asked).toEqual([]);
  await pool.query("UPDATE remote_github_access SET created_at=now()-interval '61 minutes'");
  expect((await f.send(body)).answer).toMatchObject({ state: "token" });
  // Neither presses of a person count, nor another computer's.
  await pool.query("UPDATE remote_github_access SET created_at=now(), standing=false");
  expect(await reasonOf(f)).toBe("token");
  await pool.query("UPDATE remote_github_access SET standing=true, machine_id=$1", [shared.machine]);
  expect(await reasonOf(f)).toBe("token");
});

/** One push that the person pressed for, as before. */
function push(where = own, by = host) {
  const { hostId, profileId } = where, text = JSON.stringify({ format: 1, hostId, profileId, operationId: id(), use: "push", project: "owner/web", at: Date.now() });
  const payload = JSON.stringify({ format: 1, hostId, profileId, intent: { payload: text, deviceKey: device.key, signature: signed("intent", text, device) } });
  return JSON.stringify({ payload, keyId: createHash("sha256").update(by.key).digest("base64url").slice(0, 16), signature: signed("request", payload, by) });
}
test("switched off, a press gives nothing on one's own computers either, and an organization's stay as they are", async () => {
  const f = setup();
  await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES ($1,$2,'Web','organization') ON CONFLICT DO NOTHING", [shared.machine, org]);
  await pool.query(`INSERT INTO remote_machine_projects(machine_id,user_id,project_id,revision,capabilities,other_workspaces)
    VALUES ($1,$2,$1,1,ARRAY['read','push-publish'],true) ON CONFLICT DO NOTHING`, [shared.machine, user]);
  await pool.query(pressed.off, [user]);
  expect((await f.send(push(), "github-access")).answer).toEqual({ state: "refused", reason: "github-app-required" });
  expect(f.source).not.toHaveBeenCalled();
  expect((await f.send(push(shared, office), "github-access")).answer).toMatchObject({ state: "token" });
  await pool.query(pressed.on, [user]);
  expect((await f.send(push(), "github-access")).answer).toMatchObject({ state: "token" });
  expect(f.asked.map(({ permissions }) => permissions)).toEqual(Array(2).fill({ metadata: "read", contents: "write", workflows: "write" }));
});

test("leaves an access that a person pressed for its time, whatever is taken from the computer meanwhile", async () => {
  const f = setup();
  expect((await f.send(push(), "github-access")).answer).toMatchObject({ state: "token" });
  await f.sweep();
  await pool.query("DELETE FROM remote_machine_devices WHERE device_key=$1", [device.key]);
  await f.sweep();
  expect(f.revoked).toEqual([]);
  await pool.query("UPDATE remote_github_revocations SET revoke_at=now()");
  await f.sweep();
  expect(f.revoked).toHaveLength(1);
});

test("keeps the switch for each person, and lets everybody switch it off at any time", async () => {
  const { sweep, ...f } = setup(), app = (as: string) => {
    const outer = new Hono();
    outer.use("*", async (c, next) => { (c as { set(name: string, value: unknown): void }).set("user", { id: as }); await next(); });
    return outer.route("/", githubSwitchRoute({ pool }));
  };
  const press = async (method: string, as = user) => { const reply = await app(as).request("/v1/remote-hosts/github", { method }); return [reply.status, await reply.json()]; };
  expect(await press("GET")).toEqual([200, { enabled: true }]);
  for (let twice = 0; twice < 2; twice++) expect(await press("DELETE")).toEqual([200, { enabled: false }]);
  expect([await press("GET"), await press("GET", colleague)]).toEqual([[200, { enabled: false }], [200, { enabled: true }]]);
  expect(await reasonOf({ sweep, ...f })).toBe("switched-off");
  expect(await press("PUT")).toEqual([200, { enabled: true }]);
  expect(await reasonOf({ sweep, ...f })).toBe("token");
  await pool.query("INSERT INTO remote_access_pause(paused) VALUES (true)");
  expect([await press("GET"), (await press("PUT"))[0], await press("DELETE")]).toEqual([[200, { enabled: true }], 503, [200, { enabled: false }]]);
  await pool.query("DELETE FROM remote_access_pause");
  await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [user]);
  expect([(await press("GET"))[0], (await press("PUT"))[0], await press("DELETE")]).toEqual([403, 403, [200, { enabled: false }]]);
});

test("keeps no repository's name, and the record of one access for thirty days", async () => {
  const f = setup();
  await f.send(request());
  const tables = (await pool.query("SELECT tablename AS name FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'remote_github%'")).rows as { name: string }[];
  expect(tables.map(({ name }) => name).sort()).toEqual(["remote_github_access", "remote_github_claims", "remote_github_off", "remote_github_revocations"]);
  const kept = JSON.stringify(await Promise.all(tables.map(async ({ name }) => (await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${name} t`)).rows)));
  expect(kept).toContain(own.machine);
  expect([f.token, "owner/web", "web\""].filter(word => kept.includes(word))).toEqual([]);
  await pool.query("UPDATE remote_github_access SET created_at=now()-interval '31 days'");
  await purgeRemoved(pool);
  expect(await audit()).toEqual([]);
});
