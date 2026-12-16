import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HttpError } from "../authz.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { repositoryIconRoutes } from "./repository-icons.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("organization repository icons", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await resetMigratedTestDatabase(pool);
  });
  afterAll(async () => { await pool.end(); });

  it("lets owners and admins set one icon every member reads, and clear it", async () => {
    const owner = randomUUID(), admin = randomUUID(), member = randomUUID(), outsider = randomUUID(), org = randomUUID(), other = randomUUID();
    for (const id of [owner, admin, member, outsider])
      await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Fixture')", [id, `${id}@example.test`]);
    for (const id of [org, other])
      await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Fixture',$3,false,true)", [id, id, owner]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member'),($5,$6,'owner')",
      [org, owner, admin, member, other, outsider]);
    let user = owner;
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", { id: user } as never); await next(); });
    app.onError((error, c) => error instanceof HttpError ? c.json({ error: error.code }, error.status) : c.json({ error: "internal" }, 500));
    app.route("/", repositoryIconRoutes(pool, async () => ({ repositoryId: "31", assertReadable: async () => {}, assertCurrent: async () => {} })));
    const list = `/v1/cloud-v2/organizations/${org}/repository-icons`;
    const put = (icon: unknown, repository = "fixtures/repo") => app.request(`${list}?repository=${repository}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ icon }) });

    expect(await (await app.request(list)).json()).toEqual({ icons: [], canEdit: true });
    expect((await put({ kind: "lucide", value: "rocket" })).status).toBe(200);
    user = admin;
    expect((await put({ kind: "emoji", value: "🚀" }, "Fixtures/Repo")).status).toBe(200);
    user = member;
    expect(await (await app.request(list)).json()).toEqual({
      icons: [{ repository: "Fixtures/Repo", icon: { kind: "emoji", value: "🚀" } }], canEdit: false });
    expect((await put({ kind: "lucide", value: "rocket" })).status).toBe(403);
    user = outsider;
    expect((await app.request(list)).status).toBe(404);
    expect((await put({ kind: "lucide", value: "rocket" })).status).toBe(404);

    user = owner;
    expect((await put({ kind: "lucide", value: "Not a glyph" })).status).toBe(422);
    expect((await put({ kind: "upload", dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" })).status).toBe(422);
    expect((await put({ kind: "upload", dataUrl: `data:image/png;base64,${"A".repeat(64_000)}` })).status).toBe(422);
    expect((await put({ kind: "upload", dataUrl: "data:image/png;base64,iVBORw0KGgo=" })).status).toBe(200);
    expect((await put({ kind: "lucide", value: "rocket" }, "not-a-repository")).status).toBe(422);
    expect((await put(null)).status).toBe(200);
    expect(await (await app.request(list)).json()).toEqual({ icons: [], canEdit: true });
    expect((await pool.query("SELECT count(*)::int AS n FROM cloud_repository_icons")).rows[0].n).toBe(0);
  });
});
