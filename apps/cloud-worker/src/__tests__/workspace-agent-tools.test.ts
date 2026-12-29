import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { TurnService } from "../workspace/turns";
import { afterEach, expect, it, vi } from "vitest";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeDriver, FakeRelay, browserFrame, config } from "./worker-fixtures";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";

const serverId = "33333333-3333-4333-8333-333333333333";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it.each(["codex", "cursor"] as const)("gives a %s execution the workspace tools beside the user's own MCP server, without review tools when review is off", async agentId => {
  const f = await repositoryFixture();
  await writeFile(join(f.root, "readme.txt"), "initial\nchanged by agent\n");
  const relay = new FakeRelay(), drivers: FakeDriver[] = [];
  const factory = () => { const driver = new FakeDriver(); drivers.push(driver); return driver; };
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: factory, cursor: factory } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agents: { ...config.agents, cursor: { apiKey: "fixture-cursor-key" } }, workspace: f.scope.workspace,
    mcpServers: [{ id: serverId, name: "fixture", transport: "http" as const, url: "https://mcp.example.test", auth: "none" as const }] });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: f.scope.key }));
  await expect.poll(() => drivers[0]?.opened?.mcpServers).toBeDefined();
  const servers = drivers[0].opened!.mcpServers!;
  expect(Object.keys(servers).sort()).toEqual([`fixture_${serverId.replaceAll("-", "")}`, "zeros_workspace"]);
  const tools = servers.zeros_workspace;
  const client = new Client({ name: "fixture-agent", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
  expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(["GetTerminalOutput", "GetWorkspaceDiff", "artifact_present", "visualize_compile", "visualize_create", "visualize_present"]);
  expect((await client.callTool({ name: "code_review_list", arguments: {} })).isError).toBe(true);
  const diff = await client.callTool({ name: "GetWorkspaceDiff", arguments: {} }) as { content: Array<{ text: string }> };
  expect(diff.content[0].text).toContain("+changed by agent");
  const terminal = await client.callTool({ name: "GetTerminalOutput", arguments: {} }) as { isError?: boolean; content: Array<{ text: string }> };
  expect(terminal.isError).toBe(true); expect(terminal.content[0].text).toContain("TERMINAL_NOT_FOUND");
});

it("keeps the read-only tools working across Stop without reopening the native driver when review is off", async () => {
  const f = await repositoryFixture();
  await writeFile(join(f.root, "readme.txt"), "initial\nafter stop\n");
  const relay = new FakeRelay(), drivers: FakeDriver[] = [];
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, workspace: f.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const created = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.scope.key });
  await relay.request(CLIENT_A, created);
  const sessionId = (relay.response(created.id) as unknown as { session: { sessionId: string } }).session.sessionId;
  const first = browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "user-1", prompt: [{ type: "text", text: "work" }] });
  await relay.request(CLIENT_A, first);
  await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
  const tools = drivers[0].opened!.mcpServers!.zeros_workspace;
  await relay.request(CLIENT_A, browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId }));
  await expect.poll(() => relay.response(first.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
  const client = new Client({ name: "fixture-agent", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
  const diff = await client.callTool({ name: "GetWorkspaceDiff", arguments: {} }) as { isError?: boolean; content: Array<{ text: string }> };
  expect(diff.isError).toBeFalsy(); expect(diff.content[0].text).toContain("+after stop");
  const next = browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "user-2", prompt: [{ type: "text", text: "again" }] });
  await relay.request(CLIENT_A, next);
  await expect.poll(() => drivers[0].prompts.length).toBe(2);
  expect(drivers).toHaveLength(1);
  drivers[0].complete();
});

