import { beforeEach, expect, it, vi } from "vitest";
import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import { LocalToolResults } from "../local-tool-results";
import { BLANK, useSessionsStore } from "../sessions-store";

const store = useSessionsStore.getState;
function tool(id: string, output?: string): AgentToolMessage {
  return { id: "tool-" + id, kind: "tool", toolKind: "read", toolCallId: id, title: "Inspect", createdAt: 1, updatedAt: 1,
    status: output ? "completed" : "in_progress", rawOutput: output };
}

function pending() {
  let done!: (result: AgentToolMessage) => void;
  const promise = new Promise<AgentToolMessage>(resolve => { done = resolve; });
  return { promise, done };
}

beforeEach(() => {
  store().clearAll();
  store().setSession("chat", { ...BLANK, agentId: "codex", sessionId: "run", executionId: "run", status: "streaming",
    transcriptState: "resident", messages: [tool("a"), tool("b")] });
});
const messages = () => store().sessions.chat.messages;
const notice = (results: LocalToolResults, id = "a") => results.changed("chat", "run", "tool-" + id, id,
  { sessionId: "run", update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawOutput: "too large" } });

it("keeps hidden chats quiet, repairs several tools in place and preserves a later small update", async () => {
  let visible = false;
  const held = pending();
  const read = vi.fn(async (_chat: string, id: string) => id === "a" ? held.promise : tool(id, "second"));
  const results = new LocalToolResults(store, () => visible, read, useSessionsStore.subscribe);
  notice(results);
  notice(results, "b");
  expect(read).not.toHaveBeenCalled();
  visible = true;
  results.shown();
  expect(read).toHaveBeenCalledOnce();
  store().patchSession("chat", { messages: [...messages(), tool("later", "small")], status: "ready" });
  held.done(tool("a", "first"));
  await vi.waitFor(() => expect(messages()).toEqual([tool("a", "first"), tool("b", "second"), tool("later", "small")]));
  expect(read).toHaveBeenCalledTimes(2);
});

it("replaces a pending read with a later notice for the same result", async () => {
  const held = pending();
  const read = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValueOnce(tool("a", "newer"));
  const results = new LocalToolResults(store, () => true, read, useSessionsStore.subscribe);
  notice(results);
  notice(results);
  held.done(tool("a", "older"));
  await vi.waitFor(() => expect(messages()[0]).toEqual(tool("a", "newer")));
});

it("does not replace a newer live result, or publish after the execution changes", async () => {
  for (const executionId of ["run", "next"]) {
    const held = pending();
    const results = new LocalToolResults(store, () => true, () => held.promise, useSessionsStore.subscribe);
    notice(results);
    store().patchSession("chat", { executionId, ...(executionId === "run" && { messages: [tool("a", "live")] }) });
    held.done(tool("a", "late"));
    await held.promise;
    expect(messages()[0]).toEqual(tool("a", "live"));
  }
});

it("recovers after one failure, then stops with the supplied fallback if the result stays unavailable", async () => {
  const read = vi.fn().mockRejectedValue(new Error("disconnected"))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(tool("a", "ready"));
  const results = new LocalToolResults(store, () => true, read, useSessionsStore.subscribe);
  notice(results);
  notice(results, "b");
  await vi.waitFor(() => expect(messages()[1]).toMatchObject({ status: "completed", rawOutput: "too large" }));
  expect(messages()[0]).toEqual(tool("a", "ready"));
  expect(read).toHaveBeenCalledTimes(4);
});

it("cancels remaining pieces when switching away and resumes when shown", async () => {
  const held = pending();
  let visible = true;
  const read = vi.fn().mockReturnValueOnce(held.promise).mockResolvedValueOnce(tool("a", "current"));
  const results = new LocalToolResults(store, () => visible, read, useSessionsStore.subscribe);
  notice(results);
  visible = false;
  results.shown();
  expect(read.mock.calls[0][2]?.aborted).toBe(true);
  held.done(tool("a", "stale"));
  await held.promise;
  expect(messages()[0]).toEqual(tool("a"));
  visible = true;
  results.shown();
  await vi.waitFor(() => expect(messages()[0]).toEqual(tool("a", "current")));
});

