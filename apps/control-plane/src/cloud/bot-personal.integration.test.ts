import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../db.js";
import { authorizeCloudBotOwner } from "./bots.js";
import { configureCloudPersonal } from "../db-context.js";
import { CloudGithubConnectionStore } from "./github-connections-store.js";
import { CloudGithubConnections } from "./github-connections.js";
import { CLOUD_SOURCE_ADMISSION_MS, CloudV2SourceAuthority } from "./source-authority.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("Personal Cloud Bots", () => {
  let pool: pg.Pool, f: ExecutionFixture, base: string;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
  beforeEach(async () => {
    f = await executionFixture(pool, { personal: true, readyCopies: true, botsEnabled: true, lifecycle: true });
    // A real developer role also grants staff Pro. Exercise the expiring
    // account entitlement on its own, while retaining the real Bot role.
    await pool.query("DELETE FROM staff_pro_benefits WHERE user_id=$1", [f.creator.id]);
    f.creator.accountRevision = Number((await pool.query("SELECT auth_revision FROM users WHERE id=$1", [f.creator.id])).rows[0].auth_revision);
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
  const machine = async () => (await pool.query("SELECT id,state FROM cloud_v2_workspaces WHERE bot_parent IS NOT NULL AND state<>'deleting'")).rows[0];
  async function running(path: string) {
    expect((await send(path)).status).toBe(202);
    return begin();
  }
  async function begin() {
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
    return { id, answer, finish, batch, boot, token, dispatchId, userMessageId };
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
  it("lets only the Personal owner with active Pro choose a model when sending", async () => {
    const path = await make();
    await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['default','grok-4.7']
      WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
    const change = (user = f.creator) => f.call(path + "/messages", "POST", {
      text: "Hello", choice: { agent: "cursor", model: "grok-4.7", effort: "high", fast: false },
    }, user, { "Idempotency-Key": randomUUID() });
    expect((await change(f.viewer)).status).toBe(404);
    await expire();
    const denied = await change();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "pro_required" } });
    expect(await profile(path)).toMatchObject({ model: "default", revision: 1 });
    await renew();
    expect(await machine()).toBeUndefined();
    expect((await change()).status).toBe(202);
    expect(await profile(path)).toMatchObject({ model: "grok-4.7" });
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
  it("keeps the selected follow-up when a previous project read loses access before dispatch", async () => {
    const path = await make();
    const { id, answer, finish } = await running(path);
    const choice = { agent: "cursor", model: "default", effort: null, fast: false };
    const { queued } = await (await post(path + "/messages", { text: "Next", choice })).json();
    expect((await answer()).status).toBe(200);
    const read = { projectId: randomUUID(), repository: "example/web", repositoryId: "42", revision: "a".repeat(40) };
    await pool.query("UPDATE cloud_v2_bot_turns SET source_reads=$2 WHERE workspace_id=$1", [id, JSON.stringify([read])]);
    expect((await finish()).status).toBe(200);
    expect((await pool.query("SELECT message,choice FROM cloud_v2_bot_queue WHERE id=$1", [queued.id])).rows)
      .toEqual([{ message: "Next", choice }]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [queued.id])).rowCount).toBe(0);
    expect((await post(path + "/queue/" + queued.id + "/send", { expectedRevision: queued.revision })).ok).toBe(false);
  });

  async function protectedHistory() {
    const path = await make();
    const { id, answer, finish } = await running(path);
    await answer();
    await finish();
    const { creator, organizationId: org } = f;
    const scope = { organizationId: org, userId: creator.id };
    await new CloudRepositoryLevels(pool).connect(org, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const repository = { repository: "example/web", repositoryId: "42" };
    const project = await new CloudProjects(pool).create(org, creator.id, { name: "Web", level: "organization", repositories: [repository] });
    const read = { ...repository, projectId: project.id, revision: "a".repeat(40) };
    const credential = new CloudGithubConnectionStore(pool, f.keys);
    await credential.save(scope, await credential.fingerprint(scope), { id: "12", login: "contributor" },
      { method: "pat", accessToken: randomUUID(), expiresAt: null });
    let contents = 200;
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      const endpoint = new URL(String(url)).pathname;
      if (endpoint === "/user") return Response.json({ id: 12, login: "contributor" });
      if (endpoint.endsWith("/branches")) return Response.json([], { status: contents });
      return Response.json({ id: 42, name: "web", owner: { login: "example" }, default_branch: "main",
        private: true, archived: false, permissions: { pull: true, push: false } });
    });
    const github = new CloudGithubConnections(credential, null, fetcher as typeof fetch);
    f.cp.routes.githubConnections = github;
    const report = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_bot_turns
      (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message,reply,delivery_id,replied_at,source_reads,file_name,file_markdown)
      SELECT bot_id,n,gen_random_uuid()::text,CASE WHEN n=3 THEN $3::uuid ELSE gen_random_uuid() END,workspace_id,chat_id,1,'Ask '||n,'Protected '||n,
        gen_random_uuid(),now(),CASE WHEN n=2 THEN $2::jsonb END,'private.md','private'
      FROM cloud_v2_bot_turns CROSS JOIN generate_series(2,3) n WHERE workspace_id=$1`, [id, JSON.stringify([read]), report]);
    const messages = path + "/messages";
    const file = messages + "/" + report + "/file";
    let now = Date.now();
    const authority = () => new CloudV2SourceAuthority(pool, github, () => now);
    let source = authority();
    const authorize = vi.spyOn(f.cp.routes.bots!, "authorize").mockImplementation((org, user, targets) =>
      source.targets(org, user, targets, true, { nameDenied: true, parallel: true }));
    return { path, messages, file, project, credential, scope, github, fetcher, authorize,
      respond(status: number) { contents = status; },
      advance() { now += CLOUD_SOURCE_ADMISSION_MS; },
      resetCache() { source = authority(); } };
  }
  it("checks project reads on a hidden retry attempt before showing history or the report", async () => {
    const { messages, file, respond } = await protectedHistory();
    const { rows: [original] } = await pool.query(`UPDATE cloud_v2_bot_turns SET reply=NULL,delivery_id=NULL,replied_at=NULL,
      file_name=NULL,file_markdown=NULL WHERE ordinal=2 RETURNING id,message`);
    await pool.query("UPDATE cloud_v2_bot_turns SET request_id=$1,message=$2 WHERE ordinal=3", ["retry/" + original.id, original.message]);
    await expire();
    const page = await (await f.call(messages)).json();
    expect(page.messages.map((row: { text: string }) => row.text)).toEqual(["Hello", "Verified", "Ask 2", "Protected 3"]);
    expect(page.messages[2].id).toBe(original.id);
    expect(page.messages[3].file.id).toBe(file.split("/").at(-2));
    expect((await f.call(file)).status).toBe(200);
    respond(403);
    expect((await f.call(messages)).status).toBe(403);
    expect((await f.call(file)).status).toBe(403);
  });

  it("checks earlier machines before opening a Personal report without Pro", async () => {
    const { file, respond } = await protectedHistory();
    await pool.query("UPDATE cloud_v2_bot_turns SET workspace_id=gen_random_uuid(),chat_id=gen_random_uuid() WHERE id=$1",
      [file.split("/").at(-2)]);
    await expire();
    expect((await f.call(file)).status).toBe(200);
    respond(403);
    expect((await f.call(file)).status).toBe(403);
  });
  it("reuses active Pro verification through a temporary failure but never after expiry", async () => {
    const { path, messages, file, fetcher, authorize, respond, advance } = await protectedHistory();
    expect((await f.call(messages)).status).toBe(200);
    expect(fetcher).toHaveBeenCalled();
    fetcher.mockClear();
    respond(503);
    expect((await history(path)).messages).toContainEqual(expect.objectContaining({ text: "Protected 3" }));
    expect((await f.call(file)).status).toBe(200);
    expect(fetcher).not.toHaveBeenCalled();
    advance();
    expect((await history(path)).messages).toContainEqual(expect.objectContaining({ text: "Protected 3" }));
    await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).includes("/branches"))).toBe(true));
    authorize.mockClear();
    await expire();
    expect((await f.call(messages)).status).toBe(503);
    expect(authorize).not.toHaveBeenCalled();
  });
  it("asks for a retry if a repository joins the project during verification", async () => {
    const { messages, github, project } = await protectedHistory();
    await expire();
    const verify = github.verifyBotHistory.bind(github);
    vi.spyOn(github, "verifyBotHistory").mockImplementationOnce(async (...args) => {
      await verify(...args);
      await pool.query(`INSERT INTO cloud_project_repositories (project_id, position, repository, repository_id)
        VALUES ($1,1,'example/other','43')`, [project.id]);
    });
    const response = await f.call(messages);
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "bot_source_unverified" } });
  });
  it("reads verified answers and reports after expiry but fails closed on revocation or GitHub failure", async () => {
    const { path, messages, file, project, credential, scope, fetcher, respond, resetCache } = await protectedHistory();
    const cursor = async () => (await (await f.call(path + "/events")).json()).cursor;
    const before = await cursor();
    for (const expired of [false, true]) {
      if (expired) {
        await expire();
        expect(await cursor()).not.toBe(before);
        await expect(credential.fingerprint(scope)).rejects.toMatchObject({ status: 404 });
        expect((await send(path)).status).toBe(403);
        expect((await f.call(path + "/results/" + randomUUID())).status).toBe(403);
      }
      const page = await history(path);
      expect(page.messages.map((m: { text: string }) => m.text)).toEqual(["Hello", "Verified", "Ask 2", "Protected 2", "Ask 3", "Protected 3"]);
      expect(!!page.proRequired).toBe(expired);
      expect(await (await f.call(file)).json()).toEqual({ name: "private.md", markdown: "private" });
      expect((await f.call(file, "GET", undefined, f.viewer)).status).toBe(404);
      for (const status of [403, 503]) {
        resetCache();
        respond(status);
        for (const url of [messages, messages + "?after=2", file]) {
          const denied = await f.call(url);
          expect(denied.status).toBe(status);
          const body = await denied.json();
          expect(body.error.code).toBe(status === 403 ? "bot_source_denied" : "bot_source_unverified");
          expect(JSON.stringify(body)).not.toMatch(/Protected|private|example\/web/);
        }
      }
      respond(200);
      resetCache();
    }
    expect(fetcher).toHaveBeenCalled();
    await renew();
    expect(await cursor()).toBe(before);
    expect((await f.call(messages)).status).toBe(200);
    await pool.query("UPDATE cloud_project_repositories SET repository_id='43' WHERE project_id=$1", [project.id]);
    expect((await f.call(messages)).status).toBe(403);
    expect((await f.call(file)).status).toBe(403);
  });
  it("does not disclose a saved session title when its project disappears without a file read", async () => {
    const path = await make();
    const { id, answer, finish } = await running(path);
    await answer();
    await finish();
    const chatId = randomUUID();
    await pool.query("UPDATE cloud_v2_bot_turns SET results=$2 WHERE workspace_id=$1", [id, JSON.stringify([{
      id: chatId, title: "Private title", reference: { kind: "session", chatId }, workspaceId: f.workspace.id,
      repository: "example/web", projectId: randomUUID(),
    }])]);
    for (const expired of [false, true]) {
      if (expired) await expire();
      const response = await f.call(path + "/messages");
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("Private title");
    }
  });

  it("rejects database writes even inside an owner history read", async () => {
    const path = await make();
    await expire();
    await expect(withSystemTx(pool, async tx => {
      await authorizeCloudBotOwner(tx, f.organizationId, f.creator.id, false, "history");
      await tx.query("UPDATE cloud_v2_bots SET name='Changed' WHERE id=$1", [path.split("/").at(-1)]);
    })).rejects.toMatchObject({ code: "42501" });
  });
  it.each(["first send", "retried start"])("only sends a waiting message once the owner explicitly sends after renewal (%s)", async start => {
    const path = await make();
    const { receipt } = await (await send(path)).json();
    const { queued } = await (await post(path + "/messages", { text: "Continue" })).json();
    if (start === "retried start") {
      await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout',access_epoch=access_epoch+1
        WHERE id=$1 AND state='creating'`, [(await machine()).id]);
      expect((await post(path + "/recover", { expectedRevision: (await profile(path)).revision, retryMessageId: receipt.id })).status).toBe(200);
    }
    const { id, answer, finish } = await begin();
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

  it("records a refused login when Pro ends during a Bot answer without leaving work running", async () => {
    const path = await make();
    const { boot, token, dispatchId, userMessageId } = await running(path);
    await expire();
    const response = await f.worker("prompts/outcome", { dispatchId, userMessageId, state: "failed" },
      { boot, token, botFailureReason: "auth-required" });
    expect(response.status).toBe(200);
    expect(await history(path)).toMatchObject({ activity: "failed", retryMessageId: null,
      messages: [{ status: "failed", failureReason: "auth-required" }] });
    expect((await post(path + "/messages/" + userMessageId + "/retry", {})).status).toBe(403);
    await renew();
    expect((await history(path)).retryMessageId).toBe(userMessageId);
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
