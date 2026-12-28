import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2Agent } from "@zeros/protocol/cloud-v2-relay";
import { CloudWorker } from "../worker";
import { SessionStore } from "../sessions/session-store";
import { fileURLToPath } from "node:url";
import { ClaudeDriver } from "../drivers/claude/driver";
import { CodexDriver } from "../drivers/codex/driver";
import type { Driver } from "../drivers/driver";
import { harness, result } from "../drivers/claude/__tests__/fake-query";
import { CLIENT_A, FakeDriver, FakeRelay, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(prepare?: (driver: FakeDriver) => void, expiresAt = Date.now() + 60_000, nativeFactory?: () => Driver,
  report: { log?: (line: string) => void; failures?: unknown[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "cloud-failure-reasons-"));
  const root = join(directory, "checkout"), state = join(directory, "state");
  await mkdir(root);
  const relay = Object.assign(new FakeRelay(), report.failures ? { reportTurnFailure: (failure: unknown) => { report.failures!.push(failure); } } : {}), drivers: FakeDriver[] = [];
  const factory = () => { if (nativeFactory) return nativeFactory(); const driver = new FakeDriver(); prepare?.(driver); drivers.push(driver); return driver; };
  const worker = new CloudWorker({ directory: state, transport: relay, prepareCheckout: async () => {}, ...(report.log ? { log: report.log } : {}),
    drivers: { claude: factory, codex: factory, cursor: factory } });
  cleanups.push(async () => { await worker.dispose(); await rm(directory, { recursive: true, force: true }); });
  const configuration = { ...config, workspace: { ...config.workspace, checkoutPath: root }, agents: {
    claude: { apiKey: "fixture-claude-credential" }, cursor: { apiKey: "fixture-cursor-credential" },
    codex: { ...config.agents.codex!, expiresAt },
  } };
  worker.start();
  await relay.receive(configuration);
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const request = async (type: string, fields: Record<string, unknown> = {}) => {
    const frame = browserFrame(type, fields);
    await relay.request(CLIENT_A, frame);
    await worker.flush();
    if (type === "AGENT_PROMPT") await expect.poll(() => relay.response(frame.id), { timeout: 5000 }).toBeDefined();
    const response = relay.response(frame.id);
    if (!response) throw new Error(`No ${type} response`);
    return response;
  };
  const open = (agentId: CloudV2Agent = "cursor", chatId = "chat") => request("AGENT_NEW_SESSION", { agentId, chatId, cwd: WORKSPACE_KEY });
  return { worker, relay, drivers, request, open, state, configuration };
}

const privateDetail = "PRIVATE_DIAGNOSTIC_MUST_NOT_LEAVE_WORKER";
const failures = [
  { native: { code: "invalid_api_key" }, kind: "auth-required", reason: "auth-required" },
  { native: { status: 429 }, kind: "rate-limited", reason: "rate-limited" },
  { native: { code: "thread_not_found" }, kind: "session-expired", reason: "session-expired" },
  { native: { code: "model_not_found" }, kind: "protocol-error", reason: "model-unavailable" },
  { native: { status: 503 }, kind: "transport-closed", reason: "provider-unavailable" },
] as const;

it.each(failures)("preserves $reason through the real worker startup reply", async ({ native, kind, reason }) => {
  const f = await setup(driver => { driver.open = async () => { throw Object.assign(new Error(privateDetail), native); }; });
  const reply = await f.open();
  expect(reply).toMatchObject({ type: "AGENT_ERROR", failure: { kind, stage: "newSession", agentId: "cursor",
    cloud: { source: "provider", provider: "cursor", reason } } });
  if (reply.type !== "AGENT_ERROR") throw new Error("Expected failure");
  expect(reply.failure?.kind).toBe(kind);
  expect(JSON.stringify(reply)).not.toContain(privateDetail);
});

it("keeps a confirmed Retry-After deadline without exporting the provider's headers", async () => {
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(1_800_000_000_000);
  const f = await setup(driver => { driver.open = async () => { throw Object.assign(new Error(privateDetail), {
    status: 429, headers: { "retry-after": "60", "x-private-diagnostic": privateDetail },
  }); }; });
  const reply = await f.open();
  expect(reply).toMatchObject({ type: "AGENT_ERROR", failure: {
    cloud: { source: "provider", reason: "rate-limited", retryAt: Date.now() + 60_000 },
  } });
  expect(JSON.stringify(reply)).not.toContain(privateDetail);
  expect(JSON.stringify(reply)).not.toContain("headers");
});

it("persists the same sanitized prompt failure in its receipt and transcript across a worker restart", async () => {
  const f = await setup(driver => { driver.prompt = async () => { throw Object.assign(new Error(privateDetail), { code: "invalid_api_key" }); }; });
  const opened = await f.open();
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const reply = await f.request("AGENT_PROMPT", { agentId: "cursor", sessionId: opened.session.sessionId,
    userMessageId: "opening-message", prompt: [{ type: "text", text: "A synthetic prompt" }] });
  expect(reply).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "auth-required", stage: "prompt",
    cloud: { source: "provider", provider: "cursor", reason: "auth-required" } } });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const snapshot = store.snapshot("chat")!;
  expect(snapshot.inbox[0]).toMatchObject({ state: "failed", failure: { kind: "auth-required" } });
  expect(snapshot.messages.filter(message => message.kind === "error_notice")).toMatchObject([
    { cloud: { source: "provider", reason: "auth-required" }, turnFailure: { turnId: "opening-message", kind: "auth-required" } },
  ]);
  expect(JSON.stringify(snapshot)).not.toContain(privateDetail);
  await store.flush();
});

