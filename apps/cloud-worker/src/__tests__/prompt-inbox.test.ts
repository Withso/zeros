import { fileURLToPath } from "node:url";
import type { Driver } from "../drivers/driver";
import { CodexDriver } from "../drivers/codex/driver";
import { ClaudeDriver } from "../drivers/claude/driver";
import { harness, result, tick } from "../drivers/claude/__tests__/fake-query";
import * as parent from "../bot-parent";
import { GithubBroker } from "../credentials/github";
import * as identity from "../credentials/git-identity";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { randomUUID } from "node:crypto";
import { WorkspaceError } from "../workspace/scope";
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { SessionUpdate } from "@zeros/protocol/agent-events";
import { CloudWorker } from "../worker";
import { Agents } from "../agents";
import type { CheckoutRefresh } from "../workspace/checkout";
import { SessionStore, type SessionData } from "../sessions/session-store";
import { TurnService } from "../workspace/turns";
import { CLIENT_A, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const directories: string[] = [], workers: CloudWorker[] = [];
const defer = <T = void>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
};
const delivery = (id = randomUUID(), chatId = "chat", epoch = "0", sequence = "1", agentId: "codex" | "claude" | "cursor" = "codex") => ({
  receipt: { workspaceId: WORKSPACE_ID, chatId, userMessageId: id, epoch, sequence,
    acceptedAt: new Date(0).toISOString(), workspaceState: "running" as const },
  deliveryId: randomUUID(),
  payload: { chatId, userMessageId: id, agentId, model: agentId === "claude" ? "claude-opus-4-8" : "gpt-6-luna", effort: "low",
    prompt: [{ type: "text" as const, text: "Reply with exactly: ok" }], startedAt: 1 },
});
type Delivery = ReturnType<typeof delivery>;
type Batch = { prompts: Delivery[]; stops: { chatId: string; epoch: string }[]; beginAcks?: true };
type Operation = "pull" | "ack" | "begin" | "outcome" | "stop-ack" | "stop";

class PullRelay extends FakeRelay {
  queued: Batch[] = [];
  waiting?: (batch: Batch) => void;
  calls: { op: string; body: any }[] = [];
  onAck?: (body: any, signal?: AbortSignal) => Promise<unknown>;
  onBegin?: (body: any, signal?: AbortSignal) => Promise<unknown>;
  onOutcome?: (body: any) => Promise<unknown>;
  onStop?: (body: any) => Promise<unknown>;
  enqueue(batch: Batch): void {
    if (this.waiting) { const resolve = this.waiting; this.waiting = undefined; resolve(batch); }
    else this.queued.push(batch);
  }
  async promptRequest(op: Operation, body: any, signal?: AbortSignal): Promise<any> {
    this.calls.push({ op, body });
    if (op === "pull") {
      if (this.queued.length) return this.queued.shift();
      if (body.waitMs === 0) return { prompts: [], stops: [] };
      return new Promise<Batch>((resolve, reject) => {
        const abort = () => { this.waiting = undefined; reject(new DOMException("Aborted", "AbortError")); };
        this.waiting = batch => { signal?.removeEventListener("abort", abort); resolve(batch); };
        if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (op === "ack") return this.onAck ? this.onAck(body, signal) : { state: "inboxed" };
    if (op === "begin") return this.onBegin ? this.onBegin(body, signal) : { dispatch: true, state: "dispatching" };
    if (op === "outcome") return this.onOutcome ? this.onOutcome(body) : { state: body.state };
    if (op === "stop") return this.onStop ? this.onStop(body) : { chatId: body.chatId, epoch: (BigInt(body.throughEpoch) + 1n).toString() };
    return { ok: true };
  }
}

async function setup(options: { relay?: PullRelay; driver?: FakeDriver; createDriver?: () => Driver; checkoutPath?: string; directory?: string; enabled?: boolean; interactions?: boolean; agent?: "codex" | "claude" | "cursor"; refresh?: CheckoutRefresh } = {}) {
  const directory = options.directory ?? await mkdtemp(join(tmpdir(), "zeros-outbox-"));
  if (!options.directory) directories.push(directory);
  const relay = options.relay ?? new PullRelay(), driver = options.driver ?? new FakeDriver();
  const worker = new CloudWorker({ directory, transport: relay, workspaceId: WORKSPACE_ID,
    prepareCheckout: async () => ({ createdBranch: true, refresh: options.refresh }), drivers: { [options.agent ?? "codex"]: options.createDriver ?? (() => driver) } });
  workers.push(worker); worker.start();
  await relay.receive({ ...config, ...(options.checkoutPath ? { workspace: { ...config.workspace, checkoutPath: options.checkoutPath } } : {}),
    ...(options.agent === "cursor" ? { agents: { cursor: { apiKey: "fixture-cursor" } } } : {}),
    ...(options.interactions ? { agentInteractions: 1 } : {}),
    ...(options.agent === "claude" ? { agents: { claude: { apiKey: "fixture-claude-token" } } } : {}),
    ...(options.enabled === false ? {} : { promptOutbox: 1 }) });
  return { worker, relay, driver, directory };
}
async function persisted(directory: string) {
  const folder = join(directory, "sessions");
  return Promise.all((await readdir(folder)).filter(file => file.endsWith(".json")).map(async file => JSON.parse(await readFile(join(folder, file), "utf8"))));
}
const until = (read: () => unknown) => expect.poll(read, { timeout: 1500, interval: 5 });
afterEach(async () => {
  await Promise.all(workers.splice(0).map(worker => worker.dispose()));
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
  vi.restoreAllMocks();
});

it.each(["rpc", "event", "claude"])("reports an explicit model overload only on the failed outcome (%s)", async mode => {
  const sdk = harness();
  const agent = mode === "claude" ? "claude" : "codex";
  const checkoutPath = await mkdtemp(join(tmpdir(), "overload-"));
  directories.push(checkoutPath);
  const f = await setup({ agent, checkoutPath, createDriver: () => agent === "claude"
    ? new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} })
    : new CodexDriver({ command: process.execPath, environment: {},
        args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))] }) });
  const item = delivery(randomUUID(), "chat", "0", "1", agent);
  const error = { message: "fixture", codexErrorInfo: "serverOverloaded", data: { codexErrorInfo: "serverOverloaded" } };
  if (agent === "codex") item.payload.prompt[0]!.text = mode === "rpc" ? `refusal:${JSON.stringify(error)}`
    : `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}`;
  f.relay.enqueue({ prompts: [item], stops: [] });
  if (agent === "claude") {
    await expect.poll(() => sdk.queries.length).toBe(1);
    const query = sdk.queries[0]!, { uuid } = await query.read();
    query.push({ type: "assistant", uuid: "busy", error: "overloaded", message: {
      id: "busy", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "fixture" }] } });
    query.push(result(uuid, { is_error: true, result: "fixture" }));
  }
  await expect.poll(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(f.relay.calls.filter(call => call.body.modelOverloaded)).toEqual([{ op: "outcome", body: {
    userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId, dispatchId: expect.any(String), state: "failed", modelOverloaded: true,
  } }]);
  const saved = (await persisted(f.directory))[0];
  expect(saved.inbox[0].failure.cloud).toEqual({ source: "provider", provider: agent, reason: "provider-unavailable" });
  expect(saved.inbox[0].modelOverloaded).toBe(true);
  expect(JSON.stringify(saved.rows)).not.toContain("modelOverloaded");
});

it.each([
  ["rpc", { data: { status: 429 }, message: 'diagnostic {"code":"serverOverloaded"}' }],
  ["rpc", { data: { status: 503 }, message: 'diagnostic {"code":"overloaded_error"}' }],
  ["rpc", { data: { status: 429, codexErrorInfo: "serverOverloaded" } }],
  ["rpc", { status: 429, data: { codexErrorInfo: "serverOverloaded" } }],
  ["event", { message: 'diagnostic {"code":"serverOverloaded"}' }],
  ["event", { message: "fixture", additionalDetails: '{"error":{"code":"serverOverloaded"}}' }],
  ["event", { message: "fixture", codexErrorInfo: "serverOverloaded", status: 429 }],
  ["event", { message: "fixture", codexErrorInfo: "serverOverloaded", data: { status: 503 }, statusCode: 429 }],
])("does not flag diagnostic or rate-limited Codex failures (%s %j)", async (mode, error) => {
  const checkoutPath = await mkdtemp(join(tmpdir(), "overload-"));
  directories.push(checkoutPath);
  const f = await setup({ agent: "codex", checkoutPath, createDriver: () => new CodexDriver({ command: process.execPath,
    environment: {}, args: [fileURLToPath(new URL("../drivers/codex/__tests__/fixtures/app-server.mjs", import.meta.url))] }) });
  const item = delivery(randomUUID(), "chat", "0", "1", "codex");
  item.payload.prompt[0]!.text = mode === "rpc" ? `refusal:${JSON.stringify(error)}`
    : `fixture:${JSON.stringify([{ method: "error", params: { error, willRetry: false } }])}`;
  f.relay.enqueue({ prompts: [item], stops: [] });
  await expect.poll(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(f.relay.calls.some(call => "modelOverloaded" in call.body)).toBe(false);
  expect((await persisted(f.directory))[0].inbox[0]).not.toHaveProperty("modelOverloaded");
});

it.each([{ status: 503 }, { code: "ECONNRESET" }, { status: 429 }, { code: "model_not_found" }, {}])(
  "does not infer an overload from a failure message or unrelated native evidence %j", async detail => {
    const f = await setup();
    f.relay.enqueue({ prompts: [delivery()], stops: [] });
    await until(() => f.driver.prompts.length).toBe(1);
    f.driver.fail(Object.assign(new Error("Server overloaded"), detail));
    await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
    expect(f.relay.calls.some(call => "modelOverloaded" in call.body)).toBe(false);
  });

it("fences outbox delivery before driver startup without treating empty polls as activity", async () => {
  const gate = defer(), touch = vi.fn(() => gate.promise);
  const f = await setup({ refresh: { mayFastForward: true, start: async () => {}, touch, dispose: async () => { gate.resolve(); } } });
  try {
    await until(() => !!f.relay.waiting).toBe(true);
    expect(touch).not.toHaveBeenCalled();
    f.relay.enqueue({ prompts: [delivery()], stops: [] });
    await until(() => touch.mock.calls.length).toBe(1);
    expect(f.driver.opened).toBeUndefined();
    expect(f.driver.prompts).toHaveLength(0);
    gate.resolve();
    await until(() => f.driver.prompts.length).toBe(1);
    f.driver.complete();
  } finally { gate.resolve(); }
});

it("pulls without an app socket and fsyncs the VM inbox before ACK or driver startup", async () => {
  const relay = new PullRelay(), ack = defer<unknown>(), ready = defer();
  const driver = new FakeDriver(); driver.opening = ready.promise;
  const item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  relay.onAck = () => ack.promise;
  const f = await setup({ relay, driver });
  try {
    await until(() => relay.calls.some(call => call.op === "ack")).toBe(true);
    expect((await persisted(f.directory))[0].inbox[0]).toMatchObject({ userMessageId: item.receipt.userMessageId, state: "queued" });
    expect(driver.opened).toBeUndefined(); expect(driver.prompts).toHaveLength(0);
    ack.resolve({ state: "inboxed" });
    await until(() => !!driver.opened).toBe(true);
    expect(relay.calls.some(call => call.op === "begin")).toBe(false);
    ready.resolve();
    await until(() => driver.prompts.length).toBe(1);
    const begin = relay.calls.find(call => call.op === "begin")!.body;
    expect(begin).toMatchObject({ userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId });
    expect((await persisted(f.directory))[0].inbox[0]).toMatchObject({ state: "running", outbox: { dispatchId: begin.dispatchId } });
    expect(driver.opened).toMatchObject({ model: "gpt-6-luna", effort: "low" });
    driver.complete();
    await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  } finally { ack.resolve({ state: "inboxed" }); ready.resolve(); }
});

it("deduplicates repeated pulls and a lost inbox ACK using the original message id", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  relay.enqueue({ prompts: [item], stops: [] });
  await relay.receive({ t: "prompts" });
  await until(() => relay.calls.filter(call => call.op === "ack").length).toBeGreaterThanOrEqual(2);
  expect(f.driver.prompts).toHaveLength(1);
  expect((await persisted(f.directory))[0].inbox).toHaveLength(1);
  f.driver.complete();
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  relay.enqueue({ prompts: [{ ...item, deliveryId: randomUUID() }], stops: [] });
  await relay.receive({ t: "prompts" });
  await until(() => relay.calls.filter(call => call.op === "ack").length).toBeGreaterThanOrEqual(3);
  expect(f.driver.prompts).toHaveLength(1);
  expect((await persisted(f.directory))[0].rows.filter((row: { msgId: string }) => row.msgId === item.receipt.userMessageId)).toHaveLength(1);
});

