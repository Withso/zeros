import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { CLOUD_ANSWER_RECEIPTS_FEATURE, CLOUD_PLAN_REVIEW_FEATURE, type CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import type { Agents } from "../agents";
import { CLOUD_INPUT_TIMEOUT_MS } from "../drivers/shared/native-input";
import { SessionStore } from "../sessions/session-store";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(directory: string, interactions = true, acting = false, onError?: ConstructorParameters<typeof CloudWorker>[0]["onError"]) {
  const relay = new FakeRelay(), driver = new FakeDriver();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, onError,
    ...(acting ? { runtimeResume: { instanceId: randomUUID() } } : {}),
    drivers: { claude: () => driver } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, ...(interactions ? { agentInteractions: 1 as const } : {}),
    ...(acting ? { actingUser: 1 as const } : {}),
    agents: { claude: { oauthToken: "offline-review-placeholder" } } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const { agents, store } = worker as unknown as { agents: Agents; store: SessionStore };
  agents.setOutboxDispatch(async () => true);
  return { worker, relay, driver, agents, store };
}

async function fixture(plan = false, captureTimeout?: (fire: () => void) => void) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-answer-delivery-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const { worker, relay, driver, agents, store } = await start(directory);
  const opening = browserFrame("AGENT_NEW_SESSION", { agentId: "claude", chatId: "chat", cwd: config.workspace.checkoutPath,
    env: { ZEROS_PERMISSION_MODE: "plan" } });
  await relay.request(CLIENT_A, opening);
  const created = relay.response(opening.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
  expect(created).toMatchObject({ type: "AGENT_SESSION_CREATED" });
  const executionId = created.session.sessionId;
  if (plan) {
    const choose = browserFrame("AGENT_SET_MODE", { agentId: "claude", chatId: "chat", sessionId: executionId, executionId, modeId: "plan" });
    await relay.request(CLIENT_A, choose);
    expect(relay.response(choose.id)).toMatchObject({ type: "AGENT_MODE_CHANGED", modeId: "plan" });
  }
  await relay.request(CLIENT_A, browserFrame("AGENT_PROMPT", { agentId: "claude", chatId: "chat", sessionId: executionId,
    executionId, userMessageId: "initial", prompt: [{ type: "text", text: "Draft a plan" }] }));
  await expect.poll(() => driver.prompts.length).toBe(1);
  const timer = globalThis.setTimeout;
  const timeout = captureTimeout && vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay && delay > CLOUD_INPUT_TIMEOUT_MS - 100 && delay <= CLOUD_INPUT_TIMEOUT_MS)
      captureTimeout(() => callback(...args));
    return timer(callback, delay, ...args);
  });
  const native = driver.opened!.onPermission!({ sessionId: executionId, nativeRequestId: "native",
    toolCall: plan ? { toolCallId: "gate", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "Add a login test" } }
      : { toolCallId: "gate", title: "Run command", kind: "execute" },
    options: [{ optionId: "allow", name: "Approve", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
  timeout?.mockRestore();
  await expect.poll(() => relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  const request = relay.bridge("AGENT_PERMISSION_REQUEST")[0].frame as Extract<BridgeMessage, { type: "AGENT_PERMISSION_REQUEST" }>;
  const permissionId = request.permissionId;
  const answer = (optionId = "allow", id = permissionId) => browserFrame("AGENT_PERMISSION_RESPONSE", {
    chatId: "chat", executionId, permissionId: id, response: { outcome: { outcome: "selected", optionId } },
  });
  const readPlanRow = async () => {
    const folder = join(directory, "sessions"), name = (await readdir(folder)).find(file => file.endsWith(".json"))!;
    const saved = JSON.parse(await readFile(join(folder, name), "utf8"));
    return saved.rows.map((row: { payload: string }) => JSON.parse(row.payload)).find((message: { toolCallId?: string }) => message.toolCallId === "gate");
  };
  return { worker, driver, relay, agents, store, native, directory, executionId, permissionId, answer, readPlanRow };
}

function reviewDelivery(id: string, chatId = "chat", decision: "approve" | "reject" = "approve"): CloudV2PromptDelivery {
  const userMessageId = randomUUID();
  return { deliveryId: randomUUID(),
    payload: { chatId, userMessageId, agentId: "claude", startedAt: Date.now(), mode: "prompt",
      prompt: [{ type: "text", text: "Approved the plan" }], planReview: { id, decision } },
    receipt: { workspaceId: WORKSPACE_ID, chatId, userMessageId, epoch: "0", sequence: "1",
      acceptedAt: new Date(0).toISOString(), workspaceState: "running" },
  };
}

it("acknowledges only a durably committed permission answer and replays that receipt on retry", async () => {
  const f = await fixture();
  const bad = f.answer("unlisted");
  await f.relay.request(CLIENT_A, bad);
  expect(f.relay.response(bad.id)).toMatchObject({ type: "AGENT_ERROR" });
  const stale = f.answer("allow", "renamed-card");
  await f.relay.request(CLIENT_A, stale);
  const approval = f.answer();
  await f.relay.request(CLIENT_A, approval);
  expect(await f.native).toMatchObject({ outcome: { outcome: "selected", optionId: "allow" } });
  expect(await f.readPlanRow()).toMatchObject({ status: "completed" });
  const retry = f.answer();
  await f.relay.receive({ t: "open", clientId: CLIENT_B });
  await f.relay.request(CLIENT_B, retry);
  f.driver.complete();
  expect(f.relay.response(stale.id)).toMatchObject({ type: "AGENT_ERROR" });
  expect(f.relay.response(approval.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { accepted: true } });
  expect(f.relay.response(retry.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { accepted: true } });
});

it("preserves an undecided plan across workspace sleep and worker restart", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  await f.native;
  const restored = await SessionStore.open(join(f.directory, "sessions"), WORKSPACE_KEY);
  expect(restored.snapshot("chat")?.messages).toContainEqual(expect.objectContaining({
    kind: "tool", toolCallId: "gate", status: "pending",
    rawInput: { plan: "Add a login test" }, rawOutput: { zerosPlanReview: f.permissionId },
  }));
});

it("dismisses an unowned parked plan with a reason when acting is enabled", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory, true, true);
  expect(w.store.hasParkedPlan("chat")).toBe(false);
  expect(await f.readPlanRow()).toMatchObject({ status: "failed", rawOutput: {
    zerosInputDismissal: "Dismissed because this plan was created before individual execution was enabled. Request a new plan to review it.",
  } });
  await expect(w.agents.receiveOutbox({ ...reviewDelivery(f.permissionId), senderUserId: randomUUID() })).rejects.toThrow("no longer waiting");
});

