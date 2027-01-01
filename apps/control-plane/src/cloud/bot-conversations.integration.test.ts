import { createServer } from "node:http";
import { createRequire } from "node:module";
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
import * as handoff from "./bot-handoff.js";
import { readBotAgents } from "./bot-options.js";
import { CloudV2PromptOutbox } from "./prompt-outbox.js";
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

  it("advertises model and agent changes with or without a project", async () => {
    const options = `/v1/cloud-v2/organizations/${f.organizationId}/bots/options`;
    expect(await (await f.call(options)).json()).toEqual({ agents: expect.any(Array), modelChange: true, agentChange: true });
    expect(await (await f.call(options + "?projectId=" + projectId)).json()).toMatchObject({
      agents: expect.any(Array), modelChange: true, agentChange: true, projectId,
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
    const summarize = () => worker("bot-reply", { ...followUp, chatId, text: "Summary", file: { name: "summary.md", markdown: "Notes" } });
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

    // A report in a replacement chat can quote the previous machine only when context travels with it.
    await pool.query("UPDATE cloud_v2_bot_turns SET workspace_id=gen_random_uuid(),chat_id=gen_random_uuid() WHERE id=$1", [followUp.userMessageId]);
    const summary = path + "/" + followUp.userMessageId + "/file";
    auth.mockRejectedValue(new HttpError(403, "access_denied", "Access denied"));
    expect((await f.call(summary)).status).toBe(403);
    auth.mockImplementation(permitted);
    expect((await f.call(summary)).status).toBe(200);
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
    return { ...boot, answer, finish, batch, delivery };
  }

  const normal = { agent: "cursor", model: "default", effort: null, fast: true };
  const other = { ...normal, model: "grok-4.7", effort: "high" };
  const models = (allowed = ["default", other.model]) => pool.query(`UPDATE cloud_agent_organization_connections SET models=$3
    WHERE org_id=$1 AND owner_user_id=$2 AND provider='cursor'`, [f.organizationId, f.creator.id, allowed]);
  const chosen = (message: string, choice: typeof normal | typeof other, request = randomUUID()) =>
    f.call(path, "POST", { text: message, choice }, f.creator, { "Idempotency-Key": request });

  it.each(["creating", "starting", "stopping"].flatMap(state => [false, true].map(fastChange => ({ state, fastChange }))))(
    "dispatches on a moving machine ($state, Fast change $fastChange)", async ({ state, fastChange }) => {
      await models();
      let id: string;
      if (state === "creating") {
        expect((await send()).status).toBe(202);
        id = (await parent())[0].id;
        expect((await control("stop")).status).toBe(200);
      } else {
        const active = await running();
        id = active.id;
        expect((await active.answer()).status).toBe(200);
        expect((await active.finish()).status).toBe(200);
        await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
        if (state === "starting") {
          await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
          expect((await send("Wake", randomUUID())).status).toBe(202);
          expect((await control("stop")).status).toBe(200);
        }
      }
      expect(await parent()).toMatchObject([{ id, state }]);
      const boot = randomUUID();
      const early = state === "starting" && fastChange ? await f.cp.store.rotateWorkerToken(id) : null;
      if (early) expect(await f.cp.store.beginWorkerHello(early, boot)).toBeTruthy();
      const key = randomUUID();
      const post = () => chosen("Next", fastChange ? { ...normal, fast: false } : other, key);
      let response = await post();
      if (state === "creating" && fastChange) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: { code: "bot_waking", message: "Wait until the Bot is awake." } });
        expect((await history()).messages).toHaveLength(1);
        await bootParent(id);
        response = await post();
      }
      expect(response.status).toBe(202);
      const { receipt } = await response.json();
      if (early) {
        expect(await f.cp.store.acceptWorkerHello(early, boot)).toBeNull();
        const pull = await f.worker("prompts/pull", { waitMs: 0 }, { boot, token: early, features: f.features + ",bot-parent-v1,agent-interactions-v1" });
        if (pull.ok) expect((await pull.json()).prompts).toEqual([]);
      }
      if (state === "stopping" || fastChange) {
        expect(await parent()).toMatchObject([{ id, state: "stopping" }]);
        await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
        await new CloudV2PromptOutbox(pool).wakePending();
        expect(await parent()).toMatchObject([{ id, state: "starting" }]);
      }
      const fresh = await bootParent(id);
      expect(fresh.config.botParent.fast).toBe(!fastChange);
      expect((await (await fresh.worker("prompts/pull", { waitMs: 0 })).json()).prompts)
        .toMatchObject([{ payload: { userMessageId: receipt.id, model: fastChange ? normal.model : other.model } }]);
    });

  it.each([false, true])("accepts a new choice after Stop without losing either request (Fast change %s)", async fastChange => {
    await models();
    const { id, answer, finish, worker } = await running();
    expect((await control("stop")).status).toBe(200);
    expect((await history()).messages[0].stopPending).toBe(true);
    const choice = fastChange ? { ...normal, fast: false } : other;
    const response = await chosen("Later", choice);
    expect(response.status).toBe(202);
    const { receipt } = await response.json();
    expect(await profile()).toMatchObject(choice);
    expect((await answer()).ok).toBe(false);
    const delayed = await worker("prompts/pull", { waitMs: 0 });
    if (delayed.ok) expect((await delayed.json()).prompts).toEqual([]);
    let next = worker;
    if (fastChange) {
      expect(await parent()).toMatchObject([{ id, state: "stopping" }]);
      await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
      await new CloudV2PromptOutbox(pool).wakePending();
      expect((await finish()).ok).toBe(false);
      const fresh = await bootParent(id);
      expect(fresh.config.botParent.fast).toBe(false);
      expect((await history()).messages[0]).not.toHaveProperty("stopPending");
      next = fresh.worker;
    } else {
      expect((await history()).messages[0].stopPending).toBe(true);
      expect((await finish("cancelled")).status).toBe(200);
    }
    const batch = await (await next("prompts/pull", { waitMs: 0 })).json();
    expect(batch.prompts).toMatchObject([{ payload: { userMessageId: receipt.id, model: choice.model } }]);
    expect((await answer()).ok).toBe(false);
    const page = await history();
    expect(page.messages).toMatchObject([{ status: "cancelled", text }, { id: receipt.id, text: "Later" }]);
    expect(page.messages[0]).not.toHaveProperty("stopPending");
    expect((await pool.query("SELECT state FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 AND user_message_id<>$2", [id, receipt.id])).rows[0].state)
      .toBe("cancelled");
  });

  const haiku = { agent: "claude", model: "claude-haiku-5-5", effort: null, fast: false };
  async function connectClaude() {
    const { id } = await f.login(f.creator, "claude");
    await f.vault.setOrganizationConnection(f.creator.id, f.organizationId, "claude", { expectedRevision: 1, credentialId: id,
      credentialRevision: 1, models: [haiku.model], consent: "zeros-managed" });
  }

  async function completeStop(id: string) {
    expect(await parent()).toMatchObject([{ id, state: "stopping" }]);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    await new CloudV2PromptOutbox(pool).wakePending();
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
  }

  it.each([false, true])("keeps the same agent's chat and exact prompt (handoff enabled %s)", async enabled => {
    if (!enabled) f.cp.routes.bots!.agentChange = false;
    const earlier = vi.spyOn(handoff, "earlierAgent"), build = vi.spyOn(handoff, "previousTurns");
    const { worker, config, answer, finish } = await running();
    const message = 'Check "again"\n<unchanged>';
    const { queued } = await (await chosen(message, normal)).json();
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toMatchObject([{ payload: { userMessageId: queued.id, chatId: config.botParent.chatId, agentId: normal.agent } }]);
    expect(prompts[0].payload.prompt).toEqual([{ type: "text", text: JSON.stringify({ instructions: "Cite line numbers", message }) }]);
    expect(build).not.toHaveBeenCalled();
    if (!enabled) expect(earlier).not.toHaveBeenCalled();
  });

  it("checks access before handing a held message to a replacement agent with Send now", async () => {
    await connectClaude();
    await models();
    const { id, answer, finish } = await running();
    const { queued } = await (await chosen("Next", other)).json();
    await models(["default"]);
    await answer();
    await finish();
    const [held] = (await history()).queue;
    expect(held).toMatchObject({ id: queued.id, blockedReason: "model_unavailable" });
    const build = vi.spyOn(handoff, "previousTurns");
    const verify = vi.spyOn(f.cp.routes.bots!, "authorize");
    verify.mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await queue(held, "send", { choice: haiku })).status).toBe(403);
    expect(build).not.toHaveBeenCalled();
    expect((await history()).queue).toEqual([held]);
    expect((await queue(held, "send", { choice: haiku })).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
    await completeStop(id);
    const { worker } = await bootParent(id);
    build.mockClear();
    verify.mockRejectedValueOnce(new HttpError(503, "github_unavailable", "Try again"));
    expect((await worker("prompts/pull", { waitMs: 0 })).status).toBe(503);
    expect(build).not.toHaveBeenCalled();
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0, held: [] })).json();
    expect(prompts).toMatchObject([{ payload: { agentId: "claude", userMessageId: held.id } }]);
    expect(build).toHaveBeenCalledTimes(1);
    expect(JSON.parse(prompts[0].payload.prompt[0].text).message).toContain('"bot":"Verified"');
  });

  it("hands a queued conversation there and back on one machine with private fresh sessions", async () => {
    await connectClaude();
    const { id, worker, finish, answer, config, delivery, boot, token } = await running();
    const first = (await (await chosen("Second", haiku)).json()).queued;
    const back = (await (await chosen("Third", normal)).json()).queued;
    expect(first.choice).toEqual(haiku);
    expect((await worker("bot-reply", { ...delivery, chatId: config.botParent.chatId, text: "Verified",
      file: { name: "plan.md", markdown: "Private body" } })).status).toBe(200);
    expect((await finish()).status).toBe(200);
    expect((await finish()).ok).toBe(true);
    const oldConfig = await f.worker("config", undefined, { boot, token, method: "GET",
      features: f.features + ",bot-parent-v1,agent-interactions-v1,prompt-activity-v1" });
    expect(oldConfig.ok).toBe(false);
    await completeStop(id);
    expect((await answer()).ok).toBe(false);
    const chats = new Set([config.botParent.chatId]);
    for (const [item, choice, prior] of [[first, haiku, "Cursor"], [back, normal, "Claude"]] as const) {
      const fresh = await bootParent(id);
      expect(Object.keys(fresh.config.agents)).toEqual([choice.agent]);
      const { chatId } = fresh.config.botParent;
      expect(chats.has(chatId)).toBe(false);
      chats.add(chatId);
      const { prompts } = await (await fresh.worker("prompts/pull", { waitMs: 0 })).json();
      expect(prompts).toMatchObject([{ payload: { chatId, agentId: choice.agent, userMessageId: item.id } }]);
      const prompt = JSON.parse(prompts[0].payload.prompt[0].text);
      expect(prompt.message).toContain(`<context_handoff from="${prior}">`);
      expect(prompt.message).toContain('{"user":"Check the timeout","bot":"Verified","file":"plan.md"}');
      if (item === first) expect(prompt.message).toContain('{"file":"plan.md","markdown":"Private body"}');
      else {
        expect(prompt.message).not.toContain("Private body");
        expect(prompt.message).toContain('{"file":"next.md","markdown":"Latest report"}');
      }
      expect(prompt.message.endsWith("User message:\n" + item.text)).toBe(true);
      if (item === back) expect(prompt.message).toContain('{"user":"Second","bot":"Reply","file":"next.md"}');
      const info = { deliveryId: prompts[0].deliveryId, userMessageId: item.id }, dispatchId = randomUUID();
      await fresh.worker("prompts/ack", info);
      expect((await fresh.worker("prompts/begin", { ...info, dispatchId })).status).toBe(200);
      expect((await fresh.worker("bot-reply", { ...info, chatId, text: "Reply",
        ...(item === first ? { file: { name: "next.md", markdown: "Latest report" } } : {}) })).status).toBe(200);
      expect((await fresh.worker("prompts/outcome", { userMessageId: item.id, dispatchId, state: "completed" })).status).toBe(200);
      if (item === first) await completeStop(id);
    }
    const page = await history();
    expect(page.messages.map((m: { text: string }) => m.text)).toEqual([text, "Verified", "Second", "Reply", "Third", "Reply"]);
    expect(page.queue).toEqual([]);
    expect(JSON.stringify(page)).not.toContain("context_handoff");
    expect(await (await f.call(path + "/" + delivery.userMessageId + "/file")).json()).toMatchObject({ name: "plan.md", markdown: "Private body" });
    expect((await pool.query("SELECT 1 FROM cloud_v2_bot_turns WHERE handoff IS NOT NULL")).rowCount).toBe(0);
  });

  it("rechecks access, keeps the original handoff on a failed wake and ignores repeated sends", async () => {
    await connectClaude();
    const { id, answer, finish } = await running();
    await answer();
    await finish();
    const key = randomUUID();
    const { receipt } = await (await chosen("Second", haiku, key)).json();
    expect(receipt.id).toBeTruthy();
    const saved = async () => (await pool.query("SELECT handoff FROM cloud_v2_bot_turns WHERE id=$1", [receipt.id])).rows[0].handoff;
    const original = await saved();
    expect(original).toBeTruthy();
    await completeStop(id);
    await failWake(id);
    const revision = (await profile()).revision;
    const auth = vi.spyOn(f.cp.routes.bots!, "authorize").mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await retryWake(receipt.id, revision)).status).toBe(403);
    expect(await saved()).toBe(original);
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    expect(await saved()).toBe(original);
    expect((await (await chosen("Second", haiku, key)).json()).receipt.id).toBe(receipt.id);
    const { worker } = await bootParent(id);
    auth.mockRejectedValueOnce(new HttpError(503, "github_unavailable", "Try again"));
    expect((await worker("prompts/pull", { waitMs: 0 })).status).toBe(503);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0, held: [] })).json();
    expect(prompts).toHaveLength(1);
    expect(JSON.parse(prompts[0].payload.prompt[0].text).message).toContain('{"user":"Check the timeout","bot":"Verified"}');
  });

  it.each(["Stop", "Recover", "refusal"])("keeps handing over until the new chat answers after %s", async action => {
    await connectClaude();
    const { id, answer, finish } = await running();
    await answer();
    await finish();
    expect((await chosen("No answer", haiku)).status).toBe(202);
    await completeStop(id);
    let next;
    if (action === "Recover") {
      const { queued } = await (await chosen("Continue", haiku)).json();
      await failWake(id);
      expect((await control("recover")).status).toBe(200);
      expect((await queue(queued, "send")).status).toBe(200);
    } else {
      if (action === "Stop") expect((await control("stop")).status).toBe(200);
      else {
        next = await bootParent(id);
        vi.spyOn(f.cp.routes.bots!, "authorize").mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
        expect((await (await next.worker("prompts/pull", { waitMs: 0 })).json()).prompts).toEqual([]);
      }
      expect((await chosen("Continue", haiku)).status).toBe(202);
    }
    const { worker } = next ?? await bootParent(id);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toHaveLength(1);
    const message = JSON.parse(prompts[0].payload.prompt[0].text).message;
    expect(message).toContain('{"user":"Check the timeout","bot":"Verified"}');
    expect(message.endsWith("User message:\nContinue")).toBe(true);
    expect((await history()).messages.map((m: { text: string }) => m.text)).toEqual([text, "Verified", "No answer", "Continue"]);
  });

  it("builds a held handoff only after the preceding answer arrives", async () => {
    await connectClaude();
    const { id, answer, finish } = await running();
    const { queued } = await (await chosen("Next", haiku)).json();
    expect((await control("pause")).status).toBe(200);
    await answer();
    await finish();
    expect((await control("resume")).status).toBe(200);
    const verify = vi.spyOn(f.cp.routes.bots!, "authorize");
    verify.mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await queue(queued, "send")).status).toBe(403);
    expect(await profile()).toMatchObject(normal);
    expect((await history()).queue).toEqual([queued]);
    expect((await queue(queued, "send")).status).toBe(200);
    const stored = (await pool.query(`SELECT t.handoff,p.payload FROM cloud_v2_bot_turns t JOIN cloud_v2_prompt_outbox p
      ON p.workspace_id=t.workspace_id AND p.user_message_id=t.id::text WHERE t.id=$1`, [queued.id])).rows[0];
    expect(JSON.stringify(stored)).not.toMatch(/Verified|context_handoff/);
    await completeStop(id);
    const { worker } = await bootParent(id);
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(JSON.parse(prompts[0].payload.prompt[0].text).message).toContain('{"user":"Check the timeout","bot":"Verified"}');
  });

  it("refuses to retry a changed handoff without consuming the failed delivery", async () => {
    await connectClaude();
    const { id, answer, finish } = await running();
    await answer();
    await finish();
    const { receipt } = await (await chosen("Question", haiku)).json();
    await completeStop(id);
    await failWake(id);
    const revision = (await profile()).revision;
    await pool.query("UPDATE cloud_v2_bot_turns SET file_name='notes.md',file_markdown='Different' WHERE workspace_id=$1 AND ordinal=1", [id]);
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect(await history()).toMatchObject({ failureReason: "wake_failed" });
    await pool.query("UPDATE cloud_v2_bot_turns SET file_name=NULL,file_markdown=NULL WHERE workspace_id=$1 AND ordinal=1", [id]);
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
  });

  it("can redirect an unstarted delivery to another agent without including it twice", async () => {
    await connectClaude();
    const { id, receipt, revision, waiting } = await failedWake();
    const retry = () => f.call(root() + "/recover", "POST", { retryMessageId: receipt.id, expectedRevision: revision, choice: haiku });
    const build = vi.spyOn(handoff, "previousTurns");
    vi.spyOn(f.cp.routes.bots!, "authorize").mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await retry()).status).toBe(403);
    expect(build).not.toHaveBeenCalled();
    expect((await history()).queue).toEqual(waiting);
    expect((await retry()).status).toBe(200);
    expect(build).toHaveBeenCalledTimes(1);
    expect((await retry()).status).toBe(409);
    const { worker } = await bootParent(id);
    const turn = await beginNext(worker);
    expect(turn.payload).toMatchObject({ agentId: "claude", userMessageId: receipt.id });
    expect(JSON.parse(turn.payload.prompt[0].text).message.match(/Wake up/g)).toHaveLength(1);
    expect((await history()).queue).toEqual(waiting);
    expect((await turn.answer()).status).toBe(200);
    expect((await turn.finish("completed")).status).toBe(200);
    expect((await history()).queue).toEqual(waiting.slice(1));
    await completeStop(id);
    expect((await beginNext((await bootParent(id)).worker)).payload).toMatchObject({ agentId: "cursor", userMessageId: waiting[0].id });
  });

  it("locks two windows in order, saves their choices and replays the original receipt", async () => {
    await models();
    const { id } = await profile(), request = randomUUID();
    const holder = await pool.connect();
    const waiting = (blocker: number, query: string) => vi.waitFor(async () => {
      const { rows } = await pool.query(`SELECT pid FROM pg_stat_activity
        WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))
          AND query LIKE $2`, [blocker, query]);
      expect(rows).toHaveLength(1);
      return rows[0].pid;
    }, { timeout: 3000 });
    const requests: Promise<Response>[] = [];
    try {
      await holder.query("BEGIN");
      const { rows } = await holder.query("SELECT pg_backend_pid() AS pid FROM cloud_v2_bots WHERE id=$1 FOR KEY SHARE", [id]);
      requests.push(chosen("First", other, request));
      const leader = await waiting(rows[0].pid, "%FROM cloud_v2_bots WHERE id=%FOR UPDATE");
      requests.push(chosen("Second", normal));
      // A concurrent first send locks the organization before attempting to provision.
      await waiting(leader, "%FROM organizations%FOR UPDATE");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await Promise.allSettled(requests);
    }
    const [a, b] = await Promise.all(requests);
    expect(a.status).toBe(202);
    const first = await a.json();
    expect(await b.json()).toMatchObject({ queued: { text: "Second", choice: normal } });
    expect(await (await chosen("First", other, request)).json()).toEqual(first);
    expect((await chosen("First", normal, request)).status).toBe(409);
    expect(await profile()).toMatchObject(other);
    expect(await history()).toMatchObject({ messages: [{ choice: other }], queue: [{ choice: normal }] });
  });

  it("dispatches different saved choices in order after edits, including an older window", async () => {
    await models();
    const { worker, answer, finish, id } = await running();
    const key = randomUUID();
    const first = (await (await chosen("Later", other, key)).json()).queued;
    expect(first).toMatchObject({ choice: other });
    expect((await chosen("Later", normal, key)).status).toBe(409);
    expect((await queue(first, "edit", { text: "Edited" })).status).toBe(200);
    const second = (await (await send("Last", randomUUID())).json()).queued;
    expect(second.choice).toEqual(normal);
    expect(await profile()).toMatchObject(normal);
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    for (const [item, choice, message] of [[first, other, "Edited"], [second, normal, "Last"]] as const) {
      expect(await parent()).toMatchObject([{ id, state: "running" }]);
      expect(await profile()).toMatchObject(choice);
      const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
      expect(prompts).toHaveLength(1);
      const { payload, deliveryId } = prompts[0];
      expect(payload).toMatchObject({ userMessageId: item.id, model: choice.model });
      expect(JSON.parse(payload.prompt[0].text).message).toBe(message);
      const userMessageId = item.id, dispatchId = randomUUID();
      await worker("prompts/ack", { deliveryId, userMessageId });
      expect((await worker("prompts/begin", { userMessageId, deliveryId, dispatchId })).status).toBe(200);
      expect((await worker("bot-reply", { deliveryId, userMessageId, chatId: payload.chatId, text: "OK" })).status).toBe(200);
      expect((await worker("prompts/outcome", { userMessageId, dispatchId, state: "completed" })).status).toBe(200);
    }
    expect((await history()).queue).toEqual([]);
    expect((await (await chosen("Later", other, key)).json()).receipt.id).toBe(first.id);
  });

  it("holds an unavailable choice until Send now explicitly replaces it", async () => {
    await models();
    const { answer, finish } = await running();
    const first = (await (await chosen("First", other)).json()).queued;
    const second = (await (await send("Last", randomUUID())).json()).queued;
    expect((await queue(first, "send", { choice: normal })).status).toBe(409);
    await models(["default"]);
    await answer();
    await finish();
    const page = await history();
    expect(page.queue).toMatchObject([{ ...first, blockedReason: "model_unavailable" }, second]);
    expect((await queue(first, "send")).status).toBe(422);
    expect((await queue(first, "send", { choice: normal })).status).toBe(200);
    expect(await history()).toMatchObject({ queue: [second], messages: [{}, {}, { text: "First", choice: normal }] });
  });

  it("uses the original choice without a restart when the model is unchanged", async () => {
    const { answer, finish, id } = await running();
    await answer();
    await finish();
    expect((await chosen("Again", normal)).status).toBe(202);
    expect(await parent()).toMatchObject([{ id, state: "running" }]);
    expect(await history()).not.toHaveProperty("switching");
  });

  it("restarts for Fast only after completion, fencing the previous worker", async () => {
    const { answer, finish, worker, id } = await running();
    const next = (await (await chosen("Next", { ...normal, fast: false })).json()).queued;
    expect(await parent()).toMatchObject([{ id, state: "running" }]);
    expect((await answer()).status).toBe(200);
    expect((await finish()).status).toBe(200);
    expect(await parent()).toMatchObject([{ id, state: "stopping", bot_parent: { fast: false } }]);
    const delayed = await worker("prompts/pull", { waitMs: 0 });
    if (delayed.ok) expect((await delayed.json()).prompts).toEqual([]);
    expect((await pool.query("SELECT wake_after_stop FROM cloud_v2_prompt_outbox WHERE user_message_id=$1", [next.id])).rows)
      .toEqual([{ wake_after_stop: true }]);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    expect((await worker("prompts/pull", { waitMs: 0 })).ok).toBe(false);
    expect((await answer()).ok).toBe(false);
    await new CloudV2PromptOutbox(pool).wakePending();
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
    const fresh = await bootParent(id);
    expect(fresh.config.botParent.fast).toBe(false);
    expect((await (await fresh.worker("prompts/pull", { waitMs: 0 })).json()).prompts)
      .toMatchObject([{ payload: { userMessageId: next.id } }]);
  });

  it.each(["wake", "setup"].flatMap(failure => [true, false].map(offered => ({ failure, offered }))))(
    "retries a failed $failure with a replacement choice, then sends what waits with its own (offered $offered)", async ({ failure, offered }) => {
    const { receipt, revision } = failure === "wake" ? await failedWake() : await firstStartFailure();
    const [next, ...later] = (await history()).queue;
    await models(offered ? undefined : [other.model]);
    if (!offered) expect((await retryWake(receipt.id, revision)).status).toBe(422);
    const retry = () => f.call(root() + "/recover", "POST", { retryMessageId: receipt.id, expectedRevision: revision, choice: other });
    expect((await retry()).status).toBe(200);
    expect((await retry()).status).toBe(409);
    const { worker } = await bootParent(await currentMachine());
    const turn = await beginNext(worker);
    expect(turn.payload).toMatchObject({ userMessageId: receipt.id, agentId: "cursor", model: other.model, effort: "high" });
    expect((await turn.answer()).status).toBe(200);
    expect((await history()).queue).toEqual([next, ...later]);
    expect((await turn.finish("completed")).status).toBe(200);
    if (!offered) {
      expect((await history()).queue).toEqual([{ ...next, blockedReason: "model_unavailable" }, ...later]);
      return;
    }
    expect((await beginNext(worker)).payload).toMatchObject({ userMessageId: next.id, model: normal.model });
    expect((await history()).queue).toEqual(later);
  });

  it("rolls back a legacy server retiring a queued choice without delivering it", async () => {
    const { id, config } = await running();
    const queued = (await (await send("Later", randomUUID())).json()).queued;
    const bot = await profile();
    await pool.query("UPDATE cloud_v2_bot_queue SET choice=$2 WHERE id=$1",
      [queued.id, { agent: "cursor", model: "default", effort: null, fast: true }]);
    await expect(withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true)", [f.creator.id, f.organizationId]);
      await tx.query("UPDATE cloud_v2_bot_queue SET message=NULL WHERE id=$1", [queued.id]);
      await tx.query(`INSERT INTO cloud_v2_bot_turns (bot_id,id,ordinal,request_id,workspace_id,chat_id,profile_revision,message)
        VALUES ($1,$2,2,'legacy',$3,$4,1,'Later')`, [bot.id, queued.id, id, config.botParent.chatId]);
    })).rejects.toMatchObject({ code: "42501" });
    expect(await history()).toMatchObject({ queue: [{ id: queued.id, text: "Later" }] });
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

  it.each(["user", "idle_stop", "worker_silent", null])("only treats an owner's Stop as closed for selection (%s)", async cause => {
    const { id } = await running();
    expect((await control("stop")).status).toBe(200);
    if (cause !== "user") await pool.query("UPDATE cloud_v2_prompt_outbox SET cancel_cause=$2 WHERE workspace_id=$1", [id, cause]);
    const bot = await profile();
    const change = withSystemTx(pool, async tx => {
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),set_config('app.bot_model_change',$3,true)",
        [f.creator.id, f.organizationId, bot.id + ":" + bot.revision]);
      return (await tx.query("UPDATE cloud_v2_bots SET fast=false,revision=revision+1 WHERE id=$1", [bot.id])).rowCount;
    });
    if (cause === "user") expect(await change).toBe(1);
    else await expect(change).rejects.toMatchObject({ code: "42501" });
  });

  it.each([
    ...["missing", "deleted", "failed", "foreign", "deleting", "archived"].map(state => ({ state, change: "agent" })),
    ...["creating", "starting", "stopping", "pending"].flatMap(state =>
      ["agent", "fast", "model"].map(change => ({ state, change }))),
  ])("checks a $state machine under the application role before changing $change", async ({ state, change }) => {
    expect((await send()).status).toBe(202);
    const [{ id }] = await parent();
    const bot = await profile();
    if (state !== "pending")
      await pool.query("UPDATE cloud_v2_prompt_outbox SET state='cancelled',terminal_at=now() WHERE workspace_id=$1", [id]);
    if (state === "missing" || state === "foreign") {
      await pool.query("UPDATE cloud_v2_bots SET parent_workspace_id=$1 WHERE id=$2",
        [state === "foreign" ? f.workspace.id : randomUUID(), bot.id]);
    } else if (state === "archived") {
      await pool.query("UPDATE cloud_v2_workspaces SET state='stopped',archived_at=now() WHERE id=$1", [id]);
    } else {
      await pool.query("UPDATE cloud_v2_workspaces SET state=$2 WHERE id=$1", [id, state === "pending" ? "running" : state]);
    }
    const write = withSystemTx(pool, async tx => {
      expect((await tx.query("SELECT current_user")).rows[0].current_user).toBe("zeros_app");
      await tx.query("SELECT set_config('app.user_id',$1,true),set_config('app.bot_org_id',$2,true),set_config('app.bot_model_change',$3,true)",
        [f.creator.id, f.organizationId, bot.id + ":" + bot.revision]);
      return (await tx.query(`UPDATE cloud_v2_bots SET agent=$2,model=$3,effort=NULL,fast=$4,
        revision=revision+1,updated_at=now() WHERE id=$1`, [bot.id, change === "agent" ? "claude" : bot.agent,
        change === "model" ? "grok-4.7" : bot.model, change === "fast" ? !bot.fast : bot.fast])).rowCount;
    });
    if (["missing", "deleted", "failed", "starting", "stopping"].includes(state) || (state === "creating" && change === "model"))
      expect(await write).toBe(1);
    else await expect(write).rejects.toMatchObject({ code: "42501" });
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

  it.each([null, "support_admin"])("leaves a queued message untouched after the owner becomes %s", async role => {
    const { answer, finish } = await running();
    const { queued } = await (await send("queued", randomUUID())).json();
    expect((await answer()).status).toBe(200);
    const conversations = f.cp.routes.bots!.conversations!;
    const real = conversations.advance.bind(conversations);
    const advance = vi.spyOn(conversations, "advance").mockResolvedValue(undefined);
    expect((await finish()).status).toBe(200);
    expect(advance).toHaveBeenCalledOnce();
    await pool.query("UPDATE users SET staff_role=$1 WHERE id=$2", [role, f.creator.id]);
    await real(advance.mock.calls[0]![0]);
    expect((await send("new")).status).toBe(404);
    expect((await queue(queued, "send")).status).toBe(404);
    expect((await pool.query("SELECT id FROM cloud_v2_bot_queue WHERE message IS NOT NULL")).rows).toEqual([{ id: queued.id }]);
  });

  it.each([null, "support_admin"])("does not wake a stopped Bot for a former engineer (%s)", async role => {
    await models();
    const { id } = await running();
    expect((await control("stop")).status).toBe(200);
    expect((await chosen("Later", { ...normal, fast: false })).status).toBe(202);
    expect(await parent()).toMatchObject([{ id, state: "stopping" }]);
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    await pool.query("UPDATE users SET staff_role=$1 WHERE id=$2", [role, f.creator.id]);
    const outbox = new CloudV2PromptOutbox(pool);
    await outbox.wakePending();
    expect(await parent()).toMatchObject([{ id, state: "stopped" }]);
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [f.creator.id]);
    await outbox.wakePending();
    expect(await parent()).toMatchObject([{ id, state: "starting" }]);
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
  const armed = async () => (await pool.query("SELECT advance_after FROM cloud_v2_bots WHERE id=$1", [root().split("/").at(-1)])).rows[0].advance_after;
  const currentMachine = async () => (await parent()).find(row => row.state !== "deleting").id;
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

  it.each([true, false])("retries a failed wake once on the same machine, then sends what waits in order (fenced %s)", async fence => {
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
    expect(await pull()).toEqual([]);
    expect((await history()).queue).toEqual(waiting);
    for (let i = 0; i < 2; i++)
      expect((await worker("prompts/outcome", { userMessageId: receipt.id, dispatchId, state: "completed" })).status).toBe(200);
    expect((await retry()).status).toBe(409);
    const first = await beginNext(worker);
    expect(first.payload.userMessageId).toBe(waiting[0].id);
    expect(await history()).toMatchObject({ queue: [waiting[1]], recovery: null, failureReason: null, messages: [
      { text }, { text: "Verified" }, { id: receipt.id, text: "Wake up", status: "answered" }, { text: "Awake" },
      { id: waiting[0].id, text: "First", status: "working" },
    ] });
    await first.answer();
    await first.finish("completed");
    expect((await beginNext(worker)).payload.userMessageId).toBe(waiting[1].id);
    expect((await history()).queue).toEqual([]);
  });

  it("keeps the same failed wake after a rollback or a second failed start", async () => {
    const { id, receipt, revision, waiting: [first, second] } = await failedWake();
    // Saving an edit after the failure holds the queue until the next explicit action.
    expect((await queue(first, "edit", { text: "Changed" })).status).toBe(200);
    const before = await history(), waiting = before.queue;
    expect(waiting).toMatchObject([{ id: first.id, text: "Changed" }, second]);
    vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new HttpError(503, "unavailable", "Unavailable"));
    expect((await retryWake(receipt.id, revision)).status).toBe(503);
    expect(await history()).toEqual(before);
    expect(await armed()).toBeNull();
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    expect(await armed()).toBe(receipt.id);
    await failWake(id);
    expect(await history()).toMatchObject({ messages: before.messages, queue: waiting, recovery: "restart", failureReason: "wake_failed" });
    expect((await retryWake(receipt.id, revision)).status).toBe(409);
    expect((await retryWake(receipt.id, (await profile()).revision)).status).toBe(200);
    const { worker } = await bootParent(id), turn = await beginNext(worker);
    expect(turn.payload.userMessageId).toBe(receipt.id);
    await turn.answer();
    await turn.finish("completed");
    const { payload } = await beginNext(worker);
    expect(payload.userMessageId).toBe(first.id);
    expect(JSON.parse(payload.prompt[0].text).message).toBe("Changed");
    expect((await history()).queue).toEqual([second]);
  });

  it.each(["wake", "setup"].flatMap(failure => ["failure", "stop", "pause", "edit", "lost access"].map(cause => ({ failure, cause }))))(
    "leaves what waits to the owner when a retried $failure ends with $cause", async ({ failure, cause }) => {
    const { receipt, revision } = failure === "wake" ? await failedWake() : await firstStartFailure();
    if (cause === "edit") expect((await queue((await history()).queue[0], "edit", { editing: true })).status).toBe(200);
    let waiting = (await history()).queue;
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    expect(await armed()).toBe(receipt.id);
    const { worker } = await bootParent(await currentMachine()), turn = await beginNext(worker);
    expect(turn.payload.userMessageId).toBe(receipt.id);
    if (cause === "stop" || cause === "pause") expect((await control(cause)).status).toBe(200);
    if (cause !== "failure") expect((await turn.answer()).status).toBe(cause === "stop" ? 409 : 200);
    if (cause === "lost access")
      vi.spyOn(f.cp.routes.bots!, "authorize").mockRejectedValueOnce(new HttpError(403, "access_denied", "Access denied"));
    expect((await turn.finish(cause === "failure" ? "failed" : cause === "stop" ? "cancelled" : "completed")).status).toBe(200);
    expect((await history()).queue).toEqual(waiting);
    if (cause === "pause") expect((await control("resume")).status).toBe(200);
    if (cause === "edit") {
      expect((await queue(waiting[0], "edit", { editing: false })).status).toBe(200);
      waiting = (await history()).queue;
    }
    expect((await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts).toEqual([]);
    expect((await queue(waiting[0], "send")).status).toBe(200);
    expect((await beginNext(worker)).payload.userMessageId).toBe(waiting[0].id);
    expect((await history()).queue).toEqual(waiting.slice(1));
  });

  it("leaves nothing to stop after a retried wake when no message waits", async () => {
    const { id, receipt, revision, waiting } = await failedWake();
    for (const item of waiting) expect((await queue(item, "remove")).status).toBe(200);
    expect((await retryWake(receipt.id, revision)).status).toBe(200);
    expect(await armed()).toBeNull();
    const { worker } = await bootParent(id), turn = await beginNext(worker);
    await turn.answer();
    await turn.finish("completed");
    expect((await control("stop")).status).toBe(409);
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

  it.each([true, false])("retries the first start once through the answer, then sends what waits (fenced %s)", async fence => {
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
    expect(await pull()).toEqual([]);
    expect((await history()).queue).toEqual([queued]);
    expect((await worker("prompts/outcome", { userMessageId: receipt.id, dispatchId, state: "completed" })).status).toBe(200);
    expect((await retry()).status).toBe(409);
    expect((await beginNext(worker)).payload.userMessageId).toBe(queued.id);
    expect(await history()).toMatchObject({ messages: [{ id: receipt.id, text, status: "answered" }, { text: "Ready" },
      { id: queued.id, text: "Wait for me", status: "working" }], queue: [], failureReason: null });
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
    expect(await armed()).toBe(receipt.id);
    expect((await history()).queue).toEqual([queued]);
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

  const retry = (id: string, user = f.creator) => f.call(path + "/" + id + "/retry", "POST", {}, user);

  it.each(["failed", "interrupted", "completed"])("retries an unanswered %s once ahead of a waiting choice", async state => {
    await models();
    const { delivery, worker, finish, answer } = await running();
    const original = delivery.userMessageId;
    const queued = (await (await chosen("Follow up", other)).json()).queued;
    expect((await finish(state)).ok).toBe(true);
    expect(await history()).toMatchObject({ retryMessageId: original, queue: [queued] });
    expect((await f.call(path, "GET", undefined, f.viewer)).status).toBe(404);
    expect((await retry(original, f.viewer)).status).toBe(404);
    // Both windows must see the failed attempt before either commits.
    const options = f.cp.routes.bots!.options;
    let arrivals = 0;
    const barrier = vi.spyOn(f.cp.routes.bots!, "options").mockImplementation(async (...args) => {
      arrivals++;
      await vi.waitFor(() => expect(arrivals).toBe(2));
      return options(...args);
    });
    const attempts = await Promise.all([retry(original), retry(original)]);
    barrier.mockRestore();
    expect(attempts.map(response => response.status)).toEqual([202, 202]);
    const { receipt } = await attempts[0].json();
    expect(await attempts[1].json()).toEqual({ receipt });
    expect(receipt.id).not.toBe(original);
    expect((await (await send()).json()).receipt.id).toBe(original);
    expect(await history()).toMatchObject({ retryMessageId: null, queue: [queued],
      messages: [{ id: original, text, choice: normal, status: "working" }] });
    const pull = async () => (await (await worker("prompts/pull", { waitMs: 0 })).json()).prompts;
    const pending = await pull();
    expect(pending).toMatchObject([{ payload: { userMessageId: receipt.id } }]);
    const next = { deliveryId: pending[0].deliveryId, userMessageId: receipt.id }, dispatchId = randomUUID();
    expect((await worker("prompts/ack", next)).ok).toBe(true);
    expect((await worker("prompts/begin", { ...next, dispatchId })).ok).toBe(true);
    expect((await answer()).ok).toBe(false);
    expect((await finish()).ok).toBe(true);
    expect(await pull()).toEqual([]);
    expect((await worker("bot-reply", { ...next, chatId: pending[0].payload.chatId, text: "Verified" })).ok).toBe(true);
    expect(await pull()).toEqual([]);
    expect((await worker("prompts/outcome", { userMessageId: receipt.id, dispatchId, state: "completed" })).ok).toBe(true);
    expect(await pull()).toMatchObject([{ payload: { userMessageId: queued.id, model: other.model } }]);
    expect(await (await retry(original)).json()).toEqual({ receipt });
    expect(await history()).toMatchObject({ retryMessageId: null, queue: [],
      messages: [{ id: original, status: "answered" }, { text: "Verified" }, { id: queued.id, choice: other }] });
  });

  async function beginNext(worker: Awaited<ReturnType<typeof bootParent>>["worker"]) {
    const { prompts } = await (await worker("prompts/pull", { waitMs: 0 })).json();
    expect(prompts).toHaveLength(1);
    const { deliveryId, payload } = prompts[0], dispatchId = randomUUID();
    const delivery = { deliveryId, userMessageId: payload.userMessageId };
    expect((await worker("prompts/ack", delivery)).ok).toBe(true);
    expect((await worker("prompts/begin", { ...delivery, dispatchId })).ok).toBe(true);
    return { payload, finish: (state: string) => worker("prompts/outcome", { userMessageId: payload.userMessageId, dispatchId, state }),
      answer: () => worker("bot-reply", { ...delivery, chatId: payload.chatId, text: "Done",
        file: { name: "report.md", markdown: "Saved" } }) };
  }

  it("keeps the first bubble through a second failure with a waiting message and a report", async () => {
    const { worker, delivery, finish } = await running();
    const original = delivery.userMessageId, first = (await history()).messages[0];
    const waiting = (await (await send("Next", randomUUID())).json()).queued;
    await finish("failed");
    const fail = vi.spyOn(f.cp.store.prompts, "enqueue").mockRejectedValueOnce(new Error("offline"));
    expect((await retry(original)).status).toBe(500);
    fail.mockRestore();
    expect(await history()).toMatchObject({ messages: [{ id: original, status: "failed" }], retryMessageId: original });
    const second = (await (await retry(original)).json()).receipt;
    const a = await beginNext(worker);
    expect((await a.finish("failed")).ok).toBe(true);
    expect(await history()).toMatchObject({ retryMessageId: second.id, queue: [waiting],
      messages: [{ id: original, createdAt: first.createdAt, status: "failed" }] });
    expect(await (await retry(original)).json()).toEqual({ receipt: second });
    const third = (await (await retry(second.id)).json()).receipt;
    const b = await beginNext(worker);
    expect(b.payload.userMessageId).toBe(third.id);
    expect(await history()).toMatchObject({ retryMessageId: null, messages: [{ id: original, status: "working" }] });
    expect((await b.answer()).ok).toBe(true);
    expect((await b.finish("completed")).ok).toBe(true);
    expect(await history()).toMatchObject({ messages: [{ id: original, status: "answered" },
      { text: "Done", file: { id: third.id } }, { id: waiting.id }], retryMessageId: null });
    expect((await f.call(path + "/" + third.id + "/file")).status).toBe(200);
  });

  it("never hides a delivered answer behind a later failed attempt", async () => {
    const { worker, delivery, finish } = await running();
    await finish("failed");
    const { receipt } = await (await retry(delivery.userMessageId)).json();
    const next = await beginNext(worker);
    await next.finish("failed");
    await pool.query(`UPDATE cloud_v2_bot_turns SET reply='Already answered',delivery_id=$2,replied_at=now()
      WHERE id=$1`, [delivery.userMessageId, delivery.deliveryId]);
    expect(await history()).toMatchObject({ messages: [{ id: delivery.userMessageId, status: "answered" },
      { text: "Already answered" }], retryMessageId: null });
    expect((await retry(receipt.id)).status).toBe(409);
  });

  it("accepts the visible ID for wake recovery after an answer retry", async () => {
    const { id, delivery, finish } = await running();
    const { queued } = await (await send("Next", randomUUID())).json();
    await finish("failed");
    await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
    await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
    const { receipt } = await (await retry(delivery.userMessageId)).json();
    await failWake(id);
    expect(await history()).toMatchObject({ messages: [{ id: delivery.userMessageId, failureReason: "wake_failed" }],
      recovery: "restart", retryMessageId: null });
    expect((await retryWake(delivery.userMessageId, (await profile()).revision)).ok).toBe(true);
    const { worker } = await bootParent(id), next = await beginNext(worker);
    expect(next.payload.userMessageId).toBe(receipt.id);
    await next.answer();
    expect(await history()).toMatchObject({ messages: [{ id: delivery.userMessageId, status: "answered" }, { text: "Done" }], queue: [queued] });
    await next.finish("completed");
    expect((await beginNext(worker)).payload.userMessageId).toBe(queued.id);
  });

  it("hands over a linked question once during and after its retry", async () => {
    await connectClaude();
    const { id, answer, finish } = await running();
    await answer();
    await finish();
    const { receipt } = await (await chosen("Question B", haiku)).json();
    await completeStop(id);
    const { worker } = await bootParent(id);
    const b = await beginNext(worker);
    await b.finish("failed");
    expect((await retry(receipt.id)).status).toBe(202);
    const next = await beginNext(worker);
    expect(next.payload.prompt).toEqual(b.payload.prompt);
    await next.answer();
    await next.finish("completed");
    await chosen("Question C", normal);
    await completeStop(id);
    const last = await beginNext((await bootParent(id)).worker);
    const prompt = JSON.parse(last.payload.prompt[0].text).message;
    expect(prompt.match(/Question B/g)).toHaveLength(1);
    expect(prompt).toContain('"bot":"Done"');
    expect(prompt).toContain('"markdown":"Saved"');
  });

  it("reproduces a legacy handoff pinned before grouping without changing visible history", async () => {
    await connectClaude();
    const { worker, id, delivery, finish } = await running();
    await finish("failed");
    await retry(delivery.userMessageId);
    const next = await beginNext(worker);
    await next.answer();
    await next.finish("completed");
    const { receipt } = await (await chosen("Continue", haiku)).json();
    const legacy = handoff.handoffText("cursor", [
      { message: text, reply: "Done", file_name: "report.md" }, { message: text, reply: null, file_name: null },
    ], { name: "report.md", markdown: "Saved" });
    await pool.query("UPDATE cloud_v2_bot_turns SET handoff=$2 WHERE id=$1", [receipt.id, handoff.pin("cursor", legacy, "Continue")]);
    await completeStop(id);
    const first = await beginNext((await bootParent(id)).worker);
    expect(JSON.parse(first.payload.prompt[0].text).message).toBe(legacy + "Continue");
    expect((await history()).messages.map((m: { text: string }) => m.text)).toEqual([text, "Done", "Continue"]);
  });

  it("pages by visible questions even when one chain exceeds fifty attempts", async () => {
    const { delivery, finish } = await running();
    await finish("failed");
    const ids = Array.from({ length: 109 }, () => randomUUID());
    // Fifty ordinary messages, then a sixty-attempt chain ending in the live receipt.
    await pool.query("UPDATE cloud_v2_bot_turns SET ordinal=110, request_id=$2 WHERE id=$1", [delivery.userMessageId, "retry/" + ids[108]]);
    await pool.query(`INSERT INTO cloud_v2_bot_turns (bot_id,ordinal,request_id,id,workspace_id,chat_id,profile_revision,message)
      SELECT bot_id,n,CASE WHEN n<=51 THEN n::text ELSE 'retry/'||($2::uuid[])[n-1] END,($2::uuid[])[n],
        workspace_id,chat_id,1,CASE WHEN n<=50 THEN 'Question '||n ELSE message END
      FROM cloud_v2_bot_turns CROSS JOIN generate_series(1,109) n WHERE id=$1`, [delivery.userMessageId, ids]);
    const page = async (after: number) => (await f.call(path + "?after=" + after)).json();
    const first = await page(0);
    expect(first.messages.map((m: { id: string }) => m.id)).toEqual(ids.slice(0, 50));
    expect(first.retryMessageId).toBeNull();
    expect(first.nextAfter).toBe(50);
    expect(await page(50)).toMatchObject({ nextAfter: null, retryMessageId: delivery.userMessageId,
      messages: [{ id: ids[50], status: "failed" }] });
    expect((await page(110)).retryMessageId).toBeNull();
    await send(text, randomUUID());
    const after = await page(50);
    expect(after.messages.map((m: { text: string }) => m.text)).toEqual([text, text]);
    expect(after.retryMessageId).toBeNull();
  });

  it("refuses a retry after the agent and private chat changed", async () => {
    await connectClaude();
    const { delivery, finish } = await running();
    await finish("failed");
    expect((await chosen("New question", haiku)).status).toBe(202);
    const response = await retry(delivery.userMessageId);
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("bot_retry_stale");
    expect((await history()).queue).toEqual([]);
  });

  it.each(["stop", "unknown", "unbegun", "answered"] as const)("keeps a Bot failure reason private and conditional for %s", async kind => {
    const started = kind === "unbegun" ? await start() : await running();
    const { token, boot, id } = started;
    if (kind === "stop") expect((await control("stop")).ok).toBe(true);
    if (kind === "answered" && "answer" in started) expect((await started.answer()).ok).toBe(true);
    if (kind === "unbegun") await started.worker("prompts/pull", { waitMs: 0 });
    const [row] = (await pool.query("SELECT user_message_id,delivery_id,dispatch_id FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rows;
    const response = await f.worker("prompts/outcome", { userMessageId: row.user_message_id, deliveryId: row.delivery_id,
      ...(row.dispatch_id ? { dispatchId: row.dispatch_id } : {}), state: "failed" },
    { token, boot, botFailureReason: kind === "unknown" ? "unknown-value" : "auth-required" });
    expect(response.ok).toBe(true);
    const stored = (await pool.query("SELECT bot_failure_reason FROM cloud_v2_prompt_outbox WHERE workspace_id=$1", [id])).rows[0];
    if (kind !== "answered") expect(stored.bot_failure_reason).toBeNull();
    if (kind === "unknown") await pool.query("UPDATE cloud_v2_prompt_outbox SET bot_failure_reason='unknown-value' WHERE workspace_id=$1", [id]);
    const page = await history();
    expect(page.messages[0]).not.toHaveProperty("failureReason");
    expect(JSON.stringify(page)).not.toContain("unknown-value");
    if (kind === "stop" || kind === "answered") {
      expect(page.messages[0].status).toBe(kind === "stop" ? "cancelled" : "answered");
      expect(page.retryMessageId).toBeNull();
      expect((await retry(row.user_message_id)).status).toBe(409);
    }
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

  const source = (file: string) => new URL("../../../../apps/cloud-worker/src/" + file, import.meta.url).href;
  async function withWorker(agent: "claude" | "cursor", factory: () => unknown,
    run: (start: () => Promise<void>, id: string, stopWorker: () => Promise<void>) => Promise<void>) {
    const { CloudWorker } = await import(source("worker.ts"));
    const { HybridTransport } = await import(source("hybrid-transport.ts"));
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
        drivers: { [agent]: factory } });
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
      const stop = async () => { await worker?.dispose(); worker = undefined; };
      await run(async () => { worker = await bootWorker(); }, id, stop);
    } finally {
      await worker?.dispose();
      // The native program ends a moment after dispose() and still writes here until then.
      await rm(directory, { recursive: true, force: true, maxRetries: 5 });
    }
  }

  it("carries only auth-required from the native Claude program to the owner's Bot history", { timeout: 45_000 }, async () => {
    await connectClaude();
    path = await createBot("claude", haiku.model, false);
    const { ClaudeDriver } = await import(source("drivers/claude/driver.ts"));
    const { query } = await import(createRequire(source("worker.ts")).resolve("@anthropic-ai/claude-agent-sdk"));
    let requests = 0;
    const api = createServer((req, res) => {
      req.resume();
      if (!req.url?.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      requests++;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "private-rejection" } }));
    });
    await new Promise<void>(resolve => api.listen(0, "127.0.0.1", resolve));
    const address = api.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const base = "http://127.0.0.1:" + address.port;
    try {
      await withWorker("claude", () => new ClaudeDriver({ query: ({ prompt, options }) => query({ prompt, options: { ...options,
        env: { ...options.env, ANTHROPIC_BASE_URL: base, HTTP_PROXY: base, HTTPS_PROXY: base, NO_PROXY: "127.0.0.1", CLAUDE_CODE_MAX_RETRIES: "1" } } }) }),
      async start => {
        await start();
        await expect.poll(async () => (await history()).messages[0].status, { timeout: 20_000 }).toBe("failed");
        expect(requests).toBeGreaterThan(0);
        const page = await history();
        expect(page.messages[0].failureReason).toBe("auth-required");
        expect(page.retryMessageId).toBe(page.messages[0].id);
        expect(JSON.stringify(page)).not.toContain("private-rejection");
        expect((await f.call(path, "GET", undefined, f.viewer)).status).toBe(404);
      });
    } finally { api.closeAllConnections(); api.close(); }
  });

  it.each(["cursor", "claude"] as const)("resumes a %s session across worker boots with private tools", { timeout: 45_000 }, async agent => {
    if (agent === "claude") {
      await connectClaude();
      path = await createBot(agent, haiku.model, false);
    }
    const { FakeDriver } = await import(source("__tests__/worker-fixtures.ts"));
    const drivers: InstanceType<typeof FakeDriver>[] = [];
    await withWorker(agent, () => { const driver = new FakeDriver(); drivers.push(driver); return driver; }, async (start, id, stopWorker) => {
      for (const [index, question] of [text, "Recheck"].entries()) {
        if (index) {
          await stopWorker();
          await f.cp.store.stopIdle(id, new Date(Date.now() + 60_000));
          await f.cp.store.transition(id, ["stopping"], "stopped", { revoke: true });
          expect((await (await f.call(path)).json()).messages).toHaveLength(2);
          expect((await parent())[0].state).toBe("stopped");
          expect((await send(question, randomUUID())).status).toBe(202);
          expect((await parent())[0].state).toBe("starting");
        }
        await start();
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
    });
  });
});
