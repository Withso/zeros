import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SessionStore } from "../session-store";
import { HistoryMirror, SETTLED_GATHER_MS } from "../history-mirror";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

afterEach(() => vi.useRealTimers());

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "worker-chat-gather-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Start", updatedAt: 1 });
  const relay = new FakeRelay(); relay.connected = true;
  const mirror = new HistoryMirror(store, relay);
  mirror.connect(); await mirror.flush(); relay.frames = [];
  const chatFrames = () => relay.frames.filter(frame => frame.t === "history" && frame.chats?.length);
  const cleanup = async () => { await mirror.dispose(); await store.flush(); await rm(directory, { recursive: true, force: true }); };
  return { store, relay, mirror, chatFrames, cleanup };
}

it("gathers a burst of chat-row-only changes into one durable write per gather window", async () => {
  const { store, chatFrames, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(10_000);
  try {
    // Two devices overwriting each other produce a stream of chat rows with nothing else in them.
    for (let index = 2; index < 42; index++) {
      await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: `Title ${index}`, updatedAt: index });
      await vi.advanceTimersByTimeAsync(25);
    }
    expect(chatFrames().length).toBeLessThanOrEqual(1);
    await vi.advanceTimersByTimeAsync(SETTLED_GATHER_MS);
    expect(chatFrames().length).toBeLessThanOrEqual(2);
    expect(chatFrames().at(-1)).toMatchObject({ chats: [{ title: "Title 41" }] });
  } finally { vi.useRealTimers(); await cleanup(); }
});

it("still sends a chat row at once when Stop or shutdown flushes the mirror", async () => {
  const { store, mirror, chatFrames, cleanup } = await setup();
  try {
    await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Renamed", updatedAt: 5 });
    await mirror.flush();
    expect(chatFrames()).toEqual([expect.objectContaining({ chats: [expect.objectContaining({ title: "Renamed" })] })]);
  } finally { await cleanup(); }
});