it("becomes ready and reports storage failure if a Creator plan could not be dismissed", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  vi.spyOn(SessionStore.prototype, "dismissCreatorPlans").mockRejectedValueOnce(new Error("synthetic session storage failure"));
  const onError = vi.fn();
  const w = await start(f.directory, true, true, onError);
  expect(onError.mock.calls).toEqual([["storage"]]);
  expect(w.relay.bridge("ENGINE_READY")).toHaveLength(1);
  expect(w.store.hasParkedPlan("chat")).toBe(true);
});

it("advertises answer receipts and runs ordinary prompts with an older control-plane configuration", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory, false);
  const [ready] = w.relay.bridge("ENGINE_READY");
  expect(ready.frame).toMatchObject({ capabilities: expect.arrayContaining([CLOUD_ANSWER_RECEIPTS_FEATURE]) });
  expect(ready.frame).not.toMatchObject({ capabilities: expect.arrayContaining([CLOUD_PLAN_REVIEW_FEATURE]) });
  await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId))).rejects.toThrow("Invalid Cloud plan review action");
  const { payload: { planReview: _review, ...payload }, ...delivery } = reviewDelivery(f.permissionId, "regular-chat");
  const entry = await w.agents.receiveOutbox({ ...delivery, payload: { ...payload, prompt: [{ type: "text", text: "Follow-up" }] } });
  await w.store.acknowledgeOutbox(payload.chatId, entry.requestId, "inboxed");
  w.agents.resumeOutbox(payload.chatId);
  await expect.poll(() => w.driver.prompts).toEqual([[{ type: "text", text: "Follow-up" }]]);
  w.driver.complete();
  await expect.poll(() => w.store.receipt(payload.chatId, entry.requestId)?.state).toBe("completed");
});