it("repairs a missed hint with the outbound long poll and leaves legacy configurations alone", async () => {
  const f = await setup();
  await until(() => !!f.relay.waiting).toBe(true);
  f.relay.enqueue({ prompts: [delivery()], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.complete();
  const legacy = await setup({ enabled: false });
  expect(legacy.relay.calls).toEqual([]);
});

it.each(["npm run dev -- --port 3000", "pnpm test src/server/router.test.ts", "pnpm build --filter server", undefined])(
  "admits an outbox follow-up on the same Claude driver while %s runs", async command => {
  const f = await setup({ agent: "claude" });
  const opening = delivery(randomUUID(), "chat", "0", "1", "claude");
  const followUp = delivery(randomUUID(), "chat", "0", "2", "claude");
  f.relay.enqueue({ prompts: [opening], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.emit({ sessionUpdate: "background_tasks_update", tasks: [
    { taskId: "task", taskType: "local_bash", name: "Background task", command, startedAt: 1, updatedAt: 1 },
  ], waiting: true, activity: { state: "idle", startedAt: 1 } });
  f.driver.complete();
  await until(() => f.relay.calls.some(call => call.op === "outcome" &&
    call.body.userMessageId === opening.payload.userMessageId && call.body.state === "completed")).toBe(true);

  f.relay.enqueue({ prompts: [followUp], stops: [] });
  await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.disposed).toBe(false);
  expect(f.driver.interrupts).toBe(0);
  f.driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
  f.driver.complete();
  await until(() => f.relay.calls.some(call => call.op === "outcome" &&
    call.body.userMessageId === followUp.payload.userMessageId && call.body.state === "completed")).toBe(true);
});

it.each(["settings", "speed", "plan", "workflow"] as const)("keeps the FIFO behind a dev server when %s would prevent safe reuse", async reason => {
  const drivers: FakeDriver[] = [];
  const f = await setup({ agent: "claude", interactions: true, createDriver: () => {
    const driver = new FakeDriver(); drivers.push(driver); return driver;
  } });
  const opening = delivery(randomUUID(), "chat", "0", "1", "claude");
  const followUp = delivery(randomUUID(), "chat", "0", "2", "claude");
  const later = delivery(randomUUID(), "chat", "0", "3", "claude");
  const payload = { ...followUp.payload,
    ...(reason === "speed" ? { speed: "fast" as const } : {}),
    ...(reason === "settings" ? { model: "claude-opus-4-7", effort: "max" } : {}),
    ...(reason === "plan" ? { permissionMode: "plan" as const } : {}),
  };
  const isCompleted = (item: Delivery) => f.relay.calls.some(call => call.op === "outcome" &&
    call.body.userMessageId === item.payload.userMessageId && call.body.state === "completed");
  f.relay.enqueue({ prompts: [opening], stops: [] });
  await until(() => drivers[0]?.prompts.length).toBe(1);
  const driver = drivers[0]!;
  driver.emit({ sessionUpdate: "background_tasks_update", tasks: [
    { taskId: "server", taskType: "local_bash", name: "Dev server", command: "npm run dev", startedAt: 1, updatedAt: 1 },
  ], waiting: true, activity: { state: "idle", startedAt: 1 } });
  if (reason === "workflow") driver.emit({ sessionUpdate: "workflow_progress_update", workflows: [
    { taskId: "workflow", name: "Verify", status: "running", startedAt: 1, updatedAt: 1, phases: [] },
  ] });
  driver.complete();
  await until(() => isCompleted(opening)).toBe(true);

  f.relay.enqueue({ prompts: [{ ...followUp, payload }, later], stops: [] });
  await until(() => f.relay.calls.filter(call => call.op === "ack").length).toBe(3);
  await expect(until(() => f.relay.calls.filter(call => call.op === "begin").length).toBeGreaterThan(1)).rejects.toThrow();
  expect(driver.prompts).toHaveLength(1);
  expect(driver.disposed).toBe(false);

  if (reason === "workflow") driver.emit({ sessionUpdate: "workflow_progress_update", workflows: [] });
  else driver.emit({ sessionUpdate: "background_tasks_update", tasks: [], waiting: false, activity: null });
  await until(() => drivers.reduce((sum, current) => sum + current.prompts.length, 0)).toBe(2);
  expect(f.relay.calls.filter(call => call.op === "begin").at(-1)?.body.userMessageId).toBe(followUp.payload.userMessageId);
  const nextDriver = drivers.at(-1)!;
  if (reason === "speed") expect(nextDriver.opened).toMatchObject({ speed: "fast", fast: true });
  if (reason === "settings") expect(nextDriver.opened).toMatchObject({ model: payload.model, effort: payload.effort });
  if (reason === "plan") expect(nextDriver.modes).toContain("plan");
  nextDriver.complete();
  await until(() => isCompleted(followUp)).toBe(true);
});

it("does not call the provider when Stop wins the dispatch fence", async () => {
  const relay = new PullRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  relay.onBegin = async () => ({ dispatch: false, state: "cancelled" });
  const f = await setup({ relay });
  await until(() => relay.calls.some(call => call.op === "begin")).toBe(true);
  await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe("cancelled");
  expect(f.driver.prompts).toHaveLength(0);
});

it("lets a new epoch pass an unacknowledged older message on disk and survive its late Stop", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-outbox-epoch-")); directories.push(directory);
  const store = await SessionStore.open(directory, WORKSPACE_KEY), old = delivery();
  await store.selectAgent({ id: "chat", folder: directory, agentId: "codex", agentName: "Codex", executionId: "run" }, () => {});
  await store.receiveOutbox(old);
  const reopened = await SessionStore.open(directory, WORKSPACE_KEY);
  const next = await reopened.receiveOutbox(delivery(randomUUID(), "chat", "1", "2"));
  await reopened.acknowledgeOutbox("chat", next.requestId, "inboxed");
  expect((await reopened.claim("chat"))?.requestId).toBe(next.requestId);
  expect((await reopened.prepareOutboxDispatch("chat", next.requestId))?.state).toBe("running");
  await reopened.stopOutbox("chat", "1");
  const entries = reopened.outboxEntries("chat").map(item => item.entry);
  expect(entries[0]).toMatchObject({ state: "cancelled", cancelRequested: true });
  expect(entries[1]!.state).toBe("running");
  expect(entries[1]!.cancelRequested).not.toBe(true);
});

it("applies Stop to older epochs only and does not cancel the next explicit send", async () => {
  const relay = new PullRelay(), old = delivery(); relay.enqueue({ prompts: [old], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  const next = delivery(randomUUID(), "chat", "1", "2");
  relay.enqueue({ prompts: [next], stops: [{ chatId: "chat", epoch: "1" }] });
  await relay.receive({ t: "prompts" });
  await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.interrupts).toBe(1);
  relay.enqueue({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
  await relay.receive({ t: "prompts" });
  await until(() => relay.calls.filter(call => call.op === "stop-ack").length).toBeGreaterThanOrEqual(2);
  expect(f.driver.interrupts).toBe(1);
  f.driver.complete();
  await until(async () => (await persisted(f.directory))[0].inbox.find((entry: { userMessageId: string }) => entry.userMessageId === next.receipt.userMessageId)?.state).toBe("completed");
});

it("never replays a possibly consumed turn after restart", async () => {
  const first = await setup(), item = delivery();
  first.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => first.driver.prompts.length).toBe(1);
  const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-crash-")); directories.push(copy);
  await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
  const recovered = await setup({ directory: copy });
  await until(() => recovered.relay.calls.some(call => call.op === "outcome" && call.body.state === "interrupted")).toBe(true);
  expect(recovered.driver.prompts).toHaveLength(0);
  expect((await persisted(copy))[0].inbox[0]).toMatchObject({ state: "interrupted", userMessageId: item.receipt.userMessageId,
    error: "The worker restarted before this turn finished. Send a new message to continue." });
  first.driver.complete();
});

it("settles a turn saved for dispatch but never begun with its dispatch and its current delivery after restart", async () => {
  const relay = new PullRelay(), item = delivery();
  // The begin never answers: the process stops with its dispatch intent saved.
  relay.onBegin = (_body, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
  relay.enqueue({ prompts: [item], stops: [] });
  const first = await setup({ relay });
  await until(async () => (await persisted(first.directory))[0]?.inbox[0]?.outbox?.dispatchId).toBeTruthy();
  const dispatchId = (await persisted(first.directory))[0].inbox[0].outbox.dispatchId;
  const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-unbegun-")); directories.push(copy);
  await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
  // The new boot is offered the same message again under a new delivery.
  const next = new PullRelay(), current = randomUUID();
  next.enqueue({ prompts: [{ ...item, deliveryId: current }], stops: [] });
  const recovered = await setup({ directory: copy, relay: next });
  await until(() => next.calls.some(call => call.op === "outcome" && call.body.deliveryId === current)).toBe(true);
  expect(next.calls.find(call => call.op === "outcome" && call.body.deliveryId === current)!.body)
    .toEqual({ userMessageId: item.receipt.userMessageId, dispatchId, deliveryId: current, state: "interrupted" });
  expect(next.calls.some(call => call.op === "begin")).toBe(false);
  expect(recovered.driver.prompts).toHaveLength(0);
});

it("settles a turn whose begin is refused with its current delivery, so the chat is not offered it forever", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.onBegin = async () => { throw Object.assign(new Error("Conversation not found"), { status: 404 }); };
  relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => relay.calls.some(call => call.op === "outcome")).toBe(true);
  expect(relay.calls.find(call => call.op === "outcome")!.body).toEqual({ userMessageId: item.receipt.userMessageId,
    dispatchId: expect.any(String), deliveryId: item.deliveryId, state: "failed" });
  expect(f.driver.prompts).toHaveLength(0);
});

it("resumes an inbox saved before its ACK was received, using the same message id", async () => {
  const relay = new PullRelay(), ack = defer<unknown>(), item = delivery();
  relay.onAck = () => ack.promise;
  relay.enqueue({ prompts: [item], stops: [] });
  const first = await setup({ relay });
  try {
    await until(() => relay.calls.some(call => call.op === "ack")).toBe(true);
    const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-queued-")); directories.push(copy);
    await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
    const nextRelay = new PullRelay();
    nextRelay.enqueue({ prompts: [{ ...item, deliveryId: randomUUID() }], stops: [] });
    const recovered = await setup({ directory: copy, relay: nextRelay });
    await until(() => recovered.driver.prompts.length).toBe(1);
    expect((await persisted(copy))[0].inbox).toHaveLength(1);
    recovered.driver.complete();
  } finally { ack.resolve({ state: "cancelled" }); }
});

it("requires a fresh delivery ACK after restart before any acknowledged queued input may dispatch", async () => {
  const ready = defer(), driver = new FakeDriver(); driver.opening = ready.promise;
  const first = await setup({ driver }), item = delivery();
  try {
    first.relay.enqueue({ prompts: [item], stops: [] });
    await until(() => !!driver.opened).toBe(true);
    const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-ack-restart-")); directories.push(copy);
    await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
    const reopened = await SessionStore.open(join(copy, "sessions"), WORKSPACE_KEY);
    expect(reopened.hasQueued("chat")).toBe(false);
    expect(await reopened.claim("chat")).toBeUndefined();
    const relay = new PullRelay(); relay.enqueue({ prompts: [{ ...item, deliveryId: randomUUID() }], stops: [] });
    const recovered = await setup({ directory: copy, relay });
    await until(() => recovered.driver.prompts.length).toBe(1); recovered.driver.complete();
  } finally { ready.resolve(); }
});

it.each(["fast", "off"] as const)("leaves no blocking %s head when a fallback boot cannot accept the saved delivery", async speed => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-speed-pre-ack-")); directories.push(directory);
  const store = await SessionStore.open(directory, WORKSPACE_KEY), first = delivery();
  await store.selectAgent({ id: "chat", folder: directory, agentId: "codex", agentName: "Codex", executionId: "run" }, () => {});
  await store.receiveOutbox({ ...first, payload: { ...first.payload, speed } });
  // Crash before ACK. A released worker has no speed support and never receives this delivery again.
  const disk = JSON.parse(await readFile(join(directory, (await readdir(directory)).find(name => name.endsWith(".json"))!), "utf8"));
  expect(disk.inbox).toEqual([]);
  expect(disk.awaitingRedelivery).toMatchObject([{ speed }]);
  const reopened = await SessionStore.open(directory, WORKSPACE_KEY);
  const next = await reopened.receiveOutbox(delivery(randomUUID(), "chat", "0", "2"));
  await reopened.acknowledgeOutbox("chat", next.requestId, "inboxed");
  expect((await reopened.claim("chat"))?.requestId).toBe(next.requestId);
});

it("keeps Fast while begin is pending and uses the new picker setting for the next message", async () => {
  const relay = new PullRelay(), first = delivery(), gate = defer<unknown>();
  Object.assign(first.payload, { speed: "fast" });
  const drivers = [new FakeDriver(), new FakeDriver()]; let opens = 0;
  const f = await setup({ relay, createDriver: () => drivers[opens++]! });
  relay.onBegin = () => gate.promise;
  try {
    relay.enqueue({ prompts: [first], stops: [] });
    await until(() => relay.calls.some(call => call.op === "begin")).toBe(true);
    const frame = browserFrame("AGENT_UPDATE_CONFIG", { agentId: "codex", chatId: "chat", sessionId: drivers[0]!.opened!.sessionId,
      env: { ZEROS_FAST_MODE: "0", ZEROS_THINKING_EFFORT: "low" } });
    const agents = (f.worker as unknown as { agents: Agents }).agents;
    await agents.handle({ id: CLIENT_A, send: async () => {} }, frame as Parameters<Agents["handle"]>[1]);
    gate.resolve({ dispatch: true, state: "dispatching" });
    await until(() => drivers[0]!.prompts.length + relay.calls.filter(call => call.body.state === "failed").length).toBe(1);
    expect(drivers[0]!.prompts).toHaveLength(1);
    expect(drivers[0]!.configs).toEqual([]);
    drivers[0]!.complete();
    relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "0", "2")], stops: [] });
    await until(() => drivers[1]!.prompts.length).toBe(1);
    expect(drivers[1]!.opened).toMatchObject({ fast: false });
    drivers[1]!.complete();
  } finally { gate.resolve({ dispatch: true, state: "dispatching" }); }
});

it("persists speed across restart without changing the old worker's strict outbox record and fences replay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-outbox-speed-")); directories.push(directory);
  const store = await SessionStore.open(directory, WORKSPACE_KEY), item = delivery();
  await store.selectAgent({ id: "chat", folder: directory, agentId: "codex", agentName: "Codex", executionId: "run" }, () => {});
  const first = { ...item, payload: { ...item.payload, speed: "fast" as const } };
  const queued = await store.receiveOutbox(first, () => {});
  await store.acknowledgeOutbox("chat", queued.requestId, "inboxed");
  const reopened = await SessionStore.open(directory, WORKSPACE_KEY);
  const saved = reopened.outboxEntries("chat")[0]!.entry;
  expect(saved).toMatchObject({ speed: "fast", outbox: { acknowledged: false } });
  expect(saved.outbox).not.toHaveProperty("speed");
  await expect(reopened.receiveOutbox({ ...item, payload: { ...item.payload, speed: "off" } }, () => {})).rejects.toThrow("different content");
  await expect(reopened.receiveOutbox(item, () => {})).rejects.toThrow("different content");
  await reopened.receiveOutbox({ ...first, deliveryId: randomUUID() }, () => {});
  expect(reopened.outboxEntries("chat")).toHaveLength(1);
});

