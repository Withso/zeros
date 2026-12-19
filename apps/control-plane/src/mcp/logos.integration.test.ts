// A logo the person chose for a Zeros MCP server (Cust-MCP-Add-flows #2, "You
// can change it."): whoever can edit the server sets or resets it, everyone
// who sees the server sees it, and it never writes the server row.
import { randomBytes, randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import pg from "pg";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import { McpStore, purgeRemovedMcp } from "./store.js";
import { McpOAuth } from "./oauth.js";
import { createMcpRoutes } from "./routes.js";

const d = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const tools = { name: "tools", transport: "stdio" as const, command: "server" };

function png(width: number, height: number): string {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  const chunk = Buffer.concat([Buffer.from("IHDR", "latin1"), header]);
  const length = Buffer.alloc(4); length.writeUInt32BE(13);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(chunk));
  return `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), length, chunk, crc]).toString("base64")}`;
}

d("Zeros MCP server logos", () => {
  let pool: pg.Pool, store: McpStore, org: string, admin: string, member: string;
  const keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const logo = png(64, 64);
  const save = async (user: string, owner: "organization" | "user", config: object = tools) => {
    const id = randomUUID();
    await store.put(org, user, id, { kind: "mcp", owner, repository: null, expectedRevision: null, config });
    return id;
  };
  const listed = async (user: string, id: string) => (await store.list(org, user)).find(row => row.id === id);
  const row = async (id: string) => (await pool.query("SELECT xmin::text AS version, revision, updated_at FROM organization_extensions WHERE id=$1", [id])).rows[0];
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
    [org, admin, member] = Array.from({ length: 3 }, () => randomUUID());
    for (const id of [admin, member]) await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal) VALUES($1,$2,'Acme',$3,false)", [org, `org-${org}`, admin]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')", [org, admin, member]);
    store = new McpStore(pool, keys, async () => []);
  });

  it("lists no logo until one is chosen", async () => {
    const id = await save(admin, "organization");
    expect(await listed(admin, id)).toMatchObject({ logo: null });
  });

  it("lets an admin change a shared server's logo for everyone, and Reset it", async () => {
    const id = await save(admin, "organization");
    const before = await row(id);
    expect(await store.setLogo(org, admin, id, { logo })).toEqual({ logo });
    expect(await listed(admin, id)).toMatchObject({ logo });
    expect(await listed(member, id)).toMatchObject({ logo });
    // The server row is never written: that would end running cloud turns.
    expect(await row(id)).toEqual(before);
    expect(await store.setLogo(org, admin, id, { logo: null })).toEqual({ logo: null });
    expect(await listed(member, id)).toMatchObject({ logo: null });
    expect(await row(id)).toEqual(before);
  });

  it("refuses a member changing a shared server's logo", async () => {
    const id = await save(admin, "organization");
    await expect(store.setLogo(org, member, id, { logo })).rejects.toMatchObject({ status: 403 });
    expect(await listed(member, id)).toMatchObject({ logo: null });
  });

  it("lets a member change their own server's logo, which nobody else sees", async () => {
    const id = await save(member, "user");
    await store.setLogo(org, member, id, { logo });
    expect(await listed(member, id)).toMatchObject({ logo });
    expect(await listed(admin, id)).toBeUndefined();
    await expect(store.setLogo(org, admin, id, { logo: null })).rejects.toMatchObject({ status: 404 });
  });

  it("refuses an SVG, another image type, a large image or extra fields", async () => {
    const id = await save(admin, "organization");
    const svg = `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`;
    for (const body of [{ logo: svg }, { logo: logo.replace("image/png", "image/webp") }, { logo: png(512, 512) }, { logo: "https://example.test/a.png" },
      { logo, extra: true }, {}])
      await expect(store.setLogo(org, admin, id, body)).rejects.toMatchObject({ status: 422, code: "invalid_mcp_logo" });
    expect(await listed(admin, id)).toMatchObject({ logo: null });
  });

  it("answers an edit with the logo, which the edit keeps", async () => {
    const id = await save(admin, "organization");
    await store.setLogo(org, admin, id, { logo });
    const edited = await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: 1, config: { ...tools, command: "other" } });
    expect(edited).toMatchObject({ revision: 2, logo });
  });

  it("keeps the logo through Remove and Undo", async () => {
    const id = await save(admin, "organization");
    await store.setLogo(org, admin, id, { logo });
    await store.remove(org, admin, id, 1);
    expect((await pool.query("SELECT count(*)::int AS n FROM organization_mcp_logos")).rows[0].n).toBe(0);
    expect(await store.restore(org, admin, id)).toMatchObject({ logo });
    expect(await listed(member, id)).toMatchObject({ logo });
  });

  it("keeps a Reset when an earlier removal of the same id is purged or replaced", async () => {
    const id = await save(admin, "organization");
    await store.setLogo(org, admin, id, { logo });
    await store.remove(org, admin, id, 1);
    // Added again under the same id, without a logo; the earlier removal stays.
    await store.put(org, admin, id, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: tools });
    expect(await listed(member, id)).toMatchObject({ logo: null });
    // Its snapshot expires while the new server is live: no logo comes back.
    await pool.query("UPDATE organization_mcp_removed SET removed_at=clock_timestamp()-interval '31 days' WHERE id=$1", [id]);
    expect(await withSystemTx(pool, tx => purgeRemovedMcp(tx))).toBe(1);
    expect(await listed(member, id)).toMatchObject({ logo: null });

    // Removed again, the earlier removal is replaced: Undo brings back no logo.
    const other = { ...tools, name: "other" };
    const second = await save(admin, "organization", other);
    await store.setLogo(org, admin, second, { logo });
    await store.remove(org, admin, second, 1);
    await store.put(org, admin, second, { kind: "mcp", owner: "organization", repository: null, expectedRevision: null, config: other });
    await store.remove(org, admin, second, 1);
    expect(await store.restore(org, admin, second)).toMatchObject({ logo: null });
  });

  it("sets and resets through the route", async () => {
    const id = await save(admin, "organization");
    const put = await routes(admin)("PUT", `/${id}/mcp/logo`, { logo });
    expect(put.status).toBe(200);
    expect(await put.json()).toEqual({ logo });
    expect((await routes(member)("PUT", `/${id}/mcp/logo`, { logo: null })).status).toBe(403);
    expect((await routes(admin)("PUT", `/${id}/mcp/logo`, { logo: "data:image/png;base64,AAAA" })).status).toBe(422);
    expect(await (await routes(admin)("PUT", `/${id}/mcp/logo`, { logo: null })).json()).toEqual({ logo: null });
  });
});
