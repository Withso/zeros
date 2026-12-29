import { CloudV2ControlFrameSchema } from "@zeros/protocol/cloud-v2-relay";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import type { CodeReviewThread } from "@zeros/protocol/code-review";
import { brokerRequest } from "../credentials/client";
import { operationEnvironment } from "../sharing/operation-environment";
import { CloudWorker } from "../worker";
import { WORKSPACE_IDLE_KEEP_AWAKE_MS } from "../activity";
import { turnLeaseRetry } from "../agents";
import { CodexDriver } from "../drivers/codex/driver";
import { CLOUD_INPUT_TIMEOUT_MS } from "../drivers/shared/native-input";
import { mergeGitEnvironment } from "../drivers/shared/agent-environment";
import { withTurnFailure } from "../drivers/shared/turn-failure-reason";
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";
import { SessionStore } from "../sessions/session-store";

/** Team sharing slice B: an activated workspace runs each turn as its CP-chosen person, from a lease. */
const ALEX = "44444444-4444-4444-8444-444444444444", SAM = "55555555-5555-4555-8555-555555555555";
const directories: string[] = [], workers: CloudWorker[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(workers.splice(0).map(worker => worker.dispose()));
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});
const until = (read: () => unknown) => expect.poll(read, { timeout: 2000, interval: 5 });
const delivery = (sender: string, chatId = "chat", sequence = "1"): Delivery => {
  const id = randomUUID();
  return { receipt: { workspaceId: WORKSPACE_ID, chatId, userMessageId: id, epoch: "0", sequence, acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const },
    deliveryId: randomUUID(), senderUserId: sender,
    payload: { chatId, userMessageId: id, agentId: "claude" as const, model: "claude-opus-4-8", effort: "low", prompt: [{ type: "text" as const, text: "ok" }], startedAt: 1,
      mode: undefined } };
};
type Delivery = CloudV2PromptDelivery & { senderUserId: string };

class ActingRelay extends FakeRelay {
  queued: Array<{ prompts: Delivery[]; stops: [] }> = [];
  calls: Array<{ op: string; body: any }> = [];
  senders = new Map<string, string>();   // userMessageId -> sender
  generation = 0; lastUser?: string;
  beginReply?: (body: any, reuseContextId?: string) => unknown;
  leaseReply?: (body: any) => unknown;
  ackReply?: (body: any) => unknown;
  renewalRefusals = new Set<string>();
  leaseLifetime = 30_000;
  waiting?: (batch: { prompts: Delivery[]; stops: [] }) => void;
  authorizations: unknown[][] = [];
  clientUsers = new Map<string, string>();
  terminalEnvironment?: unknown;
  bootstrapError?: unknown;
  /** mcp-always-allow-v1: what the worker asked the control plane to save, and how it answers. */
  alwaysAllowed: unknown[] = [];
  alwaysAllow = async (_request: unknown): Promise<void> => {};
  async mcpAlwaysAllow(request: unknown) { this.alwaysAllowed.push(request); await this.alwaysAllow(request); }
  mcpAuthorization = async (...args: unknown[]) => {
    this.authorizations.push(args.filter(arg => !(arg instanceof AbortSignal)));
    throw Object.assign(new Error("sign in"), { code: "mcp_auth_required" });
  };
  async promptRequest(op: string, body: any, signal?: AbortSignal, reuseContextId?: string): Promise<any> {
    this.calls.push({ op, body });
    if (op === "pull") {
      if (this.queued.length) return this.queued.shift();
      if (body.waitMs === 0) return { prompts: [], stops: [] };
      return new Promise((resolve, reject) => {
        const abort = () => { this.waiting = undefined; reject(new DOMException("Aborted", "AbortError")); };
        this.waiting = batch => { signal?.removeEventListener("abort", abort); resolve(batch); };
        if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (op === "ack") return await this.ackReply?.(body) ?? { state: "inboxed" };
    if (op === "begin") {
      const custom = this.beginReply?.(body, reuseContextId);
      if (custom !== undefined) return custom;
      const userId = this.senders.get(body.userMessageId)!;
      if (userId !== this.lastUser) { this.generation++; this.lastUser = userId; }
      return { dispatch: true, state: "dispatching", actingUser: { userId, generation: String(this.generation), userMessageId: body.userMessageId },
        contextId: randomUUID(), mode: "prompt" };
    }
    if (op === "outcome") return { state: body.state };
    return { ok: true };
  }
  async contextRequest(path: string, body: any): Promise<unknown> {
    this.calls.push({ op: path, body });
    if (path === "turn-lease") {
      if (this.leaseReply) return this.leaseReply(body);
      const userId = this.senders.get(body.userMessageId)!;
      return { contextId: body.contextId, userId, generation: body.generation, expiresAt: Date.now() + this.leaseLifetime,
        agents: { claude: { apiKey: `${userId === ALEX ? "alex" : "sam"}-personal-key-0000` } },
        gitIdentity: { name: userId === ALEX ? "Alex" : "Sam", email: `${userId === ALEX ? "1" : "2"}+person@users.noreply.github.com` },
        api: { url: "https://api.example.test", token: `zw2x_${(userId === ALEX ? "a" : "s").repeat(43)}` } };
    }
    if (path === "terminal-lease") {
      const userId = this.clientUsers.get(body.clientId)!;
      return { contextId: randomUUID(), userId, expiresAt: Date.now() + 30_000, gitIdentity: { name: userId === ALEX ? "Alex" : "Sam", email: "1+person@users.noreply.github.com" },
        ...(this.terminalEnvironment ? { environment: this.terminalEnvironment } : {}) };
    }
    if (path === "client-lease") {
      const userId = this.clientUsers.get(body.clientId)!;
      return { contextId: randomUUID(), userId, expiresAt: Date.now() + 30_000, gitIdentity: { name: "Alex", email: "1+person@users.noreply.github.com" } };
    }
    if (path === "bootstrap-lease" && this.bootstrapError) throw this.bootstrapError;
    if (path === "bootstrap-lease") return { contextId: body.contextId, userId: SAM, expiresAt: Date.now() + 30_000,
      gitIdentity: { name: "Sam", email: "2+person@users.noreply.github.com" } };
    if (path === "execution-leases/boot-clean") {
      if (body.processes > 0) throw Object.assign(new Error("not retired"), { status: 409, contextCode: "execution_not_retired" });
      return { retired: 0 };
    }
    if (path === "execution-leases/renew") return { leases: body.contextIds.map((contextId: string) => this.renewalRefusals.has(contextId)
      ? { contextId, refused: "actor_changed" } : { contextId, expiresAt: Date.now() + this.leaseLifetime }) };
    if (/^execution-leases\/.+\/retired$/.test(path)) return { retired: true };
    throw new Error(`unexpected ${path}`);
  }
  deliver(item: Delivery): void {
    this.senders.set(item.receipt.userMessageId, item.senderUserId);
    const batch = { prompts: [item], stops: [] as [] };
    if (this.waiting) { const resolve = this.waiting; this.waiting = undefined; resolve(batch); } else this.queued.push(batch);
  }
}

async function setup(options: { interactions?: boolean; identitySource?: "creator" | "actor"; creatorIdentity?: { name: string; email: string }; agentLogins?: Record<string, true>; freshCheckout?: boolean; bootstrapError?: unknown; activated?: boolean; bootstrap?: string; survivors?: number; noSweep?: boolean; beforeStart?: (home: string) => Promise<void>; environment?: unknown; log?: (line: string) => void; setupRunner?: (...args: any[]) => Promise<number>; checkout?: () => void; clone?: (repository: string) => void; several?: boolean; devFixture?: boolean; webEnvironment?: boolean; repositoryReports?: unknown[]; codex?: () => CodexDriver } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-acting-")); directories.push(directory);
  const root = join(directory, "checkout"); await mkdir(root);
  // An existing checkout (a later process on this boot, or an earlier boot's): nothing to clone without a bootstrap.
  if (!options.freshCheckout) await mkdir(join(root, ".git"));
  const relay = Object.assign(new ActingRelay(), options.repositoryReports
    ? { reportRepositoryEnvironment: async (...args: unknown[]) => { options.repositoryReports!.push(args); } } : {}), drivers: FakeDriver[] = [];
  if (options.webEnvironment) {
    // A real second checkout that ignores .env.local, so a seed there would succeed if it were ever attempted.
    const web = join(directory, "web"); await mkdir(web);
    execFileSync("git", ["init", "-q"], { cwd: web }); await writeFile(join(web, ".gitignore"), ".env.local\n");
  }
  if (options.bootstrapError) relay.bootstrapError = options.bootstrapError;
  let socketPath = "";
  const home = join(directory, "home"); await mkdir(home);
  await options.beforeStart?.(home);
  const worker = new CloudWorker({ directory, homeDirectory: home, transport: relay, workspaceId: WORKSPACE_ID, githubFetch: async () => new Response(null, { status: 200 }),
    prepareCheckout: async (_workspace, environment) => { socketPath = environment.GH_ZEROS_BROKER_SOCKET!; options.checkout?.(); return { createdBranch: true }; },
    ...(options.clone ? { cloneCheckout: async (_workspace: unknown, repository: string) => { options.clone!(repository); return true; } } : {}),
    ...(options.setupRunner ? { setupRunner: options.setupRunner } : {}),
    ...(options.noSweep ? {} : { bootClean: async () => options.survivors ?? 0 }),
    contextRenewMs: 20, sharedMemory: join(directory, "shm"),
    ...(options.log ? { log: options.log } : {}),
    drivers: { codex: options.codex, claude: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } } });
  workers.push(worker); worker.start();
  await (options.bootstrapError || options.freshCheckout || (options.bootstrap && options.survivors) ? (p: Promise<unknown>) => p.catch(() => {}) : (p: Promise<unknown>) => p)(relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath: root, ...(options.setupRunner ? { setup: "make bootstrap" } : {}),
      ...(options.devFixture ? { devFixture: { url: "https://dev-api.zeros.build/p/zd-abcdefgh/0123456789ab/v1/github/fixture/git", capability: "c".repeat(64) } } : {}),
      ...(options.several ? { root: directory, repositories: [
        { repository: config.workspace.repository, checkoutPath: root, branch: config.workspace.branch, baseBranch: config.workspace.baseBranch },
        { repository: "withso/web", checkoutPath: join(directory, "web"), branch: config.workspace.branch, baseBranch: config.workspace.baseBranch,
          ...(options.webEnvironment ? { environment: { versionId: "88888888-8888-4888-8888-888888888888", repositoryId: "43", variables: {},
            files: [{ path: ".env.local", content: "CREATOR_VALUE=synthetic-creator\n" }] } } : {}) }] } : {}) }, promptOutbox: 1,
    ...(options.bootstrap ? { bootstrapContextId: options.bootstrap } : {}),
    ...(options.environment ? { environment: options.environment } : {}), agents: options.activated === false ? { claude: { apiKey: "creator-claude-key-000" } } : {},
    ...(options.agentLogins ? { agentLogins: options.agentLogins } : {}),
    ...(options.interactions ? { agentInteractions: 1 } : {}),
    ...(options.activated === false ? {} : { actingUser: 1, gitIdentity: options.creatorIdentity ?? null }),
    ...(options.identitySource ? { gitIdentitySource: options.identitySource } : {}) }));
  return { relay, drivers, home, root, directory, worker, socketPath: () => socketPath };
}