it("uses the same Codex credential verdict for registry selection, fresh admission and renewal", async () => {
  const expiresAt = Date.now() + 60_000, f = await setup(undefined, expiresAt);
  const registry = async () => {
    const reply = await f.request("AGENT_LIST_AGENTS");
    if (reply.type !== "AGENT_AGENTS_LIST") throw new Error("Expected registry");
    return reply.agents.find(agent => agent.id === "codex")!;
  };
  expect((await registry()).authenticated).toBe(true);
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(expiresAt);
  const unavailable = await registry();
  expect(unavailable).toMatchObject({ authenticated: false, cloud: { source: "provider", provider: "codex", reason: "credentials-unavailable" } });
  expect(await f.open("codex")).toMatchObject({ type: "AGENT_ERROR", failure: { kind: "cloud-credentials-unavailable",
    cloud: { reason: "credentials-unavailable" } } });
  expect(f.drivers).toHaveLength(0);
  await f.relay.receive({ ...f.configuration, agents: { ...f.configuration.agents,
    codex: { ...f.configuration.agents.codex, expiresAt: Date.now() + 60_000 } } });
  expect((await registry()).authenticated).toBe(true);
  expect(await f.open("codex")).toMatchObject({ type: "AGENT_SESSION_CREATED" });
});

it("refuses new input on an idle existing Codex execution after its proxy grant expires", async () => {
  const expiresAt = Date.now() + 60_000;
  const nativePrompt = vi.fn(async () => ({ stopReason: "end_turn" as const }));
  const f = await setup(driver => { driver.prompt = nativePrompt; }, expiresAt);
  const opened = await f.open("codex");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(expiresAt);
  const reply = await f.request("AGENT_PROMPT", { agentId: "codex", sessionId: opened.session.sessionId,
    userMessageId: "after-expiry", prompt: [{ type: "text", text: "A synthetic follow-up" }] });
  expect(reply).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "cloud-credentials-unavailable" } });
  expect(nativePrompt).not.toHaveBeenCalled();
});

