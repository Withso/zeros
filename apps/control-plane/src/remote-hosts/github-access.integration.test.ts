import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { RemoteGithubAccess, githubRoute, githubSourcesRoute, pullRequestRoute } from "./github-access.js";
import { remoteGithubSigned } from "./github-contract.js";
import { purgeRemoved } from "./removed.js";

const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
const id = randomUUID;
const host = pair(), device = pair(), hostId = id(), profileId = id(), user = id(), machine = id(), org = id(), project = id();
const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const config = { appId: 1234, apiBaseUrl: "https://api.github.test", clientId: id(), clientSecret: id() };
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
const test = it.runIf(!!process.env.TEST_DATABASE_URL);
beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  await resetMigratedTestDatabase(pool);
  await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [user, user + "@example.test"]);
  await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES ($1,$2,'Test',$3)", [org,"org-"+org,user]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org,user]);
  await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES ($1,$2,'Web','organization')", [project,org]);
  await pool.query(`INSERT INTO remote_machines(id,org_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
    VALUES ($1,$2,$3,$4,$5,'Test','prohibited',900000)`, [machine,org,hostId,profileId,host.key]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3)", [machine,user,org]);
  await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES ($1,$2,$3)", [machine,user,device.key]);
  await pool.query(`INSERT INTO remote_machine_projects(machine_id,user_id,project_id,revision,capabilities,other_workspaces)
    VALUES ($1,$2,$3,1,ARRAY['read','push-publish'],true)`, [machine,user,project]);
});
afterAll(() => pool.end());

function request(use = "push", change = {}, signer = device, outer = host, pullRequest?: object, branch?: string) {
  const text = JSON.stringify({ format: 1, hostId, profileId, operationId: id(), use, project: "owner/web", at: Date.now(), ...change });
  const intent = { payload: text, deviceKey: device.key, signature: sign(null, remoteGithubSigned("intent", text), signer.privateKey).toString("base64url") };
  const payload = JSON.stringify({ format: 1, hostId, profileId, intent, ...(pullRequest && { pullRequest }), ...(branch && { branch }) });
  return JSON.stringify({ payload, keyId: createHash("sha256").update(host.key).digest("base64url").slice(0,16),
    signature: sign(null, remoteGithubSigned("request", payload), outer.privateKey).toString("base64url") });
}

function setup(named = "owner/web") {
  const scoped = randomBytes(32).toString("hex"), account = randomBytes(32).toString("hex");
  const owner = named.split("/")[0]!;
  const calls: unknown[] = [];
  const state = { revoked: false, revokeFailure: 503, attempts: 0, fail: 0, scopedStatus: 0, pat: false, workflows: false, main: undefined as string | undefined };
  const fresh = { refuseFor: 0, reads: [] as number[] };
  const source = vi.fn(async () => state.pat ? null : { accessToken: account, assertCurrent: async () => {} });
  const fetcher: typeof fetch = async (url, init) => {
    if (init?.method === "DELETE") {
      state.attempts++;
      if (JSON.parse(String(init.body)).access_token !== scoped) throw new Error("Wrong revocation");
      return new Response(null, { status: state.revoked ? 204 : state.revokeFailure });
    }
    if (new Headers(init?.headers).get("authorization") === "Bearer " + scoped) {
      fresh.reads.push(performance.now());
      if (fresh.reads.at(-1)! - fresh.reads[0]! < fresh.refuseFor) return new Response(null, { status: 401 });
    }
    if (state.fail === 200) return Response.json(null);
    if (state.fail === 408) throw new Error(scoped);
    if (state.fail) return Response.json({ message: "upstream " + scoped + " " + named }, { status: state.fail, headers: state.fail === 403 ? { "retry-after": "1" } : {} });
    if (String(url).includes("/user/installations?")) return Response.json({ total_count: 2, installations: [
      { app_id: 1234, account: { login: "other" }, permissions: { workflows: "write" } },
      { app_id: 1234, account: { login: owner }, permissions: state.workflows ? { workflows: "write" } : {} },
    ] });
    if (String(url).endsWith("/repos/" + named)) return Response.json({ id: 42, full_name: named, default_branch: state.main });
    if (!String(url).endsWith("/applications/" + config.clientId + "/token/scoped")) throw new Error("Unexpected request");
    const { access_token, ...body } = JSON.parse(String(init?.body));
    if (access_token !== account) throw new Error("Wrong connection");
    calls.push(body);
    if (state.scopedStatus) return new Response(null, { status: state.scopedStatus });
    return Response.json({ token: scoped, expires_at: new Date(Date.now()+3_600_000).toISOString() });
  };
  const restart = () => new RemoteGithubAccess(pool, keys, config, source, fetcher);
  const send = (body: string) => githubRoute(restart()).request("/v1/remote-hosts/github-access", { method: "POST", body });
  return { send, restart, calls, state, source, scoped, account, fresh };
}