it("reads the setup output through GetTerminalOutput source setup, and says when there is none", async () => {
  const f = await repositoryFixture();
  const relay = new FakeRelay(), drivers: FakeDriver[] = [];
  let release!: () => void; const ran = new Promise<void>(resolve => { release = resolve; });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => ({ createdBranch: true }),
    workspaceServices: { watch: false }, drivers: { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } },
    setupRunner: async (_file, _args, options) => { options.output(Buffer.from("installing\r\ninstalled 42 packages\n")); release(); return 0; } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, workspace: { ...f.scope.workspace, setup: "pnpm install" } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await ran;
  await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.scope.key }));
  await expect.poll(() => drivers[0]?.opened?.mcpServers).toBeDefined();
  const tools = drivers[0].opened!.mcpServers!.zeros_workspace;
  const client = new Client({ name: "fixture-agent", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
  const read = async () => await client.callTool({ name: "GetTerminalOutput", arguments: { source: "setup" } }) as { isError?: boolean; content: Array<{ text: string }> };
  await expect.poll(async () => (await read()).content[0].text).toBe('{"state":"passed"}\ninstalling\ninstalled 42 packages');
  const details = await client.callTool({ name: "GetTerminalOutput", arguments: { source: "setup" } });
  expect(details.structuredContent).toEqual({ state: "passed" });
  const shells = await client.callTool({ name: "GetTerminalOutput", arguments: { source: "run_script" } }) as { isError?: boolean; content: Array<{ text: string }> };
  expect(shells.isError).toBe(true); expect(shells.content[0].text).toContain("no open terminal of that kind");
});

it("offers RunLocalCommand only when the configuration allows it, sends the chat's command to the control plane, and Stop cancels it", async () => {
  const f = await repositoryFixture();
  const pending: Array<{ request: { chatId: string; executionId: string; input: unknown }; signal: AbortSignal }> = [];
  const retired: Array<{ chatId: string; executionId: string }> = [];
  const relay = Object.assign(new FakeRelay(), {
    localCommand: (request: { chatId: string; executionId: string; input: unknown }, signal: AbortSignal) =>
      new Promise<{ result: { outcome: "cancelled" }; acknowledge(): Promise<void> }>(resolve => { pending.push({ request, signal });
        signal.addEventListener("abort", () => resolve({ result: { outcome: "cancelled" }, acknowledge: async () => {} }), { once: true }); }),
    retireLocalCommandSender: async (request: { chatId: string; executionId: string }) => { retired.push(request); },
  });
  const drivers: FakeDriver[] = [];
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const connect = async (driver: FakeDriver) => {
    const tools = driver.opened!.mcpServers!.zeros_workspace;
    const client = new Client({ name: "fixture-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
    return client;
  };
  await relay.receive({ ...config, workspace: f.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const plain = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "plain", cwd: f.scope.key });
  await relay.request(CLIENT_A, plain);
  await expect.poll(() => drivers[0]?.opened?.mcpServers).toBeDefined();
  expect((await (await connect(drivers[0])).listTools()).tools.map(tool => tool.name)).not.toContain("RunLocalCommand");

  await relay.receive({ ...config, workspace: f.scope.workspace, localCommands: 1, loginRevision: "1" });
  const created = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "local", cwd: f.scope.key });
  await relay.request(CLIENT_A, created);
  const sessionId = (relay.response(created.id) as unknown as { session: { sessionId: string } }).session.sessionId;
  const prompt = browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "user-1", prompt: [{ type: "text", text: "run it" }] });
  await relay.request(CLIENT_A, prompt);
  await expect.poll(() => drivers.find(driver => driver.prompts.length)?.opened).toBeDefined();
  const driver = drivers.find(candidate => candidate.prompts.length)!;
  const client = await connect(driver);
  expect((await client.listTools()).tools.map(tool => tool.name)).toContain("RunLocalCommand");
  const running = client.callTool({ name: "RunLocalCommand", arguments: { command: "open -a Simulator" } }) as Promise<{ content: Array<{ text: string }> }>;
  await expect.poll(() => pending.length).toBe(1);
  // executionId is the native execution identity (the wire's), the same one retire-sender names; never the tool grant's id.
  expect(pending[0]!.request).toEqual({ chatId: "local", executionId: sessionId, input: { command: "open -a Simulator" } });
  // The relay prompt that started this turn retired the chat's previous sender first.
  expect(retired).toEqual([{ chatId: "local", executionId: sessionId }]);
  expect(worker.runtimeCensus.tools).toBe(true);
  await relay.request(CLIENT_A, browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId }));
  await expect.poll(() => pending[0]!.signal.aborted).toBe(true);
  expect((await running).content[0].text.split("\n")[0]).toBe("outcome: cancelled");
});

