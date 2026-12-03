import { mkdtemp, open, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate } from "@zeros/protocol/agent-messages";
import { SessionStore } from "../session-store";
import { HistoryMirror, STREAMING_GATHER_MS } from "../history-mirror";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, open: vi.fn(fs.open) };
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "worker-cadence-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Stream" });
  await store.enqueue("chat", { requestId: "turn", userMessageId: "user", prompt: [{ type: "text", text: "Go" }], startedAt: 0 });
  await store.claim("chat");
  // Stable identity also lets us compare with an unthrottled applyUpdate fold.
  await store.importMessages("chat", [{ msgId: "answer", kind: "text", createdAt: 0, payload: JSON.stringify({
    id: "answer", kind: "text", role: "agent", messageId: "stream", createdAt: 0, text: "",
  }) }]);
  const relay = new FakeRelay(); relay.connected = true;
  const mirror = new HistoryMirror(store, relay);
  mirror.connect(); await mirror.flush(); relay.frames = [];
  const chunk = () => ({ sessionId: "exec", update: { sessionUpdate: "agent_message_chunk" as const, messageId: "stream", content: { type: "text" as const, text: "x".repeat(100) } } });
  const cleanup = async () => { await mirror.dispose(); await store.flush(); await rm(directory, { recursive: true, force: true }); };
  return { directory, store, relay, mirror, chunk, cleanup };
}

it("bounds a 300-delta stream and preserves the final mirror and atomic disk snapshot", async () => {
  const { directory, store, relay, mirror, chunk, cleanup } = await setup();
  const disk = { writes: 0, bytes: 0, fsyncs: 0 };
  const realOpen = vi.mocked(open).getMockImplementation()!;
  vi.mocked(open).mockImplementation(async (...args) => {
    const file = await realOpen(...args);
    const write = file.writeFile.bind(file), sync = file.sync.bind(file);
    vi.spyOn(file, "writeFile").mockImplementation(async (data, options) => {
      disk.writes++; disk.bytes += Buffer.byteLength(data as string); return write(data, options);
    });
    vi.spyOn(file, "sync").mockImplementation(async () => { disk.fsyncs++; return sync(); });
    return file;
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    const mirrored = new Map(store.history("chat").map(row => [row.msgId, row]));
    let expected = store.snapshot("chat")!.messages;
    for (let i = 0; i < 300; i++) {
      const notification = chunk();
      expected = applyUpdate(expected, notification);
      await store.fold("chat", notification);
      await vi.advanceTimersByTimeAsync(10);
    }
    await store.finish("chat", "turn", { stopReason: "end_turn" });
    await tick(); // Completion must flush without advancing the cadence timer.
    const frames = relay.frames.filter(frame => frame.t === "history");
    for (const row of frames.flatMap(frame => frame.messages?.rows ?? [])) mirrored.set(row.msgId, row);
    const final = store.history("chat").find(row => row.msgId === "answer")!;
    const saved = JSON.parse(await readFile(join(directory, (await readdir(directory)).find(name => name.endsWith(".json"))!), "utf8"));
    const counts = { frames: frames.length, transactions: frames.length,
      mirrorBytes: frames.reduce((n, frame) => n + Buffer.byteLength(JSON.stringify(frame)), 0), ...disk };
    // Test-only measurements; each history frame maps to one writeHistory transaction.
    process.stdout.write(`300-delta persistence: ${JSON.stringify(counts)}\n`);
    expect(store.snapshot("chat")!.messages).toEqual(expected);
    expect(mirrored.get("answer")).toEqual(final);
    expect([...mirrored.values()]).toEqual(store.history("chat"));
    expect(saved.rows).toEqual(store.history("chat"));
    expect(saved.inbox[0].state).toBe("completed");
    expect(counts.frames).toBeLessThanOrEqual(4);
    expect(disk.writes).toBeLessThanOrEqual(7);
    expect(disk.fsyncs).toBe(disk.writes * 2);
    await mirror.flush();
  } finally { await cleanup(); }
});

it.each(["finish", "metadata", "delete", "shutdown", "reconnect"])("flushes pending rows immediately on %s", async action => {
  const { store, relay, mirror, chunk, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    await store.fold("chat", chunk()); await tick();
    expect(relay.frames).toEqual([]);
    if (action === "finish") await store.finish("chat", "turn", { stopReason: "end_turn" });
    if (action === "metadata") await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Renamed" });
    if (action === "delete") await store.delete("chat");
    if (action === "shutdown") await mirror.dispose();
    if (action === "reconnect") { mirror.disconnect(); mirror.connect(); }
    await tick();
    const frames = relay.frames.filter(frame => frame.t === "history");
    if (action === "delete") {
      expect(frames).toEqual([{ t: "history", chatDeletions: ["chat"] }]);
    } else {
      expect(frames.flatMap(frame => frame.messages?.rows ?? []).find(row => row.msgId === "answer"))
        .toEqual(store.history("chat").find(row => row.msgId === "answer"));
    }
  } finally { await cleanup(); }
});

it("R3: sends a streaming item to the control plane only when it is whole, never token by token", async () => {
  const { store, relay, mirror, chunk, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    // 300 deltas across 60 seconds: the live relay carries them; the server copy gets progress at most every 10 s.
    for (let i = 0; i < 300; i++) { await store.fold("chat", chunk()); await vi.advanceTimersByTimeAsync(200); }
    expect(relay.frames.filter(frame => frame.t === "history").length).toBeLessThanOrEqual(6);
    // The next item starts: the previous one is whole and its final version goes within the two-second gather.
    await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: "tool", title: "Read", status: "pending" } } as never);
    await vi.advanceTimersByTimeAsync(2000);
    const versions = relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).filter(row => row.msgId === "answer");
    expect(JSON.parse(versions.at(-1)!.payload).text).toBe("x".repeat(30_000));
    // The turn's end releases the new tail.
    await store.finish("chat", "turn", { stopReason: "end_turn" });
    await mirror.flush();
    const all = new Map(relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).map(row => [row.msgId, row]));
    // Every row this turn produced reached the control plane in its final version.
    const produced = store.history("chat").filter(row => row.msgId === "answer" || row.kind === "tool");
    expect(produced.length).toBe(2);
    for (const row of produced) expect(all.get(row.msgId)).toEqual(row);
  } finally { await cleanup(); }
});

