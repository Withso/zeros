// @vitest-environment jsdom
import { expect, it } from "vitest";

// Its card for an opened agent and the list of all cards import each other. Loaded in the wrong order, the list has no card for an agent.
it("leaves the list of cards complete when it is the first part of the chat that is loaded", async () => {
  await import("../chat-header");
  const { resolveRenderer } = await import("../renderers/registry");
  const { SubagentCard } = await import("../renderers/tool-subagent");
  const agent = { id: "a", kind: "tool", toolCallId: "a", title: "Check the plan", toolKind: "subagent", status: "completed", createdAt: 1, updatedAt: 1 } as never;
  expect(resolveRenderer(agent).Component).toBe(SubagentCard);
});
