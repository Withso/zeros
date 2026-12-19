// Always allow from a chat's Ask card (Cust-MCP-Chat #1): one tool of a Zeros
// server to Allow in its own tool rules, for whoever may change them. The owner
// of a Myself server and an organization's admins may; a member never may on an
// organization server, whatever a client claims. Resolve names the servers the
// caller may change, so a card offers it only for those.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, expect, it, describe } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes, MCP_RESOLVE_FEATURES_HEADER } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const service = { name: "service", transport: "http" as const, url: "https://mcp.example.test/mcp", headers: { "X-Key": "fixture-secret" },
  tool_permissions: { v: 1 as const, defaults: { changes: "ask" as const }, tools: { search: "allow" as const, create: "ask" as const, drop: "off" as const } } };

d("organization MCP Always allow", () => {
  let pool: pg.Pool, store: McpStore, oauth: McpOAuth, org: string, owner: string, admin: string, member: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const catalog = [{ repository: "org/a", repositoryId: "42" }];
  const save = async (user: string, kind: "organization" | "user", name = service.name) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner: kind, repository: null, expectedRevision: null, config: { ...service, name },
      secrets: { headers: { "X-Key": "fixture-secret" } } } as never);
    return id;
  };
  const row = async (id: string) => (await pool.query("SELECT revision,config FROM organization_extensions WHERE id=$1", [id])).rows[0];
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
    [org, owner, admin, member] = Array.from({ length: 4 }, () => randomUUID());
    for (const id of [owner, admin, member]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Fixture',$3,false)", [org, `org-${org}`, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member')", [org, owner, admin, member]);
    store = new McpStore(pool, keys, async () => catalog);
    oauth = new McpOAuth(store, "https://api.example.test", async () => { throw new Error("No network in this fixture"); });
  });

  it("sets one tool of a Myself server to Allow for its owner, at the next revision, keeping its secrets", async () => {
    const id = await save(member, "user");
    const response = await routes(member)("POST", `/${id}/mcp/always-allow`, { tool: "create" });
    expect(response.status).toBe(200);
    const kept = { v: 1, defaults: { changes: "ask" }, tools: { search: "allow", create: "allow", drop: "off" } };
    expect(await response.json()).toEqual({ revision: 2, toolPermissions: kept });
    expect((await row(id)).revision).toBe(2);
    expect((await store.resolve(org, member, "org/a")).find(server => server.id === id)).toMatchObject({
      headers: { "X-Key": "fixture-secret" }, tool_permissions: kept });
    // A tool with no rule of its own under an Ask default takes a rule; one already allowed writes nothing.
    expect((await store.allowTool(org, member, id, { tool: "write", readOnly: false })).toolPermissions.tools).toMatchObject({ write: "allow" });
    expect(await store.allowTool(org, member, id, { tool: "write" })).toMatchObject({ revision: 3 });
    expect(await store.allowTool(org, member, id, { tool: "list", readOnly: true })).toMatchObject({ revision: 3 });
    expect((await row(id)).revision).toBe(3);
  });

  it("lets an organization's admins and owner set a shared server's tool, and refuses its members", async () => {
    const id = await save(owner, "organization");
    const refused = await routes(member)("POST", `/${id}/mcp/always-allow`, { tool: "create" });
    expect(refused.status).toBe(403);
    expect((await row(id)).revision).toBe(1);
    await expect(store.allowTool(org, member, id, { tool: "create", readOnly: false })).rejects.toMatchObject({ status: 403 });
    expect((await (await routes(admin)("POST", `/${id}/mcp/always-allow`, { tool: "create" })).json()).toolPermissions.tools.create).toBe("allow");
    expect((await store.allowTool(org, owner, id, { tool: "write", readOnly: false })).revision).toBe(3);
    // A member's own rules stay theirs: they can still make it stricter for themselves.
    await store.setMemberToolRules(org, member, id, { toolPermissions: { v: 1, tools: { create: "ask" } } });
    expect((await store.resolve(org, member, "org/a")).find(server => server.id === id)).toMatchObject({
      tool_permissions: { tools: { create: "allow" } }, member_tool_permissions: { v: 1, tools: { create: "ask" } } });
  });

  it("refuses someone else's Myself server, a tool that is Off, a bad body, and someone outside the organization", async () => {
    const id = await save(member, "user");
    await expect(store.allowTool(org, admin, id, { tool: "create" })).rejects.toMatchObject({ status: 404 });
    await expect(store.allowTool(org, owner, id, { tool: "create" })).rejects.toMatchObject({ status: 404 });
    await expect(store.allowTool(org, member, id, { tool: "drop" })).rejects.toMatchObject({ status: 409, code: "mcp_tool_off" });
    for (const body of [{}, { tool: "" }, { tool: "__proto__" }, { tool: "x".repeat(257) }, { tool: "create", extra: 1 }, { tool: "create", readOnly: "yes" }, null])
      await expect(store.allowTool(org, member, id, body)).rejects.toMatchObject({ status: 422 });
    await expect(store.allowTool(org, randomUUID(), id, { tool: "create" })).rejects.toMatchObject({ status: 404 });
    expect((await row(id)).revision).toBe(1);
  });

  it("names, only for a consumer that asks, the delivered servers whose rules the caller may change", async () => {
    const shared = await save(owner, "organization"), own = await save(member, "user", "own"), adminOwn = await save(admin, "user", "admin-own");
    const editable = async (user: string, features = "mcp-editable-v1") => (await (await routes(user)("POST", "/mcp/resolve",
      { repository: "org/a", runtime: { kind: "local", id: randomUUID(), admitted: true } }, { [MCP_RESOLVE_FEATURES_HEADER]: `tool-permissions-v1,${features}` })).json()).editable;
    expect(await editable(member)).toEqual([own]);
    expect((await editable(admin)).sort()).toEqual([shared, adminOwn].sort());
    expect(await editable(owner)).toEqual([shared]);
    expect(await editable(member, "mcp-owners-v1")).toBeUndefined();
  });
});
