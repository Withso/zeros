import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionStore } from "../session-store";
import { HistoryMirror } from "../history-mirror";
import { HistoryMirrorMetrics, HISTORY_METRICS_WINDOW_MS, type HistoryMirrorWindow } from "../history-mirror-metrics";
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
    expect(window).toMatchObject({ chatOnly: 3, failedRequests: 0, chatFields: { new: 1, updatedAt: 2, title: 1 } });
    expect(window!.requests).toBe(window!.frames);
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
  expect(parse(lines)).toEqual([expect.objectContaining({ requests: 2, failedRequests: 1, messageFrames: 1, deletions: 1, chatOnly: 0 })]);
  metrics.flush();
  expect(parse(lines)[1]).toMatchObject({ requests: 1, chatOnly: 1, chatFields: { new: 1 } });
});
