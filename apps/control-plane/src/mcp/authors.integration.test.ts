// The drawer's Source line: who added a Zeros MCP server and when, and who
// removed one. Authors are recorded when a row is inserted, never by an UPDATE
// of an existing server (that ends running cloud turns).
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { HttpError } from "../authz.js";
import { McpStore } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const tools = { name: "tools", transport: "stdio" as const, command: "server" };

d("Zeros MCP server authors", () => {
  let pool: pg.Pool, store: McpStore, org: string, admin: string, otherAdmin: string, member: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const save = async (user: string, owner: "organization" | "user", config: object = tools) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository: null, expectedRevision: null, config });
    return id;
  };
  const listed = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id)!;
  function routes(user: string) {
    const app = new Hono();
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: { code: error.code } }, error.status as 400) : c.json({ error: "internal" }, 500));
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.route("/", createMcpRoutes(store, new McpOAuth(store, "https://api.example.test")));
    return (method: string, path: string, body?: unknown) =>
      app.request(`/v1/organizations/${org}/extensions${path}`, { method, headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(async () => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    [org, admin, otherAdmin, member] = Array.from({ length: 4 }, () => randomUUID());
    for (const [id, name] of [[admin, "Ravi"], [otherAdmin, null], [member, "Ada"]] as const)
      await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,$3)", [id, `${id}@example.test`, name]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Acme',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member')", [org, admin, otherAdmin, member]);
    store = new McpStore(pool, keys, async () => []);
  });

  it("names who shared a server and when, for its admins and its members alike", async () => {
    const id = await save(admin, "organization");
    const created = (await pool.query("SELECT created_at FROM organization_extensions WHERE id=$1", [id])).rows[0].created_at as Date;
    expect(await listed(admin, id)).toMatchObject({ createdAt: created.toISOString(), createdBy: { you: true, name: "Ravi" } });
    expect(await listed(member, id)).toMatchObject({ createdAt: created.toISOString(), createdBy: { you: false, name: "Ravi" } });
    // An author without a display name has none; the email never leaves.
    const unnamed = await save(otherAdmin, "organization", { ...tools, name: "unnamed" });
    expect((await listed(member, unnamed)).createdBy).toEqual({ you: false, name: null });
  });

  it("keeps the first author through edits, and answers a save with it", async () => {
    const id = await save(admin, "organization");
    const edited = await store.put(org, otherAdmin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: { ...tools, command: "other" } });
    expect(edited).toMatchObject({ revision: 2, createdBy: { you: false, name: "Ravi" } });
    expect((await pool.query("SELECT created_by FROM organization_extensions WHERE id=$1", [id])).rows[0].created_by).toBe(admin);
  });

  it("reads a Myself server as yours and a shared server from before authors as unknown", async () => {
    const own = await save(member, "user");
    expect((await listed(member, own)).createdBy).toEqual({ you: true, name: "Ada" });
    const shared = await save(admin, "organization", { ...tools, name: "legacy" });
    // Rows saved before migration 0322 have no author. Tests may write one; the service never does.
    await pool.query("ALTER TABLE organization_extensions DISABLE TRIGGER USER");
    try { await pool.query("UPDATE organization_extensions SET created_by=NULL"); }
    finally { await pool.query("ALTER TABLE organization_extensions ENABLE TRIGGER USER"); }
    expect((await listed(member, own)).createdBy).toEqual({ you: true, name: "Ada" });
    expect((await listed(member, shared)).createdBy).toBeNull();
    // An author who deleted their account is no longer named.
    await pool.query("UPDATE users SET deleted_at=now() WHERE id=$1", [admin]);
    const again = await save(otherAdmin, "organization", { ...tools, name: "again" });
    await pool.query("UPDATE organization_extensions SET created_by=$2 WHERE id=$1", [again, admin]);
    expect((await listed(member, again)).createdBy).toEqual({ you: false, name: null });
  });

  it("says who removed a server to whoever could see it, and keeps the author through Undo", async () => {
    const shared = await save(otherAdmin, "organization");
    const own = await save(member, "user", { ...tools, name: "mine" });
    expect((await routes(admin)("DELETE", `/${shared}`, { expectedRevision: 1 })).status).toBe(200);
    expect((await routes(member)("DELETE", `/${own}`, { expectedRevision: 1 })).status).toBe(200);
    const removal = await routes(member)("GET", `/${shared}/mcp/removal`);
    expect(removal.status).toBe(200);
    const body = await removal.json() as { removedAt: string; removedBy: unknown };
    expect(body.removedBy).toEqual({ you: false, name: "Ravi" });
    expect(Math.abs(Date.parse(body.removedAt) - Date.now())).toBeLessThan(60_000);
    expect(await (await routes(admin)("GET", `/${shared}/mcp/removal`)).json()).toMatchObject({ removedBy: { you: true, name: "Ravi" } });
    expect(await (await routes(member)("GET", `/${own}/mcp/removal`)).json()).toMatchObject({ removedBy: { you: true, name: "Ada" } });
    // Another member's Myself server, a live server and an unknown id stay hidden.
    expect((await routes(admin)("GET", `/${own}/mcp/removal`)).status).toBe(404);
    const live = await save(admin, "organization", { ...tools, name: "live" });
    expect((await routes(member)("GET", `/${live}/mcp/removal`)).status).toBe(404);
    expect((await routes(member)("GET", `/${randomUUID()}/mcp/removal`)).status).toBe(404);
    // Undo brings the server back with its first author; its removal is gone.
    expect((await routes(admin)("POST", `/${shared}/mcp/restore`, {})).status).toBe(200);
    expect((await listed(member, shared)).createdBy).toEqual({ you: false, name: null });
    expect((await pool.query("SELECT created_by FROM organization_extensions WHERE id=$1", [shared])).rows[0].created_by).toBe(otherAdmin);
    expect((await routes(member)("GET", `/${shared}/mcp/removal`)).status).toBe(404);
  });

  it("refuses a removal read to someone outside the organization", async () => {
    const shared = await save(admin, "organization");
    await store.remove(org, admin, shared, 1);
    const outsider = randomUUID();
    await pool.query("INSERT INTO users(id,email) VALUES($1,$2)", [outsider, `${outsider}@example.test`]);
    expect((await routes(outsider)("GET", `/${shared}/mcp/removal`)).status).toBe(404);
  });
});