it("saves an explicit Off even if the earlier message omitted speed", async () => {
  const f = await setup(), next = delivery(randomUUID(), "chat", "0", "2");
  Object.assign(next.payload, { speed: "off" });
  f.relay.enqueue({ prompts: [delivery()], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.complete();
  f.relay.enqueue({ prompts: [next], stops: [] });
  await until(() => f.driver.prompts.length).toBe(2);
  expect((await persisted(f.directory))[0].chat).toMatchObject({ fast: false, speed: "off" });
  f.driver.complete();
});

it("rechecks speed when steering approval arrives after a live settings change", async () => {
  const relay = new PullRelay(), first = delivery(), next = delivery(randomUUID(), "chat", "0", "2"), gate = defer<unknown>();
  Object.assign(first.payload, { speed: "fast" });
  Object.assign(next.payload, { speed: "fast", mode: "steer" });
  const drivers = [new FakeDriver(), new FakeDriver()]; let opens = 0;
  const f = await setup({ relay, createDriver: () => drivers[opens++]! });
  relay.enqueue({ prompts: [first], stops: [] });
  await until(() => drivers[0]!.prompts.length).toBe(1);
  relay.onBegin = () => gate.promise;
  try {
    relay.enqueue({ prompts: [next], stops: [] });
    await until(() => relay.calls.filter(call => call.op === "begin").length).toBe(2);
    const frame = browserFrame("AGENT_UPDATE_CONFIG", { agentId: "codex", chatId: "chat", sessionId: drivers[0]!.opened!.sessionId,
      env: { ZEROS_FAST_MODE: "0", ZEROS_THINKING_EFFORT: "low" } });
    const agents = (f.worker as unknown as { agents: Agents }).agents;
    await agents.handle({ id: CLIENT_A, send: async () => {} }, frame as Parameters<Agents["handle"]>[1]);
    await until(async () => (await persisted(f.directory))[0].chat.speed).toBe("off");
    gate.resolve({ dispatch: true, state: "dispatching" });
    await until(async () => (await persisted(f.directory))[0].inbox[1].outbox.steerDeclined).toBe(true);
    expect(drivers[0]!.steers).toHaveLength(0);
    drivers[0]!.complete();
    await until(() => drivers[1]!.prompts.length).toBe(1);
    expect(drivers[1]!.opened).toMatchObject({ speed: "fast", fast: true });
    drivers[1]!.complete();
  } finally { gate.resolve({ dispatch: true, state: "dispatching" }); }
});

it("steers only at the running speed and runs the queued Off choice on the next turn", async () => {
  const drivers = [new FakeDriver(), new FakeDriver()]; let opens = 0;
  const f = await setup({ createDriver: () => drivers[opens++]! });
  const first = delivery(), same = delivery(randomUUID(), "chat", "0", "2"), changed = delivery(randomUUID(), "chat", "0", "3");
  Object.assign(first.payload, { speed: "fast" });
  Object.assign(same.payload, { mode: "steer", speed: "fast" });
  Object.assign(changed.payload, { mode: "steer", speed: "off" });
  f.relay.enqueue({ prompts: [first], stops: [] });
  await until(() => drivers[0]!.prompts.length).toBe(1);
  expect(drivers[0]!.opened).toMatchObject({ fast: true, speed: "fast" });
  f.relay.enqueue({ prompts: [same], stops: [] });
  await until(() => drivers[0]!.steers.length).toBe(1);
  f.relay.enqueue({ prompts: [changed], stops: [] });
  await until(async () => (await persisted(f.directory))[0].awaitingRedelivery?.[0]?.outbox?.acknowledged).toBe(true);
  expect((await persisted(f.directory))[0].chat).toMatchObject({ fast: true, speed: "fast" });
  drivers[0]!.complete();
  await until(() => drivers[1]!.prompts.length).toBe(1);
  expect(drivers[0]!.steers).toHaveLength(1);
  expect(drivers[1]!.opened).toMatchObject({ fast: false, speed: "off" });
  expect((await persisted(f.directory))[0].chat).toMatchObject({ fast: false, speed: "off" });
  drivers[1]!.complete();
});

it("honors the saved model and effort of each message in FIFO order", async () => {
  const drivers = [new FakeDriver(), new FakeDriver()]; let opens = 0;
  const f = await setup({ createDriver: () => drivers[opens++]! });
  const first = delivery(), second = delivery(randomUUID(), "chat", "0", "2");
  second.payload.model = "another-model"; second.payload.effort = "medium";
  f.relay.enqueue({ prompts: [first, second], stops: [] });
  await until(() => drivers[0]!.prompts.length).toBe(1);
  expect(drivers[0]!.opened).toMatchObject({ model: first.payload.model, effort: "low" });
  expect(drivers[1]!.prompts).toHaveLength(0);
  drivers[0]!.complete();
  await until(() => drivers[1]!.prompts.length).toBe(1);
  expect(drivers[1]!.opened).toMatchObject({ model: second.payload.model, effort: "medium", nativeSessionId: `native-${drivers[0]!.opened!.sessionId}` });
  expect(drivers[0]!.disposed).toBe(true);
  drivers[1]!.complete();
});

it.each(["words", "failed", "late", "old server"])("reports first visible words without an app (%s)", async mode => {
  const relay = new PullRelay(), item = delivery();
  const reportFirstWords = vi.fn(() => { throw new Error("timing unavailable"); });
  Object.assign(relay, { reportFirstWords, firstWordsUntil: mode === "old server" ? undefined : 60_000 });
  if (mode === "late") item.receipt.acceptedAt = new Date(60_001).toISOString();
  relay.enqueue({ prompts: [item], stops: [] });
  const { driver } = await setup({ relay });
  await until(() => driver.prompts.length).toBe(1);
  driver.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thought" } });
  driver.emit({ ...chunk, parentToolId: "nested" });
  driver.emit({ ...chunk, content: { type: "text", text: "  " } });
  expect(reportFirstWords).not.toHaveBeenCalled();
  if (mode === "failed") driver.fail();
  else { driver.emit(chunk); driver.emit(chunk); driver.complete(); }
  await until(() => relay.calls.some(c => c.op === "outcome" && c.body.state === (mode === "failed" ? "failed" : "completed"))).toBe(true);
  if (mode === "words") expect(reportFirstWords).toHaveBeenCalledExactlyOnceWith(item.deliveryId);
  else expect(reportFirstWords).not.toHaveBeenCalled();
});

it("keeps provider acceptance separate from the inbox ACK and publishes it once", async () => {
  const relay = new PullRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  expect(relay.calls.filter(call => call.op === "outcome")).toEqual([]);
  for (let i = 0; i < 10; i++) f.driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } });
  await until(() => relay.calls.filter(call => call.op === "outcome" && call.body.state === "accepted").length).toBe(1);
  f.driver.complete();
  await until(() => relay.calls.filter(call => call.op === "outcome" && call.body.state === "completed").length).toBe(1);
});

it("saves quiet provider notices without accepting the prompt or failing its turn", async () => {
  const f = await setup();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await f.relay.receive({ t: "open", clientId: CLIENT_A });
  const item = delivery();
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  for (const noticeId of ["quiet-fixture-1", "quiet-fixture-2"]) {
    f.driver.emit({ sessionUpdate: "error_notice", noticeId, display: "quiet", severity: "error",
      message: "Routine status.", rawMessage: "Private provider detail token=fixture_raw_value" });
  }
  const outcomes = () => f.relay.calls.filter(call => call.op === "outcome");
  const savedNotices = async () => (await persisted(f.directory)).flatMap(session =>
    session.rows.map((row: { payload: string }) => JSON.parse(row.payload)).filter((row: { display?: string }) => row.display === "quiet"));
  await until(async () => (await savedNotices()).length).toBe(2);
  expect(await savedNotices()).toMatchObject([{ message: "Routine status." }, { message: "Routine status." }]);
  expect(JSON.stringify(await savedNotices())).not.toContain("rawMessage");
  const liveNotices = () => f.relay.bridge("AGENT_SESSION_UPDATE").flatMap(({ frame }) => frame.type === "AGENT_SESSION_UPDATE" &&
    frame.notification.update.sessionUpdate === "error_notice" ? [frame.notification.update] : []);
  await until(() => liveNotices().length).toBe(2);
  expect(JSON.stringify(liveNotices())).not.toContain("rawMessage");
  expect(warn.mock.calls.filter(([line]) => line === "[codex] Private provider detail token=[redacted]")).toHaveLength(1);
  expect(outcomes()).toEqual([]);
  f.driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } });
  await until(() => outcomes().map(call => call.body.state)).toEqual(["accepted"]);
  f.driver.complete();
  await until(() => outcomes().map(call => call.body.state)).toEqual(["accepted", "completed"]);
});

it("reports a turn's outcomes without re-pulling on every store edit (one pull per server signal)", async () => {
  const relay = new PullRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  const pulls = () => relay.calls.filter(call => call.op === "pull").length, before = pulls();
  for (let i = 0; i < 10; i++) f.driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } });
  await until(() => relay.calls.filter(call => call.op === "outcome" && call.body.state === "accepted").length).toBe(1);
  f.driver.complete();
  await until(() => relay.calls.filter(call => call.op === "outcome" && call.body.state === "completed").length).toBe(1);
  await new Promise(resolve => setTimeout(resolve, 50));
  // The turn's own store edits (accept, report, finish) cost no pulls; the long poll stays open for the next signal.
  expect(pulls() - before).toBe(0);
  expect(relay.waiting).toBeDefined();
});

it.each<[string, SessionUpdate]>([
  ["context snapshot", { sessionUpdate: "usage_update", size: 100, used: 20, categories: [] }],
  ["wake-up notice", { sessionUpdate: "wakeup_notice", noticeId: "wakeup", source: "loop_wakeup" }],
])("does not treat a delayed Claude %s as acceptance of the next prompt", async (_kind, update) => {
  const f = await setup({ agent: "claude" });
  const first = delivery(randomUUID(), "chat", "0", "1", "claude"), second = delivery(randomUUID(), "chat", "0", "2", "claude");
  f.relay.enqueue({ prompts: [first, second], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.complete();
  await until(() => f.driver.prompts.length).toBe(2);
  const accept = vi.spyOn(SessionStore.prototype, "acceptOutbox");
  try {
    f.driver.emit(update);
    // Driver event admission is synchronous; observing the spy needs no sleep or
    // race with the async journal writer. This reply belongs to the prior result.
    expect(accept).not.toHaveBeenCalled();
    f.driver.emit({ sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } });
    expect(accept).toHaveBeenCalledWith("chat", `outbox:${second.receipt.userMessageId}`);
    await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.userMessageId === second.receipt.userMessageId && call.body.state === "accepted")).toBe(true);
    f.driver.complete();
    await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.userMessageId === second.receipt.userMessageId && call.body.state === "completed")).toBe(true);
  } finally { accept.mockRestore(); }
});

it("settles a cold-start failure without a dispatch permit and saves a safe failure notice", async () => {
  const relay = new PullRelay(), driver = new FakeDriver();
  driver.open = async () => { throw new Error("private diagnostic must not appear"); };
  const f = await setup({ relay, driver });
  relay.enqueue({ prompts: [delivery()], stops: [] });
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(relay.calls.some(call => call.op === "begin")).toBe(false);
  await until(async () => (await persisted(f.directory))[0].rows.some((row: { kind: string }) => row.kind === "error_notice")).toBe(true);
  const disk = (await persisted(f.directory))[0];
  expect(disk.inbox[0].state).toBe("failed");
  expect(disk.rows.some((row: { payload: string }) => JSON.parse(row.payload).kind === "error_notice")).toBe(true);
  expect(JSON.stringify(disk)).not.toContain("private diagnostic");
  expect(driver.prompts).toHaveLength(0);
});

it("clears background and workflow state when a driver fails to open", async () => {
  const driver = new FakeDriver();
  const open = driver.open.bind(driver);
  driver.open = async input => {
    await open(input);
    driver.emit({ sessionUpdate: "background_tasks_update", tasks: [
      { taskId: "server", taskType: "local_bash", name: "Dev server", startedAt: 1, updatedAt: 1 },
    ], waiting: true, activity: null });
    driver.emit({ sessionUpdate: "workflow_progress_update", workflows: [
      { taskId: "workflow", name: "Verify", status: "running", startedAt: 1, updatedAt: 1, phases: [] },
    ] });
    throw new Error("open failed");
  };
  const { worker, relay } = await setup({ driver, agent: "claude" });
  relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "0", "1", "claude")], stops: [] });
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  const { agents } = worker as unknown as { agents: { chats: Map<string, unknown> } };
  expect(driver.disposed).toBe(true);
  expect(agents.chats.get("chat")).toMatchObject({ workflowRunning: undefined, background: undefined });
});

it.each(["open", "prompt"] as const)("keeps a failed %s outcome unreported until its notice is durable", async stage => {
  const relay = new PullRelay(), driver = new FakeDriver(), item = delivery(), write = defer();
  const storage = SessionStore.prototype as unknown as { save(data: SessionData): Promise<void> };
  const save = storage.save;
  let savingNotice = false, reported: SessionData | undefined;
  vi.spyOn(storage, "save").mockImplementation(async function(this: typeof storage, data) {
    if (data.rows.some(row => row.kind === "error_notice")) { savingNotice = true; await write.promise; }
    await save.call(this, data);
  });
  if (stage === "open") driver.open = async () => { throw new Error("private diagnostic must not appear"); };
  const f = await setup({ relay, driver });
  relay.onOutcome = async body => {
    if (body.state === "failed") reported = (await persisted(f.directory))[0];
    return { state: body.state };
  };
  try {
    relay.enqueue({ prompts: [item], stops: [] });
    if (stage === "prompt") { await until(() => driver.prompts.length).toBe(1); driver.fail(); }
    await until(() => savingNotice).toBe(true);
    const pulls = relay.calls.filter(call => call.op === "pull").length;
    await relay.receive({ t: "prompts" });
    // Join the reporting loop while the actual notice write is held. An
    // unrelated hint must not let the failed receipt overtake that write.
    await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "failed") ||
      relay.calls.filter(call => call.op === "pull").length > pulls).toBe(true);
    expect(relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(false);
    expect((await persisted(f.directory))[0].inbox[0].state).toBe(stage === "open" ? "queued" : "running");
    write.resolve();
    await until(() => reported).toBeDefined();
    expect(reported!.inbox[0]).toMatchObject({ userMessageId: item.receipt.userMessageId, state: "failed" });
    expect(reported!.rows.map(row => JSON.parse(row.payload))).toMatchObject([
      { id: item.receipt.userMessageId, kind: "text", role: "user" },
      { kind: "error_notice", turnFailure: { turnId: item.receipt.userMessageId } },
    ]);
    expect(JSON.stringify(reported)).not.toContain("private diagnostic");
  } finally { write.resolve(); }
});

