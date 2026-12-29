import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withSystemTx } from "../../db.js";
import { CloudV2PromptPullReplySchema } from "../prompt-contract.js";
import { executionFixture, type ExecutionFixture } from "../execution/test-fixture.js";
import * as runtime from "../runtime-capabilities.js";

type Envelope = { ok: boolean; data?: any; error?: { code: string } };
type WorkerTools = { WorkspaceToolsMcp: any; WorkspaceAgentTools: any };

const nativeFetch = globalThis.fetch;
const repository = new URL("../../../../../", import.meta.url);
const workerRoot = fileURLToPath(new URL("apps/cloud-worker/", repository));

/** scripts/build.mjs requires Node 24 and this suite also runs on Node 22, so
 * the CLI entry is bundled here with the build's own esbuild and options. */
async function bundleCli(out: string): Promise<void> {
  const { build } = await import(pathToFileURL(createRequire(join(workerRoot, "package.json")).resolve("esbuild")).href);
  const { WORKER_ENTRY_POINTS } = await import(new URL("apps/cloud-worker/scripts/entries.mjs", repository).href);
  await build({ absWorkingDir: workerRoot, entryPoints: { zeros: WORKER_ENTRY_POINTS.zeros }, outdir: out, outExtension: { ".js": ".mjs" },
    bundle: true, platform: "node", target: "node24", format: "esm", splitting: true, chunkNames: "zeros-[hash]", logLevel: "silent",
    banner: { js: 'import { createRequire as createRuntimeRequire } from "node:module"; const require = createRuntimeRequire(import.meta.url);' } });
  await mkdir(join(out, "bin"));
  await copyFile(join(workerRoot, "bin/zeros"), join(out, "bin/zeros"));
  await chmod(join(out, "bin/zeros"), 0o755);
}

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** One Cloud workspace's agent coordinates another's through the worker's own
 * `zeros_workspace` tool server, the Workspace API and the worker routes, all
 * against PostgreSQL. Provider turns are fixture dispatches or a loopback
 * model: nothing reaches a provider or is paid for. */
