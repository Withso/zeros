import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ZerosEngine } from "../index";
import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";

interface Internals {
  agents: { readBackgroundTaskOutput: (agentId: string, sessionId: string, taskId: string) => Promise<unknown> };
  handleMessage: (message: EngineMessage, client: TransportClient) => Promise<void>;
}
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-task-output-"));
  roots.push(root);
  const state = new ZerosEngine({ root, port: 0 }) as unknown as Internals;
  const native = vi.spyOn(state.agents, "readBackgroundTaskOutput");
  const responses: EngineMessage[] = [];
  const client: TransportClient = { id: "renderer", kind: "local", send: (m) => responses.push(m), close: vi.fn() };
  const read = () => state.handleMessage({
    type: "AGENT_BACKGROUND_TASK_OUTPUT", id: "read-1", source: "browser", timestamp: 1,
    agentId: "claude", sessionId: "execution", taskId: "task-1",
  }, client);
  return { native, responses, read };
}

it("answers with the task's output tail for the same request", async () => {
  const h = setup();
  h.native.mockResolvedValue({ taskId: "task-1", output: "ready in 412 ms\n", totalBytes: 16, truncated: false });
  await h.read();
  expect(h.native).toHaveBeenCalledWith("claude", "execution", "task-1");
  expect(h.responses).toEqual([expect.objectContaining({
    type: "WORKSPACE_RESPONSE", requestId: "read-1", op: "AGENT_BACKGROUND_TASK_OUTPUT",
    result: { taskId: "task-1", output: "ready in 412 ms\n", totalBytes: 16, truncated: false },
  })]);
});

it("answers an unreadable task with an agent error", async () => {
  const h = setup();
  h.native.mockRejectedValue(new Error("This task's output is no longer available."));
  await h.read();
  expect(h.responses).toEqual([expect.objectContaining({
    type: "AGENT_ERROR", requestId: "read-1", message: "This task's output is no longer available.",
  })]);
});
