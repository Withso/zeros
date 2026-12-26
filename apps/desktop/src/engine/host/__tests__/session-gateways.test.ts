import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { HostSessionGateway, HostSessionOpen } from "../agent-sessions";
import { hostGateways } from "../session-gateways";

const input = (open?: true): HostSessionOpen => ({ cwd: "/checkout", workspaceId: "w", cliBinary: "/agent", env: {}, ...(open && { open }) });

it("keeps each session with the gateway that opened it, and makes the open one with its first session", async () => {
  const calls: string[] = [], asked = { closed: "closed-question", open: "open-question" };
  const make = vi.fn((open: boolean) => {
    const name = open ? "open" : "closed", note = (what: string, id: string) => { calls.push(`${name} ${what} ${id}`); };
    return {
      newSession: async (_agent, { onExecutionCreated }) => { const sessionId = randomUUID(); onExecutionCreated?.(sessionId); return { sessionId }; },
      loadSession: async (_agent, binding, { onExecutionCreated }) => { onExecutionCreated?.(binding.resumeId); return { executionId: binding.resumeId }; },
      setMode: async (_agent, id) => note("mode", id), setModel: async (_agent, id) => note("model", id), updateConfig: async (_agent, id) => note("config", id), cancel: async (_agent, id) => note("cancel", id),
      steer: async (_agent, id) => note("steer", id), endSession: async (_agent, id) => note("end", id),
      prompt: async (_agent, id) => { note("prompt", id); return { stopReason: "end_turn" }; },
      currentAgentInitialize: async () => null, answerPermission: id => id === asked[name], answerQuestion: id => id === asked[name], dispose: async () => note("dispose", "all"),
    } satisfies HostSessionGateway as HostSessionGateway;
  });
  const gateway = hostGateways(make), first = await gateway.newSession("claude", input());
  expect(make.mock.calls).toEqual([[false]]);
  expect(gateway.answerPermission(asked.open, {} as never)).toBe(false);
  const created = vi.fn(), second = await gateway.newSession("claude", { ...input(true), onExecutionCreated: created });
  expect(created).toHaveBeenCalledExactlyOnceWith(second.sessionId);
  const resumed = await gateway.loadSession("claude", { version: 1, providerId: "claude", kind: "native", resumeId: "native" }, input(true));
  expect(make.mock.calls).toEqual([[false], [true]]);
  for (const id of [first.sessionId, second.sessionId, resumed.executionId!]) {
    await gateway.setMode("claude", id, "plan");
    await gateway.prompt("claude", id, []);
    await gateway.steer!("claude", id, [], () => true);
  }
  expect(calls).toEqual([["closed", first.sessionId], ["open", second.sessionId], ["open", "native"]].flatMap(([name, id]) => ["mode", "prompt", "steer"].map(what => `${name} ${what} ${id}`)));
  expect([gateway.answerPermission(asked.closed, {} as never), gateway.answerPermission(asked.open, {} as never), gateway.answerQuestion(asked.open, {} as never), gateway.answerQuestion("other", {} as never)]).toEqual([true, true, true, false]);
  calls.length = 0;
  await gateway.endSession("claude", second.sessionId);
  await gateway.dispose();
  expect(calls.sort()).toEqual(["closed dispose all", `open dispose all`, `open end ${second.sessionId}`].sort());
});