test("checks both proofs, clock and membership before using the person's selected connection", async () => {
  const f = setup();
  for (const bad of [request("push", {}, pair()), request("push", {}, device, pair()), request("push", { hostId: id() })])
    expect((await f.send(bad)).status).toBe(403);
  for (const at of [Date.now()-310_000,Date.now()+310_000])
    expect(await (await f.send(request("push", { at }))).json()).toEqual({ state: "refused", reason: "device-clock-wrong" });
  await pool.query("UPDATE remote_machine_projects SET capabilities=ARRAY['read']");
  const denied = await (await f.send(request())).json();
  await pool.query("UPDATE remote_machine_projects SET capabilities=ARRAY['read','push-publish']");
  expect(denied).toEqual({ state: "refused", reason: "not-allowed" });
  expect(f.source).not.toHaveBeenCalled();
  f.state.pat = true;
  expect(await (await f.send(request())).json()).toEqual({ state: "refused", reason: "github-app-required" });
});

test("two replicas answer once, persist only ciphertext and retry revocation after restart", async () => {
  const f = setup();
  for (const use of ["push", "fetch"]) {
    const body = request(use);
    const responses = await Promise.all([f.send(body),f.send(body)]);
    expect(responses.map(r => r.status).sort()).toEqual([200,409]);
    const success = responses.find(r => r.ok)!;
    expect(success.headers.get("cache-control")).toBe("no-store");
    const reply = await success.json() as { token: string; expiresInMs: number };
    expect(reply.token === f.scoped).toBe(true);
    expect(reply.expiresInMs).toBeLessThanOrEqual(600_000);
    expect(f.calls.at(-1)).toEqual({ target: "owner", repositories: ["web"], permissions: { metadata: "read", contents: use === "push" ? "write" : "read" } });
    expect((await f.send(body)).status).toBe(409);
  }
  expect(f.calls).toHaveLength(2);
  const rows = (await pool.query("SELECT * FROM remote_github_access JOIN remote_github_revocations USING (claim) WHERE result='issued'")).rows;
  expect(rows).toHaveLength(1);
  const claims = (await pool.query("SELECT * FROM remote_github_claims WHERE expires_at <= now() + interval '1 hour'")).rows;
  expect(claims).toHaveLength(1);
  expect(Object.keys(claims[0]).sort()).toEqual(["claim","expires_at"]);
  await pool.query("UPDATE remote_github_claims SET expires_at=now() WHERE expires_at <= now()+interval '1 hour'");
  expect(rows.every(r => r.repository_id === "42" && r.user_id === user && r.machine_id === machine && !r.ciphertext.includes(f.scoped))).toBe(true);
  expect([f.scoped,f.account,"owner/web"].some(value => JSON.stringify(rows).includes(value))).toBe(false);
  const count = async () => (await pool.query("SELECT 1 FROM remote_github_revocations")).rowCount;
  await pool.query("UPDATE remote_github_revocations SET revoke_at=now()");
  await f.restart().revocations.sweep();
  expect(await count()).toBe(2);
  expect((await pool.query("SELECT 1 FROM remote_github_claims WHERE expires_at <= now()")).rowCount).toBe(0);
  f.state.revoked = true;
  await pool.query("UPDATE remote_github_revocations SET revoke_at=now()");
  await f.restart().revocations.sweep();
  expect(await count()).toBe(0);
  await pool.query("UPDATE remote_github_access SET created_at=now()-interval '29 days'");
  await purgeRemoved(pool);
  expect((await pool.query("SELECT 1 FROM remote_github_access")).rowCount).toBeGreaterThan(0);
  await pool.query("UPDATE remote_github_access SET created_at=now()-interval '31 days'");
  await purgeRemoved(pool);
  expect((await pool.query("SELECT 1 FROM remote_github_access")).rowCount).toBe(0);
});

