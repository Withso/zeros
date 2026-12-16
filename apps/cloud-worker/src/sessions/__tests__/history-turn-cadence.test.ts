import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudV2MessageRow, CloudV2WorkerFrame } from "@zeros/protocol/cloud-v2-relay";
import { SessionStore } from "../session-store";
import { DEFAULT_HISTORY_CADENCE, HistoryMirror, SETTLED_GATHER_MS, STREAMING_GATHER_MS, TURN_30S_HISTORY_CADENCE, type HistoryCadence } from "../history-mirror";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

afterEach(() => { vi.useRealTimers(); });

type HistoryFrame = Extract<CloudV2WorkerFrame, { t: "history" }>;

async function setup(options: { running?: boolean; cadence?: HistoryCadence } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "worker-turn-cadence-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Stream" });
  const relay = new FakeRelay(); relay.connected = true;
  const batches: Array<{ at: number; frames: HistoryFrame[] }> = [], all: HistoryFrame[] = [];
  const transport = Object.assign(relay, { sendHistoryBatch: async (frames: HistoryFrame[]) => {
    batches.push({ at: Date.now(), frames: structuredClone(frames) }); all.push(...structuredClone(frames)); return true;
  } });
  let cadence = options.cadence ?? TURN_30S_HISTORY_CADENCE;
  const mirror = new HistoryMirror(store, transport, () => false, value => value, undefined, () => true, undefined, () => cadence);
  mirror.connect(); await mirror.flush();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(0);
  if (options.running !== false) {
    await store.enqueue("chat", { requestId: "turn", userMessageId: "user", prompt: [{ type: "text", text: "Go" }], startedAt: 0 });
    await store.claim("chat");
    await vi.advanceTimersByTimeAsync(0);
  }
  batches.length = 0;
  const text = (id: string, chunk = "x") => store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "agent_message_chunk", messageId: id, content: { type: "text", text: chunk } } });
  const tool = (id: string) => store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: id, title: "Read", status: "pending" } } as never);
  const toolDone = (id: string) => store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" } } as never);
  const sent = () => {
    const rows = new Map<string, CloudV2MessageRow>();
    for (const frame of all) for (const row of frame.messages?.rows ?? []) rows.set(row.msgId, row);
    return rows;
  };
  /** The agent's own item ids (a message's messageId, a tool's toolCallId) for the rows of one batch. */
  const items = (batch: { frames: HistoryFrame[] }) => batch.frames.flatMap(frame => frame.messages?.rows ?? []).map(row => {
    const payload = JSON.parse(row.payload) as { messageId?: string; toolCallId?: string; text?: string };
    return payload.messageId ?? payload.toolCallId;
  });

  const setCadence = (next: HistoryCadence) => { cadence = next; };
  const cleanup = async () => { vi.useRealTimers(); await mirror.dispose(); await store.flush(); await rm(directory, { recursive: true, force: true }); };
  return { store, mirror, batches, text, tool, toolDone, sent, items, setCadence, cleanup };
}

/** Five minutes of a busy turn: short and long answers streamed every 200 ms, tools that run quietly for 20 s. */
async function busyTurn(f: Awaited<ReturnType<typeof setup>>) {
  let item = 0;
  const stream = async (ms: number) => {
    const id = `answer-${++item}`;
    for (let t = 0; t < ms; t += 200) { await f.text(id); await vi.advanceTimersByTimeAsync(200); }
  };
  const runTool = async (ms: number) => {
    const id = `tool-${++item}`;
    await f.tool(id); await vi.advanceTimersByTimeAsync(ms); await f.toolDone(id);
  };
  while (Date.now() < 300_000) {
    await stream(7_000); await runTool(3_000); await stream(45_000); await runTool(20_000); await stream(2_000);
  }
}

