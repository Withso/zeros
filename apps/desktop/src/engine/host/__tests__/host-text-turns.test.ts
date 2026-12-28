import { expect, it, vi } from "vitest";
import type { HostAgentEvent } from "../adapter";
import { HostTextTurns } from "../text-turns";

const turn = { chatId: "chat", turnId: "turn", prompt: "hello", authorize: () => true };

it("never starts a denied turn and suppresses later output after authority changes", async () => {
  const events: HostAgentEvent[] = [];
  let access = false;
  const generate = vi.fn(async function* () {
    yield "ok";
    access = false;
    yield "hidden";
  });
  const agent = new HostTextTurns("claude", generate, event => events.push(event));
  const request = { ...turn, authorize: () => access };
  expect(agent.start(request)).toBe(false);
  expect(generate).not.toHaveBeenCalled();
  access = true;
  expect(agent.start(request)).toBe(true);
  await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("done"));
  expect(events).toEqual([
    { kind: "text", turnId: "turn", text: "ok" },
    { kind: "done", turnId: "turn", stopReason: "cancelled" },
  ]);
});

it("stops only the current turn, drains it on shutdown and discards late chunks", async () => {
  const events: HostAgentEvent[] = [];
  const agent = new HostTextTurns("claude", async function* ({ signal }) {
    yield "before";
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    yield "late";
  }, event => events.push(event));
  expect(agent.start(turn)).toBe(true);
  await vi.waitFor(() => expect(events).toHaveLength(1));
  expect(agent.start(turn)).toBe(false);
  expect(agent.cancel("chat", "stale")).toBe(false);
  expect(agent.cancel("other", "turn")).toBe(false);
  expect(agent.cancel("chat", "turn")).toBe(true);
  await agent.stop();
  expect(agent.start(turn)).toBe(false);
  expect(events).toEqual([
    { kind: "text", turnId: "turn", text: "before" },
    { kind: "done", turnId: "turn", stopReason: "cancelled" },
  ]);
});

it.each(["bytes", "chunks"])("reports the one-turn reply limit (%s) separately from Stop", async limit => {
  const events: HostAgentEvent[] = [];
  const agent = new HostTextTurns("claude", async function* () {
    yield "started";
    if (limit === "bytes") yield "中".repeat(40_000);
    else for (let i = 0; i < 512; i++) yield "a";
  }, event => events.push(event));
  expect(agent.start(turn)).toBe(true);
  await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("done"));
  expect(events).toHaveLength((limit === "bytes" ? 1 : 512) + 2);
  expect(events.slice(-2)).toEqual([
    { kind: "update", turnId: "turn", update: { sessionUpdate: "agent_message_chunk", messageId: "host-notice:turn", text: "The reply grew too large, so this turn was stopped." } },
    { kind: "done", turnId: "turn", stopReason: "failed" },
  ]);
});

it.each(["exception", "empty"])("reports %s without forwarding provider errors", async failure => {
  const events: HostAgentEvent[] = [];
  const agent = new HostTextTurns("claude", async function* () {
    if (failure === "exception") throw new Error("private provider details");
    yield "";
  }, event => events.push(event));
  expect(agent.start(turn)).toBe(true);
  await vi.waitFor(() => expect(events.at(-1)?.kind).toBe("done"));
  expect(events).toEqual([
    { kind: "text", turnId: "turn", text: "The agent could not complete this request." },
    { kind: "done", turnId: "turn", stopReason: "cancelled" },
  ]);
});

it("ends a quiet turn when its grant expires, without waiting for another provider token", async () => {
  vi.useFakeTimers();
  const ended = vi.fn();
  const events: HostAgentEvent[] = [];
  const agent = new HostTextTurns("claude", async function* ({ signal }) {
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    ended();
    yield "stale";
  }, event => events.push(event));
  try {
    let live = true;
    expect(agent.start({ ...turn, authorize: () => live })).toBe(true);
    live = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(ended).toHaveBeenCalledOnce();
    expect(events).toEqual([{ kind: "done", turnId: "turn", stopReason: "cancelled" }]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await agent.stop();
    vi.useRealTimers();
  }
});

it("can start a fresh turn after a failed event sink", async () => {
  const completed = vi.fn();
  const agent = new HostTextTurns("claude", async function* () {
    yield "reply";
  }, event => {
    if (event.turnId === turn.turnId) throw new Error("consumer closed");
    completed(event);
  });
  expect(agent.start(turn)).toBe(true);
  await vi.waitFor(() => expect(agent.start({ ...turn, turnId: "second" })).toBe(true));
  await vi.waitFor(() => expect(completed).toHaveBeenLastCalledWith({ kind: "done", turnId: "second", stopReason: "end_turn" }));
  await agent.stop();
});