it("offers NotifyUser only with notifyUser: 1, delivers once per turn to the route and attached apps, and again next turn", async () => {
  const f = await repositoryFixture();
  const delivered: Array<Record<string, unknown>> = [];
  const relay = Object.assign(new FakeRelay(), { notifyUser: async (request: Record<string, unknown>) => { delivered.push(request); return "sent" as const; } });
  const drivers: FakeDriver[] = [];
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const connect = async (driver: FakeDriver) => {
    const tools = driver.opened!.mcpServers!.zeros_workspace;
    const client = new Client({ name: "fixture-agent", version: "1" }); cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(tools.url), { requestInit: { headers: tools.headers } }));
    return client;
  };
  await relay.receive({ ...config, workspace: f.scope.workspace });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const plain = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "plain", cwd: f.scope.key });
  await relay.request(CLIENT_A, plain);
  await expect.poll(() => drivers[0]?.opened?.mcpServers).toBeDefined();
  expect((await (await connect(drivers[0]!)).listTools()).tools.map(tool => tool.name)).not.toContain("NotifyUser");

  await relay.receive({ ...config, workspace: f.scope.workspace, notifyUser: 1, loginRevision: "1" });
  const created = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "notify", cwd: f.scope.key });
  await relay.request(CLIENT_A, created);
  const sessionId = (relay.response(created.id) as unknown as { session: { sessionId: string } }).session.sessionId;
  const turn = async (userMessageId: string) => {
    await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId, prompt: [{ type: "text", text: "go" }] }));
    await expect.poll(() => drivers.find(driver => driver.prompts.length)?.opened).toBeDefined();
  };
  await turn("user-1");
  const driver = drivers.find(candidate => candidate.prompts.length)!;
  const client = await connect(driver);
  expect((await client.listTools()).tools.map(tool => tool.name)).toContain("NotifyUser");
  const args = { title: "Ready for review", message: "The login fix is ready.", kind: "review" };
  const first = await client.callTool({ name: "NotifyUser", arguments: args }) as { content: Array<{ text: string }> };
  expect(first.content[0]!.text).toMatch(/^Notified the person/);
  const again = await client.callTool({ name: "NotifyUser", arguments: args }) as { content: Array<{ text: string }> };
  expect(again.content[0]!.text).toMatch(/^Already notified this turn/);
  expect(delivered).toEqual([{ notificationId: expect.stringMatching(/^[0-9a-f-]{36}$/), chatId: "notify", userMessageId: "user-1", executionId: sessionId, ...args }]);
  const attention = relay.bridge("AGENT_SESSION_UPDATE").filter(({ frame }) =>
    (frame as { notification: { update: { sessionUpdate: string } } }).notification.update.sessionUpdate === "attention");
  expect(attention).toHaveLength(1);
  expect(attention[0]!.frame).toMatchObject({ chatId: "notify", notification: { update: { sessionUpdate: "attention", notificationId: delivered[0]!.notificationId, ...args } } });

  driver.complete();
  await expect.poll(() => relay.bridge("AGENT_PROMPT_COMPLETE").length).toBeGreaterThan(0);
  await turn("user-2");
  await expect.poll(() => driver.prompts.length).toBe(2);
  const next = await client.callTool({ name: "NotifyUser", arguments: args }) as { content: Array<{ text: string }> };
  expect(next.content[0]!.text).toMatch(/^Notified the person/);
  expect(delivered).toHaveLength(2);
  expect(delivered[1]).toMatchObject({ userMessageId: "user-2", executionId: sessionId });
});

