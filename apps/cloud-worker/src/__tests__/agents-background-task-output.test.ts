import { afterEach, expect, it } from "vitest";
import type { BridgeMessage } from "@zeros/protocol/messages";
import { Agents } from "../agents";
import { SessionStore } from "../sessions/session-store";
import { repositoryFixture } from "../workspace/__tests__/repository-fixture";
import { browserFrame, config, FakeDriver } from "./worker-fixtures";

class ReadingDriver extends FakeDriver {
  async readBackgroundTaskOutput(taskId: string) {
    return { taskId, output: "VITE ready\n", totalBytes: 11, truncated: false };
  }
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const task of cleanup.splice(0)) await task(); });

async function setup(options: { reads?: boolean } = {}) {
  const f = await repositoryFixture(), store = await SessionStore.open(f.state, f.scope.key);
  const replies: BridgeMessage[] = [];
  const client = { id: "app", send: async (frame: BridgeMessage) => { replies.push(frame); } };
  const agents = new Agents(store, f.scope, { codex: () => options.reads === false ? new FakeDriver() : new ReadingDriver() },
    { ...config, workspace: f.scope.workspace }, async () => {}, () => {});
  cleanup.push(async () => { await agents.dispose(); await store.flush(); });
  await agents.handle(client, browserFrame("AGENT_NEW_SESSION", { agentId: "codex", chatId: "chat", cwd: f.root }) as BridgeMessage);
  const opened = replies.find(frame => frame.type === "AGENT_SESSION_CREATED");
  if (opened?.type !== "AGENT_SESSION_CREATED") throw new Error("Missing session");
  const executionId = opened.session.sessionId;
  const route = { agentId: "codex", sessionId: executionId, executionId };
  replies.length = 0;
  const read = (taskId: string, extra: Record<string, unknown> = {}) =>
    agents.handle(client, browserFrame("AGENT_BACKGROUND_TASK_OUTPUT", { ...route, taskId, ...extra }) as BridgeMessage);
  return { replies, read };
}

it("answers with the chat driver's output tail", async () => {
  const f = await setup();
  await f.read("task-1");
  expect(f.replies).toEqual([expect.objectContaining({ type: "WORKSPACE_RESPONSE", op: "AGENT_BACKGROUND_TASK_OUTPUT",
    result: { taskId: "task-1", output: "VITE ready\n", totalBytes: 11, truncated: false } })]);
});

it("refuses a driver without task output", async () => {
  const f = await setup({ reads: false });
  await f.read("task-1");
  expect(f.replies).toEqual([expect.objectContaining({ type: "AGENT_ERROR", code: "CLOUD_V2_UNSUPPORTED" })]);
});

it("refuses a read addressed to another execution", async () => {
  const f = await setup();
  await f.read("task-1", { executionId: "other", sessionId: "other" });
  expect(f.replies).toEqual([expect.objectContaining({ type: "AGENT_ERROR", code: "session-expired" })]);
});