it("R3: a final flush (Stop) sends the held streaming item", async () => {
  const { store, relay, mirror, chunk, cleanup } = await setup();
  try {
    for (let i = 0; i < 5; i++) await store.fold("chat", chunk());
    expect(relay.frames.filter(frame => frame.t === "history")).toEqual([]);
    expect(await mirror.flush()).toBe(true);
    const answer = relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).find(row => row.msgId === "answer");
    expect(JSON.parse(answer!.payload).text).toBe("x".repeat(500));
  } finally { await cleanup(); }
});

it("R3: a burst of completed tool items gathers into one write", async () => {
  const { store, relay, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    for (let i = 0; i < 10; i++) {
      await store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: `tool-${i}`, title: "Read", status: "pending" } } as never);
      await vi.advanceTimersByTimeAsync(50);
    }
    await vi.advanceTimersByTimeAsync(STREAMING_GATHER_MS);
    // Nine whole items (the tenth is still the streaming tail) in at most two frames, never one per item.
    const frames = relay.frames.flatMap(frame => frame.t === "history" && frame.messages ? [frame.messages] : []);
    expect(frames.length).toBeLessThanOrEqual(2);
    expect(frames.flatMap(messages => messages.rows).filter(row => row.kind === "tool").length).toBeGreaterThanOrEqual(9);
  } finally { await cleanup(); }
});