it("reattaches to a running turn after grant expiry while still refusing new native work", async () => {
  const expiresAt = Date.now() + 60_000, f = await setup(undefined, expiresAt);
  const opened = await f.open("codex");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const sessionId = opened.session.sessionId;
  const prompt = browserFrame("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "running-turn", prompt: [{ type: "text", text: "Synthetic work" }] });
  await f.relay.request(CLIENT_A, prompt);
  await expect.poll(() => f.drivers[0].prompts.length).toBe(1);
  vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(expiresAt);
  expect(await f.request("AGENT_LOAD_SESSION", { agentId: "codex", sessionId, chatId: "chat", cwd: WORKSPACE_KEY, adoptOnly: true }))
    .toMatchObject({ type: "AGENT_SESSION_LOADED", promptActive: true });
  expect(f.drivers).toHaveLength(1);
  expect(f.drivers[0].disposed).toBe(false);
  f.drivers[0].complete();
  await expect.poll(() => f.relay.response(prompt.id)).toMatchObject({ type: "AGENT_PROMPT_COMPLETE" });
  expect(await f.request("AGENT_PROMPT", { agentId: "codex", sessionId, userMessageId: "next-turn", prompt: [{ type: "text", text: "Synthetic follow-up" }] }))
    .toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "cloud-credentials-unavailable" } });
  expect(f.drivers[0].prompts).toHaveLength(1);
});

it.each(["rpc", "event"])("keeps native Codex %s rate-limit evidence through the actual driver, worker and durable consumer", async mode => {
  const driver = new CodexDriver({ command: process.execPath,
    args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], environment: {} });
  const f = await setup(undefined, undefined, () => driver);
  const opened = await f.open("codex");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const error = { message: privateDetail, data: { status: 429 } };
  const prompt = mode === "rpc" ? `refusal:${JSON.stringify(error)}` : `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}`;
  const reply = await f.request("AGENT_PROMPT", { agentId: "codex", sessionId: opened.session.sessionId,
    userMessageId: "native-rate-limit", prompt: [{ type: "text", text: prompt }], bubble: { displayText: "Synthetic rate-limit probe" } });
  expect(reply).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "rate-limited", cloud: { reason: "rate-limited" } } });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const notice = store.snapshot("chat")!.messages.find(message => message.kind === "error_notice");
  expect(notice).toMatchObject({ turnFailure: { kind: "rate-limited" }, cloud: { reason: "rate-limited" } });
  expect(JSON.stringify(notice)).not.toContain(privateDetail);
});

it.each(["rpc", "event"])("names Codex and calls a busy OpenAI server unavailable in the saved chat (%s)", async mode => {
  const driver = new CodexDriver({ command: process.execPath,
    args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], environment: {} });
  const f = await setup(undefined, undefined, () => driver);
  const opened = await f.open("codex");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const error = { message: privateDetail, codexErrorInfo: "serverOverloaded", data: { codexErrorInfo: "serverOverloaded" } };
  const prompt = mode === "rpc" ? `refusal:${JSON.stringify(error)}` : `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}`;
  const failure = { message: "Codex could not be reached or is temporarily unavailable. Try again later.",
    cloud: { source: "provider", provider: "codex", reason: "provider-unavailable" } };
  expect(await f.request("AGENT_PROMPT", { agentId: "codex", sessionId: opened.session.sessionId,
    userMessageId: "busy", prompt: [{ type: "text", text: prompt }], bubble: { displayText: "Synthetic outage" } }))
    .toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "transport-closed", ...failure } });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const notice = store.snapshot("chat")!.messages.find(message => message.kind === "error_notice");
  expect(notice).toMatchObject({ ...failure, turnFailure: { turnId: "busy", kind: "transport-closed" } });
  expect(JSON.stringify(notice)).not.toContain(privateDetail);
});