it("keeps the provider's actionable failure instead of replacing it with a generic inbox notice", async () => {
  const f = await setup(), item = delivery();
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.emit({ sessionUpdate: "error_notice", noticeId: "provider-failure", severity: "error",
    message: "Pick another model.", turnFailure: { turnId: item.receipt.userMessageId, kind: "model-unavailable" }, at: Date.now() });
  f.driver.fail();
  await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  await until(() => f.relay.bridge("AGENT_SESSION_UPDATE").some(({ frame }) => frame.type === "AGENT_SESSION_UPDATE" &&
    frame.notification.update.sessionUpdate === "turn_state" && frame.notification.update.state === "failed")).toBe(true);
  const rows = (await persisted(f.directory))[0].rows.map((row: { payload: string }) => JSON.parse(row.payload));
  expect(rows.filter((row: { kind: string }) => row.kind === "error_notice")).toMatchObject([
    { message: "This model is unavailable for the provider account. Choose another model.",
      cloud: { source: "provider", reason: "model-unavailable" }, turnFailure: { kind: "model-unavailable" } },
  ]);
});

it("fences saved native work when worker authorization ends", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.onAck = async () => { throw Object.assign(new Error("Unauthorized"), { status: 401 }); };
  relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => relay.calls.some(call => call.op === "ack")).toBe(true);
  await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe("interrupted");
  expect(f.driver.prompts).toHaveLength(0);
  expect(f.driver.opened).toBeUndefined();
});

it.each([
  ["ended here", undefined], ["ended in an earlier version, which raised the number by itself", "1"],
] as const)("answers a chat again after worker authorization %s, and still honors Stop", async (_, saved) => {
  const first = await setup();
  first.relay.enqueue({ prompts: [delivery()], stops: [] });
  await until(() => first.driver.prompts.length).toBe(1);
  first.driver.complete();
  await until(() => first.relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  first.relay.onAck = async () => { throw Object.assign(new Error("Unauthorized"), { status: 401 }); };
  first.relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "0", "2")], stops: [] });
  await until(async () => (await persisted(first.directory))[0].inbox.at(-1).state).toBe("interrupted");
  await first.worker.flush();
  const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-again-")); directories.push(copy);
  await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
  if (saved) for (const file of (await readdir(join(copy, "sessions"))).filter(name => name.endsWith(".json"))) {
    const path = join(copy, "sessions", file);
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), deliveryEpoch: saved }));
  }

  // The control plane still counts from 0: nobody pressed Stop.
  const relay = new PullRelay(), next = delivery(randomUUID(), "chat", "0", "3");
  relay.enqueue({ prompts: [next], stops: [] });
  const again = await setup({ directory: copy, relay });
  await until(() => again.driver.prompts.length).toBe(1);
  again.driver.complete();
  const outcome = (item: Delivery) => relay.calls.find(call => call.op === "outcome" && call.body.userMessageId === item.receipt.userMessageId && call.body.state !== "accepted")?.body.state;
  await until(() => outcome(next)).toBe("completed");

  const late = delivery(randomUUID(), "chat", "0", "4");
  relay.enqueue({ prompts: [late], stops: [{ chatId: "chat", epoch: "1" }] });
  await until(() => outcome(late)).toBe("cancelled");
  relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "1", "5")], stops: [] });
  await until(() => again.driver.prompts.length).toBe(2);
});

/** One message in `old`, then the control plane refuses this machine's token and the workspace starts again with a new one. */
async function afterLostAccess() {
  const relay = new PullRelay(), f = await setup({ relay });
  relay.enqueue({ prompts: [delivery(randomUUID(), "old")], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  f.driver.complete();
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  await until(() => !!relay.waiting).toBe(true);
  const request = relay.promptRequest.bind(relay), fenced = vi.spyOn(Agents.prototype, "fenceOutbox");
  relay.promptRequest = async (op, body, signal) => {
    if (op === "pull") throw Object.assign(new Error("Unauthorized"), { status: 401 });
    return request(op, body, signal);
  };
  relay.enqueue({ prompts: [], stops: [] });
  await until(() => fenced.mock.calls.length).toBe(1);
  await fenced.mock.results[0]!.value;
  await f.worker.dispose();
  return f.directory;
}
/** Sends under the control plane's number for the chat and returns how it ended. */
async function ended(f: Awaited<ReturnType<typeof setup>>, chatId: string, epoch: string) {
  const item = delivery(randomUUID(), chatId, epoch, "2"), before = f.driver.prompts.length;
  const outcome = () => f.relay.calls.find(call => call.op === "outcome" && call.body.userMessageId === item.receipt.userMessageId)?.body.state;
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length > before || outcome() !== undefined).toBe(true);
  if (f.driver.prompts.length > before) f.driver.complete();
  await until(() => outcome()).toBeDefined();
  return outcome();
}
it("goes on in a chat after the machine lost its access and got a new one, though nobody stopped it", async () => {
  const directory = await afterLostAccess();
  expect((await persisted(directory))[0].deliveryEpoch ?? "0").toBe("0");
  const f = await setup({ directory });
  expect(await ended(f, "old", "0")).toBe("completed");
  expect(await ended(f, "new", "0")).toBe("completed");
});

it.each([
  ["interrupted when nobody stopped it", false, "interrupted", ["failed", undefined]],
  ["cancelled when a Stop came first", true, "cancelled", ["cancelled", "cancelled"]],
] as const)("saves and reports a running turn that lost access as %s", async (_, stopFirst, state, turn) => {
  const relay = new PullRelay(), f = await setup({ relay }), item = delivery();
  relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  await until(() => !!relay.waiting).toBe(true);
  const agents = (f.worker as unknown as { agents: Agents }).agents;
  if (stopFirst) {
    const held = defer(), interrupt = f.driver.interrupt.bind(f.driver);
    vi.spyOn(f.driver, "interrupt").mockImplementation(async () => { await held.promise; await interrupt(); });
    const stopping = agents.stopOutbox("chat", "1");
    await until(async () => (await persisted(f.directory))[0].inbox[0].cancelRequested).toBe(true);
    const fencing = agents.fenceOutbox(); held.resolve(); await stopping; await fencing;
  } else {
    const request = relay.promptRequest.bind(relay);
    relay.promptRequest = async (op, body, signal) => {
      if (op === "pull" || op === "outcome") throw Object.assign(new Error("Unauthorized"), { status: 401 });
      return request(op, body, signal);
    };
    relay.enqueue({ prompts: [], stops: [] });
  }
  await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe(state);
  await until(() => f.relay.bridge("AGENT_SESSION_UPDATE").flatMap(({ frame }) => frame.type === "AGENT_SESSION_UPDATE" &&
    frame.notification.update.sessionUpdate === "turn_state" ? [[frame.notification.update.state, frame.notification.update.stopReason]] : []).at(-1)).toEqual(turn);
  await f.worker.dispose();
  if (stopFirst) return;
  const again = await setup({ directory: f.directory });
  await until(() => again.relay.calls.find(call => call.op === "outcome")?.body).toMatchObject({ userMessageId: item.receipt.userMessageId, state });
  expect(again.driver.prompts).toHaveLength(0);
});

it("re-adopts the persisted execution after wake and confirms Stop on the original app route", async () => {
  const first = await setup(), item = delivery();
  first.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => first.driver.prompts.length).toBe(1);
  const execution = first.driver.opened!.sessionId;
  first.driver.complete();
  await until(() => first.relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
  // The outcome call precedes its durable report. Finish those writes before
  // cp enumerates a temporary file that an atomic rename can remove mid-copy.
  await first.worker.flush();
  const copy = await mkdtemp(join(tmpdir(), "zeros-outbox-wake-")); directories.push(copy);
  await cp(join(first.directory, "sessions"), join(copy, "sessions"), { recursive: true });
  const next = delivery(randomUUID(), "chat", "0", "2"), relay = new PullRelay();
  relay.enqueue({ prompts: [next], stops: [] });
  const recovered = await setup({ directory: copy, relay });
  await until(() => recovered.driver.prompts.length).toBe(1);
  expect(recovered.driver.opened).toMatchObject({ sessionId: execution, nativeSessionId: `native-${execution}` });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const cancel = browserFrame("AGENT_CANCEL", { agentId: "codex", chatId: "chat", sessionId: execution, executionId: execution });
  await relay.request(CLIENT_A, cancel);
  expect(relay.response(cancel.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { conversationId: "chat", state: "cancelled" } });
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "cancelled")).toBe(true);
  expect((await persisted(copy))[0].inbox.every((entry: { state: string }) => entry.state !== "queued" && entry.state !== "running")).toBe(true);
});

it("saves the stopped command when only a chat and epoch reach Claude", async () => {
  const sdk = harness(), item = delivery(randomUUID(), "chat", "0", "1", "claude");
  const f = await setup({ agent: "claude", createDriver: () => new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} }) });
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => sdk.queries.length).toBe(1);
  const query = sdk.queries[0]!, sent = await query.read();
  query.push({ type: "assistant", session_id: sent.session_id, message: { role: "assistant", content: [
    { type: "tool_use", name: "Bash", id: "test", input: { command: "pnpm test" } },
  ] } });
  const command = async () => (await persisted(f.directory))[0].rows.map((row: { payload: string }) => JSON.parse(row.payload))
    .find((row: { kind: string }) => row.kind === "tool");
  await until(command).toMatchObject({ status: "in_progress" });
  f.relay.enqueue({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
  await until(() => f.relay.calls.some(call => call.op === "stop-ack")).toBe(true);
  expect(await command()).toMatchObject({ status: "completed", rawInput: { command: "pnpm test" }, rawOutput: { _zerosToolCompletion: "stopped" } });
});

it("acknowledges Stop with no native work and leaves working activity idle", async () => {
  const f = await setup();
  f.relay.enqueue({ prompts: [], stops: [{ chatId: "never-opened", epoch: "1" }] });
  await until(() => f.relay.calls.some(call => call.op === "stop-ack")).toBe(true);
  expect(f.driver.opened).toBeUndefined();
  expect(f.relay.frames.some(frame => frame.t === "idle" && !frame.idle)).toBe(false);
});

it("does not acknowledge a Stop whose native interrupt failed, and retries the same fence", async () => {
  const f = await setup(), item = delivery();
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  const original = f.driver.interrupt.bind(f.driver);
  f.driver.interrupt = async () => { if (!f.driver.interrupts) { f.driver.interrupts++; throw new Error("fixture interrupt failure"); } await original(); };
  const batch = { prompts: [], stops: [{ chatId: "chat", epoch: "1" }] };
  f.relay.enqueue(batch);
  await until(() => f.driver.interrupts).toBe(1);
  expect(f.relay.calls.some(call => call.op === "stop-ack")).toBe(false);
  f.relay.enqueue(batch);
  await until(() => f.relay.calls.some(call => call.op === "stop-ack")).toBe(true);
  expect(f.driver.interrupts).toBe(2);
  await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe("cancelled");
});

it.each(["outbox revocation", "HTTP Stop batch"])("interrupts all affected chats before held persistence during %s", async boundary => {
  const relay = new PullRelay(), drivers: FakeDriver[] = [], held = defer(), entered = defer();
  const f = await setup({ relay, createDriver: () => { const driver = new FakeDriver(); drivers.push(driver); return driver; } });
  relay.enqueue({ prompts: [delivery(randomUUID(), "first"), delivery(randomUUID(), "first", "0", "2"), delivery(randomUUID(), "second")], stops: [] });
  // A precondition, not the behavior under test. Under a loaded CI runner the
  // second chat's first prompt arrived after the 1.5 s default (#933, #936).
  await expect.poll(() => drivers.map(driver => driver.prompts.length), { timeout: 15_000, interval: 5 }).toEqual([1, 1]);
  const stop = SessionStore.prototype.stopOutbox;
  vi.spyOn(SessionStore.prototype, "stopOutbox").mockImplementation(async function (this: SessionStore, chatId, epoch) {
    if (chatId === "first") { entered.resolve(); await held.promise; }
    return stop.call(this, chatId, epoch);
  });
  let stopping: Promise<void> | undefined;
  try {
    if (boundary === "outbox revocation") stopping = (f.worker as unknown as { agents: Agents }).agents.fenceOutbox();
    else relay.enqueue({ prompts: [], stops: [{ chatId: "first", epoch: "1" }, { chatId: "second", epoch: "1" }] });
    await entered.promise;
    expect(drivers.map(driver => driver.interrupts)).toEqual([1, 1]);
  } finally {
    held.resolve(); await stopping;
    if (boundary === "HTTP Stop batch") await until(() => relay.calls.filter(call => call.op === "stop-ack").length).toBe(2);
  }
});

it("fences control-plane follow-ups when an older desktop sends Stop over the bridge", async () => {
  const f = await setup(), item = delivery();
  f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  const execution = f.driver.opened!.sessionId;
  await f.relay.receive({ t: "open", clientId: CLIENT_A });
  const cancel = browserFrame("AGENT_CANCEL", { agentId: "codex", chatId: "chat", sessionId: execution, executionId: execution });
  await f.relay.request(CLIENT_A, cancel);
  expect(f.relay.calls.filter(call => call.op === "stop")).toEqual([{ op: "stop", body: { chatId: "chat", throughEpoch: "0", byPerson: true } }]);
  expect(f.relay.response(cancel.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { state: "cancelled" } });
  expect(f.driver.interrupts).toBe(1);
});