it.each(["approve", "reject"] as const)("applies a parked %s only to the exact review after restart", async decision => {
  const f = await fixture(true);
  await f.worker.dispose();
  await f.native;
  const w = await start(f.directory);
  expect(w.relay.bridge("ENGINE_READY")[0].frame).toMatchObject({
    capabilities: expect.arrayContaining([CLOUD_PLAN_REVIEW_FEATURE]),
  });
  await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId, "another-chat"))).rejects.toThrow("no longer waiting");
  await expect(w.agents.receiveOutbox(reviewDelivery(randomUUID()))).rejects.toThrow("no longer waiting");
  expect(w.store.metadata("another-chat")).toBeUndefined();
  expect(w.store.metadata("chat")?.chat?.permissionMode).toBe("plan");
  expect(w.driver.modes).toEqual([]);
  const action = reviewDelivery(f.permissionId, "chat", decision);
  const deliver = async (item: CloudV2PromptDelivery) => {
    const entry = await w.agents.receiveOutbox(item);
    await w.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
    w.agents.resumeOutbox("chat");
    return entry.requestId;
  };
  const requestId = await deliver(action);
  await expect.poll(() => w.driver.prompts.length).toBe(1);
  expect(w.driver.modes).toEqual([decision === "approve" ? "bypass" : "plan"]);
  expect(w.driver.prompts[0][0]).toMatchObject({ type: "text",
    text: expect.stringContaining(decision === "approve" ? "Add a login test" : "Stay in Plan mode") });
  expect(w.store.hasParkedPlan("chat")).toBe(false);
  w.driver.complete();
  await expect.poll(() => w.store.receipt("chat", requestId)?.state).toBe("completed");
  await deliver({ ...action, deliveryId: randomUUID() });
  await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId))).rejects.toThrow("no longer waiting");
  expect(w.driver.prompts).toHaveLength(1);
});

it("fences a parked review on explicit Stop and retains the durable dismissal across restart", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  await w.agents.stopOutbox("chat", "1");
  expect(await f.readPlanRow()).toMatchObject({ status: "failed", rawOutput: { zerosInputDismissal: "dismissed when the turn stopped" } });
  await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId))).rejects.toThrow("no longer waiting");
  expect(w.driver.opened).toBeUndefined();
});

it("refuses a parked review after a follow-up is claimed", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  const { payload: { planReview: _review, ...payload }, ...delivery } = reviewDelivery(f.permissionId);
  const entry = await w.agents.receiveOutbox({ ...delivery, payload });
  await w.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
  w.agents.resumeOutbox("chat");
  await expect.poll(() => w.driver.prompts.length).toBe(1);
  expect(await f.readPlanRow()).toMatchObject({ status: "failed" });
  await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId))).rejects.toThrow("no longer waiting");
  w.driver.complete();
});

it("dismisses the parked review on a mode change and never revives it on return to Plan", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  const opening = browserFrame("AGENT_LOAD_SESSION", { agentId: "claude", chatId: "chat", sessionId: f.executionId,
    executionId: f.executionId, cwd: config.workspace.checkoutPath });
  await w.relay.request(CLIENT_A, opening);
  for (const modeId of ["bypass", "plan"] as const) {
    const change = browserFrame("AGENT_SET_MODE", { chatId: "chat", agentId: "claude", executionId: f.executionId, sessionId: f.executionId, modeId });
    await w.relay.request(CLIENT_A, change);
    expect(w.relay.response(change.id)).toMatchObject({ type: "AGENT_MODE_CHANGED", modeId });
    await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId))).rejects.toThrow("no longer waiting");
  }
  expect(await f.readPlanRow()).toMatchObject({ status: "failed" });
});

it("keeps the parked review when the requested mode is invalid", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  const identity = { agentId: "claude", chatId: "chat", sessionId: f.executionId, executionId: f.executionId };
  await w.relay.request(CLIENT_A, browserFrame("AGENT_LOAD_SESSION", { ...identity, cwd: config.workspace.checkoutPath }));
  const change = browserFrame("AGENT_SET_MODE", { ...identity, modeId: "unsupported" });
  await w.relay.request(CLIENT_A, change);
  expect(w.relay.response(change.id)).toMatchObject({ type: "AGENT_ERROR" });
  expect(await f.readPlanRow()).toMatchObject({ status: "pending", rawOutput: { zerosPlanReview: f.permissionId } });
});

it("emits one terminal reply when changing mode fails to persist a parked plan dismissal", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  const identity = { agentId: "claude", chatId: "chat", sessionId: f.executionId, executionId: f.executionId };
  await w.relay.request(CLIENT_A, browserFrame("AGENT_LOAD_SESSION", { ...identity, cwd: config.workspace.checkoutPath }));
  const store = w.store as unknown as { save(data: unknown): Promise<void> };
  const save = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementation(async draft => {
    if (!(draft as { parkedPlan?: unknown }).parkedPlan) throw new Error("Fixture persistence failed");
    await save(draft);
  });
  const change = browserFrame("AGENT_SET_MODE", { ...identity, modeId: "bypass" });
  await w.relay.request(CLIENT_A, change);
  expect(w.relay.bridge("AGENT_MODE_CHANGED").filter(({ frame }) => "requestId" in frame && frame.requestId === change.id)).toHaveLength(0);
  expect(w.relay.response(change.id)).toMatchObject({ type: "AGENT_ERROR" });
  expect(w.store.metadata("chat")?.chat?.permissionMode).toBe("plan");
  expect(w.store.hasParkedPlan("chat")).toBe(true);
});

