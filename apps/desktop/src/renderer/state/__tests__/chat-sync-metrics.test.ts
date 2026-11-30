import { afterEach, expect, it, vi } from "vitest";
import { ChatSyncMetrics, CHAT_SYNC_MAX_PUSHED_IDS, CHAT_SYNC_PENDING_EXPIRY_MS, CHAT_SYNC_WINDOW_MS, type ChatSyncWindow } from "../chat-sync-metrics";
import { subscribeChatSnapshots, type ChatPaintTrace } from "../chat-snapshot-subscription";
import { chatsAheadOfEngine, persistedChatDiff, sameMirroredChat, samePersistedChat } from "../chat-reconciliation";
import { RuntimeClient } from "../../platform/bridge/ws-client";
import type { ChatThread } from "../store";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function clocked() {
  let now = 0;
  const windows: ChatSyncWindow[] = [];
  const metrics = new ChatSyncMetrics(window => windows.push(window), () => now);
  return { metrics, windows, advance: (ms: number) => { now += ms; } };
}

const localAt = (at: number) => new Map([["local", at]]);

it("summarizes one active window and stays silent while idle", () => {
  const { metrics, windows, advance } = clocked();
  metrics.flush();
  expect(windows).toEqual([]);
  metrics.change(["local"]);
  const first = metrics.pullStarted();
  advance(40);
  metrics.change(["local"]);
  const second = metrics.pullStarted();
  advance(10);
  metrics.pullSettled(first, "superseded");
  advance(30);
  metrics.pullSettled(second, "applied", localAt(second));
  metrics.pushed([{ id: "a", fields: ["updatedAt"] }, { id: "a", fields: ["updatedAt", "providerMetadata"] }]);
  advance(CHAT_SYNC_WINDOW_MS);
  metrics.change(["local"]);
  expect(windows).toHaveLength(1);
  expect(windows[0]).toMatchObject({
    changes: 2, pulls: 2, applied: 1, superseded: 1, failed: 0, pullMsMax: 40, changeToApplyMsMax: 80,
    pushes: 1, pushedRows: 2, repushedRows: 1, repushSaturated: false, pushFields: { updatedAt: 2, providerMetadata: 1 },
  });
});

it("a change that arrives after a pull starts waits for a later pull", () => {
  const { metrics, windows, advance } = clocked();
  const pull = metrics.pullStarted();
  advance(5);
  metrics.change(["local"]);
  advance(5);
  metrics.pullSettled(pull, "applied", localAt(pull));
  const next = metrics.pullStarted();
  advance(20);
  metrics.pullSettled(next, "applied", localAt(next));
  metrics.flush();
  expect(windows[0]?.changeToApplyMsMax).toBe(25);
});

it("keeps a Local change open through a reply that leaves Local unconfirmed", () => {
  const { metrics, windows, advance } = clocked();
  metrics.change(["local"]);
  const retained = metrics.pullStarted();
  advance(10);
  metrics.pullSettled(retained, "applied", new Map([["cloud:a", 5]]));
  advance(30);
  const confirmed = metrics.pullStarted();
  advance(10);
  metrics.pullSettled(confirmed, "applied", localAt(confirmed));
  metrics.flush();
  expect(windows[0]?.changeToApplyMsMax).toBe(50);
});

it("closes a cloud change only when its rows come from a read that started after it", () => {
  const { metrics, windows, advance } = clocked();
  advance(100);
  metrics.change(["cloud:a"]);
  const cached = metrics.pullStarted();
  advance(5);
  // The aggregate answered from the peer's earlier read while a new one runs.
  metrics.pullSettled(cached, "applied", new Map([["cloud:a", 50]]));
  advance(200);
  const fresh = metrics.pullStarted();
  advance(5);
  metrics.pullSettled(fresh, "applied", new Map([["cloud:a", 110]]));
  metrics.flush();
  expect(windows[0]?.changeToApplyMsMax).toBe(210);
});

