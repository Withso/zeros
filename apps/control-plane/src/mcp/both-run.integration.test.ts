// Resolve v2 (D2, D21, D22, D57): a member's own server and an organization
// server of the same name both run, for a desktop that asks with both-run-v1
// while MCP_BOTH_RUN is on. Everyone else sees the previous rule.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { configureCloudPersonal } from "../db-context.js";
import { grantTestPro } from "../test-pro.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes, MCP_RESOLVE_FEATURES_HEADER } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const shared = { name: "linear", transport: "http" as const, url: "https://shared.example.test/mcp", disabled_tools: ["delete"] };
const own = { name: "linear", transport: "http" as const, url: "https://own.example.test/mcp" };
const runtime = { kind: "local", id: randomUUID(), admitted: true };

d("organization MCP both run", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string, other: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const put = async (user: string, owner: "organization" | "user", config: object, repository: string | null = null, id = randomUUID(), expectedRevision: number | null = null) => {
    await store.put(org, user, id, { kind: "mcp", owner, repository, expectedRevision, config });
    return id;
  };
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return async (path: string, body: object, features?: string) => {
      const response = await app.request(`/v1/organizations/${org}/extensions${path}`, { method: "POST",
        headers: { "content-type": "application/json", ...(features ? { [MCP_RESOLVE_FEATURES_HEADER]: features } : {}) }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
  }
  const resolve = (user: string, features?: string) => routes(user)("/mcp/resolve", { repository: "org/a", runtime }, features);
  const names = async (user: string, features?: string) =>
    ((await resolve(user, features)).body.servers as { id: string; name: string }[]).map(server => [server.id, server.name]);

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, member, other] = Array.from({ length: 4 }, () => randomUUID());
    for (const id of [admin, member, other]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [org, admin, member, other]);
    store = new McpStore(pool, keys, async () => [{ repository: "org/a", repositoryId: "42" }]);
    oauth = new McpOAuth(store, "https://api.example.test");
  });

  it("gives released desktops and a flag that is off the own server alone, exactly as before", async () => {
    const sharedId = await put(admin, "organization", shared), ownId = await put(member, "user", own);
    const before = await resolve(member);
    expect(before.body).toEqual({ servers: [{ id: ownId, name: "linear", transport: "http", url: own.url, auth: "none" }] });
    expect((await resolve(member, "both-run-v1")).body).toEqual(before.body);
    store.bothRun = true;
    expect((await resolve(member)).body).toEqual(before.body);
    expect((await resolve(member, "member-choices-v1")).body).toEqual({ ...before.body, omitted: [] });
    // A Mac learns both run applied only when it asked for both (D49).
    expect((await resolve(member, "both-run-local-v1")).body).toEqual(before.body);
    store.bothRun = false;
    expect((await resolve(member, "both-run-v1,both-run-local-v1")).body).toEqual(before.body);
    store.bothRun = true;
    expect((await resolve(member, "both-run-v1,both-run-local-v1")).body).toMatchObject({ bothRun: true });
    expect((await store.resolve(org, member, "org/a")).map(server => server.id)).toEqual([ownId]);
    // Its sign-in, too, still refuses the hidden organization server.
    expect((await routes(member)(`/${sharedId}/mcp/authorization`, { runtime, repository: "org/a" })).status).toBe(404);
  });

  it("sends Ask as tool_permissions only to a desktop that asks (tool-permissions-v1); others get it as Off", async () => {
    const id = await put(admin, "organization", { ...shared, tool_permissions: { v: 1, tools: { delete: "off", create: "ask" } } });
    expect((await resolve(member)).body).toEqual({ servers: [{ id, name: "linear", transport: "http", url: shared.url, auth: "none", disabled_tools: ["delete", "create"] }] });
    expect((await resolve(member, "tool-permissions-v1")).body).toEqual({ servers: [{ id, name: "linear", transport: "http", url: shared.url, auth: "none",
      disabled_tools: ["delete"], tool_permissions: { v: 1, tools: { delete: "off", create: "ask" } } }] });
  });

  it("leaves out a server with defaults or stdio tool rules for a desktop that cannot enforce them (B16)", async () => {
    const defaults = await put(admin, "organization", { ...own, name: "defaults", tool_permissions: { v: 1, defaults: { changes: "ask" } } });
    const process = await put(admin, "organization", { name: "process", transport: "stdio", command: "server", tool_permissions: { v: 1, tools: { drop: "off" } } });
    expect((await resolve(member)).body).toEqual({ servers: [] });
    const ids = ((await resolve(member, "tool-permissions-v1")).body as { servers: { id: string; tool_permissions?: unknown }[] }).servers;
    expect(ids).toEqual(expect.arrayContaining([expect.objectContaining({ id: defaults, tool_permissions: { v: 1, defaults: { changes: "ask" } } }),
      expect.objectContaining({ id: process, tool_permissions: { v: 1, tools: { drop: "off" } } })]));
  });

  it("runs both with both-run-v1, the organization's named by its owner with its own tool rules and account", async () => {
    store.bothRun = true;
    const sharedId = await put(admin, "organization", shared), ownId = await put(member, "user", own);
    const both = await resolve(member, "both-run-v1, member-choices-v1");
    expect(both.body).toEqual({ omitted: [], servers: [
      { id: ownId, name: "linear", transport: "http", url: own.url, auth: "none" },
      { id: sharedId, name: "linear-fixture", transport: "http", url: shared.url, auth: "none", disabled_tools: ["delete"] },
    ] });
    // Someone without an own copy keeps the plain name.
    expect(await names(other, "both-run-v1")).toEqual([[sharedId, "linear"]]);
    // D21: an account chosen for the organization's server is that server's alone.
    const account = randomUUID();
    await pool.query("INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,false)", [account, sharedId, org, member]);
    await store.setAccountRepository(org, member, sharedId, { repository: "org/a", accountId: account });
    expect((await store.resolution(org, member, "org/a", undefined, undefined, { bothRun: true })).accounts).toEqual(new Map([[sharedId, account]]));
    // Sign-in follows the same rule as the resolve that delivered the server.
    expect(await routes(member)(`/${sharedId}/mcp/authorization`, { runtime, repository: "org/a" }, "both-run-v1"))
      .toEqual({ status: 200, body: { headers: {} } });
    expect((await routes(member)(`/${sharedId}/mcp/authorization`, { runtime, repository: "org/a" })).status).toBe(404);
  });

  it("keeps the organization's server off while the member's own copy is off, without writing anything (D57)", async () => {
    store.bothRun = true;
    const sharedId = await put(admin, "organization", shared), copy = await put(member, "user", { ...own, enabled: false });
    const stored = async () => (await pool.query(`SELECT (SELECT json_agg(e ORDER BY e.id) FROM organization_extensions e) AS extensions,
      (SELECT count(*)::int FROM organization_mcp_member_off) AS off`)).rows[0];
    const before = await stored();
    expect((await resolve(member, "both-run-v1,member-choices-v1")).body).toEqual({ servers: [],
      omitted: [{ id: sharedId, name: "linear", reason: "turned_off" }] });
    expect((await routes(member)(`/${sharedId}/mcp/authorization`, { runtime, repository: "org/a" }, "both-run-v1")).status).toBe(404);
    expect(await stored()).toEqual(before);
    // Customize says so on the organization's row (D57): Off for you, without a turn-off of its own.
    const listed = async (user: string) => (await store.list(org, user)).find(row => row.id === sharedId)!;
    expect(await listed(member)).toMatchObject({ use: true, offByCopy: true });
    expect(await listed(other)).not.toHaveProperty("offByCopy");
    expect(await store.setUse(org, member, sharedId, { use: false })).toMatchObject({ use: false, offByCopy: true });
    expect(await store.setUse(org, member, sharedId, { use: true })).toMatchObject({ use: true, offByCopy: true });
    expect(await names(other, "both-run-v1")).toEqual([[sharedId, "linear"]]);
    // Switching the copy on lets both run; removing it brings the organization's back alone.
    await put(member, "user", own, null, copy, 1);
    expect(await names(member, "both-run-v1")).toEqual([[copy, "linear"], [sharedId, "linear-fixture"]]);
    expect(await listed(member)).not.toHaveProperty("offByCopy");
    await store.remove(org, member, copy, 2);
    expect(await names(member, "both-run-v1")).toEqual([[sharedId, "linear"]]);
  });

  it("names the organization's copy by its organization and says nothing of an off copy with the flag off", async () => {
    await pool.query("UPDATE organizations SET name='Acme, Inc.' WHERE id=$1", [org]);
    const sharedId = await put(admin, "organization", shared), copy = await put(member, "user", { ...own, enabled: false });
    // Flag off: the list and resolve are exactly as before.
    expect((await store.list(org, member)).find(row => row.id === sharedId)).not.toHaveProperty("offByCopy");
    expect(await names(member, "both-run-v1")).toEqual([]);
    store.bothRun = true;
    await put(member, "user", own, null, copy, 1);
    expect(await names(member, "both-run-v1")).toEqual([[copy, "linear"], [sharedId, "linear-acme-inc"]]);
  });

  it("names the caller's own servers only for a desktop that asks (mcp-owners-v1)", async () => {
    const sharedId = await put(admin, "organization", shared), ownId = await put(member, "user", { ...own, name: "notes" });
    expect((await resolve(member)).body).not.toHaveProperty("mine");
    const named = await resolve(member, "mcp-owners-v1");
    expect(named.body.mine).toEqual([ownId]);
    expect((named.body.servers as { id: string }[]).map(server => server.id).sort()).toEqual([ownId, sharedId].sort());
    expect((await resolve(other, "mcp-owners-v1")).body.mine).toEqual([]);
  });

  it("labels the organization's copy by its organization only for a desktop that asks (mcp-labels-v1, D21)", async () => {
    await pool.query("UPDATE organizations SET name='Acme, Inc.' WHERE id=$1", [org]);
    store.bothRun = true;
    const sharedId = await put(admin, "organization", { ...shared, name: "Linear" }), ownId = await put(member, "user", { ...own, name: "Linear" });
    expect((await resolve(member, "both-run-v1")).body).not.toHaveProperty("labels");
    const labeled = await resolve(member, "both-run-v1,mcp-labels-v1");
    expect(labeled.body.labels).toEqual({ [sharedId]: "Linear · Acme, Inc." });
    expect((labeled.body.servers as { id: string; name: string }[]).map(server => [server.id, server.name]))
      .toEqual([[ownId, "Linear"], [sharedId, "Linear-acme-inc"]]);
    // Someone without an own copy gets the plain name and no label.
    expect((await resolve(other, "both-run-v1,mcp-labels-v1")).body).not.toHaveProperty("labels");
    // Flag off: nothing is renamed, so nothing is labeled.
    store.bothRun = false;
    expect((await resolve(member, "both-run-v1,mcp-labels-v1")).body).not.toHaveProperty("labels");
  });

  it("lists a required server as on for a member whose own copy is off (D81)", async () => {
    store.bothRun = true;
    const sharedId = await put(admin, "organization", shared);
    await put(member, "user", { ...own, enabled: false });
    await store.setRequired(org, admin, sharedId, { required: true });
    expect((await store.list(org, member)).find(row => row.id === sharedId)).not.toHaveProperty("offByCopy");
    expect(await names(member, "both-run-v1")).toEqual([[sharedId, "linear"]]);
  });

  it("keeps the member's own turn-off of the organization's server", async () => {
    store.bothRun = true;
    const sharedId = await put(admin, "organization", shared), ownId = await put(member, "user", own);
    await store.setUse(org, member, sharedId, { use: false });
    expect(await names(member, "both-run-v1")).toEqual([[ownId, "linear"]]);
  });

  it("takes the same path for the owner of a Personal organization", async () => {
    store.bothRun = true;
    configureCloudPersonal(pool, true);
    try {
      await grantTestPro(pool, member);
      org = randomUUID();
      await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,true,false)", [org, `personal-${org}`, member]);
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, member]);
      const sharedId = await put(member, "organization", shared), ownId = await put(member, "user", own);
      expect(await names(member)).toEqual([[ownId, "linear"]]);
      expect(await names(member, "both-run-v1")).toEqual([[ownId, "linear"], [sharedId, "linear-fixture"]]);
    } finally { configureCloudPersonal(pool, false); }
  });
});