test("while connections are paused it gives no token, takes back the ones it gave, and doesn't use up the operation", async () => {
  const f = setup(), pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause(paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);
  const kept = async () => (await pool.query("SELECT 1 FROM remote_github_revocations")).rowCount;
  expect((await f.send(request())).status).toBe(200);
  f.state.revoked = true;
  await f.restart().revocations.sweep();
  expect(await kept()).toBe(1);
  await pause(true);
  const body = request(), refused = await f.send(body);
  expect([refused.status, await refused.json()]).toEqual([503, { error: { code: "remote-access-paused", message: "Zeros has paused connections between computers. Nothing was removed." } }]);
  await f.restart().revocations.sweep();
  expect(await kept()).toBe(0);
  await pause(false);
  expect(await (await f.send(body)).json()).toMatchObject({ state: "token" });
});

test("only a clear refusal loses repository access, and a lost reply never allows another mint", async () => {
  const f = setup();
  for (const status of [403,429,500,503,408,200,404]) {
    f.state.fail = status;
    const body = request(), reply = await f.send(body);
    expect(reply.status).toBe(status === 404 ? 200 : 503);
    const text = await reply.text();
    expect(text.includes(f.scoped)).toBe(false);
    expect(text.includes("repository-refused")).toBe(status === 404);
    expect((await f.send(body)).status).toBe(409);
  }
});

test("requests workflows only on a push where this App installation has write", async () => {
  const f = setup();
  f.state.workflows = true;
  expect((await f.send(request())).status).toBe(200);
  expect(f.calls[0]).toMatchObject({ permissions: { contents: "write", workflows: "write" } });
  expect((await f.send(request("fetch"))).status).toBe(200);
  expect(f.calls[1]).toEqual({ target: "owner", repositories: ["web"], permissions: { metadata: "read", contents: "read" } });
});

test("gives no push to a branch of GitHub's that a workspace goes on with once it is the default one, asked anew each time", async () => {
  const f = setup(), push = (branch?: string) => f.send(request("push", {}, device, host, undefined, branch));
  f.state.main = "main";
  expect(await (await push("next")).json()).toMatchObject({ state: "token" });
  // Somebody makes it the default one on GitHub.
  f.state.main = "next";
  expect(await (await push("next")).json()).toEqual({ state: "refused", reason: "default-branch" });
  expect(f.calls).toHaveLength(1);
  expect((await pool.query("SELECT result FROM remote_github_access ORDER BY created_at DESC LIMIT 1")).rows).toEqual([{ result: "repository-refused" }]);
  expect(await (await push("main")).json()).toMatchObject({ state: "token" });
  // A workspace with a branch of its own isn't asked about it.
  expect(await (await push()).json()).toMatchObject({ state: "token" });
  f.state.main = undefined;
  expect((await push("next")).status).toBe(503);
  expect(f.calls).toHaveLength(3);
  expect((await f.send(request("fetch", {}, device, host, undefined, "next"))).status).toBe(403);
});

