import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { RemoteGithubAccess, pullRequestRoute } from "./github-access.js";

const id = randomUUID, user = id(), org = id(), own = { machine: id(), hostId: id() }, office = { machine: id(), hostId: id() };
const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
const config = { appId: 1234, apiBaseUrl: "https://api.github.test", clientId: id(), clientSecret: id() };
const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }), test = it.runIf(!!process.env.TEST_DATABASE_URL);
const HEAD = "a".repeat(40), BASE = "b".repeat(40), MERGED = "c".repeat(40), branch = "ada/fix-login";

beforeAll(async () => {
  if (!process.env.TEST_DATABASE_URL) return;
  await resetMigratedTestDatabase(pool);
  await pool.query("INSERT INTO users(id,email,staff_role) VALUES ($1,$2,'developer')", [user, user + "@example.test"]);
  await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES ($1,$2,'Test',$3)", [org, "org-" + org, user]);
  await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [org, user]);
  for (const [{ machine, hostId }, team] of [[own, null], [office, org]] as const) {
    await pool.query(`INSERT INTO remote_machines(id,org_id,owner_user_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
      VALUES ($1,$2,$3,$4,$5,$6,'Test','prohibited',$7)`, [machine, team, team ? null : user, hostId, id(), randomBytes(32).toString("base64url"), team && 900_000]);
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES ($1,$2,$3)", [machine, user, team]);
  }
  const project = id();
  await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES ($1,$2,'Web','organization')", [project, org]);
  await pool.query(`INSERT INTO remote_machine_projects(machine_id,user_id,project_id,revision,capabilities,other_workspaces)
    VALUES ($1,$2,$3,1,ARRAY['read','push-publish'],true)`, [office.machine, user, project]);
});
beforeEach(async () => { if (process.env.TEST_DATABASE_URL) await pool.query("DELETE FROM remote_github_access"); });
afterAll(() => pool.end());

/** GitHub with one pull request, and a signed-in person who presses. */
function world(options: { connected?: boolean; error?: Error } = {}) {
  const state = { head: HEAD, base: BASE, ref: branch, open: true, draft: false, push: true, mergeStatus: 200, before: async (_path: string) => {}, now: async () => {} };
  const sent: { method: string; path: string; body?: Record<string, unknown>; token: string | null }[] = [], asked: unknown[] = [];
  const repo = { id: 42, name: "web", private: true, owner: { login: "owner" } };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname, method = init?.method ?? "GET", body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    sent.push({ method, path, ...(body && { body }), token: new Headers(init?.headers).get("authorization") });
    await state.before(path);
    if (path === "/repos/owner/web") return Response.json({ ...repo, default_branch: "main", archived: false, allow_squash_merge: true, permissions: { pull: true, push: state.push } });
    if (path === "/repositories/42/pulls/7") return Response.json({ number: 7, node_id: "PR_7", html_url: "https://github.com/owner/web/pull/7", state: state.open ? "open" : "closed", draft: state.draft, title: "Fix the login",
      body: null, user: { login: "ada" }, base: { ref: "main", sha: state.base, repo }, head: { ref: state.ref, sha: state.head, repo }, mergeable: true, mergeable_state: "clean", created_at: "2026-12-25T00:00:00Z", updated_at: "2026-12-25T00:00:00Z", merged_at: null });
    if (path === "/repositories/42/pulls/7/merge") return state.mergeStatus === 200 ? Response.json({ merged: true, sha: MERGED }) : Response.json({ message: "Secret words" }, { status: state.mergeStatus });
    if (path.endsWith("/check-runs")) return Response.json({ total_count: 1, check_runs: [{ id: 5, name: "build", status: "completed", conclusion: "success" }] });
    if (path.endsWith("/statuses")) return Response.json([]);
    if (path === "/graphql") {
      const query = String(body!.query);
      if (query.includes("markPullRequestReadyForReview")) return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { id: "PR_7", isDraft: false } } } });
      const change = /(enable|disable)PullRequestAutoMerge/.exec(query);
      if (change) return Response.json({ data: { [change[0]]: { pullRequest: { id: "PR_7", autoMergeRequest: change[1] === "enable" ? { mergeMethod: "SQUASH", enabledAt: null } : null } } } });
      return Response.json({ data: { node: null } });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  const access = new RemoteGithubAccess(pool, keys, config, async (...who) => {
    asked.push(who);
    if (options.error) throw options.error;
    return options.connected === false ? null : { accessToken: "own-token", assertCurrent: () => state.now() };
  }, fetcher);
  const app = new Hono();
  app.use("*", async (c, next) => { (c as { set(name: string, value: unknown): void }).set("user", { id: user }); await next(); });
  app.route("/", pullRequestRoute(access));
  const act = async (op: string, params: object = {}, change: object = {}) => {
    const reply = await app.request("/v1/remote-hosts/pull-request/act", { method: "POST",
      body: JSON.stringify({ hostId: own.hostId, project: "owner/web", head: branch, op, params: { prNumber: 7, ...params }, ...change }) });
    return { status: reply.status, cache: reply.headers.get("cache-control"), body: await reply.json() as { result?: Record<string, unknown>; error?: { code: string; message: string } } };
  };
  return { state, sent, asked, act, changes: () => sent.filter(({ method, path, body }) => method !== "GET" && !(path === "/graphql" && !String(body!.query).startsWith("mutation"))) };
}
const seen = { headSha: HEAD, baseSha: BASE };
const uses = async () => (await pool.query("SELECT machine_id,user_id,repository_id,result,standing FROM remote_github_access")).rows;