it("a durable Stop interrupts a turn sent by an older desktop exactly once", async () => {
  const f = await setup(); await f.relay.receive({ t: "open", clientId: CLIENT_A });
  const open = browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: config.workspace.checkoutPath });
  await f.relay.request(CLIENT_A, open);
  const execution = f.driver.opened!.sessionId;
  await f.relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "codex", chatId: "chat", sessionId: execution,
    userMessageId: "bridge-user", prompt: [{ type: "text", text: "ok" }] }));
  await until(() => f.driver.prompts.length).toBe(1);
  const batch = { prompts: [], stops: [{ chatId: "chat", epoch: "1" }] };
  f.relay.enqueue(batch);
  await until(() => f.relay.calls.some(call => call.op === "stop-ack")).toBe(true);
  expect(f.driver.interrupts).toBe(1);
  await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe("cancelled");
  f.relay.enqueue(batch);
  await until(() => f.relay.calls.filter(call => call.op === "stop-ack").length).toBe(2);
  expect(f.driver.interrupts).toBe(1);
});

it("an explicit user close fences the durable queue, while shutdown never sends a new Stop", async () => {
  const f = await setup(), item = delivery(); f.relay.enqueue({ prompts: [item], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  await f.relay.receive({ t: "open", clientId: CLIENT_A });
  await f.relay.request(CLIENT_A, browserFrame("AGENT_CLOSE_SESSION", { agentId: "codex", chatId: "chat",
    sessionId: f.driver.opened!.sessionId, userStop: true }));
  expect(f.relay.calls.filter(call => call.op === "stop")).toHaveLength(1);
  const other = await setup(); await other.worker.dispose();
  expect(other.relay.calls.some(call => call.op === "stop")).toBe(false);
});

it.each(["codex", "claude", "cursor"] as const)("preserves the right result when a %s read races an HTTP Stop", async agent => {
  const f = await setup({ agent }), result = defer<"delivered">();
  f.driver.steerResult = result.promise;
  f.relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "0", "1", agent)], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  const second = delivery(randomUUID(), "chat", "0", "2", agent);
  f.relay.enqueue({ prompts: [{ ...second, payload: { ...second.payload, mode: "steer" } } as Delivery], stops: [] });
  await until(() => f.driver.steers.length).toBe(1);
  f.relay.enqueue({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
  await until(async () => (await persisted(f.directory))[0].inbox[1].cancelRequested).toBe(true);
  result.resolve("delivered");
  await until(async () => (await persisted(f.directory))[0].inbox[1].state).toBe(agent === "codex" ? "completed" : "cancelled");
  expect(f.driver.steers).toHaveLength(1);
  expect(f.driver.prompts).toHaveLength(1);
});

/** A chat whose turn waits for the person's approval, with a follow-up on its way. */
async function askedDuring(agent: "codex" | "claude" | "cursor", when: "before the hand-over" | "during the hand-over") {
  const relay = new PullRelay(), dispatch = defer<unknown>(), f = await setup({ relay, agent, interactions: true });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  relay.enqueue({ prompts: [delivery(randomUUID(), "chat", "0", "1", agent)], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  const card = () => f.driver.opened!.onPermission!({ sessionId: f.driver.opened!.sessionId, nativeRequestId: "card", toolCall: { toolCallId: "card", title: "Run", kind: "execute", status: "pending" },
    options: [{ optionId: "allow_once", name: "Allow", kind: "allow_once" }] });
  const second = delivery(randomUUID(), "chat", "0", "2", agent), begins = () => relay.calls.filter(call => call.op === "begin" && call.body.userMessageId === second.receipt.userMessageId).length;
  const waiting = async () => (await persisted(f.directory))[0].inbox[1];
  const follow = () => relay.enqueue({ prompts: [{ ...second, payload: { ...second.payload, mode: "steer" } } as Delivery], stops: [] });
  let asked: ReturnType<typeof card>;
  if (when === "before the hand-over") {
    asked = card(); await until(() => relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
    follow(); await until(async () => (await waiting())?.outbox.acknowledged).toBe(true);
  } else {
    relay.onBegin = () => dispatch.promise; follow(); await until(begins).toBe(1);
    asked = card(); await until(() => relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
    dispatch.resolve({ dispatch: true, state: "dispatching" }); await until(async () => (await waiting()).state).toBe("queued");
  }
  expect(f.driver.steers).toHaveLength(0);
  return { ...f, begins, waiting, answer: async () => {
    const { frame } = relay.bridge("AGENT_PERMISSION_REQUEST")[0]!; if (frame.type !== "AGENT_PERMISSION_REQUEST") throw new Error("Missing approval request");
    await relay.request(CLIENT_A, browserFrame("AGENT_PERMISSION_RESPONSE", { chatId: "chat", executionId: f.driver.opened!.sessionId,
      permissionId: frame.permissionId, response: { outcome: { outcome: "selected", optionId: "allow_once" } } }));
    await expect(asked).resolves.toMatchObject({ outcome: { outcome: "selected" } });
  } };
}
/** Longer than an unwanted hand-over takes. */
const settles = () => new Promise(resolve => setTimeout(resolve, 100));

it("hands a message that came during an open approval to Claude as soon as that is answered", async () => {
  const f = await askedDuring("claude", "before the hand-over");
  expect(f.begins()).toBe(0); await f.answer();
  await until(() => f.driver.steers.length).toBe(1); await until(async () => (await f.waiting()).state).toBe("completed");
  expect(f.begins()).toBe(1); expect(f.driver.prompts).toHaveLength(1); f.driver.complete();
});

it("hands a message over only once in a turn: an approval that opens meanwhile leaves it to the next one", async () => {
  const f = await askedDuring("claude", "during the hand-over");
  await f.answer(); await settles();
  expect(f.begins()).toBe(1); expect(f.driver.steers).toHaveLength(0);
  f.driver.complete(); await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.steers).toHaveLength(0); f.driver.complete();
});

it.each(["codex", "cursor"] as const)("leaves a message that came during an open approval to %s's next turn", async agent => {
  const f = await askedDuring(agent, "before the hand-over");
  await f.answer(); await settles();
  expect(f.begins()).toBe(0); expect(f.driver.steers).toHaveLength(0);
  f.driver.complete(); await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.steers).toHaveLength(0); f.driver.complete();
});

it.each(["delivered", "queued"] as const)("durably steers an active turn, retaining a %s provider response without a second attempt", async outcome => {
  const f = await setup(), first = delivery();
  f.driver.steerResult = outcome;
  f.relay.enqueue({ prompts: [first], stops: [] });
  await until(() => f.driver.prompts.length).toBe(1);
  const second = delivery(randomUUID(), "chat", "0", "2");
  f.relay.enqueue({ prompts: [{ ...second, payload: { ...second.payload, mode: "steer" } } as Delivery], stops: [] });
  await until(() => f.driver.steers.length).toBe(1);
  // Every message that asks to be read now, from the app or through the API, is a Send now.
  expect(f.driver.steerOptions).toEqual([{ sendNow: true }]);
  expect(f.driver.prompts).toHaveLength(1);
  if (outcome === "delivered") {
    await until(() => f.relay.calls.some(call => call.op === "outcome" && call.body.userMessageId === second.receipt.userMessageId && call.body.state === "completed")).toBe(true);
    f.driver.complete();
  } else {
    f.driver.complete();
    await until(() => f.driver.prompts.length).toBe(2);
    f.driver.complete();
  }
  expect(f.driver.steers).toHaveLength(1);
});


it("dispatches a first HTTP Plan prompt with its frozen mode before opening a native driver", async () => {
  const relay = new PullRelay(), item = delivery();
  Object.assign(item.payload, { permissionMode: "plan" }); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay, interactions: true });
  await until(() => f.driver.prompts.length).toBe(1);
  expect(f.driver.opened).toMatchObject({ modeId: "read-only" });
  expect((await persisted(f.directory))[0].inbox[0].outbox).toMatchObject({ permissionMode: "plan" });
  f.driver.complete();
});

it("preserves a frozen first-send Plan mode when selection changes during dispatch approval", async () => {
  const relay = new PullRelay(), item = delivery(), begin = defer<unknown>(), driver = new FakeDriver();
  Object.assign(item.payload, { permissionMode: "plan" });
  relay.enqueue({ prompts: [item], stops: [] }); relay.onBegin = () => begin.promise;
  const dispatched: Array<string | undefined> = [], prompt = driver.prompt.bind(driver);
  vi.spyOn(driver, "prompt").mockImplementation(content => {
    dispatched.push(driver.modes.at(-1) ?? driver.opened?.modeId); return prompt(content);
  });
  const f = await setup({ relay, driver, interactions: true });
  try {
    await until(() => relay.calls.some(call => call.op === "begin")).toBe(true);
    const executionId = (await persisted(f.directory))[0].executionId;
    await relay.receive({ t: "open", clientId: CLIENT_A });
    const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", executionId, sessionId: executionId, modeId: "full-access" });
    await relay.request(CLIENT_A, mode);
    expect(relay.response(mode.id)).toMatchObject({ type: "AGENT_MODE_CHANGED", modeId: "full-access" });
    expect(driver.prompts).toHaveLength(0);
    begin.resolve({ dispatch: true, state: "dispatching" });
    await until(() => driver.prompts.length).toBe(1);
    expect(dispatched).toEqual(["read-only"]);
    driver.complete();
  } finally { begin.resolve({ dispatch: false, state: "cancelled" }); }
});

it("runs and records the bounded mode for frozen modes managed Codex policy blocks, and refuses switching to them", async () => {
  const relay = new PullRelay(), first = delivery(), second = delivery(randomUUID(), "chat", "0", "2"), driver = new FakeDriver();
  for (const item of [first, second]) Object.assign(item.payload, { permissionMode: "bypass" });
  relay.enqueue({ prompts: [first, second], stops: [] });
  Object.assign(driver, { effectiveMode: (mode: string) => mode === "full-access" ? "read-only" : mode });
  // Like the Codex driver: a busy route's switch is refused by setMode itself.
  const apply = driver.setMode.bind(driver);
  vi.spyOn(driver, "setMode").mockImplementation(async mode => {
    if (mode === "full-access") throw new WorkspaceError("invalid-params", "Your organization's Codex policy does not allow the \"full-access\" permission mode.");
    return apply(mode);
  });
  const f = await setup({ relay, driver, interactions: true });
  // Both queued turns (the second reusing the same driver) run in the
  // bounded mode and record it, instead of failing or saving Full access.
  await until(() => driver.prompts.length).toBe(1);
  driver.complete();
  await until(() => driver.prompts.length).toBe(2);
  expect(driver.modes).toEqual(["read-only", "read-only"]);
  expect((await persisted(f.directory))[0].chat).toMatchObject({ permissionMode: "plan", lastModeId: "read-only" });
  driver.complete();
  const executionId = (await persisted(f.directory))[0].executionId;
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", executionId, sessionId: executionId, modeId: "full-access" });
  await relay.request(CLIENT_A, mode);
  expect(relay.response(mode.id)).not.toMatchObject({ type: "AGENT_MODE_CHANGED" });
  expect(JSON.stringify(relay.response(mode.id))).toContain("organization's Codex policy");
});

it("keeps steering into the running turn after a mode switch managed policy refuses", async () => {
  const relay = new PullRelay(), first = delivery(), driver = new FakeDriver();
  Object.assign(first.payload, { permissionMode: "bypass" }); relay.enqueue({ prompts: [first], stops: [] });
  const apply = driver.setMode.bind(driver);
  vi.spyOn(driver, "setMode").mockImplementation(async mode => {
    if (mode === "read-only") throw new WorkspaceError("invalid-params", "Your organization's Codex policy does not allow the \"read-only\" permission mode.");
    return apply(mode);
  });
  const f = await setup({ relay, driver, interactions: true });
  await until(() => driver.prompts.length).toBe(1);
  const executionId = (await persisted(f.directory))[0].executionId;
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", executionId, sessionId: executionId, modeId: "read-only" });
  await relay.request(CLIENT_A, mode);
  expect(relay.response(mode.id)).toMatchObject({ type: "AGENT_ERROR" });
  // The refused switch changed nothing, so a Full-access follow-up still steers.
  const second = delivery(randomUUID(), "chat", "0", "2");
  Object.assign(second.payload, { mode: "steer", permissionMode: "bypass" });
  relay.enqueue({ prompts: [second], stops: [] });
  await until(() => driver.steers.length).toBe(1);
  expect(driver.prompts).toHaveLength(1);
  driver.complete();
});

it("steers a follow-up that arrived while a refused mode switch was still pending", async () => {
  const relay = new PullRelay(), first = delivery(), driver = new FakeDriver(), held = defer();
  Object.assign(first.payload, { permissionMode: "bypass" }); relay.enqueue({ prompts: [first], stops: [] });
  const resumes = vi.spyOn(Agents.prototype, "resumeOutbox");
  let pending = false, resumesWhenPending = 0;
  const apply = driver.setMode.bind(driver);
  vi.spyOn(driver, "setMode").mockImplementation(async mode => {
    if (mode !== "read-only") return apply(mode);
    pending = true; resumesWhenPending = resumes.mock.calls.length;
    await held.promise;
    throw new WorkspaceError("invalid-params", "Your organization's Codex policy does not allow the \"read-only\" permission mode.");
  });
  const f = await setup({ relay, driver, interactions: true });
  await until(() => driver.prompts.length).toBe(1);
  const executionId = (await persisted(f.directory))[0].executionId;
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const mode = browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", executionId, sessionId: executionId, modeId: "read-only" });
  const switching = relay.request(CLIENT_A, mode);
  await until(() => pending).toBe(true);
  const second = delivery(randomUUID(), "chat", "0", "2");
  Object.assign(second.payload, { mode: "steer", permissionMode: "bypass" });
  relay.enqueue({ prompts: [second], stops: [] });
  // Signals, not sleeps: the follow-up is saved and its own resumeOutbox ran
  // while setMode was still held, so it could not steer then.
  await until(async () => JSON.stringify((await persisted(f.directory))[0].inbox ?? []).includes(second.receipt.userMessageId)).toBe(true);
  await until(() => resumes.mock.calls.length > resumesWhenPending).toBe(true);
  expect(driver.steers).toHaveLength(0);
  const resumesBeforeRefusal = resumes.mock.calls.length;
  held.resolve();
  await switching;
  expect(resumes.mock.calls.length).toBeGreaterThan(resumesBeforeRefusal);
  await until(() => driver.steers.length).toBe(1);
  expect(driver.prompts).toHaveLength(1);
  driver.complete();
});

it("refuses an explicit persisted Plan prompt when interactions were not negotiated", async () => {
  const relay = new PullRelay(), item = delivery();
  Object.assign(item.payload, { permissionMode: "plan" }); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "failed")).toBe(true);
  expect(f.driver.opened).toBeUndefined(); expect(f.driver.prompts).toHaveLength(0);
  expect((await persisted(f.directory))[0].inbox[0].error).toContain("Plan mode");
});