it.each(["saved", "fallback"])("keeps late parent and title changes with the %s result", async source => {
  const held = pending();
  const read = vi.fn().mockRejectedValue(new Error("offline")).mockReturnValueOnce(
    held.promise.then(row => {
      if (source === "fallback") throw new Error("offline");
      return row;
    }),
  );
  const results = new LocalToolResults(store, () => true, read, useSessionsStore.subscribe);
  notice(results);
  store().applyBridgeUpdate({ sessionId: "run", update: {
    sessionUpdate: "message_parent_update", messageIds: ["a"], parentToolId: "parent",
  } });
  store().applyBridgeUpdate({ sessionId: "run", update: {
    sessionUpdate: "tool_call_update", toolCallId: "a", title: "Inspect file",
  } });
  held.done(tool("a", "full"));
  await vi.waitFor(() => expect(messages()[0]).toMatchObject({
    parentToolId: "parent", title: "Inspect file", status: "completed", rawOutput: source === "saved" ? "full" : "too large",
  }));
  expect(read).toHaveBeenCalledTimes(source === "saved" ? 1 : 2);
});

it.each(["hidden", "queued"])("discards a %s notice superseded by a live result before its read", async state => {
  const held = pending();
  let visible = state === "queued";
  const read = vi.fn(async (_chat: string, id: string) => id === "a" ? held.promise : tool(id, "stale"));
  const results = new LocalToolResults(store, () => visible, read, useSessionsStore.subscribe);
  notice(results);
  notice(results, "b");
  store().applyBridgeUpdate({ sessionId: "run", update: {
    sessionUpdate: "tool_call_update", toolCallId: "b", status: "completed", rawOutput: "live",
  } });
  visible = true;
  results.shown();
  held.done(tool("a", "first"));
  await vi.waitFor(() => expect(messages()[0]).toEqual(tool("a", "first")));
  expect(messages()[1]).toMatchObject({ rawOutput: "live" });
  expect(read).toHaveBeenCalledOnce();
});

it("does not restore a retracted tool result", async () => {
  const held = pending();
  const results = new LocalToolResults(store, () => true, () => held.promise, useSessionsStore.subscribe);
  notice(results);
  store().applyBridgeUpdate({ sessionId: "run", update: {
    sessionUpdate: "tool_result_retraction", toolCallIds: ["a"],
  } });
  held.done(tool("a", "late"));
  await held.promise;
  expect(messages()[0]).toMatchObject({ resultRetracted: true, rawOutput: undefined });
});

it("does not publish a fallback over a small result arriving during the second read", async () => {
  const held = pending();
  const failure = held.promise.then(() => { throw new Error("offline"); });
  const read = vi.fn().mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(failure);
  const results = new LocalToolResults(store, () => true, read, useSessionsStore.subscribe);
  notice(results);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  store().applyBridgeUpdate({ sessionId: "run", update: {
    sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed", rawOutput: "small",
  } });
  held.done(tool("a"));
  await expect(failure).rejects.toThrow("offline");
  expect(messages()[0]).toMatchObject({ status: "completed", rawOutput: "small" });
  expect(read).toHaveBeenCalledTimes(2);
});

it.each(["eviction", "replacement", "close"])("releases a hidden resident notice and its subscription on %s", reason => {
  const read = vi.fn();
  const off = vi.fn();
  const subscribe = vi.fn((listener: () => void) => {
    const unsubscribe = useSessionsStore.subscribe(listener);
    return () => { off(); unsubscribe(); };
  });
  const results = new LocalToolResults(store, () => false, read, subscribe);
  notice(results);
  if (reason === "eviction") store().evictTranscript("chat");
  if (reason === "replacement") store().patchSession("chat", { executionId: "next" });
  if (reason === "close") store().removeSession("chat");
  expect(results["pending"].size).toBe(0);
  expect(subscribe).toHaveBeenCalledOnce();
  expect(off).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  results.stop();
});