test("reads a pull request and its checks as the person who asks", async () => {
  const w = world(), pull = await w.act("gh.prGet");
  expect(pull).toMatchObject({ status: 200, cache: "no-store", body: { result: { number: 7, state: "ready", headSha: HEAD, baseSha: BASE, canMerge: true, allowedMergeMethods: ["squash"] } } });
  expect((await w.act("gh.prChecks")).body.result).toMatchObject({ total: 1, passed: 1, failed: 0, pending: 0 });
  expect(w.asked).toEqual([[user, null], [user, null]]);
  expect(new Set(w.sent.map(({ token }) => token))).toEqual(new Set(["Bearer own-token"]));
  expect([w.changes(), await uses()]).toEqual([[], []]);
});

test.each([
  ["merges", "gh.prMerge", { method: "squash" }, { sha: MERGED }, { path: "/repositories/42/pulls/7/merge", body: { merge_method: "squash", sha: HEAD } }],
  ["lets it merge by itself later", "gh.prAutoMerge", { enable: true, method: "squash" }, { autoMerge: { method: "squash" } }, { path: "/graphql", body: { variables: { id: "PR_7", method: "SQUASH", head: HEAD } } }],
  ["stops that", "gh.prAutoMerge", { enable: false }, { autoMerge: null }, { path: "/graphql", body: { variables: { id: "PR_7" } } }],
])("%s what the person saw, and keeps a line of it", async (_, op, params, result, change) => {
  const w = world();
  expect(await w.act(op, { ...seen, ...params })).toMatchObject({ status: 200, body: { result } });
  expect(w.changes()).toMatchObject([change]);
  expect(await uses()).toEqual([{ machine_id: own.machine, user_id: user, repository_id: "42", result: "issued", standing: false }]);
});

test("marks a draft ready", async () => {
  const w = world();
  w.state.draft = true;
  expect(await w.act("gh.prMarkReady", seen)).toMatchObject({ status: 200, body: { result: { number: 7, state: "ready" } } });
  expect(w.changes()).toHaveLength(1);
});

test("changes nothing once the pull request isn't what the person saw", async () => {
  for (const op of ["gh.prMerge", "gh.prMarkReady", "gh.prAutoMerge"]) for (const change of [{ head: "d".repeat(40) }, { base: "d".repeat(40) }, { ref: "ada/other" }]) {
    const w = world(), params = { ...seen, ...(op === "gh.prMerge" && { method: "squash" }), ...(op === "gh.prAutoMerge" && { enable: false }) };
    Object.assign(w.state, change);
    expect(await w.act(op, params)).toMatchObject({ status: 409, body: { error: { code: "ref" in change ? "github_pr_identity_changed" : "github_pr_changed" } } });
    expect(w.changes()).toEqual([]);
    Object.assign(w.state, { head: HEAD, base: BASE, ref: branch });
    expect((await w.act(op, params)).status).toBe(200);
  }
});

test("asks on an organization's computer for the right to publish there, as a push does", async () => {
  const w = world(), there = { hostId: office.hostId }, merge = { ...seen, method: "squash" };
  const may = (...capabilities: string[]) => pool.query("UPDATE remote_machine_projects SET capabilities=$2 WHERE machine_id=$1", [office.machine, ["read", ...capabilities]]);
  try {
    await may("commit-local");
    expect(await w.act("gh.prGet", {}, there)).toMatchObject({ status: 200, body: { result: { number: 7, canMerge: false } } });
    expect(w.asked).toEqual([[user, org]]);
    const before = w.sent.length;
    expect(await w.act("gh.prMerge", merge, there)).toMatchObject({ status: 403, body: { error: { code: "not_allowed" } } });
    expect([w.sent.length, await uses()]).toEqual([before, []]);
    await may("push-publish");
    let reads = 0;
    w.state.before = async path => { if (path === "/repositories/42/pulls/7" && ++reads === 2) await may(); };
    expect(await w.act("gh.prMerge", merge, there)).toMatchObject({ status: 403, body: { error: { code: "not_allowed" } } });
    expect([reads, w.changes()]).toEqual([2, []]);
  } finally { await may("push-publish"); }
  expect((await w.act("gh.prGet", {}, there)).body.result!.canMerge).toBe(true);
  expect(await w.act("gh.prMerge", merge, there)).toMatchObject({ status: 200, body: { result: { sha: MERGED } } });
  expect((await uses()).find(row => row.result === "issued")).toMatchObject({ machine_id: office.machine, user_id: user, repository_id: "42" });
});