it("forgets open changes when a subscription ends but keeps them across a window rollover", () => {
  const { metrics, windows, advance } = clocked();
  metrics.change(["local"]);
  advance(CHAT_SYNC_WINDOW_MS);
  const later = metrics.pullStarted();
  metrics.pullSettled(later, "applied", localAt(later));
  metrics.flush();
  expect(windows.map(window => window.changeToApplyMsMax)).toEqual([0, CHAT_SYNC_WINDOW_MS]);
  metrics.change(["local"]);
  metrics.end();
  advance(10);
  const next = metrics.pullStarted();
  metrics.pullSettled(next, "applied", localAt(next));
  metrics.flush();
  expect(windows.at(-1)?.changeToApplyMsMax).toBe(0);
});

it("bounds open changes and remembered push IDs and says when either is cut", () => {
  const { metrics, windows, advance } = clocked();
  metrics.change(Array.from({ length: 65 }, (_, index) => `cloud:${index}`));
  metrics.pushed(Array.from({ length: CHAT_SYNC_MAX_PUSHED_IDS + 1 }, (_, index) => ({ id: `chat-${index}`, fields: ["new"] })));
  advance(CHAT_SYNC_PENDING_EXPIRY_MS);
  metrics.flush();
  expect(windows[0]).toMatchObject({ untrackedChanges: 1, expiredChanges: 64, repushSaturated: true, pushedRows: CHAT_SYNC_MAX_PUSHED_IDS + 1 });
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

it("does not count worker-owned fields as a reason to push a cloud chat", () => {
  const cloud = { id: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/c",
    folder: "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222", title: "T", createdAt: 1, updatedAt: 2 } as ChatThread;
  const binding = { version: 1 as const, providerId: "codex", kind: "native" as const, resumeId: "r" };
  const workerOnly = { ...cloud, sessionId: "s", providerBinding: binding, createdAt: 9, composerModeRevision: 3 };
  expect(sameMirroredChat(cloud, workerOnly)).toBe(true);
  expect(sameMirroredChat(cloud, { ...cloud, title: "U" })).toBe(false);
  expect(sameMirroredChat(cloud, { ...cloud, providerBinding: binding })).toBe(true);
  const local = { ...cloud, id: "c", folder: "/repo" };
  expect(sameMirroredChat(local, { ...local, sessionId: "s" })).toBe(false);
  expect(sameMirroredChat(local, { ...local, providerBinding: binding })).toBe(false);
});

it("times a change already applied from a delta from when it arrived", () => {
  const { metrics, windows, advance } = clocked();
  advance(100);
  const arrived = 100;
  advance(3);
  metrics.change(["cloud:a"], arrived);
  const pull = metrics.pullStarted();
  advance(7);
  metrics.pullSettled(pull, "applied", new Map([["cloud:a", arrived]]));
  metrics.flush();
  expect(windows[0]?.changeToApplyMsMax).toBe(10);
});

it("writes back a cloud chat only for fields its worker stores, and a Local chat for any field", () => {
  const binding = { version: 1 as const, providerId: "codex", kind: "native" as const, resumeId: "r" };
  const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const cloud = { id: `${folder}/c`, folder, title: "T", createdAt: 1, updatedAt: 2 } as ChatThread;
  const local = { id: "l", folder: "/repo", title: "T", createdAt: 1, updatedAt: 2 } as ChatThread;
  const engine = new Map([[cloud.id, cloud], [local.id, local]]);
  const bound = [{ ...cloud, sessionId: "s", providerBinding: binding }, { ...local, sessionId: "s", providerBinding: binding }];
  expect(chatsAheadOfEngine(bound, engine).map(chat => chat.id)).toEqual([local.id]);
  expect(chatsAheadOfEngine([{ ...cloud, title: "Renamed", updatedAt: 3 }], engine).map(chat => chat.title)).toEqual(["Renamed"]);
  expect(chatsAheadOfEngine([{ ...cloud, title: "Older", updatedAt: 1 }], engine)).toEqual([]);
});

it("traces when a numbered cloud change was painted, for pairing two Macs' logs", async () => {
  const cloudKey = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  let readAt = -Infinity; // the snapshot's read time for this workspace; a change is painted only by a read at or after it
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async () =>
    ({ type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [], cloudReadAt: { [cloudKey]: readAt } } }) as never);
  const bridge = new RuntimeClient();
  (bridge as unknown as { setStatus(next: string): void }).setStatus("connected");
  const windows: ChatSyncWindow[] = [];
  const traces: ChatPaintTrace[] = [];
  const onSnapshot = vi.fn();
  const off = subscribeChatSnapshots({ bridge, onSnapshot, onError: vi.fn(), onLocalReadinessChange: vi.fn(),
    metrics: new ChatSyncMetrics(window => windows.push(window)), trace: line => traces.push(line) });
  const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const incoming = bridge as unknown as { handleIncoming(message: unknown): void };
  const notice = (sequence: number) => { const at = performance.now(); incoming.handleIncoming({ type: "DB_CHANGED", kinds: ["chats"], cloudWorkspace: cloud,
    chatChangeSource: "delta", chatChangeAt: at, chatChangeFeed: { epoch: "0123456789abcdef", sequence } }); return at; };
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(1)); // the subscription's initial snapshot
  // A snapshot whose read of this workspace predates the change did not paint it.
  notice(41);
  // Its snapshot has been applied and its frame has passed (two task turns cover the frame fallback), with no trace.
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(2));
  for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(traces).toEqual([]);
  readAt = Number.MAX_SAFE_INTEGER;
  notice(42);
  await vi.waitFor(() => expect(traces.map(line => line.sequence)).toEqual([41, 42]));
  traces.splice(0, 1);
  expect(traces[0]).toMatchObject({ epoch: "01234567", sequence: 42, receivedAtMs: expect.any(Number), paintedAtMs: expect.any(Number) });
  expect(traces[0]!.receiptToPaintMs).toBeGreaterThanOrEqual(0);
  off();
  expect(windows.at(-1)).toMatchObject({ paints: 2 });
  bridge.dispose();
});

