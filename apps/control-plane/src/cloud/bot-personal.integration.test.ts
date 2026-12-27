import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { authorizeCloudBotOwner } from "./bots.js";
import { configureCloudPersonal } from "../db-context.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("Personal Cloud Bots", () => {
  let pool: pg.Pool, f: ExecutionFixture, base: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { personal: true, readyCopies: true, botsEnabled: true, lifecycle: true });
    await f.login(f.creator, "cursor");
    base = `/v1/cloud-v2/organizations/${f.organizationId}/bots`;
  });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); configureCloudPersonal(pool, false); });
  afterAll(() => pool.end());

  const post = (path: string, body: object) => f.call(path, "POST", body, f.creator, { "Idempotency-Key": randomUUID() });
  const create = () => post(base, { name: "Scout", agent: "cursor", model: "default", instructions: "Read carefully",
    avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } });
  const expire = () => pool.query("UPDATE account_entitlements SET valid_from=now()-interval '1 day',valid_until=now()-interval '1 second' WHERE user_id=$1", [f.creator.id]);
  const renew = () => pool.query("UPDATE account_entitlements SET valid_until=NULL WHERE user_id=$1", [f.creator.id]);
  async function make() {
    const response = await create();
    expect(response.status).toBe(201);
    return base + "/" + (await response.json()).bot.id;
  }
  const send = (path: string) => post(path + "/messages", { text: "Hello" });
  const profile = async (path: string) => (await (await f.call(path)).json()).bot;
  const history = async (path: string) => (await f.call(path + "/messages")).json();
  const machine = async () => (await pool.query("SELECT id,state FROM cloud_v2_workspaces WHERE bot_parent IS NOT NULL")).rows[0];
  async function running(path: string) {
    expect((await send(path)).status).toBe(202);
    const { id } = await machine();
    const boot = randomUUID(), token = await f.cp.store.rotateWorkerToken(id);
    const features = f.features + ",bot-parent-v1,agent-interactions-v1,bot-projects-v1";
    const worker = (endpoint: string, data: unknown) => f.worker(endpoint, data, { boot, token, features });
    expect((await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) })).status).toBe(200);
    const [{ deliveryId, payload: { userMessageId, chatId } }] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const delivery = { deliveryId, userMessageId }, dispatchId = randomUUID();
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).status).toBe(200);
    const batch = () => f.worker("history/batch", { bootId: boot, sequence: 1, frames: [],
      events: [{ t: "outcome", outcome: { userMessageId, dispatchId, state: "completed" } }] },
      { token, boot, features: features + ",history-batch-v1,turn-events-v1" });
    const answer = () => worker("bot-reply", { ...delivery, chatId, text: "Verified" });
    const finish = (state = "completed") => worker("prompts/outcome", { userMessageId, dispatchId, state });
    return { id, answer, finish, batch };
  }

  it("lists only with the Personal switch and an internal owner", async () => {
    expect((await f.call(base)).status).toBe(200);
    expect((await f.call(base, "GET", undefined, f.viewer)).status).toBe(404);
    configureCloudPersonal(pool, false);
    expect((await f.call(base)).status).toBe(404);
    configureCloudPersonal(pool, true);
    f.creator.staffRole = null;
    expect((await f.call(base)).status).toBe(404);
  });
  it("creates without allocating a machine", async () => {
    await make();
    expect(await machine()).toBeUndefined();
    expect(await (await f.call(base)).json()).toMatchObject({ bots: [{ name: "Scout" }] });
  });
  it("lets only the Personal owner with active Pro change the model without starting a machine", async () => {
    const path = await make();
    await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['default','grok-4.7']
      WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
    const change = (user = f.creator) => f.call(path + "/model", "PATCH", {
      expectedRevision: 1, agent: "cursor", model: "grok-4.7", effort: "high", fast: false,
    }, user);
    expect((await change(f.viewer)).status).toBe(404);
    await expire();
    const denied = await change();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "pro_required" } });
    expect(await profile(path)).toMatchObject({ model: "default", revision: 1 });
    await renew();
    expect((await change()).status).toBe(200);
    expect(await profile(path)).toMatchObject({ model: "grok-4.7", revision: 2 });
    expect(await machine()).toBeUndefined();
  });
  it("checks Personal Pro before a confirmed provider change and still reads the selection after expiry", async () => {
    const path = await make(), bot = await profile(path);
    const { id: credentialId } = await f.login(f.creator, "claude");
    const model = "claude-haiku-5-5";
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [model], consent: "zeros-managed" });
    const choose = () => f.cp.routes.bots!.conversations!.changeModel(f.organizationId, f.creator, bot.id,
      { expectedRevision: bot.revision, agent: "claude", model, effort: null, fast: false }, "confirmed-provider-change");
    await expire();
    await expect(choose()).rejects.toMatchObject({ status: 403, code: "pro_required" });
    expect(await profile(path)).toMatchObject({ agent: "cursor", revision: bot.revision });
    await renew();
    await choose();
    await expire();
    expect(await profile(path)).toMatchObject({ agent: "claude", model, revision: bot.revision + 1 });
    expect(await history(path)).toMatchObject({ proRequired: true, messages: [] });
    expect(await machine()).toBeUndefined();
  });
  it("sends the first message to a private machine", async () => {
    const path = await make();
    expect((await send(path)).status).toBe(202);
    expect(await history(path)).toMatchObject({ messages: [{ text: "Hello" }] });
  });
  it("archives the profile", async () => {
    const path = await make();
    expect((await post(path + "/archive", { expectedRevision: 1 })).status).toBe(200);
    expect((await profile(path)).lifecycle).toBe("archived");
  });
  it("keeps asleep history readable after expiry and wakes the same machine only after renewal", async () => {
    const path = await make();
    const { id, answer, finish } = await running(path);
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    await expire();
    expect(await (await f.call(base)).json()).toMatchObject({ bots: [{ name: "Scout" }] });
    expect(await profile(path)).toMatchObject({ instructions: "Read carefully" });
    expect(await history(path)).toMatchObject({ proRequired: true, messages: [{ text: "Hello" }, { text: "Verified" }] });
    expect((await f.call(path + "/events")).status).toBe(200);
    for (const response of [await create(), await send(path), await post(path + "/archive", { expectedRevision: 2 })]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "pro_required" } });
    }
    expect(await machine()).toEqual({ id, state: "stopped" });
    await renew();
    expect((await send(path)).status).toBe(202);
    expect(await machine()).toEqual({ id, state: "starting" });
  });
  it("withholds only project-derived answers across pages until access is rechecked", async () => {
    const path = await make();
    const { id, answer, finish } = await running(path);
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const project = randomUUID();
    const read = { projectId: project, repository: "example/web", repositoryId: "42", revision: "a".repeat(40) };
    await pool.query(`INSERT INTO cloud_v2_bot_turns
      (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message,reply,delivery_id,replied_at,source_reads,file_name,file_markdown)
      SELECT bot_id,n,gen_random_uuid()::text,gen_random_uuid(),workspace_id,chat_id,1,'Ask '||n,'Protected '||n,
        gen_random_uuid(),now(),CASE WHEN n=2 THEN $2::jsonb END,'private.md','private'
      FROM cloud_v2_bot_turns CROSS JOIN generate_series(2,3) n WHERE workspace_id=$1`, [id, JSON.stringify([read])]);
    const cursor = async () => (await (await f.call(path + "/events")).json()).cursor;
    const before = await cursor();
    await expire();
    expect(await cursor()).not.toBe(before);
    const page = await history(path);
    expect(page.messages).toMatchObject([{ text: "Hello" }, { text: "Verified" },
      { text: "Ask 2", replyWithheld: true }, { text: "Ask 3", replyWithheld: true }]);
    expect(JSON.stringify(page)).not.toMatch(/Protected|private/);
    expect(await (await f.call(path + "/messages?after=2")).json()).toMatchObject({ messages: [{ text: "Ask 3", replyWithheld: true }] });
    await renew();
    expect(await cursor()).toBe(before);
    expect((await f.call(path + "/messages")).ok).toBe(false);
    const routes = f.cp.routes.bots!;
    vi.spyOn(routes, "getProject").mockResolvedValue({ id: project, organizationId: f.organizationId,
      level: "organization", ownerUserId: null, name: "Example", createdAt: "", updatedAt: "",
      repositories: [{ ...read, position: 0, connectionId: null, defaultBranch: null, setup: null, setupScript: null, fetchSubmodules: false }] });
    const authorize = vi.spyOn(routes, "authorize").mockResolvedValue();
    expect((await history(path)).messages.map((m: { text: string }) => m.text)).toEqual([
      "Hello", "Verified", "Ask 2", "Protected 2", "Ask 3", "Protected 3",
    ]);
    expect(authorize).toHaveBeenCalled();
  });
  it("rejects database writes even inside an owner history read", async () => {
    const path = await make();
    await expire();
    await expect(withSystemTx(pool, async tx => {
      await authorizeCloudBotOwner(tx, f.organizationId, f.creator.id, false, "history");
      await tx.query("UPDATE cloud_v2_bots SET name='Changed' WHERE id=$1", [path.split("/").at(-1)]);
    })).rejects.toMatchObject({ code: "42501" });
  });
  it("only sends a waiting message once the owner explicitly sends after renewal", async () => {
    const path = await make();
    const { id, answer, finish } = await running(path);
    const { queued } = await (await post(path + "/messages", { text: "Continue" })).json();
    expect((await answer()).status).toBe(200);
    await expire();
    expect((await finish()).status).toBe(200);
    await renew();
    expect((await finish()).status).toBe(200);
    const sent = async () => (await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id=$2",
      [id, queued.id])).rowCount;
    expect(await sent()).toBe(0);
    const submit = () => post(path + "/queue/" + queued.id + "/send", { expectedRevision: queued.revision });
    expect((await submit()).status).toBe(200);
    expect((await submit()).status).toBe(200);
    expect(await sent()).toBe(1);
    expect((await history(path)).queue).toEqual([]);
  });

  it("shows a refused late answer as failed and never auto-sends on replay after renewal", async () => {
    const path = await make();
    const { answer, finish } = await running(path);
    expect((await send(path)).status).toBe(202);
    await expire();
    expect((await answer()).ok).toBe(false);
    expect((await finish()).status).toBe(200);
    expect(await history(path)).toMatchObject({ messages: [{ status: "failed" }], queue: [{ text: "Hello" }] });
    await renew();
    expect((await finish()).status).toBe(200);
    expect(await history(path)).toMatchObject({ messages: [{ status: "failed" }], queue: [{ text: "Hello" }] });
  });

  it.each(["completed", "failed", "stop"])("keeps queued work manual across mid-turn expiry and %s", async state => {
    const path = await make();
    const { answer, finish, batch } = await running(path);
    expect((await send(path)).status).toBe(202);
    if (state === "completed") expect((await answer()).status).toBe(200);
    await expire();
    if (state === "stop") expect((await post(path + "/stop", { expectedRevision: (await profile(path)).revision })).status).toBe(200);
    else expect((await (state === "completed" ? batch() : finish(state))).status).toBe(200);
    const page = await history(path);
    expect(page.messages[0].status).toBe(state === "completed" ? "answered" : state === "stop" ? "cancelled" : "failed");
    expect(page.activity).not.toBe("working");
    expect(page.queue).toHaveLength(1);
    await renew();
    if (state === "completed") expect((await finish()).status).toBe(200);
    expect((await history(path)).queue).toHaveLength(1);
  });
});
