import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import type { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { CloudWorker } from "../worker";
import { CLIENT_A, CLIENT_B, FakeDriver, FakeRelay, WORKSPACE_ID, WORKSPACE_KEY, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(directory: string) {
  const relay = new FakeRelay(), driver = new FakeDriver();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { claude: () => driver } });
  cleanups.push(() => worker.dispose());
  worker.start();
  await relay.receive({ ...config, agentInteractions: 1, agents: { claude: { oauthToken: "offline-review-placeholder" } } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const { agents, store } = worker as unknown as { agents: Agents; store: SessionStore };
  agents.setOutboxDispatch(async () => true);
  return { worker, relay, driver, agents, store };
}

async function fixture(plan = false) {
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
  const native = driver.opened!.onPermission!({ sessionId: executionId, nativeRequestId: "native",
    toolCall: plan ? { toolCallId: "gate", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "Add a login test" } }
      : { toolCallId: "gate", title: "Run command", kind: "execute" },
    options: [{ optionId: "allow", name: "Approve", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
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

it.each(["approve", "reject"] as const)("applies a parked %s only to the exact review after restart", async decision => {
  const f = await fixture(true);
  await f.worker.dispose();
  await f.native;
  const w = await start(f.directory);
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
