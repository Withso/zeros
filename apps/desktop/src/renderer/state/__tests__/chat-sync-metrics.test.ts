import { afterEach, expect, it, vi } from "vitest";
import { ChatSyncMetrics, CHAT_SYNC_WINDOW_MS, type ChatSyncWindow } from "../chat-sync-metrics";
import { subscribeChatSnapshots } from "../chat-snapshot-subscription";
import { persistedChatDiff, samePersistedChat } from "../chat-reconciliation";
import { RuntimeClient } from "../../platform/bridge/ws-client";
import type { ChatThread } from "../store";

afterEach(() => vi.restoreAllMocks());

function clocked() {
  let now = 0;
  const windows: ChatSyncWindow[] = [];
  const metrics = new ChatSyncMetrics(window => windows.push(window), () => now);
  return { metrics, windows, advance: (ms: number) => { now += ms; } };
}

it("summarizes one active window and stays silent while idle", () => {
  const { metrics, windows, advance } = clocked();
  metrics.flush();
  expect(windows).toEqual([]);
  metrics.change();
  const first = metrics.pullStarted();
  advance(40);
  metrics.change();
  const second = metrics.pullStarted();
  advance(10);
  metrics.pullSettled(first, "superseded");
  advance(30);
  metrics.pullSettled(second, "applied");
  metrics.pushed([{ id: "a", fields: ["updatedAt"] }, { id: "a", fields: ["updatedAt", "providerMetadata"] }]);
  advance(CHAT_SYNC_WINDOW_MS);
  metrics.change();
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({
    changes: 2, pulls: 2, applied: 1, superseded: 1, failed: 0, pullMsMax: 40, changeToApplyMsMax: 80,
    pushes: 1, pushedRows: 2, repushedRows: 1, pushFields: { updatedAt: 2, providerMetadata: 1 },
  });
});

it("a change that arrives after a pull starts waits for a later pull", () => {
  const { metrics, windows, advance } = clocked();
  const pull = metrics.pullStarted();
  advance(5);
  metrics.change();
  advance(5);
  metrics.pullSettled(pull, "applied");
  const next = metrics.pullStarted();
  advance(20);
  metrics.pullSettled(next, "applied");
  metrics.flush();
  expect(windows[0]?.changeToApplyMsMax).toBe(25);
});

it("counts replies dropped because a newer change pull started", async () => {
  const replies: Array<(value: unknown) => void> = [];
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(() => new Promise(resolve => replies.push(resolve)) as never);
  const bridge = new RuntimeClient();
  (bridge as unknown as { setStatus(next: string): void }).setStatus("connected");
  const windows: ChatSyncWindow[] = [];
  const onSnapshot = vi.fn();
  const off = subscribeChatSnapshots({ bridge, onSnapshot, onError: vi.fn(), onLocalReadinessChange: vi.fn(),
    metrics: new ChatSyncMetrics(window => windows.push(window)) });
  const incoming = bridge as unknown as { handleIncoming(message: unknown): void };
  incoming.handleIncoming({ type: "DB_CHANGED", kinds: ["chats"] });
  incoming.handleIncoming({ type: "DB_CHANGED", kinds: ["chats"] });
  const reply = { type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [] } };
  for (const resolve of replies) resolve(reply);
  await new Promise(resolve => setTimeout(resolve, 0));
  off();
  expect(onSnapshot).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({ changes: 2, pulls: 3, applied: 1, superseded: 2 });
  bridge.dispose();
});

it("names exactly the fields samePersistedChat compares", () => {
  const base = { id: "c", folder: "/f", title: "T", createdAt: 1, updatedAt: 2, agentId: "claude", additionalDirectories: ["/a"] } as ChatThread;
  expect(persistedChatDiff(base, { ...base })).toEqual([]);
  const changes: Array<[Partial<ChatThread>, string]> = [
    [{ updatedAt: 3 }, "updatedAt"], [{ title: "U" }, "title"], [{ additionalDirectories: ["/b"] }, "additionalDirectories"],
    [{ composerModeRevision: 1 }, "composerModeRevision"], [{ sessionId: "s" }, "sessionId"],
  ];
  for (const [change, field] of changes) {
    const other = { ...base, ...change };
    expect(samePersistedChat(base, other)).toBe(false);
    expect(persistedChatDiff(base, other)).toEqual([field]);
  }
});
