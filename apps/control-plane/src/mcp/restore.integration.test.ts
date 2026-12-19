// Undo for a removed Zeros MCP server: removal hides it everywhere at once and
// keeps it, with its keys, sign-ins, accounts and choices, for 30 days.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withSystemTx, withUserTx } from "../db.js";
import { HttpError } from "../authz.js";
import { CloudV2Store } from "../cloud/store.js";
import { grantTestPro } from "../test-pro.js";
import { McpStore, purgeRemovedMcp } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const tools = { name: "tools", transport: "stdio" as const, command: "server", env: { KEY: "fixture-secret" } };
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", auth: "oauth" as const };

d("removing and restoring a Zeros MCP server", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string, other: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const catalog = [{ repository: "org/a", repositoryId: "42" }, { repository: "org/b", repositoryId: "43" }];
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
  const save = async (user: string, owner: "organization" | "user", config: object = tools, repository: string | null = null) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository, expectedRevision: null, config });
    return id;
  };
  async function signedIn(user: string, id: string) {
    const attempt = await oauth.start(org, user, { config: service, extensionId: id, expectedRevision: 1 });
    await oauth.callback(new URL(attempt.authorizationUrl).searchParams.get("state")!, "fixture-code");
  }
  const ids = async (user: string, repository = "org/a", admitted?: { repositoryId: string }) =>
    (await store.resolve(org, user, repository, admitted)).map(server => server.id);
  const listed = async (user: string) => (await store.list(org, user)).map(row => row.id);
  /** Every live row of the server and its children, as stored. */
  const stored = async (id: string) => (await pool.query(`SELECT
      (SELECT to_jsonb(e)-'revision'-'updated_at'-'secret_envelope'-'repository_identity_revision' FROM organization_extensions e WHERE id=$1) AS server,
      (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM organization_mcp_accounts a WHERE extension_id=$1) AS accounts,
      (SELECT jsonb_agg(to_jsonb(g)-'refresh_claim'-'refresh_started_at' ORDER BY g.owner_user_id) FROM organization_mcp_oauth g WHERE extension_id=$1) AS oauth,
      (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.repository) FROM organization_mcp_account_repositories m WHERE extension_id=$1) AS account_repositories,
      (SELECT jsonb_agg(to_jsonb(o) ORDER BY o.user_id) FROM organization_mcp_member_off o WHERE extension_id=$1) AS member_off,
      (SELECT jsonb_agg(to_jsonb(x) ORDER BY x.repository) FROM organization_mcp_repository_exclusions x WHERE extension_id=$1) AS exclusions`, [id])).rows[0];
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return (method: string, path: string, body?: unknown) =>
      app.request(`/v1/organizations/${org}/extensions${path}`, { method, headers: { "content-type": "application/json" },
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
    store = new McpStore(pool, keys, async () => catalog);
    oauth = new McpOAuth(store, "https://api.example.test", fetcher);
  });

  it("hides a removed server from list, resolve, sign-in and choices, then restores it exactly at the next revision", async () => {
    const id = await save(admin, "organization", service);
    await signedIn(member, id);
    await signedIn(other, id);
    const account = (await store.list(org, member)).find(row => row.id === id)!.accounts[0]!.id;
    await store.setAccountRepository(org, member, id, { repository: "org/a", accountId: account });
    await store.setUse(org, other, id, { use: false });
    await store.setUsedIn(org, admin, id, { repository: "org/b", used: false });
    const before = await stored(id), listedBefore = (await store.list(org, member)).find(row => row.id === id)!;
    expect(before.oauth).toHaveLength(2);

    const removed = await routes(admin)("DELETE", `/${id}`, { expectedRevision: 1 });
    expect(removed.status).toBe(200);
    const { restorableUntil } = await removed.json() as { restorableUntil: string };
    expect(Date.parse(restorableUntil) - Date.now()).toBeGreaterThan(29.9 * 86_400_000);
    // Nothing of it is live: list, Local and cloud resolve, sign-in, and every choice route.
    expect(await stored(id)).toEqual({ server: null, accounts: null, oauth: null, account_repositories: null, member_off: null, exclusions: null });
    for (const user of [admin, member, other]) expect(await listed(user)).toEqual([]);
    expect(await ids(member)).toEqual([]);
    expect(await ids(member, "org/a", { repositoryId: "42" })).toEqual([]);
    await expect(oauth.authorizationForRepository(org, member, "org/a", id)).rejects.toMatchObject({ status: 404 });
    await expect(oauth.start(org, member, { config: service, extensionId: id, expectedRevision: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(store.setUse(org, member, id, { use: false })).rejects.toMatchObject({ status: 404 });
    await expect(store.addAccount(org, member, id, {})).rejects.toMatchObject({ status: 404 });
    // Only the system role reads what was kept.
    expect(await withUserTx(pool, admin, tx => tx.query("SELECT * FROM organization_mcp_removed"))).toMatchObject({ rowCount: 0 });
    expect(await withUserTx(pool, member, tx => tx.query("SELECT * FROM organization_mcp_removed_members"))).toMatchObject({ rowCount: 0 });

    const restored = await routes(admin)("POST", `/${id}/mcp/restore`, {});
    expect(restored.status).toBe(200);
    expect((await restored.json() as { extension: { id: string; revision: number } }).extension).toMatchObject({ id, revision: 2 });
    expect(await stored(id)).toEqual(before);
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_removed")).rows[0].count).toBe(0);
    const listedAfter = (await store.list(org, member)).find(row => row.id === id)!;
    expect({ ...listedAfter, revision: 1, updatedAt: listedBefore.updatedAt }).toEqual(listedBefore);
    expect(listedAfter.oauth.status).toBe("connected");
    // The member signs in again with the same grant; the other member's turn-off still holds.
    expect(await ids(member)).toEqual([id]);
    expect(await ids(other)).toEqual([]);
    expect(await oauth.authorizationForRepository(org, member, "org/a", id)).toMatchObject({ headers: { Authorization: "Bearer fixture-access" } });
    // A restored server is gone from the removed list: a second restore finds nothing.
    expect((await routes(admin)("POST", `/${id}/mcp/restore`, {})).status).toBe(404);
  });

  it("brings back keys sealed to the new revision and a repository server's recorded identity for cloud", async () => {
    const selected = new McpStore(pool, keys, async () => catalog, async () => ({ repositoryId: "42", assertCurrent: async () => {} }));
    const id = randomUUID();
    await selected.put(org, member, id, { kind: "mcp", owner: "user", repository: "org/a", expectedRevision: null, config: tools }, "cloud");
    expect(await selected.resolve(org, member, "org/a", { repositoryId: "42" })).toMatchObject([{ id, env: { KEY: "fixture-secret" } }]);
    await selected.remove(org, member, id, 1);
    expect(await selected.resolve(org, member, "org/a", { repositoryId: "42" })).toEqual([]);
    expect(await selected.restore(org, member, id)).toMatchObject({ id, revision: 2, repository: "org/a", secrets: { env: ["KEY"] } });
    expect((await selected.get(org, member, id))).toMatchObject({ revision: 2, repository_id: "42", repository_identity_revision: 2 });
    expect(await selected.resolve(org, member, "org/a", { repositoryId: "42" })).toMatchObject([{ id, env: { KEY: "fixture-secret" } }]);
    expect(await selected.resolve(org, member, "org/a")).toMatchObject([{ id, env: { KEY: "fixture-secret" } }]);
  });

  it("reloads a cloud workspace's configuration on removal and again on restore, as a re-add would", async () => {
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=true WHERE id=$1", [org]);
    await grantTestPro(pool, member);
    const workspaces = new CloudV2Store(pool);
    const workspace = await workspaces.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: member,
      name: "fixture", repository: "org/a", sourceRepositoryId: "42", branch: "work", baseBranch: "main", computerBuildId: null });
    const id = await save(admin, "organization");
    expect(await workspaces.loginRevision(workspace.id)).toBe("1");
    await store.remove(org, admin, id, 1);
    expect(await workspaces.loginRevision(workspace.id)).toBe("2");
    await store.restore(org, admin, id);
    expect(await workspaces.loginRevision(workspace.id)).toBe("3");
  });

  it("refuses a restore while a live server in that scope has its name, and allows it once that one is gone", async () => {
    const id = await save(member, "user");
    await store.remove(org, member, id, 1);
    // The name is free at once for a new server, Myself or the organization's.
    const replacement = await save(member, "user");
    await save(admin, "organization");
    const refused = await routes(member)("POST", `/${id}/mcp/restore`, {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: "mcp_name_conflict" } });
    expect(await listed(member)).not.toContain(id);
    await store.remove(org, member, replacement, 1);
    expect(await store.restore(org, member, id)).toMatchObject({ id, revision: 2 });
  });

  it("restores only for whoever could remove it", async () => {
    const shared = await save(admin, "organization"), mine = await save(member, "user");
    await store.remove(org, admin, shared, 1);
    await store.remove(org, member, mine, 1);
    expect((await routes(member)("POST", `/${shared}/mcp/restore`, {})).status).toBe(403);
    // Another member's Myself server is not theirs to see, removed or not.
    expect((await routes(other)("POST", `/${mine}/mcp/restore`, {})).status).toBe(404);
    expect((await routes(admin)("POST", `/${mine}/mcp/restore`, {})).status).toBe(404);
    expect((await routes(member)("POST", `/${mine}/mcp/restore`, { extra: true })).status).toBe(422);
    await expect(store.restore(randomUUID(), admin, shared)).rejects.toMatchObject({ status: 404 });
    expect(await store.restore(org, admin, shared)).toMatchObject({ id: shared });
    expect(await store.restore(org, member, mine)).toMatchObject({ id: mine });
  });

  it("forgets a member's kept sign-in when they leave, and restores the rest", async () => {
    const id = await save(admin, "organization", service);
    await signedIn(member, id);
    await signedIn(other, id);
    await store.remove(org, admin, id, 1);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, other]);
    expect((await pool.query("SELECT user_id FROM organization_mcp_removed_members")).rows).toEqual([{ user_id: member }]);
    await store.restore(org, admin, id);
    expect((await pool.query("SELECT owner_user_id FROM organization_mcp_oauth WHERE extension_id=$1", [id])).rows).toEqual([{ owner_user_id: member }]);
  });

  it("keeps a removed server's id for its owner, so another organization or member can't erase their Undo", async () => {
    const mine = await save(member, "user");
    await store.remove(org, member, mine, 1);
    const elsewhere = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Other',$3,false)", [elsewhere, `org-${elsewhere}`, other]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [elsewhere, other]);
    const take = (organization: string, user: string, owner: "organization" | "user") =>
      store.put(organization, user, mine, { kind: "mcp", owner, repository: null, expectedRevision: null, config: tools });
    await expect(take(elsewhere, other, "user")).rejects.toMatchObject({ status: 404 });
    await expect(take(org, other, "user")).rejects.toMatchObject({ status: 404 });
    await expect(take(org, admin, "organization")).rejects.toMatchObject({ status: 404 });
    expect((await pool.query("SELECT id FROM organization_mcp_removed")).rows).toEqual([{ id: mine }]);
    // Its owner may add a server under that id again; removing that replaces the earlier removal.
    await take(org, member, "user");
    await store.remove(org, member, mine, 1);
    expect(await store.restore(org, member, mine)).toMatchObject({ id: mine, revision: 2 });
  });

  it("restores a server removed before a column was added with that column's default", async () => {
    const id = await save(admin, "organization", service);
    await signedIn(member, id);
    await store.remove(org, admin, id, 1);
    // As if these were removed by an older control plane, before these columns existed.
    await pool.query("UPDATE organization_mcp_removed SET server=server-'updated_at'-'created_at' WHERE id=$1", [id]);
    await pool.query(`UPDATE organization_mcp_removed_members SET oauth=(SELECT jsonb_agg(value-'sign_in_revision') FROM jsonb_array_elements(oauth)) WHERE server_id=$1`, [id]);
    expect(await store.restore(org, admin, id)).toMatchObject({ id, revision: 2 });
    const row = (await pool.query("SELECT created_at,updated_at FROM organization_extensions WHERE id=$1", [id])).rows[0];
    expect(row.created_at).toBeInstanceOf(Date);
    expect(row.updated_at).toBeInstanceOf(Date);
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_oauth WHERE extension_id=$1 AND sign_in_revision=1", [id])).rows[0].count).toBe(1);
  });

  it("refuses a restore that would need a value the removal never kept", async () => {
    const id = await save(member, "user");
    await store.remove(org, member, id, 1);
    // `kind` has no default: a snapshot without it can't be completed honestly.
    await pool.query("UPDATE organization_mcp_removed SET server=server-'kind' WHERE id=$1", [id]);
    await expect(store.restore(org, member, id)).rejects.toMatchObject({ status: 409, code: "mcp_restore_unavailable" });
    expect((await pool.query("SELECT id FROM organization_mcp_removed")).rows).toEqual([{ id }]);
    expect(await listed(member)).not.toContain(id);
  });

  it("restores a required server as required, with members' own turn-offs kept underneath (D81)", async () => {
    const id = await save(admin, "organization");
    await store.setUse(org, member, id, { use: false });
    await store.setRequired(org, admin, id, { required: true });
    await store.remove(org, admin, id, 1);
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_required")).rows[0].count).toBe(0);
    await store.restore(org, admin, id);
    expect((await pool.query("SELECT extension_id FROM organization_mcp_required")).rows).toEqual([{ extension_id: id }]);
    expect(await ids(member)).toContain(id);
    await store.setRequired(org, admin, id, { required: false });
    expect(await ids(member)).not.toContain(id);
  });

  it("keeps every table that hangs off a server, or leaves it out on purpose", async () => {
    // A new table below organization_extensions (directly or through another) must be kept by remove and
    // brought back by restore, or be listed here as safe to lose.
    const kept = ["organization_mcp_accounts", "organization_mcp_oauth", "organization_mcp_account_grants", "organization_mcp_account_repositories",
      "organization_mcp_member_off", "organization_mcp_member_tool_rules", "organization_mcp_repository_exclusions", "organization_mcp_required",
      "organization_mcp_repository_inclusions", "organization_mcp_new_repositories_off", "organization_mcp_logos"];
    const dropped = [
      "organization_mcp_oauth_attempts", // a sign-in under way; it expires within minutes anyway
      "organization_mcp_checks", // a check is of one revision; restore brings the server back at the next one
      "organization_mcp_sign_in_problems", // why a sign-in can't be used; the next sign-in says again
    ];
    const children = (await pool.query<{ name: string }>(`WITH RECURSIVE below(name) AS (
        SELECT 'organization_extensions'::text
        UNION SELECT c.conrelid::regclass::text FROM pg_constraint c JOIN below b ON c.confrelid=b.name::regclass WHERE c.contype='f')
      SELECT name FROM below WHERE name<>'organization_extensions' ORDER BY 1`)).rows.map(row => row.name);
    expect(children).toEqual([...kept, ...dropped].sort());
  });

  it("can no longer restore after 30 days, and the purge erases what was kept", async () => {
    const old = await save(admin, "organization", service), recent = await save(member, "user");
    await signedIn(member, old);
    await store.remove(org, admin, old, 1);
    await store.remove(org, member, recent, 1);
    await pool.query("UPDATE organization_mcp_removed SET removed_at=clock_timestamp()-interval '30 days 1 minute' WHERE id=$1", [old]);
    await expect(store.restore(org, admin, old)).rejects.toMatchObject({ status: 404, code: "mcp_restore_unavailable" });
    expect(await withSystemTx(pool, tx => purgeRemovedMcp(tx))).toBe(1);
    expect((await pool.query("SELECT id FROM organization_mcp_removed")).rows).toEqual([{ id: recent }]);
    expect((await pool.query("SELECT count(*)::int AS count FROM organization_mcp_removed_members WHERE server_id=$1", [old])).rows[0].count).toBe(0);
    // Removing purges past servers too, so an expired one never outlives the next removal.
    await pool.query("UPDATE organization_mcp_removed SET removed_at=clock_timestamp()-interval '31 days' WHERE id=$1", [recent]);
    const next = await save(admin, "organization");
    await store.remove(org, admin, next, 1);
    expect((await pool.query("SELECT id FROM organization_mcp_removed")).rows).toEqual([{ id: next }]);
  });
});
