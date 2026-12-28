import { randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { DatabaseCloudAgentCredentialService } from "./agent-credentials/agent-credentials.js";
import { CloudAgentHandoverReads } from "./cloud/agent-handover-reads.js";
import { authorizeCloudBotOwner } from "./cloud/bots.js";
import { CloudV2PromptSignals } from "./cloud/prompt-signals.js";
import { CloudV2Store } from "./cloud/store.js";
import { configureCloudPersonal, configureRemoteAccessOpen } from "./db-context.js";
import { withSystemTx } from "./db.js";
import { memberOnHoldSql, organizationSeats } from "./organization-seats.js";
import { PLAN_IDS } from "./plans.js";
import { PLAN_RIGHTS_SQL, compareRights, planThatKeeps, rightsByPlan, rightsToday, type PlanRightsLine } from "./plan-rights.js";
import { createRoutes } from "./routes.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { grantTestPro } from "./test-pro.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("organization plan comparison", () => {
  let pool: pg.Pool, store: CloudV2Store, handovers: CloudAgentHandoverReads, logins: DatabaseCloudAgentCredentialService;
  let report: pg.Pool;
  const users = new Map<string, AuthedUser>();

  beforeAll(() => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
    report = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1,
      options: "-c default_transaction_read_only=on", statement_timeout: 5_000 });
    configureRemoteAccessOpen(pool, true);
    store = new CloudV2Store(pool);
    handovers = new CloudAgentHandoverReads({ pool, api: store.api, observer: new CloudV2PromptSignals(), projects: false });
    logins = new DatabaseCloudAgentCredentialService(pool, { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } });
  });
  afterAll(async () => { await report.end(); await pool.end(); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    users.clear();
  });

  type Grant = "free" | "pro" | "ended" | "tomorrow" | "staff";
  async function person(grant: Grant) {
    const subject = randomUUID();
    const user = await ensureUser(pool, { provider: "workos", providerSubject: subject, email: `${subject}@example.test`, displayName: "Member" });
    if (grant === "staff") {
      user.accountRevision = Number((await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1 RETURNING auth_revision", [user.id])).rows[0].auth_revision);
    } else if (grant !== "free") {
      await grantTestPro(pool, user.id);
      if (grant !== "pro") await pool.query(`UPDATE account_entitlements SET valid_from=now()-interval '2 days',
        valid_until=now()+$2::int*interval '1 day' WHERE user_id=$1`, [user.id, grant === "ended" ? -1 : 1]);
    }
    users.set(user.id, user);
    return user.id;
  }

  async function shared(grants: Grant[], cloud = true) {
    const org = randomUUID(), members = [];
    for (const grant of grants) members.push(await person(grant));
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,cloud_workspaces_allowed) VALUES($1,$2,'Shared',$3,$4)",
      [org, `shared-${org}`, members[0], cloud]);
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,id,CASE n WHEN 1 THEN 'owner' WHEN 2 THEN 'admin' ELSE 'member' END::organization_role,
        now()-interval '1 day'+n*interval '1 minute' FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id,n)`, [org, members]);
    return org;
  }

  async function allowed(action: Promise<unknown>) {
    try { await action; return true; }
    catch (error) {
      if (error instanceof HttpError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  async function invite(user: AuthedUser, org: string) {
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", user); await next(); });
    app.route("/", createRoutes(pool, undefined, { inviteLinkBase: "https://example.test/invite" }));
    app.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ code: error.code }, error.status);
      throw error;
    });
    const email = `${randomUUID()}@example.test`;
    const result = await app.request(`/v1/organizations/${org}/invitations`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }),
    });
    if (result.status === 201) {
      await pool.query("DELETE FROM invitations WHERE org_id=$1 AND email=$2", [org, email]);
      return true;
    }
    expect(["forbidden", "organization_member_limit", "personal_organization_invitations_unavailable"]).toContain((await result.json()).code);
    return false;
  }

  async function checkGates(line: PlanRightsLine) {
    const { orgId, userId } = line, user = users.get(userId)!;
    const { seats, usage, gates } = await withSystemTx(pool, async tx => ({
      ...await organizationSeats(tx, orgId),
      gates: (await tx.query(`SELECT account_pro_active($2) AS pro, ${memberOnHoldSql("id", "$2")} AS held,
        cloud_organization_enabled(o) AS cloud FROM organizations o WHERE id=$1`, [orgId, userId])).rows[0],
    }));
    expect(seats.get(userId)).toBe(line.seat);
    expect(gates).toEqual({ held: line.seat === "hold", pro: line.pro, cloud: line.cloud });

    // A workspace created before a lapse or hold still exists when creation is refused.
    const id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Existing','example/repo',$4,'main','stopped')`, [id, orgId, userId, `work-${id}`]);
    const places = await handovers.places(user, orgId);
    expect(rightsToday(line)).toEqual({
      openWorkspace: await allowed(store.get(id, userId)),
      writeWorkspace: await allowed(store.rename(id, userId, "Changed")),
      createWorkspace: await allowed(store.createWorkspace({ id: randomUUID(), organizationId: orgId, creatorUserId: userId,
        name: "New", repository: "example/repo", branch: `new-${id}`, baseBranch: "main", computerBuildId: null })),
      cloudBots: await allowed(withSystemTx(pool, tx => authorizeCloudBotOwner(tx, orgId, userId, true))),
      connectAgentLogin: await allowed(logins.put({ ownerUserId: userId, organizationId: orgId, credentialId: randomUUID(),
        operationId: randomUUID(), expectedRevision: 0, displayName: "Fixture", material: { kind: "cursor-api-key", apiKey: "synthetic-fixture" } })),
      handover: places.some(place => place.id === orgId),
      invite: await invite(user, orgId),
      remainingInvites: line.personal || line.role === "member" ? 0 :
        Math.max(0, usage.memberLimit - usage.members - usage.pendingInvitations),
    });
  }

  async function read(personalCloud: boolean) {
    configureCloudPersonal(pool, personalCloud);
    return (await report.query<PlanRightsLine>(PLAN_RIGHTS_SQL, [personalCloud])).rows;
  }

  it.each([true, false])("matches the real gates for Personal Cloud with the switch %s", async enabled => {
    for (const grant of ["free", "pro", "ended", "tomorrow", "staff"] as const) await person(grant);
    const lines = await read(enabled);
    expect(lines).toHaveLength(5);
    expect(lines.filter(line => line.pro)).toHaveLength(3);
    expect(lines.filter(line => line.givenPro)).toHaveLength(2);
    expect(lines.filter(line => line.staffPro)).toHaveLength(1);
    for (const line of lines) {
      expect(line).toMatchObject({ personal: true, ownPersonal: true, cloud: enabled && line.pro, plan: null });
      await checkGates(line);
      expect(planThatKeeps([line])).toBe(line.pro ? "pro" : "free");
    }
  });

  it.each([1, 2, 3, 4, 11])("matches the gates for %i members and reports the smallest sufficient plan", async count => {
    const org = await shared(Array.from({ length: count }, (_, i) => i < (count === 11 ? 5 : 1) ? "pro" : "free"));
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines).toHaveLength(count);
    expect(lines.filter(line => line.seat === "hold")).toHaveLength(count === 11 ? 1 : 0);
    for (const line of lines) {
      expect(line.members).toBe(count);
      await checkGates(line);
    }
    expect(planThatKeeps(lines)).toBe("pro");
    if (count === 4) {
      const { losses, gains } = compareRights(lines, () => "lite");
      expect(losses).toContainEqual({ orgId: org, userId: lines[3]!.userId, right: "openWorkspace" });
      expect(gains).toContainEqual({ orgId: org, userId: lines[1]!.userId, right: "createWorkspace" });
    }
  });

  it("never counts available places for members who cannot invite", async () => {
    const org = await shared(["free", "free", "free"]);
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines.map(line => rightsByPlan(line, "pro").remainingInvites)).toEqual([null, null, 0]);
    expect(compareRights(lines, () => "pro").gains.filter(change => change.right === "remainingInvites"))
      .toEqual(lines.slice(0, 2).map(line => ({ orgId: org, userId: line.userId, right: "remainingInvites", before: 7, after: null })));
  });

  it("keeps login eligibility distinct from a held member's workspace rights", async () => {
    const org = await shared(Array<Grant>(11).fill("pro"));
    const held = (await read(true)).find(line => line.orgId === org && line.seat === "hold")!;
    expect(held).toMatchObject({ pro: true, position: 11 });
    await checkGates(held);
    expect(rightsToday(held)).toMatchObject({ openWorkspace: false, connectAgentLogin: true });
  });

  it("preserves existing shared work after the last Pro ends", async () => {
    const org = await shared(["ended", "free"]);
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(rightsToday(line)).toMatchObject({ openWorkspace: true, createWorkspace: false, cloudBots: true });
      await checkGates(line);
    }
    expect(compareRights(lines, line => line.plan)).toEqual({ losses: [], gains: [] });
    expect(compareRights(lines, () => "free").losses).toContainEqual({ orgId: org, userId: lines[0]!.userId, right: "openWorkspace" });
  });

  it("counts only open invitations, ranks the owner first and reads the assigned plan", async () => {
    const org = await shared(["pro", "free"], false);
    const owner = [...users.keys()][0]!;
    await pool.query("UPDATE organization_members SET created_at=now() WHERE org_id=$1 AND user_id=$2", [org, owner]);
    await pool.query(`INSERT INTO invitations(org_id,email,role,token_hash,invited_by,expires_at)
      SELECT $1,n||'@example.test','member',gen_random_bytes(32),$2,now()+n*interval '1 day' FROM generate_series(-1,1) n`, [org, owner]);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.user_id',$1,true),set_config('app.organization_plan_reason','Plan comparison',true)", [owner]);
      await client.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'lite')", [org]);
      await client.query("COMMIT");
    } finally { client.release(true); }
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines[0]).toMatchObject({ userId: owner, pendingInvitations: 1, plan: "lite", cloud: false });
    expect(rightsToday(lines[0]!)).toMatchObject({ remainingInvites: 7, invite: true });
    expect(rightsByPlan(lines[0]!, "lite")).toMatchObject({ remainingInvites: 0, invite: false });
    for (const line of lines) await checkGates(line);
  });

  it("does not recommend a plan for a partial or mixed report", async () => {
    const org = await shared(["pro", "free"]);
    const all = await read(true), lines = all.filter(line => line.orgId === org);
    expect(planThatKeeps([])).toBeNull();
    expect(planThatKeeps(lines.slice(0, 1))).toBeNull();
    expect(planThatKeeps([lines[0]!, all.find(line => line.personal)!])).toBeNull();
    expect(planThatKeeps([lines[0]!, lines[0]!])).toBeNull();
  });

  it("reserves the final shared seat for a pending invitation", async () => {
    const org = await shared(["pro", "free"]);
    const owner = [...users.keys()][0]!;
    await pool.query(`INSERT INTO invitations(org_id,email,role,token_hash,invited_by)
      SELECT $1,n||'@example.test','member',gen_random_bytes(32),$2 FROM generate_series(1,8) n`, [org, owner]);
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines[0]!.pendingInvitations).toBe(8);
    for (const line of lines) {
      expect(rightsToday(line).invite).toBe(false);
      await checkGates(line);
    }
  });

  it("uses the creator's Pro for Personal Cloud and keeps Bots private to the creator", async () => {
    await person("pro");
    const org = (await read(true))[0]!.orgId;
    const other = await person("free");
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, other]);
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines[1]).toMatchObject({ cloud: true, personal: true, ownPersonal: false, pro: false });
    for (const line of lines) await checkGates(line);
  });

  it.each(PLAN_IDS)("compares a current Pro member with %s", async plan => {
    const org = await shared(["pro"]);
    const lines = (await read(true)).filter(line => line.orgId === org);
    expect(lines).toHaveLength(1);
    const { losses, gains } = compareRights(lines, () => plan);
    const owner = lines[0]!;
    expect(planThatKeeps(lines)).toBe("pro");
    expect(rightsToday(owner).remainingInvites).toBe(9);
    if (plan === "free") {
      expect(losses.map(loss => loss.right)).toContain("createWorkspace");
    } else if (plan === "lite") {
      expect(rightsByPlan(owner, plan).invite).toBe(true);
      expect(losses).toEqual([{ orgId: org, userId: owner.userId, right: "remainingInvites", before: 9, after: 2 }]);
    } else {
      expect(losses).toEqual([]);
      expect(gains).toEqual([{ orgId: org, userId: owner.userId, right: "remainingInvites", before: 9, after: null }]);
    }
  });
});