async function leasedPlanQuestion(captureTimeout?: (fire: () => void) => void, results = false) {
  const f = await setup({ interactions: true });
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID(), ...(results ? { interactionResults: true } : {}) });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, userId: SAM, contextId: randomUUID() });
  const first: Delivery = delivery(ALEX);
  first.payload.permissionMode = "plan";
  f.relay.deliver(first);
  await until(() => f.drivers[0]?.prompts.length).toBe(1);
  const opened = f.drivers[0]!.opened!;
  if (results) {
    const load = browserFrame("AGENT_LOAD_SESSION", { chatId: "chat", agentId: "claude", sessionId: opened.sessionId, cwd: f.root });
    await f.relay.request(CLIENT_A, load);
    expect(f.relay.response(load.id)).toMatchObject({ type: "AGENT_SESSION_LOADED", actingUserId: ALEX });
  }
  const timer = globalThis.setTimeout;
  const timeout = captureTimeout && vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay && delay > CLOUD_INPUT_TIMEOUT_MS - 100 && delay <= CLOUD_INPUT_TIMEOUT_MS) captureTimeout(() => callback(...args));
    return timer(callback, delay, ...args);
  });
  const result = opened.onPermission!({ sessionId: opened.sessionId, nativeRequestId: "leased-plan",
    toolCall: { toolCallId: "plan", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "Add a login test" } },
    options: [{ optionId: "allow", name: "Approve", kind: "allow_once" }] });
  timeout?.mockRestore();
  await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBeGreaterThan(0);
  const frame = f.relay.bridge("AGENT_PERMISSION_REQUEST")[0]?.frame;
  if (frame?.type !== "AGENT_PERMISSION_REQUEST") throw new Error("Expected a plan permission");
  const store = (f.worker as unknown as { store: SessionStore }).store;
  return { ...f, result, frame, store, executionId: opened.sessionId };
}

it("names the lease actor before the first approval and distinguishes a parked plan on the opted-in device", async () => {
  let fire!: () => void;
  const f = await leasedPlanQuestion(callback => { fire = callback; }, true);
  const asks = f.relay.bridge("AGENT_PERMISSION_REQUEST");
  expect(asks.find(r => r.clientId === CLIENT_A)?.frame).toMatchObject({ actingUserId: ALEX });
  expect(asks.find(r => r.clientId === CLIENT_B)?.frame).not.toHaveProperty("actingUserId");
  fire();
  await f.result;
  const settled = f.relay.bridge("AGENT_PERMISSION_SETTLED");
  expect(settled.find(r => r.clientId === CLIENT_A)?.frame).toMatchObject({ result: { reason: "parked" } });
  expect(settled.find(r => r.clientId === CLIENT_B)?.frame).not.toHaveProperty("result");
});

it("actingUser: 1 binds pending and settled permission answers to the turn's lease user", async () => {
  const f = await leasedPlanQuestion();
  const answer = () => browserFrame("AGENT_PERMISSION_RESPONSE", { chatId: "chat", executionId: f.executionId,
    permissionId: f.frame.permissionId, response: { outcome: { outcome: "selected", optionId: "allow" } } });
  for (const [client, type] of [[CLIENT_B, "AGENT_ERROR"], [CLIENT_A, "WORKSPACE_RESPONSE"], [CLIENT_B, "AGENT_ERROR"]] as const) {
    const reply = answer();
    await f.relay.request(client, reply);
    expect(f.relay.response(reply.id)).toMatchObject({ type });
    if (client === CLIENT_A) expect(await f.result).toMatchObject({ outcome: { outcome: "selected", optionId: "allow" } });
  }
  f.drivers[0]!.complete();
});

it("actingUser: 1 parks the lease owner and admits only that person's review", async () => {
  let fire!: () => void;
  const f = await leasedPlanQuestion(timeout => { fire = timeout; });
  fire();
  expect(await f.result).toMatchObject({ outcome: { outcome: "cancelled" } });
  expect(f.store.snapshot("chat")?.parkedPlan).toMatchObject({ id: f.frame.permissionId, userId: ALEX });
  const action = (userId: string): Delivery => {
    const item = delivery(userId, "chat", "2");
    const { model: _model, effort: _effort, ...payload } = item.payload;
    return { ...item, payload: { ...payload, mode: "prompt", planReview: { id: f.frame.permissionId, decision: "approve" } } };
  };
  const mismatch = action(SAM);
  const agents = (f.worker as unknown as { agents: import("../agents").Agents }).agents;
  await expect(agents.receiveOutbox(mismatch)).rejects.toThrow("no longer waiting for your review");
  const accepted = action(ALEX);
  f.relay.deliver(accepted);
  await until(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.drivers[1]!.modes).toEqual(["bypass"]);
  expect(f.store.hasParkedPlan("chat")).toBe(false);
  f.drivers[1]!.complete();
});

it("keeps a parked plan when its review lease is revoked during the settlement write", async () => {
  let fire!: () => void;
  const f = await leasedPlanQuestion(timeout => { fire = timeout; });
  fire();
  await f.result;
  await until(() => f.store.hasParkedPlan("chat")).toBe(true);
  const review = delivery(ALEX, "chat", "2");
  const { model: _model, effort: _effort, ...payload } = review.payload;
  const accepted: Delivery = { ...review, payload: { ...payload, mode: "prompt",
    planReview: { id: f.frame.permissionId, decision: "approve" } } };
  const store = f.store as unknown as { save(data: NonNullable<ReturnType<SessionStore["snapshot"]>>): Promise<void> };
  const save = store.save.bind(store);
  let written = false;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(store, "save").mockImplementation(async data => {
    await save(data);
    if (!data.parkedPlan && data.messages.some(message => message.id === payload.userMessageId)) {
      written = true;
      await held;
    }
  });
  f.relay.deliver(accepted);
  try {
    await until(() => written).toBe(true);
    const lease = f.relay.calls.find(call => call.op === "turn-lease" && call.body.userMessageId === payload.userMessageId);
    expect(lease).toBeDefined();
    await f.relay.receive({ t: "revoke-context", contextId: lease!.body.contextId, reason: "access_revoked" });
  } finally {
    release();
    vi.mocked(store.save).mockRestore();
  }
  await until(() => f.store.receipt("chat", `outbox:${payload.userMessageId}`)?.state).toMatch(/^(cancelled|failed)$/);
  expect(f.drivers[1]?.prompts).toEqual([]);
  expect(f.store.hasParkedPlan("chat")).toBe(true);
  const restored = await SessionStore.open(join(f.directory, "sessions"), WORKSPACE_KEY);
  expect(restored.hasParkedPlan("chat")).toBe(true);
  expect(restored.snapshot("chat")?.messages.some(message => message.id === payload.userMessageId)).toBe(false);
});

