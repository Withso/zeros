import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOUD_V2_MAX_HISTORY_ROWS, CloudV2WorkerFrameSchema, type CloudV2SetupStatus } from "@zeros/protocol/cloud-v2-relay";
import { MIN_SUPPORTED_PROTOCOL, PROTOCOL_VERSION } from "@zeros/protocol/version";
import type { BridgeMessage, SteerOutcome } from "@zeros/protocol/messages";
import { CloudWorker } from "../worker";
// Test-only renderer import: assert the exact consumer identity boundary.
import { cloudIncoming } from "../../../desktop/src/renderer/platform/bridge/cloud-runtime-wire";
import { cloudScopedId } from "../../../desktop/src/renderer/platform/bridge/cloud-workspace-key";
import { SessionStore } from "../sessions/session-store";
import { UNSUPPORTED_CHAT_OPS } from "../workspace/chat-service";
import { commandRunner } from "../workspace/commands";
import { CLIENT_A, CLIENT_B, WORKSPACE_ID, WORKSPACE_KEY, FakeDriver, FakeRelay, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function setup(driverSetup?: (driver: FakeDriver) => void, agentId: "codex" | "claude" | "cursor" = "codex", extraConfig: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-worker-routing-"));
  const relay = new FakeRelay();
  const drivers: FakeDriver[] = [];
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { [agentId]: () => {
    const driver = new FakeDriver(); driverSetup?.(driver); drivers.push(driver); return driver;
  } } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  worker.start();
  await relay.receive({ ...config, ...extraConfig, agents: { ...config.agents, claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.receive({ t: "open", clientId: CLIENT_B });
  async function op(op: string, params: Record<string, unknown> = {}, clientId = CLIENT_A) {
    const request = browserFrame("WORKSPACE_REQUEST", { op, params });
    await relay.request(clientId, request);
    await expect.poll(() => relay.response(request.id)).toBeDefined();
    return relay.response(request.id)! as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" | "WORKSPACE_ERROR" }>;
  }
  async function chat(id = "chat") {
    await op("chats.upsert", { chat: { id, folder: WORKSPACE_KEY, agentId, title: "Fixture", createdAt: 100 } });
    const request = browserFrame("AGENT_NEW_SESSION", { agentId, chatId: id, cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID });
    await relay.request(CLIENT_A, request);
    const response = relay.response(request.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
    expect(response.type).toBe("AGENT_SESSION_CREATED");
    return response.session.sessionId;
  }
  const prompt = (sessionId: string, id: string = randomUUID()) => browserFrame("AGENT_PROMPT", {
    agentId, sessionId, userMessageId: `user-${id}`, prompt: [{ type: "text", text: id }], id,
  });
  return { directory, relay, drivers, worker, op, chat, prompt };
}

describe("worker bridge routing through a fake relay", () => {
  it("returns only the active execution's MCP inventory and keeps OAuth host-only", async () => {
    const snapshot = { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [{ id: "slow", name: "slow", status: "deferred", environmentId: "staging" }, { id: "linear", name: "Linear", status: "connected", toolCount: 12 }] }] };
    const { op, chat } = await setup(driver => Object.assign(driver, { toolsInventory: async () => snapshot }));
    const sessionId = await chat();
    const query = { workspaceId: WORKSPACE_ID, agentId: "codex", sessionId };
    const old = await op("tools.session.inventory", query);
    expect(old).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { groups: [{ entries: [{ id: "slow", status: "connecting" }, { id: "linear" }] }] } });
    expect(JSON.stringify(old)).not.toContain("environmentId");
    expect(JSON.stringify(old)).not.toContain("toolCount");
    const scoped = await op("tools.session.scopedInventory", query);
    expect(scoped).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { groups: [{ entries: [{ id: "slow", environmentId: "staging" }, { id: "linear" }] }] } });
    expect(JSON.stringify(scoped)).not.toContain("toolCount");
    expect(await op("tools.session.countedInventory", query)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: snapshot });
    expect(await op("tools.session.labeledInventory", query)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: snapshot });
    expect(await op("tools.session.inventory", { ...query, sessionId: "other" })).toMatchObject({ type: "WORKSPACE_ERROR" });
    expect(await op("tools.session.authenticate", { ...query, toolId: "slow" })).toMatchObject({ type: "WORKSPACE_ERROR" });
  });

  it("lists servers Used in leaves out of this repository only on the repository inventory op (U6)", async () => {
    const snapshot = { state: "ready", entries: [], groups: [{ kind: "mcp", state: "ready", entries: [{ id: "linear", name: "Linear", status: "connected", toolCount: 12 }] }] };
    const { op, chat } = await setup(driver => Object.assign(driver, { toolsInventory: async () => snapshot }), "codex", { mcpOffHere: ["Notion", "linear"] });
    const sessionId = await chat();
    const query = { workspaceId: WORKSPACE_ID, agentId: "codex", sessionId };
    const repository = await op("tools.session.repositoryInventory", query) as Extract<BridgeMessage, { type: "WORKSPACE_RESPONSE" }>;
    const entries = (repository.result as typeof snapshot).groups[0]!.entries;
    expect(entries.map(entry => [entry.name, entry.status])).toEqual([["Linear", "connected"], ["Notion", "excluded"]]);
    for (const older of ["tools.session.labeledInventory", "tools.session.countedInventory", "tools.session.scopedInventory", "tools.session.inventory"]) {
      expect(JSON.stringify(await op(older, query))).not.toContain("excluded");
    }
  });

  it.each(["pull", "terminal", "rebase", "wake", "first push"] as const)("runs deferred repository setup once when the first commit is available via %s", async arrival => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), "zeros-worker-deferred-setup-")));
    cleanups.push(() => rm(directory, { recursive: true, force: true }));
    const checkoutPath = join(directory, "checkout"), source = join(directory, "source");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd });
    git(directory, "init", "-q", "-b", config.workspace.branch, source);
    git(directory, "clone", "-q", source, checkoutPath);
    git(checkoutPath, "symbolic-ref", "HEAD", `refs/heads/${config.workspace.branch}`);
    let completeSetup!: (exitCode: number) => void;
    const script = new Promise<number>(resolve => { completeSetup = resolve; });
    const setupRunner = vi.fn(() => script);
    const reportSetup = vi.fn(async (_status: CloudV2SetupStatus) => {});
    const url = `https://github.com/${config.workspace.repository}.git`;
    const run = commandRunner(checkoutPath);
    const runFirstPush: typeof run = (program, args, options) => {
      if (program === "gh") return Promise.resolve({ stdout: config.workspace.branch, code: 0 });
      if (args[0] === "remote" && args[1] === "get-url") return Promise.resolve({ stdout: url, code: 0 });
      return run(program, args.map(arg => arg === url ? source : arg), options);
    };
    const start = async (unborn: boolean) => {
      const relay = Object.assign(new FakeRelay(), { reportSetup });
      const worker = new CloudWorker({ directory, transport: relay, setupRunner, workspaceServices: {
        watch: arrival === "terminal", ...(arrival === "first push" ? { run: runFirstPush } : {}),
      },
        prepareCheckout: async () => ({ createdBranch: unborn, unborn }), drivers: {} });
      cleanups.push(() => worker.dispose());
      worker.start();
      await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath, setup: "echo configured" } });
      await relay.receive({ t: "open", clientId: CLIENT_A });
      return { relay, worker };
    };
    let { relay, worker } = await start(true);
    await vi.waitFor(() => expect(reportSetup).toHaveBeenCalledWith(expect.objectContaining({ state: "succeeded" })));
    expect(setupRunner).not.toHaveBeenCalled();

    if (arrival === "wake") await worker.dispose();
    const commitAt = arrival === "pull" ? source : checkoutPath;
    await writeFile(join(commitAt, "readme.txt"), "first source\n");
    git(commitAt, "add", "readme.txt");
    git(commitAt, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "First commit");
    if (arrival === "terminal" || arrival === "first push")
      git(source, "config", "receive.denyCurrentBranch", "updateInstead");
    if (arrival === "terminal") {
      git(checkoutPath, "push", "-q", "origin", `HEAD:refs/heads/${config.workspace.branch}`);
    }
    if (arrival === "rebase") {
      await writeFile(join(source, "upstream.txt"), "upstream source\n");
      git(source, "add", "upstream.txt");
      git(source, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Upstream first commit");
      git(checkoutPath, "fetch", "-q", "origin");
      git(checkoutPath, "config", "user.name", "Fixture");
      git(checkoutPath, "config", "user.email", "fixture@example.test");
    }
    if (arrival === "wake") ({ relay, worker } = await start(false));
    const integrate = async () => {
      const request = arrival === "rebase"
        ? browserFrame("WORKSPACE_REQUEST", { op: "git.rebase", params: { ontoBranch: `origin/${config.workspace.branch}` } })
        : browserFrame("WORKSPACE_REQUEST", { op: "git.pull", params: { strategy: "merge" } });
      await relay.request(CLIENT_A, request);
      await expect.poll(() => relay.response(request.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { conflicts: [] } });
    };
    if (arrival === "pull" || arrival === "rebase") await integrate();
    if (arrival === "first push") {
      const request = browserFrame("WORKSPACE_REQUEST", { op: "git.push", params: { firstCommitTo: config.workspace.branch } });
      await relay.request(CLIENT_A, request);
      await expect.poll(() => relay.response(request.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { publishedFirstCommit: true } });
    }
    try {
      await vi.waitFor(() => expect(setupRunner).toHaveBeenCalledOnce());
      expect(relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: false });
    } finally { completeSetup(0); }
    await vi.waitFor(() => expect(relay.frames.filter(frame => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: true }));
    await vi.waitFor(() => expect(reportSetup.mock.calls.slice(-2).map(([status]) => status.state)).toEqual(["running", "succeeded"]));
    if (arrival === "pull" || arrival === "rebase") await integrate();
    await worker.dispose();
    expect(setupRunner).toHaveBeenCalledTimes(1);
  });

  it("does not enable history replacement from a rejected foreign workspace configuration", async () => {
    const { relay, chat, op } = await setup();
    await relay.receive({ ...config, loginRevision: "2" });
    await chat();
    const message = { msgId: "one", kind: "text", createdAt: 1,
      payload: JSON.stringify({ id: "one", kind: "text", role: "user", text: "fixture", createdAt: 1 }) };
    await op("messages.import", { chatId: "chat", messages: [message] });
    await expect(relay.receive({ ...config, loginRevision: "3", historyReplacement: 1,
      workspace: { ...config.workspace, id: randomUUID() } })).rejects.toThrow("Workspace identity changed");
    await relay.receive({ ...config, loginRevision: "1" });
    expect(await op("messages.truncateFrom", { chatId: "chat", fromMsgId: "one" }))
      .toMatchObject({ type: "WORKSPACE_ERROR", code: "CLOUD_V2_UNSUPPORTED" });
    expect(await op("messages.window", { chatId: "chat" })).toMatchObject({ result: { messages: [message] } });
  });

  it("keeps a second device's new message when an earlier window requests a cut", async () => {
    const { chat, op } = await setup(undefined, "codex", { historyReplacement: 1 });
    await chat();
    const append = (id: string, clientId: string) => op("messages.import", { chatId: "chat", messages: [
      { msgId: id, kind: "text", createdAt: 1, payload: JSON.stringify({ id, kind: "text", role: "user", text: id, createdAt: 1 }) },
    ] }, clientId);
    await append("one", CLIENT_A);
    const read = () => op("messages.window", { chatId: "chat" });
    expect(await read()).toMatchObject({ result: { messages: [{ msgId: "one" }], historyState: { revision: 0 } } });
    await append("two", CLIENT_B);
    const cut = await op("messages.truncateFrom", { chatId: "chat", fromMsgId: "one", expectedHistory: { revision: 0, lastMsgId: "one" } });
    expect(await read()).toMatchObject({ result: { messages: [{ msgId: "one" }, { msgId: "two" }], historyState: { revision: 0 } } });
    expect(cut).toMatchObject({ type: "WORKSPACE_ERROR", code: "CHAT_HISTORY_CHANGED" });
  });

  it("announces guarded cuts only on a negotiated window", async () => {
    const { relay, chat, op } = await setup(undefined, "codex", { historyReplacement: 1 });
    await chat();
    const open = { t: "open" as const, clientId: randomUUID(), cutRevision: true };
    await relay.receive(open);
    expect(await op("messages.window", { chatId: "chat" }, open.clientId)).toMatchObject({ result: { cutRevision: true } });
    expect(await op("messages.window", { chatId: "chat" })).not.toHaveProperty("result.cutRevision");
  });

  it("broadcasts an empty transcript replacement to all clients before returning the cut", async () => {
    const { relay, chat, op, worker } = await setup();
    await relay.receive({ ...config, historyReplacement: 1 });
    await chat();
    await op("messages.import", { chatId: "chat", messages: [{ msgId: "one", kind: "text", createdAt: 1,
      payload: JSON.stringify({ id: "one", kind: "text", role: "user", text: "fixture", createdAt: 1 }) }] });
    await worker.flush(); relay.frames.length = 0;
    expect(await op("messages.truncateFrom", { chatId: "chat", fromMsgId: "one" })).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { removed: 1 } });
    await worker.flush();
    expect(relay.bridge("DB_CHANGED")).toContainEqual(expect.objectContaining({ clientId: "*", frame: expect.objectContaining({
      kinds: expect.arrayContaining(["messages", "conversationContext"]), chatIds: ["chat"],
    }) }));
    expect(relay.frames).toContainEqual({ t: "history", messages: { chatId: "chat", rows: [], replace: true, historyState: { revision: 1 } } });
    expect(await op("messages.window", { chatId: "chat" }, CLIENT_B)).toMatchObject({ result: { messages: [], historyState: { revision: 1 } } });
  });

  it.each(["claude", "codex", "cursor"] as const)("refuses manual compaction before a cloud %s chat has history, without a prompt", async provider => {
    const { relay, chat, drivers } = await setup(undefined, provider);
    const sessionId = await chat();
    const request = browserFrame("AGENT_COMPACT", { agentId: provider, sessionId });
    await relay.request(CLIENT_A, request);
    expect(relay.response(request.id)).toMatchObject({ type: "AGENT_ERROR", code: "VALIDATION_FAILED", message: "There is nothing to compact yet." });
    expect(drivers[0].prompts).toHaveLength(0);
  });

  it("keeps the busy error for a Cursor client without context compaction", async () => {
    const { relay, drivers, chat, prompt } = await setup(undefined, "cursor");
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const request = browserFrame("AGENT_COMPACT", { agentId: "cursor", sessionId });
    await relay.request(CLIENT_A, request);
    expect(relay.response(request.id)).toMatchObject({ type: "AGENT_ERROR", code: "VALIDATION_FAILED", message: "Wait for this conversation to finish before compacting." });
    expect(drivers[0].prompts).toHaveLength(1);
    drivers[0].complete();
  });

  it("reports the relay's later reconfiguration separately from the initial configuration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-retiming-"));
    const reportTiming = vi.fn(), relay = Object.assign(new FakeRelay(), { reportTiming });
    const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: {} });
    cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
    worker.start(); await relay.receive(config); reportTiming.mockClear();
    await relay.receive({ ...config, loginRevision: "1", workspace: { ...config.workspace, baseBranch: "release" } });
    expect(reportTiming.mock.calls.map(([record]) => record.phase)).toEqual(["worker_reconfigure_workspace", "worker_reconfigure_mcp",
      "worker_reconfigure_ready", "worker_reconfigure"]);
  });
  it("skips the relay's duplicate configuration that only renews the Codex proxy token until the transport reconnects", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-duplicate-"));
    const reportTiming = vi.fn(), relay = Object.assign(new FakeRelay(), { reportTiming });
    const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: {} });
    cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
    const phases = () => reportTiming.mock.calls.map(([record]) => record.phase);
    worker.start(); await relay.receive(config); reportTiming.mockClear();
    await relay.receive({ ...config, agents: { codex: { ...config.agents.codex!, token: "renewed-proxy-token", expiresAt: config.agents.codex!.expiresAt + 1 } } });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    expect(phases()).toEqual([]);
    expect(relay.bridge("ENGINE_READY")).toHaveLength(1);
    await relay.receive({ ...config, mcpServers: [] });
    expect(phases()).toContain("worker_reconfigure");
    reportTiming.mockClear();
    relay.disconnect(); await relay.reconnect();
    await relay.receive({ ...config, mcpServers: [] });
    expect(phases()).toContain("worker_reconfigure");
  });
  it("names the changed configuration sections and repeats workspace setup only when the workspace changed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-sections-"));
    const reportTiming = vi.fn(), onReconfigure = vi.fn(), relay = Object.assign(new FakeRelay(), { reportTiming });
    const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: {}, onReconfigure });
    cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
    const phases = () => reportTiming.mock.calls.map(([record]) => record.phase);
    worker.start(); await relay.receive(config); reportTiming.mockClear();
    await relay.receive({ ...config, githubPullRequests: 1 });
    expect(onReconfigure).toHaveBeenLastCalledWith(["githubPullRequests"]);
    expect(phases()).toContain("worker_reconfigure");
    expect(phases()).not.toContain("worker_reconfigure_workspace");
    reportTiming.mockClear();
    await relay.receive({ ...config, githubPullRequests: 1, workspace: { ...config.workspace, baseBranch: "release" } });
    expect(onReconfigure).toHaveBeenLastCalledWith(["workspace.baseBranch"]);
    expect(phases()).toContain("worker_reconfigure_workspace");
  });
  it("reports value-free initial configuration phases without delaying readiness or requiring telemetry support", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-timing-"));
    const reportTiming = vi.fn(), relay = Object.assign(new FakeRelay(), { reportTiming });
    const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: {} });
    cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
    worker.start(); await relay.receive(config); await relay.receive({ t: "open", clientId: CLIENT_A });
    const phases = reportTiming.mock.calls.map(([record]) => record.phase);
    // The session store and review database open while Git switches branches.
    expect(phases.slice(0, 3).sort()).toEqual(["worker_checkout", "worker_services_review", "worker_session_store"]);
    expect(phases.slice(3)).toEqual(["worker_workspace_state", "worker_workspace_metadata", "worker_workspace_remote", "worker_workspace_poll", "worker_workspace_watch",
      "worker_services_workspace", "worker_services_mcp", "worker_services", "worker_configure"]);
    for (const [record] of reportTiming.mock.calls) {
      expect(Object.keys(record).sort()).toEqual(["durationMs", "phase"]);
      expect(record.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(relay.bridge("ENGINE_READY")).toHaveLength(1);
    await relay.receive(config);
    expect(reportTiming.mock.calls.filter(([record]) => !record.phase.startsWith("worker_reconfigure"))).toHaveLength(12);
  });

  it.each(["configuration", "sign-in"])("delivers scoped MCP capabilities and replaces drivers between turns on %s change", async change => {
    const { relay, drivers, worker, chat, prompt } = await setup();
    const id = randomUUID(), mcp = { id, name: "fixture", transport: "http", url: "https://mcp.example.test", headers: { "X-Api-Key": "upstream-fixture-secret" } };
    await relay.receive({ ...config, loginRevision: "1", mcpServers: [mcp] });
    const sessionId = await chat();
    // Every execution also gets the product's own zeros_workspace server.
    const upstream = (driver: FakeDriver) => Object.entries(driver.opened?.mcpServers ?? {}).filter(([name]) => name !== "zeros_workspace").map(([, server]) => server);
    expect(Object.keys(drivers[0].opened?.mcpServers ?? {})).toContain("zeros_workspace");
    expect(upstream(drivers[0])).toMatchObject([{ type: "http", url: expect.stringContaining(`/mcp/${id}`) }]);
    expect(JSON.stringify(drivers[0].opened)).not.toContain("upstream-fixture-secret");
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.receive({ ...config, loginRevision: "2", mcpServers: change === "configuration" ? [] : [mcp] });
    expect(drivers[0].disposed).toBe(false);
    drivers[0].complete(); await worker.flush();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers.length).toBe(2);
    if (change === "configuration") expect(Object.keys(drivers[1].opened?.mcpServers ?? {})).toEqual(["zeros_workspace"]);
    else {
      const oldServer = upstream(drivers[0])[0];
      const newServer = upstream(drivers[1])[0];
      expect(newServer.url).toBe(oldServer.url);
      expect(newServer.headers.Authorization === oldServer.headers.Authorization).toBe(true);
      expect(newServer.headers["X-Zeros-Mcp-Execution"]).not.toBe(oldServer.headers["X-Zeros-Mcp-Execution"]);
    }
    expect(drivers[0].disposed).toBe(true);
    drivers[1].complete(); await worker.flush();
  });

  describe("servers a configuration leaves out (D87)", () => {
    const server = (name: string) => ({ id: randomUUID(), name, transport: "http", url: `https://${name}.example.test` });
    const upstream = (driver: FakeDriver) => Object.keys(driver.opened?.mcpServers ?? {}).filter(name => name !== "zeros_workspace");
    const key = (entry: { name: string; id: string }) => `${entry.name}_${entry.id.replaceAll("-", "")}`;
    // A method the gateway refuses on a server it still serves (405), and on one it no longer has (404).
    const status = async (driver: FakeDriver, entry: { id: string }) => {
      const served = Object.values(driver.opened!.mcpServers!).find(value => value.url.endsWith(`/mcp/${entry.id}`))!;
      return (await fetch(served.url, { method: "PUT", headers: served.headers })).status;
    };

    it("keeps one its person's choice left out for the running turn only, never for a turn that starts meanwhile", async () => {
      const { relay, drivers, worker, chat, prompt } = await setup();
      const stays = server("stays"), chosen = server("chosen");
      await relay.receive({ ...config, loginRevision: "1", mcpServers: [stays, chosen] });
      const first = await chat("first");
      await relay.request(CLIENT_A, prompt(first));
      await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
      await relay.receive({ ...config, loginRevision: "2", mcpServers: [stays], mcpKeepRunning: [chosen.id] });
      expect(await status(drivers[0], chosen)).toBe(405);
      // Another chat's turn starts while the first runs: it never gets the kept server.
      const second = await chat("second");
      await relay.request(CLIENT_A, prompt(second));
      await expect.poll(() => drivers[1]?.prompts.length).toBe(1);
      expect(upstream(drivers[1])).toEqual([key(stays)]);
      // The first turn ends: the kept server goes, though the second turn still runs.
      drivers[0].complete(); await worker.flush();
      await expect.poll(() => status(drivers[0], chosen)).toBe(404);
      await relay.request(CLIENT_A, prompt(first));
      await expect.poll(() => drivers.length).toBe(3);
      expect(upstream(drivers[2])).toEqual([key(stays)]);
      drivers[1].complete(); drivers[2].complete(); await worker.flush();
    });

    it("drops one an admin turned off, deleted or scoped away at once, even while a turn runs", async () => {
      const { relay, drivers, worker, chat, prompt } = await setup();
      const removed = server("removed"), chosen = server("chosen");
      await relay.receive({ ...config, loginRevision: "1", mcpServers: [removed, chosen] });
      const sessionId = await chat();
      await relay.request(CLIENT_A, prompt(sessionId));
      await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
      // Only the member's choice is listed to keep.
      await relay.receive({ ...config, loginRevision: "2", mcpServers: [], mcpKeepRunning: [chosen.id] });
      expect(await status(drivers[0], removed)).toBe(404);
      expect(await status(drivers[0], chosen)).toBe(405);
      // From an older control plane (no list) nothing is kept.
      await relay.receive({ ...config, loginRevision: "3", mcpServers: [] });
      expect(await status(drivers[0], chosen)).toBe(404);
      drivers[0].complete(); await worker.flush();
    });

    it("keeps it while the turn's background discovery is pending, and drops it when the chat's history is cut", async () => {
      const { relay, drivers, worker, chat, prompt, op } = await setup();
      const chosen = server("chosen");
      await relay.receive({ ...config, loginRevision: "1", historyReplacement: 1, mcpServers: [chosen] });
      const sessionId = await chat();
      await op("messages.import", { chatId: "chat", messages: [{ msgId: "one", kind: "text", createdAt: 1,
        payload: JSON.stringify({ id: "one", kind: "text", role: "user", text: "fixture", createdAt: 1 }) }] });
      await relay.request(CLIENT_A, prompt(sessionId));
      await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
      await relay.receive({ ...config, loginRevision: "2", historyReplacement: 1, mcpServers: [], mcpKeepRunning: [chosen.id] });
      (drivers[0] as { backgroundWorkPending?: boolean }).backgroundWorkPending = true;
      drivers[0].complete(); await worker.flush();
      expect(await status(drivers[0], chosen)).toBe(405);
      // Cutting the history retires the chat's route without a driver callback.
      expect(await op("messages.truncateFrom", { chatId: "chat", fromMsgId: "one" })).toMatchObject({ type: "WORKSPACE_RESPONSE" });
      await worker.flush();
      await expect.poll(() => status(drivers[0], chosen)).toBe(404);
    });

    it("drops one at once when no turn is running", async () => {
      const { relay, drivers, worker, chat, prompt } = await setup();
      const chosen = server("chosen");
      await relay.receive({ ...config, loginRevision: "1", mcpServers: [chosen] });
      const sessionId = await chat();
      await relay.request(CLIENT_A, prompt(sessionId));
      await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
      drivers[0].complete(); await worker.flush();
      await relay.receive({ ...config, loginRevision: "2", mcpServers: [], mcpKeepRunning: [chosen.id] });
      expect(await status(drivers[0], chosen)).toBe(404);
    });
  });

  it.each(["low", "high", "max", "ultracode"])("opens a pinned chat with its %s effort at the native driver", async effort => {
    const { relay, drivers, op } = await setup();
    await op("chats.upsert", { chat: { id: "cheap-chat", folder: WORKSPACE_KEY, agentId: "codex", model: "gpt-6-luna", effort } });
    const request = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "cheap-chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID });
    await relay.request(CLIENT_A, request);
    expect(relay.response(request.id)?.type).toBe("AGENT_SESSION_CREATED");
    expect(drivers[0].opened).toMatchObject({ model: "gpt-6-luna", effort });
  });

  it("does not resurrect effort after a model change, credential refresh or session reopen", async () => {
    const { relay, drivers, op } = await setup();
    await op("chats.upsert", { chat: { id: "cheap-chat", folder: WORKSPACE_KEY, agentId: "codex", model: "gpt-6-luna", effort: "low" } });
    const request = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "cheap-chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID });
    await relay.request(CLIENT_A, request);
    const { session } = relay.response(request.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
    await relay.request(CLIENT_A, browserFrame("AGENT_SET_MODEL", { agentId: "codex", sessionId: session.sessionId, model: "fixture-next-model" }));
    expect(drivers[0].model).toBe("fixture-next-model");
    await relay.receive({ ...config, loginRevision: "1", agents: { codex: { ...config.agents.codex!, token: "fixture-replacement-proxy" } } });
    await relay.request(CLIENT_A, browserFrame("AGENT_LOAD_SESSION", { agentId: "codex", chatId: "cheap-chat", sessionId: session.sessionId, adoptOnly: true }));
    expect(drivers).toHaveLength(2);
    expect(drivers[1].opened?.model).toBe("fixture-next-model");
    expect(drivers[1].opened?.effort).toBeUndefined();
    await relay.request(CLIENT_A, browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", chatId: "cheap-chat", sessionId: session.sessionId, userStop: true }));
    await relay.request(CLIENT_A, { ...request, id: randomUUID() });
    expect(drivers).toHaveLength(3);
    expect(drivers[2].opened?.model).toBe("fixture-next-model");
    expect(drivers[2].opened?.effort).toBeUndefined();
  });

  it("opens Ultrafast with a legacy Fast flag and clears the extension on a Fast-only update", async () => {
    const { relay, drivers } = await setup(undefined, "codex");
    const open = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID,
      env: { ZEROS_FAST_MODE: "1", ZEROS_SPEED: "ultrafast" } });
    await relay.request(CLIENT_A, open);
    const sessionId = (relay.response(open.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>).session.sessionId;
    expect(drivers[0].opened).toMatchObject({ fast: true, speed: "ultrafast" });
    for (const [env, expected] of [
      [{ ZEROS_FAST_MODE: "1", ZEROS_SPEED: "ultrafast" }, { fast: true, speed: "ultrafast" }],
      [{ ZEROS_FAST_MODE: "1" }, { fast: true }],
    ] as const) {
      await relay.request(CLIENT_A, browserFrame("AGENT_UPDATE_CONFIG", { agentId: "codex", sessionId, env }));
      expect(drivers[0].configs.at(-1)).toEqual(expected);
    }
  });

  it.each(["codex", "claude", "cursor"] as const)("routes %s config to the exact execution and preserves effort and Fast across reopen", async agentId => {
    const { relay, drivers, chat, prompt } = await setup(undefined, agentId);
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const update = (id: string, env: Record<string, string>) => browserFrame("AGENT_UPDATE_CONFIG", { agentId, sessionId: id, env });
    await relay.request(CLIENT_A, update(sessionId, { ZEROS_THINKING_EFFORT: "high", ZEROS_FAST_MODE: "1", OPENAI_API_KEY: "untrusted-fixture" }));
    expect(drivers[0].configs).toEqual([{ effort: "high", fast: true }]);
    await relay.request(CLIENT_B, update("retired-execution", { ZEROS_THINKING_EFFORT: "max" }));
    expect(drivers[0].configs).toHaveLength(1);
    drivers[0].complete();
    await relay.request(CLIENT_A, browserFrame("AGENT_CLOSE_SESSION", { agentId, chatId: "chat", sessionId, userStop: true }));
    const reopen = browserFrame("AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID });
    await relay.request(CLIENT_A, reopen);
    const reopened = (relay.response(reopen.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>).session.sessionId;
    expect(drivers[1].opened).toMatchObject({ effort: "high", fast: true });
    expect(JSON.stringify(drivers[1].opened)).not.toContain("untrusted-fixture");
    await relay.request(CLIENT_A, update(reopened, {}));
    expect(drivers[1].configs).toEqual([{ effort: undefined, fast: false }]);
  });

  it.each([
    { agentId: "codex", modelKey: "OPENAI_MODEL", model: "gpt-6.1-terra" },
    { agentId: "claude", modelKey: "ANTHROPIC_MODEL", model: "claude-opus-5-5" },
    { agentId: "cursor", modelKey: "CURSOR_MODEL", model: "grok-4.7" },
  ] as const)("applies $agentId's complete config snapshot and retains it across reopen", async ({ agentId, modelKey, model }) => {
    const { relay, drivers, chat, prompt } = await setup(undefined, agentId);
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.request(CLIENT_A, browserFrame("AGENT_UPDATE_CONFIG", { agentId, sessionId,
      env: { [modelKey]: model, ZEROS_THINKING_EFFORT: "max", ZEROS_FAST_MODE: "1" } }));
    expect(drivers[0].model).toBe(model);
    expect(drivers[0].configs).toEqual([{ model, effort: "max", fast: true }]);
    drivers[0].complete();
    await relay.request(CLIENT_A, browserFrame("AGENT_CLOSE_SESSION", { agentId, chatId: "chat", sessionId, userStop: true }));
    await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID }));
    expect(drivers[1].opened).toMatchObject({ model, effort: "max", fast: true });
  });

  it("waits for a replacing driver to open before applying configuration", async () => {
    let release!: () => void, created = 0;
    const opening = new Promise<void>(resolve => { release = resolve; });
    const { relay, drivers, chat } = await setup(driver => { if (++created === 2) driver.opening = opening; });
    const sessionId = await chat();
    await relay.receive({ ...config, loginRevision: "1", agents: { codex: { ...config.agents.codex!, token: "fixture-replacement-proxy" } } });
    const loading = relay.request(CLIENT_A, browserFrame("AGENT_LOAD_SESSION", { agentId: "codex", chatId: "chat", sessionId, adoptOnly: true }));
    await expect.poll(() => drivers[1]?.opened).toBeDefined();
    const updating = relay.request(CLIENT_A, browserFrame("AGENT_UPDATE_CONFIG", { agentId: "codex", sessionId,
      env: { ZEROS_THINKING_EFFORT: "max", ZEROS_FAST_MODE: "1" } }));
    try {
      // Drain the incoming request's microtasks while native open remains held.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(drivers[1].configs).toEqual([]);
    } finally { release(); await Promise.all([loading, updating]); }
    expect(drivers[0].configs).toEqual([]);
    expect(drivers[1].configs).toEqual([{ effort: "max", fast: true }]);
  });

  it.each([
    { agentId: "codex", modelKey: "OPENAI_MODEL", model: "gpt-6.1-terra" },
    { agentId: "claude", modelKey: "ANTHROPIC_MODEL", model: "claude-opus-5-5" },
    { agentId: "cursor", modelKey: "CURSOR_MODEL", model: "grok-4.7" },
  ] as const)("retains $agentId's newer config when a model-only acknowledgement arrives late", async ({ agentId, modelKey, model }) => {
    const { relay, drivers, chat } = await setup(undefined, agentId);
    const sessionId = await chat();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const selection = vi.spyOn(drivers[0], "setModel").mockImplementation(() => pending);
    const oldSelection = relay.request(CLIENT_A, browserFrame("AGENT_SET_MODEL", { agentId, sessionId, model: "earlier-model" }));
    await expect.poll(() => selection.mock.calls.length).toBe(1);
    await relay.request(CLIENT_A, browserFrame("AGENT_UPDATE_CONFIG", { agentId, sessionId,
      env: { [modelKey]: model, ZEROS_THINKING_EFFORT: "high", ZEROS_FAST_MODE: "1" } }));
    release(); await oldSelection;
    await relay.request(CLIENT_A, browserFrame("AGENT_CLOSE_SESSION", { agentId, chatId: "chat", sessionId, userStop: true }));
    await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { agentId, chatId: "chat", cwd: WORKSPACE_KEY, workspaceId: WORKSPACE_ID }));
    expect(drivers[1].opened).toMatchObject({ model, effort: "high", fast: true });
  });

  it("acknowledges VM Stop only after cancelling the turn and committing the final mirror", async () => {
    const { worker, relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat(), request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await worker.flush();
    const original = relay.send.bind(relay);
    let unblock!: () => void, writing = false;
    const blocked = new Promise<void>(resolve => { unblock = resolve; });
    relay.send = async frame => { if (frame.t === "history") { writing = true; await blocked; } return original(frame); };
    drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "durable before stop" } });
    drivers[0].emit({ sessionUpdate: "tool_call", toolCallId: "build", title: "Build", kind: "execute", status: "in_progress" });
    const output = { sessionUpdate: "tool_call_update", toolCallId: "build", status: "in_progress" } as const;
    drivers[0].emit({ ...output, rawOutput: "first" });
    drivers[0].emit({ ...output, rawOutput: "first and last" });
    await new Promise<void>(resolve => setImmediate(resolve));
    const id = randomUUID(), stopping = relay.receive({ t: "stop", id });
    await expect.poll(() => writing).toBe(true);
    expect(relay.frames.some(frame => frame.t === "stop-ack")).toBe(false);
    unblock(); await stopping;
    expect(drivers[0].disposed).toBe(true);
    expect(relay.frames.at(-1)).toEqual({ t: "stop-ack", id });
    expect(relay.frames.some(frame => frame.t === "history" && frame.messages?.rows.some(row => row.payload.includes("durable before stop")))).toBe(true);
    expect(relay.frames.some(frame => frame.t === "history" && frame.messages?.rows.some(row => row.payload.includes("first and last")))).toBe(true);
    expect(relay.bridge("AGENT_SESSION_UPDATE").filter(({ frame }) => frame.type === "AGENT_SESSION_UPDATE" &&
      frame.notification.update.sessionUpdate === "tool_call_update" && frame.notification.update.rawOutput === "first and last")).toHaveLength(1);
  });
  it.each([[undefined, 6_000], ["turn-30s", 30_000]] as const)("gathers a running turn's server copy at the configured cadence %s, without reconfiguring", async (historyCadence, gather) => {
    const { worker, relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const reportTiming = vi.fn();
    Object.assign(relay, { reportTiming });
    // The same configuration with only the cadence changed applies it at once and reconfigures nothing.
    await relay.receive({ ...config, agents: { ...config.agents, claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } },
      ...(historyCadence ? { historyCadence } : {}) });
    expect(reportTiming).not.toHaveBeenCalled();
    await worker.flush(); relay.frames.length = 0;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const history = () => relay.frames.filter(frame => frame.t === "history" && frame.messages?.rows.some(row => row.payload.includes("first item")));
      drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "first", content: { type: "text", text: "first item" } });
      drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "second", content: { type: "text", text: "second item" } });
      await vi.advanceTimersByTimeAsync(gather - 1);
      expect(history()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(history()).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it("applies the offered gzip history batches from every configuration, without reconfiguring", async () => {
    const { relay } = await setup();
    const setHistoryGzip = vi.fn(), reportTiming = vi.fn();
    Object.assign(relay, { setHistoryGzip, reportTiming });
    const same = { ...config, agents: { ...config.agents, claude: { oauthToken: "offline-claude-placeholder" }, cursor: { apiKey: "fixture-cursor" } } };
    await relay.receive({ ...same, historyBatch: 1, historyGzip: 1 });
    await relay.receive({ ...same, historyGzip: 1 });
    await relay.receive({ ...same, historyBatch: 1 });
    expect(setHistoryGzip.mock.calls).toEqual([[true], [false], [false]]);
    expect(reportTiming).not.toHaveBeenCalled();
  });
  it("sends hello and the normal ENGINE_READY handshake without a VM path", async () => {
    const { relay } = await setup();
    expect(relay.frames[0]).toMatchObject({ t: "hello", capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["claude", "codex", "cursor"] } });
    expect(relay.bridge("ENGINE_READY").map((item) => item.clientId)).toEqual([CLIENT_A, CLIENT_B]);
    expect(relay.bridge("ENGINE_READY")[0].frame).toMatchObject({ source: "engine", root: "", protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_SUPPORTED_PROTOCOL });
    await relay.request(CLIENT_A, browserFrame("CONNECTED", { protocolVersion: PROTOCOL_VERSION + 1, capabilities: [] }));
    expect(relay.bridge("CONNECTION_REJECTED")[0].clientId).toBe(CLIENT_A);
  });

  it("retries the final history flush after a transient Stop failure without restarting the turn", async () => {
    const { worker, relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await worker.flush();
    const original = relay.send.bind(relay);
    relay.send = async frame => frame.t === "history" ? false : original(frame);
    drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "retry final mirror" } });
    await expect(relay.receive({ t: "stop", id: randomUUID() })).rejects.toThrow("History mirror is unavailable");
    expect(relay.frames.some(frame => frame.t === "stop-ack")).toBe(false);
    relay.send = original;
    await relay.receive(config);
    const id = randomUUID();
    await relay.receive({ t: "stop", id });
    expect(relay.frames.at(-1)).toEqual({ t: "stop-ack", id });
    expect(drivers[0].prompts).toHaveLength(1);
    expect(relay.frames.some(frame => frame.t === "history" && frame.messages?.rows.some(row => row.payload.includes("retry final mirror")))).toBe(true);
  });

  it("routes replies to their client and shared updates to all clients using authoritative chat identity", async () => {
    const { relay, drivers, chat, prompt, op } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "Done" } });
    drivers[0].complete();
    await expect.poll(() => relay.response(request.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    expect(relay.bridge("AGENT_PROMPT_COMPLETE")[0].clientId).toBe(CLIENT_A);
    expect(relay.bridge("AGENT_SESSION_UPDATE").some(({ clientId, frame }) => clientId === "*" && "chatId" in frame && frame.chatId === "chat")).toBe(true);
    const page = await op("messages.window", { chatId: "chat" }, CLIENT_B);
    expect(page).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { messages: [{ msgId: request.userMessageId }, { kind: "text" }] } });
    expect(relay.frames.some((frame) => frame.t === "history" && frame.messages?.chatId === "chat")).toBe(true);
    expect(relay.frames.filter((frame) => !CloudV2WorkerFrameSchema.safeParse(frame).success)).toEqual([]);
  });

  it("adopts one live chat on another client and deduplicates prompts before and after completion", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const load = browserFrame("AGENT_LOAD_SESSION", { agentId: "codex", chatId: "chat", sessionId, adoptOnly: true });
    await relay.request(CLIENT_B, load);
    expect(relay.response(load.id)).toMatchObject({ type: "AGENT_SESSION_LOADED", sessionId, promptActive: false });
    expect(drivers).toHaveLength(1);
    const first = prompt(sessionId);
    await relay.request(CLIENT_A, first);
    await relay.request(CLIENT_B, { ...first, id: "duplicate-envelope" });
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    drivers[0].complete();
    await expect.poll(() => relay.response("duplicate-envelope")?.type).toBe("AGENT_PROMPT_COMPLETE");
    await relay.request(CLIENT_B, { ...first, id: "completed-retry" });
    expect(relay.response("completed-retry")?.type).toBe("AGENT_PROMPT_COMPLETE");
    expect(drivers[0].prompts).toHaveLength(1);
  });

  it("keeps working after disconnect, then backfills history on reconnect without replaying a prompt", async () => {
    const { relay, drivers, worker, chat, prompt, op } = await setup();
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    relay.disconnect();
    drivers[0].emit({ sessionUpdate: "agent_message_chunk", messageId: "offline", content: { type: "text", text: "Finished while closed" } });
    drivers[0].complete();
    await worker.flush();
    const before = relay.frames.length;
    await relay.reconnect();
    await relay.receive(config);
    await relay.receive({ t: "open", clientId: CLIENT_B });
    await worker.flush();
    expect(relay.frames[before].t).toBe("hello");
    expect(relay.frames.slice(before).some((frame) => frame.t === "history" && frame.messages?.rows.some((row) => row.payload.includes("Finished while closed")))).toBe(true);
    const page = await op("messages.window", { chatId: "chat" }, CLIENT_B);
    expect(page.type).toBe("WORKSPACE_RESPONSE");
    expect(drivers[0].prompts).toHaveLength(1);
    expect(drivers[0].disposed).toBe(false);
  });

  it("Stop preserves queued prompts until a new explicit send resumes them", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const first = prompt(sessionId, "first");
    await relay.request(CLIENT_A, first);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.request(CLIENT_A, prompt(sessionId, "queued"));
    await relay.request(CLIENT_A, browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId }));
    await expect.poll(() => relay.response(first.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    expect(relay.response(first.id)).toMatchObject({ stopReason: "cancelled" });
    expect(drivers[0].prompts).toHaveLength(1);
    await relay.request(CLIENT_B, prompt(sessionId, "explicit"));
    await expect.poll(() => drivers[0].prompts.length).toBe(2);
    expect(drivers[0].prompts[1]).toEqual([{ type: "text", text: "explicit" }]);
    drivers[0].complete();
    await expect.poll(() => drivers[0].prompts.length).toBe(3);
    expect(drivers[0].prompts[2]).toEqual([{ type: "text", text: "queued" }]);
    drivers[0].complete();
  });

  it("acknowledges Stop only after the live turn settles, with the native conversation id", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat("native-chat");
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(drivers[0], "interrupt").mockImplementationOnce(async () => {
      await gate; drivers[0].complete({ stopReason: "cancelled" });
    });
    const cancel = browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId, executionId: sessionId, chatId: "native-chat" });
    const pending = relay.request(CLIENT_B, cancel);
    await expect.poll(() => drivers[0].interrupt).toHaveBeenCalledTimes(1);
    expect(relay.response(cancel.id)).toBeUndefined();
    release(); await pending;
    expect(relay.response(cancel.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", requestId: cancel.id,
      result: { conversationId: "native-chat", state: "cancelled" } });
    const scope = { organizationId: config.workspace.organizationId, workspaceId: WORKSPACE_ID,
      engineWorkspaceId: WORKSPACE_ID, root: config.workspace.checkoutPath };
    expect(cloudIncoming(scope, { ...relay.response(cancel.id)! })).toMatchObject({
      result: { conversationId: cloudScopedId(scope, "native-chat"), state: "cancelled" },
    });
    expect(relay.bridge().find(row => "requestId" in row.frame && row.frame.requestId === cancel.id)?.clientId).toBe(CLIENT_B);
    expect(relay.response(request.id)).toMatchObject({ type: "AGENT_PROMPT_COMPLETE", stopReason: "cancelled" });
  });

  it.each(["succeeded", "failed", "cancelled"] as const)("acknowledges Stop after a %s turn without changing its outcome", async state => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    if (state === "failed") drivers[0].fail();
    else drivers[0].complete({ stopReason: state === "cancelled" ? "cancelled" : "end_turn" });
    await expect.poll(() => relay.response(request.id)).toBeDefined();
    const cancel = browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId, chatId: "chat" });
    await relay.request(CLIENT_A, cancel);
    expect(relay.response(cancel.id)).toMatchObject({ type: "WORKSPACE_RESPONSE",
      result: { conversationId: "chat", state } });
  });

  it("acknowledges Stop during native session creation without admitting a turn", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { relay, drivers } = await setup(driver => { driver.opening = gate; });
    const create = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "new-chat", cwd: WORKSPACE_KEY });
    const opening = relay.request(CLIENT_A, create);
    try {
      await expect.poll(() => drivers[0]?.opened?.sessionId).toBeDefined();
      const sessionId = drivers[0].opened!.sessionId;
      const cancel = browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId, chatId: "new-chat" });
      await relay.request(CLIENT_B, cancel);
      expect(relay.response(cancel.id)).toMatchObject({ type: "WORKSPACE_RESPONSE",
        result: { conversationId: "new-chat", state: "cancelled" } });
      expect(drivers[0].prompts).toHaveLength(0);
    } finally { release(); await opening; }
  });

  it("applies full replacement logins to idle/new children while active turns retain their spawn config", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const first = prompt(sessionId);
    await relay.request(CLIENT_A, first);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const refreshed = { ...config, agents: { codex: { ...config.agents.codex!, token: "fixture-fresh-token" } } };
    await relay.receive(refreshed);
    expect(drivers[0].disposed).toBe(false);
    drivers[0].complete();
    await expect.poll(() => relay.response(first.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    await relay.request(CLIENT_A, prompt(sessionId));
    await expect.poll(() => drivers.length).toBe(2);
    await expect.poll(() => drivers[1].prompts.length).toBe(1);
    expect(drivers[1].opened?.nativeSessionId === `native-${sessionId}`).toBe(true);
    expect(drivers[1].opened?.proxy?.token === refreshed.agents.codex.token).toBe(true);
    expect(drivers[0].disposed).toBe(true);
    drivers[1].complete();
    await relay.receive({ ...config, agents: {} });
    const denied = prompt(sessionId);
    await relay.request(CLIENT_A, denied);
    await expect.poll(() => relay.response(denied.id)?.type).toBe("AGENT_PROMPT_FAILED");
    expect(drivers).toHaveLength(2);
  });

  it.each([[{}, false], [{ sendNow: false }, false], [{ sendNow: "yes" }, false], [{ sendNow: true }, true]])("takes a steer with %o as Send now: %s", async (mark, sendNow) => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    await relay.request(CLIENT_A, prompt(sessionId, "opening"));
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.request(CLIENT_A, browserFrame("AGENT_STEER", { agentId: "codex", sessionId, attemptId: "attempt", userMessageId: "user-steer", prompt: [{ type: "text", text: "Change course" }], ...mark }));
    expect(drivers[0].steerOptions).toEqual([{ sendNow }]);
    drivers[0].complete();
  });

  it("retains exact steering receipts so retries never inject twice", async () => {
    let resolve!: (value: SteerOutcome) => void;
    const result = new Promise<SteerOutcome>((yes) => { resolve = yes; });
    const { relay, drivers, chat, prompt, op } = await setup((driver) => { driver.steerResult = result; });
    const sessionId = await chat();
    const running = prompt(sessionId, "opening");
    await relay.request(CLIENT_A, running);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const steer = browserFrame("AGENT_STEER", { agentId: "codex", sessionId, attemptId: "attempt", userMessageId: "user-steer", prompt: [{ type: "text", text: "Change course" }] });
    const first = relay.request(CLIENT_A, steer);
    await expect.poll(() => drivers[0].steers.length).toBe(1);
    const second = relay.request(CLIENT_B, { ...steer, id: "retry" });
    resolve("delivered");
    await Promise.all([first, second]);
    expect(drivers[0].steers).toHaveLength(1);
    expect(relay.response("retry")).toMatchObject({ type: "AGENT_STEERED", outcome: "delivered", turnId: "user-opening" });
    drivers[0].complete();
    await expect.poll(() => relay.response(running.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    await relay.request(CLIENT_A, { ...steer, id: "late-retry" });
    expect(drivers[0].steers).toHaveLength(1);
    expect(relay.response("late-retry")).toMatchObject({ outcome: "delivered" });
    const page = await op("messages.window", { chatId: "chat" });
    expect(page).toMatchObject({ result: { messages: [{ msgId: "user-opening" }, { msgId: "user-steer" }] } });
  });

  it("keeps the active child during config refresh and live adoption, including background activity", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const running = prompt(sessionId);
    await relay.request(CLIENT_A, running);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.receive({ ...config, agents: { codex: { ...config.agents.codex!, token: "fixture-refreshed-login" } } });
    const adopt = browserFrame("AGENT_LOAD_SESSION", { agentId: "codex", chatId: "chat", sessionId, adoptOnly: true });
    await relay.request(CLIENT_B, adopt);
    expect(drivers).toHaveLength(1);
    expect(drivers[0].disposed).toBe(false);
    drivers[0].emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: { state: "running", startedAt: 1 } });
    drivers[0].complete();
    await expect.poll(() => relay.response(running.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    await relay.request(CLIENT_B, prompt(sessionId));
    expect(drivers).toHaveLength(1);
    expect(relay.frames.filter((frame) => frame.t === "idle").at(-1)).toEqual({ t: "idle", idle: false });
    drivers[0].emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
    await expect.poll(() => drivers.length).toBe(2);
    await expect.poll(() => drivers[1].prompts.length).toBe(1);
    drivers[1].complete();
  });

  it("keeps Stop effective while a refreshed driver is still opening", async () => {
    let hold = false, release!: () => void;
    const { relay, drivers, chat, prompt } = await setup((driver) => {
      if (hold) driver.opening = new Promise<void>((resolve) => { release = resolve; });
    });
    const sessionId = await chat();
    hold = true;
    await relay.receive({ ...config, agents: { codex: { ...config.agents.codex!, token: "fixture-refreshed-login" } } });
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers.length).toBe(2);
    await relay.request(CLIENT_B, browserFrame("AGENT_CANCEL", { agentId: "codex", sessionId }));
    release();
    await expect.poll(() => relay.response(request.id)).toMatchObject({ type: "AGENT_PROMPT_COMPLETE", stopReason: "cancelled" });
    expect(drivers[1].prompts).toHaveLength(0);
  });

  it("does not deliver an old caller's late reply to a replacement socket with the same id", async () => {
    const { relay, drivers, worker, chat, prompt } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    await relay.receive({ t: "close", clientId: CLIENT_A });
    await relay.receive({ t: "open", clientId: CLIENT_A });
    drivers[0].complete();
    await worker.flush();
    expect(relay.response(request.id)).toBeUndefined();
    await relay.request(CLIENT_A, { ...request, id: "recover-receipt" });
    expect(relay.response("recover-receipt")?.type).toBe("AGENT_PROMPT_COMPLETE");
    expect(drivers[0].prompts).toHaveLength(1);
  });

  it("ignores Local prompt and capability control fields on the worker relay", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const followUp = { ...prompt(sessionId), localBackgroundOverride: true };
    await relay.request(CLIENT_A, followUp);
    expect(drivers[0].prompts).toHaveLength(1);
    expect(drivers[0].interrupts).toBe(0);
    const close = browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", sessionId, chatId: "chat", localCapabilityRefresh: true });
    await relay.request(CLIENT_A, close);
    expect(relay.response(close.id)).toMatchObject({ type: "AGENT_SESSION_CLOSED" });
    expect(drivers[0].disposed).toBe(false);
    drivers[0].complete();
    await expect.poll(() => relay.response(request.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    await expect.poll(() => drivers[0].prompts.length).toBe(2);
    drivers[0].complete();
    await expect.poll(() => relay.response(followUp.id)?.type).toBe("AGENT_PROMPT_COMPLETE");
    for (const { frame } of relay.bridge()) {
      expect(frame).not.toHaveProperty("localBackgroundOverride");
      expect(frame).not.toHaveProperty("localCapabilityRefresh");
      expect(frame).not.toHaveProperty("localPromptDeferred");
      expect(frame).not.toHaveProperty("localCapabilityRefreshDeferred");
    }
  });

  it("view close leaves shared work running; explicit user Stop closes the execution", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    const close = browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", sessionId, chatId: "chat" });
    await relay.request(CLIENT_A, close);
    expect(relay.response(close.id)?.type).toBe("AGENT_SESSION_CLOSED");
    expect(drivers[0].disposed).toBe(false);
    await relay.request(CLIENT_B, { ...close, id: "stop", userStop: true });
    expect(drivers[0].disposed).toBe(true);
    expect(relay.response(request.id)).toMatchObject({ type: "AGENT_PROMPT_COMPLETE", stopReason: "cancelled" });
  });

  it("honors Stop while the initial chat metadata write is still pending", async () => {
    const { relay, drivers } = await setup();
    const create = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "new-chat", cwd: WORKSPACE_KEY });
    const opening = relay.request(CLIENT_A, create);
    const cancel = browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", chatId: "new-chat", userStop: true });
    const stopped = relay.request(CLIENT_B, cancel);
    await Promise.all([opening, stopped]);
    expect(drivers).toHaveLength(0);
    expect(relay.response(cancel.id)).toMatchObject({ type: "AGENT_SESSION_CLOSED", chatId: "new-chat" });
    expect(relay.response(create.id)?.type).toBe("AGENT_ERROR");
  });

  it("does not resurrect an app socket closed during first-config preparation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "zeros-worker-opening-"));
    const relay = new FakeRelay();
    let release!: () => void;
    const preparing = new Promise<void>((resolve) => { release = resolve; });
    const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: () => preparing });
    cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
    worker.start();
    const configuring = relay.receive(config);
    const opening = relay.receive({ t: "open", clientId: CLIENT_A });
    await relay.receive({ t: "close", clientId: CLIENT_A });
    release();
    await Promise.all([configuring, opening]);
    expect(relay.bridge("ENGINE_READY")).toHaveLength(0);
  });

  it("fails the waiting prompt cleanly when its final durable write fails", async () => {
    const { relay, drivers, chat, prompt } = await setup();
    const sessionId = await chat();
    const request = prompt(sessionId);
    await relay.request(CLIENT_A, request);
    await expect.poll(() => drivers[0].prompts.length).toBe(1);
    vi.spyOn(SessionStore.prototype, "finish").mockRejectedValueOnce(new Error("Fixture disk failure."));
    drivers[0].complete();
    await expect.poll(() => relay.response(request.id)?.type).toBe("AGENT_PROMPT_FAILED");
    expect(drivers[0].disposed).toBe(true);
    expect(relay.bridge("AGENT_SESSION_UPDATE").some(({ frame }) => "notification" in frame && frame.notification.update.sessionUpdate === "turn_state" && frame.notification.update.state === "failed")).toBe(true);
  });

  it("refuses foreign roots, engine-originated client frames and unknown execution routes", async () => {
    const { relay, drivers, op } = await setup();
    expect(await op("chats.upsert", { chat: { id: "foreign", folder: "cloud://other/owner" } })).toMatchObject({ type: "WORKSPACE_ERROR", code: "WORKSPACE_NOT_FOUND" });
    const forged = browserFrame("AGENT_NEW_SESSION", { source: "engine", agentId: "codex", chatId: "chat" });
    await relay.request(CLIENT_A, forged);
    expect(relay.response(forged.id)).toBeUndefined();
    expect(drivers).toHaveLength(0);
    const steer = browserFrame("AGENT_STEER", { agentId: "codex", sessionId: "retired", attemptId: "unknown", prompt: [{ type: "text", text: "uncertain retry" }] });
    await relay.request(CLIENT_A, steer);
    expect(relay.response(steer.id)).toMatchObject({ type: "AGENT_STEERED", outcome: "interrupted" });
  });

  it("mirrors all chat writes, bounded history batches, and permanent deletion tombstones", async () => {
    const { relay, op, worker } = await setup();
    await op("chats.bulkUpsert", { chats: [{ id: "chat", folder: WORKSPACE_KEY, agentId: "codex" }, { id: "other", folder: WORKSPACE_KEY }] });
    const messages = Array.from({ length: 1001 }, (_, i) => ({ msgId: `m${i}`, kind: "text", createdAt: 1, payload: JSON.stringify({ id: `m${i}`, kind: "text", role: "agent", text: `message ${i}`, createdAt: 1 }) }));
    expect(await op("messages.import", { chatId: "chat", messages })).toMatchObject({ result: { ok: true, imported: 1001 } });
    await worker.flush();
    const batches = relay.frames.flatMap((frame) => frame.t === "history" && frame.messages?.chatId === "chat" ? [frame.messages.rows] : []);
    expect(batches.every((batch) => batch.length <= CLOUD_V2_MAX_HISTORY_ROWS)).toBe(true);
    expect(new Set(batches.flat().map((row) => row.msgId)).size).toBe(1001);
    await op("chats.delete", { id: "chat" });
    expect(relay.bridge("DB_CHANGED").at(-1)?.frame).toMatchObject({
      kinds: expect.arrayContaining(["workspaces"]), workspaceIds: [WORKSPACE_ID],
    });
    expect(await op("chats.list")).toMatchObject({ result: { chats: [{ id: "other" }], chatDeletions: ["chat"] } });
    expect(await op("chats.upsert", { chat: { id: "chat", folder: WORKSPACE_KEY } })).toMatchObject({ type: "WORKSPACE_ERROR" });
    expect(relay.frames.some((frame) => frame.t === "history" && frame.chatDeletions?.includes("chat"))).toBe(true);
  });

  it("answers the renderer's native chat paths with native rows on the bridge and history mirror", async () => {
    const { relay, op, worker } = await setup();
    await op("chats.upsert", { chat: { id: "native-chat", folder: config.workspace.checkoutPath, agentId: "codex" } });
    expect(await op("chats.list")).toMatchObject({ result: { chats: [{ id: "native-chat", folder: config.workspace.checkoutPath }] } });
    await worker.flush();
    expect(relay.frames.some((frame) => frame.t === "history" && frame.chats?.some((chat) => chat.id === "native-chat" && chat.folder === config.workspace.checkoutPath))).toBe(true);
  });

  it("exposes the deferred chat operations as explicit unsupported errors", async () => {
    const { op } = await setup();
    expect(UNSUPPORTED_CHAT_OPS).toEqual(["messages.clear"]);
    for (const name of UNSUPPORTED_CHAT_OPS) expect(await op(name)).toMatchObject({ type: "WORKSPACE_ERROR", code: "CLOUD_V2_UNSUPPORTED", op: name });
  });
});