database("Cloud-to-Cloud coordination through the worker's workspace tools and PostgreSQL", () => {
  let pool: pg.Pool, f: ExecutionFixture, worker: WorkerTools, bundle: string;
  const disposables: Array<{ dispose(): Promise<void> }> = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 });
    const source = (path: string) => import(new URL(`../../../../cloud-worker/src/mcp/${path}`, import.meta.url).href);
    worker = { ...await source("workspace-tools.ts"), ...await source("agent-tools.ts") };
    bundle = await mkdtemp(join(tmpdir(), "zeros-cli-"));
    await bundleCli(bundle);
  }, 60_000);
  const begin = async (options: Parameters<typeof executionFixture>[1] = {}) => {
    f = await executionFixture(pool, options);
    await f.login(); await f.activate();
    expect((await f.hello()).status).toBe(200);
    const github = f.fetcher;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://api.example.test") return f.app.fetch(new Request(input, init));
      if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
      return github(input as string, init);
    });
  };
  beforeEach(() => begin());
  afterEach(async () => {
    for (const item of disposables.splice(0).reverse()) await item.dispose();
    await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  afterAll(async () => { await pool.end(); if (bundle) await rm(bundle, { recursive: true, force: true }); });

  const outbox = (workspaceId: string) => pool.query(`SELECT chat_id,user_message_id,creator_user_id,sender_credential_kind,sender_credential_id,
    sender_context_id,created_by_session_id,state,cancel_requested,payload FROM cloud_v2_prompt_outbox WHERE workspace_id=$1 ORDER BY created_at`, [workspaceId]).then(r => r.rows);
  const contexts = (workspaceId: string) => pool.query("SELECT id,user_id,selection FROM cloud_v2_execution_contexts WHERE workspace_id=$1 AND kind='turn'", [workspaceId]).then(r => r.rows);

  /** The viewer's own workspace, booted with its worker so it holds its run's API token. */
  async function viewerWorkspace() {
    const id = f.own.id;
    await pool.query("UPDATE cloud_v2_workspaces SET state='starting',boat_sandbox_id='bx_fixture5678' WHERE id=$1", [id]);
    const token = await f.cp.store.rotateWorkerToken(id), boot = randomUUID();
    let sequence = 0;
    const call = (path: string, body?: unknown) => f.worker(path, body, { token, boot });
    expect((await call("hello", { protocol: 2, bootId: boot, runtimeSha256: "b".repeat(64) })).status).toBe(200);
    const api = await f.cp.workers.apiConfiguration!(id);
    expect(api?.url).toBe("https://api.example.test/api/v0");
    const chat = async (chatId: string) => expect((await call("history", { t: "history", bootId: boot, sequence: ++sequence, chats: [{ id: chatId, agentId: "claude" }] })).status).toBe(200);
    return { id, token, boot, api: api!, chat };
  }

  /** The grant a native execution receives: the worker's MCP server, reached with the MCP SDK as a provider would. */
  async function tools(env: Record<string, string>, turn = { writable: true }) {
    const mcp = new worker.WorkspaceToolsMcp();
    disposables.push(mcp);
    const admit = () => mcp.admit(randomUUID(), new worker.WorkspaceAgentTools({ assertCurrent: () => {}, diff: vi.fn(), terminalOutput: vi.fn(),
      coordination: () => ({ env, writable: turn.writable, check: () => {} }) }));
    let grant = await admit(), client: Client | undefined;
    const connect = async () => {
      await client?.close();
      const server = grant.servers.zeros_workspace;
      client = new Client({ name: "coordination-fixture", version: "1" });
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
    };
    await connect();
    const result = async (name: string, args: object): Promise<Envelope> => (await client!.callTool({ name, arguments: args })).structuredContent as Envelope;
    return {
      catalog: (input: object = {}) => result("ListWorkspaceTools", input),
      call: (operation: string, input: object, requestId?: string) => result("CallWorkspaceTool", { operation, input, ...(requestId ? { requestId } : {}) }),
      reconnect: connect,
      async restart() { await client?.close(); client = undefined; await grant.dispose(); grant = await admit(); await connect(); },
      revoke: () => grant.revoke(),
    };
  }

  /** The target workspace's worker takes the next prompt and starts it. */
  async function deliver(userMessageId: string) {
    const pulled = CloudV2PromptPullReplySchema.parse(await (await f.worker("prompts/pull", { waitMs: 0, held: [] })).json());
    const delivery = pulled.prompts.find(prompt => prompt.payload.userMessageId === userMessageId);
    expect(delivery, "offered to the target worker").toBeDefined();
    expect((await f.worker("prompts/ack", { userMessageId, deliveryId: delivery!.deliveryId })).status).toBe(200);
    const begin = { userMessageId, deliveryId: delivery!.deliveryId, dispatchId: randomUUID() };
    const begun = await f.worker("prompts/begin", begin);
    expect(begun.status).toBe(200);
    const { contextId, actingUser } = await begun.json();
    return { ...begin, contextId: contextId as string, lease: { chatId: delivery!.payload.chatId, userMessageId, dispatchId: begin.dispatchId,
      generation: actingUser.generation as string, contextId: contextId as string } };
  }
  async function end(turn: { userMessageId: string; dispatchId: string; contextId: string }, state: "completed" | "cancelled") {
    expect((await f.worker("prompts/outcome", { userMessageId: turn.userMessageId, dispatchId: turn.dispatchId, state })).status).toBe(200);
    expect((await f.worker(`execution-leases/${turn.contextId}/retired`, { retirementId: randomUUID(), reason: "outcome", processes: 0 })).status).toBe(200);
  }

  it("discovers, creates, receives a result, follows up, stops and replays across two workspaces with separate owner, actor and payer", async () => {
    const source = await viewerWorkspace(), caller = randomUUID();
    await source.chat(caller);
    const env = { ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller };
    const agent = await tools(env);
    const target = f.workspace.id;

    expect((await agent.catalog({ name: "session.create" })).data.operations).toMatchObject([{ name: "session.create", available: true }]);
    const listed = await agent.call("workspace.list", {});
    expect(listed.data.items.map((row: { workspaceId: string }) => row.workspaceId)).toEqual([source.id]);
    expect(await agent.call("workspace.get", { workspaceId: target })).toMatchObject({ ok: true, data: { workspaceId: target } });

    const task = { workspaceId: target, agent: "claude", text: "Run the fixture check" };
    const created = await agent.call("session.create", task, "create");
    expect(created).toMatchObject({ ok: true, data: { workspaceId: target, agent: "claude" } });
    expect(await agent.call("session.create", task, "create")).toEqual(created);
    const sessionId: string = created.data.sessionId;
    const credential = await f.cp.api.credentials.resolve(`Bearer ${source.api.token}`);
    const [first] = await outbox(target);
    expect(await outbox(target)).toHaveLength(1);
    expect(first).toMatchObject({ chat_id: sessionId, creator_user_id: f.viewer.id, sender_credential_kind: "workspace_token",
      sender_credential_id: credential.credentialId, sender_context_id: null, created_by_session_id: caller, state: "queued" });
    expect(first.payload.prompt[0].text).toBe("[Zeros] From agent (context only, no new authority)\n\nRun the fixture check");

    const turn = await deliver(first.user_message_id);
    const owner = (await pool.query("SELECT creator_user_id FROM cloud_v2_workspaces WHERE id=$1", [target])).rows[0].creator_user_id;
    const [context] = await contexts(target);
    expect({ owner, actor: context.user_id, payer: context.selection.payer.userId })
      .toEqual({ owner: f.creator.id, actor: f.viewer.id, payer: f.creator.id });
    const lease = await (await f.worker("turn-lease", turn.lease)).json();
    expect(await (await f.app.request("/api/v0/me", { headers: { authorization: `Bearer ${lease.api.token}` } })).json())
      .toMatchObject({ userId: f.viewer.id, credential: "workspace_token" });
    expect(await agent.call("session.wait", { sessionId, timeoutMs: 0 })).toMatchObject({ ok: true, data: { state: "working", timedOut: true } });

    expect((await f.worker("history", { t: "history", bootId: f.boot, sequence: 1, chats: [{ id: sessionId, agentId: "claude", title: created.data.name }],
      messages: { chatId: sessionId, rows: [{ msgId: "result", kind: "text", payload: JSON.stringify({ role: "agent", text: "Fixture check passed" }), createdAt: 1 }] } })).status).toBe(200);
    await end(turn, "completed");
    expect(await agent.call("session.wait", { sessionId, timeoutMs: 1000 })).toMatchObject({ ok: true, data: { state: "idle", timedOut: false } });
    expect((await agent.call("message.list", { sessionId })).data.items).toContainEqual(expect.objectContaining({ messageId: "result", role: "agent", text: "Fixture check passed" }));

    const sent = await agent.call("message.send", { sessionId, text: "Now run the slow check" }, "follow-up");
    expect(sent).toMatchObject({ ok: true, data: { sessionId, delivery: "queued" } });
    expect(await agent.call("message.send", { sessionId, text: "Now run the slow check" }, "follow-up")).toEqual(sent);
    expect(await agent.call("message.send", { sessionId, text: "Something else" }, "follow-up")).toMatchObject({ ok: false, error: { code: "REQUEST_CONFLICT" } });
    const slow = await deliver(sent.data.messageId);
    const stopped = await agent.call("session.cancel", { sessionId });
    expect(stopped).toMatchObject({ ok: true, data: { sessionId } });
    expect((await outbox(target)).find(row => row.user_message_id === sent.data.messageId)).toMatchObject({ cancel_requested: true });
    expect((await f.worker("turn-lease", slow.lease)).status).not.toBe(200);
    await end(slow, "cancelled");
    expect(await agent.call("session.wait", { sessionId, timeoutMs: 0 })).toMatchObject({ ok: true, data: { state: "idle" } });

    await agent.reconnect();
    expect(await agent.call("message.send", { sessionId, text: "Now run the slow check" }, "follow-up")).toEqual(sent);
    await agent.restart();
    expect(await agent.call("session.create", task, "create")).toEqual(created);
    expect((await outbox(target)).map(row => row.state)).toEqual(["completed", "cancelled"]);
    expect(await contexts(target)).toHaveLength(2);
  });

  describe("a new workspace for the work", () => {
    const HEAD = "e".repeat(40), DENIED = "44";
    /** The organization's Cloud Computer, with these repositories or with tools only. */
    const computer = async (version: number, repositories: [string, string][] = []) => {
      const build = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_computer_builds(id,org_id,version,recipe,state,created_by,source_policy_version,source_targets,base_only,snapshot_id,runtime_sha256)
        VALUES($1,$2,$3,$4,'succeeded',$5,3,$6,$7,$8,$9)`, [build, f.organizationId, version, { repositories: repositories.map(([repository]) => ({ repository, branch: "main" })) }, f.creator.id,
        JSON.stringify(repositories.map(([repository, repositoryId]) => ({ repository, repositoryId }))), !repositories.length, `snapshot-${build}`, "b".repeat(64)]);
      await pool.query(`INSERT INTO cloud_v2_computers(org_id,active_build_id,snapshot_name) VALUES($1,$2,$3)
        ON CONFLICT(org_id) DO UPDATE SET legacy_build_id=cloud_v2_computers.active_build_id,active_build_id=excluded.active_build_id,snapshot_name=excluded.snapshot_name`, [f.organizationId, build, `snapshot-${build}`]);
    };
    const github = () => {
      const known = f.fetcher.getMockImplementation()!;
      f.fetcher.mockImplementation(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname.startsWith(`/repositories/${DENIED}`)) return Response.json({ message: "Not found" }, { status: 404 });
        if (pathname.endsWith("/branches/main")) return Response.json({ commit: { sha: HEAD } });
        if (pathname.includes("/branches/")) return Response.json({ message: "Not found" }, { status: 404 });
        return known(input, init);
      });
    };
    /** The Cloud Computer holds tools only, and the projects name the repositories. */
    const withProjects = async (options: Parameters<typeof executionFixture>[1] = {}) => {
      await f.close(); vi.unstubAllGlobals();
      await begin({ readyCopies: true, ...options });
      await computer(1);
      github();
    };
    const project = async (name: string, repositories: [string, string][], owner: string | null = null) => {
      const id = randomUUID();
      await pool.query("INSERT INTO cloud_projects(id,org_id,name,level,owner_user_id,created_by) VALUES($1,$2,$3,$4,$5,$6)", [id, f.organizationId, name, owner ? "personal" : "organization", owner, f.creator.id]);
      for (const [position, [repository, repositoryId]] of repositories.entries())
        await pool.query("INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,$2,$3,$4)", [id, position, repository, repositoryId]);
      return id;
    };
    const main: [string, string] = ["example/project", "42"], other: [string, string] = ["example/snapshot", "43"];
    const agentIn = async (projectId?: string) => {
      const source = await viewerWorkspace(), caller = randomUUID();
      await source.chat(caller);
      if (projectId) await pool.query("UPDATE cloud_v2_workspaces SET project_id=$2 WHERE id=$1", [source.id, projectId]);
      const env = { ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller };
      return { source, caller, env, agent: await tools(env) };
    };
    const made = async (id: string) => (await pool.query(`SELECT w.creator_user_id,w.project_id,w.name,w.created_by_session_id,w.base_branch,w.private_owner_user_id,
      (SELECT array_agg(r.repository ORDER BY r.position) FROM cloud_v2_workspace_repositories r WHERE r.workspace_id=w.id) AS repositories FROM cloud_v2_workspaces w WHERE w.id=$1`, [id])).rows[0];

    it.each([["its creator's sign-in", false], ["each person's own sign-in", true]])("finds its own project's repository, begins a workspace there and gives it the work, with %s", async (_name, actingUserDefault) => {
      if (actingUserDefault) vi.spyOn(runtime, "activeRuntimeQualification").mockReturnValue(async () => ({ version: 1, sha256: "b".repeat(64), sourceSha256: "c".repeat(64), commit: "d".repeat(40), features: ["acting-user-v1", "sync-context-v1"] }));
      await withProjects({ actingUserDefault });
      await f.login(f.viewer);
      const trial = await project("Trial", [main]), { caller, agent } = await agentIn(trial);
      const { data } = await agent.call("repository.list", {});
      expect(data).toEqual({ items: [{ repository: "example/project", name: "Trial", current: true }], hasMore: false });
      const wanted = { repository: data.items[0].repository, name: "Second" }, created = await agent.call("workspace.create", wanted, "second");
      expect(created).toMatchObject({ ok: true, data: { workspaceId: expect.any(String), state: "creating" } });
      expect(created.data).not.toHaveProperty("repositories");
      expect(await agent.call("workspace.create", wanted, "second")).toEqual(created);
      const { workspaceId } = created.data;
      expect(await made(workspaceId)).toEqual({ creator_user_id: f.viewer.id, project_id: trial, name: "Second", created_by_session_id: caller, base_branch: "main",
        private_owner_user_id: null, repositories: ["example/project"] });
      const begun = await agent.call("session.create", { workspaceId, agent: "claude", text: "List the top-level files" }, "work");
      expect(begun).toMatchObject({ ok: true, data: { workspaceId, note: expect.stringContaining("session.wait") } });
      expect(await outbox(workspaceId)).toMatchObject([{ creator_user_id: f.viewer.id, created_by_session_id: caller, state: "queued" }]);
      // The new workspace still starts, and its chat already counts as working.
      expect(await agent.call("session.wait", { sessionId: begun.data.sessionId, timeoutMs: 0 })).toMatchObject({ ok: true, data: { state: "working", timedOut: true, note: expect.stringContaining("Wait again") } });
    });

    it("names every project that this person can begin a workspace from, and makes each as the app's Create page does", async () => {
      await withProjects();
      const both = await project("Both", [main, other]), trial = await project("Trial", [main]), again = await project("Again", [main]), own = await project("Mine", [other], f.viewer.id);
      await project("Theirs", [other], f.creator.id); await project("Hidden", [["example/hidden", DENIED]]); await project("Half hidden", [main, ["example/hidden", DENIED]]); await project("Empty", []);
      const { agent } = await agentIn(both), listed = await agent.call("repository.list", {});
      expect(listed.data).toEqual({ hasMore: false, items: [
        { repository: both, name: "Both: example/project, example/snapshot", current: true },
        { repository: again, name: "Again: example/project" },
        { repository: "example/project", name: "Trial" },
        { repository: "example/snapshot", name: "Mine" },
      ] });
      const from = async (repository: string) => { const reply = await agent.call("workspace.create", { repository }, randomUUID()); expect(reply, JSON.stringify(reply)).toMatchObject({ ok: true }); return made(reply.data.workspaceId); };
      const createBoth = () => agent.call("workspace.create", { repository: both }, "both");
      const created = await createBoth();
      expect(created).toMatchObject({ ok: true, data: { repositories: ["example/project", "example/snapshot"] } });
      expect(await createBoth()).toEqual(created);
      expect(await made(created.data.workspaceId)).toMatchObject({ project_id: both, name: "Both", private_owner_user_id: null, repositories: ["example/project", "example/snapshot"] });
      expect(await from(again)).toMatchObject({ project_id: again, repositories: ["example/project"] });
      expect(await from("example/project")).toMatchObject({ project_id: trial, repositories: ["example/project"] });
      expect(await from("example/snapshot")).toMatchObject({ project_id: own, private_owner_user_id: f.viewer.id, repositories: ["example/snapshot"] });
      const pages = await Promise.all([0, 1, 2, 3, 4].map(offset => agent.call("repository.list", { limit: 1, offset })));
      expect(pages.map(page => [page.data.items[0]?.name, page.data.hasMore])).toEqual([["Both: example/project, example/snapshot", true], ["Again: example/project", true], ["Trial", true], ["Mine", false], [undefined, false]]);

      await pool.query("UPDATE organizations SET cloud_personal_projects_allowed=false WHERE id=$1", [f.organizationId]);
      expect((await agent.call("repository.list", {})).data.items.map((row: { name: string }) => row.name)).toEqual(["Both: example/project, example/snapshot", "Again: example/project", "Trial"]);
    });

    it("goes by what the Cloud Computer installs where there are no projects, also after there were some", async () => {
      github(); await computer(1, [main, other]); await project("Trial", [other]);
      const { agent } = await agentIn(), offered = { ok: true, data: { hasMore: false, items: [main, other].map(([repository]) => ({ repository, name: repository })) } };
      const begins = async () => {
        expect(await agent.call("repository.list", {})).toMatchObject(offered);
        const created = await agent.call("workspace.create", { repository: "example/project" }, randomUUID());
        expect(created, JSON.stringify(created)).toMatchObject({ ok: true });
        expect(await made(created.data.workspaceId)).toMatchObject({ creator_user_id: f.viewer.id, project_id: null, repositories: ["example/project"] });
        expect(await agent.call("session.create", { workspaceId: created.data.workspaceId, agent: "claude", text: "List the top-level files" }, randomUUID())).toMatchObject({ ok: true });
      };
      await f.login(f.viewer);
      await begins();
      await computer(2);
      await begins();
      for (const repository of ["example/elsewhere", randomUUID()]) expect((await agent.call("workspace.create", { repository }, randomUUID())).error).toMatchObject({ code: "USAGE" });
    });

    it("says what to do instead where a workspace can't begin", async () => {
      await withProjects();
      const trial = await project("Trial", [main]), theirs = await project("Theirs", [other], f.creator.id), { agent } = await agentIn(trial);
      const refused = async (repository: string, rest: object = {}) => (await agent.call("workspace.create", { repository, ...rest }, randomUUID())).error;
      const before = (await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces")).rows[0].n;
      for (const repository of ["project", "Trial", "example/elsewhere", randomUUID(), theirs])
        expect(await refused(repository), repository).toEqual({ code: "USAGE", message: expect.stringMatching(/^Unknown repository\. Take one from (repository\.list|the repository list)\.$/), retryable: false });
      expect(await refused("example/project", { baseBranch: "nowhere" })).toEqual({ code: "USAGE", message: "Branch nowhere does not exist in example/project.", retryable: false });
      expect((await pool.query("SELECT count(*)::int AS n FROM cloud_v2_workspaces")).rows[0].n).toBe(before);
    });

    it("answers the same to a key and to `zeros` in a terminal", async () => {
      await withProjects();
      const both = await project("Both", [main, other]), trial = await project("Trial", [main]), { env } = await agentIn(trial);
      const http = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 });
      disposables.push({ dispose: () => new Promise<void>(resolve => { http.close(() => resolve()); }) });
      await new Promise(resolve => http.once("listening", resolve));
      const home = await mkdtemp(join(tmpdir(), "zeros-cli-home-"));
      disposables.push({ dispose: () => rm(home, { recursive: true, force: true }) });
      const cli = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>(resolve => {
        execFile(join(bundle, "bin/zeros"), ["cloud", ...args], { timeout: 20_000, env: { ...env, PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home,
          ZEROS_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v0` } }, (error, out, err) => resolve({ code: error ? Number(error.code) : 0, out, err }));
      });
      expect(await cli("repo", "list")).toEqual({ code: 0, err: "", out: `Trial  example/project  main\nBoth  ${both}  example/project, example/snapshot  main\n` });
      expect(await cli("workspace", "create", "--repository", "Trial")).toMatchObject({ code: 1, err: expect.stringContaining("Unknown repository. Take one from the repository list.") });
      const document = await (await f.app.request("/api/v0/repositories", { headers: { authorization: `Bearer ${env.ZEROS_API_TOKEN}` } })).json();
      expect(document).toEqual({ offset: 0, hasMore: false, data: [
        { repository: "example/project", defaultBranch: "main", name: "Trial", current: true },
        { repository: both, defaultBranch: "main", name: "Both", repositories: ["example/project", "example/snapshot"] },
      ] });
      const reply = await f.app.request("/api/v0/workspaces", { method: "POST", body: JSON.stringify({ repository: both }), headers: { authorization: `Bearer ${env.ZEROS_API_TOKEN}`, "content-type": "application/json" } });
      expect(reply.status).toBe(201);
      expect(await made((await reply.json()).workspace.id)).toMatchObject({ project_id: both, repositories: ["example/project", "example/snapshot"] });
    });
  });

  it("lets no agent start a chat again that a person stopped, until a person writes there", async () => {
    const source = await viewerWorkspace(), caller = randomUUID(), target = f.workspace.id;
    await source.chat(caller);
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller });
    const { data: { sessionId } } = await agent.call("session.create", { workspaceId: target, agent: "claude", text: "Run the fixture check" }, "create");
    const [first] = await outbox(target);
    const turn = await deliver(first.user_message_id);

    // An agent's own stop doesn't end its work with that chat.
    expect(await agent.call("session.cancel", { sessionId })).toMatchObject({ ok: true });
    await end(turn, "cancelled");
    const again = await agent.call("message.send", { sessionId, text: "Try once more" }, "again");
    expect(again).toMatchObject({ ok: true, data: { delivery: "queued" } });
    const second = await deliver(again.data.messageId);

    expect((await f.call(`/v1/cloud-v2/workspaces/${target}/prompts/stop`, "POST", { chatId: sessionId, throughEpoch: "1" }, f.viewer)).status).toBe(200);
    await end(second, "cancelled");
    const saved = (await outbox(target)).length;
    for (const [operation, input] of [["message.send", {}], ["message.send", { delivery: "steer_or_queue" }]] as const)
      expect(await agent.call(operation, { sessionId, text: "Go on", ...input }, randomUUID())).toMatchObject({ ok: false, error: { code: "STOPPED_BY_USER" } });
    expect(await outbox(target)).toHaveLength(saved);

    const userMessageId = randomUUID();
    expect((await f.send(f.prompt(userMessageId, { chatId: sessionId }), f.viewer)).status).toBe(201);
    await end(await deliver(userMessageId), "completed");
    expect(await agent.call("message.send", { sessionId, text: "Go on" }, "after")).toMatchObject({ ok: true, data: { delivery: "queued" } });
  });

  it("ends rounds between two agents whose turns each have a key of their own, whatever chat they claim to be", async () => {
    const source = await viewerWorkspace(), caller = randomUUID(), target = f.workspace.id;
    await source.chat(caller);
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller });
    const chats: string[] = [], first: string[] = [];
    for (const name of ["one", "two", "idle"]) {
      chats.push((await agent.call("session.create", { workspaceId: target, agent: "claude", text: name }, name)).data.sessionId);
      first.push((await outbox(target)).at(-1).user_message_id);
    }
    for (const id of first.slice(1)) await end(await deliver(id), "completed");
    const keys = new Set<string>();
    let next = first[0]!, turns = 0, refused: { error: { code: string; message: string } } | undefined;
    for (; turns < 40 && !refused; turns++) {
      const turn = await deliver(next), { api } = await (await f.worker("turn-lease", turn.lease)).json() as { api: { token: string } };
      keys.add(api.token);
      // It names the third chat, where next to nothing has happened.
      const reply = await f.app.request(`/api/v0/sessions/${chats[1 - turns % 2]}/messages`, { method: "POST", body: JSON.stringify({ message: "Your turn" }),
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json", "x-zeros-session-id": chats[2]!, "x-real-ip": "198.51.100.9" } });
      if (reply.status === 409) refused = await reply.json() as typeof refused; else next = ((await reply.json()) as { message: { id: string } }).message.id;
      await end(turn, "completed");
    }
    expect({ turns, keys: keys.size, code: refused?.error.code }).toEqual({ turns: 20, keys: 20, code: "agents_without_person" });
    expect((await f.send(f.prompt(randomUUID(), { chatId: chats[1] }), f.viewer)).status).toBe(201);
  }, 60_000);

  it("bounds how deep agents make chats by the chat of the turn's own key, whatever chat they claim to be", async () => {
    const source = await viewerWorkspace(), caller = randomUUID(), target = f.workspace.id;
    await source.chat(caller);
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller });
    await agent.call("session.create", { workspaceId: target, agent: "claude", text: "first" }, "first");
    const statuses: unknown[] = [];
    for (let depth = 1; depth <= 3; depth++) {
      const turn = await deliver((await outbox(target)).at(-1).user_message_id), { api } = await (await f.worker("turn-lease", turn.lease)).json() as { api: { token: string } };
      // It names the first chat of all, from which there is room for more.
      const reply = await f.app.request("/api/v0/sessions", { method: "POST", body: JSON.stringify({ workspaceId: target, agent: "claude", message: "Next" }),
        headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json", "x-zeros-session-id": caller, "x-real-ip": "198.51.100.9" } });
      statuses.push(reply.status === 409 ? (await reply.json() as { error: { code: string } }).error.code : reply.status);
      await end(turn, "completed");
    }
    expect(statuses).toEqual([201, 201, "agent_chain_too_deep"]);
    expect((await f.pool.query("SELECT agent_depth AS depth,chain_chat_id AS chat FROM cloud_v2_prompt_chats WHERE workspace_id=$1 ORDER BY agent_depth", [target])).rows)
      .toEqual([1, 2, 3].map(depth => ({ depth, chat: caller })));
  }, 60_000);

  it("refuses a read-only turn, a missing payer login and a withdrawn grant before saving a prompt or execution", async () => {
    const source = await viewerWorkspace(), caller = randomUUID();
    await source.chat(caller);
    const turn = { writable: false };
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller }, turn);
    const target = f.workspace.id, task = { workspaceId: target, agent: "claude", text: "Run the fixture check" };
    expect(await agent.call("session.create", task, "read-only")).toMatchObject({ ok: false, error: { code: "MODE_FORBIDS" } });
    expect(await agent.call("workspace.get", { workspaceId: target })).toMatchObject({ ok: true });
    turn.writable = true;
    await withSystemTx(pool, tx => tx.query("DELETE FROM cloud_agent_organization_connections WHERE org_id=$1 AND owner_user_id=$2", [f.organizationId, f.creator.id]));
    expect(await agent.call("session.create", task, "no-payer")).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
    agent.revoke();
    await expect(agent.call("workspace.list", {})).rejects.toThrow();
    await agent.restart();
    await f.cp.store.requestLifecycle(source.id, f.viewer.id, "stop");
    await f.login();
    expect(await agent.call("session.create", task, "stopped")).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
    expect(await outbox(target)).toEqual([]);
    expect(await contexts(target)).toEqual([]);
  });

  it("explains a target that has lost its creator without saving a prompt or execution", async () => {
    const source = await viewerWorkspace(), caller = randomUUID();
    await source.chat(caller);
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller });
    const target = f.workspace.id;
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]));
    const refused = await agent.call("session.create", { workspaceId: target, agent: "claude", text: "Run the fixture check" }, "ownerless");
    expect(refused).toMatchObject({ ok: false, error: { code: "UNAVAILABLE", retryable: false } });
    const direct = await f.app.request("/api/v0/sessions", { method: "POST", headers: { authorization: `Bearer ${source.api.token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: target, agent: "claude", message: "Run the fixture check" }) });
    expect({ status: direct.status, code: (await direct.json()).error.code }).toEqual({ status: 409, code: "workspace_creator_required" });
    expect(await outbox(target)).toEqual([]);
    expect(await contexts(target)).toEqual([]);
  });

  it("refuses a caller removed from the organization in both workspaces without dispatch", async () => {
    const source = await viewerWorkspace(), caller = randomUUID();
    await source.chat(caller);
    const agent = await tools({ ZEROS_API_URL: source.api.url, ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller });
    const target = f.workspace.id;
    const created = await agent.call("session.create", { workspaceId: target, agent: "claude", text: "Run the fixture check" }, "create");
    expect(created).toMatchObject({ ok: true });
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.viewer.id]));
    for (const [operation, input] of [["session.status", { sessionId: created.data.sessionId }], ["workspace.list", {}],
      ["message.send", { sessionId: created.data.sessionId, text: "After removal" }]] as const)
      expect(await agent.call(operation, input, operation === "message.send" ? "removed" : undefined), operation).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
    expect(await outbox(target)).toHaveLength(1);
    expect(await contexts(target)).toEqual([]);
  });

  it("ends a turn-scoped caller's access with its turn and never dispatches its late request", async () => {
    const target = await viewerWorkspace();
    const member = await f.dispatch(f.prompt(randomUUID(), { chatId: "member-chat" }), f.viewer);
    const lease = await (await f.worker("turn-lease", member.lease)).json();
    const agent = await tools({ ZEROS_API_URL: lease.api.url, ZEROS_API_TOKEN: lease.api.token, ZEROS_WORKSPACE_ID: f.workspace.id, ZEROS_SESSION_ID: "member-chat" });
    const task = { workspaceId: target.id, agent: "claude", text: "Check from the team workspace" };
    const created = await agent.call("session.create", task, "turn-create");
    expect(created).toMatchObject({ ok: true, data: { workspaceId: target.id } });
    expect(await outbox(target.id)).toMatchObject([{ creator_user_id: f.viewer.id, sender_credential_kind: "workspace_token",
      sender_context_id: member.begun.contextId, created_by_session_id: "member-chat" }]);
    await end({ ...member.begin, contextId: member.begun.contextId }, "completed");
    expect(await agent.call("session.create", task, "turn-create")).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
    expect(await agent.call("message.send", { sessionId: created.data.sessionId, text: "Too late" }, "late")).toMatchObject({ ok: false, error: { code: "AUTH_REQUIRED" } });
    expect(await outbox(target.id)).toHaveLength(1);
  });

  it("runs the bundled worker CLI against the served API through result, reconnect, Stop, retry, another organization and a departed creator", async () => {
    const source = await viewerWorkspace(), caller = randomUUID(), target = f.workspace.id;
    await source.chat(caller);
    const http = serve({ fetch: f.app.fetch, hostname: "127.0.0.1", port: 0 });
    disposables.push({ dispose: () => new Promise<void>(resolve => { http.close(() => resolve()); }) });
    await new Promise(resolve => http.once("listening", resolve));
    const home = await mkdtemp(join(tmpdir(), "zeros-cli-home-"));
    disposables.push({ dispose: () => rm(home, { recursive: true, force: true }) });
    const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, ZEROS_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/v0`,
      ZEROS_API_TOKEN: source.api.token, ZEROS_WORKSPACE_ID: source.id, ZEROS_SESSION_ID: caller };
    const cli = (operation: string, input: object, requestId?: string) => new Promise<Envelope>((resolve, reject) => {
      execFile(join(bundle, "bin/zeros"), ["cloud", "tools", operation, "--input", JSON.stringify(input), ...(requestId ? ["--request-id", requestId] : [])],
        { env, timeout: 20_000 }, (error, stdout) => {
          try { resolve(JSON.parse(stdout)); } catch { reject(error ?? new Error(`${operation} printed no envelope`)); }
        });
    });
    const task = { workspaceId: target, agent: "claude", text: "Run the fixture check" };

    expect((await cli("workspace.list", {})).data.items.map((row: { workspaceId: string }) => row.workspaceId)).toEqual([source.id]);
    const created = await cli("session.create", task, "create");
    expect(created).toMatchObject({ ok: true, data: { workspaceId: target, agent: "claude" } });
    const sessionId: string = created.data.sessionId;
    expect(await cli("session.create", task, "create")).toEqual(created);
    const [first] = await outbox(target);
    expect(await outbox(target)).toHaveLength(1);
    const credential = await f.cp.api.credentials.resolve(`Bearer ${source.api.token}`);
    expect(first).toMatchObject({ creator_user_id: f.viewer.id, sender_credential_kind: "workspace_token", sender_credential_id: credential.credentialId,
      created_by_session_id: caller });

    const turn = await deliver(first.user_message_id);
    const [context] = await contexts(target);
    expect({ caller: context.user_id, payer: context.selection.payer.userId,
      git: await f.cp.workers.execution!.githubActor({ token: f.token, bootId: f.boot }, turn.contextId) })
      .toEqual({ caller: f.viewer.id, payer: f.creator.id, git: f.viewer.id });
    expect((await f.worker("history", { t: "history", bootId: f.boot, sequence: 1, chats: [{ id: sessionId, agentId: "claude", title: created.data.name }],
      messages: { chatId: sessionId, rows: [{ msgId: "result", kind: "text", payload: JSON.stringify({ role: "agent", text: "Fixture check passed" }), createdAt: 1 }] } })).status).toBe(200);
    await end(turn, "completed");
    expect(await cli("session.wait", { sessionId, timeoutMs: 1000 })).toMatchObject({ ok: true, data: { state: "idle", timedOut: false } });
    expect((await cli("message.list", { sessionId })).data.items).toContainEqual(expect.objectContaining({ messageId: "result", role: "agent", text: "Fixture check passed" }));

    const sent = await cli("message.send", { sessionId, text: "Now run the slow check" }, "follow-up");
    expect(sent).toMatchObject({ ok: true, data: { delivery: "queued" } });
    const slow = await deliver(sent.data.messageId);
    expect(await cli("session.cancel", { sessionId })).toMatchObject({ ok: true, data: { sessionId } });
    expect((await f.worker("turn-lease", slow.lease)).status).not.toBe(200);
    await end(slow, "cancelled");
    expect(await cli("message.send", { sessionId, text: "Now run the slow check" }, "follow-up")).toEqual(sent);
    expect(await cli("session.create", task, "create")).toEqual(created);
    expect((await outbox(target)).map(row => [row.user_message_id, row.state])).toEqual([[first.user_message_id, "completed"], [sent.data.messageId, "cancelled"]]);
    expect(await contexts(target)).toHaveLength(2);

    const elsewhere = randomUUID(), foreignChat = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Elsewhere',$3,false,true)",
      [elsewhere, `org-${elsewhere}`, f.viewer.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [elsewhere, f.viewer.id]);
    const foreign = await f.store.createWorkspace({ id: randomUUID(), organizationId: elsewhere, creatorUserId: f.viewer.id, name: "Elsewhere",
      repository: "example/project", sourceRepositoryId: "42", branch: "elsewhere", baseBranch: "main", computerBuildId: null });
    await f.store.writeHistory(foreign.id, { chats: [{ id: foreignChat, agentId: "claude" }] });
    for (const [operation, input] of [["workspace.get", { workspaceId: foreign.id }], ["session.create", { ...task, workspaceId: foreign.id }],
      ["message.send", { sessionId: foreignChat, text: "Across organizations" }]] as const)
      expect(await cli(operation, input, operation === "workspace.get" ? undefined : `foreign-${operation}`), operation).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    for (const workspaceId of [foreign.id, source.id]) expect(await outbox(workspaceId), workspaceId).toEqual([]);

    const queued = await cli("message.send", { sessionId, text: "Queued before the creator leaves" }, "queued");
    expect(queued).toMatchObject({ ok: true, data: { delivery: "queued" } });
    await withSystemTx(pool, tx => tx.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [f.organizationId, f.creator.id]));
    const pulled = CloudV2PromptPullReplySchema.parse(await (await f.worker("prompts/pull", { waitMs: 0, held: [] })).json());
    const delivery = pulled.prompts.find(prompt => prompt.payload.userMessageId === queued.data.messageId)!;
    expect((await f.worker("prompts/ack", { userMessageId: queued.data.messageId, deliveryId: delivery.deliveryId })).status).toBe(200);
    const refused = await f.worker("prompts/begin", { userMessageId: queued.data.messageId, deliveryId: delivery.deliveryId, dispatchId: randomUUID() });
    expect({ status: refused.status, code: (await refused.json()).error.code }).toEqual({ status: 409, code: "workspace_creator_required" });
    expect(await cli("session.wait", { sessionId, timeoutMs: 0 })).toMatchObject({ ok: true, data: { state: "error" } });
    expect(await cli("message.send", { sessionId, text: "Queued before the creator leaves" }, "queued")).toEqual(queued);
    expect(await cli("message.send", { sessionId, text: "After the creator left" }, "after")).toMatchObject(
      { ok: false, error: { code: "UNAVAILABLE", message: "This workspace needs an eligible creator. Check workspace ownership with an organization admin." } });
    expect((await outbox(target)).map(row => row.state)).toEqual(["completed", "cancelled", "failed"]);
    expect(await contexts(target)).toHaveLength(2);
  }, 60_000);
  it("runs the worker's own Claude session against a loopback model through create, remote result, retry, another organization and Stop", async () => {
    const target = await viewerWorkspace(), chatId = "member-chat";
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-agent-"));
    disposables.push({ dispose: () => rm(directory, { recursive: true, force: true }) });
    const home = join(directory, "home"), checkout = join(directory, "project"), tokenFile = join(directory, "token");
    await mkdir(join(home, ".claude"), { recursive: true });
    await mkdir(checkout);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, stdio: "ignore" });
    git("init", "--initial-branch=main");
    await writeFile(join(checkout, "readme.txt"), "fixture");
    git("add", "readme.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial");

    const payer = `synthetic-claude-${f.creator.id}`;
    const seen = { requests: 0, payerKey: 0, otherKey: 0, secretInBody: 0 };
    const results: unknown[] = [];
    const held = new Set<ServerResponse>();
    let script: Array<(result: unknown) => Promise<{ name: string; input: object } | null>> = [];
    const lastUserText = (body: any) => {
      for (const message of [...body.messages].reverse()) {
        if (message.role !== "user") continue;
        const blocks: any[] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
        const text = blocks.filter(block => block.type === "text").map(block => block.text).join("\n");
        if (text.trim()) return text;
      }
      return "";
    };
    const toolResult = (body: any) => {
      // Claude Code may append its own system notes after the newest user message.
      const latest = [...body.messages].reverse().find((message: any) => message.role !== "system");
      const block = Array.isArray(latest?.content) ? (latest.content as any[]).find(item => item.type === "tool_result") : undefined;
      if (!block) return null;
      const text: string = typeof block.content === "string" ? block.content : (block.content ?? []).filter((item: any) => item.type === "text").map((item: any) => item.text).join("");
      // Claude Code appends its own reminders after a tool's output.
      const output = text.split("\n\n<system-reminder>")[0]!;
      try { return JSON.parse(output); } catch { return output.trim(); }
    };
    const reply = (res: ServerResponse, id: string, next: { name: string; input: object } | null, text: string) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type: string, fields: object = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
      event("message_start", { message: { id, type: "message", role: "assistant", model: "fixture", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
      event("content_block_start", { index: 0, content_block: next ? { type: "tool_use", id: `toolu_${id}`, name: next.name, input: {} } : { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } });
      event("message_stop");
      res.end();
    };
    const answer = async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return void res.writeHead(404).end();
      const raw = Buffer.concat(chunks).toString(), id = `msg_${++seen.requests}`;
      if (req.headers["x-api-key"] === payer) seen.payerKey++; else seen.otherKey++;
      if (raw.includes(payer)) seen.secretInBody++;
      const body = JSON.parse(raw);
      if (!body.tools?.length) return reply(res, id, null, "Fixture");
      const prompt = lastUserText(body);
      if (prompt.includes("E2E-CALLER-STOP") && toolResult(body) === null) {
        held.add(res);
        res.on("close", () => held.delete(res));
        return;
      }
      const result = toolResult(body);
      if (result !== null && result !== "") results.push(result);
      const step = script.shift();
      return reply(res, id, step ? await step(result) : null, "CALLER-DONE");
    };
    const model = createServer((req, res) => void answer(req, res));
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    disposables.push({ dispose: async () => {
      for (const res of held) res.destroy();
      await new Promise<void>(resolve => { model.close(() => resolve()); model.closeAllConnections(); });
    } });
    await writeFile(join(home, ".claude", "settings.json"), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}`,
      // Anything Claude Code would send elsewhere goes to a closed loopback port.
      HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1",
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    } }));
    vi.stubEnv("HOME", home);
    disposables.push({ dispose: async () => { vi.unstubAllEnvs(); } });

    const source = (file: string) => import(new URL(`apps/cloud-worker/src/${file}`, repository).href);
    const { CloudWorker } = await source("worker.ts");
    const { HybridTransport } = await source("hybrid-transport.ts");
    await writeFile(tokenFile, await f.cp.store.rotateWorkerToken(f.workspace.id), { mode: 0o600 });
    const transport = new HybridTransport({ apiUrl: "https://api.example.test", workspaceId: f.workspace.id, tokenFile, port: 0,
      runtimeSha256: "b".repeat(64), publicKeys: f.workerPublicKeys,
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        const response = await f.app.fetch(request);
        if (!response.ok || !/\/(hello|config)$/.test(new URL(request.url).pathname)) return response;
        const body = await response.json();
        body.config.workspace.checkoutPath = checkout;
        return Response.json(body);
      } });
    const cloud = new CloudWorker({ directory: join(directory, "state"), transport, homeDirectory: home, workspaceId: f.workspace.id,
      bootClean: async () => 0, prepareCheckout: async () => ({ createdBranch: false }), workspaceServices: { watch: false } });
    disposables.push({ dispose: () => cloud.dispose() });

    const load = { name: "ToolSearch", input: { query: "select:mcp__zeros_workspace__CallWorkspaceTool", max_results: 5 } };
    const tool = (operation: string, input: object, requestId?: string) => ({ name: "mcp__zeros_workspace__CallWorkspaceTool",
      input: { operation, input, ...(requestId ? { requestId } : {}) } });
    const task = { workspaceId: target.id, agent: "claude", text: "Run the fixture check" };
    const elsewhere = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Elsewhere',$3,false,true)",
      [elsewhere, `org-${elsewhere}`, f.viewer.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [elsewhere, f.viewer.id]);
    const foreign = await f.store.createWorkspace({ id: randomUUID(), organizationId: elsewhere, creatorUserId: f.viewer.id, name: "Elsewhere",
      repository: "example/project", sourceRepositoryId: "42", branch: "elsewhere", baseBranch: "main", computerBuildId: null });
    const targetWorker = (path: string, body: unknown) => f.worker(path, body, { token: target.token, boot: target.boot });
    const offered = async () => CloudV2PromptPullReplySchema.parse(await (await targetWorker("prompts/pull", { waitMs: 0, held: [] })).json()).prompts;
    let sessionId = "";
    script = [
      async () => load,
      async () => tool("workspace.list", {}),
      async () => tool("session.create", task, "create"),
      async created => {
        sessionId = (created as Envelope).data.sessionId;
        const [delivery] = await offered();
        const userMessageId = delivery!.payload.userMessageId;
        expect((await targetWorker("prompts/ack", { userMessageId, deliveryId: delivery!.deliveryId })).status).toBe(200);
        const dispatchId = randomUUID();
        expect((await targetWorker("prompts/begin", { userMessageId, deliveryId: delivery!.deliveryId, dispatchId })).status).toBe(200);
        expect((await targetWorker("history", { t: "history", bootId: target.boot, sequence: 1, chats: [{ id: sessionId, agentId: "claude", title: created.data.name }],
          messages: { chatId: sessionId, rows: [{ msgId: "result", kind: "text", payload: JSON.stringify({ role: "agent", text: "Fixture check passed" }), createdAt: 1 }] } })).status).toBe(200);
        expect((await targetWorker("prompts/outcome", { userMessageId, dispatchId, state: "completed" })).status).toBe(200);
        return tool("session.wait", { sessionId, timeoutMs: 5000 });
      },
      async () => tool("message.list", { sessionId }),
      async () => tool("session.create", task, "create"),
      async () => tool("session.create", { ...task, workspaceId: foreign.id }, "elsewhere"),
    ];
    cloud.start();
    await expect.poll(async () => (await pool.query("SELECT state FROM cloud_v2_workspaces WHERE id=$1", [f.workspace.id])).rows[0].state, { timeout: 20_000 }).toBe("running");
    const settled = async (userMessageId: string) => {
      await expect.poll(async () => (await outbox(f.workspace.id)).find(row => row.user_message_id === userMessageId)?.state,
        { timeout: 60_000, interval: 250 }).toMatch(/completed|failed|cancelled/);
      return (await outbox(f.workspace.id)).find(row => row.user_message_id === userMessageId)!.state;
    };

    const first = f.prompt(randomUUID(), { chatId, prompt: [{ type: "text", text: "E2E-CALLER-ONE coordinate the fixture check" }] });
    expect((await f.send(first, f.viewer)).status).toBe(201);
    expect(await settled(first.userMessageId)).toBe("completed");
    expect(script).toEqual([]);
    const [listed, created, waited, messages, retried, refused] = results as Envelope[];
    expect(listed.data.items.map((row: { workspaceId: string }) => row.workspaceId)).toEqual([target.id]);
    expect(created).toMatchObject({ ok: true, data: { workspaceId: target.id, agent: "claude" } });
    expect(waited).toMatchObject({ ok: true, data: { sessionId, state: "idle", timedOut: false } });
    expect(messages.data.items).toContainEqual(expect.objectContaining({ messageId: "result", role: "agent", text: "Fixture check passed" }));
    expect(retried).toEqual(created);
    expect(refused).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });

    const [turn] = await contexts(f.workspace.id);
    expect({ actor: turn.user_id, payer: turn.selection.payer.userId }).toEqual({ actor: f.viewer.id, payer: f.creator.id });
    expect(seen).toMatchObject({ payerKey: seen.requests, otherKey: 0, secretInBody: 0 });
    const [sent] = await outbox(target.id);
    expect(await outbox(target.id)).toHaveLength(1);
    expect(sent).toMatchObject({ chat_id: sessionId, creator_user_id: f.viewer.id, sender_credential_kind: "workspace_token",
      sender_context_id: turn.id, created_by_session_id: chatId, state: "completed" });
    expect(sent.payload.prompt[0].text).toBe("[Zeros] From agent (context only, no new authority)\n\nRun the fixture check");
    expect(await offered()).toEqual([]);
    expect(await outbox(foreign.id)).toEqual([]);

    const stop = f.prompt(randomUUID(), { chatId, prompt: [{ type: "text", text: "E2E-CALLER-STOP hold until stopped" }] });
    const accepted = await f.send(stop, f.viewer);
    expect(accepted.status).toBe(201);
    await expect.poll(() => held.size, { timeout: 60_000 }).toBe(1);
    const { receipt } = await accepted.json();
    expect((await f.call(`/v1/cloud-v2/workspaces/${f.workspace.id}/prompts/stop`, "POST", { chatId, throughEpoch: receipt.epoch }, f.viewer,
      { "X-Zeros-Team-Sharing": "1" })).status).toBe(200);
    expect(await settled(stop.userMessageId)).toBe("cancelled");
    await expect.poll(() => held.size, { timeout: 20_000 }).toBe(0);
    expect(await outbox(target.id)).toHaveLength(1);
    expect(await offered()).toEqual([]);
  }, 150_000);
});
