import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentGateway } from "../gateway";
import * as registry from "../registry";
import type { AgentAdapter } from "../types";
import { testExecutionBoundary } from "./helpers/test-execution-boundary";

it("creates one adapter for two chats that open at the same moment, so that each finds its session again", async () => {
  const adapters: Array<Set<string>> = [];
  const known = registry.findAgent("claude")!;
  vi.spyOn(registry, "findAgent").mockReturnValue({ ...known, createAdapter: () => {
    const sessions = new Set<string>();
    adapters.push(sessions);
    return {
      agentId: "claude", initialize: async () => ({ protocolVersion: 1 }),
      newSession: async ({ executionId }: { executionId: string }) => { sessions.add(executionId); return { session: { sessionId: executionId, executionId }, initialize: { protocolVersion: 1 } }; },
      prompt: async ({ sessionId }: { sessionId: string }) => { if (!sessions.has(sessionId)) throw new Error(`unknown session: ${sessionId}`); return { response: { stopReason: "end_turn" } }; },
      disposeSession: async () => {}, dispose: async () => {},
    } as unknown as AgentAdapter;
  } });
  const gateway = new AgentGateway({
    projectRoot: "/tmp/zeros-adapter-once", executionBoundary: testExecutionBoundary(),
    events: { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, onAgentStderr: () => {}, onAgentExit: () => {} },
  });
  onTestFinished(async () => { vi.restoreAllMocks(); await gateway.dispose(); });
  const folders = ["a", "b"].map(() => mkdtempSync(join(tmpdir(), "zeros-adapter-once-")));
  onTestFinished(() => folders.forEach(folder => rmSync(folder, { recursive: true, force: true })));
  const opened = await Promise.all(folders.map(cwd => gateway.newSession("claude", { cwd })));
  const answers = await Promise.allSettled(opened.map(({ sessionId }) => gateway.prompt("claude", sessionId, [{ type: "text", text: "hello" }])));
  expect(answers.map(answer => answer.status === "fulfilled" ? answer.value.stopReason : String(answer.reason))).toEqual(["end_turn", "end_turn"]);
  expect(adapters).toHaveLength(1);
});