test("a personal machine needs no projects, but only its owner may ask", async () => {
  const f = setup();
  await pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1",[machine]);
  expect(await (await f.send(request())).json()).toEqual({ state: "refused", reason: "not-a-member" });
  await pool.query("UPDATE remote_machines SET org_id=NULL, owner_user_id=$1, max_age_ms=NULL WHERE id=$2",[user,machine]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES ($1,$2)",[machine,user]);
  await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES ($1,$2,$3)",[machine,user,device.key]);
  expect((await f.send(request("push"))).status).toBe(200);
  expect(f.calls).toHaveLength(1);
});

test("distinguishes a renamed repository, a removed App and a sign-in that needs renewal", async () => {
  const f = setup();
  for (const [status, reason] of [[301, "repository-refused"], [401, "github-app-required"]] as const) {
    f.state.fail = status;
    const reply = await f.send(request());
    expect.soft(reply.status).toBe(200);
    expect.soft(await reply.json().catch(() => null)).toEqual({ state: "refused", reason });
  }
  f.state.fail = 0;
  for (const code of ["github_reconnect_required", "github_connection_required", "github_authorization_expired",
    "github_refresh_uncertain", "github_installation_required"]) {
    f.source.mockRejectedValueOnce(new HttpError(409, code, f.account));
    const reply = await f.send(request());
    expect.soft(await reply.json().catch(() => null)).toEqual({ state: "refused", reason: "github-app-required" });
  }
  expect(f.calls).toHaveLength(0);
});

test("retries a 422 while the token is live and deletes the ciphertext without another request on natural expiry", async () => {
  const f = setup();
  f.state.revokeFailure = 422;
  const operationId = id();
  expect((await f.send(request("fetch", { operationId }))).status).toBe(200);
  const claim = createHash("sha256").update(device.key + "/" + operationId).digest();
  await pool.query("UPDATE remote_github_revocations SET revoke_at=now() WHERE claim=$1", [claim]);
  await f.restart().revocations.sweep();
  expect(f.state.attempts).toBe(1);
  expect((await pool.query("SELECT 1 FROM remote_github_revocations WHERE claim=$1", [claim])).rowCount).toBe(1);
  await pool.query("UPDATE remote_github_revocations SET revoke_at=now(), expires_at=now()-interval '1 second' WHERE claim=$1", [claim]);
  await f.restart().revocations.sweep();
  expect(f.state.attempts).toBe(1);
  expect((await pool.query("SELECT 1 FROM remote_github_revocations WHERE claim=$1", [claim])).rowCount).toBe(0);
});

test("reports installation suspension, denied access and required SSO as repository refusals", async () => {
  const f = setup();
  for (const code of ["github_installation_suspended", "github_cloud_access_denied", "github_sso_required"]) {
    f.source.mockRejectedValueOnce(new HttpError(403, code, f.account));
    const reply = await f.send(request());
    expect.soft(await reply.json().catch(() => null)).toEqual({ state: "refused", reason: "repository-refused" });
  }
  expect(f.calls).toHaveLength(0);
});

test("gives a newly issued token time to become readable without minting twice", async () => {
  await Promise.all([3_000, Infinity].map(async refusedFor => {
    const f = setup();
    f.fresh.refuseFor = refusedFor;
    const reply = await f.send(request());
    const reads = f.fresh.reads;
    expect(reads.at(-1)! - reads[0]!).toBeGreaterThanOrEqual(Math.min(refusedFor, 9_000));
    expect(reads.length).toBeLessThanOrEqual(11);
    expect(f.calls).toHaveLength(1);
    if (refusedFor === Infinity) {
      expect(reply.status).toBe(503);
      expect((await reply.text()).includes(f.scoped)).toBe(false);
    } else {
      expect(reply.status).toBe(200);
      expect((await reply.json() as { token: string }).token === f.scoped).toBe(true);
    }
  }));
}, 30_000);

test("a 401 from the scoped-token endpoint is a service failure", async () => {
  const f = setup();
  f.state.scopedStatus = 401;
  const reply = await f.send(request());
  expect(reply.status).toBeGreaterThanOrEqual(500);
  expect(f.calls).toHaveLength(1);
});

test("keeps a repository's name in no table and no log, whatever became of the request", async () => {
  const named = "planted-owner/planted-repository", f = setup(named), said: unknown[][] = [];
  const spies = (["log", "info", "warn", "error", "debug"] as const).map(level => vi.spyOn(console, level).mockImplementation((...args) => { said.push(args); }));
  try {
    for (const use of ["push", "fetch"]) expect((await f.send(request(use, { project: named }))).status).toBe(200);
    for (const status of [500, 404, 403, 301]) {
      f.state.fail = status;
      await f.send(request("push", { project: named }));
    }
    f.state.fail = 0;
    await pool.query("UPDATE remote_github_revocations SET revoke_at=now()");
    await f.restart().revocations.sweep();
  } finally { for (const spy of spies) spy.mockRestore(); }
  const tables = (await pool.query("SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")).rows as { name: string }[];
  expect(tables.length).toBeGreaterThan(100);
  const kept = [...said.map(line => JSON.stringify(line, (_key, value) => value instanceof Error ? String(value.stack) : value))];
  for (const { name } of tables) for (const { row } of (await pool.query(`SELECT to_jsonb(t)::text AS row FROM ${name} t`)).rows as { row: string }[]) kept.push(`${name} ${row}`);
  expect(kept.some(row => row.includes(machine))).toBe(true);
  for (const word of ["planted", Buffer.from("planted").toString("hex"), Buffer.from("planted-").toString("base64").slice(0, 8)])
    expect(kept.filter(row => row.includes(word))).toEqual([]);
});

const asked = { head: "zeros/" + id(), base: "main", title: "Fix the login", body: "Closes #7.\n\nWith tests.", draft: false };
const digest = (pull: typeof asked) => createHash("sha256").update(JSON.stringify({ base: pull.base, body: pull.body, draft: pull.draft, head: pull.head, title: pull.title })).digest("base64url");
const pull = (sent: object = asked, signedFor = asked) => request("pull-request", { pullRequest: digest(signedFor) }, device, host, sent);

function github(f: ReturnType<typeof setup>, answers: { found?: number[]; create?: () => Response }) {
  const sent: { method: string; url: string; body?: unknown; token: string | null }[] = [], found = [...answers.found ?? []];
  const own = Reflect.get(f.restart(), "fetcher") as typeof fetch;
  const fetcher: typeof fetch = async (url, init) => {
    if (!String(url).includes("/pulls")) return own(url, init);
    sent.push({ method: init?.method ?? "GET", url: String(url), ...(init?.body && { body: JSON.parse(String(init.body)) }), token: new Headers(init?.headers).get("authorization") });
    if (init?.method === "POST") return answers.create!();
    const number = found.shift();
    return Response.json(number ? [{ number }] : []);
  };
  const access = new RemoteGithubAccess(pool, keys, config, f.source, fetcher);
  return { sent, send: async (body: string) => githubRoute(access).request("/v1/remote-hosts/github-access", { method: "POST", body }) };
}

test("opens a pull request with exactly the words the device signed, and keeps the right to itself", async () => {
  const f = setup(), g = github(f, { create: () => Response.json({ number: 12, html_url: "https://elsewhere.test" }, { status: 201 }) });
  f.state.revoked = true;
  const body = pull(), reply = await g.send(body);
  expect(await reply.json()).toEqual({ state: "pull-request", number: 12, url: "https://github.com/owner/web/pull/12", existing: false });
  expect(g.sent.map(({ method, body }) => [method, body])).toEqual([["GET", undefined], ["POST", asked]]);
  expect(g.sent.every(({ token }) => token === "Bearer " + f.scoped)).toBe(true);
  expect(f.calls).toEqual([{ target: "owner", repositories: ["web"], permissions: { metadata: "read", contents: "read", pull_requests: "write" } }]);
  // The scoped token is over at once, and the same press opens nothing twice.
  expect(f.state.attempts).toBe(1);
  expect((await g.send(body)).status).toBe(409);
  expect(g.sent).toHaveLength(2);
});

test("opens and finds the pull request of a branch with a name of its own", async () => {
  const f = setup(), g = github(f, { create: () => Response.json({ number: 12 }, { status: 201 }) }), named = { ...asked, head: "ada/fix-the-login#2" };
  expect(await (await g.send(pull(named, named))).json()).toMatchObject({ state: "pull-request", number: 12 });
  expect([new URL(g.sent[0]!.url).searchParams.get("head"), g.sent[1]!.body]).toEqual(["owner:ada/fix-the-login#2", named]);
  await makeOffice();
  const l = look([row(7)]);
  expect(await (await l.send({ head: named.head })).json()).toEqual({ pullRequest: { number: 7, state: "open" } });
  expect(new URL(l.asked[0]!.url).searchParams.get("head")).toBe("owner:ada/fix-the-login#2");
});

test("gives a host nothing when it changes a word after the press", async () => {
  const f = setup(), g = github(f, {});
  for (const change of [{ title: "Another title" }, { body: "" }, { base: "release" }, { head: "zeros/" + id() }, { draft: true }])
    expect((await g.send(pull({ ...asked, ...change }))).status).toBe(403);
  expect((await g.send(request("pull-request", { pullRequest: digest(asked) }))).status).toBe(403);
  expect((await g.send(request("push", {}, device, host, asked))).status).toBe(403);
  expect([g.sent, f.calls]).toEqual([[], []]);
});

test.each([
  ["finds the one this branch already has", { found: [7] }, { state: "pull-request", number: 7, url: "https://github.com/owner/web/pull/7", existing: true }, 1],
  ["finds the one somebody opened meanwhile", { found: [0, 8], create: () => Response.json({ errors: [{ message: "A pull request already exists for owner:x." }] }, { status: 422 }) },
    { state: "pull-request", number: 8, url: "https://github.com/owner/web/pull/8", existing: true }, 3],
  ["finds its own after GitHub's answer was lost", { found: [0, 9], create: () => { throw new Error("socket"); } },
    { state: "pull-request", number: 9, url: "https://github.com/owner/web/pull/9", existing: false }, 3],
  ["says that there is nothing to open", { create: () => Response.json({ errors: [{ message: "No commits between main and zeros/x" }] }, { status: 422 }) }, { state: "refused", reason: "pull-request-empty" }, 2],
  ["says that GitHub refused it", { create: () => Response.json({ message: "Validation Failed" }, { status: 422 }) }, { state: "refused", reason: "pull-request-refused" }, 3],
] as const)("%s", async (_, answers, expected, asks) => {
  const f = setup(), g = github(f, answers as never);
  expect(await (await g.send(pull())).json()).toEqual(expected);
  expect(g.sent).toHaveLength(asks);
});

test("logs why GitHub refused, without a name or a word of theirs", async () => {
  const f = setup(), warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const said = async (answer: unknown, project = "owner/web") => {
      warn.mockClear();
      const g = github(setup(project), { create: () => Response.json(answer, { status: 422 }) }), body = request("pull-request", { pullRequest: digest(asked), project }, device, host, asked);
      expect(await (await g.send(body)).json()).toEqual({ state: "refused", reason: "pull-request-refused" });
      expect(warn).toHaveBeenCalledOnce();
      return String(warn.mock.calls[0]).replace("[remote-machines] pull_request_refused: ", "");
    };
    expect(await said({ message: "Validation Failed", errors: [{ resource: "PullRequest", field: "head", code: "invalid" }, { field: "base", code: "invalid" }] })).toBe("head invalid; base invalid");
    expect(await said({ message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "not all refs are readable" }] })).toBe("custom not all refs are readable");
    expect(await said({ message: "Validation Failed", errors: [{ code: "custom", message: `Can't merge Some-Owner:${asked.head} into MAIN of some-owner/a.b, not axb\n${asked.title}: ${asked.body}` }] }, "some-owner/a.b"))
      .toBe("custom Can't merge …:… into … of …, not axb …: …");
    expect(await said({ message: "Validation Failed", errors: ["x".repeat(900)] })).toBe("x".repeat(200));
    expect(await said({ message: "Validation Failed" })).toBe("Validation Failed");
    expect(await said("no")).toBe("no reason");
    f.state.scopedStatus = 422;
    warn.mockClear();
    expect(await (await github(f, {}).send(pull())).json()).toEqual({ state: "refused", reason: "pull-request-refused" });
    expect(warn).toHaveBeenCalledOnce();
  } finally { warn.mockRestore(); }
});