it.each(["codex", "claude", "cursor"] as const)("keeps %s context evidence on the exact saved turn", async agentId => {
  const sdk = harness();
  const driver = agentId === "claude" ? new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} })
    : agentId === "cursor" ? new FakeDriver() : new CodexDriver({ command: process.execPath, environment: {},
        args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))] });
  const f = await setup(undefined, undefined, () => driver);
  // Turn summaries belong to a checkout with a pre-turn snapshot.
  execFileSync("git", ["init", "--quiet"], { cwd: f.configuration.workspace.checkoutPath });
  const opened = await f.open(agentId);
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const error = { message: "fixture", codexErrorInfo: "contextWindowExceeded" };
  const sent = f.request("AGENT_PROMPT", { agentId, sessionId: opened.session.sessionId, userMessageId: "full",
    prompt: [{ type: "text", text: `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}` }] });
  if (agentId === "claude") {
    await vi.waitFor(() => expect(sdk.queries.length).toBeGreaterThan(0));
    const query = sdk.queries[0]!, { uuid } = await query.read();
    query.push(result(uuid, { is_error: true, terminal_reason: "prompt_too_long" }));
  } else if (driver instanceof FakeDriver) {
    await vi.waitFor(() => expect(driver.prompts.length).toBe(1));
    driver.fail(Object.assign(new Error("fixture"), { code: "context_length_exceeded" }));
  }
  await sent;
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const rows = store.snapshot("chat")!.messages;
  expect(rows).toContainEqual(expect.objectContaining(agentId === "claude"
    ? { id: "full", turnSummary: expect.objectContaining({ stopReason: "prompt_too_long" }) }
    : { kind: "error_notice", turnFailure: expect.objectContaining({ turnId: "full" }),
        code: agentId === "cursor" ? "context_length_exceeded" : "contextWindowExceeded" }));
});

it.each(["codex", "claude"] as const)("keeps when %s's usage limit resets in the saved chat", async agentId => {
  const at = Math.floor(Date.now() / 1000) + 3600, sdk = harness();
  const driver = agentId === "claude" ? new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} })
    : new CodexDriver({ command: process.execPath,
      args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], environment: {} });
  const f = await setup(undefined, undefined, () => driver);
  const opened = await f.open(agentId);
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const error = { message: privateDetail, codexErrorInfo: "usageLimitExceeded" };
  const sent = f.request("AGENT_PROMPT", { agentId, sessionId: opened.session.sessionId, userMessageId: "limited",
    prompt: [{ type: "text", text: `fixture:${JSON.stringify([
      { method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: at }, secondary: null } } },
      { method: "error", params: { error, willRetry: false } }])}` }], bubble: { displayText: "Synthetic limit" } });
  if (agentId === "claude") {
    await vi.waitFor(() => expect(sdk.queries.length).toBeGreaterThan(0));
    const query = sdk.queries[0]!, { uuid } = await query.read();
    query.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: at } });
    query.push({ type: "assistant", uuid: "limit", error: "rate_limit", message: { id: "limit", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: privateDetail }] } });
    query.push(result(uuid, { is_error: true, result: privateDetail }));
  }
  // The time stands beside `cloud`: an older app refuses an unknown field inside it.
  const cloud = { source: "provider", provider: agentId, reason: "rate-limited" }, failure = { cloud, limitResetsAt: at * 1000 };
  expect(await sent).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "rate-limited", ...failure } });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const notice = store.snapshot("chat")!.messages.find(message => message.kind === "error_notice" && message.turnFailure);
  expect(notice).toMatchObject({ ...failure, turnFailure: { turnId: "limited", kind: "rate-limited" } });
  expect(notice?.kind === "error_notice" && notice.cloud).toEqual(cloud);
  expect(JSON.stringify(notice)).not.toContain(privateDetail);
});

