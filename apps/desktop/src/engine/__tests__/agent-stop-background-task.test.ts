import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ZerosEngine } from "../index";
import type { EngineMessage } from "../types";
import type { TransportClient } from "../transport/types";

interface Internals {
  agents: { stopBackgroundTask: (agentId: string, sessionId: string, taskId: string) => Promise<void> };
  handleMessage: (message: EngineMessage, client: TransportClient) => Promise<void>;
}
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-stop-task-"));
  roots.push(root);
  const state = new ZerosEngine({ root, port: 0 }) as unknown as Internals;
  const native = vi.spyOn(state.agents, "stopBackgroundTask");
  const responses: EngineMessage[] = [];
  const client: TransportClient = { id: "renderer", kind: "local", send: (m) => responses.push(m), close: vi.fn() };
  const stop = () => state.handleMessage({
    type: "AGENT_STOP_BACKGROUND_TASK", id: "stop-1", source: "browser", timestamp: 1,
    agentId: "claude", sessionId: "execution", taskId: "task-1",
  }, client);
  return { native, responses, stop };
}

it("acknowledges a stopped background task so the renderer can await it", async () => {
  const h = setup();
  h.native.mockResolvedValue(undefined);
  await h.stop();
  expect(h.native).toHaveBeenCalledWith("claude", "execution", "task-1");
  expect(h.responses).toEqual([expect.objectContaining({
    type: "WORKSPACE_RESPONSE", requestId: "stop-1", op: "AGENT_STOP_BACKGROUND_TASK",
    result: { taskId: "task-1", accepted: true },
  })]);
});

it("answers a refused stop with an agent error for the same request", async () => {
  const h = setup();
  h.native.mockRejectedValue(new Error("That Codex background task is no longer active."));
  await h.stop();
  expect(h.responses).toEqual([expect.objectContaining({
    type: "AGENT_ERROR", requestId: "stop-1", message: "That Codex background task is no longer active.",
  })]);
});