test("never reads an outage as a refusal", async () => {
  const f = setup(), g = github(f, { create: () => new Response(null, { status: 502 }) });
  expect((await g.send(pull())).status).toBe(503);
});

test("says so when the GitHub App may not open pull requests", async () => {
  const f = setup(), g = github(f, {});
  f.state.scopedStatus = 422;
  expect(await (await g.send(pull())).json()).toEqual({ state: "refused", reason: "pull-request-refused" });
  expect(g.sent).toEqual([]);
});

const branch = "zeros/" + id(), row = (number: number, change = {}) => ({ number, title: "Secret plan", body: "Not for Zeros", state: "open", draft: false, merged_at: null, head: { repo: { full_name: "Owner/Web" } }, ...change });
const office = { machine: id(), hostId: id() };
/** The organization's own computer, whatever the tests above made of theirs. */
const makeOffice = async () => {
  const made = await pool.query(`INSERT INTO remote_machines(id,org_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
    VALUES ($1,$2,$3,$4,$5,'Office','prohibited',900000) ON CONFLICT DO NOTHING`, [office.machine,org,office.hostId,id(),pair().key]);
  if (made.rowCount) await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3)", [office.machine,user,org]);
};
/** A signed-in person looks, and GitHub answers with `rows`. */
function look(rows: unknown, options: { status?: number; as?: string; connected?: boolean; error?: Error } = {}) {
  const asked: { url: string; token: string | null }[] = [], connections: unknown[] = [];
  const access = new RemoteGithubAccess(pool, keys, config, async (...who) => {
    connections.push(who);
    if (options.error) throw options.error;
    return options.connected === false ? null : { accessToken: "own-token", assertCurrent: async () => {} };
  }, async (url, init) => {
    asked.push({ url: String(url), token: new Headers(init?.headers).get("authorization") });
    return Response.json(rows, { status: options.status ?? 200 });
  });
  const app = new Hono();
  app.use("*", async (c, next) => { (c as { set(name: string, value: unknown): void }).set("user", { id: options.as ?? user }); await next(); });
  app.route("/", pullRequestRoute(access));
  return { asked, connections, send: (change = {}) => app.request("/v1/remote-hosts/pull-request", { method: "POST", body: JSON.stringify({ hostId: office.hostId, project: "owner/web", head: branch, ...change }) }) };
}

