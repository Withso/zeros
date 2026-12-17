// U9 (Cust-MCP-Roles #2): a member makes an organization server's tool rules
// stricter for themselves, never looser. Resolve sends their rules beside the
// admin's to a consumer that applies both, and folds them in for one that can't.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withUserTx } from "../db.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes, MCP_RESOLVE_FEATURES_HEADER } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp",
  tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const }, tools: { search: "allow" as const } } };
const tools = { name: "tools", transport: "stdio" as const, command: "server" };

d("organization MCP member tool rules (U9)", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, admin: string, member: string, other: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const catalog = [{ repository: "org/a", repositoryId: "42" }];
  const save = async (user: string, owner: "organization" | "user", config: object = service) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository: null, expectedRevision: null, config });
    return id;
  };
  const listed = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id)!;
  const resolved = async (user: string, id: string) => (await store.resolve(org, user, "org/a")).find(server => server.id === id);
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, oauth));
    return (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      app.request(`/v1/organizations/${org}/extensions${path}`, { method, headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  const strict = { v: 1 as const, defaults: { read_only: "ask" as const }, tools: { search: "off" as const } };

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, member, other] = Array.from({ length: 4 }, () => randomUUID());
    for (const id of [admin, member, other]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member'),($1,$4,'member')", [org, admin, member, other]);
    store = new McpStore(pool, keys, async () => catalog);
    oauth = new McpOAuth(store, "https://api.example.test", async () => { throw new Error("No network in this fixture"); });
  });

  it("keeps one member's rules for that member alone, lists them, and clears them", async () => {
    const id = await save(admin, "organization");
    const put = await routes(member)("PUT", `/${id}/mcp/tool-rules`, { toolPermissions: { ...strict, tools: { ...strict.tools, list: "allow" } } });
    expect(put.status).toBe(200);
    // Allow without a stricter default of the member's adds nothing, so it is not kept.
    expect(await put.json()).toEqual({ memberToolPermissions: { v: 1, defaults: { read_only: "ask" }, tools: { search: "off", list: "allow" } } });
    expect((await listed(member, id)).memberToolPermissions).toEqual({ v: 1, defaults: { read_only: "ask" }, tools: { search: "off", list: "allow" } });
    expect((await listed(other, id)).memberToolPermissions).toBeNull();
    expect((await listed(admin, id)).memberToolPermissions).toBeNull();
    // The admin's rules are unchanged: the server row is never written.
    expect((await listed(member, id)).config.tool_permissions).toEqual(service.tool_permissions);
    expect((await listed(member, id)).revision).toBe(1);
    expect(await store.setMemberToolRules(org, member, id, { toolPermissions: { v: 1, tools: { create: "allow" } } })).toEqual({ memberToolPermissions: null });
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_tool_rules")).rows[0].n).toBe(0);
    await store.setMemberToolRules(org, member, id, { toolPermissions: strict });
    expect(await store.setMemberToolRules(org, member, id, { toolPermissions: null })).toEqual({ memberToolPermissions: null });
    expect((await listed(member, id)).memberToolPermissions).toBeNull();
  });

  it("refuses rules for a server that is not organization-shared, a bad body, and someone outside the organization", async () => {
    const own = await save(member, "user"), id = await save(admin, "organization");
    expect((await listed(member, own)).memberToolPermissions).toBeUndefined();
    await expect(store.setMemberToolRules(org, member, own, { toolPermissions: strict })).rejects.toMatchObject({ status: 422, code: "mcp_tool_rules_unsupported" });
    for (const body of [{}, { toolPermissions: { v: 2 } }, { toolPermissions: { v: 1, tools: { a: "maybe" } } }, { toolPermissions: strict, extra: 1 }])
      await expect(store.setMemberToolRules(org, member, id, body)).rejects.toMatchObject({ status: 422, code: "invalid_mcp_request" });
    const tooMany = Object.fromEntries(Array.from({ length: 1025 }, (_, i) => [`t${i}`, "off"]));
    await expect(store.setMemberToolRules(org, member, id, { toolPermissions: { v: 1, tools: tooMany } })).rejects.toMatchObject({ status: 422 });
    await expect(store.setMemberToolRules(org, randomUUID(), id, { toolPermissions: strict })).rejects.toMatchObject({ status: 404 });
  });

  it("sends the member's rules beside the admin's to a consumer that applies both, and folds them in for one that can't", async () => {
    const id = await save(admin, "organization"), process = await save(admin, "organization", tools);
    await store.setMemberToolRules(org, member, id, { toolPermissions: strict });
    await store.setMemberToolRules(org, member, process, { toolPermissions: { v: 1, tools: { drop: "off" } } });
    expect(await resolved(member, id)).toMatchObject({ tool_permissions: service.tool_permissions, member_tool_permissions: strict });
    expect(await resolved(other, id)).not.toHaveProperty("member_tool_permissions");
    const resolve = async (features: string) => {
      const response = await routes(member)("POST", "/mcp/resolve", { repository: "org/a", runtime: { kind: "local", id: randomUUID(), admitted: true } },
        features ? { [MCP_RESOLVE_FEATURES_HEADER]: features } : {});
      expect(response.status).toBe(200);
      return (await response.json() as { servers: Record<string, unknown>[] }).servers;
    };
    const both = await resolve("tool-permissions-v1,member-tool-rules-v1");
    expect(both.find(server => server.id === id)).toMatchObject({ tool_permissions: service.tool_permissions, member_tool_permissions: strict });
    expect(both.find(server => server.id === process)).toMatchObject({ member_tool_permissions: { v: 1, tools: { drop: "off" } } });
    // A desktop that asks but predates member rules: one stricter set, `search` Off.
    const folded = await resolve("tool-permissions-v1");
    expect(folded.find(server => server.id === id)).toEqual(expect.objectContaining({
      tool_permissions: { v: 1, defaults: { read_only: "ask", changes: "ask" }, tools: { search: "off" } }, disabled_tools: ["search"] }));
    expect(folded.find(server => server.id === id)).not.toHaveProperty("member_tool_permissions");
    // A desktop that predates tool permissions gets neither server: their rules need a default or a command server's rule.
    expect((await resolve("")).map(server => server.id)).toEqual([]);
  });

  it("publishes another configuration to the member's older cloud workspace, and only when the rules change", async () => {
    const id = await save(admin, "organization"), workspace = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
      VALUES($1,$2,$3,'Fixture','org/a','work','main','running','legacy')`, [workspace, org, member]);
    const revision = async () => Number((await pool.query("SELECT login_revision::text AS r FROM cloud_v2_workspaces WHERE id=$1", [workspace])).rows[0].r);
    await store.setMemberToolRules(org, member, id, { toolPermissions: strict });
    await store.setMemberToolRules(org, member, id, { toolPermissions: strict });
    expect(await revision()).toBe(1);
    await store.setMemberToolRules(org, other, id, { toolPermissions: strict });
    expect(await revision()).toBe(1);
    await store.setMemberToolRules(org, member, id, { toolPermissions: null });
    await store.setMemberToolRules(org, member, id, { toolPermissions: null });
    expect(await revision()).toBe(2);
  });

  it("keeps the rules through Remove and Undo, and forgets them when the member leaves", async () => {
    const id = await save(admin, "organization");
    await store.setMemberToolRules(org, member, id, { toolPermissions: strict });
    await store.remove(org, admin, id, 1);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_tool_rules")).rows[0].n).toBe(0);
    await store.restore(org, admin, id);
    expect((await listed(member, id)).memberToolPermissions).toEqual(strict);
    expect(await withUserTx(pool, member, tx => tx.query("SELECT 1 FROM organization_mcp_member_tool_rules"))).toMatchObject({ rowCount: 0 });
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, member]);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_member_tool_rules")).rows[0].n).toBe(0);
  });
});
