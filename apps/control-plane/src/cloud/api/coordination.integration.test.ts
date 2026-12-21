import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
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

type Envelope = { ok: boolean; data?: any; error?: { code: string } };
type WorkerTools = { WorkspaceToolsMcp: any; WorkspaceAgentTools: any };

const nativeFetch = globalThis.fetch;
const workerRoot = fileURLToPath(new URL("../../../../cloud-worker/", import.meta.url));

/** The VM's `zeros` CLI: its entry bundled with the worker's own esbuild and
 * the options scripts/build.mjs uses for it, run through the shipped launcher.
 * The full build needs Node 24 and this suite also runs on Node 22. */
async function bundleCli(): Promise<string> {
  const { build } = await import(pathToFileURL(createRequire(join(workerRoot, "package.json")).resolve("esbuild")).href);
  const { WORKER_ENTRY_POINTS } = await import(pathToFileURL(join(workerRoot, "scripts/entries.mjs")).href);
  const out = await mkdtemp(join(tmpdir(), "zeros-cli-"));
  await build({ absWorkingDir: workerRoot, entryPoints: { zeros: WORKER_ENTRY_POINTS.zeros }, outdir: out, outExtension: { ".js": ".mjs" },
    bundle: true, platform: "node", target: "node24", format: "esm", splitting: true, chunkNames: "zeros-[hash]", logLevel: "silent",
    banner: { js: 'import { createRequire as createRuntimeRequire } from "node:module"; const require = createRuntimeRequire(import.meta.url);' } });
  await mkdir(join(out, "bin"));
  await copyFile(join(workerRoot, "bin/zeros"), join(out, "bin/zeros"));
  await chmod(join(out, "bin/zeros"), 0o755);
  return out;
}

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** One Cloud workspace's agent coordinates another's through the worker's own
 * `zeros_workspace` tool server, the Workspace API and the worker routes, all
 * against PostgreSQL. Provider turns are fixture dispatches: nothing reaches a
 * provider or is paid for. */
database("Cloud-to-Cloud coordination through the worker's workspace tools and PostgreSQL", () => {
  let pool: pg.Pool, f: ExecutionFixture, worker: WorkerTools, bundle: string;
  const disposables: Array<{ dispose(): Promise<void> }> = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 });
    const source = (path: string) => import(new URL(`../../../../cloud-worker/src/mcp/${path}`, import.meta.url).href);
    worker = { ...await source("workspace-tools.ts"), ...await source("agent-tools.ts") };
    bundle = await bundleCli();
  }, 60_000);
  beforeEach(async () => {
    f = await executionFixture(pool);
    await f.login(); await f.activate();
    expect((await f.hello()).status).toBe(200);
    const github = f.fetcher;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://api.example.test") return f.app.fetch(new Request(input, init));
      if (url.hostname === "127.0.0.1") return nativeFetch(input, init);
      return github(input as string, init);
    });
  });
  afterEach(async () => {
    await Promise.all(disposables.splice(0).map(item => item.dispose()));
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

    expect((await f.worker("history", { t: "history", bootId: f.boot, sequence: 1, chats: [{ id: sessionId, agentId: "claude" }],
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
    /** Each call is a new CLI process: a fresh connection with only the request ID carried over. */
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
    expect((await f.worker("history", { t: "history", bootId: f.boot, sequence: 1, chats: [{ id: sessionId, agentId: "claude" }],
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
});
