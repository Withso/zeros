// P2.4: a project create's GitHub checks, counted. GitHub requests and database
// round trips are counted for 1, 3 and 6 repositories, with and without a
// recent verification (the Create page's warm), before and after.
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudV2Store } from "./store.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";
import { createCloudGithubServices } from "./github-composition.js";
import { PostgresGithubVerificationStore } from "./github-verification-store.js";
import { CloudV2SourceAuthority } from "./source-authority.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ids = (count: number) => Array.from({ length: count }, (_, index) => String(500 + index));
const sha = (id: string) => id.padStart(40, "a").slice(-40);

d("a project create's GitHub checks", () => {
  let pool: pg.Pool, org: string, user: string;
  const denied = new Set<string>();
  const requests: string[] = [];
  const defaultFetch = async (value: string | URL | Request): Promise<Response> => {
    const url = new URL(String(value));
    requests.push(url.pathname + url.search);
    if (url.pathname === "/user") return Response.json({ id: 12, login: "fixture" });
    const id = /^\/repositories\/(\d+)/.exec(url.pathname)?.[1] ?? /^\/repos\/example\/r(\d+)$/.exec(url.pathname)?.[1];
    if (!id || denied.has(id)) return Response.json({ message: "Not found" }, { status: 404 });
    if (url.pathname.endsWith("/branches"))
      return Response.json(url.searchParams.has("per_page") ? [{ name: "main" }] : []);
    if (url.pathname.endsWith("/branches/main")) return Response.json({ commit: { sha: sha(id) } });
    if (url.pathname.includes("/branches/")) return Response.json({ message: "Not found" }, { status: 404 });
    return Response.json({ id: Number(id), name: `r${id}`, owner: { login: "example" }, default_branch: "main", private: true, archived: false,
      permissions: { pull: true, push: true } });
  };
  const fetcher = vi.fn(defaultFetch);
  let queries = 0;
  const original = pg.Client.prototype.query;
  const count = async <T>(work: () => Promise<T>) => {
    requests.length = 0; queries = 0;
    const result = await work();
    return { result, github: requests.length, paths: [...requests], database: queries };
  };
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) { queries++; return (original as (...a: unknown[]) => unknown).apply(this, args); } as never;
  });
  afterAll(async () => { pg.Client.prototype.query = original; await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    denied.clear();
    user = randomUUID(); org = randomUUID();
    await pool.query("INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'U')", [user, `u-${user}@example.test`]);
    await grantTestPro(pool, user);
    await pool.query("INSERT INTO organizations (id, slug, name, created_by, is_personal, cloud_workspaces_allowed) VALUES ($1,$2,'Org',$3,false,true)", [org, `org-${org}`, user]);
    await pool.query("INSERT INTO organization_members (org_id, user_id, role) VALUES ($1,$2,'member')", [org, user]);
    await connect();
  });
  /** A server with empty process caches, as after a restart; the verification store persists in the database. */
  const services = async () =>
    createCloudGithubServices(pool, null, { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 27).toString("base64url") } }, new CloudV2Store(pool), fetcher);
  const connect = async () => {
    const github = await services(), scope = { organizationId: org, userId: user };
    await github.connections.store.save(scope, await github.connections.store.fingerprint(scope), { id: "12", login: "fixture" },
      { method: "pat", accessToken: "synthetic-token", expiresAt: null });
  };
  const project = (size: number) => ids(size).map(id => ({ repository: `example/r${id}`, repositoryId: id, baseBranch: "main" }));

  /** P1's one-repository create, repeated per repository: the member's identity
   * read, the branch head, then the lifecycle's source check before any VM. */
  const before = async (github: Awaited<ReturnType<typeof services>>, repositories: ReturnType<typeof project>) => {
    for (const entry of repositories) {
      const access = await github.connections.access({ organizationId: org, userId: user });
      await access.api.repository({ repository: entry.repository });
      await github.remoteHead(org, user, entry.repository, entry.baseBranch, entry.repositoryId);
      await github.source.targets(org, user, [{ repository: entry.repository, repositoryId: entry.repositoryId }]);
    }
  };

  const targetsOf = (size: number) => project(size).map(({ repository, repositoryId }) => ({ repository, repositoryId }));

  // Measured on this fixture (GitHub requests / database round trips):
  //   repositories | before uncached | before cached | after uncached | after cached
  //              1 |  8 / 120       |  5 / 71       |  4 / 80        | 2 / 39
  //              3 | 24 / 360       | 15 / 213      | 10 / 180       | 4 / 61
  //              6 | 48 / 720       | 30 / 426      | 19 / 336       | 7 / 94
  // GitHub counts are exact. Database counts move by a few between runs (parallel
  // verification claims), so they are bounded rather than pinned.
  it.each([1, 3, 6])("checks a project of %i repositories with far fewer reads, each GitHub read at most once", async size => {
    await pool.query("DELETE FROM cloud_github_source_verifications");
    const oldUncached = await count(async () => before(await services(), project(size)));
    const oldCached = await count(async () => before(await services(), project(size)));
    expect([oldUncached.github, oldCached.github]).toEqual([8 * size, 5 * size]);

    await pool.query("DELETE FROM cloud_github_source_verifications");
    const uncached = await count(async () => (await services()).projectAccess(org, user, project(size)));
    expect(uncached.result).toEqual(project(size).map(entry => ({ ...entry, baseCommit: sha(entry.repositoryId) })));
    expect(uncached.github).toBe(3 * size + 1);
    expect(new Set(uncached.paths).size).toBe(uncached.paths.length);
    expect(uncached.database).toBeLessThanOrEqual(60 * size + 30);
    expect(uncached.database).toBeLessThan(oldUncached.database);

    // The Create page's warm on a fresh server, then the create on another: one identity read and each branch head.
    await (await services()).source.targets(org, user, targetsOf(size), true);
    const cached = await count(async () => (await services()).projectAccess(org, user, project(size)));
    expect(cached.github).toBe(size + 1);
    expect(cached.paths.filter(path => path === "/user")).toHaveLength(1);
    expect(cached.paths.filter(path => path.endsWith("/branches/main"))).toHaveLength(size);
    expect(cached.database).toBeLessThanOrEqual(12 * size + 32);
    // The lifecycle's check before the VM, seconds later, needs GitHub for nothing.
    expect((await count(async () => (await services()).source.targets(org, user, targetsOf(size)))).github).toBe(0);
  });

  it("checks a project's repositories in parallel, a few at a time", async () => {
    let active = 0, peak = 0;
    fetcher.mockImplementation(async (value: string | URL | Request) => {
      const url = new URL(String(value));
      requests.push(url.pathname);
      if (url.pathname === "/user") return Response.json({ id: 12, login: "fixture" });
      active++; peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 20));
      active--;
      const id = /^\/repositories\/(\d+)/.exec(url.pathname)![1]!;
      if (url.pathname.endsWith("/branches")) return Response.json([]);
      if (url.pathname.endsWith("/branches/main")) return Response.json({ commit: { sha: sha(id) } });
      return Response.json({ id: Number(id), name: `r${id}`, owner: { login: "example" }, default_branch: "main", private: true, archived: false,
        permissions: { pull: true, push: true } });
    });
    try { await (await services()).projectAccess(org, user, project(6)); }
    finally { fetcher.mockReset(); fetcher.mockImplementation(defaultFetch); }
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("refuses at once, naming the repository, when a denial was recorded or the connection changed, recent check or not", async () => {
    await (await services()).source.targets(org, user, targetsOf(3), true);
    // Another check (a worker's token request, say) recorded a denial for one repository.
    await pool.query(`UPDATE cloud_github_source_verifications SET verified_at=NULL, failure_code='github_repository_access_required', failure_status=403,
      retry_at=clock_timestamp()+interval '10 minutes' WHERE repository_id=501`);
    await expect((await services()).projectAccess(org, user, project(3))).rejects.toMatchObject({ status: 403,
      details: { repository: "example/r501" }, message: expect.stringContaining("example/r501") });
    // A new connection is checked afresh: GitHub denies one repository now.
    denied.add("502");
    const github = await services(), scope = { organizationId: org, userId: user };
    await github.connections.store.save(scope, await github.connections.store.fingerprint(scope), { id: "12", login: "fixture" },
      { method: "pat", accessToken: "synthetic-token-2", expiresAt: null });
    await pool.query("DELETE FROM cloud_github_source_verifications WHERE repository_id=501");
    await expect((await services()).projectAccess(org, user, project(3))).rejects.toMatchObject({ status: 404,
      message: "You can't read example/r502 on GitHub, so this workspace can't be created. Ask for access or remove it from the project." });
  });

  it("names a missing base branch and its repository", async () => {
    const repositories = project(2).map((entry, index) => index === 1 ? { ...entry, baseBranch: "gone" } : entry);
    await expect((await services()).projectAccess(org, user, repositories, true)).rejects.toMatchObject({ code: "repository_branch_not_found",
      status: 404, message: "Branch gone does not exist in example/r501.", details: { repository: "example/r501", branch: "gone" } });
  });
});