it("keeps disk and live review state aligned when the rollback write fails", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  const entry = await w.agents.receiveOutbox(reviewDelivery(f.permissionId));
  await w.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
  const claimed = await w.store.prepareOutboxDispatch("chat", entry.requestId);
  expect(claimed?.state).toBe("running");
  const store = w.store as unknown as { save(data: unknown): Promise<void> };
  const save = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementation(async draft => {
    if ((draft as { parkedPlan?: unknown }).parkedPlan) throw new Error("Fixture rollback write failed");
    await save(draft);
  });
  const dispatch = vi.fn(() => { throw new Error("Fixture start failed"); });
  await expect(w.store.settleParkedPlan("chat", f.executionId, entry.requestId, "bypass", () => true, undefined, dispatch)).rejects.toThrow();
  expect(dispatch).toHaveBeenCalledOnce();
  const disk = await f.readPlanRow();
  expect(w.store.snapshot("chat")?.messages.find(row => row.kind === "tool" && row.toolCallId === "gate")).toMatchObject({ status: disk.status, rawOutput: disk.rawOutput });
});

it("parks a resumable plan when the native input times out, so it can still be approved", async () => {
  let fire!: () => void;
  const f = await fixture(true, timeout => { fire = timeout; });
  fire();
  expect(await f.native).toMatchObject({ outcome: { outcome: "cancelled" } });
  expect(await f.readPlanRow()).toMatchObject({ status: "pending", rawOutput: { zerosPlanReview: f.permissionId } });
  await expect.poll(() => f.store.latestReceipt("chat")?.state).toBe("cancelled");
  expect(f.store.hasParkedPlan("chat")).toBe(true);
  f.driver.complete();
  const entry = await f.agents.receiveOutbox(reviewDelivery(f.permissionId));
  await f.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
  f.agents.resumeOutbox("chat");
  await expect.poll(() => f.driver.prompts.length).toBe(2);
  expect(f.driver.prompts[1]![0]).toMatchObject({ text: expect.stringContaining("Add a login test") });
  f.driver.complete();
});

it.each(["epoch", "mode"] as const)("refuses a competing device and rechecks the %s after the driver's mode change", async invalidation => {
  const f = await fixture(true);
  await f.worker.dispose();
  const w = await start(f.directory);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(w.driver, "setMode").mockImplementation(async mode => {
    w.driver.modes.push(mode);
    if (mode === "bypass") await held;
  });
  const action = reviewDelivery(f.permissionId);
  const entry = await w.agents.receiveOutbox(action);
  await w.store.acknowledgeOutbox("chat", entry.requestId, "inboxed");
  w.agents.resumeOutbox("chat");
  let modeChange: Promise<unknown> | undefined;
  try {
    await expect.poll(() => w.driver.modes).toEqual(["bypass"]);
    await expect(w.agents.receiveOutbox(reviewDelivery(f.permissionId, "chat", "reject"))).rejects.toThrow("awaiting confirmation");
    if (invalidation === "epoch") {
      const { payload: { planReview: _review, ...payload }, ...delivery } = reviewDelivery(f.permissionId);
      await w.agents.receiveOutbox({ ...delivery, payload, receipt: { ...delivery.receipt, epoch: "1" } });
      await expect.poll(f.readPlanRow).toMatchObject({ status: "failed" });
    } else {
      const executionId = w.store.snapshot("chat")!.executionId!;
      modeChange = w.relay.request(CLIENT_A, browserFrame("AGENT_SET_MODE", {
        chatId: "chat", agentId: "claude", executionId, sessionId: executionId, modeId: "plan",
      }));
      expect(await f.readPlanRow()).toMatchObject({ status: "pending" });
    }
  } finally { release(); }
  await modeChange;
  await expect.poll(f.readPlanRow).toMatchObject({ status: "failed" });
  await expect.poll(() => w.store.receipt("chat", entry.requestId)?.state).toBe("failed");
  expect(w.driver.prompts).toEqual([]);
  expect(w.driver.modes.slice(0, 2)).toEqual(["bypass", "plan"]);
  expect(w.store.snapshot("chat")?.messages.some(message => message.id === action.payload.userMessageId)).toBe(false);
});
