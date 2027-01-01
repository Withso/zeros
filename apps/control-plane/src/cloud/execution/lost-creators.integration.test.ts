import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { configureCloudTeamOwnership } from "../../db-context.js";
import { withSystemTx } from "../../db.js";
import { memberOnHoldSql } from "../../organization-seats.js";
import { PLAN_IDS, type PlanId } from "../../plans.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { withPlanOperator } from "../../test-organization-plan.js";
import { grantTestPro } from "../../test-pro.js";
import { CloudExecutionContexts } from "./store.js";

// The condition the reads had while they checked each workspace on its own: every answer stays the same.
const PER_WORKSPACE = `FROM cloud_v2_workspaces w WHERE w.execution_mode='active'
  AND w.creator_user_id IS NOT NULL AND w.state<>'deleted' AND NOT EXISTS(
    SELECT 1 FROM organization_members m JOIN users u ON u.id=m.user_id
    WHERE m.org_id=w.org_id AND m.user_id=w.creator_user_id AND u.auth_status='active' AND u.deleted_at IS NULL
      AND NOT ${memberOnHoldSql("m.org_id", "m.user_id")})`;

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("workspaces whose Creator lost access", () => {
  let pool: pg.Pool;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 });
    configureCloudTeamOwnership(pool, true);
  });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });
  afterAll(() => pool.end());

  const maintenance = () => new CloudExecutionContexts(pool, {} as never).maintenance;
  const answers = async () => ({ due: await maintenance().due(), now: await maintenance().nextDelayMs() === 0 });
  const perWorkspace = () => withSystemTx(pool, async tx => ({
    due: (await tx.query<{ id: string }>(`SELECT w.id ${PER_WORKSPACE} ORDER BY w.id LIMIT 128`)).rows.map(row => row.id),
    now: (await tx.query<{ found: boolean }>(`SELECT EXISTS(SELECT 1 ${PER_WORKSPACE}) AS found`)).rows[0]!.found,
  }));

  async function people(count: number): Promise<string[]> {
    return (await pool.query<{ id: string }>(
      "INSERT INTO users(email) SELECT gen_random_uuid()||'@example.test' FROM generate_series(1,$1) RETURNING id", [count])).rows.map(row => row.id);
  }
  /** Members join in the given order, the owner first. */
  async function organization(members: string[], personal = false): Promise<string> {
    const id = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Test',$3,$4,$5)",
      [id, `test-${id}`, members[0], personal, !personal]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,person,CASE WHEN position=1 THEN 'owner' ELSE 'member' END::organization_role,now()-interval '30 days'+position*interval '1 day'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS listed(person,position)`, [id, members]);
    return id;
  }
  const givePlan = (org: string, plan: PlanId, from = "-2 days", until: string | null = null) => withPlanOperator(pool, actor, tx => tx.query(
    "INSERT INTO organization_plans(org_id,plan,valid_from,valid_until) VALUES($1,$2,now()+$3::interval,now()+$4::interval)", [org, plan, from, until]));
  async function workspaces(org: string, creator: string, count = 2, mode = "active", state = "stopped"): Promise<string[]> {
    return (await pool.query<{ id: string }>(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state,execution_mode)
      SELECT id,$1,$2,'Test','org/project','topic-'||id,'main',$4,$5 FROM (SELECT gen_random_uuid() id FROM generate_series(1,$3)) made RETURNING id`,
      [org, creator, count, state, mode])).rows.map(row => row.id).sort();
  }
  /** No trigger runs, as when access ends by the clock: nothing has cleared the Creator yet. */
  async function silently(text: string, values: unknown[] = []) {
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN; SET LOCAL session_replication_role=replica");
      await tx.query(text, values);
      await tx.query("COMMIT");
    } finally { await tx.query("ROLLBACK"); tx.release(); }
  }
  let actor: string;
  beforeEach(async () => { actor = (await people(1))[0]!; });

  type Case = { name: string; ids: string[]; lost: string[] };
  async function everyCase(): Promise<Case[]> {
    const cases: Case[] = [];
    const add = (name: string, ids: string[], lost: string[] | boolean) =>
      cases.push({ name, ids, lost: Array.isArray(lost) ? lost : lost ? ids : [] });
    // Seven members without Pro. Without a plan the sixth and seventh wait, a plan holds everybody after its member limit.
    const seats: [string, PlanId | null, string, string | null, number][] = [
      ["no plan", null, "", null, 5], ["ended plan", "pro", "-2 days", "-1 day", 5], ["later plan", "pro", "1 day", null, 5],
      ["Free", "free", "-2 days", null, 1], ["Lite", "lite", "-2 days", null, 3], ["Pro", "pro", "-2 days", null, 7],
      ["Max", "max", "-2 days", null, 7], ["Ultra", "ultra", "-2 days", null, 7], ["Internal", "internal", "-2 days", null, 7]];
    expect(new Set(seats.map(([, plan]) => plan).filter(Boolean))).toEqual(new Set(PLAN_IDS));
    for (const [name, plan, from, until, admitted] of seats) {
      const members = await people(7), org = await organization(members);
      if (plan) await givePlan(org, plan, from, until);
      for (const position of [1, 2, 4, 7]) add(`${name}, member ${position}`, await workspaces(org, members[position - 1]!), position > admitted);
    }
    const paying = await people(7), mixed = await organization(paying);
    await grantTestPro(pool, paying[6]!);
    add("no plan, member 7 with Pro", await workspaces(mixed, paying[6]!), false);
    for (const pro of [true, false]) {
      const [owner] = await people(1);
      if (pro) await grantTestPro(pool, owner!);
      add(`Personal ${pro ? "with" : "without"} Pro`, await workspaces(await organization([owner!], true), owner!), false);
    }
    const [owner, left, suspended, deleted, both, kept] = await people(6);
    const one = await organization([owner!, left!, suspended!, deleted!, both!, kept!]), two = await organization([owner!, both!]);
    await givePlan(one, "pro"); await givePlan(two, "pro");
    add("left", await workspaces(one, left!), true);
    add("disabled account", await workspaces(one, suspended!), true);
    add("deleted account", await workspaces(one, deleted!), true);
    const first = await workspaces(one, both!), second = await workspaces(two, both!);
    add("left one of two organizations", [...first, ...second], first);
    add("deleted workspace", await workspaces(one, left!, 2, "active", "deleted"), false);
    add("legacy workspace", await workspaces(one, left!, 2, "legacy"), false);
    add("prepared workspace", await workspaces(one, left!, 2, "prepared"), false);
    const nobody = await workspaces(one, kept!);
    add("no Creator", nobody, false);
    await silently("DELETE FROM organization_members WHERE org_id=$1 AND user_id=ANY($2::uuid[])", [one, [left, both]]);
    await silently("UPDATE users SET auth_status='suspended' WHERE id=$1", [suspended]);
    await silently("UPDATE users SET deleted_at=now() WHERE id=$1", [deleted]);
    await silently(`UPDATE cloud_v2_workspaces SET creator_user_id=NULL,creator_absent_reason='left',creator_absent_at=now() WHERE id=ANY($1::uuid[])`, [nobody]);
    await pool.query("ANALYZE");
    return cases;
  }

  it("finds the same workspaces as a check of each one, for every plan and every way to lose access", async () => {
    const cases = await everyCase();
    const all = cases.flatMap(item => item.lost).sort();
    expect(all.length).toBeGreaterThan(20);
    expect(await perWorkspace()).toEqual({ due: all, now: true });
    expect(await answers()).toEqual({ due: all, now: true });

    // One case at a time, because the delay only tells whether there is any.
    const modes = (await pool.query<{ id: string; execution_mode: string }>("SELECT id,execution_mode FROM cloud_v2_workspaces")).rows;
    const active = new Set(modes.filter(row => row.execution_mode === "active").map(row => row.id));
    for (const { name, ids, lost } of cases) {
      await silently("UPDATE cloud_v2_workspaces SET execution_mode=CASE WHEN id=ANY($1::uuid[]) THEN 'active' ELSE 'prepared' END WHERE id=ANY($2::uuid[]) AND creator_user_id IS NOT NULL",
        [ids, [...active]]);
      const expected = { due: [...lost].sort(), now: lost.length > 0 };
      expect([name, await perWorkspace()]).toEqual([name, expected]);
      expect([name, await answers()]).toEqual([name, expected]);
    }
  });

  it("returns the same first 128 workspaces in the same order", async () => {
    const [owner, one, two] = await people(3), org = await organization([owner!, one!, two!]);
    await workspaces(org, owner!, 20);
    const lost = [...await workspaces(org, one!, 90), ...await workspaces(org, two!, 90)].sort();
    await silently("DELETE FROM organization_members WHERE org_id=$1 AND user_id<>$2", [org, owner]);
    const expected = { due: lost.slice(0, 128), now: true };
    expect(await perWorkspace()).toEqual(expected);
    expect(await answers()).toEqual(expected);
  });

  it("still finds a Creator when the Hold check has no answer", async () => {
    const [owner, unknown] = await people(2), org = await organization([owner!, unknown!]);
    await workspaces(org, owner!);
    const ids = await workspaces(org, unknown!);
    expect(await answers()).toEqual({ due: [], now: false });
    const signature = "organization_member_on_hold(uuid,uuid,integer,integer)";
    const original = (await pool.query<{ text: string }>("SELECT pg_get_functiondef($1::regprocedure) AS text", [signature])).rows[0]!.text;
    try {
      await pool.query(`CREATE OR REPLACE FUNCTION organization_member_on_hold(target_org_id uuid, target_user_id uuid, member_limit integer, free_limit integer)
        RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT CASE WHEN target_user_id='${unknown}' THEN NULL ELSE false END $$`);
      const expected = { due: ids, now: true };
      expect(await perWorkspace()).toEqual(expected);
      expect(await answers()).toEqual(expected);
    } finally { await pool.query(original); }
  });

  // Each statement's own count: what the server has already added to the totals before and after it. The pool has one connection.
  const lookups = async (read: () => Promise<unknown>) => {
    const total = async () => {
      await pool.query("SELECT pg_stat_force_next_flush()");
      return Number((await pool.query("SELECT seq_scan+idx_scan AS count FROM pg_stat_user_tables WHERE relname='organization_plans'")).rows[0].count);
    };
    const before = await total(); await read(); return await total() - before;
  };

  it("looks a plan up per Creator and organization, not per workspace", async () => {
    // 40 organizations with five members each. Three owners have workspaces.
    const creators: [string, string][] = [];
    for (let index = 0; index < 40; index++) {
      const members = await people(5), org = await organization(members);
      await givePlan(org, index % 2 ? "pro" : "lite");
      if (index < 3) creators.push([org, members[0]!]);
    }
    const counts: number[][] = [];
    for (const more of [1, 20, 200]) {
      for (const [org, creator] of creators) await workspaces(org, creator, more);
      await pool.query("ANALYZE");
      counts.push([await lookups(async () => expect(await maintenance().due()).toEqual([])),
        await lookups(async () => expect(await maintenance().nextDelayMs()).toBeNull())]);
    }
    // Two of the three organizations have Lite, whose member limit reads the plan twice.
    expect(counts).toEqual([[5, 5], [5, 5], [5, 5]]);
  });

  it("stops at the first lost Creator when it only asks whether there is one", async () => {
    for (let index = 0; index < 20; index++) {
      const members = await people(4), org = await organization(members);
      await givePlan(org, "lite");
      await workspaces(org, members[3]!);
    }
    await pool.query("ANALYZE");
    expect(await lookups(async () => expect(await maintenance().due()).toHaveLength(40))).toBe(40);
    expect(await lookups(async () => expect(await maintenance().nextDelayMs()).toBe(0))).toBe(2);
  });
});
