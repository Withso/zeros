import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("Cloud Bot identity before compute", () => {
  let pool: pg.Pool, f: ExecutionFixture;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());

  it("requires Cloud projects as well as the rollout outside hosted previews", async () => {
    f = await executionFixture(pool, { botsEnabled: true });
    expect((await f.call(`/v1/cloud-v2/organizations/${f.organizationId}/bots`)).status).toBe(404);
  });

  it("does not expose Bots to ordinary previews with prompt delivery", async () => {
    f = await executionFixture(pool, { preview: { promptDelivery: true } });
    expect((await f.call(`/v1/cloud-v2/organizations/${f.organizationId}/bots`)).status).toBe(404);
  });

  it.each([false, true])("keeps preview Bots private and projectless with prompt delivery %s", async promptDelivery => {
    f = await executionFixture(pool, { botsEnabled: true, preview: { promptDelivery } });
    const { creator, organizationId: org } = f;
    expect(creator.staffRole).toBeNull();
    await f.login(creator, "cursor");
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    expect((await f.call(base)).status).toBe(200);
    expect(f.cp.routes.projects).toBeUndefined();
    const response = await f.call(base + "/options");
    expect(response.status).toBe(200);
    const options = await response.json();
    if (promptDelivery) expect(options.agentChange).toBe(true);
    else expect(options).not.toHaveProperty("agentChange");
    expect(await f.cp.routes.bots!.listProjects(org, creator.id)).toEqual([]);
    expect(f.cp.routes.readyCopies).toBeUndefined();
    expect(await f.cp.routes.computers.ensureBase(org)).toEqual({ state: "unavailable" });
    expect((await f.call(base + "/options?projectId=" + randomUUID())).status).toBe(404);
    const key = () => ({ "Idempotency-Key": randomUUID() });
    const created = await f.call(base, "POST", { name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } }, creator, key());
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    const path = base + "/" + bot.id + "/messages";
    if (promptDelivery) expect((await f.call(base + "/" + bot.id + "/events")).status).toBe(200);
    const builds = async () => (await pool.query("SELECT automatic, base_only, base_shared, source_targets, install_script FROM cloud_v2_computer_builds WHERE org_id=$1", [org])).rows;
    expect(await builds()).toEqual([]);
    expect((await f.call(path, "GET", undefined, f.viewer)).status).toBe(404);
    if (promptDelivery) expect((await f.call(path, "POST", { text: "Hello" }, f.viewer, key())).status).toBe(404);
    expect(await builds()).toEqual([]);
    const headers = key();
    const send = () => f.call(path, "POST", { text: "Hello" }, creator, headers);
    expect((await send()).status).toBe(promptDelivery ? 202 : 409);
    if (promptDelivery) expect((await send()).status).toBe(202);
    expect(await builds()).toEqual(promptDelivery ? [{ automatic: true, base_only: true, base_shared: false, source_targets: [], install_script: null }] : []);
    expect(await (await f.call(path)).json()).toMatchObject({ messages: promptDelivery ? [{ role: "user", text: "Hello" }] : [] });
  });

  const choice = { agent: "claude", model: "claude-haiku-4-5", effort: null, fast: false };
  async function connectAgents() {
    await f.login(f.creator, "cursor");
    const { id } = await f.login(f.creator, "claude");
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId: id,
      credentialRevision: 1, models: [choice.model], consent: "zeros-managed" });
  }

  it.each(["alpha", "production"] as const)("lets a Bot owner change agents and keep sending from an older window in %s", async deploymentChannel => {
    f = await executionFixture(pool, { deploymentChannel, readyCopies: true, botsEnabled: true, lifecycle: true });
    await connectAgents();
    const base = `/v1/cloud-v2/organizations/${f.organizationId}/bots`;
    const options = await (await f.call(base + "/options")).json();
    expect(options).toMatchObject({ agentChange: true, modelChange: true, agents: expect.any(Array) });
    const post = (url: string, body: object, key = randomUUID()) =>
      f.call(url, "POST", body, f.creator, { "Idempotency-Key": key });
    const { bot } = await (await post(base, { name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } })).json();
    const messages = base + "/" + bot.id + "/messages";
    const other = await f.call(messages, "POST", { text: "First", choice }, f.viewer, { "Idempotency-Key": randomUUID() });
    expect(other.status).toBe(404);
    const change = await post(messages, { text: "First", choice });
    expect(change.status).toBe(202);
    const key = randomUUID();
    const legacy = () => post(messages, { text: "Follow up" }, key);
    const { queued } = await (await legacy()).json();
    expect(queued).toMatchObject({ text: "Follow up", choice });
    expect((await (await legacy()).json()).queued).toEqual(queued);
    expect(await (await f.call(messages)).json()).toMatchObject({ messages: [{ choice }], queue: [queued] });
  });

  it("keeps agent changes unavailable even to staff when Bots are off", async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: false });
    f.creator.staffRole = "developer";
    const base = `/v1/cloud-v2/organizations/${f.organizationId}/bots`;
    expect((await f.call(base + "/options")).status).toBe(404);
    expect((await f.call(base + "/" + randomUUID() + "/messages", "POST", { text: "Hello", choice }, f.creator,
      { "Idempotency-Key": randomUUID() })).status).toBe(404);
    expect(f.cp.routes.bots).toBeUndefined();
  });

  it("rejects all agent switches without writing in unverified development", async () => {
    f = await executionFixture(pool, { deploymentChannel: "development", readyCopies: true, botsEnabled: true, lifecycle: true });
    await connectAgents();
    const { creator, organizationId: org } = f;
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const options = await (await f.call(base + "/options")).json();
    expect(options).not.toHaveProperty("agentChange");
    expect(options.agents).toContainEqual(expect.objectContaining({ id: "claude", models: [expect.objectContaining({ id: choice.model })] }));
    const post = (url: string, body: object) => f.call(url, "POST", body, creator, { "Idempotency-Key": randomUUID() });
    const create = async (name: string) => {
      const { bot } = await (await post(base, { name, agent: "cursor", model: "default",
        avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } })).json();
      return base + "/" + bot.id;
    };
    // Even a no-op UPDATE changes xmin. Compare only row versions, never prompt or login data.
    const versions = async () => (await pool.query(`
      SELECT 'bot' AS kind,id::text,xmin::text FROM cloud_v2_bots WHERE org_id=$1
      UNION ALL SELECT 'turn',id::text,xmin::text FROM cloud_v2_bot_turns WHERE bot_id IN (SELECT id FROM cloud_v2_bots WHERE org_id=$1)
      UNION ALL SELECT 'queue',id::text,xmin::text FROM cloud_v2_bot_queue WHERE bot_id IN (SELECT id FROM cloud_v2_bots WHERE org_id=$1)
      UNION ALL SELECT 'machine',id::text,xmin::text FROM cloud_v2_workspaces WHERE org_id=$1 AND bot_parent IS NOT NULL
      UNION ALL SELECT 'prompt',user_message_id,xmin::text FROM cloud_v2_prompt_outbox
        WHERE workspace_id IN (SELECT id FROM cloud_v2_workspaces WHERE org_id=$1 AND bot_parent IS NOT NULL) ORDER BY 1,2`, [org])).rows;
    const refused = async (url: string, body: object) => {
      const before = await versions();
      const response = await post(url, { ...body, choice });
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: { code: "bot_model_unavailable" } });
      expect(await versions()).toEqual(before);
    };
    const bot = await create("Scout"), messages = bot + "/messages";
    await refused(messages, { text: "First" });
    const { receipt } = await (await post(messages, { text: "First" })).json();
    const { queued } = await (await post(messages, { text: "Waiting" })).json();
    await refused(messages, { text: "Next" });
    const sendNow = bot + "/queue/" + queued.id + "/send";
    await refused(sendNow, { expectedRevision: queued.revision });
    const { workspace_id: machine } = (await pool.query("SELECT workspace_id FROM cloud_v2_bot_turns WHERE id=$1", [receipt.id])).rows[0];
    await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout',
      access_epoch=access_epoch+1 WHERE id=$1 AND state='creating'`, [machine]);
    const { bot: failed } = await (await f.call(bot)).json();
    expect(failed.failureReason).toBe("start_failed");
    await refused(bot + "/recover", { expectedRevision: failed.revision, retryMessageId: receipt.id });
    expect((await (await f.call(messages)).json()).queue).toEqual([queued]);

    const second = await create("Sage"), path = second + "/messages";
    const first = await (await post(path, { text: "First" })).json();
    const { queued: held } = await (await post(path, { text: "Held" })).json();
    await pool.query("UPDATE cloud_v2_prompt_outbox SET state='failed',terminal_at=now() WHERE user_message_id=$1", [first.receipt.id]);
    await pool.query("UPDATE cloud_v2_bot_queue SET blocked_reason='model_unavailable' WHERE id=$1", [held.id]);
    await refused(second + "/queue/" + held.id + "/send", { expectedRevision: held.revision });
    expect((await (await f.call(path)).json()).queue).toEqual([{ ...held, blockedReason: "model_unavailable" }]);
  });

  it.each(["development", "alpha", "production"] as const)("answers only engineers in %s", async channel => {
    f = await executionFixture(pool, { botsEnabled: true, deploymentChannel: channel, readyCopies: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const key = () => ({ "Idempotency-Key": randomUUID() });
    const settings = { name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } };
    const { bot } = await (await f.call(base, "POST", settings, creator, key())).json();
    const own = `${base}/${bot.id}`;
    const requests: [string, string, unknown?][] = [[base, "GET"], [base + "/options", "GET"], [base, "POST", settings], [own, "GET"],
      [own, "PATCH", { expectedRevision: 1, name: "Atlas" }], [own + "/messages", "GET"], [own + "/messages", "POST", { text: "Hello" }],
      [own + "/messages", "POST", { text: "Hello", choice }],
      [own + "/messages/" + randomUUID() + "/retry", "POST", {}],
      [own + "/recover", "POST", { expectedRevision: 1, retryMessageId: randomUUID(), choice }],
      [own + "/queue/" + randomUUID() + "/send", "POST", { expectedRevision: 1, choice }],
      [own + "/events", "GET"], [`${own}/results/${randomUUID()}`, "GET"], [own + "/pause", "POST", { expectedRevision: 1 }],
      [own, "DELETE", { expectedRevision: 1 }]];
    for (const path of [own, own + "/messages", own + "/events"]) expect((await f.call(path)).status).toBe(200);
    const saved = () => pool.query("SELECT name,lifecycle,revision FROM cloud_v2_bots WHERE org_id=$1", [org]).then(result => result.rows);
    const before = await saved();
    for (const staffRole of [null, "support_admin"] as const) {
      creator.staffRole = staffRole;
      for (const [path, method, body] of requests) {
        const response = await f.call(path, method, body, creator, method === "POST" ? key() : {});
        expect([path, method, response.status]).toEqual([path, method, 404]);
        expect(await response.json()).toEqual({ error: { code: "not_found", message: "Not found" } });
      }
    }
    expect(await saved()).toEqual(before);
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns t JOIN cloud_v2_bots b ON b.id=t.bot_id WHERE b.org_id=$1", [org])).rowCount).toBe(0);
    creator.staffRole = "platform_owner";
    expect((await f.call(own)).status).toBe(200);
  });

  it("accepts a first message in an organization with no projects", async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    expect(await new CloudProjects(pool).list(org, creator.id)).toEqual([]);
    const body = { name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } };
    const key = () => ({ "Idempotency-Key": randomUUID() });
    const created = await f.call(base, "POST", body, creator, key());
    expect(created.status).toBe(201);
    const { bot } = await created.json();
    const path = base + "/" + bot.id + "/messages";
    expect((await f.call(path, "POST", { text: "Hello" }, creator, key())).status).toBe(202);
    expect((await f.call(path, "GET", undefined, f.viewer)).status).toBe(404);
    expect(await (await f.call(path)).json()).toMatchObject({ messages: [{ role: "user", text: "Hello" }] });
    expect(await new CloudProjects(pool).list(org, creator.id)).toEqual([]);
  });

  it("creates one private profile against a real project and connection without starting another workspace", async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    await new CloudRepositoryLevels(pool).connect(org, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const project = await new CloudProjects(pool).create(org, creator.id, {
      name: "Review", level: "organization", repositories: [{ repositoryId: "122", repository: "example/web" }],
    });
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const workspaces = async () => (await pool.query("SELECT id,state FROM cloud_v2_workspaces ORDER BY id")).rows;
    const before = await workspaces();
    const git = vi.spyOn(f.cp.routes.bots!, "authorize").mockResolvedValue();
    const options = await f.call(base + "/options?projectId=" + project.id);
    expect(options.status).toBe(200);
    const { projectRevision, agents } = await options.json();
    expect(agents).toEqual([expect.objectContaining({ id: "cursor", models: [expect.objectContaining({ id: "default" })] })]);
    const body = { projectId: project.id, projectRevision, name: "Scout", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } };
    const key = { "Idempotency-Key": randomUUID() };
    const create = () => f.call(base, "POST", body, creator, key);
    const [a, b] = await Promise.all([create(), create()]);
    expect([a.status, b.status]).toEqual([201, 201]);
    const { bot } = await a.json();
    expect(await b.json()).toEqual({ bot });
    expect(git).toHaveBeenCalledWith(org, creator.id, [{ repository: "example/web", repositoryId: "122" }]);
    const path = base + "/" + bot.id;
    const update = { name: "Beacon", expectedRevision: bot.revision };
    expect((await f.call(path, "PATCH", update)).status).toBe(200);
    expect((await f.call(path, "PATCH", update)).status).toBe(409);
    expect(await (await f.call(path)).json()).toMatchObject({ bot: { name: "Beacon", revision: 2 } });
    for (const visitor of [f.viewer, f.admin]) {
      expect(await (await f.call(base, "GET", undefined, visitor)).json()).toEqual({ bots: [] });
      expect((await f.call(path, "GET", undefined, visitor)).status).toBe(404);
      expect((await f.call(path, "PATCH", update, visitor)).status).toBe(404);
    }
    expect((await f.call(base, "GET", undefined, f.outsider)).status).toBe(404);
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [org, creator.id]);
    expect((await f.call(base, "POST", body, creator, { "Idempotency-Key": randomUUID() })).status).toBe(422);
    expect(await workspaces()).toEqual(before);
  });
});
