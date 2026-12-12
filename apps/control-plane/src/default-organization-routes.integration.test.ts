import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { ensureUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { grantTestPro } from "./test-pro.js";
import { createRoutes } from "./routes.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

type Summary = {
  id: string;
  slug: string;
  name: string;
  role: string;
  isPersonal: boolean;
  isDefault: boolean;
  invitations: { available: boolean; reason?: string };
  workspaceCapabilities: { local: boolean; cloud: boolean };
};

// B12 part 2: a default (Personal) organization is a normal organization for
// its owner, except that invitations wait for team plans (D58 A).
d("default organization routes", () => {
  let pool: pg.Pool;
  let actor: AuthedUser;
  let app: Hono;

  const signup = (name: string, sub = randomUUID(), displayName: string | null = name) =>
    ensureUser(pool, {
      provider: "workos",
      providerSubject: sub,
      email: `${name.toLowerCase()}-${sub}@example.com`,
      displayName,
    });

  const request = async (
    as: AuthedUser,
    path: string,
    init?: { method?: string; body?: Record<string, unknown> },
  ) => {
    actor = as;
    const response = await app.request(path, {
      method: init?.method ?? "GET",
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };

  const me = async (as: AuthedUser) =>
    (await request(as, "/v1/me")).body as { organizations: Summary[]; teams: Summary[] };

  const defaultOrganization = async (as: AuthedUser) =>
    (await me(as)).organizations.find((org) => org.isDefault)!;

  const outbox = async (organizationId: string) =>
    Number((await pool.query<{ n: string }>(
      "SELECT count(*) AS n FROM workos_command_outbox WHERE organization_id = $1",
      [organizationId],
    )).rows[0]!.n);

  const join = (organizationId: string, user: AuthedUser, role: string) =>
    pool.query(
      `INSERT INTO organization_members (org_id, user_id, role) VALUES ($1, $2, $3)`,
      [organizationId, user.id, role],
    );

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await resetMigratedTestDatabase(pool);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("user", actor);
      await next();
    });
    // WorkOS on: a default organization has no WorkOS link, so none of these
    // routes may enqueue provider commands for it.
    app.route("/", createRoutes(pool, undefined, { workosEnabled: true }));
    app.onError((error, c) => {
      if (error instanceof HttpError) {
        return c.json({ error: { code: error.code, message: error.message } }, error.status);
      }
      throw error;
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("shows the default organization first as a normal organization, keeping isPersonal", async () => {
    const owner = await signup("Ada");
    await grantTestPro(pool, owner.id);
    const created = await request(owner, "/v1/organizations", { method: "POST", body: { name: "Engines" } });
    expect(created.status).toBe(201);
    expect(created.body.organization).toMatchObject({
      isPersonal: false,
      isDefault: false,
      invitations: { available: true },
    });

    const body = await me(owner);
    expect(body.teams).toEqual(body.organizations);
    expect(body.organizations).toHaveLength(2);
    expect(body.organizations[0]).toMatchObject({
      name: "Ada",
      role: "owner",
      // Released desktops read isPersonal and keep this organization device-local.
      isPersonal: true,
      isDefault: true,
      invitations: { available: false, reason: "personal_organization_invitations_unavailable" },
      workspaceCapabilities: { local: true, cloud: false },
    });
    expect(body.organizations[1]).toMatchObject({
      name: "Engines",
      isPersonal: false,
      isDefault: false,
      invitations: { available: true },
      workspaceCapabilities: { local: false, cloud: true },
    });

    // Someone else's default organization (a retained one, S18) is never the
    // member's own default and never comes before it.
    const other = await signup("Grace");
    const foreign = await defaultOrganization(other);
    await join(foreign.id, owner, "member");
    const both = await me(owner);
    expect(both.organizations.map((org) => [org.name, org.isPersonal, org.isDefault])).toEqual([
      ["Ada", true, true],
      ["Grace", true, false],
      ["Engines", false, false],
    ]);
    const single = await request(owner, `/v1/organizations/${foreign.id}`);
    expect(single.body.organization).toMatchObject({ isPersonal: true, isDefault: false });
  });

  it("lets its owner rename it without a WorkOS command, and keeps its ID", async () => {
    const owner = await signup("Lin");
    const personal = await defaultOrganization(owner);
    const renamed = await request(owner, `/v1/organizations/${personal.id}`, {
      method: "PATCH",
      body: { name: "Lin's Lab" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.body.organization).toMatchObject({
      id: personal.id,
      slug: personal.slug,
      name: "Lin's Lab",
      isPersonal: true,
      isDefault: true,
    });
    const legacy = await request(owner, `/v1/teams/${personal.id}`, {
      method: "PATCH",
      body: { name: "Lin's Studio" },
    });
    expect(legacy.status).toBe(200);
    expect(legacy.body.team).toMatchObject({ name: "Lin's Studio" });
    expect((await defaultOrganization(owner)).name).toBe("Lin's Studio");
    expect((await pool.query(
      `SELECT action FROM audit_log WHERE org_id = $1 AND action = 'organization.renamed'`,
      [personal.id],
    )).rowCount).toBe(2);
    expect(await outbox(personal.id)).toBe(0);

    const slug = await request(owner, `/v1/organizations/${personal.id}`, {
      method: "PATCH",
      body: { slug: "lin" },
    });
    expect(slug.status).toBe(422);
    expect(slug.body).toMatchObject({ error: { code: "organization_id_immutable" } });
  });

  it("keeps a name its owner chose at the next sign-in, even Personal", async () => {
    const sub = randomUUID();
    const owner = await signup("Pat", sub);
    const personal = await defaultOrganization(owner);
    expect(personal.name).toBe("Pat");
    const renamed = await request(owner, `/v1/organizations/${personal.id}`, {
      method: "PATCH",
      body: { name: "Personal" },
    });
    expect(renamed.status).toBe(200);
    await signup("Pat", sub);
    expect((await defaultOrganization(owner)).name).toBe("Personal");

    // The fallback label of an organization never renamed still takes a name the provider sends later.
    const later = randomUUID();
    const fallback = await signup("Quinn", later, null);
    expect((await defaultOrganization(fallback)).name).toBe("Personal");
    await signup("Quinn", later);
    expect((await defaultOrganization(fallback)).name).toBe("Quinn");
  });

  it("lets its owner edit and read its organization settings", async () => {
    const owner = await signup("Mae");
    const personal = await defaultOrganization(owner);
    const path = `/v1/organizations/${personal.id}/settings`;
    const doc = { env: { APP_VALUE: "fixture-value" }, theme: "dark" };
    expect((await request(owner, path, { method: "PUT", body: { doc } })).status).toBe(200);
    const read = await request(owner, path);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ scope: "*", doc });
    expect(read.body).not.toHaveProperty("localOnly");
    expect(read.body.updated_at).toEqual(expect.any(String));

    const reserved = await request(owner, path, {
      method: "PUT",
      body: { doc: { env: { OPENCODE_CONFIG_DIR: "fixture-path" } } },
    });
    expect(reserved.status).toBe(422);
    expect((await request(owner, path)).body).toMatchObject({ doc });
  });

  it("keeps renaming and settings with the owners of a default organization", async () => {
    const owner = await signup("Kay");
    const admin = await signup("Ida");
    const personal = await defaultOrganization(owner);
    await join(personal.id, admin, "admin");
    for (const [path, method, body] of [
      [`/v1/organizations/${personal.id}`, "PATCH", { name: "Taken over" }],
      [`/v1/organizations/${personal.id}/settings`, "PUT", { doc: { theme: "light" } }],
    ] as const) {
      const response = await request(admin, path, { method, body });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(response.body).toMatchObject({ error: { code: "forbidden" } });
    }
    expect((await defaultOrganization(owner)).name).toBe("Kay");
    // A member can still read it, like any organization's.
    expect((await request(admin, `/v1/organizations/${personal.id}/settings`)).status).toBe(200);
  });

  it("lists its members, which today is only its owner", async () => {
    const owner = await signup("Noor");
    const personal = await defaultOrganization(owner);
    const listed = await request(owner, `/v1/organizations/${personal.id}/members`);
    expect(listed.status).toBe(200);
    expect(listed.body.members).toEqual([
      expect.objectContaining({ id: owner.id, email: owner.email, role: "owner", directory_managed: false }),
    ]);
    expect(listed.body.seats).toMatchObject({ members: 1, pendingInvitations: 0 });
    const legacy = await request(owner, `/v1/teams/${personal.id}/members`);
    expect(legacy.body.members).toEqual(listed.body.members);
    const invitations = await request(owner, `/v1/organizations/${personal.id}/invitations`);
    expect(invitations).toEqual({ status: 200, body: { invitations: [] } });
  });

  it("refuses invitations with the code a later UI shows as coming with team plans", async () => {
    const owner = await signup("Ola");
    const personal = await defaultOrganization(owner);
    for (const route of ["organizations", "teams"]) {
      const response = await request(owner, `/v1/${route}/${personal.id}/invitations`, {
        method: "POST",
        body: { email: `friend-${randomUUID()}@example.com`, role: "member" },
      });
      expect(response.status, route).toBe(409);
      expect(response.body).toMatchObject({
        error: { code: "personal_organization_invitations_unavailable" },
      });
    }
    expect((await pool.query(`SELECT 1 FROM invitations WHERE org_id = $1`, [personal.id])).rowCount).toBe(0);
    expect(await outbox(personal.id)).toBe(0);
  });

  it("protects its last owner from demotion and removal", async () => {
    const owner = await signup("Uma");
    const personal = await defaultOrganization(owner);
    for (const [method, body] of [
      ["PATCH", { role: "admin" }],
      ["PATCH", { role: "member" }],
      ["DELETE", undefined],
    ] as const) {
      const response = await request(owner, `/v1/organizations/${personal.id}/members/${owner.id}`, {
        method,
        body,
      });
      expect(response.status, method).toBe(409);
      expect(response.body).toMatchObject({ error: { code: "last_owner" } });
    }
    const missing = await request(owner, `/v1/organizations/${personal.id}/members/${randomUUID()}`, {
      method: "PATCH",
      body: { role: "admin" },
    });
    expect(missing.status).toBe(404);
    expect((await pool.query(
      `SELECT role FROM organization_members WHERE org_id = $1`,
      [personal.id],
    )).rows).toEqual([{ role: "owner" }]);
  });

  it("changes and removes other members like any organization, keeping its own account as owner", async () => {
    const owner = await signup("Vera");
    const second = await signup("Wren");
    const third = await signup("Xia");
    const personal = await defaultOrganization(owner);
    await join(personal.id, second, "member");
    await join(personal.id, third, "member");
    const member = (user: AuthedUser) => `/v1/organizations/${personal.id}/members/${user.id}`;

    // A member can't manage roles; the owner can, including making a second owner.
    expect((await request(second, member(third), { method: "PATCH", body: { role: "admin" } })).status).toBe(403);
    expect((await request(owner, member(second), { method: "PATCH", body: { role: "owner" } })).status).toBe(200);

    // With another owner, the account whose default organization it is still
    // can't be demoted or removed: sign-in would restore it as owner.
    for (const [as, method, body] of [
      [second, "PATCH", { role: "admin" }],
      [owner, "PATCH", { role: "member" }],
      [second, "DELETE", undefined],
      [owner, "DELETE", undefined],
    ] as const) {
      const response = await request(as, member(owner), { method, body });
      expect(response.status, `${as.displayName} ${method}`).toBe(409);
      expect(response.body).toMatchObject({ error: { code: "default_organization_owner" } });
    }

    // The other owner can be demoted, members removed, and a member can leave.
    expect((await request(owner, member(second), { method: "PATCH", body: { role: "admin" } })).status).toBe(200);
    expect((await request(second, member(third), { method: "DELETE" })).status).toBe(200);
    expect((await request(second, member(second), { method: "DELETE" })).status).toBe(200);
    expect((await pool.query(
      `SELECT user_id, role FROM organization_members WHERE org_id = $1`,
      [personal.id],
    )).rows).toEqual([{ user_id: owner.id, role: "owner" }]);
    expect((await pool.query(
      `SELECT action FROM audit_log WHERE org_id = $1 AND action LIKE 'member.%' ORDER BY id`,
      [personal.id],
    )).rows.map((row: { action: string }) => row.action)).toEqual([
      "member.role_changed",
      "member.role_changed",
      "member.removed",
      "member.left",
    ]);
    expect(await outbox(personal.id)).toBe(0);
  });
  it("refuses a second owner demoting or removing the account whose default organization it is", async () => {
    const owner = await signup("Abe");
    const second = await signup("Bea");
    const personal = await defaultOrganization(owner);
    await join(personal.id, second, "owner");
    const path = `/v1/organizations/${personal.id}/members/${owner.id}`;
    for (const [method, body] of [
      ["PATCH", { role: "admin" }],
      ["PATCH", { role: "member" }],
      ["DELETE", undefined],
    ] as const) {
      const response = await request(second, path, { method, body });
      expect(response.status, method).toBe(409);
      expect(response.body).toMatchObject({ error: { code: "default_organization_owner" } });
    }
    expect((await pool.query(
      `SELECT user_id, role FROM organization_members WHERE org_id = $1 ORDER BY role, user_id`,
      [personal.id],
    )).rows).toEqual(expect.arrayContaining([
      { user_id: owner.id, role: "owner" },
      { user_id: second.id, role: "owner" },
    ]));
  });

  it("lets an admin of a default organization change roles and remove members, as in any organization", async () => {
    const owner = await signup("Cy");
    const admin = await signup("Dee");
    const member = await signup("Eli");
    const personal = await defaultOrganization(owner);
    await join(personal.id, admin, "admin");
    await join(personal.id, member, "member");
    const path = (user: AuthedUser) => `/v1/organizations/${personal.id}/members/${user.id}`;

    expect((await request(admin, path(member), { method: "PATCH", body: { role: "admin" } })).status).toBe(200);
    expect((await request(admin, path(member), { method: "PATCH", body: { role: "member" } })).status).toBe(200);
    // Owners stay with owners.
    expect((await request(admin, path(owner), { method: "PATCH", body: { role: "member" } })).status).toBe(403);
    expect((await request(admin, path(owner), { method: "DELETE" })).status).toBe(403);
    expect((await request(admin, path(member), { method: "DELETE" })).status).toBe(200);
    expect((await pool.query(
      `SELECT user_id, role FROM organization_members WHERE org_id = $1 ORDER BY role`,
      [personal.id],
    )).rows).toEqual([{ user_id: owner.id, role: "owner" }, { user_id: admin.id, role: "admin" }]);
    expect(await outbox(personal.id)).toBe(0);
  });

  it("cancels an invitation of a default organization like any organization's", async () => {
    const owner = await signup("Fay");
    const member = await signup("Gus");
    const personal = await defaultOrganization(owner);
    await join(personal.id, member, "member");
    // Invitations can't be created for a default organization today; one saved earlier still cancels.
    const invitation = (await pool.query<{ id: string }>(
      `INSERT INTO invitations (org_id, email, token_hash, invited_by)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [personal.id, `friend-${randomUUID()}@example.com`, Buffer.from(randomUUID().replaceAll("-", ""), "hex"), owner.id],
    )).rows[0]!.id;
    const path = `/v1/organizations/${personal.id}/invitations/${invitation}`;
    expect((await request(member, path, { method: "DELETE" })).status).toBe(403);
    expect((await request(owner, `/v1/organizations/${personal.id}/invitations`)).body.invitations).toEqual([
      expect.objectContaining({ id: invitation }),
    ]);
    expect(await request(owner, path, { method: "DELETE" })).toEqual({ status: 200, body: { ok: true } });
    expect((await request(owner, `/v1/organizations/${personal.id}/invitations`)).body.invitations).toEqual([]);
    expect((await request(owner, path, { method: "DELETE" })).status).toBe(404);
    expect((await pool.query(
      `SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'invitation.revoked'`,
      [personal.id],
    )).rowCount).toBe(1);
  });
});