it("leaves a change applied after a frame starts for the next frame", async () => {
  const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  const runFrames = () => { for (const frame of frames.splice(0)) frame(performance.now()); };
  vi.spyOn(RuntimeClient.prototype, "request").mockImplementation(async () =>
    ({ type: "WORKSPACE_RESPONSE", result: { chats: [], chatDeletions: [], cloudReadAt: { [cloud]: Number.MAX_SAFE_INTEGER } } }) as never);
  const bridge = new RuntimeClient();
  (bridge as unknown as { setStatus(next: string): void }).setStatus("connected");
  const traces: ChatPaintTrace[] = [];
  const onSnapshot = vi.fn();
  const off = subscribeChatSnapshots({ bridge, onSnapshot, onError: vi.fn(), onLocalReadinessChange: vi.fn(),
    metrics: new ChatSyncMetrics(() => {}), trace: line => traces.push(line) });
  const incoming = bridge as unknown as { handleIncoming(message: unknown): void };
  const notice = (sequence: number) => incoming.handleIncoming({ type: "DB_CHANGED", kinds: ["chats"], cloudWorkspace: cloud,
    chatChangeSource: "delta", chatChangeAt: performance.now(), chatChangeFeed: { epoch: "0123456789abcdef", sequence } });
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(1));
  notice(50);
  await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(2));
  expect(frames).toHaveLength(1);
  runFrames();
  // The frame has started and its logging timer is queued; this change's snapshot is applied before that timer runs.
  notice(51);
  for (let turn = 0; turn < 20 && onSnapshot.mock.calls.length < 3; turn++) await Promise.resolve();
  expect(onSnapshot).toHaveBeenCalledTimes(3);
  await vi.waitFor(() => expect(traces.map(line => line.sequence)).toEqual([50]));
  // It waits for a frame of its own.
  expect(frames).toHaveLength(1);
  for (let turn = 0; turn < 2; turn++) await new Promise(resolve => setTimeout(resolve, 0));
  expect(traces.map(line => line.sequence)).toEqual([50]);
  runFrames();
  await vi.waitFor(() => expect(traces.map(line => line.sequence)).toEqual([50, 51]));
  off();
  bridge.dispose();
});