d("public project creation replies", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f.close(); vi.unstubAllGlobals(); });
  afterAll(() => pool.end());

  const repositories = [{ repository: "example/project", repositoryId: "42", fetchSubmodules: true },
    { repository: "example/snapshot", repositoryId: "43" }];
  async function prepare(libResponse?: () => Response) {
    f = await executionFixture(pool, { readyCopies: true });
    const { creator, organizationId } = f;
    creator.authentication.clientKind = "ios";
    const fetch = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (value, init) => {
      const path = new URL(String(value)).pathname;
      if (path.endsWith("/branches/main")) return Response.json({ commit: { sha: sha("42") } });
      if (path === "/repositories/42/contents/.gitmodules") {
        const file = '[submodule "lib"]\npath = lib\nurl = ../lib\n[submodule "other"]\npath = other\n';
        return Response.json({ type: "file", size: file.length, encoding: "base64", content: Buffer.from(file).toString("base64") });
      }
      if (path === "/repositories/42/contents/lib") return Response.json({ type: "submodule", sha: sha("50"), path: "lib" });
      if (path === "/repos/example/lib" && libResponse) return libResponse();
      if (path.includes("/branches/") || path === "/repos/example/lib") return Response.json({ message: "Not found" }, { status: 404 });
      return fetch(value, init);
    });
    await new CloudRepositoryLevels(pool).connect(organizationId, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const projects = new CloudProjects(pool);
    const project = await projects.create(organizationId, creator.id, { name: "Example", level: "organization", repositories });
    return { projects, organizationId, projectId: project.id };
  }

  it.each(["ios", "android", "desktop", "web"] as const)("returns the compatible missing second branch error for %s", async kind => {
    const { organizationId, projectId } = await prepare();
    const body = { organizationId, projectId, repositories: [{ repository: "Example/Snapshot", baseBranch: "release/gone" }] };
    f.creator.authentication.clientKind = kind;
    const phone = kind === "ios" || kind === "android";
    const missing = await f.call("/v1/cloud-v2/workspaces", "POST", body, f.creator,
      { "X-Zeros-Client": phone ? "desktop/stable/1" : "ios/stable/1" });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: { code: "repository_branch_not_found",
      message: "Branch release/gone does not exist in example/snapshot.",
      ...(phone && { details: { repository: "example/snapshot", branch: "release/gone" } }) } });

    f.viewer.authentication.clientKind = kind;
    f.denied.add(`${f.viewer.id}:43`);
    const denied = await f.call("/v1/cloud-v2/workspaces", "POST", body, f.viewer);
    expect(denied.status).toBe(404);
    expect((await denied.json()).error.details).toEqual({ repository: "example/snapshot" });
  });

  it.each(["claiming", "reading", "committing"])("keeps a named denial when its notification reaches a sibling still %s", async stage => {
    const { organizationId, projectId } = await prepare();
    const viewer = f.viewer;
    viewer.authentication.clientKind = "web";
    f.denied.add(`${viewer.id}:43`);
    const sibling = Promise.withResolvers<void>(), notified = Promise.withResolvers<void>();
    const invalidate = CloudV2SourceAuthority.prototype.invalidate;
    vi.spyOn(CloudV2SourceAuthority.prototype, "invalidate").mockImplementation(function (this: CloudV2SourceAuthority, ...args) {
      invalidate.apply(this, args);
      if (args[0]?.organizationId === organizationId && args[0].userId === viewer.id) notified.resolve();
    });
    const claim = PostgresGithubVerificationStore.prototype.backoffThenClaim;
    vi.spyOn(PostgresGithubVerificationStore.prototype, "backoffThenClaim").mockImplementation(async function (this: PostgresGithubVerificationStore, ...args) {
      const result = await claim.apply(this, args);
      if (stage === "claiming" && args[0].userId === viewer.id && args[0].repositoryId === "42") {
        sibling.resolve();
        await notified.promise;
      }
      return result;
    });
    const fetch = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (value, init) => {
      if (stage === "reading" && new URL(String(value)).pathname === "/repositories/42") {
        sibling.resolve();
        await notified.promise;
      }
      return fetch(value, init);
    });
    const finish = PostgresGithubVerificationStore.prototype.finish;
    vi.spyOn(PostgresGithubVerificationStore.prototype, "finish").mockImplementation(async function (this: PostgresGithubVerificationStore, ...args) {
      const [scope] = args;
      if (scope.userId !== viewer.id) return finish.apply(this, args);
      if (scope.repositoryId === "43") await sibling.promise;
      const result = await finish.apply(this, args);
      if (scope.repositoryId === "42") sibling.resolve();
      // Hold the actual transaction result until the LISTEN connection has processed its commit.
      await notified.promise;
      return result;
    });

    const response = await f.call("/v1/cloud-v2/workspaces", "POST", { organizationId, projectId }, viewer);
    const answer = await response.json();
    expect.soft({ status: response.status, error: answer.error }).toEqual({ status: 404, error: {
      code: "github_repository_unavailable", details: { repository: "example/snapshot" },
      message: "You can't read example/snapshot on GitHub, so this workspace can't be created. Ask for access or remove it from the project." } });
    const rows = await pool.query(`SELECT repository_id::text AS id, failure_code, failure_status, claim_id FROM cloud_github_source_verifications
      WHERE org_id=$1 AND owner_user_id=$2 ORDER BY repository_id`, [organizationId, viewer.id]);
    expect(rows.rows).toEqual([
      { id: "42", failure_code: null, failure_status: null, claim_id: null },
      { id: "43", failure_code: "github_repository_unavailable", failure_status: 404, claim_id: null },
    ]);
  });

  it("does not pass a delayed denial to a replacement connection sharing the same revision", async () => {
    const { organizationId, projectId } = await prepare();
    const { viewer } = f, scope = { organizationId, userId: viewer.id };
    f.denied.add(`${viewer.id}:43`);
    const connections = f.github.connections.store, original = await connections.fingerprint(scope);
    const notices: (() => void)[] = [];
    const ready = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    const invalidate = CloudV2SourceAuthority.prototype.invalidate;
    vi.spyOn(CloudV2SourceAuthority.prototype, "invalidate").mockImplementation(function (this: CloudV2SourceAuthority, ...args) {
      if (args[0]?.organizationId !== organizationId || args[0].userId !== viewer.id) return invalidate.apply(this, args);
      notices.push(() => invalidate.apply(this, args));
      if (notices.length === 2) ready.resolve();
    });
    const store = PostgresGithubVerificationStore.prototype, finish = store.finish, read = store.read;
    const committed = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
    vi.spyOn(store, "finish").mockImplementation(async function (this: PostgresGithubVerificationStore, ...args) {
      const result = await finish.apply(this, args);
      if (args[0].repositoryId === "43") {
        committed.resolve();
        await resume.promise;
      }
      return result;
    });
    const reads = new Set<string>();
    vi.spyOn(store, "read").mockImplementation(async function (this: PostgresGithubVerificationStore, ...args) {
      const result = await read.apply(this, args);
      if (args[0].fingerprint !== original) {
        reads.add(args[0].repositoryId);
        if (reads.size === 2) reading.resolve();
        await resume.promise;
      }
      return result;
    });
    const create = () => f.call("/v1/cloud-v2/workspaces", "POST", { organizationId, projectId }, viewer);
    const first = create();
    await committed.promise;
    await connections.save(scope, original, { id: "12", login: "fixture" },
      { method: "pat", accessToken: "synthetic-replacement", expiresAt: null });
    const second = create();
    await Promise.all([ready.promise, reading.promise]);
    // Apply the committed denial then the login notice before either request resumes.
    for (const deliver of notices) deliver();
    resume.resolve();
    for (const response of await Promise.all([second, first])) {
      const { error } = await response.json();
      expect.soft([response.status, error.code, error.details]).toEqual([409, "github_authorization_changed", undefined]);
    }
  });

  it.each([
    ["archived public repository", () => Response.json({ id: 50, name: "lib", owner: { login: "example" },
      default_branch: "main", private: false, archived: true, permissions: { pull: true } })],
    ["SSO required", () => Response.json({}, { status: 403, headers: { "x-github-sso": "required" } })],
    ["rate limit", () => Response.json({}, { status: 403, headers: { "x-ratelimit-remaining": "0" } })],
  ] as const)("keeps the notice without a count for a lookup by name with %s", async (_, response) => {
    const { organizationId, projectId } = await prepare(response);
    const post = () => f.call("/v1/cloud-v2/workspaces", "POST", { organizationId, projectId },
      f.creator, { "Idempotency-Key": "unverified" });
    const first = await post();
    expect(first.status).toBe(201);
    const original = await first.json();
    expect(original.submoduleNotice).toBe("Some submodules weren't fetched: lib (no access), other (no url in .gitmodules).");
    expect(await (await post()).json()).toEqual(original);
    expect(original).not.toHaveProperty("unreadableSubmoduleCount");
  });

  it("replays the saved skip count after project settings change and accepts older receipts without it", async () => {
    const { projects, organizationId, projectId } = await prepare();
    const post = (extra = {}) => f.call("/v1/cloud-v2/workspaces", "POST", { organizationId, projectId, ...extra },
      f.creator, { "Idempotency-Key": "same-create" });
    const first = await post();
    const original = await first.json();
    expect(first.status).toBe(201);
    expect(original).toMatchObject({ unreadableSubmoduleCount: 1,
      submoduleNotice: "Some submodules weren't fetched: lib (no access), other (no url in .gitmodules)." });
    await projects.update(organizationId, f.creator.id, projectId, { repositories: repositories.map(entry => ({ ...entry, fetchSubmodules: false })) });
    f.creator.authentication.clientKind = "android";
    const replay = await post();
    expect(replay.status).toBe(201);
    expect(await replay.json()).toEqual(original);
    f.creator.authentication.clientKind = "desktop";
    expect(await (await post()).json()).toEqual({ workspace: original.workspace, submoduleNotice: original.submoduleNotice });
    f.creator.authentication.clientKind = "ios";
    expect(await (await post()).json()).toEqual(original);
    expect((await post({ name: "Different" })).status).toBe(409);

    await pool.query("UPDATE cloud_v2_create_requests SET response=response-'unreadableSubmoduleCount' WHERE workspace_id=$1", [original.workspace.id]);
    expect(await (await post()).json()).toEqual({ workspace: original.workspace, submoduleNotice: original.submoduleNotice });
  });
});