test.each([
  ["the open one before a newer closed one", [row(9, { state: "closed" }), row(7)], { number: 7, state: "open" }],
  ["a draft", [row(7, { draft: true })], { number: 7, state: "draft" }],
  ["the newest, when none is open", [row(9, { state: "closed", merged_at: "2026-12-23T00:00:00Z" }), row(7, { state: "closed" })], { number: 9, state: "merged" }],
  ["a closed one", [row(7, { state: "closed" })], { number: 7, state: "closed" }],
  ["none, when only a fork has that branch", [row(7, { head: { repo: { full_name: "owner/web-fork" } } }), row(6, { head: { repo: null } })], null],
  ["none", [], null],
])("shows a person %s, as that person and without its words", async (_, rows, expected) => {
  await makeOffice();
  const f = look(rows), reply = await f.send();
  expect(await reply.json()).toEqual({ pullRequest: expected });
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(f.connections).toEqual([[user, org]]);
  expect(f.asked).toEqual([{ token: "Bearer own-token",
    url: "https://api.github.test/repos/owner/web/pulls?state=all&head=owner%3A" + encodeURIComponent(branch) + "&sort=created&direction=desc&per_page=30" }]);
});

/** The same for what a new workspace there can go on with. */
function sources(options: { as?: string; connected?: boolean; status?: number; error?: Error; searchedOut?: boolean } = {}) {
  const asked: string[] = [], source = vi.fn(async () => {
    if (options.error) throw options.error;
    return options.connected === false ? null : { accessToken: "own-token", assertCurrent: async () => {} };
  });
  const access = new RemoteGithubAccess(pool, keys, config, source, async (url, init) => {
    const path = String(url).slice(config.apiBaseUrl.length);
    asked.push(`${new Headers(init?.headers).get("authorization")} ${path}`);
    if (options.status) return Response.json({ message: "Not for you" }, { status: options.status });
    if (path === "/repos/owner/web") return Response.json({ id: 42, name: "web", full_name: "owner/web", owner: { login: "owner" }, default_branch: "main", private: true, archived: false, disabled: false });
    const issue = { number: 21, title: "Login fails", html_url: "https://github.com/owner/web/issues/21", state: "open", created_at: "2026-12-20T10:00:00Z", user: { login: "mira" }, body: "On Safari.", comments: 0, labels: [] };
    if (path.startsWith("/search/issues") && options.searchedOut) return new Response(null, { status: 403, headers: { "x-ratelimit-remaining": "0" } });
    if (path.startsWith("/search/issues")) return Response.json({ total_count: 1, items: [issue] });
    if (path.includes("/issues")) return Response.json(path.endsWith("/21") ? issue : [issue]);
    return Response.json(path.includes("/branches") ? [{ name: "main", commit: {} }, { name: "ada/fix" }] : [
      { number: 12, title: "Fix the login", html_url: "https://github.com/owner/web/pull/12", draft: true, body: "Secret plan", head: { ref: "ada/fix", repo: { full_name: "owner/web" } }, base: { ref: "main" } },
      { number: 13, title: "From a fork", html_url: "https://github.com/owner/web/pull/13", head: { ref: "main", repo: null }, base: { ref: "main" } }]);
  });
  const app = new Hono();
  app.use("*", async (c, next) => { (c as { set(name: string, value: unknown): void }).set("user", { id: options.as ?? user }); await next(); });
  app.route("/", githubSourcesRoute(access));
  return { asked, source, send: (change = {}) => app.request("/v1/remote-hosts/github-sources", { method: "POST", body: JSON.stringify({ hostId: office.hostId, project: "owner/web", kind: "branches", ...change }) }) };
}