it("waits for an older mode change before admitting the frozen Plan turn", async () => {
  const relay = new PullRelay(), item = delivery(), begin = defer<unknown>(), modeGate = defer(), snapshotted = defer(), driver = new FakeDriver();
  Object.assign(item.payload, { permissionMode: "plan" }); relay.enqueue({ prompts: [item], stops: [] }); relay.onBegin = () => begin.promise;
  let modeEntered = false;
  vi.spyOn(driver, "setMode").mockImplementation(async mode => {
    if (mode === "full-access") { modeEntered = true; await modeGate.promise; }
    driver.modes.push(mode);
  });
  const capture = TurnService.prototype.begin;
  vi.spyOn(TurnService.prototype, "begin").mockImplementation(async function (this: TurnService, ...args) {
    const result = await capture.apply(this, args); snapshotted.resolve(); return result;
  });
  const f = await setup({ relay, driver, interactions: true });
  try {
    await until(() => relay.calls.some(call => call.op === "begin")).toBe(true);
    const executionId = (await persisted(f.directory))[0].executionId;
    await relay.receive({ t: "open", clientId: CLIENT_A });
    const change = relay.request(CLIENT_A, browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", executionId, sessionId: executionId, modeId: "full-access" }));
    await until(() => modeEntered).toBe(true);
    begin.resolve({ dispatch: true, state: "dispatching" }); await snapshotted.promise;
    expect(driver.prompts).toHaveLength(0);
    modeGate.resolve(); await change;
    await until(() => driver.prompts.length).toBe(1);
    expect(driver.modes).toEqual(["full-access", "read-only"]); driver.complete();
  } finally { modeGate.resolve(); begin.resolve({ dispatch: false, state: "cancelled" }); }
});

it("does not dispatch after Stop wins while the final native mode is applying", async () => {
  const relay = new PullRelay(), item = delivery(), modeGate = defer(), driver = new FakeDriver();
  Object.assign(item.payload, { permissionMode: "plan" }); relay.enqueue({ prompts: [item], stops: [] });
  let entered = false;
  vi.spyOn(driver, "setMode").mockImplementation(async () => { entered = true; await modeGate.promise; });
  const f = await setup({ relay, driver, interactions: true });
  try {
    await until(() => entered).toBe(true);
    relay.enqueue({ prompts: [], stops: [{ chatId: "chat", epoch: "1" }] });
    await relay.receive({ t: "prompts" });
    await until(async () => (await persisted(f.directory))[0].deliveryEpoch).toBe("1");
    modeGate.resolve();
    await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "cancelled")).toBe(true);
    expect(driver.prompts).toHaveLength(0);
  } finally { modeGate.resolve(); }
});

it("queues a differing-mode HTTP steer without changing the running turn's mode", async () => {
  const relay = new PullRelay(), first = delivery(), second = delivery(randomUUID(), "chat", "0", "2");
  Object.assign(first.payload, { permissionMode: "bypass" });
  Object.assign(second.payload, { permissionMode: "plan", mode: "steer" });
  relay.enqueue({ prompts: [first], stops: [] });
  const f = await setup({ relay, interactions: true });
  await until(() => f.driver.prompts.length).toBe(1);
  relay.enqueue({ prompts: [second], stops: [] });
  await until(() => relay.calls.filter(call => call.op === "ack").length).toBe(2);
  expect(f.driver.opened).toMatchObject({ modeId: "full-access" }); expect(f.driver.modes).toEqual(["full-access"]); expect(f.driver.steers).toHaveLength(0);
  f.driver.complete(); await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.modes).toEqual(["full-access", "read-only"]); f.driver.complete();
});

it.each(["explicit", "native"])("queues a frozen Plan steer after a %s switch changed the running mode", async source => {
  const relay = new PullRelay(), first = delivery(), second = delivery(randomUUID(), "chat", "0", "2");
  Object.assign(first.payload, { permissionMode: "plan" });
  Object.assign(second.payload, { permissionMode: "plan", mode: "steer" });
  relay.enqueue({ prompts: [first], stops: [] });
  const f = await setup({ relay, interactions: true });
  await until(() => f.driver.prompts.length).toBe(1);
  if (source === "explicit") {
    await relay.receive({ t: "open", clientId: CLIENT_A });
    await relay.request(CLIENT_A, browserFrame("AGENT_SET_MODE", { agentId: "codex", chatId: "chat", sessionId: f.driver.opened!.sessionId,
      executionId: f.driver.opened!.sessionId, modeId: "full-access" }));
  } else f.driver.emit({ sessionUpdate: "current_mode_update", currentModeId: "full-access" });
  await until(async () => (await persisted(f.directory))[0].chat.permissionMode).toBe("danger");
  relay.enqueue({ prompts: [second], stops: [] });
  await until(async () => (await persisted(f.directory))[0].inbox[1]?.outbox?.acknowledged).toBe(true);
  await until(() => !!relay.waiting).toBe(true);
  expect(f.driver.steers).toHaveLength(0);
  f.driver.complete(); await until(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.modes.at(-1)).toBe("read-only"); f.driver.complete();
});

it("rechecks a frozen Plan steer after a held dispatch approval", async () => {
  const relay = new PullRelay(), first = delivery(), second = delivery(randomUUID(), "chat", "0", "2"), gate = defer<unknown>();
  Object.assign(first.payload, { permissionMode: "plan" });
  Object.assign(second.payload, { permissionMode: "plan", mode: "steer" });
  relay.enqueue({ prompts: [first], stops: [] });
  const f = await setup({ relay, interactions: true });
  await until(() => f.driver.prompts.length).toBe(1);
  relay.onBegin = () => gate.promise;
  try {
    relay.enqueue({ prompts: [second], stops: [] });
    await until(() => relay.calls.filter(call => call.op === "begin").length).toBe(2);
    f.driver.emit({ sessionUpdate: "current_mode_update", currentModeId: "full-access" });
    gate.resolve({ dispatch: true, state: "dispatching" });
    await until(async () => (await persisted(f.directory))[0].inbox[1].state).toBe("queued");
    expect(f.driver.steers).toHaveLength(0);
    f.driver.complete(); await until(() => f.driver.prompts.length).toBe(2);
    expect(f.driver.modes.at(-1)).toBe("read-only"); f.driver.complete();
  } finally { gate.resolve({ dispatch: true, state: "dispatching" }); }
});

it("expires pending HTTP input through Stop so queued successors never dispatch", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout"), relay = new PullRelay(), first = delivery(), second = delivery(randomUUID(), "chat", "0", "2");
  relay.enqueue({ prompts: [first], stops: [] });
  const f = await setup({ relay, interactions: true });
  await until(() => f.driver.prompts.length).toBe(1);
  const response = f.driver.opened!.onQuestion!({ sessionId: f.driver.opened!.sessionId, questionId: "http-question", nativeRequestId: "http-native", toolCallId: "http-tool",
    source: "native_rpc", blocking: true, questions: [{ id: "ask", prompt: "Continue?", options: [], allowOther: true }] });
  await until(async () => (await persisted(f.directory))[0].pendingInteractions?.length).toBe(1);
  relay.enqueue({ prompts: [second], stops: [] });
  await until(() => relay.calls.filter(call => call.op === "ack").length).toBe(2);
  const timeout = timers.mock.calls.find(([, ms]) => typeof ms === "number" && ms > 899_000 && ms <= 900_000)?.[0] as () => void;
  expect(timeout).toBeTypeOf("function"); timeout();
  await expect(response).resolves.toMatchObject({ outcome: { outcome: "dismissed" } });
  await until(async () => (await persisted(f.directory))[0].inbox.map((entry: { state: string }) => entry.state)).toEqual(["cancelled", "cancelled"]);
  await until(() => relay.calls.filter(call => call.op === "outcome" && call.body.state === "cancelled").length).toBe(2);
  expect(relay.calls.some(call => call.op === "stop")).toBe(true);
  expect(f.driver.prompts).toHaveLength(1); expect(f.driver.interrupts).toBe(1);
  timers.mockRestore();
});

it("interrupts unanswered native input before a held control-plane Stop can release queued work", async () => {
  const timers = vi.spyOn(globalThis, "setTimeout"), relay = new PullRelay(), stop = defer<unknown>();
  relay.onStop = () => stop.promise;
  const first = delivery(), second = delivery(randomUUID(), "chat", "0", "2");
  relay.enqueue({ prompts: [first], stops: [] });
  const f = await setup({ relay, interactions: true });
  try {
    await until(() => f.driver.prompts.length).toBe(1);
    const response = f.driver.opened!.onQuestion!({ sessionId: f.driver.opened!.sessionId, questionId: "held", nativeRequestId: "held", toolCallId: "held",
      source: "native_rpc", blocking: true, questions: [{ id: "ask", prompt: "Continue?", options: [], allowOther: true }] });
    await until(async () => (await persisted(f.directory))[0].pendingInteractions?.length).toBe(1);
    relay.enqueue({ prompts: [second], stops: [] });
    await until(async () => (await persisted(f.directory))[0].inbox[1]?.outbox?.acknowledged).toBe(true);
    const busyReports = relay.frames.filter(frame => frame.t === "idle" && !frame.idle).length;
    const timeout = timers.mock.calls.find(([, ms]) => typeof ms === "number" && ms > 899_000 && ms <= 900_000)![0] as () => void;
    timeout(); await response;
    await until(() => relay.calls.some(call => call.op === "stop")).toBe(true);
    await until(async () => (await persisted(f.directory))[0].inbox[0].state).toBe("cancelled");
    expect(f.driver.interrupts).toBe(1); expect(f.driver.prompts).toHaveLength(1);
    expect(relay.frames.filter(frame => frame.t === "idle" && !frame.idle)).toHaveLength(busyReports);
    stop.resolve({ chatId: "chat", epoch: "1" });
    await until(async () => (await persisted(f.directory))[0].inbox[1].state).toBe("cancelled");
    expect(f.driver.prompts).toHaveLength(1);
  } finally { stop.resolve({ chatId: "chat", epoch: "1" }); }
});

it("applies chat edits after the reply's prompts and acknowledges each with its row in history; unknown chats wait", async () => {
  const f = await setup();
  await until(() => !!f.relay.waiting).toBe(true);
  const acks = () => f.relay.frames.flatMap(frame => frame.t === "history" && frame.chatEditAcks ? [{ acks: frame.chatEditAcks, chats: frame.chats?.map(chat => chat.id) }] : []);
  f.relay.enqueue({ prompts: [delivery(randomUUID(), "created")], stops: [],
    chatEdits: [{ chatId: "created", version: "1", title: "From the API" }, { chatId: "unknown", version: "1", archived: true }] } as unknown as Batch);
  await until(() => acks().length).toBe(1);
  expect(acks()).toEqual([{ acks: [{ chatId: "created", version: "1" }], chats: ["created"] }]);
  const { store } = f.worker as unknown as { store: SessionStore };
  expect(store.metadata("created")!.chat).toMatchObject({ title: "From the API", archived: false });
  expect(store.metadata("unknown")).toBeUndefined();
  f.driver.complete();
  const pulls = f.relay.calls.filter(call => call.op === "pull").length;
  f.relay.enqueue({ prompts: [], stops: [], chatEdits: [{ chatId: "created", version: "1", title: "Replayed" }, { chatId: "created", version: "2", archived: true }] } as unknown as Batch);
  // The replayed version is acknowledged again, changing nothing; then version 2.
  await until(() => acks().at(-1)?.acks[0]?.version).toBe("2");
  // Both may coalesce into one frame: acknowledging 2 also covers 1.
  for (const entry of acks().slice(1)) expect(["1", "2"]).toContain(entry.acks[0]!.version);
  expect(acks().every(entry => entry.chats?.[0] === "created")).toBe(true);
  expect(store.metadata("created")!.chat).toMatchObject({ title: "From the API", archived: true });
  // An edit this worker cannot apply yet counts as an empty reply for the poll guard.
  for (let i = 0; i < 4; i++) f.relay.enqueue({ prompts: [], stops: [], chatEdits: [{ chatId: "unknown", version: "1", archived: true }] } as unknown as Batch);
  const started = Date.now();
  await until(() => f.relay.calls.filter(call => call.op === "pull").length).toBeGreaterThanOrEqual(pulls + 5);
  expect(Date.now() - started).toBeGreaterThanOrEqual(700);
});

it("R1 push-signals-v1: an accepted pushSignals config long-polls 60 s; without it the pull keeps 25 s", async () => {
  const legacy = await setup();
  await until(() => legacy.relay.calls.some(call => call.op === "pull" && call.body.waitMs > 0)).toBe(true);
  expect(legacy.relay.calls.filter(call => call.op === "pull" && call.body.waitMs > 0).at(-1)!.body.waitMs).toBe(25_000);
  const relay = new PullRelay();
  const f = await setup({ relay });
  await relay.receive({ ...config, promptOutbox: 1, pushSignals: 1, loginRevision: "1" });
  // The waiting pull is replaced once the config is accepted.
  relay.enqueue({ prompts: [], stops: [] });
  await until(() => relay.calls.filter(call => call.op === "pull" && call.body.waitMs === 60_000).length).toBeGreaterThan(0);
  expect(f.worker).toBeDefined();
});

// These tests freeze the notification clock while the worker persists real transcript writes.
class TranscriptRelay extends PullRelay {
  private nextFrame = defer();

  override async send(frame: Parameters<FakeRelay["send"]>[0]) {
    const sent = await super.send(frame);
    if (sent) {
      this.nextFrame.resolve();
      this.nextFrame = defer();
    }
    return sent;
  }

  async untilSent(done: () => boolean) {
    while (!done()) await this.nextFrame.promise;
  }
}

