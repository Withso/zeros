import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executionFixture, type ExecutionFixture } from "./execution/test-fixture.js";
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

  it("creates one private parent, session and prompt under simultaneous first sends", async () => {
    expect((await f.call(path)).status).toBe(200);
    expect(await parent()).toHaveLength(0);
    const [a, b] = await Promise.all([send(), send()]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const receipt = await a.json();
    expect(await b.json()).toEqual(receipt);
    expect((await send("Different")).status).toBe(409);
    expect((await send("Next", randomUUID())).status).toBe(409);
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
    const boot = randomUUID(), token = await f.cp.store.rotateWorkerToken(id);
    const features = f.features + ",bot-parent-v1,agent-interactions-v1";
    const worker = (endpoint: string, data?: unknown) => f.worker(endpoint, data, { boot, token, features });
    const response = await worker("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) });
    const hello = await response.json();
    expect({ status: response.status, error: hello.error?.code }).toEqual({ status: 200 });
    return { id, boot, token, worker, config: hello.config };
  }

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
