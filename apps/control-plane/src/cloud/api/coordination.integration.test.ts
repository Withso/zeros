import { randomUUID } from "node:crypto";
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
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;

/** One Cloud workspace's agent coordinates another's through the worker's own
 * `zeros_workspace` tool server, the Workspace API and the worker routes, all
 * against PostgreSQL. Provider turns are fixture dispatches: nothing reaches a
 * provider or is paid for. */
database("Cloud-to-Cloud coordination through the worker's workspace tools and PostgreSQL", () => {
  let pool: pg.Pool, f: ExecutionFixture, worker: WorkerTools;
  const servers: Array<{ dispose(): Promise<void> }> = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 4000 });
    const source = (path: string) => import(new URL(`../../../../cloud-worker/src/mcp/${path}`, import.meta.url).href);
    worker = { ...await source("workspace-tools.ts"), ...await source("agent-tools.ts") };
  });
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
    await Promise.all(servers.splice(0).map(server => server.dispose()));
    await f?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  });
  afterAll(() => pool.end());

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
    servers.push(mcp);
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
});