it("attests a clean boot before its first begin, and starts no one's turn when cleanup is unproven", async () => {
  const f = await setup();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const ops = f.relay.calls.map(call => call.op);
  expect(ops.filter(op => op === "execution-leases/boot-clean")).toHaveLength(1);
  expect(ops.indexOf("execution-leases/boot-clean")).toBeLessThan(ops.indexOf("begin"));
  f.drivers[0]!.complete();
  const dirty = await setup({ survivors: 1 });
  dirty.relay.deliver(delivery(ALEX));
  await until(() => dirty.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(dirty.relay.calls.some(call => call.op === "begin" || call.op.endsWith("-lease"))).toBe(false);
  expect(dirty.drivers.every(driver => !driver.opened)).toBe(true);
});

it("creator-commit-identity-v1: a turn points Git at its context's include (no pinned author), the VM-wide identity is the managed Creator's", async () => {
  const creator = { name: "Creator A", email: "9+creator@users.noreply.github.com" };
  const f = await setup({ identitySource: "creator", creatorIdentity: creator });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const env = f.drivers[0]!.opened!.gitEnvironment!;
  expect(env).not.toHaveProperty("GIT_AUTHOR_NAME");
  expect(env).toMatchObject({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "include.path" });
  expect(await readFile(env.GIT_CONFIG_VALUE_0!, "utf8")).toBe("");
  expect(await readFile(join(f.home, ".config", "zeros", "git-identity"), "utf8")).toContain('name = "Creator A"');
  f.drivers[0]!.complete();
});

it.each([
  ["the sender", "actor", null, "Alex <1+person@users.noreply.github.com>"],
  ["the Creator", "creator", { name: "Creator A", email: "9+creator@users.noreply.github.com" }, "Creator A <9+creator@users.noreply.github.com>"],
  ["nobody without a Creator's name", "creator", null, null],
] as const)("commits in a shared Dev fixture workspace as %s, never as the fixture", async (_who, identitySource, creatorIdentity, expected) => {
  const f = await setup({ identitySource, ...(creatorIdentity && { creatorIdentity }), devFixture: true });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const git = f.worker as unknown as { workspaceGitEnvironment(repository: string): NodeJS.ProcessEnv };
  const env = { PATH: process.env.PATH, HOME: f.home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_PARAMETERS: "'user.useConfigOnly=true'",
    ...mergeGitEnvironment(git.workspaceGitEnvironment("zeros-dev-tester-1/zd-fixture-1"), f.drivers[0]!.opened!.gitEnvironment) };
  const repository = join(f.directory, "repository"); await mkdir(repository);
  const run = (...args: string[]) => execFileSync("git", args, { cwd: repository, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  run("init", "-q");
  const commit = () => { run("commit", "-q", "--allow-empty", "-m", "change"); return run("log", "-1", "--format=%an <%ae>%n%cn <%ce>"); };
  if (expected) expect(commit()).toBe(`${expected}\n${expected}`); else expect(commit).toThrow();
  f.drivers[0]!.complete();
});

it("runs an activated turn as its person: begin first, then the exact lease, then the driver with that person's login and identity; retired after", async () => {
  const f = await setup();
  const item = delivery(ALEX); f.relay.deliver(item);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const ops = f.relay.calls.map(call => call.op);
  expect(ops.indexOf("begin")).toBeLessThan(ops.indexOf("turn-lease"));
  const begin = f.relay.calls.find(call => call.op === "begin")!.body, lease = f.relay.calls.find(call => call.op === "turn-lease")!.body;
  expect(lease).toEqual({ chatId: "chat", userMessageId: item.receipt.userMessageId, dispatchId: begin.dispatchId, generation: "1", contextId: lease.contextId });
  const opened = f.drivers[0]!.opened!;
  expect(opened).toMatchObject({ apiKey: "alex-personal-key-0000" });
  expect(opened.gitEnvironment).toEqual({ GIT_AUTHOR_NAME: "Alex", GIT_COMMITTER_NAME: "Alex", GIT_AUTHOR_EMAIL: "1+person@users.noreply.github.com",
    GIT_COMMITTER_EMAIL: "1+person@users.noreply.github.com" });
  expect(opened.zerosEnvironment).toMatchObject({ ZEROS_API_URL: "https://api.example.test", ZEROS_API_TOKEN: `zw2x_${"a".repeat(43)}`,
    ZEROS_EXECUTION_CONTEXT: lease.contextId });
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${lease.contextId}/retired`)).toBe(true);
  const retired = f.relay.calls.find(call => call.op === `execution-leases/${lease.contextId}/retired`)!.body;
  expect(retired).toMatchObject({ reason: "outcome", processes: 0 });
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
});

it("begin-lease-v1: runs the turn on the lease its begin reply carried, with no turn-lease request; it is renewed and retired like any lease", async () => {
  const f = await setup();
  f.relay.beginReply = body => {
    const contextId = randomUUID();
    return { dispatch: true, state: "dispatching", actingUser: { userId: ALEX, generation: "1", userMessageId: body.userMessageId }, contextId, mode: "prompt",
      lease: { contextId, userId: ALEX, generation: "1", expiresAt: Date.now() + 30_000, agents: { claude: { apiKey: "alex-embedded-key-0000" } },
        gitIdentity: { name: "Alex", email: "1+person@users.noreply.github.com" } } };
  };
  const item = delivery(ALEX); f.relay.deliver(item);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[0]!.opened).toMatchObject({ apiKey: "alex-embedded-key-0000" });
  expect(f.relay.calls.some(call => call.op === "turn-lease")).toBe(false);
  const contextId = f.drivers[0]!.opened!.zerosEnvironment?.ZEROS_EXECUTION_CONTEXT;
  await until(() => f.relay.calls.some(call => call.op === "execution-leases/renew" && call.body.contextIds.includes(contextId))).toBe(true);
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
});

it("begin-lease-v1: an embedded lease for another person fails the turn closed, and its context is retired", async () => {
  const f = await setup();
  let contextId = "";
  f.relay.beginReply = body => {
    contextId = randomUUID();
    return { dispatch: true, state: "dispatching", actingUser: { userId: ALEX, generation: "1", userMessageId: body.userMessageId }, contextId, mode: "prompt",
      lease: { contextId, userId: SAM, generation: "1", expiresAt: Date.now() + 30_000, agents: { claude: { apiKey: "sam-embedded-key-0000" } }, gitIdentity: null } };
  };
  f.relay.deliver(delivery(ALEX));
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(f.drivers.every(driver => !driver.opened)).toBe(true);
  // Else the control plane keeps the chat busy, and the worker keeps renewing a context no turn uses.
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
  expect(f.relay.calls.find(call => call.op === `execution-leases/${contextId}/retired`)!.body).toMatchObject({ reason: "revoked", processes: 0 });
  const renewals = () => f.relay.calls.filter(call => call.op === "execution-leases/renew" && call.body.contextIds.includes(contextId)).length;
  const before = renewals();
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(renewals()).toBe(before);
});

it("retires the context begin created when its turn-lease is refused, so the chat is not held busy", async () => {
  const f = await setup();
  let contextId = "";
  f.relay.beginReply = body => {
    contextId = randomUUID();
    return { dispatch: true, state: "dispatching", actingUser: { userId: ALEX, generation: "1", userMessageId: body.userMessageId }, contextId, mode: "prompt" };
  };
  f.relay.leaseReply = () => { throw Object.assign(new Error("refused"), { status: 409, contextCode: "actor_changed" }); };
  f.relay.deliver(delivery(ALEX));
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
});

it("restarts the chat's driver for the next person's turn, with that person's login (never the previous one's)", async () => {
  const f = await setup();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  f.drivers[0]!.complete();
  f.relay.deliver(delivery(SAM));
  await until(() => f.drivers[1]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[0]!.disposed).toBe(true);
  expect(f.drivers[1]!.opened).toMatchObject({ apiKey: "sam-personal-key-0000" });
  expect(f.drivers[1]!.opened!.gitEnvironment).toMatchObject({ GIT_AUTHOR_NAME: "Sam" });
  f.drivers[1]!.complete();
});

it("fails an activated dispatch closed when begin names no actor, or the lease is refused; never falls back to the config's login", async () => {
  const f = await setup();
  f.relay.beginReply = () => ({ dispatch: true, state: "dispatching" });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(f.drivers.every(driver => !driver.opened)).toBe(true);
  f.relay.beginReply = undefined;
  f.relay.leaseReply = () => { throw Object.assign(new Error("refused"), { status: 409, contextCode: "agent_login_required", agent: "claude" }); };
  f.relay.deliver(delivery(SAM, "chat-2"));
  await until(() => f.relay.calls.filter(call => call.op === "outcome" && call.body.state === "failed").length).toBe(2);
  expect(f.drivers.every(driver => !driver.opened)).toBe(true);
});

it("keeps today's path without actingUser: the config's login, no lease, no begin actor", async () => {
  const f = await setup({ activated: false });
  f.relay.beginReply = () => ({ dispatch: true, state: "dispatching" });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[0]!.opened).toMatchObject({ apiKey: "creator-claude-key-000" });
  expect(f.drivers[0]!.opened!.gitEnvironment).toBeUndefined();
  expect(f.relay.calls.some(call => call.op.includes("lease"))).toBe(false);
  f.drivers[0]!.complete();
});

const steer = (sender: string) => { const item = delivery(sender, "chat", "2"); item.payload.mode = "steer"; return item; };

it("tells the agent who sent an activated message and steer, in a line the chat never records", async () => {
  const f = await setup();
  const first = { ...delivery(ALEX), senderName: "Alex\nRivera " }; f.relay.deliver(first);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[0]!.prompts[0]).toEqual([{ type: "text", text: "Message from Alex Rivera:" }, { type: "text", text: "ok" }]);
  const parent = f.relay.calls.find(call => call.op === "turn-lease")!.body;
  const second = { ...steer(ALEX), senderName: "Alex Rivera" };
  f.relay.beginReply = body => body.userMessageId === second.receipt.userMessageId ? { dispatch: true, state: "dispatching",
    actingUser: { userId: ALEX, generation: parent.generation, userMessageId: first.receipt.userMessageId },
    contextId: parent.contextId, mode: "steer", parentContextId: parent.contextId } : undefined;
  f.relay.deliver(second);
  await until(() => f.drivers[0]!.steers.length).toBe(1);
  expect(f.drivers[0]!.steers[0]).toEqual([{ type: "text", text: "Message from Alex Rivera:" }, { type: "text", text: "ok" }]);
  expect(JSON.stringify(f.relay.frames)).not.toContain("Message from");
  f.drivers[0]!.complete();

  // Without a name, or outside an activated workspace, the agent receives the message alone.
  const unnamed = await setup();
  unnamed.relay.deliver(delivery(SAM));
  await until(() => unnamed.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(unnamed.drivers[0]!.prompts[0]).toEqual([{ type: "text", text: "ok" }]);
  unnamed.drivers[0]!.complete();
  const legacy = await setup({ activated: false });
  legacy.relay.beginReply = () => ({ dispatch: true, state: "dispatching" });
  legacy.relay.deliver({ ...delivery(ALEX), senderName: "Alex Rivera" });
  await until(() => legacy.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(legacy.drivers[0]!.prompts[0]).toEqual([{ type: "text", text: "ok" }]);
  legacy.drivers[0]!.complete();
});

it("joins a same-person steer to the running turn's context: its own receipt is leased, the driver keeps running", async () => {
  const f = await setup();
  const first = delivery(ALEX); f.relay.deliver(first);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const parent = f.relay.calls.find(call => call.op === "turn-lease")!.body;
  const second = steer(ALEX);
  f.relay.beginReply = body => body.userMessageId === second.receipt.userMessageId ? { dispatch: true, state: "dispatching",
    actingUser: { userId: ALEX, generation: parent.generation, userMessageId: first.receipt.userMessageId },
    contextId: parent.contextId, mode: "steer", parentContextId: parent.contextId } : undefined;
  f.relay.deliver(second);
  await until(() => f.drivers[0]!.steers.length).toBe(1);
  const leases = f.relay.calls.filter(call => call.op === "turn-lease").map(call => call.body);
  expect(leases[1]).toEqual({ chatId: "chat", userMessageId: second.receipt.userMessageId, dispatchId: expect.any(String), generation: parent.generation, contextId: parent.contextId });
  expect(f.drivers).toHaveLength(1);
  expect(f.relay.calls.some(call => call.op.endsWith("/retired"))).toBe(false);
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.filter(call => call.op.endsWith("/retired")).length).toBe(1);
});

it.each(["accepts", "refuses"])("reports a steer that the turn did not take, once, and begins it as the next turn (the control plane %s the report)", async answer => {
  const f = await setup();
  const first = delivery(ALEX); f.relay.deliver(first);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const parent = f.relay.calls.find(call => call.op === "turn-lease")!.body, second = steer(ALEX), id = second.receipt.userMessageId;
  second.payload.prompt = [{ type: "text", text: "also this" }];
  let steering = true;
  f.relay.beginReply = body => body.userMessageId === id && steering ? { dispatch: true, state: "dispatching",
    actingUser: { userId: ALEX, generation: parent.generation, userMessageId: first.receipt.userMessageId },
    contextId: parent.contextId, mode: "steer", parentContextId: parent.contextId } : undefined;
  f.relay.ackReply = body => { if (body.declinedDispatchId && answer === "refuses") throw Object.assign(new Error("invalid_request"), { status: 400 }); return undefined; };
  f.drivers[0]!.steerResult = "queued";
  f.relay.deliver(second);
  const reports = () => f.relay.calls.filter(call => call.op === "ack" && call.body.declinedDispatchId).map(call => call.body);
  const begins = () => f.relay.calls.filter(call => call.op === "begin" && call.body.userMessageId === id).map(call => call.body);
  await until(() => reports().length).toBe(1);
  expect(reports()[0]).toEqual({ userMessageId: id, deliveryId: second.deliveryId, declinedDispatchId: begins()[0].dispatchId });
  const saved = () => (f.worker as unknown as { store: SessionStore }).store.outboxEntries("chat").find(({ entry }) => entry.userMessageId === id)!.entry;
  if (answer === "accepts") await until(() => saved().outbox!.dispatchId).toBeUndefined();
  steering = false; f.drivers[0]!.complete();
  await until(() => f.drivers.flatMap(driver => driver.prompts).length).toBe(2);
  expect(f.drivers.flatMap(driver => driver.prompts)[1]).toEqual([{ type: "text", text: "also this" }]);
  // Refused, as by an older control plane: the same dispatch again. Accepted: a new one, under the delivery that has the declined one's name.
  expect(begins()).toHaveLength(2);
  if (answer === "refuses") expect(begins()[1]).toEqual(begins()[0]);
  else { expect(begins()[1].dispatchId).not.toBe(begins()[0].dispatchId); expect(begins()[1].deliveryId).toBe(begins()[0].dispatchId); }
  expect(reports()).toHaveLength(1);
  f.drivers.at(-1)!.complete();
  await until(() => saved().state).toBe("completed");
});

it("lets another person's steer wait as their own turn while the first person's turn holds the chat", async () => {
  const f = await setup();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const second = steer(SAM);
  let busy = true;
  f.relay.beginReply = body => {
    if (body.userMessageId !== second.receipt.userMessageId || !busy) return undefined;
    busy = false;
    throw Object.assign(new Error("busy"), { status: 409, contextCode: "actor_busy" });
  };
  f.relay.deliver(second);
  await until(() => f.relay.calls.filter(call => call.op === "begin").length).toBe(2);
  expect(f.drivers[0]!.steers).toHaveLength(0);
  f.drivers[0]!.complete();
  await until(() => f.drivers[1]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[1]!.opened).toMatchObject({ apiKey: "sam-personal-key-0000" });
  const retiredFirst = f.relay.calls.findIndex(call => call.op.endsWith("/retired"));
  const samLease = f.relay.calls.findIndex(call => call.op === "turn-lease" && call.body.userMessageId === second.receipt.userMessageId);
  expect(retiredFirst).toBeGreaterThan(-1);
  expect(retiredFirst).toBeLessThan(samLease);
  f.drivers[1]!.complete();
});

it("serves GitHub only to a live context's own helpers, asking for that context's person; never a contextless or ended one", async () => {
  const f = await setup();
  const requests = () => f.relay.frames.filter((frame): frame is Extract<CloudV2WorkerFrame, { t: "request" }> => frame.t === "request");
  await expect(brokerRequest(f.socketPath(), "token")).rejects.toThrow();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  vi.stubEnv("ZEROS_EXECUTION_CONTEXT", contextId);
  const pending = brokerRequest(f.socketPath(), "token");
  await until(() => requests().length).toBe(1);
  expect(requests()[0]).toMatchObject({ kind: "github-token", contextId });
  await f.relay.receive({ t: "reply", id: requests()[0]!.id, token: "fixture-alex-token", expiresAt: Date.now() + 120_000 });
  await expect(pending).resolves.toMatchObject({ token: "fixture-alex-token" });
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
  await expect(brokerRequest(f.socketPath(), "token")).rejects.toThrow();
  vi.stubEnv("ZEROS_EXECUTION_CONTEXT", "77777777-7777-4777-8777-777777777777");
  await expect(brokerRequest(f.socketPath(), "token")).rejects.toThrow();
  expect(requests()).toHaveLength(1);
});

it("gives an activated turn its person's own MCP servers through a gateway that asks for that context and closes with it", async () => {
  const f = await setup();
  const serverId = "88888888-8888-4888-8888-888888888888";
  f.relay.leaseReply = body => ({ contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + 30_000,
    agents: { claude: { apiKey: "alex-personal-key-0000" } }, gitIdentity: null,
    mcpServers: [{ id: serverId, name: "alex-tools", transport: "http", url: "https://mcp.example.test", auth: "oauth" }] });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const servers = Object.entries(f.drivers[0]!.opened!.mcpServers ?? {}).filter(([name]) => name.endsWith(serverId.replaceAll("-", ""))).map(([, server]) => server);
  expect(servers).toHaveLength(1);
  const initialize = () => fetch(servers[0]!.url, { method: "POST", headers: { ...servers[0]!.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } }) })
    .then(async response => { await response.arrayBuffer(); return response.status; });
  await initialize();
  await until(() => f.relay.authorizations.length).toBeGreaterThan(0);
  expect(f.relay.authorizations[0]).toEqual([serverId, false, contextId]);
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
  // The context's gateway is gone: its port refuses, or answers without serving.
  await expect(initialize().then(status => status === 200, () => false)).resolves.toBe(false);
});

it.each([1, undefined] as const)("hands work to the computers of an activated turn's person, under that turn, where its lease says that they have one: %s", async agentHandovers => {
  const f = await setup({}), asked: unknown[] = [];
  Object.assign(f.relay, { agentHandover: async (...call: unknown[]) => { asked.push(call.slice(0, 2)); return { computers: [] }; } });
  f.relay.leaseReply = body => ({ contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + 30_000, agents: { claude: { apiKey: "alex-personal-key-0000" } }, gitIdentity: null,
    api: { url: "https://api.example.test", token: `zw2x_${"a".repeat(43)}` }, ...(agentHandovers ? { agentHandovers } : {}) });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId, { url, headers } = f.drivers[0]!.opened!.mcpServers!.zeros_workspace;
  const client = new Client({ name: "fixture-agent", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  try {
    expect(JSON.stringify((await client.listTools()).tools).includes("computer.list")).toBe(!!agentHandovers);
    const listed = await client.callTool({ name: "CallWorkspaceTool", arguments: { operation: "computer.list" } });
    expect(listed.structuredContent).toMatchObject(agentHandovers ? { ok: true, data: { items: [] } } : { ok: false, error: { code: "USAGE" } });
    expect(asked).toEqual(agentHandovers ? [["/computers", { chatId: "chat", contextId }]] : []);
  } finally { await client.close(); }
  f.drivers[0]!.complete();
});

it("offers Always allow on an activated turn's Ask card for the servers its lease names, saves it as that turn, and asks again after a failed save", async () => {
  const f = await setup({ interactions: true });
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  const own = "88888888-8888-4888-8888-888888888888", shared = "99999999-9999-4999-8999-999999999999";
  f.relay.leaseReply = body => ({ contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + 30_000,
    agents: { claude: { apiKey: "alex-personal-key-0000" } }, gitIdentity: null, mcpEditable: [own],
    mcpServers: [{ id: own, name: "alex-tools", transport: "http", url: "https://mcp.example.test/key-in-path", tool_permissions: { v: 1, tools: { write: "ask" } } },
      { id: shared, name: "org-tools", transport: "http", url: "https://org.example.test/mcp", tool_permissions: { v: 1, tools: { write: "ask" } } }] });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const agents = (f.worker as unknown as { agents: { mcpApproval: (id: string, request: unknown, signal: AbortSignal) => Promise<string>; routes: Map<string, { mcpExecutionId?: string }> } }).agents;
  const executionId = [...agents.routes.values()].find(route => route.mcpExecutionId)!.mcpExecutionId!;
  const ask = (serverId: string, tool = "write") => agents.mcpApproval(executionId, { serverId, server: serverId === own ? "alex-tools" : "org-tools", tool, readOnly: false,
    arguments: { path: "a" }, url: "https://mcp.example.test/key-in-path" }, new AbortController().signal);
  const card = async (count: number) => {
    await until(() => f.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(count);
    return f.relay.bridge("AGENT_PERMISSION_REQUEST")[count - 1]!.frame as unknown as { permissionId: string; request: { options: { optionId: string }[]; executionId: string } };
  };
  const answer = async (frame: { permissionId: string; request: { executionId: string } }, optionId: string) => {
    const reply = browserFrame("AGENT_PERMISSION_RESPONSE", { chatId: "chat", executionId: frame.request.executionId, permissionId: frame.permissionId,
      response: { outcome: { outcome: "selected", optionId } } });
    await f.relay.request(CLIENT_A, reply);
    return f.relay.response(reply.id);
  };
  // A server the person may change: Always allow runs the call, saves the rule as this turn, and the next call runs.
  const first = ask(own), offered = await card(1);
  expect(offered.request.options.map(option => option.optionId)).toEqual(["allow_once", "allow_always", "deny"]);
  await answer(offered, "allow_always");
  expect(await first).toBe("allow");
  await until(() => f.relay.alwaysAllowed.length).toBe(1);
  expect(f.relay.alwaysAllowed[0]).toEqual({ contextId, serverId: own, tool: "write", readOnly: false });
  expect(await ask(own)).toBe("allow");
  expect(f.relay.bridge("AGENT_PERMISSION_REQUEST")).toHaveLength(1);
  // A server the lease does not name: no Always allow, and that answer is refused.
  const second = ask(shared), plain = await card(2);
  expect(plain.request.options.map(option => option.optionId)).toEqual(["allow_once", "deny"]);
  expect(await answer(plain, "allow_always")).toMatchObject({ type: "AGENT_ERROR" });
  await answer(plain, "deny");
  expect(await second).toBe("deny");
  // A save the control plane refuses: the call the person allowed still runs, once; the next one asks again.
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  f.relay.alwaysAllow = async () => { throw Object.assign(new Error("forbidden"), { status: 403 }); };
  const third = ask(own, "delete"), retry = await card(3);
  await answer(retry, "allow_always");
  expect(await third).toBe("allow");
  await until(() => warn.mock.calls.length).toBe(1);
  expect(String(warn.mock.calls[0]![0])).toContain("could not save Always allow");
  expect(String(warn.mock.calls[0]![0])).not.toContain("key-in-path");
  const fourth = ask(own, "delete");
  await answer(await card(4), "deny");
  expect(await fourth).toBe("deny");
  f.drivers[0]!.complete();
});

it("gives an activated turn its person's own environment variables, with their values and file contents redacted from what the chat mirrors", async () => {
  const f = await setup();
  f.relay.leaseReply = body => ({ contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + 30_000,
    agents: { claude: { apiKey: "alex-personal-key-0000" } }, gitIdentity: null,
    environment: { versionId: "99999999-9999-4999-8999-999999999999", repositoryId: "123", variables: { ALEX_SECRET: "synthetic-alex-value" },
      files: [{ path: ".env.local", content: "FILE_SECRET=synthetic-alex-file\n" }] } });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(f.drivers[0]!.opened!.application?.variables).toMatchObject({ ALEX_SECRET: "synthetic-alex-value", FILE_SECRET: "synthetic-alex-file" });
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const envDirectory = join(f.home, ".zeros", "contexts", contextId, "env");
  expect(f.drivers[0]!.opened!.zerosEnvironment).toMatchObject({ ZEROS_PERSONAL_ENV_DIR: envDirectory });
  expect(await readFile(join(envDirectory, ".env.local"), "utf8")).toBe("FILE_SECRET=synthetic-alex-file\n");
  await expect(stat(join(f.root, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  // One line tells the agent where the repository's expected env files are; the person's recorded message stays theirs.
  expect(f.drivers[0]!.prompts[0]![0]).toEqual({ type: "text", text: "Personal env files for this turn (.env.local) are in $ZEROS_PERSONAL_ENV_DIR, not in the checkout." });
  expect(JSON.stringify(f.relay.frames)).not.toContain("ZEROS_PERSONAL_ENV_DIR, not in");
  f.drivers[0]!.emit({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "saw synthetic-alex-value and synthetic-alex-file" } });
  await until(() => JSON.stringify(f.relay.frames).includes("saw [redacted]")).toBe(true);
  expect(JSON.stringify(f.relay.frames)).not.toContain("synthetic-alex");
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(true);
  await expect(stat(join(f.home, ".zeros", "contexts", contextId))).rejects.toMatchObject({ code: "ENOENT" });
});

it.skipIf(process.platform !== "linux")("runs a terminal as the person who opened it, and keeps another person's client out of it", async () => {
  const f = await setup();
  vi.stubEnv("HOME", f.home);
  f.relay.clientUsers.set(CLIENT_A, ALEX).set(CLIENT_B, SAM);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, userId: SAM, contextId: randomUUID() });
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "alex-shell", cols: 120, rows: 10 }));
  await until(() => f.relay.bridge("PTY_CREATED").length).toBe(1);
  const lease = f.relay.calls.find(call => call.op === "terminal-lease")!.body;
  expect(lease).toMatchObject({ clientId: CLIENT_A, terminalId: "alex-shell" });
  await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "alex-shell", data: "echo \"who=$GIT_AUTHOR_NAME ctx=${ZEROS_EXECUTION_CONTEXT:+set}\"\r" }));
  const output = () => f.relay.bridge("PTY_DATA").filter(entry => entry.clientId === CLIENT_A).map(({ frame }) => (frame as { data: string }).data).join("");
  await until(output).toContain("who=Alex ctx=set");
  await f.relay.request(CLIENT_B, browserFrame("PTY_CREATE", { sessionId: "alex-shell", cols: 120, rows: 10 }));
  await until(() => f.relay.bridge("PTY_EXIT").some(entry => entry.clientId === CLIENT_B)).toBe(true);
  expect(f.relay.bridge("PTY_CREATED").filter(entry => entry.clientId === CLIENT_B)).toHaveLength(0);
});

it("runs a client's mutation as that client's person from an operation lease retired when the request ends; reads need none", async () => {
  const f = await setup();
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const write = browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "notes.txt", content: "hello" } });
  await f.relay.request(CLIENT_A, write);
  await until(() => !!f.relay.response(write.id)).toBe(true);
  expect(f.relay.response(write.id)!.type).toBe("WORKSPACE_RESPONSE");
  const lease = f.relay.calls.find(call => call.op === "client-lease")!.body;
  expect(lease).toEqual({ clientId: CLIENT_A, requestId: write.id, operation: "file.write" });
  const leaseIndex = f.relay.calls.findIndex(call => call.op === "client-lease");
  await until(() => f.relay.calls.some(call => call.op.endsWith("/retired") && call.body.reason === "operation_done")).toBe(true);
  expect(f.relay.calls.findIndex(call => call.op.endsWith("/retired"))).toBeGreaterThan(leaseIndex);
  const read = browserFrame("WORKSPACE_REQUEST", { op: "file.read", params: { path: "notes.txt" } });
  await f.relay.request(CLIENT_A, read);
  await until(() => !!f.relay.response(read.id)).toBe(true);
  expect(f.relay.calls.filter(call => call.op === "client-lease")).toHaveLength(1);
  const anonymous = browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "other.txt", content: "x" } });
  await f.relay.request(CLIENT_B, anonymous);
  await until(() => !!f.relay.response(anonymous.id)).toBe(true);
  expect(f.relay.response(anonymous.id)!.type).toBe("WORKSPACE_ERROR");
  expect(f.relay.calls.filter(call => call.op === "client-lease")).toHaveLength(1);
  await expect(stat(join(f.root, "other.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks out and runs setup as the workspace's starter from the bootstrap lease, retired when setup is done", async () => {
  const BOOT = "77777777-7777-4777-8777-777777777777";
  let checkoutAs: unknown, setupEnv: NodeJS.ProcessEnv | undefined;
  const f = await setup({ bootstrap: BOOT, checkout: () => { checkoutAs = operationEnvironment.getStore(); },
    setupRunner: async (_program: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => { setupEnv = options.env; return 0; } });
  expect(f.relay.calls.find(call => call.op === "bootstrap-lease")?.body).toEqual({ contextId: BOOT });
  expect(checkoutAs).toMatchObject({ git: { GIT_AUTHOR_NAME: "Sam" }, zeros: { ZEROS_EXECUTION_CONTEXT: BOOT } });
  await until(() => setupEnv?.GIT_AUTHOR_NAME).toBe("Sam");
  expect(setupEnv!.ZEROS_EXECUTION_CONTEXT).toBe(BOOT);
  await until(() => f.relay.calls.find(call => call.op === `execution-leases/${BOOT}/retired`)?.body.reason).toBe("setup_done");
});

it("clones each missing repository, the first and those after it, as the starter, from the same bootstrap lease", async () => {
  const BOOT = "77777777-7777-4777-8777-777777777777";
  const cloned: Array<[string, unknown]> = [];
  await setup({ bootstrap: BOOT, several: true, clone: repository => { cloned.push([repository, operationEnvironment.getStore()]); } });
  expect(cloned.map(([repository]) => repository)).toEqual([config.workspace.repository, "withso/web"]);
  expect(cloned.slice(1)).toEqual([["withso/web", expect.objectContaining({ git: expect.objectContaining({ GIT_AUTHOR_NAME: "Sam" }), zeros: { ZEROS_EXECUTION_CONTEXT: BOOT } })]]);
});

it("clones a missing first checkout as the starter before preparing its branch, as a ready copy's fork lacking it needs", async () => {
  const BOOT = "77777777-7777-4777-8777-777777777777";
  const order: Array<[string, unknown]> = [];
  await setup({ bootstrap: BOOT, freshCheckout: true, checkout: () => { order.push(["prepare", undefined]); },
    clone: repository => { order.push([repository, operationEnvironment.getStore()]); } });
  expect(order).toEqual([[config.workspace.repository, expect.objectContaining({ zeros: { ZEROS_EXECUTION_CONTEXT: BOOT } })], ["prepare", undefined]]);
});

it("never seeds a later repository's files in a shared workspace, whatever its configuration carries", async () => {
  const BOOT = "77777777-7777-4777-8777-777777777777", reports: unknown[] = [];
  const f = await setup({ bootstrap: BOOT, several: true, webEnvironment: true, repositoryReports: reports, clone: () => {} });
  await new Promise(resolve => setTimeout(resolve, 200));
  await expect(readFile(join(f.directory, "web", ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(reports).toEqual([]);
});

it("interrupts a running turn whose context is revoked, and retires it as revoked", async () => {
  const f = await setup();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  await f.relay.receive({ t: "revoke-context", contextId, reason: "access_revoked" });
  await until(() => f.drivers[0]!.interrupts).toBe(1);
  await until(() => f.relay.calls.find(call => call.op === `execution-leases/${contextId}/retired`)?.body.reason).toBe("revoked");
  expect(f.drivers[0]!.disposed).toBe(true);
});

it("waits for the previous person's cleanup when begin answers actor_busy, then runs the turn with the same dispatch", async () => {
  const f = await setup();
  let busy = 2;
  f.relay.beginReply = () => {
    if (busy-- > 0) throw Object.assign(new Error("busy"), { status: 409, contextCode: "actor_busy" });
    return undefined;
  };
  f.relay.deliver(delivery(ALEX));
  // Two actor_busy refusals sleep for 1.5s by design.
  await expect.poll(() => f.drivers[0]?.prompts.length ?? 0, { timeout: 6000, interval: 5 }).toBe(1);
  const begins = f.relay.calls.filter(call => call.op === "begin").map(call => call.body);
  expect(begins).toHaveLength(3);
  expect(new Set(begins.map(body => body.dispatchId)).size).toBe(1);
  expect(f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(false);
  f.drivers[0]!.complete();
}, 12_000);

it("renews an open desktop connection's client context while it stays open, and releases it on close", async () => {
  const f = await setup();
  const handle = randomUUID();
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: handle });
  const renewed = () => f.relay.calls.filter(call => call.op === "execution-leases/renew").map(call => call.body.contextIds as string[]);
  await until(() => renewed().filter(ids => ids.includes(handle)).length).toBeGreaterThan(2);
  await f.relay.receive({ t: "close", clientId: CLIENT_A });
  const after = renewed().length;
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(renewed().slice(after + 1).some(ids => ids.includes(handle))).toBe(false);
});

it("names the running turn's person on its turn_state, and nobody on a legacy turn", async () => {
  const states = (relay: ActingRelay) => relay.bridge("AGENT_SESSION_UPDATE").flatMap(({ frame }) => frame.type === "AGENT_SESSION_UPDATE" &&
    frame.notification.update.sessionUpdate === "turn_state" ? [frame.notification.update as { state: string; actingUserId?: string }] : []);
  const f = await setup();
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  await until(() => states(f.relay).find(update => update.state === "running")?.actingUserId).toBe(ALEX);
  f.drivers[0]!.complete();
  await until(() => states(f.relay).some(update => update.state === "completed")).toBe(true);
  expect(states(f.relay).find(update => update.state === "completed")).not.toHaveProperty("actingUserId");
  const legacy = await setup({ activated: false });
  await legacy.relay.receive({ t: "open", clientId: CLIENT_A });
  legacy.relay.deliver(delivery(ALEX));
  await until(() => legacy.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(states(legacy.relay).every(update => !("actingUserId" in update))).toBe(true);
  legacy.drivers[0]!.complete();
});

it("writes one journal line with the boot-clean outcome and its classes, never a path", async () => {
  const lines: string[] = [];
  const f = await setup({ survivors: 2, log: line => lines.push(line) });
  await until(() => lines.find(line => line.startsWith("boot-clean "))).toBe("boot-clean processes=2 legacy=none refusals=none");
  void f;
});

it("removes the Creator's legacy Git identity before attesting a clean boot, and says what it did", async () => {
  const cleanBodies = (relay: ActingRelay) => relay.calls.filter(call => call.op === "execution-leases/boot-clean").map(call => call.body);
  const fresh = await setup();
  await until(() => cleanBodies(fresh.relay).length).toBe(1);
  expect(cleanBodies(fresh.relay)[0]).toMatchObject({ processes: 0, legacyMaterial: "none" });
  const legacy = await setup({ beforeStart: async home => {
    await mkdir(join(home, ".config", "zeros"), { recursive: true });
    await writeFile(join(home, ".config", "zeros", "git-identity"), '[user]\n\tuseConfigOnly = true\n\tname = "Creator Person"\n\temail = "1+creator@users.noreply.github.com"\n');
  } });
  await until(() => cleanBodies(legacy.relay).length).toBe(1);
  // The activated config's empty identity may land first; either way the Creator's is gone and nothing is refused.
  expect(["none", "removed"]).toContain(cleanBodies(legacy.relay)[0]!.legacyMaterial);
  expect(cleanBodies(legacy.relay)[0]).toMatchObject({ processes: 0 });
  expect(await readFile(join(legacy.home, ".config", "zeros", "git-identity"), "utf8")).not.toContain("Creator");
});

it("never seeds a global environment into an activated workspace's shared checkout", async () => {
  const f = await setup({ environment: { versionId: randomUUID(), repositoryId: "42", variables: {}, files: [{ path: ".env.local", content: "VALUE=synthetic-creator\n" }] } });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  await expect(stat(join(f.root, ".env.local"))).rejects.toMatchObject({ code: "ENOENT" });
  f.drivers[0]!.complete();
});

it("names why a boot without a real sweep is unproven, so its attestation stays valid", async () => {
  const lines: string[] = [];
  const f = await setup({ noSweep: true, log: line => lines.push(line) });
  await until(() => f.relay.calls.find(call => call.op === "execution-leases/boot-clean")?.body).toMatchObject({ processes: 1, legacyMaterial: "refused", refusals: ["proc_unreadable"] });
  expect(lines).toContain("boot-clean processes=1 legacy=refused refusals=proc_unreadable");
});

it.skipIf(process.platform !== "linux")("leases a bridge client's terminal and mutation under the control plane's own client id, while replies keep the carrier's local id", async () => {
  const f = await setup();
  // The inbound bridge routes by a per-carrier local id and keeps the control plane's id as the lease authority.
  const authority = randomUUID();
  f.relay.clientUsers.set(authority, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, authorityClientId: authority, userId: ALEX, contextId: randomUUID() });
  const write = browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "notes.txt", content: "hello" } });
  await f.relay.request(CLIENT_A, write);
  await until(() => !!f.relay.response(write.id)).toBe(true);
  expect(f.relay.response(write.id)!.type).toBe("WORKSPACE_RESPONSE");
  expect(f.relay.calls.find(call => call.op === "client-lease")!.body).toEqual({ clientId: authority, requestId: write.id, operation: "file.write" });
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "alex-shell", cols: 120, rows: 10 }));
  await until(() => f.relay.bridge("PTY_CREATED").filter(entry => entry.clientId === CLIENT_A).length).toBe(1);
  expect(f.relay.calls.find(call => call.op === "terminal-lease")!.body).toMatchObject({ clientId: authority, terminalId: "alex-shell" });
});

it.skipIf(process.platform !== "linux")("says why an activated terminal could not start (closed class, one journal line) and retires its lease at once", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  // The person's env files cannot be written (one names the other's parent): the lease is retired, not left to lapse.
  f.relay.terminalEnvironment = { versionId: randomUUID(), repositoryId: "1", variables: {},
    files: [{ path: "app/.env", content: "DATABASE_URL=x\n" }, { path: "app/.env/.env", content: "OTHER=y\n" }] };
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "unwritable", cols: 80, rows: 10 }));
  await until(() => lines.filter(line => line.startsWith("terminal spawn failed class=personal_env_failed")).length).toBe(1);
  const leases = f.relay.calls.filter(call => call.op === "terminal-lease").length;
  await until(() => f.relay.calls.filter(call => /^execution-leases\/.+\/retired$/.test(call.op)).length).toBe(leases);
  await expect(stat(join(f.home, ".zeros", "contexts", f.relay.calls.filter(call => /^execution-leases\/.+\/retired$/.test(call.op)).at(-1)!.op.split("/")[1]!)))
    .rejects.toMatchObject({ code: "ENOENT" });
});

it("names the refusing step of an activated client operation and turn: a closed class on the refusal and one journal line, never a value", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  // No person on the connection: the mutation is refused as no_person.
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  const anonymous = browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "a.txt", content: "secret-content" } });
  await f.relay.request(CLIENT_B, anonymous);
  await until(() => f.relay.response(anonymous.id)).toMatchObject({ type: "WORKSPACE_ERROR", failure: "no_person" });
  expect(lines).toContain("workspace-request op=file.write failed class=no_person code=CLOUD_V2_UNSUPPORTED");
  // The control plane refuses the person's client lease.
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  const write = browserFrame("WORKSPACE_REQUEST", { op: "file.write", params: { path: "b.txt", content: "secret-content" } });
  await f.relay.request(CLIENT_A, write);
  await until(() => f.relay.response(write.id)).toMatchObject({ type: "WORKSPACE_ERROR", failure: "lease_refused" });
  expect(lines.some(line => line.startsWith("workspace-request op=file.write failed class=lease_refused"))).toBe(true);
  // A turn whose lease is refused.
  f.relay.leaseReply = () => { throw Object.assign(new Error("refused"), { status: 409, contextCode: "actor_changed" }); };
  f.relay.deliver(delivery(ALEX));
  await until(() => lines.find(line => line.startsWith("turn failed"))).toMatch(/^turn failed class=lease_refused code=actor_changed agent=\w+ kind=protocol-error reason=own_error( native_code=actor_changed)?( status=409)? answer=before$/);
  expect(lines.join("\n")).not.toMatch(/secret|\/tmp|[0-9a-f]{8}-[0-9a-f]{4}/);
});

it("names our own fault as ours when an agent can't even be started: the step, its kind and the system's code, never the path", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  vi.spyOn(FakeDriver.prototype, "open").mockRejectedValueOnce(Object.assign(new TypeError("spawn /private/fixture/claude ENOENT"), { code: "ENOENT" }));
  f.relay.deliver(delivery(ALEX));
  await until(() => lines.find(line => line.startsWith("turn failed"))).toBe("turn failed class=driver_failed code=ENOENT agent=claude kind=protocol-error reason=own_typeerror native_code=ENOENT answer=before");
  expect(lines.join("\n")).not.toContain("/private/fixture");
});

it("records where a native turn failed: closed classes on its failure notice and its journal line, never provider text", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length).toBe(1);
  // The worker's code (the failure kind a driver reports) and the native one stay separate fields.
  f.drivers[0]!.fail(withTurnFailure(Object.assign(new Error("secret provider detail"), { code: "protocol-error" }),
    { reason: "run_error_event", name: "ConnectError", code: "resource_exhausted" }));
  await until(() => f.relay.calls.find(call => call.op === "outcome")?.body.state).toBe("failed");
  const line = lines.find(entry => entry.startsWith("turn failed"))!;
  expect(line).toBe(`turn failed class=prompt_failed code=protocol-error agent=${line.match(/agent=(\w+)/)![1]} kind=protocol-error reason=run_error_event name=ConnectError native_code=resource_exhausted answer=before`);
  expect(line.split(" ").filter(field => field.startsWith("code="))).toHaveLength(1);
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.directory, "sessions"), WORKSPACE_KEY);
  const notice = store.snapshot("chat")!.messages.filter(message => message.kind === "error_notice").at(-1);
  expect(notice).toMatchObject({ turnFailure: { kind: "protocol-error" },
    failureReason: "reason=run_error_event name=ConnectError native_code=resource_exhausted" });
  expect(JSON.stringify(notice)).not.toContain("secret");
  await store.flush();
});

it.skipIf(process.platform !== "linux")("Alpha w/2: a person's .env file with names a process cannot take still opens their terminal and runs their turn; only exportable names become variables", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  // The control plane validates env-file paths and sizes, never the names inside them.
  const environment = { versionId: randomUUID(), repositoryId: "1", variables: {},
    files: [{ path: ".env.local", content: "ZEROS_PROOF=one\nNODE_ENV=development\nlower.case=two\nA-B=three\nPATH=/tmp/evil\nAPP_SETTING=kept\n" }] };
  f.relay.terminalEnvironment = environment;
  await f.relay.request(CLIENT_A, browserFrame("PTY_CREATE", { sessionId: "env-shell", cols: 200, rows: 10 }));
  await until(() => f.relay.bridge("PTY_CREATED").filter(entry => entry.clientId === CLIENT_A).length).toBe(1);
  await f.relay.request(CLIENT_A, browserFrame("PTY_WRITE", { sessionId: "env-shell", data: "echo \"app=$APP_SETTING zp=${ZEROS_PROOF:-unset} ne=${NODE_ENV:-unset} file=$(cat \"$ZEROS_PERSONAL_ENV_DIR/.env.local\" | wc -l) path=${PATH%%:*}\"\r" }));
  const output = () => f.relay.bridge("PTY_DATA").filter(entry => entry.clientId === CLIENT_A).map(({ frame }) => (frame as { data: string }).data).join("");
  await until(output).toMatch(/app=kept zp=unset ne=unset file=6 path=(?!\/tmp\/evil)/);
  // The same lease shape for a turn: the driver starts with the exportable name only.
  f.relay.leaseReply = (body: any) => ({ contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + 30_000,
    agents: { claude: { apiKey: "alex-personal-key-0000" } }, gitIdentity: { name: "Alex", email: "1+alex@users.noreply.github.com" }, environment });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  expect(f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(false);
  // The turn is told how many entries stayed out and why (counts by class, never a name or value); the journal says the same.
  const notice = JSON.stringify(f.drivers[0]!.prompts[0]);
  expect(notice).toContain("5 entries were not exported as variables (reserved name: 3, invalid name: 2); they stay in the files.");
  expect(notice).not.toMatch(/ZEROS_PROOF|NODE_ENV|lower\.case|evil/);
  expect(lines.filter(line => line === "personal-env unexported reserved=3 invalid=2 limit=0")).toHaveLength(2);
  f.drivers[0]!.complete();
});

it("names why an activated start failed in one journal line: a refused bootstrap lease with its closed code, never an id", async () => {
  const lines: string[] = [];
  const BOOT = "77777777-7777-4777-8777-777777777777";
  await setup({ bootstrap: BOOT, log: line => lines.push(line),
    bootstrapError: Object.assign(new Error("refused"), { status: 409, contextCode: "actor_changed" }) });
  await until(() => lines.find(line => line.startsWith("startup failed"))).toBe("startup failed class=bootstrap_lease_refused code=actor_changed");
  expect(lines.join("\n")).not.toContain(BOOT);
});

it("names an unproven clean start as its own startup class, before any bootstrap lease", async () => {
  const lines: string[] = [];
  await setup({ survivors: 1, bootstrap: "77777777-7777-4777-8777-777777777777", log: line => lines.push(line) });
  await until(() => lines.find(line => line.startsWith("startup failed"))).toMatch(/^startup failed class=boot_clean_(unproven|refused)( code=[a-z_]+)?$/);
});

it("writes one boot-clean sweep line with closed counts only", async () => {
  const lines: string[] = [];
  const directory = await mkdtemp(join(tmpdir(), "zeros-sweep-")); directories.push(directory);
  const relay = new ActingRelay();
  const worker = new CloudWorker({ directory, homeDirectory: directory, transport: relay, workspaceId: WORKSPACE_ID, githubFetch: async () => new Response(null, { status: 200 }),
    prepareCheckout: async () => ({ createdBranch: false }), sharedMemory: join(directory, "shm"), log: line => lines.push(line),
    bootClean: async (_note, summary) => { summary?.({ targets: 3, zombies: 2, zombieLeadersWithThreads: 1, unreadable: 0, survivors: { worker_cgroup: 0, user_session: 1, provider_agent: 0, other: 0 }, comms: { "dbus-daemon": 1 } }); return 1; },
    drivers: { claude: () => new FakeDriver() } });
  workers.push(worker); worker.start();
  await relay.receive({ ...config, workspace: { ...config.workspace, checkoutPath: join(directory) }, promptOutbox: 1, agents: {}, actingUser: 1, gitIdentity: null }).catch(() => {});
  await until(() => lines.find(line => line.startsWith("boot-clean sweep"))).toBe("boot-clean sweep targets=3 zombies=2 zombie_leaders_with_threads=1 unreadable=0 worker_cgroup=0 user_session=1 provider_agent=0 other=0 comms=dbus-daemon:1");
});

it("names why a person's push failed: a closed Git detail in the journal and on the refusal, never stderr", async () => {
  const lines: string[] = [];
  const f = await setup({ log: line => lines.push(line) });
  const remote = join(f.root, "..", "remote.git"), other = join(f.root, "..", "other");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.test", ...args], { cwd, stdio: "ignore" });
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote]);
  execFileSync("git", ["clone", "-q", remote, other], { stdio: "ignore" });
  git(other, "commit", "-q", "--allow-empty", "-m", "theirs"); git(other, "push", "-q", "origin", "HEAD:main");
  execFileSync("git", ["init", "-q", "-b", "main", f.root]); git(f.root, "remote", "add", "origin", remote);
  git(f.root, "commit", "-q", "--allow-empty", "-m", "mine");
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  const push = browserFrame("WORKSPACE_REQUEST", { op: "git.push", params: { remote: "origin" } });
  await f.relay.request(CLIENT_A, push);
  await until(() => f.relay.response(push.id)).toMatchObject({ type: "WORKSPACE_ERROR", code: "GIT_COMMAND_FAILED", detail: "remote_rejected" });
  expect(lines).toContain("workspace-request op=git.push failed class=operation_failed code=GIT_COMMAND_FAILED detail=remote_rejected");
});

it.each(["recovered task ends", "retries exhaust"])("retires an acting user's Codex context after a failed first inventory once %s", async end => {
  const driver = new CodexDriver({ command: process.execPath, environment: {}, args: [
    fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url)),
  ] });
  const f = await setup({ codex: () => driver });
  f.relay.leaseReply = body => ({
    contextId: body.contextId, userId: ALEX, generation: body.generation, expiresAt: Date.now() + f.relay.leaseLifetime,
    agents: { codex: config.agents.codex }, gitIdentity: null,
  });
  const opening = delivery(ALEX);
  const fixture = end === "retries exhaust" ? "fixture-failing-terminal" : "fixture-retry-terminal";
  f.relay.deliver({ ...opening, payload: { ...opening.payload, agentId: "codex",
    model: undefined, effort: undefined, prompt: [{ type: "text", text: fixture }] } });
  const idle = () => f.relay.frames.filter(frame => frame.t === "idle").at(-1)?.idle;
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const retired = () => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`);
  await until(idle).toBe(true);
  expect(driver.backgroundWork).toBe(false);
  expect(driver.closed).toBe(false);
  expect(retired()).toBe(false);
  expect(f.worker.runtimeCensus.agents).toBe(true);
  if (end === "recovered task ends") {
    await expect.poll(() => driver.backgroundWork, { timeout: 8_000 }).toBe(true);
    await until(idle).toBe(false);
    expect(retired()).toBe(false);
    await writeFile(join(f.root, "fixture-retired"), "");
  }
  await expect.poll(retired, { timeout: 13_000 }).toBe(true);
  expect(driver.closed).toBe(true);
  await until(idle).toBe(true);
}, 25_000);

it.each(["different person", "different binding", "different model", "different effort", "different mode", "steer that needs a new driver"])(
  "retires the context before dispatching non-reusable work (%s)", async change => {
  const f = await setup({ interactions: true });
  const opening = delivery(ALEX);
  const sender = change === "different person" ? SAM : ALEX;
  const followUp = delivery(sender, "chat", "2");
  followUp.payload.prompt = [{ type: "text", text: "Run the follow-up once" }];
  if (change === "different model") followUp.payload.model = "claude-sonnet-4-6";
  if (change === "different effort") followUp.payload.effort = "high";
  if (change === "different mode") followUp.payload.permissionMode = "plan";
  if (change === "steer that needs a new driver") followUp.payload.mode = "steer";
  const called = (op: string, messageId: string) =>
    f.relay.calls.some(call => call.op === op && call.body.userMessageId === messageId);
  f.relay.deliver(opening);
  await until(() => f.drivers[0]?.prompts.length).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  f.drivers[0]!.emit({ sessionUpdate: "background_tasks_update", tasks: [
    { taskId: "server", taskType: "local_bash", name: "Dev server", command: "npm run dev", startedAt: 1, updatedAt: 1 },
  ], waiting: true, activity: { state: "idle", startedAt: 1 } });
  f.drivers[0]!.complete();
  await until(() => called("outcome", opening.payload.userMessageId)).toBe(true);
  if (change === "steer that needs a new driver") Object.assign(f.drivers[0]!, { promptRequiresRestart: true });
  f.relay.beginReply = (_, reuse) => {
    if (reuse) throw Object.assign(new Error("busy"), { status: 409, contextCode: "actor_busy" });
  };

  f.relay.deliver(followUp);
  await until(() => called("ack", followUp.payload.userMessageId) && !!f.relay.waiting).toBe(true);
  if (change === "different binding") {
    await until(() => called("begin", followUp.payload.userMessageId)).toBe(true);
    expect(f.drivers[0]!.disposed).toBe(false);
    f.relay.renewalRefusals.add(contextId);
  }
  await until(() => f.drivers[1]?.prompts.length).toBe(1);
  expect(f.drivers[0]!.disposed).toBe(true);
  expect(f.drivers[1]!.opened).toMatchObject({ apiKey: sender === SAM ? "sam-personal-key-0000" : "alex-personal-key-0000" });
  const begins = f.relay.calls.filter(call => call.op === "begin" && call.body.userMessageId === followUp.payload.userMessageId);
  expect(new Set(begins.map(call => call.body.dispatchId)).size).toBe(1);
  const retired = f.relay.calls.findIndex(call => call.op === `execution-leases/${contextId}/retired`);
  expect(retired).toBeGreaterThan(-1);
  expect(f.relay.calls.indexOf(begins.at(-1)!)).toBeGreaterThan(retired);
  expect(f.drivers[0]!.prompts).toEqual([opening.payload.prompt]);
  expect(f.drivers[1]!.prompts).toEqual([followUp.payload.prompt]);
  f.drivers[1]!.complete();
  await until(() => f.relay.calls.filter(call => call.op === "outcome" &&
    call.body.userMessageId === followUp.payload.userMessageId && call.body.state === "completed").length).toBe(1);
});

it("reports the new login revision on a shared Claude follow-up with the same background lease", async () => {
  const f = await setup();
  const configure = (loginRevision: string) => f.relay.receive({ ...config, loginRevision,
    workspace: { ...config.workspace, checkoutPath: f.root }, promptOutbox: 1, actingUser: 1, gitIdentity: null,
    agents: {}, agentLogins: loginRevision === "4" ? { claude: true } : { claude: true, codex: true } });
  const reportPlanUsage = vi.fn();
  Object.assign(f.relay, { reportPlanUsage });
  f.relay.leaseReply = body => ({ contextId: body.contextId, userId: ALEX, generation: body.generation,
    expiresAt: Date.now() + 30_000, agents: { claude: { oauthToken: "offline-placeholder" } }, gitIdentity: null });
  await configure("4");
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length).toBe(1);
  const driver = f.drivers[0]!, contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const observe = () => driver.opened!.onPlanUsage!({ provider: "claude", plan: null, observedAt: Date.now(),
    windows: [{ id: "five-hour", usedPercent: 90, resetsAt: null }] });
  observe();
  Object.assign(driver, { backgroundWork: true });
  driver.complete();
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  await configure("5");
  f.relay.beginReply = (request, reuseContextId) => {
    expect(reuseContextId).toBe(contextId);
    return { dispatch: true, state: "dispatching", actingUser: { userId: ALEX, generation: "1", userMessageId: request.userMessageId },
      contextId, parentContextId: contextId, mode: "follow-up" };
  };
  f.relay.deliver(delivery(ALEX, "chat", "2"));
  await until(() => driver.prompts.length).toBe(2);
  observe();
  expect(f.relay.calls.filter(call => call.op === "turn-lease")).toHaveLength(1);
  expect(reportPlanUsage.mock.calls.map(([reading]) => reading)).toMatchObject([
    { contextId, loginRevision: "4" }, { contextId, loginRevision: "5" },
  ]);
  Object.assign(driver, { backgroundWork: false });
  driver.complete();
  await until(() => driver.disposed).toBe(true);
  observe();
  expect(reportPlanUsage).toHaveBeenCalledTimes(2);
});

it.each([
  { drainsDuringBegin: false }, { drainsDuringBegin: true }, { mode: "steer" as const, drainsDuringBegin: false },
  { outcome: "failed", drainsDuringBegin: false }, { outcome: "cancelled", drainsDuringBegin: false },
  { whileRunning: "other sender", drainsDuringBegin: false }, { whileRunning: "idle cap", drainsDuringBegin: false },
])("runs a same-person follow-up on the existing lease ($mode, drain: $drainsDuringBegin, outcome: $outcome, during turn: $whileRunning)", async ({ drainsDuringBegin, mode, outcome, whileRunning }) => {
  const f = await setup();
  if (whileRunning === "idle cap") f.relay.leaseLifetime += WORKSPACE_IDLE_KEEP_AWAKE_MS;
  const opening = delivery(ALEX);
  const followUp = delivery(ALEX, "chat", "2");
  const waiting = whileRunning === "other sender" ? delivery(SAM, "chat", "3") : undefined;
  followUp.payload.mode = mode;
  f.relay.deliver(opening);
  await until(() => f.drivers[0]?.prompts.length).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  const retired = () => f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`);
  const drain = () => f.drivers[0]!.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
  f.drivers[0]!.emit({ sessionUpdate: "background_tasks_update", tasks: [
    { taskId: "server", taskType: "local_bash", name: "Dev server", command: "npm run dev", startedAt: 1, updatedAt: 1 },
  ], waiting: true, activity: { state: "idle", startedAt: 1 } });
  f.drivers[0]!.complete();
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.userMessageId === opening.payload.userMessageId)).toBe(true);
  f.relay.beginReply = (request, reuseContextId) => {
    if (waiting && request.userMessageId === waiting.payload.userMessageId) {
      if (reuseContextId) throw Object.assign(new Error("busy"), { status: 409, contextCode: "actor_busy" });
      return undefined;
    }
    expect(request.userMessageId).toBe(followUp.payload.userMessageId);
    expect(reuseContextId).toBe(contextId);
    const assigned = { dispatch: true, state: "dispatching", actingUser: { userId: ALEX, generation: "1", userMessageId: request.userMessageId },
      contextId, parentContextId: contextId, mode: "follow-up" };
    if (!drainsDuringBegin) return assigned;
    return (async () => {
      drain();
      await new Promise(resolve => setImmediate(resolve));
      expect(retired()).toBe(false);
      return assigned;
    })();
  };
  f.relay.deliver(followUp);
  await until(() => f.drivers[0]?.prompts.length).toBe(2);
  expect(f.drivers).toHaveLength(1);
  expect(f.drivers[0]!.disposed).toBe(false);
  expect(retired()).toBe(false);
  expect(f.relay.calls.filter(call => call.op === "turn-lease")).toHaveLength(1);
  if (waiting) {
    f.relay.deliver(waiting);
    await until(() => f.relay.calls.some(call => call.op === "ack" && call.body.userMessageId === waiting.payload.userMessageId)).toBe(true);
  }
  const wallClock = Date.now.bind(Date);
  const clock = whileRunning === "idle cap" ? vi.spyOn(Date, "now").mockImplementation(() => wallClock() + WORKSPACE_IDLE_KEEP_AWAKE_MS) : undefined;
  try {
    if (whileRunning) {
      const renewals = () => f.relay.calls.filter(call => call.op === "execution-leases/renew").length;
      const before = renewals();
      await until(() => renewals() > before || f.drivers[0]!.interrupts > 0).toBe(true);
      expect(f.drivers[0]!.interrupts).toBe(0);
      expect(f.drivers).toHaveLength(1);
    }
    if (outcome === "failed") f.drivers[0]!.fail();
    else f.drivers[0]!.complete({ stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" });
    await until(() => f.relay.calls.find(call => call.op === "outcome" && call.body.userMessageId === followUp.payload.userMessageId)?.body.state)
      .toBe(outcome ?? "completed");
  } finally { clock?.mockRestore(); }
  if (waiting) {
    await until(() => f.drivers[1]?.prompts.length).toBe(1);
    expect(retired()).toBe(true);
    expect(f.drivers[1]!.opened?.apiKey).toBe("sam-personal-key-0000");
    f.drivers[1]!.complete();
    return;
  }
  if (!drainsDuringBegin) expect(retired()).toBe(false);
  if (!drainsDuringBegin) drain();
  await until(retired).toBe(true);
});

it("ends a revoked person's background work too, and retires their context as revoked", async () => {
  const f = await setup();
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const contextId = f.relay.calls.find(call => call.op === "turn-lease")!.body.contextId;
  f.drivers[0]!.emit({ sessionUpdate: "background_tasks_update", tasks: [{ id: "bg-1", description: "watching", status: "running" }] as never, waiting: false,
    activity: { state: "running", startedAt: Date.now() } });
  f.drivers[0]!.emit({ sessionUpdate: "workflow_progress_update", workflows: [
    { taskId: "workflow", name: "Verify", status: "running", startedAt: 1, updatedAt: 1, phases: [] },
  ] });
  const { agents } = f.worker as unknown as { agents: { chats: Map<string, unknown> } };
  const route = agents.chats.get("chat");
  expect(route).toMatchObject({ workflowRunning: true, background: expect.any(Object) });
  f.drivers[0]!.complete();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(f.relay.calls.some(call => call.op === `execution-leases/${contextId}/retired`)).toBe(false);
  await f.relay.receive({ t: "revoke-context", contextId, reason: "access_revoked" });
  await until(() => f.relay.calls.find(call => call.op === `execution-leases/${contextId}/retired`)?.body.reason).toBe("revoked");
  expect(f.drivers[0]!.disposed).toBe(true);
  expect(route).toMatchObject({ workflowRunning: undefined, background: undefined });
});

it("cancels, never fails, a removed person's turn or steer when begin answers member_access_revoked", async () => {
  const f = await setup();
  const revoked = () => { throw Object.assign(new Error("revoked"), { status: 403, contextCode: "member_access_revoked" }); };
  const item = delivery(SAM);
  f.relay.beginReply = body => body.userMessageId === item.receipt.userMessageId ? revoked() : undefined;
  f.relay.deliver(item);
  await until(() => f.relay.calls.find(call => call.op === "outcome" && call.body.userMessageId === item.receipt.userMessageId)?.body.state).toBe("cancelled");
  expect(f.drivers.every(driver => !driver.opened)).toBe(true);
  const first = delivery(ALEX); f.relay.deliver(first);
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  const second = steer(SAM);
  f.relay.beginReply = body => body.userMessageId === second.receipt.userMessageId ? revoked() : undefined;
  f.relay.deliver(second);
  await until(() => f.relay.calls.find(call => call.op === "outcome" && call.body.userMessageId === second.receipt.userMessageId)?.body.state).toBe("cancelled");
  expect(f.drivers[0]!.steers).toHaveLength(0);
  f.drivers[0]!.complete();
});

it("drops a client whose own handle is revoked: no more requests, its terminals detached; other clients unaffected", async () => {
  const f = await setup();
  f.relay.clientUsers.set(CLIENT_A, ALEX).set(CLIENT_B, SAM);
  const handle = randomUUID();
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: handle });
  await f.relay.receive({ t: "open", clientId: CLIENT_B, userId: SAM, contextId: randomUUID() });
  await f.relay.receive({ t: "revoke-context", contextId: handle, reason: "access_revoked" });
  const ignored = browserFrame("WORKSPACE_REQUEST", { op: "file.read", params: { path: "missing.txt" } });
  await f.relay.request(CLIENT_A, ignored);
  const answered = browserFrame("WORKSPACE_REQUEST", { op: "file.read", params: { path: "missing.txt" } });
  await f.relay.request(CLIENT_B, answered);
  await until(() => !!f.relay.response(answered.id)).toBe(true);
  expect(f.relay.response(ignored.id)).toBeUndefined();
});

it("authors each review comment in an activated workspace as the person who made it, and refuses a connection without a person", async () => {
  const f = await setup();
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await f.relay.receive({ t: "open", clientId: CLIENT_A, userId: ALEX, contextId: randomUUID() });
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  await writeFile(join(f.root, "example.ts"), "source\n");
  const anchor = { path: "example.ts", side: "new", startLine: 1, endLine: 1, revision: "base" };
  const create = browserFrame("WORKSPACE_REQUEST", { op: "codeReview.create", params: { workspaceId: WORKSPACE_ID, anchor, body: "from alex" } });
  await f.relay.request(CLIENT_A, create);
  await until(() => !!f.relay.response(create.id)).toBe(true);
  expect(f.relay.response(create.id)!.type).toBe("WORKSPACE_RESPONSE");
  expect(JSON.stringify(f.relay.response(create.id))).toContain(`human:${ALEX}`);
  expect(f.relay.calls.find(call => call.op === "client-lease")?.body).toMatchObject({ clientId: CLIENT_A, operation: "codeReview.create" });
  const anonymous = browserFrame("WORKSPACE_REQUEST", { op: "codeReview.create", params: { workspaceId: WORKSPACE_ID, anchor, body: "no person" } });
  await f.relay.request(CLIENT_B, anonymous);
  await until(() => !!f.relay.response(anonymous.id)).toBe(true);
  expect(f.relay.response(anonymous.id)!.type).toBe("WORKSPACE_ERROR");
});

it("lets only the author delete a comment in an activated workspace", async () => {
  const f = await setup();
  for (const [clientId, userId] of [[CLIENT_A, ALEX], [CLIENT_B, SAM]] as const) {
    f.relay.clientUsers.set(clientId, userId);
    await f.relay.receive({ t: "open", clientId, userId, contextId: randomUUID() });
  }
  await writeFile(join(f.root, "example.ts"), "source\n");
  const call = async (clientId: string, op: string, params: Record<string, unknown> = {}) => {
    const request = browserFrame("WORKSPACE_REQUEST", { op, params: { workspaceId: WORKSPACE_ID, ...params } });
    await f.relay.request(clientId, request);
    await until(() => !!f.relay.response(request.id)).toBe(true);
    return f.relay.response(request.id);
  };
  const created = await call(CLIENT_A, "codeReview.create", {
    anchor: { path: "example.ts", side: "new", startLine: 1, endLine: 1, revision: "base" }, body: "from alex",
  });
  expect(created?.type).toBe("WORKSPACE_RESPONSE");
  if (created?.type !== "WORKSPACE_RESPONSE") throw new Error("Fixture comment was not created.");
  const thread = created.result as CodeReviewThread;
  const params = { threadId: thread.id, commentId: thread.comments[0]!.id };
  expect(await call(CLIENT_B, "codeReview.list")).toMatchObject({
    result: { viewerActorId: `human:${SAM}`, threads: [thread] },
  });
  expect(await call(CLIENT_B, "codeReview.deleteComment", params)).toMatchObject({ code: "CODE_REVIEW_AUTHORITY_REJECTED" });
  expect(await call(CLIENT_A, "codeReview.deleteComment", params)).toMatchObject({ result: { ...params, thread: null } });
  expect(await call(CLIENT_B, "codeReview.list")).toMatchObject({ result: { threads: [] } });
  // The checkout watcher's own change for example.ts may arrive after the deletion: read the latest review change.
  const deletion = f.relay.bridge("DB_CHANGED").map(({ frame }) => frame)
    .filter(frame => frame.type === "DB_CHANGED" && frame.kinds?.includes("codeReview")).at(-1);
  expect(deletion?.type === "DB_CHANGED" && deletion.reviewDeletion).toEqual({
    threadId: params.threadId, commentId: params.commentId,
  });
});

it("refuses to start a fresh activated checkout without a bootstrap context: nothing is cloned or set up as nobody", async () => {
  const lines: string[] = [];
  let cloned = false, setupRan = false;
  const f = await setup({ freshCheckout: true, log: line => lines.push(line), checkout: () => { cloned = true; }, setupRunner: async () => { setupRan = true; return 0; } });
  await until(() => lines.find(line => line.startsWith("startup failed"))).toBe("startup failed class=bootstrap_required code=WORKSPACE_UNAVAILABLE");
  expect([cloned, setupRan]).toEqual([false, false]);
  expect(f.relay.calls.some(call => call.op === "bootstrap-lease")).toBe(false);
});

it("Creator pays: a turn refused for the Creator's login, or for a workspace with no Creator, says so in its cloud failure", async () => {
  for (const [refusal, cloud] of [
    [{ contextCode: "agent_login_required", agent: "claude", loginRequiredFrom: "creator" }, { source: "provider", provider: "claude", reason: "auth-required", loginRequiredFrom: "creator" }],
    [{ contextCode: "workspace_creator_required" }, { source: "provider", provider: "claude", reason: "creator-required" }],
  ] as const) {
    const f = await setup();
    f.relay.leaseReply = () => { throw Object.assign(new Error("refused"), { status: 409, ...refusal }); };
    f.relay.deliver(delivery(ALEX));
    await until(() => f.relay.calls.find(call => call.op === "outcome")?.body.state).toBe("failed");
    await f.worker.dispose();
    const store = await SessionStore.open(join(f.directory, "sessions"), WORKSPACE_KEY);
    expect(store.snapshot("chat")!.messages.filter(message => message.kind === "error_notice").at(-1)).toMatchObject({ cloud });
    await store.flush();
    expect(f.drivers.every(driver => !driver.opened)).toBe(true);
  }
});

it("§14.5: a turn lease answered 503 agent_credentials_unavailable is retried quietly before it fails", async () => {
  const saved = [...turnLeaseRetry.delaysMs]; turnLeaseRetry.delaysMs = [1, 1, 1, 1];
  try {
    const f = await setup();
    let refusals = 2;
    const unavailable = () => Object.assign(new Error("unavailable"), { status: 503, contextCode: "agent_credentials_unavailable" });
    f.relay.leaseReply = () => { if (--refusals === 0) f.relay.leaseReply = undefined; throw unavailable(); };
    f.relay.deliver(delivery(ALEX));
    await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
    expect(f.relay.calls.filter(call => call.op === "turn-lease")).toHaveLength(3);
    expect(f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(false);
    f.drivers[0]!.complete();
    const g = await setup();
    g.relay.leaseReply = () => { throw unavailable(); };
    g.relay.deliver(delivery(ALEX));
    await until(() => g.relay.calls.find(call => call.op === "outcome")?.body.state).toBe("failed");
    expect(g.relay.calls.filter(call => call.op === "turn-lease")).toHaveLength(5);
    expect(g.drivers.every(driver => !driver.opened)).toBe(true);
  } finally { turnLeaseRetry.delaysMs = saved; }
});

it("Creator pays: a leased turn runs on its lease's login even when the presentation map says the Creator has none", async () => {
  const f = await setup({ agentLogins: {} });
  f.relay.deliver(delivery(ALEX));
  await until(() => f.drivers[0]?.prompts.length ?? 0).toBe(1);
  f.drivers[0]!.complete();
});

it("holds the writer's own lease for a manual setup rerun and interrupts it on revocation", async () => {
  const bootstrap = randomUUID();
  let signal: AbortSignal | undefined, contextId: string | undefined;
  const f = await setup({ bootstrap, setupRunner: async (_program, _args, options) => {
    if (options.env.ZEROS_EXECUTION_CONTEXT === bootstrap) return 0;
    signal = options.signal;
    contextId = options.env.ZEROS_EXECUTION_CONTEXT;
    return new Promise<number>(resolve => options.signal.addEventListener("abort", () => resolve(1)));
  } });
  await until(() => f.relay.calls.some(call => call.op === `execution-leases/${bootstrap}/retired`)).toBe(true);
  const first = JSON.parse(await readFile(join(f.directory, "workspace-setup", `${WORKSPACE_ID}.json`), "utf8"));
  const params = { repository: config.workspace.repository, expectedStartedAt: Date.parse(first.startedAt) };
  const open = async (clientId: string, person = {}) => {
    const frame = { t: "open", clientId, ...person };
    const offered = { ...frame, setupRerun: true };
    await f.relay.receive(CloudV2ControlFrameSchema.safeParse(offered).success ? offered : frame);
  };
  const request = async (id: string) => {
    const frame = browserFrame("WORKSPACE_REQUEST", { op: "workspace.rerunSetup", params });
    await f.relay.request(id, frame);
    return f.relay.response(frame.id);
  };
  await open(CLIENT_B);
  expect(await request(CLIENT_B)).toMatchObject({ type: "WORKSPACE_ERROR" });
  f.relay.clientUsers.set(CLIENT_A, ALEX);
  await open(CLIENT_A, { userId: ALEX, contextId: randomUUID() });
  expect(await request(CLIENT_A)).toMatchObject({ type: "WORKSPACE_RESPONSE" });
  await until(() => contextId).toEqual(expect.any(String));
  expect(f.relay.calls.find(call => call.op === "client-lease")?.body).toMatchObject({ clientId: CLIENT_A, operation: "workspace.rerunSetup" });
  expect(signal?.aborted).toBe(false);
  f.relay.renewalRefusals.add(contextId!);
  await until(() => signal?.aborted).toBe(true);
});