it.each([1, undefined] as const)("hands work to the owner's computers for a turn that runs, where the configuration says that they have one: %s", async agentHandovers => {
  const f = await repositoryFixture(), asked: unknown[] = [];
  const driver = new FakeDriver(), relay = Object.assign(new FakeRelay(), { agentHandover: async (...call: unknown[]) => { asked.push(call.slice(0, 2)); return { computers: [] }; } });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {}, workspaceServices: { watch: false }, drivers: { codex: () => driver } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, workspace: f.scope.workspace, api: { url: "https://api.example.test/api/v0", token: "zw2a_" + "A".repeat(43) }, ...(agentHandovers ? { agentHandovers } : {}) });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const create = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "caller", cwd: f.scope.key });
  await relay.request(CLIENT_A, create);
  await expect.poll(() => driver.opened?.mcpServers).toBeDefined();
  const { url, headers } = driver.opened!.mcpServers!.zeros_workspace, client = new Client({ name: "fixture-agent", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  expect(JSON.stringify((await client.listTools()).tools).includes("computer.list")).toBe(!!agentHandovers);
  const listed = await client.callTool({ name: "CallWorkspaceTool", arguments: { operation: "computer.list" } });
  expect(listed.structuredContent).toMatchObject(agentHandovers ? { ok: true, data: { items: [] } } : { ok: false, error: { code: "USAGE" } });
  expect(asked).toEqual(agentHandovers ? [["/computers", { chatId: "caller", contextId: undefined }]] : []);
});

it.each([true, false])("binds the shared tools to the admitted Cloud turn and fences Stop (delivery %s)", async delivery => {
  const f = await repositoryFixture();
  const driver = new FakeDriver(), relay = new FakeRelay();
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => {},
    workspaceServices: { watch: false }, drivers: { codex: () => driver } });
  cleanups.push(() => worker.dispose());
  worker.start();
  const api = { url: "https://api.example.test/api/v0", token: "zw2a_" + "A".repeat(43) };
  await relay.receive({ ...config, workspace: f.scope.workspace, api, ...(delivery ? { promptOutbox: 1 as const } : {}) });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const create = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "caller", cwd: f.scope.key });
  await relay.request(CLIENT_A, create);
  const sessionId = (relay.response(create.id) as unknown as { session: { sessionId: string } }).session.sessionId;
  await expect.poll(() => driver.opened?.mcpServers).toBeDefined();
  const reg = driver.opened!.mcpServers!.zeros_workspace;
  const client = new Client({ name: "fixture-agent", version: "1" });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(reg.url), { requestInit: { headers: reg.headers } }));
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["ListWorkspaceTools", "CallWorkspaceTool"]));
  const discover = () => client.callTool({ name: "ListWorkspaceTools", arguments: { name: "session.create" } });
  expect((await discover()).structuredContent).toMatchObject({ data: { operations: [{ available: false }] } });
  await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "m", prompt: [{ type: "text", text: "coordinate" }] }));
  await expect.poll(() => driver.prompts.length).toBe(1);
  const result = await discover();
  expect(result.structuredContent).toMatchObject({ data: { sessionId: "caller", operations: [{ available: delivery }] } });
  expect((await client.callTool({ name: "ListWorkspaceTools", arguments: { name: "session.list" } })).structuredContent)
    .toMatchObject({ data: { operations: [{ available: true }] } });
  expect(JSON.stringify(result)).not.toContain(api.token);
  await relay.request(CLIENT_A, browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId }));
  await expect(discover()).rejects.toThrow();
});

