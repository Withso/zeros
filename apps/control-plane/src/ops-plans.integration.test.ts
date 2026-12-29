import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import type { Config } from "./config.js";
import { createServerPools } from "./server-pools.js";
import { configureOrganizationPlans } from "./db-context.js";
import { withSystemTx, withUserTx } from "./db.js";
import { createOpsPlanRoutes } from "./ops-plans.js";
import { createOpsRoutes, type OpsDeploymentChannel } from "./ops.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("organization plan operations", () => {
  let pool: pg.Pool, actor: AuthedUser, owner: AuthedUser;
  const org = randomUUID(), base = "/v1/ops/organizations";
  const planPath = `/${org}/plan`, preview = planPath + "/preview";
  const propose = (plan: string | null) => ({ plan, validUntil: null });
  const change = (plan: string | null, expectedRevision = 0) =>
    ({ ...propose(plan), reason: "Operator fixture", expectedRevision });
  const history = async () => (await pool.query("SELECT * FROM organization_plan_changes ORDER BY id")).rows;
  const person = async () => {
    const id = randomUUID();
    return ensureUser(pool, { provider: "workos", providerSubject: id, email: id + "@example.test", displayName: "Member" });
  };
  function request(path: string, body?: object, channel: OpsDeploymentChannel = "alpha", user = actor, db = pool, enabled = channel !== "production") {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.route("/", createOpsPlanRoutes(db, enabled));
    app.route("/", createOpsRoutes(db, channel, { organizationPlanOps: enabled }));
    app.onError((error, c) => {
      if (!(error instanceof HttpError)) throw error;
      return c.json({ error: { code: error.code, details: error.details } }, error.status);
    });
    return app.request(base + path, body === undefined ? {} : {
      method: path.endsWith("/plan") ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
  }

  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    configureOrganizationPlans(pool, true);
    actor = await person();
    actor.staffRole = "platform_owner";
    actor.authentication.authTime = Math.floor(Date.now() / 1000);
    actor.accountRevision = Number((await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1 RETURNING auth_revision", [actor.id])).rows[0].auth_revision);
    owner = await person();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by) VALUES($1,'shared','Shared',$2)", [org, owner.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, owner.id]);
  });

  const routes = [["/find", { id: org }], [preview, propose("pro")], [planPath, change("pro")], ["/internal", undefined]] as const;
  it.each(routes)("checks freshness, role, deployment and live account at %s", async (path, body) => {
    for (const role of [null, "support_admin", "developer", "platform_owner"] as const) {
      const user = { ...actor, staffRole: role };
      expect((await request(path, body, "production", user)).status).toBe(404);
      if (role !== "platform_owner")
        expect((await request(path, body, "alpha", user)).status).toBe(role === "developer" ? 403 : 404);
    }
    expect((await request(path, body, "alpha", { ...actor, authentication: { ...actor.authentication, authTime: 1 } })).status).toBe(401);
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [actor.id]);
    expect((await request(path, body)).status).toBe(403);
    expect(await history()).toEqual([]);
    expect((await pool.query("SELECT * FROM organization_plans")).rows).toEqual([]);
  });

  it("advertises the page only for eligible owners when operations are enabled", async () => {
    const session = async (channel: OpsDeploymentChannel, user: AuthedUser, enabled = false, ops = channel !== "production") => {
      const app = new Hono();
      app.use("*", async (c, next) => { c.set("user", user); await next(); });
      app.route("/", createOpsRoutes(pool, channel, { organizationPlans: enabled, organizationPlanOps: ops }));
      return (await app.request("/v1/ops/session")).json();
    };
    expect(await session("production", actor)).not.toHaveProperty("organizationPlans");
    expect(await session("production", actor, false, true)).toMatchObject({ organizationPlans: { enabled: false } });
    expect(await session("alpha", actor, true, false)).not.toHaveProperty("organizationPlans");
    expect(await session("alpha", { ...actor, staffRole: "developer" })).not.toHaveProperty("organizationPlans");
    expect(await session("development", actor)).toMatchObject({ organizationPlans: { enabled: false } });
    expect(await session("alpha", actor, true)).toMatchObject({
      organizationPlans: { enabled: true, ids: ["free", "lite", "pro", "max", "ultra", "internal"] },
    });
  });

  it("returns 404 on all four routes when disabled even outside production", async () => {
    for (const channel of ["alpha", "development"] as const) {
      for (const [path, body] of routes) expect((await request(path, body, channel, actor, pool, false)).status).toBe(404);
    }
    expect(await history()).toEqual([]);
  });

  it("keeps role, freshness, ownership, review and history checks in production when enabled", async () => {
    const production = (path: string, body?: object, user = actor) => request(path, body, "production", user, pool, true);
    for (const [path, body] of routes) {
      expect((await production(path, body, { ...actor, staffRole: "developer" })).status).toBe(403);
      expect((await production(path, body, { ...actor, authentication: { ...actor.authentication, authTime: 1 } })).status).toBe(401);
    }
    expect((await production("/find", { id: org })).status).toBe(200);
    expect((await production("/internal")).status).toBe(200);
    expect((await production(planPath, change("internal"))).status).toBe(409);
    expect(await history()).toEqual([]);
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [owner.id]);
    expect((await production(planPath, change("internal"))).status).toBe(200);
    const review = await (await production(preview, propose("free"))).json();
    expect(review.lossesDigest).toEqual(expect.any(String));
    expect((await production(planPath, change("free", 1))).status).toBe(409);
    expect((await production(planPath, { ...change("free", 1), lossesDigest: review.lossesDigest })).status).toBe(200);
    expect(await history()).toMatchObject([
      { actor_user_id: actor.id, next_plan: "internal", reason: "Operator fixture" },
      { actor_user_id: actor.id, next_plan: "free", reason: "Operator fixture" },
    ]);
  });

  it("finds only the exact live owner's organizations, including Personal", async () => {
    const find = async (email: string) => (await (await request("/find", { email }, "development")).json()).organizations;
    expect(await find(owner.email.toUpperCase())).toHaveLength(2);
    expect(await find(owner.email)).toContainEqual(expect.objectContaining({ id: org, name: "Shared", members: 1, revision: 0, plan: null }));
    expect(await find("absent@example.test")).toEqual([]);
    expect((await request("/find", { email: "example" })).status).toBe(422);
    // Losing a login does not delete the owning account.
    await pool.query("UPDATE users SET auth_status='identity_disabled' WHERE id=$1", [owner.id]);
    expect(await find(owner.email)).toHaveLength(2);
    await pool.query("UPDATE organizations SET deleted_at=now() WHERE id=$1", [org]);
    expect(await find(owner.email)).toHaveLength(1);
    await pool.query("UPDATE users SET deleted_at=now() WHERE id=$1", [owner.id]);
    expect(await find(owner.email)).toEqual([]);
  });

  const mark = "SELECT current_setting('app.organization_plan_ops',true) AS mark,pg_backend_pid() AS pid";
  const assign = "SELECT set_organization_plan($1,'pro',NULL,0,'Operator fixture')";

  it.each([null, "", "off", "1", "ON"])("requires the exact operator mark before taking locks (%s)", async value => {
    const single = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [actor.id]);
      await locker.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [org]);
      await expect(withSystemTx(single, async tx => {
        await tx.query("SET LOCAL lock_timeout='100ms'");
        await tx.query("SELECT set_config('app.user_id',$1,true)", [actor.id]);
        if (value !== null) await tx.query("SELECT set_config('app.organization_plan_ops',$1,true)", [value]);
        expect((await tx.query(mark)).rows[0].mark).toBe(value);
        await tx.query(assign, [org]);
      })).rejects.toMatchObject({ code: "42501" });
    } finally {
      await locker.query("ROLLBACK");
      locker.release();
      await single.end();
    }
    expect(await history()).toEqual([]);
  });

  it("leaves the mark unset on every production pool even with plans enabled", async () => {
    const config = { databaseUrl: process.env.TEST_DATABASE_URL, deploymentChannel: "production", organizationPlans: true } as Config;
    const server = createServerPools(config, "combined");
    const pools = [server.pool, server.cloud, server.advisoryLockPool(), server.leasePool(), server.listenerPool];
    try {
      for (const [path, body] of routes) expect((await request(path, body, "production", actor, server.pool)).status).toBe(404);
      await expect(withSystemTx(server.pool, async tx => {
        await tx.query("SELECT set_config('app.user_id',$1,true)", [actor.id]);
        await tx.query(assign, [org]);
      })).rejects.toMatchObject({ code: "42501" });
      expect(await history()).toEqual([]);
      for (const db of pools) {
        expect((await withSystemTx(db, tx => tx.query(mark))).rows[0].mark).toBeNull();
        expect((await withUserTx(db, actor.id, tx => tx.query(mark))).rows[0].mark).toBeNull();
      }
    } finally { await Promise.all(pools.map(db => db.end())); }
  });

  it("marks only PUT and clears the mark on the same pooled backend after commit", async () => {
    const single = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    try {
      const before = (await single.query(mark)).rows[0];
      expect(before.mark).toBeNull();
      for (const [path, body] of routes) {
        if (path !== planPath) expect((await request(path, body, "alpha", actor, single)).status).toBe(200);
      }
      expect((await single.query(mark)).rows[0]).toEqual(before);
      expect((await request(planPath, change("pro"), "alpha", actor, single)).status).toBe(200);
      const after = (await single.query(mark)).rows[0];
      expect(after.pid).toBe(before.pid);
      expect(after.mark).toBe("");
      await expect(withSystemTx(single, async tx => {
        await tx.query("SELECT set_config('app.user_id',$1,true)", [actor.id]);
        await tx.query(assign, [org]);
      })).rejects.toMatchObject({ code: "42501" });
    } finally { await single.end(); }
    expect(await history()).toHaveLength(1);
  });

  it("refuses direct application writes and checks system and actor independently", async () => {
    await expect(withSystemTx(pool, tx => tx.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'pro')", [org]))).rejects.toMatchObject({ code: "42501" });
    await expect(withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true)", [owner.id]);
      await tx.query("SET LOCAL app.organization_plan_ops='on'");
      await tx.query(assign, [org]);
    })).rejects.toMatchObject({ code: "42501" });
    await expect(withUserTx(pool, actor.id, async tx => {
      await tx.query("SET LOCAL app.organization_plan_ops='on'");
      await tx.query(assign, [org]);
    })).rejects.toMatchObject({ code: "42501" });
    await expect(withUserTx(pool, actor.id, tx => tx.query("SELECT organization_plan_revision($1)", [org]))).rejects.toMatchObject({ code: "42501" });
    expect(await history()).toEqual([]);
  });

  it("serializes two assignments and keeps the history revision through deletion and regrant", async () => {
    const second = await person();
    second.staffRole = "platform_owner";
    second.authentication.authTime = actor.authentication.authTime;
    second.accountRevision = Number((await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1 RETURNING auth_revision", [second.id])).rows[0].auth_revision);
    const responses = await Promise.all([request(planPath, change("pro")), request(planPath, change("max"), "alpha", second)]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await history()).toMatchObject([{ actor_user_id: responses[0].status === 200 ? actor.id : second.id, reason: "Operator fixture" }]);
    expect((await request(planPath, { ...change(null, 1), lossesDigest: (await (await request(preview, propose(null))).json()).lossesDigest })).status).toBe(200);
    expect((await (await request("/find", { id: org })).json()).organizations).toMatchObject([{ revision: 2, plan: null }]);
    expect((await request(planPath, change("lite"))).status).toBe(409);
    expect((await request(planPath, change("pro", 2))).status).toBe(200);
    expect((await pool.query("SELECT revision::int AS n FROM organization_plans WHERE org_id=$1", [org])).rows).toEqual([{ n: 3 }]);
    await expect(withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true)", [actor.id]);
      await tx.query("SET LOCAL app.organization_plan_ops='on'");
      await tx.query("SELECT set_organization_plan($1,'free',NULL,2,'Outdated request')", [org]);
    })).rejects.toMatchObject({ code: "P5001" });
    expect(await history()).toHaveLength(3);
  });

  async function addOwner() {
    const other = await person();
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, other.id]);
  }

  it("refuses Internal if a second active owner is not staff or no active owner remains", async () => {
    const refused = async () => {
      const response = await request(planPath, change("internal"));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "internal_unavailable" } });
    };
    await refused();
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [owner.id]);
    await addOwner();
    await refused();
    await pool.query("DELETE FROM organization_members WHERE org_id=$1", [org]);
    await refused();
    expect(await history()).toEqual([]);
  });

  it("flags a new non-staff owner or a staff departure without withdrawing Internal", async () => {
    const internal = async () => (await (await request("/internal")).json()).organizations;
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [owner.id]);
    expect((await request(planPath, change("internal"))).status).toBe(200);
    expect(await internal()).toMatchObject([{ id: org, issue: null }]);
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [owner.id]);
    expect(await internal()).toMatchObject([{ id: org, issue: "owner_not_staff" }]);
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [owner.id]);
    expect(await internal()).toMatchObject([{ id: org, issue: null }]);
    await addOwner();
    expect(await internal()).toMatchObject([{ id: org, issue: "owner_not_staff" }]);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1", [org]);
    expect(await internal()).toMatchObject([{ id: org, issue: "no_active_owner" }]);
    expect(await history()).toHaveLength(1);
  });

  it("requires the exact preview even if only the affected invitation changes", async () => {
    expect((await request(planPath, change("pro"))).status).toBe(200);
    const members = [];
    for (let n = 0; n < 5; n++) members.push((await person()).id);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) SELECT $1,id,'member' FROM unnest($2::uuid[]) id", [org, members]);
    const invite = `INSERT INTO invitations(org_id,email,role,token_hash,invited_by)
      VALUES($1,'pending@example.test','member',gen_random_bytes(32),$2)`;
    await pool.query(invite, [org, owner.id]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
      SELECT gen_random_uuid(),$1,$2,'Existing','example/repo',state,'main',state,'active'
      FROM unnest(ARRAY['running','stopped','deleting','deleted']) state`, [org, members[0]]);
    const review = async () => (await request(preview, propose("free"))).json();
    const first = await review();
    // Six Cloud actions each, plus the owner's invitation and remaining places.
    expect(first).toMatchObject({ revision: 1, losses: { members: 6, rights: 38, held: 5, workspaces: 2, invitations: 1 },
      lossesDigest: expect.stringMatching(/^[0-9a-f]{64}$/), expiryLosses: null });
    const submit = (lossesDigest?: string) => request(planPath, { ...change("free", 1), lossesDigest });
    expect((await submit()).status).toBe(409);
    const admission = await pool.connect();
    let stale: Response;
    try {
      await admission.query("BEGIN");
      const { rows: [{ pid }] } = await admission.query("SELECT pg_backend_pid() AS pid FROM organizations WHERE id=$1 FOR UPDATE", [org]);
      const pending = submit(first.lossesDigest);
      await expect.poll(async () => (await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid],
      )).rowCount, { timeout: 5000 }).toBeGreaterThan(0);
      // Only a fresh statement after acquiring the lock can see the replacement.
      await admission.query("DELETE FROM invitations WHERE org_id=$1", [org]);
      await admission.query(invite, [org, owner.id]);
      await admission.query("COMMIT");
      stale = await pending;
    } finally { await admission.query("ROLLBACK"); admission.release(); }
    expect(stale.status).toBe(409);
    const updated = await review();
    expect(updated.losses).toEqual(first.losses);
    expect(updated.lossesDigest).not.toBe(first.lossesDigest);
    expect(await stale.json()).toMatchObject({ error: { code: "plan_change_loses_rights", details: updated } });
    expect(await history()).toHaveLength(1);
    expect((await submit(updated.lossesDigest)).status).toBe(200);
    expect(await history()).toMatchObject([{ next_plan: "pro" }, { previous_plan: "pro", next_plan: "free" }]);
    expect((await review()).losses.invitations).toBe(0);
  });

  it("previews the real baseline while disabled and treats expiry as information only", async () => {
    const validUntil = new Date(Date.now() + 86_400_000).toISOString();
    configureOrganizationPlans(pool, false);
    const grant = { ...change("pro"), validUntil };
    const expiring = await (await request(preview, { ...propose("pro"), validUntil })).json();
    expect(expiring).toMatchObject({ lossesDigest: null, expiryLosses: { members: 1, rights: 4 } });
    expect((await request(planPath, grant)).status).toBe(200);
    const remove = async () => (await request(preview, propose(null))).json();
    expect((await remove()).lossesDigest).toBeNull();
    configureOrganizationPlans(pool, true);
    expect((await remove()).losses).toEqual(expiring.expiryLosses);
    expect((await request(planPath, change(null, 1))).status).toBe(409);
    expect((await request(planPath, { ...change("pro", 1), validUntil: "2020-01-01T00:00:00Z" })).status).toBe(422);
  });

  it("previews without waiting for admission to release the organization row", async () => {
    const locker = await pool.connect();
    try {
      await locker.query("BEGIN");
      await locker.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [org]);
      expect((await request(preview, propose("pro"))).status).toBe(200);
      expect(await history()).toEqual([]);
    } finally { await locker.query("ROLLBACK"); locker.release(); }
  });
});