const chunk = { sessionUpdate: "agent_message_chunk", messageId: "answer", content: { type: "text", text: "ok" } } as const;

it("announces streamed transcript changes at most every 250 ms per chat, ending with the latest", async () => {
  const relay = new TranscriptRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  const notices = () => f.relay.bridge("DB_CHANGED").map(entry => entry.frame as unknown as { kinds: string[]; chatIds?: string[] })
    .filter(frame => frame.kinds.length === 1 && frame.kinds[0] === "messages");
  const updates = () => f.relay.bridge("AGENT_SESSION_UPDATE").length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const before = notices().length, updatesBefore = updates();
    for (let i = 0; i < 50; i++) f.driver.emit(chunk);
    // Each chunk is recorded before its live update is broadcast, so the 50th update means every change is in.
    await relay.untilSent(() => updates() - updatesBefore >= 50);
    expect(notices().length - before).toBe(1);
    // The rest of the burst waits out the whole window, then is announced once, naming the chat.
    await vi.advanceTimersByTimeAsync(249);
    expect(notices().length - before).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(notices().length - before).toBe(2);
    expect(notices().at(-1)!.chatIds).toEqual(["chat"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notices().length - before).toBe(2);
  } finally { vi.useRealTimers(); }
  f.driver.complete();
});

it("does not announce a deleted chat's transcript again after its deletion", async () => {
  const relay = new TranscriptRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const updates = () => f.relay.bridge("AGENT_SESSION_UPDATE").length;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const updatesBefore = updates();
    for (let i = 0; i < 20; i++) f.driver.emit(chunk);
    await relay.untilSent(() => updates() - updatesBefore >= 20);
    // A trailing notice is now pending; deleting the chat announces it, so that notice must not follow.
    const remove = browserFrame("WORKSPACE_REQUEST", { op: "chats.delete", params: { id: "chat" } });
    void relay.request(CLIENT_A, remove);
    await relay.untilSent(() => !!relay.response(remove.id));
    await vi.advanceTimersByTimeAsync(1000);
    // Count from the deletion notice itself, so a notice sent while deletion cleanup ran is not missed.
    const changes = relay.bridge("DB_CHANGED").map(entry => entry.frame as unknown as { kinds: string[]; chatDeletions?: string[] });
    const deletion = changes.findIndex(frame => frame.chatDeletions);
    expect(deletion).toBeGreaterThanOrEqual(0);
    expect(changes.slice(deletion + 1).filter(frame => frame.kinds.length === 1 && frame.kinds[0] === "messages")).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("still announces the transcript when the notice that covered it fails to send", async () => {
  const relay = new TranscriptRelay(), item = delivery(); relay.enqueue({ prompts: [item], stops: [] });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const notices = () => f.relay.bridge("DB_CHANGED").map(entry => entry.frame as unknown as { kinds: string[] })
    .filter(frame => frame.kinds.length === 1 && frame.kinds[0] === "messages");
  const updates = () => f.relay.bridge("AGENT_SESSION_UPDATE").length;
  // The deletion notice is lost on a socket error that leaves the connection open.
  const send = relay.send.bind(relay);
  let dropped = 0;
  vi.spyOn(relay, "send").mockImplementation(async frame => {
    if (frame.t === "frame" && (frame.frame as { chatDeletions?: unknown }).chatDeletions) { dropped++; return false; }
    return send(frame);
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const updatesBefore = updates();
    for (let i = 0; i < 20; i++) f.driver.emit(chunk);
    await relay.untilSent(() => updates() - updatesBefore >= 20);
    const remove = browserFrame("WORKSPACE_REQUEST", { op: "chats.delete", params: { id: "chat" } });
    void relay.request(CLIENT_A, remove);
    await relay.untilSent(() => !!relay.response(remove.id));
    expect(dropped).toBe(1);
    const atDeletion = notices().length;
    await vi.advanceTimersByTimeAsync(250);
    // The paced transcript notice it cancelled still goes out. (The chat list recovers a lost deletion through its
    // change numbers: the next chat change or reconnect finds the gap.)
    expect(notices().length).toBe(atDeletion + 1);
  } finally { vi.useRealTimers(); }
});

it("prompt-begin-ack-v1: begins an offered delivery after saving it, with no ack", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.enqueue({ prompts: [item], stops: [], beginAcks: true });
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  expect(relay.calls.some(call => call.op === "ack")).toBe(false);
  expect(relay.calls.find(call => call.op === "begin")!.body).toMatchObject({ userMessageId: item.receipt.userMessageId, deliveryId: item.deliveryId });
  expect((await persisted(f.directory))[0].inbox[0]).toMatchObject({ state: "running", outbox: { acknowledged: true } });
  f.driver.complete();
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
});

it("prompt-begin-ack-v1: acks, then begins once more, when a control plane without it refuses the begin", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.enqueue({ prompts: [item], stops: [], beginAcks: true });
  let refused = 0;
  relay.onBegin = async () => {
    if (!relay.calls.some(call => call.op === "ack")) { refused++; throw Object.assign(new Error("Persist the message before dispatch"), { status: 409 }); }
    return { dispatch: true, state: "dispatching" };
  };
  const f = await setup({ relay });
  await until(() => f.driver.prompts.length).toBe(1);
  expect(refused).toBe(1);
  expect(relay.calls.filter(call => call.op === "ack" || call.op === "begin").map(call => call.op)).toEqual(["begin", "ack", "begin"]);
  f.driver.complete();
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "completed")).toBe(true);
});

it("prompt-begin-ack-v1: a delivery the fallback ack finds cancelled never reaches the provider", async () => {
  const relay = new PullRelay(), item = delivery();
  relay.enqueue({ prompts: [item], stops: [], beginAcks: true });
  relay.onBegin = async () => { throw Object.assign(new Error("Persist the message before dispatch"), { status: 409 }); };
  relay.onAck = async () => ({ state: "cancelled" });
  const f = await setup({ relay });
  await until(() => relay.calls.some(call => call.op === "ack")).toBe(true);
  await until(() => relay.calls.some(call => call.op === "outcome" && call.body.state === "cancelled")).toBe(true);
  expect(relay.calls.filter(call => call.op === "begin")).toHaveLength(1);
  expect(f.driver.prompts).toHaveLength(0);
});

it.each(["claude", "cursor"] as const)("admits only the configured %s Bot turn and delivers solely via its live private grant", async agentId => {
  const f = await repositoryFixture(), chatId = randomUUID();
  const relay = Object.assign(new PullRelay(), { botReply: vi.fn(async () => {}), botSource: vi.fn(async () => ({})) });
  const drivers: FakeDriver[] = [];
  const setupRunner = vi.fn(async () => { throw new Error("Unexpected setup"); });
  const worker = new CloudWorker({ directory: f.state, transport: relay, homeDirectory: f.directory, setupRunner,
    prepareCheckout: async () => ({ createdBranch: true }), workspaceServices: { watch: false },
    drivers: { [agentId]: () => { const d = new FakeDriver(); drivers.push(d); return d; } } });
  workers.push(worker); worker.start();
  const bound = { ...config, workspace: { ...f.scope.workspace, setup: "echo unexpected" }, promptOutbox: 1, agentInteractions: 1,
    api: { url: "https://api.example.test", token: "zw2a_" + "a".repeat(43) }, localCommands: 1, notifyUser: 1,
    mcpServers: [{ id: randomUUID(), name: "external", transport: "http", url: "https://mcp.example.test", auth: "none" }],
    botParent: { chatId, fast: false }, agents: { [agentId]: { apiKey: "fixture-parent-agent" } } };
  await relay.receive(bound);
  await relay.receive({ t: "open", clientId: CLIENT_A });
  await relay.request(CLIENT_A, browserFrame("AGENT_NEW_SESSION", { chatId, agentId, cwd: f.scope.key }));
  await relay.request(CLIENT_A, browserFrame("WORKSPACE_REQUEST", { op: "files.list", params: {} }));
  expect(relay.bridge()).toEqual([]);
  const first = delivery(randomUUID(), chatId, "0", "1", "claude");
  first.payload.prompt[0].text = JSON.stringify({ instructions: "Inspect tests", message: "What failed?" });
  Object.assign(first.payload, { agentId, model: agentId === "cursor" ? "default" : "claude-haiku-4-5", permissionMode: "plan" });
  const wrong = delivery(randomUUID(), randomUUID(), "0", "1", "claude");
  Object.assign(wrong.payload, { agentId, permissionMode: "plan" });
  const elevated = delivery(randomUUID(), chatId, "0", "1", "claude");
  Object.assign(elevated.payload, { agentId, permissionMode: "bypass" });
  const malformed = delivery(randomUUID(), chatId, "0", "1", "claude");
  Object.assign(malformed.payload, { agentId, permissionMode: "plan" });
  const codex = delivery(randomUUID(), chatId);
  Object.assign(codex.payload, { permissionMode: "plan", prompt: first.payload.prompt });
  relay.enqueue({ prompts: [wrong, elevated, malformed, codex, first], stops: [] });
  await expect.poll(() => drivers[0]?.prompts.length, { timeout: 3000 }).toBe(1);
  expect(relay.calls.filter(x => x.op === "outcome" && x.body.state === "failed")).toHaveLength(4);
  expect(drivers[0]!.prompts[0]).toEqual(first.payload.prompt);
  const opened = drivers[0]!.opened!;
  expect(opened).toMatchObject({ botParent: true, modeId: "plan", fast: false });
  if (agentId === "cursor") expect(opened.botReplyReminder).toBeUndefined();
  expect(opened.cwd).not.toBe(f.root);
  for (const key of ["zerosEnvironment", "application", "gitEnvironment", "onPermission"]) expect(opened).not.toHaveProperty(key);
  expect(setupRunner).not.toHaveBeenCalled();
  expect(Object.keys(opened.mcpServers!)).toEqual(["zeros_workspace"]);
  const server = opened.mcpServers!.zeros_workspace;
  const client = new Client({ name: "bot-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
    expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(["ListProjectFiles", "ReadProjectFile", "ReplyToOwner"]);
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
    expect((await call("CallWorkspaceTool", { operation: "workspace.create" })).isError).toBe(true);
    expect((await call("ListProjects", {})).isError).toBe(true);
    expect(JSON.stringify(await call("ListProjectFiles", {}))).toContain("readme.txt");
    expect(JSON.stringify(await call("ReadProjectFile", { repository: "fixture/repo", path: "readme.txt" }))).toContain("initial");
    expect(relay.botSource).not.toHaveBeenCalled();
    expect((await call("ReplyToOwner", { text: "fake", chatId })).isError).toBe(true);
    expect(relay.botReply).not.toHaveBeenCalled();
    const answer = { text: "Ready", file: { name: "report.md", markdown: "# Evidence" } };
    await Promise.all([call("ReplyToOwner", answer), call("ReplyToOwner", answer)]);
    expect(relay.botReply).toHaveBeenCalledExactlyOnceWith({ ...answer, chatId, userMessageId: first.payload.userMessageId,
      deliveryId: first.deliveryId }, expect.any(AbortSignal));
    expect((await call("ReplyToOwner", { text: "different" })).isError).toBe(true);
    drivers[0]!.complete();
    await expect.poll(() => relay.calls.some(x => x.op === "outcome" && x.body.state === "completed")).toBe(true);
    const next = delivery(randomUUID(), chatId, "0", "2", "claude");
    next.payload.prompt[0].text = JSON.stringify({ instructions: null, message: "Check again" });
    Object.assign(next.payload, { agentId, model: first.payload.model, permissionMode: "plan" });
    relay.enqueue({ prompts: [next], stops: [] });
    await expect.poll(() => drivers[1]?.prompts.length).toBe(1);
    expect(drivers[1]?.opened?.mcpServers?.zeros_workspace.url).not.toBe(server.url);
    await expect(call("ReplyToOwner", answer)).rejects.toThrow();
    expect(relay.botReply).toHaveBeenCalledTimes(1);
    const nextClient = new Client({ name: "bot-follow-up", version: "1" });
    const fresh = drivers[1]!.opened!.mcpServers!.zeros_workspace;
    try {
      await nextClient.connect(new StreamableHTTPClientTransport(new URL(fresh.url), { requestInit: { headers: fresh.headers } }));
      relay.enqueue({ prompts: [], stops: [{ chatId, epoch: "1" }] });
      await expect.poll(() => relay.calls.some(x => x.op === "stop-ack")).toBe(true);
      await expect(nextClient.callTool({ name: "ReplyToOwner", arguments: { text: "Late reply" } })).rejects.toThrow();
      expect(relay.botReply).toHaveBeenCalledTimes(1);
    } finally { await nextClient.close(); }
    await expect(relay.receive({ ...bound, botParent: undefined })).rejects.toThrow();
  } finally { await client.close(); }
});

it.each(["shared", "codex", "multiple", "no delivery"] as const)("refuses a %s parent configuration before provider or checkout setup", async kind => {
  const relay = Object.assign(new PullRelay(), { botReply: vi.fn(async () => {}) });
  const directory = await mkdtemp(join(tmpdir(), "zeros-parent-"));
  directories.push(directory);
  const prepareCheckout = vi.fn(async () => {});
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout });
  workers.push(worker); worker.start();
  await expect(relay.receive({ ...config, botParent: { chatId: randomUUID(), fast: false }, agentInteractions: 1,
    ...(kind === "shared" ? { actingUser: 1 } : {}), ...(kind === "no delivery" ? {} : { promptOutbox: 1 }),
    agents: kind === "codex" ? config.agents : { cursor: { apiKey: "fixture" }, ...(kind === "multiple" ? config.agents : {}) } }))
    .rejects.toThrow();
  expect(prepareCheckout).not.toHaveBeenCalled();
});

const botHome = {
  ...config, workspace: { ...config.workspace, repository: "bot", checkoutPath: "/home/user/bot", branch: "bot", baseBranch: "bot", repositories: [] },
  botParent: { chatId: randomUUID(), fast: false, projectless: true }, promptOutbox: 1, agentInteractions: 1,
  agents: { claude: { apiKey: "fixture-parent-agent" } },
};

