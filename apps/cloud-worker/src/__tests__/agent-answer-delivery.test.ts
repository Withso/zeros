import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { SessionStore } from "../sessions/session-store";
import { CloudWorker } from "../worker";
import { CLIENT_A, FakeDriver, FakeRelay, browserFrame, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function fixture(plan = false) {
  const directory = await mkdtemp(join(tmpdir(), "zeros-answer-delivery-"));
  const relay = new FakeRelay(), driver = new FakeDriver();
  const worker = new CloudWorker({ directory, transport: relay, prepareCheckout: async () => {}, drivers: { claude: () => driver } });
  cleanups.push(async () => {
    await worker.dispose();
    await rm(directory, { recursive: true, force: true });
  });
  worker.start();
  await relay.receive({ ...config, agentInteractions: 1, agents: { claude: { oauthToken: "offline-review-placeholder" } } });
  await relay.receive({ t: "open", clientId: CLIENT_A });
  const opening = browserFrame("AGENT_NEW_SESSION", { agentId: "claude", chatId: "chat", cwd: config.workspace.checkoutPath,
    env: { ZEROS_PERMISSION_MODE: "plan" } });
  await relay.request(CLIENT_A, opening);
  const created = relay.response(opening.id) as Extract<BridgeMessage, { type: "AGENT_SESSION_CREATED" }>;
  expect(created).toMatchObject({ type: "AGENT_SESSION_CREATED" });
  const executionId = created.session.sessionId;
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
  return { worker, driver, relay, native, directory, executionId, permissionId, answer, readPlanRow };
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
  await f.relay.request(CLIENT_A, retry);
  f.driver.complete();
  expect(f.relay.response(stale.id)).toMatchObject({ type: "AGENT_ERROR" });
  expect(f.relay.response(approval.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { accepted: true } });
  expect(f.relay.response(retry.id)).toMatchObject({ type: "WORKSPACE_RESPONSE", result: { accepted: true } });
});

it("preserves an undecided plan across workspace sleep and worker restart", async () => {
  const f = await fixture(true);
  await f.worker.dispose();
  await f.native;
  const restored = await SessionStore.open(join(f.directory, "sessions"), `cloud://${config.workspace.organizationId}/${config.workspace.id}`);
  expect(restored.snapshot("chat")?.messages).toContainEqual(expect.objectContaining({
    kind: "tool", toolCallId: "gate", status: "pending",
    rawInput: { plan: "Add a login test" }, rawOutput: { zerosPlanReview: f.permissionId },
  }));
});