it("R3: an edit with no rows while the turn runs (outbox accept/report) keeps holding; the turn's end sends at once", async () => {
  const { store, relay, chunk, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    for (let i = 0; i < 10; i++) { await store.fold("chat", chunk()); await vi.advanceTimersByTimeAsync(200); }
    // Changes saved session state only, as acceptOutbox and reportOutbox do: no row, no chat row.
    await store.update("chat", draft => { draft.continuation = (draft.continuation ?? 0) + 1; });
    for (let i = 0; i < 30; i++) { await store.fold("chat", chunk()); await vi.advanceTimersByTimeAsync(200); }
    // Eight seconds of tokens and an edit: nothing until the 10-second progress mark.
    expect(relay.frames.filter(frame => frame.t === "history")).toEqual([]);
    await store.finish("chat", "turn", { stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(0);
    const answer = relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).filter(row => row.msgId === "answer").at(-1);
    expect(JSON.parse(answer!.payload).text).toBe("x".repeat(4000));
  } finally { await cleanup(); }
});

it("R3: an edit with no rows after the turn ended releases the held row at once", async () => {
  const { store, relay, chunk, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    await store.finish("chat", "turn", { stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(0); relay.frames = [];
    await store.fold("chat", chunk());
    await store.update("chat", draft => { draft.continuation = (draft.continuation ?? 0) + 1; });
    await vi.advanceTimersByTimeAsync(0);
    expect(relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).some(row => row.msgId === "answer")).toBe(true);
  } finally { await cleanup(); }
});

it("R3: a row folded with nothing after it reaches the control plane within the quiet window", async () => {
  const { store, relay, chunk, cleanup } = await setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  try {
    await store.fold("chat", chunk());
    await vi.advanceTimersByTimeAsync(4_000);
    expect(relay.frames.filter(frame => frame.t === "history")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_500);
    const answer = relay.frames.filter(frame => frame.t === "history").flatMap(frame => frame.messages?.rows ?? []).find(row => row.msgId === "answer");
    expect(JSON.parse(answer!.payload).text).toBe("x".repeat(100));
  } finally { await cleanup(); }
});

it("R3 history-batch-v1: one drain sends every ready chat's frames in one request, each chat contiguous", async () => {
  const { store, relay, mirror, cleanup } = await setup();
  await mirror.dispose();
  const batches: Array<Array<{ chats?: unknown; messages?: { chatId: string } }>> = [];
  let hold: Promise<void> | undefined, release!: () => void;
  // A real request takes a network round trip; changes that queue meanwhile ride in the next request.
  const transport = { send: async () => true, sendHistoryBatch: async (frames: never[]) => { batches.push(frames); await hold; return true; } } as never;
  const batched = new HistoryMirror(store, transport, () => true, value => value, undefined, () => true);
  try {
    batched.connect(); await batched.flush(); batches.length = 0;
    hold = new Promise(resolve => { release = resolve; });
    await store.upsert({ id: "second", folder: WORKSPACE_KEY, title: "Second" });
    await store.importMessages("second", [{ msgId: "b1", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "b1", kind: "text", role: "agent", messageId: "m", createdAt: 1, text: "b" }) }]);
    await store.importMessages("chat", [{ msgId: "a1", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "a1", kind: "text", role: "agent", messageId: "m", createdAt: 1, text: "a" }) }]);
    release();
    await batched.flush();
    // The first request was in flight; everything that queued meanwhile, from both chats, went in one more.
    expect(batches.length).toBe(2);
    const chats = batches[1]!.map(frame => frame.messages?.chatId ?? "row");
    expect(new Set(chats.filter(chat => chat !== "row"))).toEqual(new Set(["chat", "second"]));
    // Each chat's frames are contiguous: no other chat's frame falls between them.
    const seen: string[] = [];
    for (const chat of chats) if (seen.at(-1) !== chat) seen.push(chat);
    expect(new Set(seen).size).toBe(seen.length);
    expect(relay.frames.filter(frame => frame.t === "history")).toEqual([]);
  } finally { await batched.dispose(); await cleanup(); }
});

it("R3 history-batch-v1: a chat larger than one batch goes in order across requests, its replacement only in the first", async () => {
  const { store, mirror, cleanup } = await setup();
  await mirror.dispose();
  await store.importMessages("chat", Array.from({ length: 1000 }, (_, index) => ({ msgId: `big-${String(index).padStart(4, "0")}`, kind: "text", createdAt: index,
    payload: JSON.stringify({ id: `big-${index}`, kind: "text", role: "agent", messageId: "m", createdAt: index, text: "y".repeat(1000) }) })));
  const batches: Array<Array<{ messages?: { chatId: string; replace?: true; rows: Array<{ msgId: string }> } }>> = [];
  const transport = { send: async () => true, sendHistoryBatch: async (frames: never[]) => { batches.push(frames); return true; } } as never;
  const batched = new HistoryMirror(store, transport, () => true, value => value, undefined, () => true);
  try {
    batched.connect(); await batched.flush();
    expect(batches.length).toBeGreaterThan(1);
    const messageFrames = batches.flat().filter(frame => frame.messages);
    expect(messageFrames.filter(frame => frame.messages!.replace).length).toBe(1);
    expect(messageFrames[0]!.messages!.replace).toBe(true);
    const ids = messageFrames.flatMap(frame => frame.messages!.rows.map(row => row.msgId)).filter(id => id.startsWith("big-"));
    expect(ids).toEqual([...ids].sort());
    expect(ids).toHaveLength(1000);
  } finally { await batched.dispose(); await cleanup(); }
});
