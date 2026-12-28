import { expect, it, vi } from "vitest";
import { CloudPromptHandoff } from "../cloud-prompt-handoff";
import { SendQueue } from "../send-queue";

const deferred = () => { let resolve!: () => void; return { promise: new Promise<void>(r => { resolve = r; }), resolve: () => resolve() }; };
it("migrates an in-memory FIFO exactly once, retaining identities and removing a bubble only after private commit", async () => {
  const queue = new SendQueue<{ bubbleId: string }>(), handoff = new CloudPromptHandoff(), gate = deferred();
  queue.set("chat", [{ bubbleId: "one" }, { bubbleId: "two" }]);
  const save = vi.fn(async (_entry: { bubbleId: string }) => { await gate.promise; }), remove = vi.fn<(entry: { bubbleId: string }) => void>(), cancelReadiness = vi.fn();
  const input = { queue, chatId: "chat", save, remove, cancelReadiness };
  const first = handoff.run(input), duplicate = handoff.run(input);
  expect(cancelReadiness).toHaveBeenCalledOnce(); expect(queue.canDrain("chat")).toBe(false);
  expect(queue.isSending("chat", "two")).toBe(true); expect(remove).not.toHaveBeenCalled();
  gate.resolve(); await Promise.all([first, duplicate]);
  expect(save.mock.calls.map(call => call[0].bubbleId)).toEqual(["one", "two"]);
  expect(remove.mock.calls.map(call => call[0].bubbleId)).toEqual(["one", "two"]); expect(queue.has("chat")).toBe(false);
});
it("preserves the failed transfer and its successors without replaying ambiguous legacy steering", async () => {
  const queue = new SendQueue<{ bubbleId: string; steerRequest?: object }>(), handoff = new CloudPromptHandoff();
  queue.set("chat", [{ bubbleId: "one" }, { bubbleId: "two" }]);
  const input = { queue, chatId: "chat", save: vi.fn(async () => { throw new Error("storage full"); }), remove: vi.fn(), cancelReadiness: vi.fn() };
  await expect(handoff.run(input)).rejects.toThrow("storage full");
  expect(queue.get("chat")).toHaveLength(2); expect(queue.isPaused("chat")).toBe(true); expect(input.remove).not.toHaveBeenCalled();
  queue.get("chat")![0]!.steerRequest = { attemptId: "unknown" };
  await expect(handoff.run(input)).rejects.toThrow(/previous delivery/i); expect(input.save).toHaveBeenCalledTimes(1);
});
it("moves only what stands before a message being changed, and leaves the queue as it was", async () => {
  for (const paused of [false, true]) {
    const queue = new SendQueue<{ bubbleId: string }>(), handoff = new CloudPromptHandoff();
    queue.set("chat", ["one", "two", "three"].map(bubbleId => ({ bubbleId }))); if (paused) queue.pause("chat", "stop");
    const save = vi.fn(async (_entry: { bubbleId: string }) => {}), cancelReadiness = vi.fn();
    const input = { queue, chatId: "chat", save, remove: vi.fn(), cancelReadiness, waits: (entry: { bubbleId: string }) => entry.bubbleId === "two" };
    await handoff.run(input);
    expect(save.mock.calls.map(call => call[0].bubbleId)).toEqual(["one"]);
    expect(queue.get("chat")!.map(entry => entry.bubbleId)).toEqual(["two", "three"]);
    expect([queue.pauseReason("chat"), queue.isPaused("chat"), queue.isSending("chat")]).toEqual([paused ? "stop" : undefined, paused, false]);
    // Nothing stands before it now, so another try touches nothing.
    await handoff.run(input);
    expect([save.mock.calls.length, cancelReadiness.mock.calls.length, queue.isPaused("chat")]).toEqual([1, 1, paused]);
  }
});
it("stops at a message somebody starts to change while the one before it moves", async () => {
  const queue = new SendQueue<{ bubbleId: string }>(), handoff = new CloudPromptHandoff(), gate = deferred();
  queue.set("chat", ["one", "two"].map(bubbleId => ({ bubbleId })));
  const edited = new Set<string>();
  const save = vi.fn(async (_entry: { bubbleId: string }) => { await gate.promise; });
  const run = handoff.run({ queue, chatId: "chat", save, remove: vi.fn(), cancelReadiness: vi.fn(), waits: entry => edited.has(entry.bubbleId) });
  edited.add("two"); gate.resolve(); await run;
  expect([save.mock.calls.length, queue.get("chat"), queue.canDrain("chat")]).toEqual([1, [{ bubbleId: "two" }], true]);
});
it("looks at each message again before it goes: a removed one stays away, a changed one goes changed", async () => {
  type Entry = { bubbleId: string; text?: string };
  const queue = new SendQueue<Entry>(), handoff = new CloudPromptHandoff(), gate = deferred();
  queue.set("chat", ["one", "two", "three", "four"].map(bubbleId => ({ bubbleId })));
  const save = vi.fn(async (_entry: Entry) => { await gate.promise; });
  const run = handoff.run({ queue, chatId: "chat", save, remove: vi.fn(), cancelReadiness: vi.fn() });
  // Another delivery owns "five": this one can't say that it may still change.
  queue.set("chat", [...queue.get("chat")!, { bubbleId: "five" }]); queue.claim("chat", "five");
  expect(["one", "two", "three", "five"].map(id => handoff.mayChange("chat", id))).toEqual([false, true, true, false]);
  queue.set("chat", queue.get("chat")!.filter(entry => entry.bubbleId !== "two").map(entry => entry.bubbleId === "three" ? { ...entry, text: "changed" } : entry));
  gate.resolve(); await run;
  expect(save.mock.calls.map(call => call[0])).toEqual([{ bubbleId: "one" }, { bubbleId: "three", text: "changed" }, { bubbleId: "four" }]);
  expect([queue.get("chat"), handoff.mayChange("chat", "four")]).toEqual([[{ bubbleId: "five" }], false]);
});
it("keeps why the queue was already paused while it migrates", async () => {
  const queue = new SendQueue<{ bubbleId: string }>(), handoff = new CloudPromptHandoff(), gate = deferred();
  queue.set("chat", [{ bubbleId: "one" }]); queue.pause("chat", "stop");
  const run = handoff.run({ queue, chatId: "chat", save: async () => { await gate.promise; }, remove: vi.fn(), cancelReadiness: vi.fn() });
  expect(queue.pauseReason("chat")).toBe("stop");
  gate.resolve(); await run;
});