it.each(["rpc", "event"])("shows the person what Codex itself said (%s), without a credential in it, and logs only closed words", async mode => {
  const driver = new CodexDriver({ command: process.execPath,
    args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], environment: {} });
  const lines: string[] = [], failures: unknown[] = [];
  const f = await setup(undefined, undefined, () => driver, { log: line => lines.push(line), failures });
  const opened = await f.open("codex");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const own = f.configuration.agents.codex as { token?: string; apiKey?: string }, credential = own.token ?? own.apiKey!, planted = `sk-proj-${"a1B2".repeat(12)}`;
  const said = "Effort max is not supported for this request.", error = { message: `${said} key ${planted} via ${credential}`, data: { code: "unsupported_effort", status: 400 } };
  const prompt = mode === "rpc" ? `refusal:${JSON.stringify(error)}` : `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}`;
  const reply = await f.request("AGENT_PROMPT", { agentId: "codex", sessionId: opened.session.sessionId,
    userMessageId: "unknown-refusal", prompt: [{ type: "text", text: prompt }], bubble: { displayText: "Synthetic refusal" } });
  expect(reply).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "protocol-error", message: expect.stringContaining(said) } });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY), saved = store.snapshot("chat")!;
  expect(saved.messages.find(message => message.kind === "error_notice")).toMatchObject({ message: expect.stringContaining(said), turnFailure: { kind: "protocol-error" } });
  for (const secret of [planted, credential]) {
    expect(JSON.stringify(reply)).not.toContain(secret);
    // The person's own prompt holds the planted words in this fixture.
    expect(JSON.stringify(saved.messages.filter(message => message.kind === "error_notice"))).not.toContain(secret);
  }
  const turn = lines.filter(line => line.startsWith("turn failed"));
  expect(turn).toHaveLength(1);
  expect(turn[0]).toMatch(/^turn failed class=\w+( code=[\w-]+)? agent=codex kind=protocol-error reason=provider_error native_code=unsupported_effort( status=400)? answer=before$/);
  expect(failures).toEqual([expect.objectContaining({ agent: "codex", kind: "protocol-error", code: "unsupported_effort", answered: false })]);
  expect(JSON.stringify([lines, failures])).not.toMatch(/Effort max|sk-proj/);
});

it("keeps the neutral sentence for a fault of this program, and says when the agent had already answered", async () => {
  const failures: unknown[] = [], f = await setup(undefined, undefined, undefined, { failures });
  const opened = await f.open();
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  f.drivers[0]!.prompt = async () => {
    f.drivers[0]!.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "Hello" } });
    throw new Error(privateDetail);
  };
  const reply = await f.request("AGENT_PROMPT", { agentId: "cursor", sessionId: opened.session.sessionId, userMessageId: "own-fault", prompt: [{ type: "text", text: "A synthetic prompt" }] });
  expect(reply).toMatchObject({ type: "AGENT_PROMPT_FAILED", failure: { kind: "protocol-error", message: "The agent could not complete this request." } });
  expect(failures).toEqual([{ agent: "cursor", kind: "protocol-error", step: "prompt_failed", reason: "own_error", answered: true }]);
});

it.each(["claude", "codex"] as const)("persists cancelled %s questions and MCP input as nonblocking transcript notices", async agentId => {
  const sdk = harness();
  const driver = agentId === "claude"
    ? new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} })
    : new CodexDriver({ command: process.execPath, args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))], environment: {} });
  const f = await setup(undefined, undefined, () => driver);
  const opened = await f.open(agentId);
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const pending = f.request("AGENT_PROMPT", { agentId, sessionId: opened.session.sessionId,
    userMessageId: "question-turn", prompt: [{ type: "text", text: "requests" }] });
  if (agentId === "claude") {
    await expect.poll(() => sdk.queries.length).toBe(1);
    const query = sdk.queries[0], sent = await query.read(), options = query.args.options;
    expect(await options.onUserDialog!({ dialogKind: "unknown", payload: { privateDetail } } as never, {} as never)).toEqual({ behavior: "cancelled" });
    expect(await options.onElicitation!({ message: privateDetail } as never, {} as never)).toEqual({ action: "cancel" });
    query.push(result(sent.uuid, { session_id: options.sessionId }));
  }
  expect(await pending).toMatchObject({ type: "AGENT_PROMPT_COMPLETE" });
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  const notices = store.snapshot("chat")!.messages.filter(message => message.kind === "error_notice");
  expect(notices).toMatchObject([
    { code: "cloud-question-unsupported", severity: "warning", recoverable: true },
    { code: "cloud-mcp-elicitation-unsupported", severity: "warning", recoverable: true },
  ]);
  expect(notices.every(notice => notice.message.includes("Local workspace"))).toBe(true);
  expect(JSON.stringify(notices)).not.toContain(privateDetail);
});

