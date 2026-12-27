import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { withSystemTx } from "../db.js";
import { HttpError } from "../authz.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
import { readBotAgents } from "./bot-options.js";
import { CloudProjects } from "./projects.js";
import { CloudRepositoryLevels } from "./repository-levels.js";

const nativeFetch = globalThis.fetch;
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("private Bot conversations", () => {
  let pool: pg.Pool, f: ExecutionFixture, path: string, projectId: string;
  const key = randomUUID(), text = "Check the timeout";
  const send = (message = text, id = key) => f.call(path, "POST", { text: message }, f.creator, { "Idempotency-Key": id });
  const parent = async () => (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE project_id=$1", [projectId])).rows;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterEach(async () => { vi.restoreAllMocks(); await f?.close(); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    f = await executionFixture(pool, { readyCopies: true, botsEnabled: true, actingUserDefault: true, lifecycle: true });
    const { creator, organizationId: org } = f;
    await f.login(creator, "cursor");
    await new CloudRepositoryLevels(pool).connect(org, creator.id, { installationId: 80, accountLogin: "example", level: "organization" });
    const repository = { repositoryId: "42", repository: "example/project" };
    projectId = (await new CloudProjects(pool).create(org, creator.id, {
      name: "Review", level: "organization", repositories: [repository],
    })).id;
    vi.spyOn(f.cp.routes, "projectAccess").mockResolvedValue([{ ...repository, baseBranch: "main", baseCommit: null }]);
    path = await createBot("cursor", "default", true);
  });

  async function createBot(agent: "cursor" | "claude", model: string, fast: boolean) {
    const { creator, organizationId: org } = f;
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const options = await f.call(base + "/options?projectId=" + projectId);
    expect(options.status).toBe(200);
    const { projectRevision } = await options.json();
    const response = await f.call(base, "POST", { projectId, projectRevision, name: "Scout", instructions: "Cite line numbers",
      agent, model, fast, avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
    }, creator, { "Idempotency-Key": randomUUID() });
    expect(response.status).toBe(201);
    return base + "/" + (await response.json()).bot.id + "/messages";
  }

  it("advertises model changes alongside agents with or without a project", async () => {
    const options = `/v1/cloud-v2/organizations/${f.organizationId}/bots/options`;
    expect(await (await f.call(options)).json()).toEqual({ agents: expect.any(Array), modelChange: true });
    expect(await (await f.call(options + "?projectId=" + projectId)).json()).toMatchObject({
      agents: expect.any(Array), modelChange: true, projectId,
    });
  });

  it("creates an empty parent, pins authorized project reads to its active turn and checks links again", async () => {
    const { creator, organizationId: org } = f;
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const permitted = f.cp.routes.bots!.authorize;
    const auth = vi.spyOn(f.cp.routes.bots!, "authorize");
    const response = await f.call(base, "POST", {
      name: "Independent", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
    }, creator, { "Idempotency-Key": randomUUID() });
    expect(response.status).toBe(201);
    const { bot } = await response.json();
    expect(bot.projectId).toBeNull();
    path = base + "/" + bot.id + "/messages";
    const sessionId = randomUUID();
    await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [f.workspace.id, projectId]);
    await f.cp.store.prompts.enqueue(f.workspace.id, creator.id, { ...f.prompt(), chatId: sessionId }, creator, { sessionName: "Review" });
    const message = "Compare the two projects and link " + sessionId;
    const first = await send(message);
    expect(first.status).toBe(202);
    expect((await send(message)).status).toBe(202);
    const rows = await pool.query("SELECT id,project_id,source_repositories FROM cloud_v2_workspaces WHERE bot_parent->>'id'=$1", [bot.id]);
    expect(rows.rows).toEqual([{ id: expect.any(String), project_id: null, source_repositories: [] }]);
    const { id } = rows.rows[0];
    const boot = randomUUID(), token = await f.cp.store.rotateWorkerToken(id);
    const features = f.features + ",bot-parent-v1,agent-interactions-v1";
    const hello = { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) };
    expect((await f.worker("hello", hello, { boot, token, features })).status).toBe(409);
    const worker = (endpoint: string, data: unknown) => f.worker(endpoint, data, { boot, token, features: features + ",bot-projects-v1" });
    const ready = await worker("hello", hello);
    expect(ready.status).toBe(200);
    const { config } = await ready.json();
    expect(config.botParent.projectless).toBe(true);
    expect(config.workspace).toEqual({ id, organizationId: org, checkoutPath: "/home/user/bot", repository: "bot", branch: "bot", baseBranch: "bot", repositories: [] });
    expect(auth).not.toHaveBeenCalled();
    const [{ deliveryId, payload: { userMessageId, chatId } }] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const delivery = { deliveryId, userMessageId };
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    const dispatchId = randomUUID();
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).status).toBe(200);
    const query = (query: unknown) => worker("bot-source", { ...delivery, chatId, query });
    const projects = { kind: "projects" };
    const repository = "example/project", revision = "a".repeat(40);
    expect(await (await query(projects)).json()).toEqual({ total: 1, projects: [{ id: projectId, name: "Review", repositories: [repository] }] });
    const second = { repository: "example/mobile", repositoryId: "43" };
    const mobile = await new CloudProjects(pool).create(org, creator.id, { name: "Mobile", level: "organization", repositories: [second] });
    auth.mockImplementation(async (orgId, userId, targets) => {
      if (targets.some(r => r.repositoryId === second.repositoryId)) throw new HttpError(403, "access_denied", "Access denied");
      return permitted(orgId, userId, targets);
    });
    expect(await (await query(projects)).json()).toMatchObject({ total: 1, projects: [{ id: projectId }] });
    const files = { kind: "files", projectId, repository };
    const mobileFiles = { ...files, projectId: mobile.id, repository: second.repository };
    expect((await query(mobileFiles)).ok).toBe(false);
    auth.mockImplementation(permitted);
    expect(await (await query(projects)).json()).toMatchObject({ total: 2 });
    expect((await query({ ...files, projectId: randomUUID() })).ok).toBe(false);
    expect((await query({ ...files, repository: "example/other" })).ok).toBe(false);
    const read = vi.spyOn(f.cp.routes.bots!, "readSource").mockResolvedValue({ repository, revision, paths: ["file.ts"], total: 1 });
    const answer = () => worker("bot-reply", { ...delivery, chatId, text: "Verified", file: { name: "report.md", markdown: "Checked" }, results: [
      { kind: "git", repository, revision }, { kind: "git", repository: second.repository, revision }, { kind: "session", chatId: sessionId },
    ] });
    expect((await answer()).ok).toBe(false);
    expect((await query(files)).status).toBe(200);
    expect((await query(files)).status).toBe(200);
    expect(read.mock.calls[1]?.[3]).toBe(revision);
    read.mockResolvedValueOnce({ repository: second.repository, revision, paths: ["App.swift"], total: 1 });
    expect((await query(mobileFiles)).status).toBe(200);
    auth.mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await answer()).ok).toBe(false);
    expect((await answer()).status).toBe(200);
    expect((await query(files)).ok).toBe(false);
    const results = (await history()).messages.at(-1).results;
    const link = root() + "/results/" + results[0].id;
    expect((await f.call(link)).ok).toBe(true);
    expect(await (await f.call(root() + "/results/" + results[2].id)).json()).toMatchObject({ kind: "session", chatId: sessionId });
    const report = path + "/" + userMessageId + "/file";
    expect((await f.call(report)).ok).toBe(true);
    expect((await worker("prompts/outcome", { userMessageId, dispatchId, state: "completed" })).ok).toBe(true);
    expect((await send("Summarize your findings", randomUUID())).status).toBe(202);
    const [next] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const followUp = { deliveryId: next.deliveryId, userMessageId: next.payload.userMessageId };
    expect((await worker("prompts/ack", followUp)).ok).toBe(true);
    expect((await worker("prompts/begin", { ...followUp, dispatchId: randomUUID() })).ok).toBe(true);
    const summarize = () => worker("bot-reply", { ...followUp, chatId, text: "Summary" });
    auth.mockRejectedValue(new HttpError(403, "access_denied", "Access denied"));
    expect((await f.call(link)).ok).toBe(false);
    const configuration = () => f.worker("config", undefined, { token, boot, features: features + ",bot-projects-v1", method: "GET" });
    expect((await configuration()).status).toBe(403);
    expect((await summarize()).status).toBe(403);
    expect((await f.call(report)).status).toBe(403);
    expect((await f.call(path)).status).toBe(403);
    auth.mockImplementation(permitted);
    expect((await configuration()).status).toBe(200);
    expect((await summarize()).ok).toBe(true);
    expect((await f.call(path)).ok).toBe(true);
  });

  it("creates one private parent, session and prompt under simultaneous first sends", async () => {
    expect((await f.call(path)).status).toBe(200);
    expect(await parent()).toHaveLength(0);
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const receipt = await a.json();
    expect(await b.json()).toEqual(receipt);
    expect((await send("Different")).status).toBe(409);
    const next = await send("Next", randomUUID());
    expect(next.status).toBe(202);
    expect((await next.json()).queued).toMatchObject({ text: "Next", revision: 1, editing: false });
    const workspaces = await parent();
    expect(workspaces).toHaveLength(1);
    const { id } = workspaces[0];
    expect(workspaces[0]).toMatchObject({ private_owner_user_id: f.creator.id, api_access: false });
    const prompts = await pool.query("SELECT * FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id]);
    expect(prompts.rowCount).toBe(1);
    expect(prompts.rows[0].payload).toMatchObject({ agentId: "cursor", model: "default", permissionMode: "plan" });
    expect(prompts.rows[0].payload.prompt[0].text).toContain("Cite line numbers");
    expect((await pool.query("SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$1", [id])).rowCount).toBe(1);
    const history = await f.call(path);
    expect(history.headers.get("Cache-Control")).toBe("no-store");
    expect((await history.json()).messages).toEqual([expect.objectContaining({ role: "user", text })]);
    for (const actor of [f.creator, f.viewer, f.admin]) {
      if (actor !== f.creator) expect((await f.call(path, "GET", undefined, actor)).status).toBe(404);
      expect((await f.call("/v1/cloud-v2/workspaces/" + id, "GET", undefined, actor)).status).toBe(404);
      expect((await f.cp.store.list(f.organizationId, actor.id)).some(w => w.id === id)).toBe(false);
      await expect(f.cp.store.prompts.enqueue(id, actor.id, f.prompt())).rejects.toMatchObject({ status: 404 });
    }
  });
  async function start() {
    expect((await send()).status).toBe(202);
    const [{ id }] = await parent();
    return bootParent(id);
  }
  async function bootParent(id: string) {
    const boot = randomUUID(), token = await f.cp.store.rotateWorkerToken(id);
    const features = f.features + ",bot-parent-v1,agent-interactions-v1,prompt-activity-v1";
    const worker = (endpoint: string, data?: unknown) => f.worker(endpoint, data, { boot, token, features });
    const response = await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) });
    const hello = await response.json();
    expect({ status: response.status, error: hello.error?.code }).toEqual({ status: 200 });
    return { id, boot, token, worker, config: hello.config };
  }

  const root = () => path.slice(0, -"/messages".length);
  const history = async () => (await f.call(path)).json();
  const profile = async () => (await (await f.call(root())).json()).bot;
  const queue = (item: { id: string; revision: number }, action: "send" | "edit" | "remove", edit = {}, user = f.creator) =>
    f.call(root() + "/queue/" + item.id + (action === "send" ? "/send" : ""),
      action === "send" ? "POST" : action === "edit" ? "PATCH" : "DELETE", { expectedRevision: item.revision, ...edit }, user);
  const control = async (action: string, revision?: number, user = f.creator) =>
    f.call(root() + (action === "delete" ? "" : "/" + action), action === "delete" ? "DELETE" : "POST",
      { expectedRevision: revision ?? (await profile()).revision }, user);
  async function running() {
    const boot = await start();
    const { worker } = boot;
    const item = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts[0];
    const delivery = { userMessageId: item.payload.userMessageId, deliveryId: item.deliveryId };
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    const dispatchId = randomUUID();
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).status).toBe(200);
    const answer = () => worker("bot-reply", { ...delivery, chatId: item.payload.chatId, text: "Verified" });
    const finish = (state = "completed") => worker("prompts/outcome", { userMessageId: delivery.userMessageId, dispatchId, state });
    const batch = () => f.worker("history/batch", { bootId: boot.boot, sequence: 1, frames: [],
      events: [{ t: "outcome", outcome: { userMessageId: delivery.userMessageId, dispatchId, state: "completed" } }] },
    { token: boot.token, boot: boot.boot, features: f.features + ",bot-parent-v1,agent-interactions-v1,history-batch-v1,turn-events-v1" });
    return { ...boot, answer, finish, batch };
  }

  const modelChange = (expectedRevision: number, patch = {}, user = f.creator) => f.call(root() + "/model", "PATCH", {
    expectedRevision, agent: "cursor", model: "default", effort: null, fast: false, ...patch,
  }, user);

  // Send reads its selection before taking FOR SHARE. Let that preflight
  // through when Send leads, or hold it behind the change before VM setup.
  async function raceOnBot(id: string, changeFirst: boolean, post: () => Promise<number>, change: () => Promise<number>) {
    const holder = await pool.connect();
    const waiting = (blocker: number, lock: "SHARE" | "UPDATE") => vi.waitFor(async () => {
      const { rows } = await pool.query<{ pid: number }>(`SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
          AND query LIKE '%FROM cloud_v2_bots WHERE id=%FOR ' || $2`, [blocker, lock]);
      expect(rows).toHaveLength(1);
      return rows[0]!.pid;
    }, { timeout: 5000 });
    const requests: Promise<number>[] = [];
    try {
      await holder.query("BEGIN");
      const lock = changeFirst ? "UPDATE" : "KEY SHARE";
      const { rows } = await holder.query(`SELECT pg_backend_pid() AS pid FROM cloud_v2_bots WHERE id=$1 FOR ${lock}`, [id]);
      requests.push(changeFirst ? change() : post());
      const leader = await waiting(rows[0].pid, "UPDATE");
      requests.push(changeFirst ? post() : change());
      await waiting(leader, changeFirst ? "SHARE" : "UPDATE");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await Promise.allSettled(requests);
    }
    return Promise.all(requests);
  }

  async function raceSelection(machine: "new" | "stopped", first: "send" | "change",
    choice: { agent: string; model: string }, change: (id: string, revision: number) => Promise<number>) {
    if (machine === "stopped") {
      const { id, answer, finish } = await running();
      expect((await answer()).status).toBe(200);
      expect((await finish()).status).toBe(200);
      await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
      await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
      expect(await parent()).toMatchObject([{ id, state: "stopped" }]);
    } else expect(await parent()).toEqual([]);
    const bot = await profile(), request = randomUUID();
    const post = async () => (await send("Race", request)).status;
    const select = () => change(bot.id, bot.revision);
    const changeFirst = first === "change";
    const results = await raceOnBot(bot.id, changeFirst, post, select);
    expect(results).toEqual([changeFirst ? 200 : 202, 409]);
    const expected = changeFirst ? choice : { agent: bot.agent, model: bot.model };
    expect(await profile()).toMatchObject({ ...expected, revision: bot.revision + 1 });
    const counts = async () => (await pool.query(`SELECT
      (SELECT count(*)::int FROM cloud_v2_bot_turns WHERE bot_id=$1) AS turns,
      (SELECT count(*)::int FROM cloud_v2_bot_queue WHERE bot_id=$1) AS waiting,
      (SELECT count(*)::int FROM cloud_v2_prompt_outbox p JOIN cloud_v2_workspaces w ON w.id=p.workspace_id
        WHERE w.bot_parent->>'id'=$1::text) AS deliveries`, [bot.id])).rows[0];
    const prior = machine === "new" ? 0 : 1;
    if (changeFirst) {
      expect(await counts()).toEqual({ turns: prior, waiting: 0, deliveries: prior });
      expect(await parent()).toMatchObject(machine === "new" ? [] : [{ state: "stopped" }]);
      expect(await post()).toBe(202);
    }
    const sent = { turns: prior + 1, waiting: 0, deliveries: prior + 1 };
    expect(await counts()).toEqual(sent);
    const { receipt } = await (await send("Race", request)).json();
    expect(await counts()).toEqual(sent);
    const active = (await parent()).filter(row => row.state !== "deleting");
    expect(active).toHaveLength(1);
    const { worker } = await bootParent(active[0].id);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toMatchObject([{ payload: { userMessageId: receipt.id, agentId: expected.agent, model: expected.model } }]);
    expect(JSON.parse(prompts[0].payload.prompt[0].text).message).toBe("Race");
  }

  for (const machine of ["new", "stopped"] as const) {
    it.each(["send", "change"] as const)(`serializes a model change with Send on a ${machine} Bot (%s first)`, async first => {
      const choice = { agent: "cursor", model: "grok-4.7" };
      await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['default','grok-4.7']
        WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
      await raceSelection(machine, first, choice, async (_id, revision) => (await modelChange(revision, choice)).status);
    });
  }

  it("validates the owner, revision and selected model without starting the Bot", async () => {
    const initial = await profile();
    expect((await modelChange(1, {}, f.admin)).status).toBe(404);
    expect((await modelChange(1, { instructions: "changed" })).status).toBe(400);
    expect((await modelChange(1, { agent: "claude" })).status).toBe(422);
    expect((await modelChange(1, { effort: "invented" })).status).toBe(422);
    expect((await modelChange(1, { model: "unavailable" })).status).toBe(422);
    const saved = await modelChange(1);
    expect(saved.status).toBe(200);
    expect((await saved.json()).bot).toMatchObject({ id: initial.id, fast: false, revision: 2, instructions: initial.instructions });
    expect((await modelChange(1, { fast: true })).status).toBe(409);
    expect(await parent()).toEqual([]);
    expect((await control("pause")).status).toBe(200);
    expect((await (await modelChange(3)).json()).error.code).toBe("bot_inactive");
    expect((await control("archive")).status).toBe(200);
    expect((await (await modelChange(4)).json()).error.code).toBe("bot_inactive");
  });

  it("rejects changes mid-turn or with a queue and stops only for a new Fast binding", async () => {
    const { id, finish } = await running();
    expect((await modelChange((await profile()).revision)).status).toBe(409);
    const queued = (await (await send("Next", randomUUID())).json()).queued;
    expect((await control("stop")).status).toBe(200);
    expect((await finish("cancelled")).status).toBe(200);
    expect((await modelChange((await profile()).revision)).status).toBe(409);
    expect((await queue(queued, "remove")).status).toBe(200);
    expect((await modelChange((await profile()).revision)).status).toBe(200);
    expect(await parent()).toMatchObject([{ id, state: "stopping", bot_parent: { fast: false } }]);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await profile()).fast).toBe(false);
    expect((await parent())[0].state).toBe("stopped");
    expect((await send("Next", randomUUID())).status).toBe(202);
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
  });

  it.each(["failed", "deleted", "missing"])("allows an owner to select a replacement model on a %s machine without starting it", async state => {
    const { id, finish, answer } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const before = await profile();
    if (state === "missing") await pool.query("UPDATE cloud_v2_bots SET parent_workspace_id=gen_random_uuid() WHERE id=$1", [before.id]);
    else await pool.query("UPDATE cloud_v2_workspaces SET state=$2,error_code='sandbox_missing' WHERE id=$1", [id, state]);
    await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['grok-4.7']
      WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
    expect((await control("recover")).status).toBe(422);
    expect((await modelChange(before.revision, { model: "grok-4.7" })).status).toBe(200);
    expect((await profile()).model).toBe("grok-4.7");
    expect((await history()).recovery).toBe("replace");
    expect(await parent()).toHaveLength(1);
  });

  it.each(["wake", "setup"])("retries a failed %s with the new model and the original message", async failure => {
    const failed = failure === "wake" ? await failedWake() : await firstStartFailure();
    const { id, receipt, revision } = failed;
    const waiting = "waiting" in failed ? failed.waiting : [failed.queued];
    for (const item of waiting) expect((await queue(item, "remove")).status).toBe(200);
    await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['grok-4.7']
      WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
    expect((await modelChange(revision, { model: "grok-4.7", effort: "high" })).status).toBe(200);
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect(await parent()).toMatchObject([{ id, state: "failed" }]);
    expect((await retryWake(receipt.id, (await profile()).revision)).status).toBe(200);
    const target = failure === "wake" ? id : (await parent()).find(row => row.id !== id).id;
    const { worker } = await bootParent(target);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toMatchObject([{ payload: { userMessageId: receipt.id, agentId: "cursor", model: "grok-4.7", effort: "high" } }]);
    expect(JSON.parse(prompts[0].payload.prompt[0].text).message).toBe(failure === "wake" ? "Wake up" : text);
    expect((await history()).messages).toHaveLength(failure === "wake" ? 3 : 1);
  });

  it("uses the new model and effort on the next request in the same private chat", async () => {
    const { id, answer, finish, worker } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const before = await history();
    await pool.query(`UPDATE cloud_agent_organization_connections SET models=ARRAY['default','grok-4.7']
      WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id]);
    const saved = await modelChange((await profile()).revision, { model: "grok-4.7", effort: "high", fast: true });
    expect(saved.status).toBe(200);
    expect((await history()).messages).toEqual(before.messages);
    expect((await send("Next", randomUUID())).status).toBe(202);
    const [{ payload }] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    expect(payload).toMatchObject({ agentId: "cursor", model: "grok-4.7", effort: "high", chatId: (await parent())[0].bot_parent.chatId });
    expect(await parent()).toMatchObject([{ id, state: "running" }]);
  });

  it.each(["send", "change"] as const)("serializes a provider switch with Send on a stopped Bot (%s first)", async first => {
    const { id: credentialId } = await f.login(f.creator, "claude");
    const choice = { agent: "claude" as const, model: "claude-haiku-5-5" };
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [choice.model], consent: "zeros-managed" });
    // Only the service accepts confirmed provider changes. The public route stays closed.
    await raceSelection("stopped", first, choice, async (id, expectedRevision) => {
      try {
        await f.cp.routes.bots!.conversations!.changeModel(f.organizationId, f.creator, id,
          { ...choice, expectedRevision, effort: null, fast: false }, "confirmed-provider-change");
        return 200;
      } catch (error) {
        if (error instanceof HttpError) return error.status;
        throw error;
      }
    });
  });

  async function switchingBot() {
    const { id: credentialId } = await f.login(f.creator, "claude");
    const model = "claude-haiku-5-5";
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [model], consent: "zeros-managed" });
    const { id, answer, finish } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const bot = await profile(), before = await history();
    const choose = async (agent: "claude" | "cursor") =>
      f.cp.routes.bots!.conversations!.changeModel(f.organizationId, f.creator, bot.id,
        { expectedRevision: (await profile()).revision, agent, model: agent === "claude" ? model : "default", effort: null, fast: false },
        "confirmed-provider-change");
    return { id, choose, before };
  }

  it.each(["wake", "setup"])("keeps a failed %s with its original provider and unblocks the new chat", async failure => {
    const failed = failure === "wake" ? await failedWake() : await firstStartFailure();
    const { id, receipt, revision } = failed;
    const waiting = "waiting" in failed ? failed.waiting : [failed.queued];
    const failureReason = failure === "wake" ? "wake_failed" : "start_failed";
    for (const item of waiting) expect((await queue(item, "remove")).status).toBe(200);
    const { id: credentialId } = await f.login(f.creator, "claude");
    const model = "claude-haiku-5-5";
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [model], consent: "zeros-managed" });
    const bot = await profile();
    const choose = async (agent: "claude" | "cursor") =>
      f.cp.routes.bots!.conversations!.changeModel(f.organizationId, f.creator, bot.id, {
        expectedRevision: (await profile()).revision, agent, model: agent === "claude" ? model : "default", effort: null, fast: false,
      }, "confirmed-provider-change");
    await choose("claude");
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect((await retryWake(receipt.id, (await profile()).revision)).status).toBe(409);
    expect(await parent()).toMatchObject([{ id, state: "failed" }]);
    expect(await history()).toMatchObject({ recovery: null, failureReason: null });
    expect((await history()).messages.at(-1)).toMatchObject({ id: receipt.id, text: failure === "wake" ? "Wake up" : text, failureReason });
    await choose("cursor");
    expect(await history()).toMatchObject({ recovery: failure === "wake" ? "restart" : "replace", failureReason });
    await choose("claude");
    expect((await send("New question", randomUUID())).status).toBe(202);
    const fresh = (await parent()).find(row => row.id !== id);
    const { worker } = await bootParent(fresh.id);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toMatchObject([{ payload: { agentId: "claude", model } }]);
    expect(JSON.parse(prompts[0].payload.prompt[0].text)).toEqual({ instructions: bot.instructions, message: "New question" });
    expect((await parent()).find(row => row.id === id).state).toBe("deleting");
  });

  it("signals the switch only until the previous machine has stopped", async () => {
    const { id, choose } = await switchingBot();
    const events = async () => (await f.call(root() + "/events")).json();
    expect(await events()).not.toHaveProperty("switching");
    await choose("claude");
    const waiting = await events();
    expect(waiting.switching).toBe(true);
    expect(await history()).toMatchObject({ switching: true, recovery: null });
    expect((await send("Early", randomUUID())).status).toBe(409);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect(await history()).not.toHaveProperty("switching");
    const ready = await events();
    expect(ready.cursor).not.toBe(waiting.cursor);
    expect(ready).not.toHaveProperty("switching");
    expect(await parent()).toMatchObject([{ id, state: "stopped", archived_at: null }]);
    const request = randomUUID();
    vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new HttpError(503, "unavailable", "Try again"));
    expect((await send("Ready", request)).status).toBe(503);
    expect(await parent()).toMatchObject([{ id, state: "stopped", archived_at: null }]);
    expect((await send("Ready", request)).status).toBe(202);
    expect((await parent()).find(row => row.id === id).state).toBe("deleting");
  });

  it.each(["failed", "deleted", "missing"])("keeps a %s machine readable through a provider switch and reversal", async state => {
    const { id, before, choose } = await switchingBot();
    if (state === "missing") await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [id]);
    else await pool.query("UPDATE cloud_v2_workspaces SET state=$2,error_code='sandbox_missing' WHERE id=$1", [id, state]);
    await choose("claude");
    const page = await history();
    expect(page).toMatchObject({ messages: before.messages, recovery: state === "missing" ? "replace" : null });
    expect(page).not.toHaveProperty("switching");
    if (state === "missing") {
      const denied = await send("Wait", randomUUID());
      expect(denied.status).toBe(409);
      expect((await denied.json()).error.code).toBe("bot_parent_unavailable");
    } else expect((await control("recover")).status).toBe(409);
    await choose("cursor");
    expect(await history()).toMatchObject({ messages: before.messages, recovery: "replace" });
    await choose("claude");
    if (state === "missing") expect((await control("recover")).status).toBe(200);
    expect((await send("First on Claude", randomUUID())).status).toBe(202);
    const fresh = (await parent()).find(w => w.id !== id);
    expect(fresh.bot_parent.agent).toBe("claude");
    const rows = await pool.query("SELECT payload FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [fresh.id]);
    expect(rows.rows).toMatchObject([{ payload: { agentId: "claude" } }]);
    expect((await history()).messages.slice(0, 2)).toEqual(before.messages);
  });

  it("keeps provider changes closed to clients and isolates the first new request after a confirmed switch", async () => {
    const { id: credentialId } = await f.login(f.creator, "claude");
    const model = "claude-haiku-5-5";
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [model, "claude-opus-5-5[1m]"], consent: "zeros-managed" });
    const { id, answer, finish } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const original = await profile(), before = await history();
    const oldChat = (await parent())[0].bot_parent.chatId;
    expect((await modelChange(original.revision, { agent: "claude", model })).status).toBe(422);
    expect((await modelChange(original.revision, { agent: "claude", model, confirmed: true })).status).toBe(400);
    const choose = async (agent: "claude" | "cursor", model: string) =>
      f.cp.routes.bots!.conversations!.changeModel(f.organizationId, f.creator, original.id,
        { expectedRevision: (await profile()).revision, agent, model, effort: null, fast: false }, "confirmed-provider-change");
    await choose("claude", model);
    expect(await parent()).toMatchObject([{ id, state: "stopping" }]);
    expect((await send("Too early", randomUUID())).status).toBe(409);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await modelChange((await profile()).revision, { agent: "claude", model: "claude-opus-5-5[1m]" })).status).toBe(200);
    await choose("cursor", "default");
    expect((await parent())[0].bot_parent).toEqual({ id: original.id, agent: "cursor", chatId: oldChat, fast: false });
    await choose("claude", model);
    expect((await history()).messages).toEqual(before.messages);
    expect(await parent()).toMatchObject([{ id }]);
    const followup = randomUUID();
    expect((await send("New question", followup)).status).toBe(202);
    expect((await send("New question", followup)).status).toBe(202);
    const machines = await parent();
    expect(machines).toHaveLength(2);
    expect(machines.find(row => row.id === id).state).toBe("deleting");
    const fresh = machines.find(row => row.id !== id);
    expect(fresh.bot_parent.agent).toBe("claude");
    expect(fresh.bot_parent.chatId).not.toBe(oldChat);
    const rows = (await pool.query("SELECT payload FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [fresh.id])).rows;
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload.prompt[0].text)).toEqual({ instructions: original.instructions, message: "New question" });
    const token = await f.cp.store.rotateWorkerToken(fresh.id), boot = randomUUID();
    const features = f.features + ",bot-parent-v1,agent-interactions-v1";
    const worker = (endpoint: string, body: unknown) => f.worker(endpoint, body, { token, boot, features });
    const hello = await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) });
    expect(hello.status).toBe(200);
    const { config } = await hello.json();
    expect(Object.keys(config.agents)).toEqual(["claude"]);
    expect(config.botParent.chatId).toBe(fresh.bot_parent.chatId);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].payload.prompt).toEqual(rows[0].payload.prompt);
    expect((await answer()).ok).toBe(false);
    expect((await history()).messages.slice(0, 2)).toEqual(before.messages);
  });

  it.each([true, false])("isolates projectless Bot files and resumes only on a switch back before sending (%s)", async back => {
    const { creator, organizationId: org } = f;
    const { id: credentialId } = await f.login(creator, "claude");
    const model = "claude-haiku-5-5";
    await f.vault.setOrganizationConnection(creator.id, org, "claude", { expectedRevision: 1, credentialId,
      credentialRevision: 1, models: [model], consent: "zeros-managed" });
    const base = `/v1/cloud-v2/organizations/${org}/bots`;
    const { bot } = await (await f.call(base, "POST", { name: "Scout", agent: "claude", model,
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" } },
    creator, { "Idempotency-Key": randomUUID() })).json();
    path = base + "/" + bot.id + "/messages";
    const machines = async () => (await pool.query("SELECT * FROM cloud_v2_workspaces WHERE bot_parent->>'id'=$1", [bot.id])).rows;
    const finishDeletion = async (id: string) => {
      expect((await machines()).find(row => row.id === id).state).toBe("deleting");
      await f.cp.store.revoke(id, true);
      await f.cp.store.transition(id, ["deleting"], "deleted");
    };
    const bootMachine = async (id: string) => {
      const token = await f.cp.store.rotateWorkerToken(id), boot = randomUUID();
      const features = f.features + ",bot-parent-v1,agent-interactions-v1,bot-projects-v1";
      const worker = (endpoint: string, body: unknown) => f.worker(endpoint, body, { token, boot, features });
      const hello = await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) });
      expect(hello.status).toBe(200);
      const { config } = await hello.json();
      const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
      expect(prompts).toHaveLength(1);
      return { config, worker, prompt: prompts[0] };
    };
    expect((await send()).status).toBe(202);
    const [old] = await machines();
    const { prompt, worker } = await bootMachine(old.id);
    const delivery = { deliveryId: prompt.deliveryId, userMessageId: prompt.payload.userMessageId };
    const chatId = prompt.payload.chatId, dispatchId = randomUUID();
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).status).toBe(200);
    const read = vi.spyOn(f.cp.routes.bots!, "readSource").mockResolvedValue({
      repository: "example/project", revision: "a".repeat(40), paths: ["private.ts"], total: 1 });
    expect((await worker("bot-source", { ...delivery, chatId, query: { kind: "files", projectId, repository: "example/project" } })).status).toBe(200);
    const answer = { ...delivery, chatId, text: "Previous reply",
      results: [{ kind: "git", repository: "example/project", revision: "a".repeat(40) }], file: { name: "old.md", markdown: "Private report" } };
    expect((await worker("bot-reply", answer)).status).toBe(200);
    expect((await worker("prompts/outcome", { userMessageId: delivery.userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    const choose = async (agent: "cursor" | "claude") => f.cp.routes.bots!.conversations!.changeModel(org, creator, bot.id,
      { expectedRevision: (await profile()).revision, agent, model: agent === "cursor" ? "default" : model, effort: null, fast: false },
      "confirmed-provider-change");
    await choose("cursor");
    await f.cp.store.transition(old.id, ["stopping"], "stopped", { revoke: true });
    if (back) await choose("claude");
    expect((await send("New question", randomUUID())).status).toBe(202);
    const all = await machines(), next = all.find(row => row.state !== "deleting");
    if (!back) await finishDeletion(old.id);
    expect(all).toHaveLength(back ? 1 : 2);
    expect(next.id === old.id).toBe(back);
    const fresh = await bootMachine(next.id);
    expect(Object.keys(fresh.config.agents)).toEqual([back ? "claude" : "cursor"]);
    expect(fresh.config.workspace.repositories).toEqual([]);
    expect(fresh.prompt.payload.chatId === chatId).toBe(back);
    expect(JSON.parse(fresh.prompt.payload.prompt[0].text)).toEqual({ instructions: null, message: "New question" });
    expect(read).toHaveBeenCalledTimes(1);
    expect((await worker("bot-reply", { ...answer, text: "Late" })).ok).toBe(false);
    const saved = (await history()).messages[1];
    expect(saved.text).toBe("Previous reply");
    if (!back) {
      const second = { deliveryId: fresh.prompt.deliveryId, userMessageId: fresh.prompt.payload.userMessageId };
      const dispatchId = randomUUID();
      expect((await fresh.worker("prompts/ack", second)).status).toBe(200);
      expect((await fresh.worker("prompts/begin", { ...second, dispatchId })).status).toBe(200);
      expect((await fresh.worker("bot-reply", { ...second, chatId: fresh.prompt.payload.chatId, text: "Second reply" })).status).toBe(200);
      expect((await fresh.worker("prompts/outcome", { userMessageId: second.userMessageId, dispatchId, state: "completed" })).status).toBe(200);
      const before = await history();
      await choose("claude");
      await f.cp.store.transition(next.id, ["stopping"], "stopped", { revoke: true });
      expect((await machines()).find(row => row.id === next.id).state).toBe("stopped");
      expect((await send("One more", randomUUID())).status).toBe(202);
      await finishDeletion(next.id);
      expect((await history()).messages.slice(0, 4)).toEqual(before.messages);
    }
    const resultPath = root() + "/results/" + saved.results[0].id;
    expect((await f.call(resultPath)).status).toBe(200);
    expect(await (await f.call(path + "/" + delivery.userMessageId + "/file")).json()).toEqual(answer.file);
    const access = vi.spyOn(f.cp.routes.bots!, "authorize").mockRejectedValue(new HttpError(403, "access_denied", "Access denied"));
    expect((await f.call(path)).status).toBe(403);
    expect((await f.call(path + "/" + delivery.userMessageId + "/file")).status).toBe(403);
    expect((await f.call(resultPath)).status).toBe(403);
    access.mockRestore();
    if (!back) {
      expect((await control("delete")).status).toBe(200);
      const remaining = (await machines()).filter(row => row.state !== "deleted");
      expect(remaining).toMatchObject([{ state: "deleting" }]);
      await finishDeletion(remaining[0].id);
      expect((await machines()).map(row => row.state)).toEqual(["deleted", "deleted", "deleted"]);
      expect((await f.call(path)).status).toBe(404);
    }
  });

  it("allows another choice before the next send even while the old machine names the previous provider", async () => {
    const { answer, finish } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const bot = await profile();
    const choose = (revision: number, agent: string, model: string) => withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),set_config('app.bot_model_change',$3,true)",
        [f.creator.id, f.organizationId, bot.id + ":" + revision]);
      return (await tx.query(`UPDATE cloud_v2_bots SET agent=$2,model=$3,fast=false,
        revision=revision+1,updated_at=now() WHERE id=$1`, [bot.id, agent, model])).rowCount;
    });
    expect(await choose(bot.revision, "claude", "claude-haiku-5-5")).toBe(1);
    expect(await choose(bot.revision + 1, "claude", "claude-opus-5-5[1m]")).toBe(1);
    expect(await choose(bot.revision + 2, "cursor", "default")).toBe(1);
  });

  it.each(["missing", "deleted", "failed", "foreign", "creating", "starting", "stopping", "deleting", "pending"])(
    "checks a %s machine under the application role before changing the model", async state => {
      expect((await send()).status).toBe(202);
      const [{ id }] = await parent();
      const bot = await profile();
      if (state !== "pending")
        await pool.query("UPDATE cloud_v2_prompt_outbox SET state='cancelled',terminal_at=now() WHERE workspace_id=$1", [id]);
      if (state === "missing" || state === "foreign") {
        await pool.query("UPDATE cloud_v2_bots SET parent_workspace_id=$1 WHERE id=$2",
          [state === "foreign" ? f.workspace.id : randomUUID(), bot.id]);
      } else {
        await pool.query("UPDATE cloud_v2_workspaces SET state=$2 WHERE id=$1", [id, state === "pending" ? "running" : state]);
      }
      const change = withSystemTx(pool, async tx => {
        expect((await tx.query("SELECT current_user")).rows[0].current_user).toBe("zeros_app");
        await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),set_config('app.bot_model_change',$3,true)",
          [f.creator.id, f.organizationId, bot.id + ":" + bot.revision]);
        return (await tx.query(`UPDATE cloud_v2_bots SET agent='claude',model='claude-haiku-5-5',effort='low',fast=false,
          revision=revision+1,updated_at=now() WHERE id=$1`, [bot.id])).rowCount;
      });
      if (["missing", "deleted", "failed"].includes(state)) expect(await change).toBe(1);
      else await expect(change).rejects.toMatchObject({ code: "42501" });
    });

  it("retries an unverified Claude 5.6 runtime without disarming a queued send", async () => {
    const { id } = await f.login(f.creator, "claude");
    const model = "claude-opus-5-6[1m]";
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId: id,
      credentialRevision: 1, models: [model], consent: "zeros-managed" });
    const ready = vi.fn(async (): Promise<boolean | undefined> => true);
    vi.spyOn(f.cp.routes.bots!, "options").mockImplementation((org, user, existing) =>
      readBotAgents(pool, org, user, ready, existing));
    path = await createBot("claude", model, false);
    ready.mockResolvedValueOnce(false);
    expect((await send()).status).toBe(422);
    ready.mockResolvedValueOnce(undefined);
    expect((await send()).status).toBe(503);
    const { answer, finish } = await running();
    expect((await send("Continue", randomUUID())).status).toBe(202);
    expect((await answer()).status).toBe(200);
    ready.mockResolvedValueOnce(undefined);
    expect((await finish()).status).toBe(503);
    expect((await history()).queue).toHaveLength(1);
    expect((await finish()).status).toBe(200);
    expect((await history()).queue).toHaveLength(0);
  });

  it("serializes editable requests and advances exactly once after a delivered completion without a desktop", async () => {
    const { answer, finish, worker } = await running();
    const request = randomUUID();
    const [a, b] = await Promise.all([send("original", request), send("original", request)]);
    expect(a.status).toBe(202);
    const { queued } = await a.json();
    expect(await b.json()).toEqual({ queued });
    expect((await send("different", request)).status).toBe(409);
    expect((await queue(queued, "edit", { text: "edited" })).status).toBe(200);
    expect((await queue(queued, "remove")).status).toBe(409);
    const second = (await (await send("second", randomUUID())).json()).queued;
    expect((await queue(second, "send")).status).toBe(409);
    expect((await answer()).status).toBe(200);
    expect((await history()).queue).toHaveLength(2);
    await Promise.all([finish(), finish()]);
    const pull = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(pull.prompts).toHaveLength(1);
    expect(pull.prompts[0].personActivity).toBe(false);
    expect(JSON.parse(pull.prompts[0].payload.prompt[0].text).message).toBe("edited");
    expect((await history()).queue).toEqual([second]);
    expect((await history()).messages.map((m: { text: string }) => m.text)).toEqual([text, "Verified", "edited"]);
    expect((await (await send("original", request)).json()).receipt.id).toBe(queued.id);
    expect((await send("edited", request)).status).toBe(409);
  });

  it("holds the whole queue when a turn ends during edit and rejects stale order and foreign mutations", async () => {
    const { answer, finish } = await running();
    const a = (await (await send("first", randomUUID())).json()).queued;
    const keyB = randomUUID();
    const b = (await (await send("second", keyB)).json()).queued;
    expect((await queue(b, "edit", { editing: true }, f.admin)).status).toBe(404);
    expect((await queue(b, "edit", { editing: true })).status).toBe(200);
    await answer(); await finish();
    expect((await queue(a, "send")).status).toBe(409);
    const editing = (await history()).queue[1];
    expect(editing).toMatchObject({ editing: true, revision: 2 });
    expect((await queue(editing, "edit", { text: "saved", editing: false })).status).toBe(200);
    await finish();
    const saved = (await history()).queue;
    expect(saved.map((q: { text: string }) => q.text)).toEqual(["first", "saved"]);
    expect((await queue(saved[1], "send")).status).toBe(409);
    expect((await queue(saved[1], "remove")).status).toBe(200);
    expect((await send("second", keyB)).status).toBe(409);
    expect((await queue(a, "send")).status).toBe(200);
    expect((await history()).queue).toEqual([]);
  });

  it.each(["project change", "source denial"])("lets the owner stop an active turn after %s without restoring access", async loss => {
    const { worker, config, answer, finish } = await running();
    const { queued } = await (await send("later", randomUUID())).json();
    const { revision } = await profile();
    const authorize = vi.spyOn(f.cp.routes.bots!, "authorize");
    if (loss === "project change") {
      await new CloudProjects(pool).update(f.organizationId, f.creator.id, projectId, {
        repositories: [{ repositoryId: "42", repository: "example/project", defaultBranch: "other" }],
      });
    } else {
      authorize.mockRejectedValue(new HttpError(403, "access_denied", "Source access denied."));
    }
    expect((await control("stop", revision, f.admin)).status).toBe(404);
    expect((await control("stop", revision - 1)).status).toBe(409);
    expect((await control("stop", revision)).status).toBe(200);
    expect(authorize).not.toHaveBeenCalled();
    const pull = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(pull).toMatchObject({ prompts: [], stops: [{ chatId: config.botParent.chatId }] });
    expect((await control("stop", revision)).status).toBe(409);
    const denied = loss === "project change" ? 409 : 403;
    expect((await f.call(path)).status).toBe(denied);
    expect((await answer()).status).toBe(denied);
    expect((await finish("cancelled")).status).toBe(200);
    expect((await queue(queued, "send")).status).toBe(denied);
    expect((await send("new", randomUUID())).status).toBe(denied);
    expect((await control("archive", revision + 1)).status).toBe(denied);
    expect((await pool.query("SELECT id FROM cloud_v2_bot_turns")).rowCount).toBe(1);
    if (loss === "source denial") {
      authorize.mockRestore();
      expect(await history()).toMatchObject({ queue: [queued], lifecycle: "active" });
      expect((await queue(queued, "send")).status).toBe(200);
      expect((await history()).messages.at(-1)).toMatchObject({ id: queued.id });
    }
  });

  it.each(["session", "membership"])("refuses Stop after the owner loses their %s", async loss => {
    const { id } = await running();
    const { revision } = await profile();
    if (loss === "session")
      await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE user_id=$1", [f.creator.id]);
    else
      await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]);
    expect((await control("stop", revision)).status).toBe(loss === "session" ? 401 : 404);
    expect((await pool.query("SELECT cancel_requested FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rows)
      .toEqual([{ cancel_requested: false }]);
  });

  it.each(["stop", "pause", "archive"])("%s preserves unsent work, invalidates stale commands and prevents automatic sends", async action => {
    const { answer, finish } = await running();
    const queued = (await (await send("later", randomUUID())).json()).queued;
    const revision = (await profile()).revision;
    expect((await control(action, revision, f.admin)).status).toBe(404);
    expect((await control(action, revision)).status).toBe(200);
    expect((await control(action, revision)).status).toBe(409);
    expect((await answer()).status).toBe(action === "pause" ? 200 : 409);
    await finish();
    if (action !== "stop") {
      expect((await send("blocked", randomUUID())).status).toBe(409);
      expect((await control(action === "archive" ? "restore" : "resume")).status).toBe(200);
    }
    await finish();
    expect(await history()).toMatchObject({ queue: [queued], lifecycle: "active" });
    expect((await pool.query("SELECT id FROM cloud_v2_bot_turns")).rowCount).toBe(1);
  });

  it.each(["stop", "pause", "archive"])("keeps a usage-limit resume out of the private chat after %s", async action => {
    const { id, config, finish } = await running();
    const queued = (await (await send("later", randomUUID())).json()).queued;
    expect((await control(action)).status).toBe(200);
    await finish("failed");
    const [{ state, person_stopped_at: stoppedAt }] = await parent();
    expect(state).toBe(action === "archive" ? "stopping" : "running");
    expect(stoppedAt !== null).toBe(action === "archive");
    await f.cp.store.transition(id, [state], "stopped");
    const lastStop = encodeURIComponent(stoppedAt?.toISOString() ?? "none");
    const prompt = f.prompt(randomUUID(), { chatId: config.botParent.chatId });
    const planned = await f.call(`/v1/cloud-v2/workspaces/${id}/prompts?lastStop=${lastStop}`, "POST", prompt);
    expect(planned.status).toBe(404);
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts?lastStop=none`, "POST", prompt)).status).toBe(201);
    expect((await parent())[0].state).toBe("stopped");
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rowCount).toBe(1);
    expect(await history()).toMatchObject({ queue: [queued], messages: [{ role: "user", text }] });
  });

  it("permanently deletes only the verified parent, its private queue and history", async () => {
    const { id } = await running();
    await send("later", randomUUID());
    expect((await control("delete")).status).toBe(200);
    expect((await f.call(path)).status).toBe(404);
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns")).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_queue")).rowCount).toBe(0);
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].state).toBe("deleting");
    await expect(f.cp.store.get(f.workspace.id, f.creator.id)).resolves.toMatchObject({ id: f.workspace.id });
  });

  it("distinguishes an unused Bot and a failed wake from a failed answer", async () => {
    const list = async () => (await (await f.call(root().split("/bots/")[0] + "/bots")).json()).bots[0];
    expect(await list()).toMatchObject({ hasRun: false, failureReason: null });
    expect(await profile()).toMatchObject({ hasRun: false });
    const { id, answer, finish } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect(await list()).toMatchObject({ hasRun: true, activity: "sleeping", failureReason: null });
    expect((await send("Wake up", randomUUID())).status).toBe(202);
    await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout',access_epoch=access_epoch+1
      WHERE id=$1`, [id]);
    for (const result of [await list(), await profile(), await history()])
      expect(result).toMatchObject({ activity: "failed", failureReason: "wake_failed", hasRun: true });
    expect((await history()).messages.at(-1)).toMatchObject({ status: "failed", failureReason: "wake_failed" });
    expect((await parent())[0].state).toBe("failed");
  });

  const retryWake = (retryMessageId: string, expectedRevision: number, user = f.creator) =>
    f.call(root() + "/recover", "POST", { expectedRevision, retryMessageId }, user);
  async function failWake(id: string, fence = true, code = "worker_boot_timeout") {
    await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code=$2,boat_sandbox_id='private-test-machine',
      access_epoch=access_epoch+$3 WHERE id=$1 AND state='starting'`, [id, code, fence ? 1 : 0]);
  }
  async function failedWake(fence = true, code?: string) {
    const { id, answer, finish } = await running();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    const request = randomUUID();
    const { receipt } = await (await send("Wake up", request)).json();
    const waiting = [];
    for (const message of ["First", "Second"]) waiting.push((await (await send(message, randomUUID())).json()).queued);
    await failWake(id, fence, code);
    const delivery = (await pool.query(`SELECT state,start_failed,payload IS NULL AS cleared FROM cloud_v2_prompt_outbox
      WHERE workspace_id=$1 AND user_message_id=$2`, [id, receipt.id])).rows[0];
    expect(delivery).toEqual({ state: fence ? "cancelled" : "queued", start_failed: fence, cleared: fence });
    const before = await history();
    expect(before).toMatchObject({ failureReason: "wake_failed", queue: waiting });
    expect(before.messages.at(-1)).toMatchObject({ id: receipt.id, text: "Wake up", failureReason: "wake_failed" });
    return { id, request, receipt, waiting, revision: (await profile()).revision };
  }

  it.each([true, false])("retries a failed wake once on the same machine through the answer (fenced %s)", async fence => {
    const { id, request, receipt, waiting, revision } = await failedWake(fence);
    expect((await history()).recovery).toBe("restart");
    const retry = () => retryWake(receipt.id, revision);
    expect((await Promise.all([retry(), retry()])).map(r => r.status).sort()).toEqual([200, 409]);
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
    expect(await (await send("Wake up", request)).json()).toEqual({ receipt });
    expect((await retry()).status).toBe(409);
    const { worker } = await bootParent(id);
    const pull = async () => (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const prompts = await pull();
    expect(prompts).toHaveLength(1);
    const [{ payload, deliveryId }] = prompts;
    expect(payload.userMessageId).toBe(receipt.id);
    expect(JSON.parse(payload.prompt[0].text)).toEqual({ instructions: "Cite line numbers", message: "Wake up" });
    const delivery = { userMessageId: receipt.id, deliveryId }, dispatchId = randomUUID();
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    expect(await (await worker("prompts/begin", { ...delivery, dispatchId })).json()).toMatchObject({ dispatch: true });
    expect((await worker("bot-reply", { ...delivery, chatId: payload.chatId, text: "Awake" })).status).toBe(200);
    expect((await worker("prompts/outcome", { userMessageId: receipt.id, dispatchId, state: "completed" })).status).toBe(200);
    expect((await retry()).status).toBe(409);
    expect(await pull()).toEqual([]);
    expect(await history()).toMatchObject({ queue: waiting, recovery: null, failureReason: null, messages: [
      { text }, { text: "Verified" }, { id: receipt.id, text: "Wake up", status: "answered" }, { text: "Awake" },
    ] });
  });

  it("keeps the same failed wake after a rollback or a second failed start", async () => {
    const { id, receipt, revision, waiting } = await failedWake();
    const before = await history();
    vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new HttpError(503, "unavailable", "Unavailable"));
    expect((await retryWake(receipt.id, revision)).status).toBe(503);
    expect(await history()).toEqual(before);
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    await failWake(id);
    expect(await history()).toMatchObject({ messages: before.messages, queue: waiting, recovery: "restart", failureReason: "wake_failed" });
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect((await retryWake(receipt.id, (await profile()).revision)).status).toBe(200);
  });

  it("rejects an older failed wake even with the current Bot revision", async () => {
    const { id, receipt, revision, waiting } = await failedWake();
    expect((await control("recover", revision)).status).toBe(200);
    await bootParent(id);
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await queue(waiting[0], "send")).status).toBe(200);
    await failWake(id);
    const current = (await profile()).revision;
    expect((await retryWake(receipt.id, current)).status).toBe(409);
    expect((await retryWake(waiting[0].id, current)).status).toBe(200);
  });

  it("refuses a failed wake retry for another owner, stale selection, injected text or unavailable model", async () => {
    const { id, receipt, revision } = await failedWake();
    const before = await history();
    expect((await retryWake(receipt.id, revision, f.admin)).status).toBe(404);
    expect((await retryWake(receipt.id, revision - 1)).status).toBe(409);
    expect((await retryWake(before.messages[0].id, revision)).status).toBe(409);
    const input = { retryMessageId: receipt.id, expectedRevision: revision };
    expect((await f.call(root() + "/recover", "POST", { ...input, text: "Different" })).status).toBe(400);
    expect((await f.call(root() + "/stop", "POST", input)).status).toBe(400);
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.creator.id]);
    expect((await retryWake(receipt.id, revision)).status).toBe(422);
    expect(await history()).toEqual(before);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]);
    expect((await retryWake(receipt.id, revision)).status).toBe(404);
    expect((await parent())[0]).toMatchObject({ id, state: "failed" });
  });

  it.each(["worker_boot_timeout", "sandbox_missing"])("plain recovery after %s keeps the failed wake readable without sending", async code => {
    const { id, receipt, revision, waiting } = await failedWake(false, code);
    if (code === "sandbox_missing") {
      expect((await history()).recovery).toBe("replace");
      expect((await retryWake(receipt.id, revision)).status).toBe(409);
    }
    expect((await control("recover", revision)).status).toBe(200);
    const target = (await parent()).find(row => row.state !== "deleting");
    expect(target.id === id).toBe(code !== "sandbox_missing");
    const { worker } = await bootParent(target.id);
    expect((await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts).toEqual([]);
    expect((await history()).messages.at(-1)).toMatchObject({ id: receipt.id, text: "Wake up" });
    expect((await history()).queue).toEqual(waiting);
  });

  async function firstStartFailure(fence = true) {
    const { receipt } = await (await send()).json();
    const { queued } = await (await send("Wait for me", randomUUID())).json();
    const { workspace_id: id } = (await pool.query("SELECT workspace_id FROM cloud_v2_bot_turns WHERE id=$1", [receipt.id])).rows[0];
    const failed = await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout',
      access_epoch=access_epoch+$2 WHERE id=$1 AND state='creating' AND running_at IS NULL`, [id, fence ? 1 : 0]);
    expect(failed.rowCount).toBe(1);
    return { id, receipt, queued, revision: (await profile()).revision };
  }

  it("plain Recover after the first start fails keeps both messages without sending either", async () => {
    const { id, receipt, queued, revision } = await firstStartFailure();
    expect(await history()).toMatchObject({ recovery: "replace", hasRun: false, queue: [queued] });
    expect((await control("recover", revision)).status).toBe(200);
    const fresh = (await parent()).find(row => row.id !== id);
    const { worker } = await bootParent(fresh.id);
    expect((await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts).toEqual([]);
    expect(await history()).toMatchObject({ messages: [{ id: receipt.id, text }], queue: [queued] });
  });

  it.each([true, false])("retries the first start once through the answer and holds the queue (fenced %s)", async fence => {
    const { id, receipt, queued, revision } = await firstStartFailure(fence);
    const page = await history();
    expect(page).toMatchObject({ recovery: "replace", failureReason: "start_failed", hasRun: false,
      messages: [{ id: receipt.id, text, status: "failed", failureReason: "start_failed" }], queue: [queued] });
    expect((await retryWake(queued.id, revision)).status).toBe(409);
    expect((await retryWake(receipt.id, revision, f.admin)).status).toBe(404);
    const retry = () => retryWake(receipt.id, revision);
    const attempts = await Promise.all([retry(), retry()]);
    expect(attempts.map(result => result.status).sort()).toEqual([200, 409]);
    expect(await (await send()).json()).toEqual({ receipt });
    const machines = await parent();
    const fresh = machines.filter(row => row.id !== id);
    expect(fresh).toHaveLength(1);
    const { worker } = await bootParent(fresh[0].id);
    const pull = async () => (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const prompts = await pull();
    expect(prompts).toHaveLength(1);
    const [{ payload, deliveryId }] = prompts;
    expect(payload.userMessageId).toBe(receipt.id);
    expect(JSON.parse(payload.prompt[0].text).message).toBe(text);
    const delivery = { userMessageId: receipt.id, deliveryId }, dispatchId = randomUUID();
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    expect(await (await worker("prompts/begin", { ...delivery, dispatchId })).json()).toMatchObject({ dispatch: true });
    expect((await worker("bot-reply", { ...delivery, chatId: payload.chatId, text: "Ready" })).status).toBe(200);
    expect((await worker("prompts/outcome", { userMessageId: receipt.id, dispatchId, state: "completed" })).status).toBe(200);
    expect((await retry()).status).toBe(409);
    expect(await pull()).toEqual([]);
    expect(await history()).toMatchObject({ messages: [{ id: receipt.id, text, status: "answered" }, { text: "Ready" }],
      queue: [queued], failureReason: null });
  });

  it("rolls a project-free first start retry back and can retry another failed setup with the same message", async () => {
    const base = root().split("/bots/")[0] + "/bots";
    const created = await f.call(base, "POST", { name: "New", agent: "cursor", model: "default",
      avatar: { version: 1, type: "cog", color: "#59d2c4", shading: "plastic", glowColor: "#9fe8ff" },
    }, f.creator, { "Idempotency-Key": randomUUID() });
    const bot = (await created.json()).bot;
    path = base + "/" + bot.id + "/messages";
    const { id, receipt, queued, revision } = await firstStartFailure();
    const before = await history();
    vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new HttpError(503, "unavailable", "Unavailable"));
    expect((await retryWake(receipt.id, revision)).status).toBe(503);
    expect(await history()).toEqual(before);
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    const next = (await pool.query("SELECT workspace_id FROM cloud_v2_bot_turns WHERE id=$1", [receipt.id])).rows[0].workspace_id;
    expect(next).not.toBe(id);
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',access_epoch=access_epoch+1 WHERE id=$1", [next]);
    expect(await history()).toMatchObject({ failureReason: "start_failed", messages: before.messages, queue: [queued] });
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect((await retryWake(receipt.id, (await profile()).revision)).status).toBe(200);
    expect((await (await send()).json()).receipt).toEqual(receipt);
  });

  it("retains the Stop check on its own message when another message arrives before acknowledgement", async () => {
    const { worker } = await running();
    const { revision } = await profile();
    expect((await control("stop", revision)).status).toBe(200);
    expect((await send("Next", randomUUID())).status).toBe(202);
    expect((await control("stop", revision)).status).toBe(409);
    const [stop] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).stops;
    const cursor = async () => (await (await f.call(root() + "/events")).json()).cursor;
    const before = await cursor();
    expect((await history()).messages).toMatchObject([{ stopPending: true }, { text: "Next", status: "working" }]);
    expect((await worker("prompts/stop-ack", stop)).status).toBe(200);
    expect(await cursor()).not.toBe(before);
    expect((await history()).messages).toMatchObject([{ status: "cancelled" }, { text: "Next", status: "working" }]);
  });

  it("clears the Stop check when the turn ends even if the acknowledgement is lost", async () => {
    const { finish } = await running();
    expect((await control("stop")).status).toBe(200);
    expect((await finish("cancelled")).status).toBe(200);
    const page = await history();
    expect(page).toMatchObject({ activity: "idle", messages: [{ text, status: "cancelled" }] });
    expect(page.messages[0]).not.toHaveProperty("stopPending");
  });

  it("reports an unconfirmed Stop until the worker acknowledges it and rejects a late answer", async () => {
    const { worker, answer, finish } = await running();
    const revision = (await profile()).revision;
    const list = async () => (await (await f.call(root().split("/bots/")[0] + "/bots")).json()).bots[0];
    expect((await control("stop", revision)).status).toBe(200);
    expect((await control("stop", revision)).status).toBe(409);
    expect((await answer()).status).toBe(409);
    const [stop] = (await (await worker("prompts/pull", { waitMs: 0 })).json()).stops;
    const cursor = async () => (await (await f.call(root() + "/events")).json()).cursor;
    const before = await cursor();
    for (const entry of [await list(), await profile(), await history()]) expect(entry.activity).toBe("working");
    expect((await history()).messages).toMatchObject([{ text, status: "working", stopPending: true }]);
    expect((await worker("prompts/stop-ack", stop)).status).toBe(200);
    expect(await cursor()).not.toBe(before);
    expect(await history()).toMatchObject({ activity: "idle", messages: [{ text, status: "cancelled" }] });
    expect((await history()).messages[0]).not.toHaveProperty("stopPending");
    expect((await answer()).status).toBe(409);
    expect((await finish("cancelled")).status).toBe(200);
    expect((await send("New request", randomUUID())).status).toBe(202);
    expect((await control("stop", revision)).status).toBe(409);
    expect((await history()).messages.at(-1)).toMatchObject({ text: "New request", status: "working" });
  });

  it("allows the running request to finish after Pause, keeps the queue and starts nothing on Resume", async () => {
    const { worker, answer, finish } = await running();
    const { queued } = await (await send("Later", randomUUID())).json();
    expect((await control("pause")).status).toBe(200);
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    expect(await history()).toMatchObject({ lifecycle: "paused", queue: [queued],
      messages: [{ text, status: "answered" }, { text: "Verified" }] });
    expect((await send("Another", randomUUID())).status).toBe(409);
    expect((await control("resume")).status).toBe(200);
    expect((await finish()).status).toBe(200);
    expect((await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts).toEqual([]);
    expect((await history()).queue).toEqual([queued]);
  });

  it("offers no machine recovery for a failed turn on a healthy parent", async () => {
    const { finish } = await running();
    expect((await finish("failed")).status).toBe(200);
    expect(await history()).toMatchObject({ activity: "failed", failureReason: null, hasRun: true, recovery: null, messages: [{ status: "failed" }] });
    expect((await control("recover")).status).toBe(409);
    expect((await parent())[0].state).toBe("running");
  });

  it("updates the activity cursor when an unanswered turn is followed by machine loss", async () => {
    const { id, finish } = await running();
    expect((await finish("failed")).status).toBe(200);
    const cursor = async () => (await (await f.call(root() + "/events")).json()).cursor;
    const before = await cursor();
    expect(before).toMatch(/^[a-f0-9]{64}$/);
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',error_code='sandbox_missing' WHERE id=$1", [id]);
    expect(await history()).toMatchObject({ activity: "failed", recovery: "replace" });
    expect(await cursor()).not.toEqual(before);
  });

  it("offers recovery only for an eligible failure while active", async () => {
    const { id } = await running();
    await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='github_access_required',
      boat_sandbox_id='private-test-machine',running_at=now() WHERE id=$1`, [id]);
    expect(await history()).toMatchObject({ activity: "failed", recovery: null });
    expect((await control("recover")).status).toBe(409);
    expect((await control("pause")).status).toBe(200);
    await pool.query("UPDATE cloud_v2_workspaces SET error_code='sandbox_missing' WHERE id=$1", [id]);
    expect(await history()).toMatchObject({ lifecycle: "paused", recovery: null });
    expect((await control("recover")).status).toBe(409);
    expect((await control("resume")).status).toBe(200);
    expect(await history()).toMatchObject({ lifecycle: "active", recovery: "replace" });
  });

  it("replaces only a missing machine on explicit recovery, preserving history and rejecting a stale boot", async () => {
    const { answer, finish, id } = await running();
    expect((await answer()).status).toBe(200);
    await finish();
    const before = await history();
    expect((await control("recover")).status).toBe(409);
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',error_code='sandbox_missing' WHERE id=$1", [id]);
    expect(await history()).toMatchObject({ activity: "failed", recovery: "replace" });
    expect((await send("No automatic replacement", randomUUID())).status).toBe(409);
    const revision = (await profile()).revision;
    const results = await Promise.all([control("recover", revision), control("recover", revision)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await history()).toMatchObject({ messages: before.messages, recovery: null });
    expect((await answer()).ok).toBe(false);
    const hosts = await parent();
    expect(hosts).toHaveLength(2);
    const fresh = hosts.find(w => w.id !== id);
    expect(fresh.state).toBe("creating");
    expect((await pool.query("SELECT id FROM cloud_v2_bot_turns")).rowCount).toBe(1);
    expect((await send("Next", randomUUID())).status).toBe(202);
    const turns = (await pool.query("SELECT ordinal,workspace_id FROM cloud_v2_bot_turns ORDER BY ordinal")).rows;
    expect(turns).toEqual([{ ordinal: 1, workspace_id: id }, { ordinal: 2, workspace_id: fresh.id }]);
  });

  it("restores a paused profile with no machine, and never allocates compute for metadata", async () => {
    expect(await history()).toMatchObject({ activity: "idle", recovery: null });
    for (const action of ["pause", "archive", "restore"]) expect((await control(action)).status).toBe(200);
    expect(await profile()).toMatchObject({ lifecycle: "paused", activity: "idle", revision: 4 });
    expect((await control("resume")).status).toBe(200);
    expect(await parent()).toHaveLength(0);
    expect((await control("delete")).status).toBe(200);
    expect((await f.call(root())).status).toBe(404);
  });

  it("advances once on a batched completion and reconciles its replay without an extra prompt", async () => {
    const { answer, batch, id } = await running();
    const queued = (await (await send("batch", randomUUID())).json()).queued;
    expect((await answer()).status).toBe(200);
    for (let i = 0; i < 2; i++) expect((await batch()).status).toBe(200);
    expect((await history()).queue).toEqual([]);
    expect((await pool.query("SELECT user_message_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY sequence", [id]))
      .rows.map(row => row.user_message_id)).toEqual([expect.any(String), queued.id]);
  });

  it("keeps a rolled back dispatch editable and retries a committed completion on the same receipt", async () => {
    const { answer, finish } = await running();
    const queued = (await (await send("retry", randomUUID())).json()).queued;
    await answer();
    const fail = vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new Error("unavailable"));
    expect((await finish()).status).toBe(500);
    expect((await history()).queue).toEqual([queued]);
    fail.mockRestore();
    expect((await finish()).status).toBe(200);
    const sent = await history();
    expect(sent.messages.at(-1)).toMatchObject({ id: queued.id, text: "retry" });
    expect(sent.queue).toEqual([]);
  });

  it.each(["failed", "interrupted", "cancelled", "completed"])("holds follow-ups after %s without a delivered answer", async outcome => {
    const { finish } = await running();
    const queued = (await (await send("later", randomUUID())).json()).queued;
    expect((await finish(outcome)).status).toBe(200);
    const result = await history();
    expect(result.queue).toEqual([queued]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].status).toBe(outcome === "completed" ? "failed" : outcome);
    const sends = await Promise.all([queue(queued, "send"), queue(queued, "send")]);
    expect(sends.map(r => r.status)).toEqual([200, 200]);
    expect((await history()).messages).toHaveLength(2);
  });

  it.each(["session", "account", "membership", "project", "model"])("holds queued text after loss of %s authority", async loss => {
    const { answer, finish } = await running();
    await send("later", randomUUID());
    await answer();
    const { revision } = await profile();
    if (loss === "session") await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE user_id=$1", [f.creator.id]);
    if (loss === "account") await pool.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [f.creator.id]);
    if (loss === "membership") await pool.query("UPDATE organization_members SET authorization_revision=authorization_revision+1 WHERE user_id=$1", [f.creator.id]);
    if (loss === "project") await new CloudProjects(pool).update(f.organizationId, f.creator.id, projectId, {
      repositories: [{ repositoryId: "42", repository: "example/project", defaultBranch: "other" }],
    });
    if (loss === "model") await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.creator.id]);
    await finish();
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns")).rowCount).toBe(1);
    expect((await pool.query("SELECT message FROM cloud_v2_bot_queue WHERE message IS NOT NULL")).rows).toEqual([{ message: "later" }]);
    if (loss === "project") {
      expect((await control("pause", revision)).status).toBe(409);
      expect((await f.call(root(), "PATCH", { expectedRevision: revision, name: "Changed" })).status).toBe(409);
    }
  });

  it("will not stop, replace or delete a workspace carrying a different binding", async () => {
    const { id } = await running();
    await pool.query("UPDATE cloud_v2_bots SET parent_workspace_id=$1", [f.workspace.id]);
    for (const action of ["stop", "recover", "delete"]) expect((await control(action)).status).toBe(409);
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].state).toBe("running");
    expect((await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state).toBe("starting");
  });

  it("bounds the serialized queue on both insert and edit, preserving the original on refusal", async () => {
    await running();
    const large = "\u0001".repeat(32_768); // escaped as six ASCII bytes on the wire
    for (let i = 0; i < 10; i++) expect((await send(large, randomUUID())).status).toBe(202);
    const { queued } = await (await send("small", randomUUID())).json();
    const retry = randomUUID();
    expect((await send(large, retry)).status).toBe(409);
    expect((await queue(queued, "edit", { text: large })).status).toBe(409);
    const saved = (await history()).queue;
    expect(Buffer.byteLength(JSON.stringify(saved))).toBeLessThan(2 * 1024 * 1024);
    expect(saved.at(-1)).toEqual(queued);
    expect((await queue(saved[0], "remove")).status).toBe(200);
    expect((await send(large, retry)).status).toBe(202);
  });

  it.each(["preparing", "allocating"])("archives during initial boot (%s) without starting a machine or losing the queue", async stage => {
    await send();
    const queued = (await (await send("later", randomUUID())).json()).queued;
    const [host] = await parent();
    expect(host.state).toBe("creating");
    if (stage === "allocating") await f.cp.store.baseWaitOver(host.id);
    expect((await control("archive")).status).toBe(200);
    expect((await parent())[0].state).toBe(stage === "allocating" ? "deleting" : "failed");
    expect(await history()).toMatchObject({ lifecycle: "archived", recovery: null, queue: [queued], messages: [{ status: "cancelled" }] });
    expect((await queue(queued, "edit", { text: "attempt" })).status).toBe(409);
    expect((await control("restore")).status).toBe(200);
    expect((await parent()).map(row => row.id)).toEqual([host.id]);
    expect((await control("recover")).status).toBe(200);
    expect((await history()).queue).toEqual([queued]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns")).rowCount).toBe(1);
  });

  it("uses in-place recovery for a recoverable worker failure without a second machine or automatic send", async () => {
    const { id } = await running();
    const queued = (await (await send("next", randomUUID())).json()).queued;
    await pool.query(`UPDATE cloud_v2_workspaces SET state='failed',error_code='worker_boot_timeout',
      boat_sandbox_id='private-test-machine',running_at=now() WHERE id=$1`, [id]);
    expect(await history()).toMatchObject({ activity: "failed", recovery: "restart" });
    expect((await retryWake((await history()).messages[0].id, (await profile()).revision)).status).toBe(409);
    expect((await control("recover")).status).toBe(200);
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
    expect((await history()).recovery).toBeNull();
    expect((await history()).queue).toEqual([queued]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns")).rowCount).toBe(1);
  });

  it("reports a lost machine during dispatch without replaying a pending request on replacement", async () => {
    const { id } = await running();
    const queued = (await (await send("next", randomUUID())).json()).queued;
    await pool.query("UPDATE cloud_v2_workspaces SET state='failed',error_code='sandbox_missing' WHERE id=$1", [id]);
    expect(await history()).toMatchObject({ activity: "failed", messages: [{ status: "failed" }] });
    expect((await control("recover")).status).toBe(200);
    expect((await history()).queue).toEqual([queued]);
    expect((await pool.query("SELECT 1 FROM cloud_v2_prompt_outbox WHERE workspace_id<>$1", [id])).rowCount).toBe(0);
  });

  it("never routes a private queue mutation with malformed input or actor scope", async () => {
    await running();
    const queued = (await (await send("pending", randomUUID())).json()).queued;
    for (const patch of [{}, { text: "" }, { editing: 2 }, { text: "a\0b" }, { text: "new", ownerUserId: f.creator.id }])
      expect((await queue(queued, "edit", patch)).status).toBe(400);
    expect((await queue(queued, "send", {}, f.viewer)).status).toBe(404);
    expect((await f.call(root() + "/pause", "POST", { expectedRevision: 1, action: "stop" })).status).toBe(400);
    expect((await history()).queue).toEqual([queued]);
  });

  it("fences a delayed Stop against an advanced turn and does not extend the machine input deadline", async () => {
    const { id, answer, finish } = await running();
    const key = randomUUID();
    const queued = (await (await send("next", key)).json()).queued;
    const before = await profile();
    const clock = async () => (await pool.query("SELECT machine_person_activity_at::text AS at FROM cloud_v2_workspaces WHERE id=$1", [id])).rows[0].at;
    const sentAt = await clock();
    await answer();
    expect((await finish()).status).toBe(200);
    expect((await control("stop", before.revision)).status).toBe(409);
    expect(await clock()).toBe(sentAt);
    expect((await history()).messages.at(-1)).toMatchObject({ id: queued.id, status: "working" });
    expect((await (await f.call(root().split("/bots/")[0] + "/bots")).json()).bots[0])
      .toMatchObject({ lifecycle: "active", activity: "working", revision: (await profile()).revision });
  });

  it("reports a sleeping Bot without waking on list, history or profile reads", async () => {
    const { id, answer, finish } = await running();
    await answer(); await finish();
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await profile()).activity).toBe("sleeping");
    expect((await history()).activity).toBe("sleeping");
    expect((await (await f.call(root().split("/bots/")[0] + "/bots")).json()).bots[0].activity).toBe("sleeping");
    expect((await parent())[0].state).toBe("stopped");
  });

  it("blocks ordinary connection tickets and chat edits even for the parent owner", async () => {
    const { id, config } = await start();
    const scope = { userId: f.creator.id, organizationId: f.organizationId };
    await expect(f.cp.store.issueToken({ workspaceId: id, userId: scope.userId, kind: "connect", ttlMs: 60_000 }))
      .rejects.toMatchObject({ status: 404 });
    await expect(f.cp.store.chatEdits.apply(scope, id, config.botParent.chatId, { title: "Changed" }, async () => {}))
      .rejects.toMatchObject({ status: 404 });
    await expect(f.cp.store.get(f.workspace.id, scope.userId)).resolves.toMatchObject({ id: f.workspace.id });
    await expect(f.cp.store.issueToken({ workspaceId: f.workspace.id, userId: scope.userId, kind: "connect", ttlMs: 60_000 }))
      .resolves.toBeDefined();
  });

  it("withholds pending work if the selected project changes before the worker pulls", async () => {
    const { worker, id } = await start();
    await new CloudProjects(pool).update(f.organizationId, f.creator.id, projectId, {
      repositories: [{ repositoryId: "42", repository: "example/project", defaultBranch: "other" }],
    });
    const pulled = await worker("prompts/pull", { waitMs: 0 });
    expect(pulled.status).toBe(200);
    expect((await pulled.json()).prompts).toHaveLength(0);
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rows)
      .toEqual([{ state: "failed" }]);
  });

  it("gives only a capable worker the parent assignment and the selected login", async () => {
    await f.login(f.creator, "claude");
    const { id, config, worker } = await start();
    expect(Object.keys(config.agents)).toEqual(["cursor"]);
    expect(config.botParent).toEqual({ chatId: expect.any(String), fast: true });
    for (const key of ["api", "localCommands", "notifyUser", "mcpServers", "environment", "githubPullRequests", "githubUserTokens", "codeReview"])
      expect(config[key]).toBeUndefined();
    expect((await worker("github-token", { purpose: "gh" })).status).toBe(403);
    const token = await f.cp.store.rotateWorkerToken(id), boot = randomUUID();
    const old = await f.worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) }, { boot, token });
    expect(old.status).toBe(409);
  });

  it("accepts only the active delivery, retains its reply and file asleep, and wakes once on a follow-up", async () => {
    const { id, worker } = await start();
    const batch = await (await worker("prompts/pull", { waitMs: 0 })).json();
    const [{ payload, deliveryId }] = batch.prompts;
    const { userMessageId, chatId } = payload;
    const delivery = { userMessageId, deliveryId };
    const answer = { ...delivery, chatId, text: "See line 22", file: { name: "report.md", markdown: "# Diagnosis" } };
    const reply = (body = answer) => worker("bot-reply", body);
    expect((await reply()).status).toBe(409);
    expect((await worker("prompts/ack", delivery)).status).toBe(200);
    const dispatchId = randomUUID();
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).status).toBe(200);
    expect((await reply({ ...answer, deliveryId: randomUUID() })).status).toBe(409);
    expect((await reply({ ...answer, chatId: randomUUID() })).status).toBe(409);
    expect((await reply({ ...answer, file: { name: "../report.md", markdown: "bad" } })).status).toBe(400);
    const results = await Promise.all([reply(), reply()]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect((await reply({ ...answer, text: "Overwrite" })).status).toBe(409);
    expect((await worker("prompts/outcome", { userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    expect((await parent())[0].state).toBe("stopping");
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await send()).status).toBe(202);
    const history = await (await f.call(path)).json();
    expect(history.messages).toEqual([
      expect.objectContaining({ text, role: "user", status: "answered" }),
      expect.objectContaining({ text: answer.text, role: "bot", file: { name: answer.file.name, id: userMessageId } }),
    ]);
    expect(JSON.stringify(history)).not.toMatch(/Cite line numbers|deliveryId|Diagnosis/);
    const file = path + "/" + userMessageId + "/file";
    expect(await (await f.call(file)).json()).toEqual(answer.file);
    expect((await f.call(file, "GET", undefined, f.admin)).status).toBe(404);
    expect((await parent())[0].state).toBe("stopped");
    const followup = randomUUID();
    const accepted = await Promise.all([send("Check again", followup), send("Check again", followup)]);
    expect(accepted.map(r => r.status)).toEqual([202, 202]);
    expect((await parent()).map(w => w.state)).toEqual(["starting"]);
    const rows = await pool.query("SELECT chat_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id]);
    expect(rows.rows.map(r => r.chat_id)).toEqual([chatId, chatId]);
    expect((await reply()).ok).toBe(false);
  });

  it("authorizes lifecycle preparation through the Bot even though ordinary workspace access is closed", async () => {
    expect((await send()).status).toBe(202);
    const [{ id }] = await parent();
    const claimed = (await f.cp.store.claimPending(10, 60_000)).find(w => w.id === id)!;
    expect(claimed?.botParent?.chatId).toBeDefined();
    await expect(f.cp.lifecycle!["deps"].authorizeWorkspace!(claimed)).resolves.toBeUndefined();
    await new CloudProjects(pool).update(f.organizationId, f.creator.id, projectId, {
      repositories: [{ repositoryId: "42", repository: "example/project", defaultBranch: "other" }],
    });
    await expect(f.cp.lifecycle!["deps"].authorizeWorkspace!(claimed)).rejects.toMatchObject({ status: 409 });
    expect((await send()).status).toBe(409);
    expect((await f.call(path)).status).toBe(409);
  });

  it("rolls back the parent when first prompt admission fails and lets the same key retry", async () => {
    const enqueue = vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new Error("fixture failure"));
    expect((await send()).status).toBe(500);
    expect(await parent()).toHaveLength(0);
    enqueue.mockRestore();
    expect((await send()).status).toBe(202);
    expect(await parent()).toHaveLength(1);
  });

  it("keeps delivery disabled and rechecks the connection before allocating a machine", async () => {
    f.cp.routes.promptOutbox = false;
    expect((await send()).status).toBe(409);
    f.cp.routes.promptOutbox = true;
    await pool.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.creator.id]);
    expect((await send()).status).toBe(422);
    expect(await parent()).toHaveLength(0);
  });

  it("rejects malformed, misdirected and unauthorized sends with no durable side effects", async () => {
    for (const value of [{ text: "" }, { text, permissionMode: "bypass" }, { text, chatId: randomUUID() }, { text: "a\0b" }])
      expect((await f.call(path, "POST", value, f.creator, { "Idempotency-Key": key })).status).toBe(400);
    expect((await f.call(path, "POST", { text }, f.creator)).status).toBe(400);
    for (const actor of [f.viewer, f.admin, f.outsider])
      expect((await f.call(path, "POST", { text }, actor, { "Idempotency-Key": key })).status).toBe(404);
    expect(await parent()).toHaveLength(0);
  });

  it.each(["cursor", "claude"] as const)("resumes a %s session across worker boots with private tools", { timeout: 45_000 }, async agent => {
    if (agent === "claude") {
      const { id } = await f.login(f.creator, agent);
      const model = "claude-haiku-5-5";
      await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, agent, { expectedRevision: 1, credentialId: id,
        credentialRevision: 1, models: [model], consent: "zeros-managed" });
      path = await createBot(agent, model, false);
    }
    // Load the independently deployed worker only in this integration test.
    const source = (file: string) => new URL("../../../../apps/cloud-worker/src/" + file, import.meta.url).href;
    const { CloudWorker } = await import(source("worker.ts"));
    const { HybridTransport } = await import(source("hybrid-transport.ts"));
    const { FakeDriver } = await import(source("__tests__/worker-fixtures.ts"));
    const drivers: InstanceType<typeof FakeDriver>[] = [];
    expect((await send()).status).toBe(202);
    const [{ id }] = await parent();
    const directory = await mkdtemp(join(tmpdir(), "bot-conversation-"));
    const checkoutPath = join(directory, "project"), tokenFile = join(directory, "token");
    const bootWorker = async () => {
      await writeFile(tokenFile, await f.cp.store.rotateWorkerToken(id), { mode: 0o600 });
      const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: id, tokenFile, port: 0,
        runtimeSha256: "b".repeat(64), publicKeys: f.workerPublicKeys,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const response = await f.app.fetch(request);
          if (!response.ok || !/\/(hello|config)$/.test(new URL(request.url).pathname)) return response;
          // The test's checkout replaces only the VM filesystem path.
          const body = await response.json();
          body.config.workspace.checkoutPath = checkoutPath;
          return Response.json(body);
        },
      });
      const worker = new CloudWorker({ directory: join(directory, "state"), transport, homeDirectory: directory,
        prepareCheckout: async () => ({ createdBranch: true }), workspaceServices: { watch: false },
        drivers: { [agent]: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
      worker.start();
      return worker;
    };
    let worker: InstanceType<typeof CloudWorker> | undefined;
    try {
      await mkdir(checkoutPath);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: checkoutPath, stdio: "ignore" });
      git("init", "--initial-branch=main");
      await writeFile(join(checkoutPath, "readme.txt"), "timeout = 30");
      git("add", "readme.txt");
      git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-m", "Initial");
      for (const [index, question] of [text, "Recheck"].entries()) {
        if (index) {
          await worker!.dispose();
          worker = undefined;
          await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
          await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
          expect((await (await f.call(path)).json()).messages).toHaveLength(2);
          expect((await parent())[0].state).toBe("stopped");
          expect((await send(question, randomUUID())).status).toBe(202);
          expect((await parent())[0].state).toBe("starting");
        }
        worker = await bootWorker();
        await expect.poll(() => drivers[index]?.prompts.length, { timeout: 10_000 }).toBe(1);
        const driver = drivers[index]!;
        expect(JSON.parse(driver.prompts[0][0].text)).toEqual({ instructions: "Cite line numbers", message: question });
        const server = driver.opened.mcpServers.zeros_workspace;
        const client = new Client({ name: "bot-test", version: "1" });
        try {
          await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
            fetch: nativeFetch, requestInit: { headers: server.headers },
          }));
          const read = await client.callTool({ name: "ReadProjectFile", arguments: { repository: "example/project", path: "readme.txt" } });
          expect(JSON.stringify(read.content)).toContain("timeout = 30");
          const reply = () => client.callTool({ name: "ReplyToOwner", arguments: {
            text: "30 seconds", file: { name: "readme.md", markdown: "Line 1" },
          } });
          for (const result of await Promise.all([reply(), reply()])) expect(result.isError).not.toBe(true);
        } finally { await client.close(); }
        driver.complete();
        await expect.poll(async () => (await pool.query(`SELECT 1 FROM cloud_v2_prompt_outbox
          WHERE workspace_id=$1 AND state='completed'`, [id])).rowCount, { timeout: 10_000 }).toBe(index + 1);
        const { messages } = await (await f.call(path)).json();
        expect(messages).toHaveLength((index + 1) * 2);
        expect(messages.at(-1)).toMatchObject({ text: "30 seconds", role: "bot", file: { name: "readme.md" } });
      }
      expect(drivers[1].opened.nativeSessionId).toBe("native-" + drivers[0].opened.sessionId);
    } finally {
      await worker?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
