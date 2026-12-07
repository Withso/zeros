import { afterEach, expect, it, vi } from "vitest";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { CursorSdkTranslator } from "../translator";

afterEach(() => { vi.useRealTimers(); });
const started = { type: "tool-call-started", callId: "call-1", modelCallId: "m1", toolCall: { type: "shell", args: { command: "pnpm test" } } };
const chunk = (content: string) => ({ type: "shell-tool-call-delta", callId: "call-1", modelCallId: "m1", stream: "stdout", content });

it("coalesces live shell output into one relay update per interval", () => {
  vi.useFakeTimers();
  const events: SessionNotification[] = [];
  const mapper = new CursorSdkTranslator({ sessionId: "s", emit: event => events.push(event), shellOutputIntervalMs: 250 });
  mapper.feedDelta(started);
  for (const line of ["a\n", "b\n", "c\n"]) mapper.feedDelta(chunk(line));
  const live = () => events.filter(event => event.update.sessionUpdate === "tool_call_update");
  expect(live()).toHaveLength(0);
  vi.advanceTimersByTime(250);
  expect(live().map(event => (event.update as { rawOutput?: unknown }).rawOutput)).toEqual(["a\nb\nc\n"]);
  mapper.feedDelta(chunk("d\n"));
  mapper.feedDelta({ type: "tool-call-completed", callId: "call-1", modelCallId: "m1", toolCall: { type: "shell", args: { command: "pnpm test" },
    result: { status: "success", value: { stdout: "done", stderr: "", exitCode: 0, signal: "", executionTime: 1 } } } });
  vi.advanceTimersByTime(1_000);
  // The completed result is last; the pending flush never lands after it.
  expect((live().at(-1)!.update as { status?: string }).status).toBe("completed");
  expect(live()).toHaveLength(2);
});

it("reports each model call's prompt size for the cloud context gauge", () => {
  const events: SessionNotification[] = [];
  const mapper = new CursorSdkTranslator({ sessionId: "s", emit: event => events.push(event), contextWindow: () => 256_000 });
  mapper.feedDelta({ type: "model-call-completed", modelCallId: "m1", usage: { inputTokens: 1_200, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } });
  expect(events.map(event => event.update)).toEqual([{ sessionUpdate: "usage_update", size: 256_000, used: 1_200 }]);
});
