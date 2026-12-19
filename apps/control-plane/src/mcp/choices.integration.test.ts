// A member's turn-off (D5), Used in exclusions (D45) and the account each
// repository uses (D21, D22), as Local resolve, the list and sign-in see them.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withUserTx } from "../db.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes, MCP_RESOLVE_FEATURES_HEADER } from "./routes.js";
import { probeMcp } from "./probe.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const tools = { name: "tools", transport: "stdio" as const, command: "server" };
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };

d("organization MCP member choices", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string, other: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  // org/renamed is org/a's later name: the same GitHub repository.
  let catalog: { repository: string; repositoryId: string }[];
  const fetcher: FetchLike = async (input, init) => {
    const request = new Request(input, init), url = new URL(request.url);
    if (url.hostname === "mcp.example.test" && url.pathname === "/mcp") return new Response(null, { status: 401 });
    if (url.hostname === "mcp.example.test" && url.pathname.includes("oauth-protected-resource"))
      return Response.json({ resource: service.url, authorization_servers: ["https://auth.example.test"] });
    if (url.hostname === "auth.example.test" && url.pathname.includes(".well-known/")) return Response.json({
      issuer: "https://auth.example.test", authorization_endpoint: "https://auth.example.test/authorize",
      token_endpoint: "https://auth.example.test/token", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, token_endpoint_auth_methods_supported: ["none"],
    });
    if (url.href === "https://auth.example.test/token")
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer", expires_in: 3600 });
    throw new Error("Unexpected fixture OAuth endpoint");
  };
  const shared = async (config: object = tools, repository: string | null = null) => {
    const id = randomUUID();
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository, expectedRevision: null, config });
    return id;
  };
  const ids = async (user: string, repository: string, admitted?: { repositoryId: string }) =>
    (await store.resolve(org, user, repository, admitted)).map(server => server.id);
  const listed = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id)!;
  async function signedIn(user: string, id: string) {
    const attempt = await oauth.start(org, user, { config: service, extensionId: id, expectedRevision: 1 });
    await oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
  }
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      app.request(`/v1/organizations/${org}/extensions${path}`, { method, headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, member, other] = Array.from({ length: 4 }, () => randomUUID());
    for (const id of [admin, member, other]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [org, admin, member, other]);
    catalog = [{ repository: "org/a", repositoryId: "42" }, { repository: "org/b", repositoryId: "43" }];
    store = new McpStore(pool, keys, async () => catalog);
    oauth = new McpOAuth(store, "https://api.example.test", fetcher);
  });

  describe("member turn-off (D5)", () => {
    it("turns a shared server off for one member only, in every repository, and back on", async () => {
      const id = await shared();
      expect(await store.setUse(org, member, id, { use: false })).toEqual({ use: false, required: false, usedIn: { excluded: [], included: [], newRepositories: true }, accountRepositories: [] });
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/b")).toEqual([]);
      expect(await ids(other, "org/a")).toEqual([id]);
      expect(await ids(admin, "org/a")).toEqual([id]);
      expect((await listed(member, id)).use).toBe(false);
      expect((await listed(other, id)).use).toBe(true);
      // Repeating a choice is harmless.
      await store.setUse(org, member, id, { use: false });
      expect((await store.setUse(org, member, id, { use: true })).use).toBe(true);
      expect(await ids(member, "org/a")).toEqual([id]);
    });

    it("refuses a personal server, another member's server and a malformed request, and keeps the choice private", async () => {
      const mine = randomUUID();
      await store.put(org, member, mine, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: tools });
      await expect(store.setUse(org, member, mine, { use: false })).rejects.toMatchObject({ status: 422, code: "mcp_use_unsupported" });
      await expect(store.setUse(org, other, mine, { use: false })).rejects.toMatchObject({ status: 404 });
      const id = await shared();
      await expect(store.setUse(org, member, id, { use: "off" })).rejects.toMatchObject({ status: 422 });
      await expect(store.setUse(org, randomUUID(), id, { use: false })).rejects.toMatchObject({ status: 404 });
      await store.setUse(org, member, id, { use: false });
      expect(await withUserTx(pool, member, tx => tx.query("SELECT * FROM organization_mcp_member_off"))).toMatchObject({ rowCount: 0 });
    });

    it("keeps a turned-off override's name, as a disabled one does, so the server it overrides stays out too", async () => {
      const id = await shared(), override = randomUUID();
      await store.put(org, admin, override, { kind: "mcp", owner: "organization", repository: "org/a", expectedRevision: null, config: { ...tools, command: "other" } });
      expect(await ids(member, "org/a")).toEqual([override]);
      await store.setUse(org, member, override, { use: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/b")).toEqual([id]);
    });

    it("lists a turn-off only while the server is shared, as resolve applies it", async () => {
      const id = await shared();
      await store.setUse(org, admin, id, { use: false });
      expect((await listed(admin, id)).use).toBe(false);
      // The admin saves the server as their own: resolve no longer applies the turn-off.
      const saved = await store.put(org, admin, id, { kind: "mcp", owner: "user", repository: null, expectedRevision: 1, config: tools });
      expect(await ids(admin, "org/a")).toEqual([id]);
      expect(saved.use).toBe(true);
      expect((await listed(admin, id)).use).toBe(true);
    });

    it("forgets the choice when the member leaves the organization", async () => {
      const id = await shared();
      await store.setUse(org, member, id, { use: false });
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, member]);
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_off")).rows[0].n).toBe(0);
    });
  });

  describe("Used in exclusions (D45)", () => {
    it("excludes a shared server from repository A and keeps it in B, for every member, Local and cloud", async () => {
      const id = await shared();
      expect(await store.setUsedIn(org, admin, id, { repository: "Org/A", used: false })).toEqual({ use: true, required: false, usedIn: { excluded: ["org/a"], included: [], newRepositories: true }, accountRepositories: [] });
      for (const user of [admin, member]) {
        expect(await ids(user, "org/a")).toEqual([]);
        expect(await ids(user, "org/b")).toEqual([id]);
        expect(await ids(user, "org/a", { repositoryId: "42" })).toEqual([]);
        expect(await ids(user, "org/b", { repositoryId: "43" })).toEqual([id]);
      }
      expect((await listed(member, id)).usedIn).toEqual({ excluded: ["org/a"], included: [], newRepositories: true });
      expect((await pool.query("SELECT repository,repository_id::text FROM organization_mcp_repository_exclusions")).rows).toEqual([{ repository: "org/a", repository_id: "42" }]);
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: true });
      expect(await ids(member, "org/a")).toEqual([id]);
    });

    it("lets only those who can edit a server change where it is used", async () => {
      const id = await shared();
      await expect(store.setUsedIn(org, member, id, { repository: "org/a", used: false })).rejects.toMatchObject({ status: 403 });
      const mine = randomUUID();
      await store.put(org, member, mine, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: tools });
      await store.setUsedIn(org, member, mine, { repository: "org/a", used: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/b")).toEqual([mine]);
      await expect(store.setUsedIn(org, admin, mine, { repository: "org/a", used: true })).rejects.toMatchObject({ status: 404 });
      await expect(store.setUsedIn(org, admin, id, { repository: "not a repository", used: false })).rejects.toMatchObject({ status: 422 });
      // A new exclusion records an admitted repository.
      await expect(store.setUsedIn(org, admin, id, { repository: "org/unknown", used: false })).rejects.toMatchObject({ code: "repository_not_found" });
    });

    it("keeps a renamed repository excluded and includes it again under its new name", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/b", repositoryId: "43" }];
      expect(await ids(member, "org/renamed")).toEqual([]);
      expect(await ids(member, "org/renamed", { repositoryId: "42" })).toEqual([]);
      await store.setUsedIn(org, admin, id, { repository: "org/renamed", used: true });
      expect(await ids(member, "org/renamed")).toEqual([id]);
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_repository_exclusions")).rows[0].n).toBe(0);
    });

    it("keeps a renamed repository excluded when a different repository takes its name and is excluded or included", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/a", repositoryId: "99" }];
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      expect(await ids(member, "org/renamed")).toEqual([]);
      expect(await ids(member, "org/a")).toEqual([]);
      expect((await listed(member, id)).usedIn).toEqual({ excluded: ["org/a"], included: [], newRepositories: true });
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: true });
      expect(await ids(member, "org/a")).toEqual([id]);
      expect(await ids(member, "org/a", { repositoryId: "99" })).toEqual([id]);
      expect(await ids(member, "org/renamed")).toEqual([]);
      expect(await ids(member, "org/renamed", { repositoryId: "42" })).toEqual([]);
      expect((await pool.query("SELECT repository,repository_id::text FROM organization_mcp_repository_exclusions")).rows).toEqual([{ repository: "org/a", repository_id: "42" }]);
    });

    it("includes a repository again that is no longer available, by its name", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      catalog = [];
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: true });
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: [], included: [], newRepositories: true });
    });
    it("includes a renamed repository again by its new name once it is no longer available", async () => {
      const id = await shared(), scoped = await shared({ ...tools, name: "scoped" }, "org/a");
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }];
      // A save under the new name records the same repository's ID.
      await store.put(org, admin, scoped, { kind: "mcp", owner: "organization", repository: "org/renamed", expectedRevision: 1, config: { ...tools, name: "scoped" } });
      catalog = [];
      await store.setUsedIn(org, admin, id, { repository: "org/renamed", used: true });
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: [], included: [], newRepositories: true });
    });
  });

  describe("Used in: new repositories (Cust-MCP-Repos #1)", () => {
    it("keeps a shared server in the repositories listed as used and out of ones added later, Local and cloud, and back", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { repository: "org/b", used: false });
      expect(await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["Org/A"] }))
        .toEqual({ use: true, required: false, usedIn: { excluded: ["org/b"], included: ["org/a"], newRepositories: false }, accountRepositories: [] });
      // The inclusion records the admitted repository's ID.
      expect((await pool.query("SELECT repository,repository_id::text FROM organization_mcp_repository_inclusions")).rows).toEqual([{ repository: "org/a", repository_id: "42" }]);
      for (const user of [admin, member]) {
        expect(await ids(user, "org/a")).toEqual([id]);
        expect(await ids(user, "org/a", { repositoryId: "42" })).toEqual([id]);
        expect(await ids(user, "org/b")).toEqual([]);
      }
      // A repository added later leaves it out, Local and cloud, and resolve names why.
      catalog = [...catalog, { repository: "org/c", repositoryId: "44" }];
      expect(await ids(member, "org/c")).toEqual([]);
      expect(await ids(member, "org/c", { repositoryId: "44" })).toEqual([]);
      expect((await store.resolution(org, member, "org/c")).omitted).toEqual([{ id, name: "tools", reason: "excluded" }]);
      expect((await listed(member, id)).usedIn).toEqual({ excluded: ["org/b"], included: ["org/a"], newRepositories: false });
      // Choosing it there includes it; leaving one out again names it no more.
      await store.setUsedIn(org, admin, id, { repository: "org/c", used: true });
      expect(await ids(member, "org/c")).toEqual([id]);
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: ["org/a", "org/b"], included: ["org/c"], newRepositories: false });
      // New repositories on again: every repository but the excluded ones.
      catalog = [...catalog, { repository: "org/d", repositoryId: "45" }];
      expect((await store.setUsedIn(org, admin, id, { newRepositories: true })).usedIn).toEqual({ excluded: ["org/a", "org/b"], included: [], newRepositories: true });
      expect(await ids(member, "org/d")).toEqual([id]);
      expect(await ids(member, "org/c")).toEqual([id]);
      expect(await ids(member, "org/a")).toEqual([]);
    });

    it("keeps an inclusion through a rename by its ID, and one without an ID by its name", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["org/a", "other/x"] });
      expect((await pool.query("SELECT repository,repository_id::text AS id FROM organization_mcp_repository_inclusions ORDER BY repository")).rows)
        .toEqual([{ repository: "org/a", id: "42" }, { repository: "other/x", id: null }]);
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/a", repositoryId: "99" }, { repository: "other/x", repositoryId: "7" }];
      expect(await ids(member, "org/renamed")).toEqual([id]);
      expect(await ids(member, "org/renamed", { repositoryId: "42" })).toEqual([id]);
      // A different repository that took the name is new.
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/a", { repositoryId: "99" })).toEqual([]);
      expect(await ids(member, "other/x")).toEqual([id]);
      expect(await ids(member, "other/x", { repositoryId: "7" })).toEqual([id]);
    });

    it("lets only those who can edit it change it, for shared and personal servers, and not for a repository's own server", async () => {
      const id = await shared();
      await expect(store.setUsedIn(org, member, id, { newRepositories: false, repositories: [] })).rejects.toMatchObject({ status: 403 });
      const mine = randomUUID();
      await store.put(org, member, mine, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: tools });
      await store.setUsedIn(org, member, mine, { newRepositories: false, repositories: [] });
      expect(await ids(member, "org/a")).toEqual([]);
      await expect(store.setUsedIn(org, admin, mine, { newRepositories: true })).rejects.toMatchObject({ status: 404 });
      const scoped = await shared({ ...tools, name: "scoped" }, "org/a");
      await expect(store.setUsedIn(org, admin, scoped, { newRepositories: false })).rejects.toMatchObject({ status: 422 });
      await expect(store.setUsedIn(org, admin, id, { newRepositories: "off" })).rejects.toMatchObject({ status: 422 });
      await expect(store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["not a repository"] })).rejects.toMatchObject({ status: 422 });
    });

    it("treats a repeated choice (a retry) as done, keeping the first list", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["org/a"] });
      await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["org/b"] });
      expect((await listed(admin, id)).usedIn.included).toEqual(["org/a"]);
      await store.setUsedIn(org, admin, id, { newRepositories: true });
      await store.setUsedIn(org, admin, id, { newRepositories: true });
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: [], included: [], newRepositories: true });
    });

    it("comes back with Undo after a remove", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["org/a"] });
      await store.remove(org, admin, id, 1);
      expect(await ids(member, "org/a")).toEqual([]);
      await store.restore(org, admin, id);
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: [], included: ["org/a"], newRepositories: false });
      expect(await ids(member, "org/a")).toEqual([id]);
      expect(await ids(member, "org/b")).toEqual([]);
    });

    it("comes back with Undo when a replica released before 0328 removes and restores", async () => {
      const id = await shared();
      await store.setUsedIn(org, admin, id, { newRepositories: false, repositories: ["org/a"] });
      // The older replica's Remove names neither new column.
      await pool.query(`INSERT INTO organization_mcp_removed(id,org_id,owner_user_id,server,exclusions,required,removed_by)
        SELECT e.id,e.org_id,e.owner_user_id,to_jsonb(e),'[]'::jsonb,false,$2::uuid FROM organization_extensions e WHERE e.id=$1`, [id, admin]);
      const server = (await pool.query("SELECT server FROM organization_mcp_removed WHERE id=$1", [id])).rows[0].server;
      await pool.query("DELETE FROM organization_extensions WHERE id=$1", [id]);
      expect((await pool.query("SELECT new_repositories_off,jsonb_array_length(inclusions) AS n FROM organization_mcp_removed WHERE id=$1", [id])).rows[0])
        .toEqual({ new_repositories_off: true, n: 1 });
      // Its Undo puts the server back and deletes the snapshot.
      await pool.query(`INSERT INTO organization_extensions SELECT * FROM jsonb_populate_record(NULL::organization_extensions, $1::jsonb)`, [server]);
      await pool.query("DELETE FROM organization_mcp_removed WHERE id=$1", [id]);
      expect((await listed(admin, id)).usedIn).toEqual({ excluded: [], included: ["org/a"], newRepositories: false });
      // A purge leaves nothing behind.
      const other = await shared({ ...tools, name: "other" });
      await store.setUsedIn(org, admin, other, { newRepositories: false, repositories: ["org/a"] });
      await store.remove(org, admin, other, 1);
      await pool.query("DELETE FROM organization_mcp_removed WHERE id=$1", [other]);
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_new_repositories_off WHERE extension_id=$1", [other])).rows[0].n).toBe(0);
    });
  });

  describe("Used in on Share (D45)", () => {
    const create = (id: string, usedIn: unknown, extra: object = {}) =>
      store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: tools, usedIn, ...extra });
    const exclusions = async () => (await pool.query("SELECT extension_id,repository,repository_id::text FROM organization_mcp_repository_exclusions ORDER BY repository")).rows;
    const servers = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM organization_extensions")).rows[0]!.n;

    it("creates a shared server already left out of the repositories it names, by their GitHub IDs", async () => {
      const id = randomUUID();
      const extension = await create(id, { excluded: [{ repository: "Org/A", repositoryId: "42" }, { repository: "org/a", repositoryId: "42" }] });
      expect(extension.usedIn).toEqual({ excluded: ["org/a"], included: [], newRepositories: true });
      expect(await exclusions()).toEqual([{ extension_id: id, repository: "org/a", repository_id: "42" }]);
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/b")).toEqual([id]);
      // A later rename keeps it left out: the row is the repository's, not its name's.
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/a", repositoryId: "99" }];
      expect(await ids(member, "org/renamed", { repositoryId: "42" })).toEqual([]);
      expect(await ids(member, "org/a", { repositoryId: "99" })).toEqual([id]);
    });

    it("creates nothing when a named repository is now a different one, or is no longer available", async () => {
      catalog = [{ repository: "org/a", repositoryId: "99" }, { repository: "org/b", repositoryId: "43" }];
      await expect(create(randomUUID(), { excluded: [{ repository: "org/b", repositoryId: "43" }, { repository: "org/a", repositoryId: "42" }] }))
        .rejects.toMatchObject({ status: 409, code: "mcp_repository_changed" });
      await expect(create(randomUUID(), { excluded: [{ repository: "org/gone", repositoryId: "44" }] }))
        .rejects.toMatchObject({ status: 404, code: "repository_not_found" });
      expect(await servers()).toBe(0);
      expect(await exclusions()).toEqual([]);
    });

    it("takes Used in only when it creates a server for every repository, and only from those who may change it", async () => {
      const id = await shared();
      await expect(store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: tools,
        usedIn: { excluded: [{ repository: "org/a" }] } })).rejects.toMatchObject({ status: 422, code: "invalid_mcp_used_in" });
      await expect(store.put(org, admin, randomUUID(), { kind: "mcp", owner: "organization", repository: "org/b", expectedRevision: null,
        config: { ...tools, name: "scoped" }, usedIn: { excluded: [{ repository: "org/a" }] } })).rejects.toMatchObject({ status: 422, code: "invalid_mcp_used_in" });
      await expect(create(randomUUID(), { excluded: [{ repository: "not a repository" }] })).rejects.toMatchObject({ status: 422, code: "invalid_mcp_used_in" });
      await expect(store.put(org, member, randomUUID(), { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: tools,
        usedIn: { excluded: [{ repository: "org/a" }] } })).rejects.toMatchObject({ status: 403 });
      // A personal server takes it too; a repository the list knew no ID for goes by its admitted one.
      const mine = randomUUID();
      await store.put(org, member, mine, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...tools, name: "mine" },
        usedIn: { excluded: [{ repository: "org/a" }] } });
      expect(await ids(member, "org/a")).toEqual([id]);
      expect(await exclusions()).toEqual([{ extension_id: mine, repository: "org/a", repository_id: "42" }]);
    });

    it("admits each repository through the caller's Cloud GitHub, and refuses one that changed", async () => {
      const admitted = vi.fn(async (_org: string, _user: string, repository: string) => ({ repositoryId: repository === "org/a" ? "42" : "43", assertCurrent: async () => {} }));
      store = new McpStore(pool, keys, async () => [], admitted);
      const id = randomUUID();
      await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: tools,
        usedIn: { excluded: [{ repository: "org/a", repositoryId: "42" }] } }, "cloud");
      expect(admitted).toHaveBeenCalledWith(org, admin, "org/a");
      expect(await exclusions()).toEqual([{ extension_id: id, repository: "org/a", repository_id: "42" }]);
      await expect(store.put(org, admin, randomUUID(), { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: { ...tools, name: "other" },
        usedIn: { excluded: [{ repository: "org/b", repositoryId: "42" }] } }, "cloud")).rejects.toMatchObject({ status: 409, code: "mcp_repository_changed" });
      expect(await servers()).toBe(1);
    });

    it("shares over HTTP with Used in in the same request", async () => {
      const request = routes(admin), id = randomUUID();
      const response = await request("PUT", `/${id}`, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: tools,
        usedIn: { excluded: [{ repository: "org/b", repositoryId: "43" }] } });
      expect(response.status).toBe(200);
      expect((await response.json()).extension).toMatchObject({ id, usedIn: { excluded: ["org/b"] } });
      expect(await ids(member, "org/b")).toEqual([]);
    });
  });

  describe("account per repository (D21, D22)", () => {
    /** The admin's Default account, signed in, and a second account of theirs.
     * Until the grant key moves to account_id a member has one sign-in per
     * server, so the fixture moves that sign-in to the second account. */
    async function twoAccounts() {
      const id = await shared(service);
      await signedIn(admin, id);
      const fallback = (await pool.query("SELECT account_id FROM organization_mcp_oauth WHERE extension_id=$1", [id])).rows[0].account_id as string;
      const second = randomUUID();
      await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label) VALUES($1,$2,$3,$4,false,'Work')",
        [second, id, org, admin]);
      return { id, fallback, second };
    }
    const authorize = (repository: string, id: string, user = admin) => oauth.authorizationForRepository(org, user, repository, id);

    it("signs in with the account a repository uses, and with the Default account elsewhere", async () => {
      const { id, fallback, second } = await twoAccounts();
      expect((await authorize("org/a", id)).headers.Authorization).toBe("Bearer fixture-access");
      await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
      // The sign-in is now the second account's; the Default has none.
      await expect(authorize("org/a", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
      expect(await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second }))
        .toEqual({ use: true, required: false, usedIn: { excluded: [], included: [], newRepositories: true }, accountRepositories: [{ repository: "org/a", accountId: second }] });
      expect((await authorize("org/a", id)).headers.Authorization).toBe("Bearer fixture-access");
      expect((await oauth.authorizationForRepository(org, admin, "org/a", id, false, { repositoryId: "42" })).headers.Authorization).toBe("Bearer fixture-access");
      await expect(authorize("org/b", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
      await store.setAccountRepository(org, admin, id, { repository: "org/b", accountId: fallback });
      await expect(authorize("org/b", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
      expect((await listed(admin, id)).accountRepositories).toEqual([{ repository: "org/a", accountId: second }, { repository: "org/b", accountId: fallback }]);
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: null });
      await expect(authorize("org/a", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
    });

    it("keeps a renamed repository's account and does not give it to a different repository that takes the name", async () => {
      const { id, second } = await twoAccounts();
      await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/a", repositoryId: "99" }];
      expect((await authorize("org/renamed", id)).headers.Authorization).toBe("Bearer fixture-access");
      await expect(authorize("org/a", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
    });

    it("keeps a renamed repository's account when a different repository takes its name and chooses another", async () => {
      const { id, fallback, second } = await twoAccounts();
      await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }, { repository: "org/a", repositoryId: "99" }];
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: fallback });
      expect((await authorize("org/renamed", id)).headers.Authorization).toBe("Bearer fixture-access");
      await expect(authorize("org/a", id)).rejects.toMatchObject({ code: "mcp_auth_required" });
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: null });
      expect((await authorize("org/renamed", id)).headers.Authorization).toBe("Bearer fixture-access");
      expect((await pool.query("SELECT repository,repository_id::text,account_id FROM organization_mcp_account_repositories")).rows)
        .toEqual([{ repository: "org/a", repository_id: "42", account_id: second }]);
    });

    it("never claims a renewal on, or deletes, a grant that moved to another account meanwhile", async () => {
      const { id, second } = await twoAccounts();
      const grant = async () => (await pool.query("SELECT account_id,refresh_claim FROM organization_mcp_oauth WHERE extension_id=$1", [id])).rows[0];
      // The grant moves to the second account after the Default's grant was read, before the renewal is claimed.
      const read = store.read.bind(store);
      let reads = 0;
      const spy = vi.spyOn(store, "read").mockImplementation(async (...args) => {
        // The first read loads the server; the second runs after the grant was read.
        if (++reads === 2) await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
        return read(...args);
      });
      await expect(oauth.authorization(org, admin, id, true)).rejects.toMatchObject({ code: "mcp_auth_busy" });
      spy.mockRestore();
      expect(await grant()).toEqual({ account_id: second, refresh_claim: null });

      // The renewal was claimed for the second account; it moves back to the Default during provider I/O and fails.
      let moved = false;
      const failing = new McpOAuth(store, "https://api.example.test", async (input, init) => {
        if (new Request(input, init).url === "https://auth.example.test/token") {
          moved = true;
          const fallback = (await pool.query("SELECT id FROM organization_mcp_accounts WHERE extension_id=$1 AND is_default", [id])).rows[0].id;
          await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, fallback]);
          throw new Error("fixture provider unavailable");
        }
        return fetcher(input, init);
      });
      await expect(failing.authorization(org, admin, id, true, second)).rejects.toMatchObject({ code: "mcp_auth_required" });
      expect(moved).toBe(true);
      expect((await grant())?.account_id).toEqual(expect.any(String));
    });

    it("checks a repository server's connection with the account its repository uses", async () => {
      const id = await shared(service, "org/a");
      await signedIn(admin, id);
      const second = randomUUID();
      await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default,label) VALUES($1,$2,$3,$4,false,'Work')",
        [second, id, org, admin]);
      await pool.query("UPDATE organization_mcp_oauth SET account_id=$2 WHERE extension_id=$1", [id, second]);
      const sent: (string | null)[] = [];
      const probe = () => probeMcp(store, oauth, org, admin, { config: service, extensionId: id, expectedRevision: 1 }, undefined, async (input, init) => {
        sent.push(new Request(input, init).headers.get("authorization"));
        return new Response(null, { status: 401 });
      });
      // The Default account has no sign-in: nothing is sent.
      expect(await probe()).toMatchObject({ status: "needs-auth" });
      expect(sent).toEqual([]);
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      expect(await probe()).toMatchObject({ status: "needs-auth" });
      expect(sent[0]).toBe("Bearer fixture-access");
    });

    it("returns a renamed repository to the Default by its new name once it is no longer available", async () => {
      const { id, second } = await twoAccounts();
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      catalog = [{ repository: "org/renamed", repositoryId: "42" }];
      await store.setUsedIn(org, admin, id, { repository: "org/renamed", used: false });
      catalog = [];
      await store.setAccountRepository(org, admin, id, { repository: "org/renamed", accountId: null });
      expect((await listed(admin, id)).accountRepositories).toEqual([]);
      // By its former name, as the list shows it, too.
      catalog = [{ repository: "org/a", repositoryId: "42" }];
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      catalog = [];
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: null });
      expect((await listed(admin, id)).accountRepositories).toEqual([]);
    });

    it("chooses only the caller's own account on that server, and removes the choice with the account", async () => {
      const { id, second } = await twoAccounts();
      const elsewhere = await shared({ ...service, name: "elsewhere" });
      const theirs = (await store.addAccount(org, member, id, {})).id;
      for (const accountId of [theirs, randomUUID()])
        await expect(store.setAccountRepository(org, admin, id, { repository: "org/a", accountId })).rejects.toMatchObject({ status: 404, code: "mcp_account_not_found" });
      await expect(store.setAccountRepository(org, admin, elsewhere, { repository: "org/a", accountId: second })).rejects.toMatchObject({ code: "mcp_account_not_found" });
      await expect(store.setAccountRepository(org, admin, id, { repository: "org/a" })).rejects.toMatchObject({ status: 422 });
      await store.setAccountRepository(org, admin, id, { repository: "org/a", accountId: second });
      expect((await listed(member, id)).accountRepositories).toEqual([]);
      await pool.query("DELETE FROM organization_mcp_accounts WHERE id=$1", [second]);
      expect((await listed(admin, id)).accountRepositories).toEqual([]);
      expect((await authorize("org/a", id)).headers.Authorization).toBe("Bearer fixture-access");
    });
  });

  describe("resolve over HTTP", () => {
    const resolveBody = { repository: "org/a", runtime: { kind: "local", id: randomUUID(), admitted: true } };

    it("answers a client that did not opt in with the same shape as before, without the servers its choices leave out", async () => {
      const kept = await shared(), off = await shared({ ...tools, name: "off" }), excluded = await shared({ ...tools, name: "excluded" });
      await store.setUse(org, member, off, { use: false });
      await store.setUsedIn(org, admin, excluded, { repository: "org/a", used: false });
      const response = await routes(member)("POST", "/mcp/resolve", resolveBody);
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(Object.keys(body)).toEqual(["servers"]);
      expect(body.servers).toEqual([{ id: kept, name: "tools", transport: "stdio", command: "server" }]);
      // Another member's turn-off changes nothing for this one.
      expect((await (await routes(other)("POST", "/mcp/resolve", resolveBody)).json()).servers.map((server: { id: string }) => server.id).sort())
        .toEqual([kept, off].sort());
    });

    it("names what was left out, and why, for a client that opts in", async () => {
      const kept = await shared(), off = await shared({ ...tools, name: "off" }), excluded = await shared({ ...tools, name: "excluded" });
      const request = routes(member);
      expect((await request("PUT", `/${off}/mcp/use`, { use: false })).status).toBe(200);
      expect((await routes(admin)("PUT", `/${excluded}/mcp/used-in`, { repository: "org/a", used: false })).status).toBe(200);
      const body = await (await request("POST", "/mcp/resolve", resolveBody, { [MCP_RESOLVE_FEATURES_HEADER]: "future-v9, member-choices-v1" })).json();
      expect(body).toEqual({ servers: [{ id: kept, name: "tools", transport: "stdio", command: "server" }],
        omitted: [{ id: excluded, name: "excluded", reason: "excluded" }, { id: off, name: "off", reason: "turned_off" }].sort((a, b) => a.id.localeCompare(b.id)) });
      expect(await (await request("POST", "/mcp/resolve", resolveBody, { [MCP_RESOLVE_FEATURES_HEADER]: "future-v9" })).json()).toEqual({ servers: body.servers });
    });

    it("delivers a required server over a member's own same-name server to a Local client without both run", async () => {
      const id = await shared(), copy = randomUUID();
      await store.put(org, member, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...tools, enabled: false } });
      const delivered = async () => (await (await routes(member)("POST", "/mcp/resolve", resolveBody)).json()).servers.map((server: { id: string }) => server.id);
      // A switched-off copy holds the name until the server is required.
      expect(await delivered()).toEqual([]);
      expect((await routes(admin)("PUT", `/${id}/mcp/required`, { required: true })).status).toBe(200);
      expect(await delivered()).toEqual([id]);
      // A switched-on copy gives way too, and takes the name back once the server is no longer required.
      await store.put(org, member, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: 1, config: tools });
      expect(await delivered()).toEqual([id]);
      expect((await routes(admin)("PUT", `/${id}/mcp/required`, { required: false })).status).toBe(200);
      expect(await delivered()).toEqual([copy]);
    });

    it("saves each choice through its route and lists it", async () => {
      const id = await shared(service), request = routes(admin);
      await signedIn(admin, id);
      const account = (await store.list(org, admin))[0]!.accounts[0]!.id;
      expect(await (await request("PUT", `/${id}/mcp/use`, { use: false })).json()).toMatchObject({ use: false });
      expect(await (await request("PUT", `/${id}/mcp/used-in`, { repository: "org/b", used: false })).json()).toMatchObject({ usedIn: { excluded: ["org/b"] } });
      expect(await (await request("PUT", `/${id}/mcp/account-repositories`, { repository: "org/a", accountId: account })).json())
        .toEqual({ use: false, required: false, usedIn: { excluded: ["org/b"], included: [], newRepositories: true }, accountRepositories: [{ repository: "org/a", accountId: account }] });
      expect((await request("PUT", `/${id}/mcp/used-in?githubPlacement=elsewhere`, { repository: "org/b", used: true })).status).toBe(422);
      const [extension] = (await (await request("GET", "")).json()).extensions;
      expect(extension).toMatchObject({ id, use: false, usedIn: { excluded: ["org/b"] }, accountRepositories: [{ repository: "org/a", accountId: account }] });
      // New repositories, through the same route (0328).
      expect(await (await request("PUT", `/${id}/mcp/used-in?githubPlacement=cloud`, { newRepositories: false, repositories: ["org/a"] })).json())
        .toMatchObject({ usedIn: { excluded: ["org/b"], included: ["org/a"], newRepositories: false } });
      expect((await request("PUT", `/${id}/mcp/used-in`, { newRepositories: false, repository: "org/a" })).status).toBe(422);
    });
  });

  describe("required servers (D81)", () => {
    it("keeps a required server on for every member, admins included, and refuses turning it off", async () => {
      const id = await shared();
      expect(await store.setRequired(org, admin, id, { required: true })).toEqual({ use: true, required: true, usedIn: { excluded: [], included: [], newRepositories: true }, accountRepositories: [] });
      for (const user of [member, admin])
        await expect(store.setUse(org, user, id, { use: false })).rejects.toMatchObject({ status: 409, code: "mcp_server_required" });
      expect((await store.setUse(org, member, id, { use: true })).use).toBe(true);
      expect(await ids(member, "org/a")).toEqual([id]);
      const response = await routes(member)("PUT", `/${id}/mcp/use`, { use: false });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: { code: "mcp_server_required" } });
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_off")).rows[0].n).toBe(0);
    });

    it("ignores members' existing turn-offs while required, and restores them when it is not", async () => {
      const id = await shared();
      await store.setUse(org, member, id, { use: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect((await (await routes(admin)("PUT", `/${id}/mcp/required`, { required: true })).json())).toMatchObject({ required: true });
      expect(await ids(member, "org/a")).toEqual([id]);
      expect(await ids(member, "org/a", { repositoryId: "42" })).toEqual([id]);
      expect(await listed(member, id)).toMatchObject({ use: true, required: true });
      expect((await store.resolution(org, member, "org/a")).omitted).toEqual([]);
      // The turn-off is kept, not deleted.
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_off")).rows[0].n).toBe(1);
      await store.setRequired(org, admin, id, { required: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await listed(member, id)).toMatchObject({ use: false, required: false });
      // A running turn that started while it was required keeps it (D71).
      expect((await store.resolve(org, member, "org/a", undefined, undefined, { startedWith: new Set([id]) })).map(server => server.id)).toEqual([id]);
      expect(await ids(other, "org/a")).toEqual([id]);
    });

    it("still applies Used in to a required server", async () => {
      const id = await shared();
      await store.setRequired(org, admin, id, { required: true });
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      expect(await ids(member, "org/a")).toEqual([]);
      expect(await ids(member, "org/b")).toEqual([id]);
    });

    it("ignores a member's switched-off own copy of a required server when both run", async () => {
      store.bothRun = true;
      const id = await shared(), copy = randomUUID();
      await store.put(org, member, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...tools, enabled: false } });
      const running = async () => (await store.resolve(org, member, "org/a", undefined, undefined, { bothRun: true })).map(server => server.id);
      expect(await running()).toEqual([]);
      await store.setRequired(org, admin, id, { required: true });
      expect(await running()).toEqual([id]);
    });

    it("takes its name from the member's own server of the same name without both run, switched off or not", async () => {
      const id = await shared(), copy = randomUUID();
      await store.put(org, member, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: { ...tools, enabled: false } });
      // Before it is required, the member's switched-off copy holds the name, so neither runs.
      expect(await ids(member, "org/a")).toEqual([]);
      await store.setRequired(org, admin, id, { required: true });
      expect(await ids(member, "org/a")).toEqual([id]);
      // A switched-on copy gives way too; another member sees only the organization's.
      await store.put(org, member, copy, { kind: "mcp", owner: "user", repository: null, expectedRevision: 1, config: tools });
      expect(await ids(member, "org/a")).toEqual([id]);
      expect(await ids(other, "org/a")).toEqual([id]);
      // Where Used in leaves the required server out, the member's own copy runs.
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      expect(await ids(member, "org/a")).toEqual([copy]);
      expect(await ids(member, "org/b")).toEqual([id]);
      // No longer required: the member's own copy takes the name again.
      await store.setRequired(org, admin, id, { required: false });
      expect(await ids(member, "org/b")).toEqual([copy]);
    });

    it("lets only an organization admin require a shared server", async () => {
      const id = await shared(), mine = randomUUID();
      await expect(store.setRequired(org, member, id, { required: true })).rejects.toMatchObject({ status: 403 });
      await store.put(org, member, mine, { kind: "mcp", owner: "user", repository: null, expectedRevision: null, config: tools });
      await expect(store.setRequired(org, member, mine, { required: true })).rejects.toMatchObject({ status: 422, code: "mcp_required_unsupported" });
      await expect(store.setRequired(org, admin, id, { required: "yes" })).rejects.toMatchObject({ status: 422, code: "invalid_mcp_request" });
      await expect(store.setRequired(org, randomUUID(), id, { required: true })).rejects.toMatchObject({ status: 404 });
      // Repeating it is harmless; deleting the server removes it.
      await store.setRequired(org, admin, id, { required: true });
      await store.setRequired(org, admin, id, { required: true });
      await store.remove(org, admin, id, 1);
      expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_required")).rows[0].n).toBe(0);
      expect(await withUserTx(pool, admin, tx => tx.query("SELECT * FROM organization_mcp_required"))).toMatchObject({ rowCount: 0 });
    });
  });

  describe("older one-per-person cloud workspaces (D87)", () => {
    /** A creator-mode (legacy) and a shared (active) workspace per member. */
    async function workspaces() {
      const rows: Record<string, string> = {};
      for (const [user, label] of [[member, "member"], [other, "other"]] as const)
        for (const mode of ["legacy", "active"] as const) {
          const id = randomUUID();
          await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
            VALUES($1,$2,$3,'Fixture','org/a',$4,'main','running',$5)`, [id, org, user, `work-${label}-${mode}`, mode]);
          rows[`${label}-${mode}`] = id;
        }
      const revisions = async () => Object.fromEntries((await pool.query<{ id: string; login_revision: string }>(
        "SELECT id,login_revision::text FROM cloud_v2_workspaces")).rows.map(row => [Object.keys(rows).find(key => rows[key] === row.id)!, Number(row.login_revision)]));
      return revisions;
    }

    it("publishes another configuration to the chooser's older workspaces when their servers change, and to no shared one", async () => {
      const id = await shared(), revisions = await workspaces();
      const listener = await pool.connect(), notices: string[] = [];
      try {
        listener.on("notification", message => notices.push(message.payload ?? ""));
        await listener.query("LISTEN zeros_cloud_v2_logins");
        await store.setUse(org, member, id, { use: false });
        // Repeating a choice changes nothing, so publishes nothing.
        await store.setUse(org, member, id, { use: false });
        expect(await revisions()).toEqual({ "member-legacy": 1, "member-active": 0, "other-legacy": 0, "other-active": 0 });
        await store.setRequired(org, admin, id, { required: true });
        expect(await revisions()).toEqual({ "member-legacy": 2, "member-active": 0, "other-legacy": 1, "other-active": 0 });
        await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
        expect(await revisions()).toEqual({ "member-legacy": 3, "member-active": 0, "other-legacy": 2, "other-active": 0 });
        // A repeated choice (a retry) publishes nothing: not Used in, required, or included where it already is.
        await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
        await store.setRequired(org, admin, id, { required: true });
        await store.setUsedIn(org, admin, id, { repository: "org/b", used: true });
        expect(await revisions()).toEqual({ "member-legacy": 3, "member-active": 0, "other-legacy": 2, "other-active": 0 });
        await store.setUsedIn(org, admin, id, { repository: "org/a", used: true });
        await store.setRequired(org, admin, id, { required: false });
        expect(await revisions()).toEqual({ "member-legacy": 5, "member-active": 0, "other-legacy": 4, "other-active": 0 });
        await listener.query("SELECT 1");
        expect(notices.map(notice => JSON.parse(notice))).toEqual([{ organizationId: org, ownerUserId: member },
          ...Array.from({ length: 4 }, () => ({ organizationId: org, ownerUserId: null }))]);
      } finally { listener.release(); }
    });

    it("signs a creator-mode worker in to a server it keeps for a running turn after its creator turned it off or it left Used in", async () => {
      const id = await shared(service), kept = { startedWith: new Set([id]) };
      await signedIn(member, id);
      await store.setUse(org, member, id, { use: false });
      await expect(oauth.authorizationForRepository(org, member, "org/a", id)).rejects.toMatchObject({ code: "not_found" });
      expect((await oauth.authorizationForRepository(org, member, "org/a", id, false, undefined, kept)).headers.Authorization).toBe("Bearer fixture-access");
      await store.setUsedIn(org, admin, id, { repository: "org/a", used: false });
      expect((await oauth.authorizationForRepository(org, member, "org/a", id, false, undefined, kept)).headers.Authorization).toBe("Bearer fixture-access");
      // Admin off still refuses it.
      await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: { ...service, enabled: false } });
      await expect(oauth.authorizationForRepository(org, member, "org/a", id, false, undefined, kept)).rejects.toMatchObject({ code: "not_found" });
    });
  });
});
