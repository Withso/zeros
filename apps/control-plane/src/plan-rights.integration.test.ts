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
import { CloudApiCredentials } from "./cloud/api/credentials.js";
import { CloudV2Store } from "./cloud/store.js";
import { configureOrganizationPlans, configureCloudPersonal, configureRemoteAccessOpen } from "./db-context.js";
import { withSystemTx } from "./db.js";
import { assertJoinCapacity, memberOnHoldSql, organizationSeats } from "./organization-seats.js";
import { withPlanOperator } from "./test-organization-plan.js";
import { ORGANIZATION_PLANS, PLAN_IDS, type PlanId } from "./plans.js";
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
    const members = [];
    for (const grant of grants) members.push(await person(grant));
    return group(members, cloud);
  }

  async function group(members: string[], cloud = true) {
    const org = randomUUID();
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

  async function checkGates(line: PlanRightsLine, plan?: PlanId) {
    const { orgId, userId } = line, user = users.get(userId)!;
    const { seats, usage, gates } = await withSystemTx(pool, async tx => ({
      ...await organizationSeats(tx, orgId),
      gates: (await tx.query(`SELECT account_pro_active($2) AS pro, ${memberOnHoldSql("id", "$2")} AS held,
        cloud_organization_enabled(o) AS cloud FROM organizations o WHERE id=$1`, [orgId, userId])).rows[0],
    }));
    const limits = plan && ORGANIZATION_PLANS[plan];
    const seat = !limits ? line.seat : line.position > (limits.members ?? Infinity) ? "hold" : plan === "free" ? "free" : "pro";
    const cloud = limits ? limits.cloudMinutesPerMonth !== 0 && (line.personal ? line.personalCloud : line.cloud) : line.cloud;
    expect(seats.get(userId)).toBe(seat);
    expect(gates).toEqual({ held: seat === "hold", pro: line.pro, cloud });

    // A workspace created before a lapse or hold still exists when creation is refused.
    const id = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Existing','example/repo',$4,'main','stopped')`, [id, orgId, userId, `work-${id}`]);
    const places = await handovers.places(user, orgId);
    expect(plan ? rightsByPlan(line, plan) : rightsToday(line)).toEqual({
      openWorkspace: await allowed(store.get(id, userId)),
      writeWorkspace: await allowed(store.rename(id, userId, "Changed")),
      createWorkspace: await allowed(store.createWorkspace({ id: randomUUID(), organizationId: orgId, creatorUserId: userId,
        name: "New", repository: "example/repo", branch: `new-${id}`, baseBranch: "main", computerBuildId: null })),
      // Compare the plan's right alone. The staff rule is tested separately.
      cloudBots: await allowed(withSystemTx(pool, tx => authorizeCloudBotOwner(tx, orgId, userId, true, "active", true))),
      connectAgentLogin: await allowed(logins.put({ ownerUserId: userId, organizationId: orgId, credentialId: randomUUID(),
        operationId: randomUUID(), expectedRevision: 0, displayName: "Fixture", material: { kind: "cursor-api-key", apiKey: "synthetic-fixture" } })),
      handover: places.some(place => place.id === orgId),
      invite: await invite(user, orgId),
      remainingInvites: line.personal || line.role === "member" ? 0 :
        usage.unlimitedMembers ? null : Math.max(0, usage.memberLimit - usage.members - usage.pendingInvitations),
    });
  }

  async function read(personalCloud: boolean) {
    configureCloudPersonal(pool, personalCloud);
    return (await report.query<PlanRightsLine>(PLAN_RIGHTS_SQL, [personalCloud])).rows;
  }

  async function give(org: string, plan: PlanId) {
    await withPlanOperator(pool, users.keys().next().value!, client =>
      client.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,$2)", [org, plan]));
  }

  async function comparisonCases() {
    // Share people across organizations, including the same account in enabled and stopped Cloud.
    const free = await person("free"), pro = await person("pro"), ended = await person("ended");
    await person("tomorrow");
    await person("staff");
    const personal = await read(false);
    const paid = [pro], unpaid = [free];
    while (paid.length < 5) paid.push(await person("pro"));
    while (unpaid.length < 6) unpaid.push(await person("free"));
    for (const count of [1, 2, 3, 4]) await group([pro, ...unpaid.slice(0, count - 1)]);
    await group([...paid, ...unpaid]);
    await group([ended, free]);
    const org = await group([free, pro, ...unpaid.slice(1, 3)]);
    const stopped = await group([pro], false);
    await pool.query("UPDATE organization_members SET created_at=now() WHERE org_id=$1 AND role='owner'", [org]);
    return { org, stopped, personal, lines: await read(true) };
  }

  it.each(PLAN_IDS)("matches the real gates with %s, including the shared emergency stop", async plan => {
    const { org, stopped, personal, lines } = await comparisonCases();
    for (const id of new Set(lines.map(line => line.orgId))) await give(id, plan);
    configureOrganizationPlans(pool, true);
    try {
      for (const line of lines) await checkGates(line, plan);
      const disabled = lines.find(line => line.orgId === stopped)!;
      expect(rightsByPlan(disabled, plan).createWorkspace).toBe(false);
      const { usage } = await withSystemTx(pool, tx => organizationSeats(tx, org));
      expect(usage).toMatchObject({ freeMembers: 0, freeMemberLimit: 0, members: 4,
        memberLimit: ORGANIZATION_PLANS[plan].members ?? 10 });
      expect(usage.unlimitedMembers === true).toBe(ORGANIZATION_PLANS[plan].members === null);
      configureCloudPersonal(pool, false);
      for (const line of personal) await checkGates(line, plan);
    } finally { configureOrganizationPlans(pool, false); }
  }, 60_000);

  it("keeps account gates with no row and rolls back to them with rows and the switch off", async () => {
    const { personal, lines } = await comparisonCases();
    const checkAccountGates = async () => {
      configureCloudPersonal(pool, true);
      for (const line of lines) await checkGates(line);
      configureCloudPersonal(pool, false);
      for (const line of personal) await checkGates(line);
    };
    configureOrganizationPlans(pool, true);
    try { await checkAccountGates(); }
    finally { configureOrganizationPlans(pool, false); }
    for (const id of new Set(lines.map(line => line.orgId))) await give(id, "free");
    await checkAccountGates();
  }, 60_000);

  it("keeps one more numeric place for old apps on unlimited plans and removes the free-seat cap", async () => {
    const org = await shared(Array<Grant>(11).fill("free"));
    await pool.query(`INSERT INTO invitations(org_id,email,role,token_hash,invited_by)
      SELECT $1,'guest@example.test','member',gen_random_bytes(32),user_id FROM organization_members WHERE org_id=$1 AND role='owner'`, [org]);
    await give(org, "pro");
    const guest = await person("free");
    configureOrganizationPlans(pool, true);
    try {
      const { usage } = await withSystemTx(pool, tx => organizationSeats(tx, org));
      expect(usage).toEqual({ members: 11, pendingInvitations: 1, unlimitedMembers: true, memberLimit: 13,
        freeMemberLimit: 0, freeMembers: 0, heldMembers: 0 });
      await withSystemTx(pool, tx => assertJoinCapacity(tx, org, guest));
      const lines = (await read(true)).filter(line => line.orgId === org);
      for (const line of lines) await checkGates(line, "pro");
    } finally { configureOrganizationPlans(pool, false); }
  });

  it("requires both a Bot plan and a staff role for the same person", async () => {
    const user = await person("free");
    const paid = await group([user]), free = await group([user]);
    await give(paid, "lite");
    await give(free, "free");
    const canUseBots = (org: string) => allowed(withSystemTx(pool, tx => authorizeCloudBotOwner(tx, org, user, true)));
    configureOrganizationPlans(pool, true);
    try {
      expect(await canUseBots(paid)).toBe(false);
      await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [user]);
      expect(await canUseBots(paid)).toBe(true);
      expect(await canUseBots(free)).toBe(false);
    } finally { configureOrganizationPlans(pool, false); }
  });

  it("applies the shared stop and the plan when issuing a Cloud API key", async () => {
    const credentials = new CloudApiCredentials(pool);
    configureOrganizationPlans(pool, true);
    try {
      for (const [plan, enabled, expected] of [["free", true, false], ["pro", false, false], ["lite", true, true]] as const) {
        const org = await shared(["free"], enabled);
        const owner = (await read(true)).find(l => l.orgId === org)!;
        await give(org, plan);
        const issue = credentials.create(org, owner.userId, "Fixture");
        if (expected) await expect(issue).resolves.toHaveProperty("apiKey");
        else await expect(issue).rejects.toMatchObject({ code: "cloud_workspaces_not_enabled" });
      }
    } finally { configureOrganizationPlans(pool, false); await credentials.close(); }
  });

  it("allows an unscoped sign-in through a paid membership without extending that to a different organization", async () => {
    const org = await shared(["free"]);
    const line = (await read(true)).find(line => line.orgId === org)!;
    const put = (organizationId?: string) => allowed(logins.put({ organizationId, ownerUserId: line.userId, credentialId: randomUUID(),
      operationId: randomUUID(), expectedRevision: 0, displayName: "Fixture", material: { kind: "cursor-api-key", apiKey: "synthetic-fixture" } }));
    await give(org, "lite");
    expect(await put()).toBe(false);
    configureOrganizationPlans(pool, true);
    try {
      expect(await put()).toBe(true);
      expect(await put(org)).toBe(true);
      expect(await put((await read(true)).find(l => l.personal)!.orgId)).toBe(false);
    } finally { configureOrganizationPlans(pool, false); }
  });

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
    await give(org, "lite");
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
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", users.get(other)!); await next(); });
    app.route("/", createRoutes(pool));
    const me = await (await app.request("/v1/me")).json();
    expect(me.organizations).toContainEqual(expect.objectContaining({ id: org, seat: "free" }));
    await grantTestPro(pool, other);
    const upgraded = await (await app.request("/v1/me")).json();
    expect(upgraded.organizations).toContainEqual(expect.objectContaining({ id: org, seat: "pro" }));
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
