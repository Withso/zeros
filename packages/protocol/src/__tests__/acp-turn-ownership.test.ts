import { expect, it } from "vitest";
import { applyUpdate, type AgentMessage } from "../agent-messages";
import type { AgentMessagePhase } from "../agent-events";

it("coalesces, corrects and finishes only the matching turn when a native message ID is reused", () => {
  let rows: AgentMessage[] = [];
  const chunk = (turnId: string, text: string, textMode?: "replace", phase?: AgentMessagePhase) => {
    rows = applyUpdate(rows, { sessionId: "chat", turnId, update: {
      sessionUpdate: "agent_message_chunk", messageId: "native-m", content: { type: "text", text }, textMode, phase,
    } });
  };
  chunk("prior", "A");
  chunk("current", "B");
  chunk("current", "C");
  expect(rows.map(row => row.kind === "text" && [row.turnId, row.text])).toEqual([["prior", "A"], ["current", "BC"]]);
  chunk("current", "D", "replace");
  chunk("prior", "", undefined, "commentary");
  expect(rows).toMatchObject([{ turnId: "prior", text: "A", phase: "commentary" }, { turnId: "current", text: "D" }]);
  expect(rows[1]).not.toHaveProperty("phase");
});

it("retracts text only in its owning turn and leaves sibling streams available", () => {
  const chunk = (turnId: string, parentToolId?: string) => ({
    sessionId: "chat", turnId, update: { sessionUpdate: "agent_message_chunk" as const,
      parentToolId, messageId: "reused", content: { type: "text" as const, text: "hello" } },
  });
  const earlier = applyUpdate([], chunk("earlier", "first"));
  const current = applyUpdate(earlier, chunk("current", "first"));
  const removed = applyUpdate(current, {
    sessionId: "chat", turnId: "current", update: { sessionUpdate: "message_retraction", messageIds: ["reused"] },
  });
  expect(removed[0]).toBe(earlier[0]);
  expect(removed[1]).toMatchObject({ turnId: "current", parentToolId: "first", retracted: true });
  expect(applyUpdate(removed, chunk("current", "first"))).toBe(removed);
  expect(applyUpdate(removed, chunk("current", "second"))[2]).toMatchObject({ text: "hello", parentToolId: "second" });
});