it("sends the original first message if setup passes while the turn waits for its snapshot", async () => {
  const f = await repositoryFixture(), relay = new FakeRelay(), driver = new FakeDriver();
  let finish!: (code: number) => void, release!: () => void;
  const result = new Promise<number>(resolve => { finish = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const begin = vi.spyOn(TurnService.prototype, "begin").mockImplementationOnce(() => held);
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => ({ createdBranch: true }),
    workspaceServices: { watch: false }, drivers: { codex: () => driver }, setupRunner: async () => result });
  cleanups.push(async () => { release(); finish(0); begin.mockRestore(); await worker.dispose(); });
  worker.start();
  await relay.receive({ ...config, workspace: { ...f.scope.workspace, setup: "make install" } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const created = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.scope.key });
  await relay.request(CLIENT_A, created);
  const sessionId = (relay.response(created.id) as unknown as { session: { sessionId: string } }).session.sessionId;
  const prompt = [{ type: "text", text: "test" }];
  await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "one", prompt }));
  await expect.poll(() => begin.mock.calls.length).toBe(1);
  finish(0);
  await expect.poll(async () => {
    const read = browserFrame("WORKSPACE_REQUEST", { op: "workspace.setupInfo", params: {} });
    await relay.request(CLIENT_A, read);
    return (relay.response(read.id) as { result?: { state: string } })?.result?.state;
  }).toBe("passed");
  release();
  await expect.poll(() => driver.prompts).toEqual([prompt]);
  driver.complete();
});