it("runs a projectless Bot turn without checkout, setup, Git or GitHub credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-projectless-"));
  directories.push(directory);
  const prepare = parent.prepareBotHome, home = join(directory, "bot");
  const prepared = vi.spyOn(parent, "prepareBotHome").mockImplementation(() => prepare(home));
  const broker = vi.spyOn(GithubBroker.prototype, "start"), gitIdentity = vi.spyOn(identity, "configureGitIdentity");
  const unexpected = vi.fn(async (): Promise<never> => { throw new Error("Unexpected repository operation"); });
  const projectId = randomUUID(), repository = "fixture/repo", revision = "a".repeat(40);
  const relay = Object.assign(new PullRelay(), { botReply: vi.fn(async () => {}),
    botSource: vi.fn(async () => ({ repository, revision, paths: ["README.md"], total: 1 })) });
  const driver = new FakeDriver();
  const worker = new CloudWorker({ directory, transport: relay, homeDirectory: directory, drivers: { claude: () => driver },
    prepareCheckout: unexpected, cloneCheckout: unexpected, setupRunner: unexpected, workspaceServices: { run: unexpected } });
  workers.push(worker); worker.start();
  await relay.receive(botHome);
  await relay.receive({ ...botHome, loginRevision: "1" });
  expect(prepared).toHaveBeenCalledWith("/home/user/bot");
  expect(await readdir(home)).toEqual([]);
  const chatId = botHome.botParent.chatId, first = delivery(randomUUID(), chatId, "0", "1", "claude");
  first.payload.prompt[0].text = JSON.stringify({ instructions: null, message: "What does the project do?" });
  Object.assign(first.payload, { permissionMode: "plan", model: "claude-haiku-4-5" });
  relay.enqueue({ prompts: [first], stops: [] });
  await until(() => driver.prompts.length).toBe(1);
  expect(driver.opened).toMatchObject({ botParent: "projectless", modeId: "plan" });
  const server = driver.opened!.mcpServers!.zeros_workspace;
  const client = new Client({ name: "bot-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["ListProjects", "ListProjectFiles", "ReadProjectFile", "ReplyToOwner"]);
    const turn = { chatId, userMessageId: first.payload.userMessageId, deliveryId: first.deliveryId };
    const answer = { text: "Done", results: [{ kind: "git", repository, revision }] };
    const reply = () => client.callTool({ name: "ReplyToOwner", arguments: answer });
    expect((await reply()).isError).toBe(true);
    expect(relay.botReply).not.toHaveBeenCalled();
    expect((await client.callTool({ name: "ListProjectFiles", arguments: { projectId, repository } })).isError).toBe(false);
    expect(relay.botSource).toHaveBeenCalledWith({ ...turn, query: { kind: "files", projectId, repository } }, expect.any(AbortSignal));
    expect((await reply()).isError).toBe(false);
    expect(relay.botReply).toHaveBeenCalledWith({ ...turn, ...answer }, expect.any(AbortSignal));
    driver.complete();
    await until(() => relay.calls.some(call => call.op === "outcome")).toBe(true);
    expect(unexpected).not.toHaveBeenCalled();
    expect(broker).not.toHaveBeenCalled();
    expect(gitIdentity).not.toHaveBeenCalled();
    await expect(relay.receive({ ...botHome, workspace: config.workspace, botParent: { chatId, fast: false } })).rejects.toThrow();
  } finally { await client.close(); }
});

it("refuses a projectless binding without a source transport", async () => {
  const relay = Object.assign(new PullRelay(), { botReply: vi.fn(async () => {}) });
  const directory = await mkdtemp(join(tmpdir(), "zeros-projectless-"));
  directories.push(directory);
  const worker = new CloudWorker({ directory, transport: relay });
  workers.push(worker); worker.start();
  await expect(relay.receive(botHome)).rejects.toThrow(/source/i);
});

const ownerReply = { text: "Juniper", file: { name: "leaf.md", markdown: "Fernleaf" } };

async function claudeBotTurn() {
  const directory = await mkdtemp(join(tmpdir(), "zeros-bot-stop-"));
  directories.push(directory);
  const prepare = parent.prepareBotHome;
  vi.spyOn(parent, "prepareBotHome").mockImplementation(() => prepare(join(directory, "bot")));
  const relay = Object.assign(new PullRelay(), { botReply: vi.fn(async () => {}), botSource: vi.fn(async () => ({})) });
  const sdk = harness(), logs: string[] = [];
  const worker = new CloudWorker({ directory, transport: relay, homeDirectory: directory, log: line => logs.push(line),
    drivers: { claude: () => new ClaudeDriver({ query: sdk.query, executable: "/fixture/claude", environment: {} }) } });
  workers.push(worker); worker.start();
  await relay.receive(botHome);
  const chatId = botHome.botParent.chatId, item = delivery(randomUUID(), chatId, "0", "1", "claude");
  item.payload.prompt[0].text = JSON.stringify({ instructions: null,
    message: "Remember Juniper. Invent one eight-letter word. Put it only in a Markdown file named leaf.md. Reply with only Juniper." });
  Object.assign(item.payload, { permissionMode: "plan", model: "claude-haiku-4-5", effort: undefined });
  relay.enqueue({ prompts: [item], stops: [] });
  await until(() => sdk.queries.length).toBe(1);
  const query = sdk.queries[0]!, sent = await query.read(), options = query.args.options;
  const hook = options.hooks?.Stop?.[0]?.hooks[0];
  if (!hook) throw new Error("Missing Bot Stop hook");
  const stop = (active = false, signal = new AbortController().signal) => hook({ hook_event_name: "Stop",
    session_id: sent.session_id!, cwd: directory, transcript_path: "", stop_hook_active: active }, undefined, { signal });
  const server = options.mcpServers!.zeros_workspace;
  if (server.type !== "http") throw new Error("Missing Bot tools");
  const client = new Client({ name: "bot-test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers: server.headers } }));
  const outcome = (state: string) => until(() => relay.calls.some(x => x.op === "outcome" && x.body.state === state)).toBe(true);
  const finish = async () => {
    query.push(result(sent.uuid, { session_id: sent.session_id }));
    await outcome("completed");
  };
  return { relay, query, chatId, item, stop, finish, outcome, worker, client, sent,
    lines: () => logs.filter(line => line.startsWith("[bot] reply=")),
    reply: (args: Record<string, unknown> = ownerReply) => client.callTool({ name: "ReplyToOwner", arguments: args }) };
}

it("reminds a Bot after private text and delivers one answer and attachment in the same turn", async () => {
  const turn = await claudeBotTurn();
  try {
    turn.query.push({ type: "assistant", message: { content: [{ type: "text", text: "Private draft" }] }, session_id: turn.sent.session_id });
    await tick();
    expect(await turn.stop(true)).toEqual({});
    expect(await turn.stop(false, AbortSignal.abort())).toEqual({});
    expect(await turn.stop()).toEqual({ decision: "block", reason: "The owner hasn't received an answer. Send it now with ReplyToOwner." });
    expect(turn.relay.botReply).not.toHaveBeenCalled();
    expect((await turn.reply()).isError).toBe(false);
    expect(await turn.stop()).toEqual({});
    await turn.finish();
    expect(turn.relay.botReply).toHaveBeenCalledExactlyOnceWith({ ...ownerReply, chatId: turn.chatId,
      deliveryId: turn.item.deliveryId, userMessageId: turn.item.payload.userMessageId }, expect.any(AbortSignal));
    expect(turn.relay.calls.filter(c => c.op === "begin")).toHaveLength(1);
    expect(turn.lines()).toEqual([]);
  } finally { await turn.client.close(); }
});

it.each(["no_reply_call", "invalid_arguments", "delivery_unconfirmed"])("records one closed reason after an ignored reminder (%s)", async reason => {
  const turn = await claudeBotTurn();
  try {
    if (reason === "invalid_arguments") expect((await turn.reply({ text: "private", file: { content: "private" } })).isError).toBe(true);
    if (reason === "delivery_unconfirmed") {
      turn.relay.botReply.mockRejectedValueOnce(new Error("private"));
      expect((await turn.reply()).isError).toBe(true);
    }
    expect(await turn.stop()).toMatchObject({ decision: "block" });
    expect(await turn.stop(true)).toEqual({});
    expect(await turn.stop()).toEqual({});
    await turn.finish();
    expect(turn.relay.botReply).toHaveBeenCalledTimes(reason === "delivery_unconfirmed" ? 1 : 0);
    expect(turn.lines()).toEqual([`[bot] reply=${reason} reminder=used`]);
  } finally { await turn.client.close(); }
});

it("allows correcting a Bot attachment before delivery and never reminds after success", async () => {
  const turn = await claudeBotTurn();
  try {
    const bad = await turn.reply({ text: "Juniper", file: { name: "leaf.md", content: "private" } });
    expect(bad.content).toMatchObject([{ text: expect.stringMatching(/content.*file\.markdown/) }]);
    expect((await turn.reply()).isError).toBe(false);
    expect(await turn.stop()).toEqual({});
    await turn.finish();
    expect(turn.relay.botReply).toHaveBeenCalledTimes(1);
    expect(turn.lines()).toEqual([]);
  } finally { await turn.client.close(); }
});

it("retires the Bot grant when the owner stops during a reminder", async () => {
  const turn = await claudeBotTurn();
  try {
    expect(await turn.stop()).toMatchObject({ decision: "block" });
    turn.relay.enqueue({ prompts: [], stops: [{ chatId: turn.chatId, epoch: "1" }] });
    await turn.outcome("cancelled");
    expect(await turn.stop()).toEqual({});
    await expect(turn.reply()).rejects.toThrow();
    expect(turn.relay.botReply).not.toHaveBeenCalled();
  } finally { await turn.client.close(); }
});

it.each(["authentication_failed", "rate_limit", "api_error"])("never reminds on a Bot provider failure (%s)", async error => {
  const turn = await claudeBotTurn();
  try {
    turn.query.push({ type: "assistant", error, message: { content: [] }, session_id: turn.sent.session_id });
    await tick();
    expect(await turn.stop()).toEqual({});
    turn.query.fail(new Error("private"));
    await turn.outcome("failed");
    expect(turn.lines()).toEqual(["[bot] reply=no_reply_call reminder=unused"]);
    expect(turn.relay.botReply).not.toHaveBeenCalled();
  } finally { await turn.client.close(); }
});

it.each(["limit", "shutdown"])("does not remind after a blocked Bot turn (%s)", async reason => {
  const turn = await claudeBotTurn();
  try {
    if (reason === "limit") {
      turn.query.push({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } });
      await tick();
    } else await turn.worker.dispose();
    expect(await turn.stop()).toEqual({});
    expect(turn.relay.botReply).not.toHaveBeenCalled();
  } finally { await turn.client.close(); }
});

it("reports real progress for the current delivery without counting questions or each word", async () => {
  const relay = new PullRelay(), item = delivery(), reportAgentProgress = vi.fn();
  Object.assign(relay, { reportAgentProgress });
  relay.enqueue({ prompts: [item], stops: [] });
  const { driver } = await setup({ relay });
  await until(() => driver.prompts.length).toBe(1);
  driver.emit({ sessionUpdate: "tool_call", toolCallId: "question", title: "Waiting", kind: "question" });
  driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "question", status: "completed" });
  driver.emit({ ...chunk, content: { type: "text", text: "  " } });
  expect(reportAgentProgress).not.toHaveBeenCalled();
  driver.emit({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  driver.emit(chunk);
  driver.emit(chunk);
  expect(reportAgentProgress).toHaveBeenCalledExactlyOnceWith(item.deliveryId);
  driver.complete();
});

it("samples words, tool activity and command output at most once a minute", async () => {
  const relay = new PullRelay(), item = delivery(), reportAgentProgress = vi.fn();
  Object.assign(relay, { reportAgentProgress });
  relay.enqueue({ prompts: [item], stops: [] });
  const { driver } = await setup({ relay });
  await until(() => driver.prompts.length).toBe(1);
  const at = Math.floor(performance.now()), clock = vi.spyOn(performance, "now").mockReturnValue(at);
  try {
    driver.emit(chunk);
    clock.mockReturnValue(at + 59_999);
    driver.emit(chunk);
    expect(reportAgentProgress).toHaveBeenCalledExactlyOnceWith(item.deliveryId);
    clock.mockReturnValue(at + 60_000);
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "run", title: "Test", status: "in_progress" });
    clock.mockReturnValue(at + 120_000);
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", rawOutput: "test output" });
    clock.mockReturnValue(at + 180_000);
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed" });
    expect(reportAgentProgress.mock.calls).toEqual(Array(4).fill([item.deliveryId]));
  } finally { clock.mockRestore(); driver.complete(); }
});

it("counts a silent job only for its own live delivery with a tool open, sharing the minute with words", async () => {
  const relay = new PullRelay(), item = delivery(), reportAgentProgress = vi.fn();
  Object.assign(relay, { reportAgentProgress });
  relay.enqueue({ prompts: [item], stops: [] });
  const { worker, driver } = await setup({ relay });
  await until(() => driver.prompts.length).toBe(1);
  const agents = (worker as unknown as { agents: Agents }).agents;
  const chat = item.payload.chatId, at = performance.now(), clock = vi.spyOn(performance, "now").mockReturnValue(at);
  try {
    expect(agents.programTurn(chat)).toBe(item.deliveryId);
    agents.busyCommand(chat, item.deliveryId);
    expect(reportAgentProgress).not.toHaveBeenCalled();
    driver.emit({ sessionUpdate: "tool_call", toolCallId: "build", title: "Build", status: "in_progress" });
    expect(reportAgentProgress).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(at + 35 * 60_000);
    agents.busyCommand("other", item.deliveryId);
    agents.busyCommand(chat, "older");
    expect(reportAgentProgress).toHaveBeenCalledTimes(1);
    agents.busyCommand(chat, item.deliveryId);
    driver.emit(chunk);
    expect(reportAgentProgress.mock.calls).toEqual([[item.deliveryId], [item.deliveryId]]);
    driver.emit({ sessionUpdate: "tool_call_update", toolCallId: "build", status: "completed" });
    clock.mockReturnValue(at + 36 * 60_000);
    agents.busyCommand(chat, item.deliveryId);
    expect(reportAgentProgress).toHaveBeenCalledTimes(2);
    driver.complete();
    await until(() => agents.programTurn(chat)).toBeUndefined();
  } finally { clock.mockRestore(); }
});
