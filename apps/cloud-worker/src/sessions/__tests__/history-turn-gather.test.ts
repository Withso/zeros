import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionStore } from "../session-store";
import { HistoryMirror, SETTLED_GATHER_MS, STREAMING_GATHER_MS } from "../history-mirror";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

afterEach(() => { vi.useRealTimers(); });

async function setup(running = true) {
  const directory = await mkdtemp(join(tmpdir(), "worker-turn-gather-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Stream" });
  if (running) {
    await store.enqueue("chat", { requestId: "turn", userMessageId: "user", prompt: [{ type: "text", text: "Go" }], startedAt: 0 });
    await store.claim("chat");
  }
  const relay = new FakeRelay(); relay.connected = true;
  const mirror = new HistoryMirror(store, relay);
  mirror.connect(); await mirror.flush(); relay.frames = [];
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  // Each new item settles the one before it: a whole row the turn has finished writing.
  let item = 0;
  const settle = async () => {
    item++;
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: `item-${item}`, content: { type: "text", text: `part ${item}` } } });
  };
  const frames = () => relay.frames.filter(frame => frame.t === "history");
  const cleanup = async () => { vi.useRealTimers(); await mirror.dispose(); await store.flush(); await rm(directory, { recursive: true, force: true }); };
  return { store, relay, mirror, settle, frames, cleanup };
}

it("gathers a streaming turn's settled rows for 6 s into one write", async () => {
  const f = await setup();
  try {
    expect(STREAMING_GATHER_MS).toBe(6_000);
    // The first row settles when the second item starts (t = 1 s); five settle within the next 6 s.
    await f.settle();
    for (let i = 0; i < 5; i++) { await vi.advanceTimersByTimeAsync(1_000); await f.settle(); }
    expect(f.frames()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000 + STREAMING_GATHER_MS - 5_000 - 1);
    expect(f.frames()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.frames()).toHaveLength(1);
    expect(f.frames()[0].messages?.rows).toHaveLength(5);
  } finally { await f.cleanup(); }
});

it("keeps the 2 s gather when no turn is running", async () => {
  const f = await setup(false);
  try {
    await f.settle(); await f.settle();
    await vi.advanceTimersByTimeAsync(SETTLED_GATHER_MS);
    expect(f.frames()).toHaveLength(1);
  } finally { await f.cleanup(); }
});

it("still sends the turn's end, a Stop flush, a new chat and a deletion at once", async () => {
  const f = await setup();
  try {
    await f.settle(); await f.settle();
    await f.store.finish("chat", "turn", { stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames().length).toBeGreaterThanOrEqual(1);
    const ended = f.frames().length;

    await f.store.enqueue("chat", { requestId: "turn-2", userMessageId: "user-2", prompt: [{ type: "text", text: "Again" }], startedAt: 1 });
    await f.store.claim("chat"); await vi.advanceTimersByTimeAsync(0);
    const started = f.frames().length;
    expect(started).toBeGreaterThan(ended);
    await f.settle(); await f.settle();
    await f.mirror.flush();
    expect(f.frames().length).toBeGreaterThan(started);

    const flushed = f.frames().length;
    await f.store.upsert({ id: "other", folder: WORKSPACE_KEY, title: "New" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames().length).toBeGreaterThan(flushed);

    const created = f.frames().length;
    await f.store.delete("other");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.frames().length).toBeGreaterThan(created);
  } finally { await f.cleanup(); }
});