it.each(["an agent change", "a worker restart"])("remembers the wait after an opening /review across %s", async change => {
  const f = await repositoryFixture();
  let finish!: (code: number) => void;
  const held = new Promise<number>(resolve => { finish = resolve; });
  let relay: FakeRelay, worker: CloudWorker, driver: FakeDriver;
  const start = async (createdBranch: boolean) => {
    relay = new FakeRelay();
    driver = new FakeDriver();
    worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => ({ createdBranch }),
      workspaceServices: { watch: false }, drivers: { codex: () => driver, claude: () => (driver = new FakeDriver()) }, setupRunner: async () => held });
    worker.start();
    await relay.receive({ ...config, agents: { ...config.agents, claude: { oauthToken: "offline-claude-placeholder" } },
      workspace: { ...f.scope.workspace, setup: "make install" } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
  };
  const request = async (type: string, fields: Record<string, unknown>) => {
    const frame = browserFrame(type, fields);
    await relay.request(CLIENT_A, frame);
    return relay.response(frame.id);
  };
  const status = async () => (await request("WORKSPACE_REQUEST", { op: "workspace.setupInfo", params: {} }) as { result: { state: string } }).result.state;
  const open = async (agentId: string) => (await request("AGENT_NEW_SESSION", { chatId: "chat", agentId, cwd: f.scope.key }) as unknown as { session: { sessionId: string } }).session.sessionId;
  await start(true);
  cleanups.push(async () => { finish(0); await worker.dispose(); });
  await expect.poll(status).toBe("running");
  let agentId = "codex", sessionId = await open(agentId);
  const send = async (text: string) => {
    const count = driver.prompts.length;
    const frame = browserFrame("AGENT_PROMPT", { agentId, sessionId, chatId: "chat", userMessageId: text, prompt: [{ type: "text", text }] });
    await relay.request(CLIENT_A, frame);
    await expect.poll(() => driver.prompts.length).toBe(count + 1);
    driver.complete();
    await expect.poll(() => relay.response(frame.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    return driver.prompts[count];
  };
  expect(await send("/review")).toEqual([{ type: "text", text: "/review" }]);
  finish(0);
  await expect.poll(status).toBe("passed");
  if (change === "an agent change") {
    expect(await request("WORKSPACE_REQUEST", { op: "chats.switchAgent", params: { chatId: "chat", fromAgentId: agentId, agentId: "claude" } }))
      .toMatchObject({ type: "WORKSPACE_RESPONSE" });
    agentId = "claude";
    sessionId = await open(agentId);
  } else {
    await worker!.dispose();
    await start(false);
  }
  expect(JSON.stringify(await send("next"))).toContain("Workspace setup finished.");
  expect(await send("again")).toEqual([{ type: "text", text: "again" }]);
});

it.each([["claude", 7], ["codex", 7], ["cursor", 7], ["codex", 0]] as const)("sends setup only to %s once per chat and phase, outside message history (exit %i)", async (agentId, exit) => {
  const f = await repositoryFixture(), relay = new FakeRelay(), drivers: FakeDriver[] = [];
  let finish!: (code: number) => void;
  const result = new Promise<number>(resolve => { finish = resolve; });
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const worker = new CloudWorker({ directory: f.state, homeDirectory: f.directory, transport: relay, prepareCheckout: async () => ({ createdBranch: true }),
    workspaceServices: { watch: false }, drivers: { [agentId]: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } },
    setupRunner: async (_file, _args, options) => { options.output(Buffer.from("install step failed\n")); started(); return result; } });
  cleanups.push(async () => { finish(0); await worker.dispose(); });
  worker.start();
  await relay.receive({ ...config, agents: { ...config.agents, claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } },
    workspace: { ...f.scope.workspace, setup: "make install" } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await running;
  const open = async (chatId: string) => {
    const created = browserFrame("AGENT_NEW_SESSION", { agentId, chatId, cwd: f.scope.key });
    await relay.request(CLIENT_A, created);
    const sessionId = (relay.response(created.id) as unknown as { session: { sessionId: string } }).session.sessionId;
    const driver = drivers.at(-1)!;
    return async (text: string) => {
      const count = driver.prompts.length;
      await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId, sessionId, userMessageId: text, prompt: [{ type: "text", text }] }));
      await expect.poll(() => driver.prompts.length).toBe(count + 1);
      driver.complete();
      return driver.prompts[count];
    };
  };
  const custom = await open("custom");
  drivers.at(-1)!.emit({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "project", description: "project" }] });
  expect(await custom("/project test")).toEqual([{ type: "text", text: "/project test" }]);
  const path = await open("path");
  expect(JSON.stringify(await path("/tmp is full. Run the tests"))).toContain("still running");
  const native = await open("native");
  const command = agentId === "codex" ? "/review" : "/compact";
  expect(await native(command)).toEqual([{ type: "text", text: command }]);
  expect(await native("next")).toEqual([{ type: "text", text: "next" }]);
  const one = await open("one"), two = await open("two");
  const initial = JSON.stringify(await one("first"));
  expect(initial.match(/still running/g)).toHaveLength(1);
  expect(initial).toContain("make install");
  expect(initial).toContain("watcher");
  expect(await one("again")).toEqual([{ type: "text", text: "again" }]);
  expect(JSON.stringify(await two("second"))).toContain("still running");
  finish(exit);
  await expect.poll(async () => {
    const read = browserFrame("WORKSPACE_REQUEST", { op: "workspace.setupInfo", params: {} });
    await relay.request(CLIENT_A, read);
    return (relay.response(read.id) as { result?: { state: string } })?.result?.state;
  }).toBe(exit ? "failed" : "passed");
  expect(await one(command)).toEqual([{ type: "text", text: command }]);
  expect(JSON.stringify(await one("check"))).toMatch(exit ? /failed.*7.*install step failed/ : /Workspace setup finished/);
  expect(await one("retry")).toEqual([{ type: "text", text: "retry" }]);
  expect(JSON.stringify(await two("also"))).toContain(exit ? "install step failed" : "Workspace setup finished");
  const fresh = await open("failed");
  expect(await fresh(command)).toEqual([{ type: "text", text: command }]);
  if (exit) expect(JSON.stringify(await fresh("report"))).toContain("failed with exit code 7");
  expect(await fresh("resume")).toEqual([{ type: "text", text: "resume" }]);
  const read = browserFrame("WORKSPACE_REQUEST", { op: "messages.window", params: { chatId: "one" } });
  await relay.request(CLIENT_A, read);
  expect(JSON.stringify(relay.response(read.id))).toContain("first");
  expect(JSON.stringify(relay.response(read.id))).not.toMatch(/still running|install step failed/);
});
