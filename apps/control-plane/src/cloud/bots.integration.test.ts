import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx, withUserTx } from "../db.js";
import { configureCloudPersonal } from "../db-context.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { grantTestPro } from "../test-pro.js";
import { CloudBots, type CloudBotCreate } from "./bots.js";
import { CloudProjects, type CloudProject } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const avatar = { version: 1, type: "cog", color: "#4ea8f2", shading: "plastic", glowColor: "#9fe8ff" } as const;
const hidden = { status: 404, code: "not_found" };

database("private Cloud Bot identity", () => {
  let pool: pg.Pool, projects: CloudProjects, bots: CloudBots, project: CloudProject, input: CloudBotCreate;
  const org = randomUUID(), elsewhere = randomUUID(), owner = randomUUID(), admin = randomUUID(), member = randomUUID();
  const key = randomUUID();
  const create = () => bots.create(org, member, key, input, project);

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
    projects = new CloudProjects(pool);
    bots = new CloudBots(pool);
  });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    for (const id of [owner, admin, member]) {
      await pool.query("INSERT INTO users (id,email,display_name,staff_role) VALUES ($1,$2,'U','developer')", [id, id + "@example.test"]);
    }
    await grantTestPro(pool, owner, admin, member);
    for (const id of [org, elsewhere]) {
      await pool.query(`INSERT INTO organizations (id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
        VALUES ($1,$2,'Org',$3,false,true)`, [id, "org-" + id, owner]);
      await pool.query(`INSERT INTO organization_members (org_id,user_id,role)
        VALUES ($1,$2,'owner'),($1,$3,'admin'),($1,$4,'member')`, [id, owner, admin, member]);
    }
    await new CloudRepositoryLevels(pool).connect(org, owner, { installationId: 701, accountLogin: "example", level: "organization" });
    project = await projects.create(org, owner, { level: "organization", name: "Ledger", repositories: [
      { repository: "example/web", repositoryId: "151", defaultBranch: "main", setup: "echo setup" },
      { repository: "example/api", repositoryId: "152", fetchSubmodules: true },
    ] });
    input = { name: "Scout", instructions: "Check the tests", avatar, projectId: project.id,
      agent: "claude", model: "claude-opus-5-5[1m]", effort: "high", fast: true };
  });

  it("stores an empty identity independently of project access and never rebinds a receipt", async () => {
    const { projectId: _id, ...settings } = input;
    const first = await bots.create(org, member, key, settings);
    expect(first).toMatchObject({ projectId: null, repositories: [], ownerUserId: member });
    expect(await bots.create(org, member, key, settings)).toEqual(first);
    await expect(create()).rejects.toMatchObject({ code: "idempotency_conflict" });
    await expect(bots.get(org, admin, first.id)).rejects.toMatchObject(hidden);
    expect((await pool.query("SELECT 1 FROM cloud_v2_workspaces")).rowCount).toBe(0);
  });

  it("converges concurrent creates, retains the approved scope and never starts compute", async () => {
    const [first, replay] = await Promise.all([create(), create()]);
    expect(first).toEqual(replay);
    expect(first).toMatchObject({ ...input, organizationId: org, ownerUserId: member, revision: 1 });
    expect(first.repositories).toEqual([
      { repository: "example/web", repositoryId: "151", defaultBranch: "main", fetchSubmodules: false },
      { repository: "example/api", repositoryId: "152", defaultBranch: null, fetchSubmodules: true },
    ]);
    const reopened = new CloudBots(pool);
    expect(await reopened.get(org, member, first.id)).toEqual(first);
    expect(await reopened.list(org, member)).toEqual([{
      id: first.id, name: input.name, avatar, revision: 1, updatedAt: first.updatedAt, lifecycle: "active", activity: "idle", hasRun: false, failureReason: null,
    }]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_workspaces")).rowCount).toBe(0);
    await expect(bots.create(org, member, key, { ...input, fast: false }, project))
      .rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
  });

  it("allows only one intent when different creates race on one key", async () => {
    const results = await Promise.allSettled([create(), bots.create(org, member, key, { ...input, name: "Other" }, project)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")?.reason).toMatchObject({ code: "idempotency_conflict" });
    expect(await bots.list(org, member)).toHaveLength(1);
  });

  it("orders profile edits by revision and never restores the old profile on create replay", async () => {
    const first = await create();
    const patch = { expectedRevision: 1, name: "Beacon", instructions: null, avatar: { ...avatar, type: "card" as const } };
    const next = await bots.update(org, member, first.id, patch);
    expect(next).toEqual({ ...first, revision: 2, name: "Beacon", instructions: null, avatar: patch.avatar, updatedAt: expect.any(String) });
    expect(await create()).toEqual(next);
    const results = await Promise.allSettled(["A", "B"].map(name => bots.update(org, member, first.id, { expectedRevision: 2, name })));
    expect(results.find(result => result.status === "rejected")?.reason).toMatchObject({ status: 409, code: "bot_revision_conflict" });
    expect(await bots.get(org, member, first.id)).toMatchObject({ revision: 3, avatar: patch.avatar, instructions: null });
  });

  it("isolates keys and IDs even for admins, wrong organizations and stale revisions", async () => {
    const mine = await create();
    for (const [organizationId, userId] of [[org, admin], [org, owner], [elsewhere, member]] as const) {
      expect(await bots.list(organizationId, userId)).toEqual([]);
      await expect(bots.get(organizationId, userId, mine.id)).rejects.toMatchObject(hidden);
      await expect(bots.update(organizationId, userId, mine.id, { expectedRevision: 2, name: "Other" })).rejects.toMatchObject(hidden);
      expect(await withUserTx(pool, userId, async tx => (await tx.query("SELECT id FROM cloud_v2_bots")).rows)).toEqual([]);
    }
    const theirs = await bots.create(org, admin, key, { ...input, name: "Other" }, project);
    expect(theirs.id).not.toBe(mine.id);
    expect((await bots.list(org, member)).map(bot => bot.id)).toEqual([mine.id]);
    await expect(bots.create(elsewhere, member, key, input, project)).rejects.toMatchObject(hidden);
  });

  it("permits only the saved choice of the unedited queue head during dispatch", async () => {
    const mine = await create();
    const choice = { agent: "cursor", model: "default", effort: null, fast: false };
    const first = randomUUID(), second = randomUUID();
    for (const id of [first, second]) {
      await pool.query(`INSERT INTO cloud_v2_bot_queue(bot_id,id,request_id,request_hash,message,choice)
        VALUES ($1,$2,$2::uuid::text,repeat('a',64),'Later',$3)`, [mine.id, id, choice]);
    }
    const select = (id: string, model = choice.model) => withSystemTx(pool, async tx => {
      await tx.query(`SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),
        set_config('app.bot_model_change',$3,true),set_config('app.bot_queue_head',$4,true)`, [member, org, mine.id + ":1", id]);
      return (await tx.query(`UPDATE cloud_v2_bots SET agent='cursor',model=$2,effort=NULL,fast=false,
        revision=revision+1,updated_at=now() WHERE id=$1`, [mine.id, model])).rowCount;
    });
    const denied = { code: "42501" };
    await expect(select(second)).rejects.toMatchObject(denied);
    await expect(select(first, "other")).rejects.toMatchObject(denied);
    await pool.query("UPDATE cloud_v2_bot_queue SET editing=true WHERE id=$1", [second]);
    await expect(select(first)).rejects.toMatchObject(denied);
    await pool.query("UPDATE cloud_v2_bot_queue SET editing=false WHERE id=$1", [second]);
    expect(await select(first)).toBe(1);
  });

  it("only lets the idle owner change the selected model at the expected revision and preserves the create receipt", async () => {
    const mine = await create();
    const change = (user: string, revision: number, extra = "") => withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),set_config('app.bot_model_change',$3,true)",
        [user, org, mine.id + ":" + revision]);
      return (await tx.query(`UPDATE cloud_v2_bots SET agent='cursor',model='default',effort=NULL,fast=false,
        revision=revision+1,updated_at=now()${extra} WHERE id=$1 RETURNING id`, [mine.id])).rowCount;
    });
    const denied = { code: "42501" };
    expect(await change(admin, 1)).toBe(0);
    await expect(change(member, 2)).rejects.toMatchObject(denied);
    await expect(change(member, 1, ",request_id='changed'")).rejects.toMatchObject(denied);
    await expect(change(member, 1, ",name='Changed'")).rejects.toMatchObject(denied);
    await pool.query(`INSERT INTO cloud_v2_bot_queue(bot_id,id,request_id,request_hash,message)
      VALUES ($1,gen_random_uuid(),'later',repeat('a',64),'Later')`, [mine.id]);
    await expect(change(member, 1)).rejects.toMatchObject(denied);
    await pool.query("UPDATE cloud_v2_bot_queue SET message=NULL WHERE bot_id=$1", [mine.id]);
    expect(await change(member, 1)).toBe(1);
    await expect(change(member, 1)).rejects.toMatchObject(denied);
    expect(await create()).toMatchObject({ id: mine.id, agent: "cursor", model: "default", effort: null, fast: false, revision: 2 });
    await expect(bots.create(org, member, key, { ...input, model: "other" }, project)).rejects.toMatchObject({ code: "idempotency_conflict" });
  });

  it("requires a scoped actor even for a system read and protects the original approval from later writes", async () => {
    const mine = await create();
    const asActor = (user: string, organization: string, query: string) => withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true)", [user, organization]);
      return (await tx.query(query)).rows;
    });
    const read = "SELECT id FROM cloud_v2_bots";
    expect(await withSystemTx(pool, async tx => (await tx.query(read)).rows)).toEqual([]);
    expect(await asActor(member, org, read)).toEqual([{ id: mine.id }]);
    expect(await asActor(admin, org, read)).toEqual([]);
    expect(await asActor(member, elsewhere, read)).toEqual([]);
    await expect(asActor(member, org, "UPDATE cloud_v2_bots SET repositories='[{}]'")).rejects.toMatchObject({ code: "42501" });
    expect(await asActor(member, org, "DELETE FROM cloud_v2_bots RETURNING id")).toEqual([]);
  });

  it("rejects another member's personal project and changed or missing approvals", async () => {
    const personal = await projects.create(org, member, { level: "personal", name: "Mine",
      repositories: [{ repository: "example/notes", repositoryId: "153" }] });
    const personalInput = { ...input, projectId: personal.id };
    await expect(bots.create(org, admin, key, personalInput, personal)).rejects.toMatchObject(hidden);
    const created = await bots.create(org, member, key, personalInput, personal);
    expect(created.projectId).toBe(personal.id);
    await projects.remove(org, member, personal.id);
    await expect(bots.create(org, member, randomUUID(), personalInput, personal)).rejects.toMatchObject(hidden);
    expect((await bots.get(org, member, created.id)).projectId).toBe(personal.id);
  });

  it("rejects a changed checkout even with the same project ID and timestamp", async () => {
    const first = await create();
    const changed = await projects.update(org, owner, project.id, { repositories: [
      { repository: "example/web", repositoryId: "151", defaultBranch: "other" },
    ] });
    const stale = { ...project, updatedAt: changed.project.updatedAt };
    await expect(bots.create(org, member, randomUUID(), input, stale)).rejects.toMatchObject({ code: "project_changed" });
    await expect(bots.create(org, member, key, input, changed.project)).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await bots.get(org, member, first.id)).repositories).toEqual(first.repositories);
  });

  it("requires the Personal Cloud switch even for a Pro owner", async () => {
    const personal = randomUUID();
    await pool.query(`INSERT INTO organizations (id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
      VALUES ($1,$2,'Personal',$3,true,false)`, [personal, "personal-" + personal, member]);
    await pool.query("INSERT INTO organization_members (org_id,user_id,role) VALUES ($1,$2,'owner')", [personal, member]);
    configureCloudPersonal(pool, true);
    try {
      await new CloudRepositoryLevels(pool).connect(personal, member, { installationId: 801, accountLogin: "example", level: "organization" });
      const scoped = await projects.create(personal, member, { level: "organization", name: "Web",
        repositories: [{ repository: "example/web", repositoryId: "151" }] });
      await expect(bots.create(personal, member, key, { ...input, projectId: scoped.id }, scoped))
        .rejects.toMatchObject({ status: 422, code: "invalid_request" });
      expect(await bots.list(personal, member)).toEqual([]);
      await expect(bots.list(personal, admin)).rejects.toMatchObject(hidden);
      configureCloudPersonal(pool, false);
      await expect(bots.list(personal, member)).rejects.toMatchObject(hidden);
    } finally {
      configureCloudPersonal(pool, false);
    }
  });

  it.each(["account", "organization"])("cascades a hard %s deletion to the Bot, turns and queue", async target => {
    const { projectId: _id, ...settings } = input;
    const { id } = await bots.create(elsewhere, member, key, settings);
    await pool.query(`INSERT INTO cloud_v2_bot_turns (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message)
      VALUES ($1,1,'first',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),1,'Question')`, [id]);
    await pool.query(`INSERT INTO cloud_v2_bot_queue (bot_id,id,request_id,request_hash,message)
      VALUES ($1,gen_random_uuid(),'second',repeat('a',64),'Waiting')`, [id]);
    if (target === "account") await pool.query("DELETE FROM users WHERE id=$1", [member]);
    else await pool.query("DELETE FROM organizations WHERE id=$1", [elsewhere]);
    expect((await pool.query(`SELECT id FROM cloud_v2_bots WHERE id=$1 UNION ALL
      SELECT id FROM cloud_v2_bot_turns WHERE bot_id=$1 UNION ALL SELECT id FROM cloud_v2_bot_queue WHERE bot_id=$1`, [id])).rowCount).toBe(0);
  });

  it("refuses invalid writes before reserving a request or changing a revision", async () => {
    for (const requestId of ["", "x".repeat(129)]) {
      await expect(bots.create(org, member, requestId, input, project)).rejects.toMatchObject({ status: 422 });
    }
    await expect(bots.create(org, member, key, { ...input, name: " " }, project)).rejects.toMatchObject({ status: 422 });
    expect(await bots.list(org, member)).toEqual([]);
    const first = await create();
    await expect(bots.update(org, member, first.id, { expectedRevision: 1, instructions: "bad\0text" })).rejects.toMatchObject({ status: 422 });
    expect(await bots.get(org, member, first.id)).toEqual(first);
  });

  it("denies access after the organization loses Cloud", async () => {
    const first = await create();
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [org]);
    await expect(bots.list(org, member)).rejects.toMatchObject(hidden);
    await expect(bots.get(org, member, first.id)).rejects.toMatchObject(hidden);
    await expect(create()).rejects.toMatchObject(hidden);
  });

  it("does not admit a project removed while Create waits for the project lock", async () => {
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      const pid = (await blocker.query("SELECT pg_backend_pid() AS id")).rows[0].id;
      await blocker.query("DELETE FROM cloud_projects WHERE id=$1", [project.id]);
      const denied = expect(create()).rejects.toMatchObject(hidden);
      await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [pid])).rowCount)
        .toBeGreaterThan(0);
      await blocker.query("COMMIT");
      await denied;
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    expect(await bots.list(org, member)).toEqual([]);
  });

  it("sees membership removal committed while an edit is waiting, including on replay", async () => {
    const first = await create();
    const blocker = await pool.connect();
    try {
      await blocker.query("BEGIN");
      const pid = (await blocker.query("SELECT pg_backend_pid() AS id")).rows[0].id;
      await blocker.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, member]);
      const denied = expect(bots.update(org, member, first.id, { expectedRevision: 1, name: "Rejected" })).rejects.toMatchObject(hidden);
      await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [pid])).rowCount)
        .toBeGreaterThan(0);
      await blocker.query("COMMIT");
      await denied;
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
    }
    await expect(create()).rejects.toMatchObject(hidden);
    await expect(bots.get(org, member, first.id)).rejects.toMatchObject(hidden);
    await expect(bots.list(org, member)).rejects.toMatchObject(hidden);
  });
});