it("sends a long streaming turn's server copy at most once per 30 s, and every row's final version at the end", async () => {
  const f = await setup();
  try {
    await busyTurn(f);
    const during = f.batches.map(batch => batch.at);
    expect(during.length).toBeGreaterThan(0);
    for (let i = 1; i < during.length; i++) expect(during[i]! - during[i - 1]!).toBeGreaterThanOrEqual(30_000);
    expect(during.length).toBeLessThanOrEqual(Math.ceil(Date.now() / 30_000));

    await f.store.finish("chat", "turn", { stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBe(during.length + 1);
    expect(f.batches.at(-1)!.at).toBe(Date.now());
    const sent = f.sent();
    for (const row of f.store.history("chat")) expect(sent.get(row.msgId)).toEqual(row);
  } finally { await f.cleanup(); }
});

it("sends well under half of today's requests for the same busy turn", async () => {
  const counts: number[] = [];
  for (const cadence of [DEFAULT_HISTORY_CADENCE, TURN_30S_HISTORY_CADENCE]) {
    const f = await setup({ cadence });
    try {
      await busyTurn(f);
      await f.store.finish("chat", "turn", { stopReason: "end_turn" });
      await vi.advanceTimersByTimeAsync(0);
      counts.push(f.batches.length);
    } finally { await f.cleanup(); }
  }
  // Test-only measurement: history/batch requests for one busy five-minute turn.
  process.stdout.write(`busy turn history requests: ${JSON.stringify({ default: counts[0], turn30s: counts[1] })}\n`);
  expect(counts[1]! * 2).toBeLessThan(counts[0]!);
});

it("keeps server-copy progress on a long streaming answer within 30 s", async () => {
  const f = await setup();
  try {
    for (let t = 0; t < 95_000; t += 200) { await f.text("answer", "y"); await vi.advanceTimersByTimeAsync(200); }
    const versions = f.batches.flatMap(batch => batch.frames.flatMap(frame => frame.messages?.rows ?? []))
      .map(row => JSON.parse(row.payload) as { messageId?: string; text?: string }).filter(row => row.messageId === "answer").map(row => row.text!.length);
    expect(f.batches.map(batch => batch.at)).toEqual([30_000, 60_000, 90_000]);
    expect(versions).toEqual([150, 300, 450]);
  } finally { await f.cleanup(); }
});

it("keeps a turn's start, end, Stop, a new chat, a deletion and a chat edit acknowledgement immediate", async () => {
  const f = await setup();
  try {
    await f.text("a"); await f.text("b"); await f.text("c");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.batches).toHaveLength(0);
    // Stop: the gathered rows and the held tail go at once.
    expect(await f.mirror.flush()).toBe(true);
    expect(f.batches.flatMap(f.items)).toEqual(expect.arrayContaining(["a", "b", "c"]));
    const stopped = f.batches.length;

    await f.text("d"); await f.text("e");
    await f.store.finish("chat", "turn", { stopReason: "end_turn" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBeGreaterThan(stopped);
    expect(f.batches.at(-1)!.frames.flatMap(frame => frame.messages?.rows ?? [])).toContainEqual(f.store.history("chat").at(-1));

    let count = f.batches.length;
    await f.store.enqueue("chat", { requestId: "turn-2", userMessageId: "user-2", prompt: [{ type: "text", text: "Again" }], startedAt: 1 });
    await f.store.claim("chat"); await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBeGreaterThan(count);

    count = f.batches.length;
    await f.store.upsert({ id: "other", folder: WORKSPACE_KEY, title: "New" });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBeGreaterThan(count);

    count = f.batches.length;
    await f.store.delete("other");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBeGreaterThan(count);
    expect(f.batches.at(-1)!.frames).toContainEqual({ t: "history", chatDeletions: ["other"] });

    count = f.batches.length;
    f.mirror.acknowledgeChatEdit("chat", "7");
    await vi.advanceTimersByTimeAsync(0);
    expect(f.batches.length).toBe(count + 1);
    expect(f.batches.at(-1)!.frames[0]).toMatchObject({ chatEditAcks: [{ chatId: "chat", version: "7" }] });
  } finally { await f.cleanup(); }
});

it("keeps the 2 s gather outside a turn", async () => {
  const f = await setup({ running: false });
  try {
    await f.text("a"); await f.text("b");
    await vi.advanceTimersByTimeAsync(SETTLED_GATHER_MS - 1);
    expect(f.batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(f.batches).toHaveLength(1);
  } finally { await f.cleanup(); }
});

it("keeps today's timings without the negotiated cadence", async () => {
  const f = await setup({ cadence: DEFAULT_HISTORY_CADENCE });
  try {
    expect(DEFAULT_HISTORY_CADENCE).toEqual({ heldQuietMs: 5_000, heldProgressMs: 10_000, streamingGatherMs: STREAMING_GATHER_MS });
    // A held tail goes after 5 s of quiet; settled rows gather for 6 s and the quiet tail joins them.
    await f.text("a");
    await vi.advanceTimersByTimeAsync(5_000);
    await f.text("b"); await f.text("c");
    await vi.advanceTimersByTimeAsync(STREAMING_GATHER_MS);
    expect(f.batches.map(batch => batch.at)).toEqual([5_000, 11_000]);
    expect(f.items(f.batches[1]!)).toEqual(["b", "c"]);
  } finally { await f.cleanup(); }
});

it("applies a cadence the control plane offers later, and drops it again", async () => {
  const f = await setup({ cadence: DEFAULT_HISTORY_CADENCE });
  try {
    f.setCadence(TURN_30S_HISTORY_CADENCE);
    await f.text("a"); await f.text("b");
    await vi.advanceTimersByTimeAsync(STREAMING_GATHER_MS);
    expect(f.batches).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000 - STREAMING_GATHER_MS);
    expect(f.batches.map(batch => batch.at)).toEqual([30_000]);
    await f.mirror.flush();
    f.setCadence(DEFAULT_HISTORY_CADENCE);
    const count = f.batches.length;
    await f.text("c"); await f.text("d");
    await vi.advanceTimersByTimeAsync(STREAMING_GATHER_MS);
    expect(f.batches.length).toBe(count + 1);
  } finally { await f.cleanup(); }
});

it("sends each long tool's start and result while the turn runs, with the creation time of its call", async () => {
  // Run 13 D4: three 590 s commands back to back; the model issued the third and a `date -u` in one message.
  const f = await setup();
  try {
    const call = (id: string) => f.store.fold("chat", { sessionId: "exec", update: { sessionUpdate: "tool_call", toolCallId: id, title: "Bash", kind: "execute", status: "pending" } } as never);
    const payload = (row: CloudV2MessageRow | undefined) => row && JSON.parse(row.payload) as { status: string; createdAt: number; settledAt?: number };
    const sentTool = (id: string) => payload([...f.sent().values()].find(row => (JSON.parse(row.payload) as { toolCallId?: string }).toolCallId === id));
    await call("bash-1");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentTool("bash-1")).toMatchObject({ status: "pending", createdAt: 0 });
    for (const [done, next, at] of [["bash-1", "bash-2", 590_000], ["bash-2", "bash-3", 1_180_000]] as const) {
      await vi.advanceTimersByTimeAsync(at - Date.now());
      await f.toolDone(done); await call(next);
      if (next === "bash-3") { await vi.advanceTimersByTimeAsync(400); await call("date"); }
      await vi.advanceTimersByTimeAsync(30_000);
      // Within one 30 s window of happening, not at the turn's end.
      expect(sentTool(done)).toMatchObject({ status: "completed", settledAt: at });
      expect(sentTool(next)).toMatchObject({ status: "pending", createdAt: at });
    }
    // The parallel call's row is created when it was issued, though it runs after the third command.
    expect(sentTool("date")).toMatchObject({ status: "pending", createdAt: 1_180_400 });
    await vi.advanceTimersByTimeAsync(1_770_000 - Date.now());
    await f.toolDone("bash-3"); await f.toolDone("date");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentTool("bash-3")).toMatchObject({ status: "completed", createdAt: 1_180_000, settledAt: 1_770_000 });
    expect(sentTool("date")).toMatchObject({ status: "completed", createdAt: 1_180_400, settledAt: 1_770_000 });
    // At most one request per 30 s while the turn ran.
    const at = f.batches.map(batch => batch.at);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(30_000);
  } finally { await f.cleanup(); }
});
