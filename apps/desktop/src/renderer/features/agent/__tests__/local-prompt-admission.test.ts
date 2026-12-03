import { describe, expect, it } from "vitest";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { restoreDeferredLocalPrompt, takeQueuedPromptDispatch } from "../local-prompt-admission";

const bubble: AgentTextMessage = {
  id: "follow-up", kind: "text", role: "user", text: "please continue", createdAt: 1,
};

describe("Local prompt admission", () => {
  it("recovers a missing bubble without blocking a successor execution", () => {
    const result = restoreDeferredLocalPrompt({
      messages: [], bubble, editable: true,
      execution: "prior", currentExecution: "successor",
      backgroundActive: true, backgroundReleasedAfterDispatch: false,
    });
    expect(result.restartExecution).toBeUndefined();
    expect(result.messages).toEqual([{ ...bubble, queued: true, queuedEditable: true }]);
  });

  it("requeues immediately when exact-execution work ended before the reply", () => {
    const result = restoreDeferredLocalPrompt({
      messages: [bubble], bubble, editable: true,
      execution: "current", currentExecution: "current",
      backgroundActive: false, backgroundReleasedAfterDispatch: true,
    });
    expect(result.restartExecution).toBeUndefined();
    expect(result.messages).toEqual([{ ...bubble, queued: true, queuedEditable: true }]);
  });

  it("holds the queue when the matching execution still owns background work", () => {
    const result = restoreDeferredLocalPrompt({
      messages: [bubble], bubble, editable: true,
      execution: "current", currentExecution: "current",
      backgroundActive: true, backgroundReleasedAfterDispatch: false,
    });
    expect(result.restartExecution).toBe("current");
    expect(result.messages).toEqual([expect.objectContaining({ localBackgroundRestart: true })]);
  });

  it("consumes Send now at dispatch even when asynchronous preparation rejects", async () => {
    const dispatches = new Map([
      ["chat", { bubbleId: "explicit", localBackgroundOverride: true }],
    ]);
    const send = async () => {
      const dispatch = takeQueuedPromptDispatch(dispatches, "chat");
      expect(dispatch?.localBackgroundOverride).toBe(true);
      throw new Error("preparation failed");
    };
    await expect(send()).rejects.toThrow("preparation failed");
    dispatches.set("chat", { bubbleId: "automatic", localBackgroundOverride: false });
    expect(takeQueuedPromptDispatch(dispatches, "chat")).toEqual({
      bubbleId: "automatic", localBackgroundOverride: false,
    });
    expect(takeQueuedPromptDispatch(dispatches, "chat")).toBeUndefined();
  });
});