test("lists the branches or open pull requests of a repository there, seen as this person", async () => {
  await makeOffice();
  const f = sources(), reply = await f.send();
  expect(await reply.json()).toEqual({ branches: [{ name: "main", isDefault: true }, { name: "ada/fix", isDefault: false }] });
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(await (await f.send({ kind: "pulls" })).json()).toEqual({ pullRequests: [
    { number: 12, title: "Fix the login", url: "https://github.com/owner/web/pull/12", isDraft: true, headBranch: "ada/fix", baseBranch: "main", headRepository: "owner/web" },
    { number: 13, title: "From a fork", url: "https://github.com/owner/web/pull/13", isDraft: false, headBranch: "main", baseBranch: "main", headRepository: null }] });
  expect(f.source.mock.calls).toEqual([[user, org], [user, org]]);
  expect(f.asked.every(line => line.startsWith("Bearer own-token /repos"))).toBe(true);
  expect(f.asked).toHaveLength(4);
});

test("reads the open issues of a repository there, a search in them and one whole, seen as this person", async () => {
  await makeOffice();
  const f = sources(), found = { issues: [{ number: 21, title: "Login fails", createdAt: "2026-12-20T10:00:00Z" }] };
  expect(await (await f.send({ kind: "issues" })).json()).toEqual(found);
  expect(await (await f.send({ kind: "issues", search: "login" })).json()).toEqual(found);
  const reply = await f.send({ kind: "issue", number: 21 });
  expect(reply.headers.get("cache-control")).toBe("no-store");
  expect(await reply.json()).toEqual({ number: 21, title: "Login fails", url: "https://github.com/owner/web/issues/21", state: "open", author: "mira", createdAt: "2026-12-20T10:00:00Z", labels: [], body: "On Safari.", comments: [], omittedComments: 0 });
  expect(f.source.mock.calls).toEqual([[user, org], [user, org], [user, org]]);
  expect(f.asked.every(line => line.startsWith("Bearer own-token /"))).toBe(true);
  for (const change of [{ kind: "issue" }, { kind: "issue", number: 0 }, { kind: "branches", search: "login" }, { kind: "issues", search: "x".repeat(201) }]) expect((await f.send(change)).status).toBe(400);
});