it("keeps Claude warnings and reset-only observations out of the bridge and the saved chat", async () => {
  const sdk = harness(), driver = new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} });
  const f = await setup(undefined, undefined, () => driver);
  const reportPlanUsage = vi.fn();
  Object.assign(f.relay, { reportPlanUsage });
  await f.relay.receive({ ...f.configuration, loginRevision: "4", agents: { claude: { oauthToken: "offline-placeholder" } } });
  const opened = await f.open("claude");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const sent = f.request("AGENT_PROMPT", { agentId: "claude", sessionId: opened.session.sessionId, userMessageId: "warning",
    prompt: [{ type: "text", text: "Synthetic warning" }] });
  await vi.waitFor(() => expect(sdk.queries.length).toBeGreaterThan(0));
  const query = sdk.queries[0]!, { uuid } = await query.read(), reset = Math.floor(Date.now() / 1000) + 3600;
  for (const info of [
    { status: "allowed_warning", rateLimitType: "five_hour", utilization: 0.9, resetsAt: reset },
    { status: "rejected", rateLimitType: "seven_day", resetsAt: reset },
    { status: "allowed", rateLimitType: "five_hour", utilization: 0.5, message: "resets tomorrow at noon" },
    { status: "allowed", rateLimitType: "overage", utilization: 0.6 },
  ]) query.push({ type: "rate_limit_event", rate_limit_info: info });
  query.push(result(uuid));
  await sent;
  expect(reportPlanUsage.mock.calls.map(([entry]) => entry)).toEqual([
    { id: "five-hour", usedPercent: 90, resetsAt: reset * 1000 },
    { id: "weekly", usedPercent: null, resetsAt: reset * 1000 },
    { id: "five-hour", usedPercent: 50, resetsAt: null },
  ].map(window => ({ loginRevision: "4", provider: "claude", plan: null, observedAt: expect.any(Number), windows: [window] })));
  await f.worker.dispose();
  const store = await SessionStore.open(join(f.state, "sessions"), WORKSPACE_KEY);
  expect(JSON.stringify([f.relay.frames, store.snapshot("chat")])).not.toMatch(/planUsage|usedPercent|cycleId|utilization/);
});

it.each([false, true])("reports the current Claude revision after a no-MCP configuration change (background work %s)", async background => {
  const f = await setup(driver => {
    driver.prompt = async () => {
      driver.opened!.onPlanUsage!({ provider: "claude", plan: null, observedAt: Date.now(),
        windows: [{ id: "five-hour", usedPercent: 90, resetsAt: null }] });
      return { stopReason: "end_turn" };
    };
  });
  const revisions: string[] = [];
  Object.assign(f.relay, { reportPlanUsage: ({ loginRevision }: { loginRevision: string }) => revisions.push(loginRevision) });
  const configure = (loginRevision: string) => f.relay.receive({ ...f.configuration, loginRevision,
    agents: { claude: { oauthToken: "offline-placeholder" } } });
  await configure("4");
  const opened = await f.open("claude");
  if (opened.type !== "AGENT_SESSION_CREATED") throw new Error("Expected session");
  const turn = (userMessageId: string) => f.request("AGENT_PROMPT", { agentId: "claude", sessionId: opened.session.sessionId,
    userMessageId, prompt: [{ type: "text", text: "Synthetic warning" }] });
  expect((await turn("before")).type).toBe("AGENT_PROMPT_COMPLETE");
  if (background) Object.assign(f.drivers[0]!, { backgroundWork: true });
  await configure("5");
  expect((await turn("after")).type).toBe("AGENT_PROMPT_COMPLETE");
  expect(revisions).toEqual(["4", "5"]);
  if (background) {
    expect(f.drivers).toHaveLength(1);
    expect(f.drivers[0]!.disposed).toBe(false);
    await f.relay.receive({ ...f.configuration, loginRevision: "6", agents: { claude: { oauthToken: "different-offline-placeholder" } } });
    f.drivers[0]!.opened!.onPlanUsage!({ provider: "claude", plan: null, observedAt: Date.now(),
      windows: [{ id: "five-hour", usedPercent: 95, resetsAt: null }] });
    expect(revisions).not.toContain("6");
  }
});
