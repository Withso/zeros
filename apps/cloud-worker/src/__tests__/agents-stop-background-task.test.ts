import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";
import { WorkspaceError } from "../workspace/scope";

class StoppingDriver extends FakeDriver {
  stopped: string[] = [];
  failure?: Error;
  async stopBackgroundTask(taskId: string): Promise<void> {
    if (this.failure) throw this.failure;
    this.stopped.push(taskId);
  }
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const task of cleanup.splice(0)) await task(); });

async function setup(options: { stops?: boolean } = {}) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key), drivers: StoppingDriver[] = [];
  const replies: BridgeMessage[] = [];
  const client = { id: "app", send: async (frame: BridgeMessage) => { replies.push(frame); } };
  const agents = new Agents(store, f.scope, { codex: () => { const driver = options.stops === false ? new FakeDriver() as StoppingDriver : new StoppingDriver(); drivers.push(driver); return driver; } },
    { ...config, workspace: f.scope.workspace }, async () => {}, () => {});
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const opened = replies.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (opened?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const executionId = opened.session.sessionId;
  const route = { agentId: "codex", sessionId: executionId, executionId };
  await agents.handle(client, browserFrame("AGENT_PROMPT", { ...route, userMessageId: "first", prompt: [{ type: "text", text: "first" }] }) as BridgeMessage);
  await expect.poll(() => drivers[0]?.prompts.length).toBe(1);
  drivers[0].complete();
  await expect.poll(() => replies.some(frame => frame.type === "AGENT_PROMPT_COMPLETE")).toBe(true);
  replies.length = 0;
  const stop = (taskId: string, extra: Record<string, unknown> = {}) =>
    agents.handle(client, browserFrame("AGENT_STOP_BACKGROUND_TASK", { ...route, taskId, ...extra }) as BridgeMessage);
  return { drivers, replies, stop };
}

it("stops one background task through the chat's driver and acknowledges the request", async () => {
  const f = await setup();
  await f.stop("task-1");
  expect(f.drivers[0].stopped).toEqual(["task-1"]);
  expect(f.replies).toEqual([expect.objectContaining({ type: "WORKSPACE_RESPONSE", op: "AGENT_STOP_BACKGROUND_TASK",
    result: { taskId: "task-1", accepted: true } })]);
});

it("reports a provider refusal as an agent error", async () => {
  const f = await setup();
  f.drivers[0].failure = new WorkspaceError("VALIDATION_FAILED", "That background task is no longer running.");
  await f.stop("task-1");
  expect(f.replies).toEqual([expect.objectContaining({ type: "AGENT_ERROR", message: "That background task is no longer running." })]);
});

it("refuses a driver without targeted stop", async () => {
  const f = await setup({ stops: false });
  await f.stop("task-1");
  expect(f.replies).toEqual([expect.objectContaining({ type: "AGENT_ERROR", code: "CLOUD_V2_UNSUPPORTED" })]);
});

it("refuses a stop addressed to another execution", async () => {
  const f = await setup();
  await f.stop("task-1", { executionId: "other", sessionId: "other" });
  expect(f.drivers[0].stopped).toEqual([]);
  expect(f.replies).toEqual([expect.objectContaining({ type: "AGENT_ERROR", code: "session-expired" })]);
});