test("asks GitHub for no more searches of a person once it takes none, and still lists", async () => {
  await makeOffice();
  const f = sources({ searchedOut: true }), searches = () => f.asked.filter(line => line.includes("/search/")).length;
  for (const search of ["login", "logout"]) expect([(await f.send({ kind: "issues", search })).status, searches()]).toEqual([429, 1]);
  expect((await f.send({ kind: "issues" })).status).toBe(200);
});

test("lists nothing for somebody who may not use that computer, and says what is missing otherwise", async () => {
  await makeOffice();
  const stranger = id();
  await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [stranger, stranger + "@example.test"]);
  for (const [as, change] of [[stranger, {}], [user, { hostId: id() }]] as const) {
    const f = sources({ as });
    expect((await f.send(change)).status).toBe(404);
    expect([f.asked, f.source.mock.calls]).toEqual([[], []]);
  }
  await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [stranger]);
  expect((await sources({ as: stranger }).send()).status).toBe(403);
  for (const change of [{ project: "owner" }, { kind: "tags" }, { title: "x" }]) expect((await sources().send(change)).status).toBe(400);
  for (const [options, status, code] of [[{ connected: false }, 409, "github_connection_required"], [{ error: new HttpError(409, "github_authorization_expired", "x") }, 409, null], [{ status: 404 }, 404, null], [{ status: 502 }, 503, null]] as const) {
    const reply = await sources(options).send(), { error } = await reply.json() as { error: { code: string } };
    expect([JSON.stringify(options), reply.status, code ?? error.code]).toEqual([JSON.stringify(options), status, error.code]);
  }
});

test("asks GitHub nothing for somebody who may not use that computer now", async () => {
  await makeOffice();
  const stranger = id(), left = id();
  for (const person of [stranger, left]) await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [person, person + "@example.test"]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'member')", [org, left]);
  await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3)", [office.machine, left, org]);
  expect((await look([], { as: left }).send()).status).toBe(200);
  await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, left]);
  for (const [as, change] of [[stranger, {}], [left, {}], [user, { hostId: id() }]] as const) {
    const f = look([], { as });
    expect((await f.send(change)).status).toBe(404);
    expect([f.asked, f.connections]).toEqual([[], []]);
  }
  for (const change of [{ head: "../main" }, { project: "owner" }, { title: "x" }]) expect((await look([]).send(change)).status).toBe(400);
});

test("keeps GitHub's refusal apart from an outage, and neither reads as this person's own sign-in", async () => {
  await makeOffice();
  for (const [options, status] of [[{ connected: false }, 409], [{ status: 404 }, 409], [{ status: 401 }, 409], [{ status: 502 }, 503],
    [{ error: new HttpError(409, "github_authorization_expired", "x") }, 409], [{ error: new HttpError(503, "github_unavailable", "x") }, 503], [{ error: new Error("socket") }, 503]] as const)
    expect((await look({}, options).send()).status, JSON.stringify(options)).toBe(status);
});
