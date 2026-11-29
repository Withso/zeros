import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionStore } from "../session-store";
import { HistoryMirror } from "../history-mirror";
import { HistoryMirrorMetrics, HISTORY_METRICS_MAX_BASELINES, HISTORY_METRICS_WINDOW_MS, type HistoryMirrorWindow } from "../history-mirror-metrics";
import { FakeRelay, WORKSPACE_KEY } from "../../__tests__/worker-fixtures";

const parse = (lines: string[]) => lines.map(line => {
  expect(line.startsWith("history-mirror ")).toBe(true);
  return JSON.parse(line.slice("history-mirror ".length)) as HistoryMirrorWindow;
});

it("names the chat-row fields that made each chat-only frame", async () => {
  const directory = await mkdtemp(join(tmpdir(), "worker-history-metrics-"));
  const store = await SessionStore.open(directory, WORKSPACE_KEY);
  const relay = new FakeRelay(); relay.connected = true;
  const lines: string[] = [];
  const mirror = new HistoryMirror(store, relay, () => false, value => value, undefined, () => false, new HistoryMirrorMetrics(line => lines.push(line)));
  try {
    await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "First", updatedAt: 1 });
    mirror.connect(); await mirror.flush();
    await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "First", updatedAt: 2 });
    await mirror.flush();
    await store.upsert({ id: "chat", folder: WORKSPACE_KEY, title: "Second", updatedAt: 3 });
    await mirror.flush();
    await mirror.dispose();
    const [window] = parse(lines);
    expect(window).toMatchObject({ chatOnly: 3, failedSends: 0, chatFields: { new: 1, updatedAt: 2, title: 1 } });
    expect(window!.sends).toBe(window!.frames);
    expect(JSON.stringify(window)).not.toContain("Second");
  } finally {
    await store.flush(); await rm(directory, { recursive: true, force: true });
  }
});

it("writes nothing while idle and one line per active window", () => {
  let now = 0;
  const lines: string[] = [];
  const metrics = new HistoryMirrorMetrics(line => lines.push(line), () => now);
  metrics.flush();
  expect(lines).toEqual([]);
  metrics.sending([{ t: "history", messages: { chatId: "c", rows: [] } }])(true);
  now += 50;
  metrics.sending([{ t: "history", chatDeletions: ["c"] }])(false);
  now += HISTORY_METRICS_WINDOW_MS;
  metrics.sending([{ t: "history", chats: [{ id: "c" }] as never }])(true);
  expect(parse(lines)).toEqual([expect.objectContaining({ sends: 2, failedSends: 1, messageFrames: 1, deletions: 1, chatOnly: 0 })]);
  metrics.flush();
  expect(parse(lines)[1]).toMatchObject({ sends: 1, chatOnly: 1, chatFields: { new: 1 } });
});

it("records a send that crosses a window boundary whole, in the window it settles in", () => {
  let now = 0;
  const lines: string[] = [];
  const metrics = new HistoryMirrorMetrics(line => lines.push(line), () => now);
  metrics.sending([{ t: "history", messages: { chatId: "c", rows: [] } }])(true);
  now = HISTORY_METRICS_WINDOW_MS - 10;
  const settle = metrics.sending([{ t: "history", chats: [{ id: "c" }] as never }, { t: "history", chatDeletions: ["d"] }]);
  now = HISTORY_METRICS_WINDOW_MS + 10;
  settle(false);
  settle(true);
  metrics.flush();
  expect(parse(lines)).toEqual([
    expect.objectContaining({ sends: 1, failedSends: 0, frames: 1, messageFrames: 1 }),
    expect.objectContaining({ sends: 1, failedSends: 1, frames: 2, chatOnly: 1, deletions: 1, chatFields: { new: 1 } }),
  ]);
});

it("keeps a bounded set of chat baselines and treats an evicted one as new", () => {
  const lines: string[] = [];
  const metrics = new HistoryMirrorMetrics(line => lines.push(line), () => 0);
  const chat = (id: string, updatedAt: number) => ({ t: "history" as const, chats: [{ id, updatedAt }] as never });
  metrics.sending([chat("first", 1)])(true);
  for (let index = 0; index < HISTORY_METRICS_MAX_BASELINES; index++) metrics.sending([chat(`other-${index}`, 1)])(true);
  metrics.sending([chat("first", 2)])(true);
  metrics.sending([chat("first", 3)])(true);
  metrics.flush();
  expect(parse(lines)[0]!.chatFields).toEqual({ new: HISTORY_METRICS_MAX_BASELINES + 2, updatedAt: 1 });
});

it("estimates the median from a uniform sample once a window passes 256 sends", () => {
  let now = 0;
  const lines: string[] = [];
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const metrics = new HistoryMirrorMetrics(line => lines.push(line), () => now, random);
  const send = (ms: number) => { const settle = metrics.sending([]); now += ms; settle(true); };
  for (let index = 0; index < 256; index++) send(1);
  for (let index = 0; index < 768; index++) send(20);
  metrics.flush();
  expect(parse(lines)[0]).toMatchObject({ sends: 1024, sendMsP50: 20, sendMsMax: 20 });
});