test("stops at once when the person loses the computer, their role or their connection", async () => {
  const lost: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
    ["not_found", () => pool.query("DELETE FROM remote_machine_people WHERE machine_id=$1", [own.machine]), () => pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES ($1,$2)", [own.machine, user])],
    ["not_found", () => pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [user]), () => pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [user])],
  ];
  for (const [code, take, give] of lost) {
    const w = world();
    let reads = 0;
    // Between looking at the pull request and merging it.
    w.state.before = async path => { if (path === "/repositories/42/pulls/7" && ++reads === 2) await take(); };
    try { expect((await w.act("gh.prMerge", { ...seen, method: "squash" })).body.error?.code).toBe(code); } finally { await give(); }
    expect([reads, w.changes()]).toEqual([2, []]);
  }
  const w = world();
  w.state.before = async path => { if (path.endsWith("/pulls/7")) w.state.now = async () => { throw new HttpError(401, "github_authorization_required", "Connect the GitHub App again."); }; };
  expect(await w.act("gh.prMerge", { ...seen, method: "squash" })).toMatchObject({ status: 409, body: { error: { code: "github_authorization_required" } } });
  expect(w.changes()).toEqual([]);
});

test("says GitHub's refusals in Cloud's words, and none reads as this person's sign-in to Zeros", async () => {
  const merge = { ...seen, method: "squash" };
  const refused = world();
  refused.state.mergeStatus = 405;
  expect(await refused.act("gh.prMerge", merge)).toMatchObject({ status: 409, body: { error: { code: "github_merge_blocked" } } });
  expect(await uses()).toMatchObject([{ result: "repository-refused" }]);
  const lost = world();
  lost.state.mergeStatus = 502;
  expect(await lost.act("gh.prMerge", merge)).toMatchObject({ status: 503, body: { error: { code: "github_unavailable" } } });
  expect((await uses()).map(row => row.result).sort()).toEqual(["repository-refused", "unavailable"]);
  const reader = world();
  reader.state.push = false;
  expect(await reader.act("gh.prMerge", merge)).toMatchObject({ status: 403, body: { error: { code: "github_cloud_write_denied" } } });
  expect((await reader.act("gh.prGet")).body.result!.canMerge).toBe(false);
  expect(await world({ connected: false }).act("gh.prGet")).toMatchObject({ status: 409, body: { error: { code: "github_connection_required" } } });
  expect(await world({ error: new HttpError(401, "github_authorization_required", "x") }).act("gh.prGet")).toMatchObject({ status: 409, body: { error: { code: "github_authorization_required" } } });
  expect(await world({ error: new Error("socket") }).act("gh.prGet")).toMatchObject({ status: 503, body: { error: { code: "unavailable" } } });
});

test("a merge stays done when its line can't be finished", async () => {
  const w = world();
  w.state.before = async path => { if (path.endsWith("/merge")) await pool.query("DELETE FROM remote_github_access"); };
  expect(await w.act("gh.prMerge", { ...seen, method: "squash" })).toMatchObject({ status: 200, body: { result: { sha: MERGED } } });
});

test("asks GitHub nothing for a request that isn't whole, or for a computer that isn't theirs", async () => {
  const w = world();
  for (const [op, params, change] of [["gh.prMerge", { method: "squash" }, {}], ["gh.prMerge", { ...seen, method: "fast" }, {}], ["gh.prComment", { body: "x" }, {}], ["gh.prGet", {}, { extra: 1 }], ["gh.prGet", {}, { project: "owner" }]] as const)
    expect((await w.act(op, params, change)).status).toBe(400);
  expect((await w.act("gh.prGet", {}, { hostId: id() })).status).toBe(404);
  expect([w.sent, w.asked]).toEqual([[], []]);
});

test("stays open while connections between computers are paused", async () => {
  await pool.query("INSERT INTO remote_access_pause(paused,reason) VALUES (true,'A rehearsal') ON CONFLICT DO NOTHING");
  try {
    expect((await pool.query("SELECT remote_access_paused() AS paused")).rows).toEqual([{ paused: true }]);
    expect((await world().act("gh.prMerge", { ...seen, method: "squash" })).status).toBe(200);
  } finally { await pool.query("DELETE FROM remote_access_pause"); }
});
