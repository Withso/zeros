import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeClient } from "@/renderer/platform/bridge/ws-client";
import { WorkspaceRuntimeClient, type CloudPeer } from "@/renderer/platform/bridge/workspace-runtime-client";
import { cloudWorkspaceKey } from "@/renderer/platform/bridge/cloud-workspace-key";
import { ChatSyncMetrics, CHAT_SYNC_PENDING_EXPIRY_MS, type ChatSyncWindow } from "@/renderer/state/chat-sync-metrics";
import { subscribeChatSnapshots } from "@/renderer/state/chat-snapshot-subscription";

const scope = {
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  root: "/home/user/Owner/repo",
  engineWorkspaceId: "local-main",
};
const folder = cloudWorkspaceKey(scope);
const clients: WorkspaceRuntimeClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.restoreAllMocks(); });

/** A peer whose chats.list replies the test releases one by one. */
function peerWithHeldReads() {
  const held: Array<(title: string) => void> = [];
  let immediate = true;
  const request = vi.fn(async (message: Record<string, unknown>) => {
    if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
    const reply = (title: string) => ({ type: "WORKSPACE_RESPONSE", op: "chats.list",
      result: { chats: [{ id: "chat", folder: scope.root, title, updatedAt: 1 }], chatDeletions: [] } });
    if (immediate) return reply("Opened");
    return new Promise(resolve => held.push(title => resolve(reply(title))));
  });
  const peer = { client: { request, status: "connected", on: () => () => {}, onStatusChange: () => () => {} }, scope, release: () => {} } as unknown as CloudPeer;
  return { peer, held, hold: () => { immediate = false; } };
}

const titles = (snapshot: Record<string, unknown>) => (snapshot.chats as Array<{ title?: string }>).map(chat => chat.title);
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

it("publishes a finished cloud chat read even when a newer read has already started", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  await client.warmWorkspace(scope);
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Opened"]);
  fixture.hold();
  const changed = vi.fn();
  client.on("DB_CHANGED", changed);
  // Two change notifications in quick succession: each starts a fresh read behind the cached reply.
  await client.chatSnapshot([folder]);
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  fixture.held[0]!("Mac B title");
  await settle();
  // Under continuous changes a newer read always exists; discarding finished reads would keep this copy stale forever.
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Mac B title"]);
  expect(changed).toHaveBeenCalled();
  fixture.held[1]!("Latest title");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Latest title"]);
});

it("never lets an older read's late reply replace a newer one", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  await client.warmWorkspace(scope);
  fixture.hold();
  await client.chatSnapshot([folder]);
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  fixture.held[1]!("Newer read");
  await settle();
  fixture.held[0]!("Older read");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["Newer read"]);
});

it("updates read freshness when a numbered list confirms the retained revision", async () => {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  let sequence = 2;
  const request = vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", op: "chats.list", result: {
    chats: [{ id: "chat", folder: scope.root, title: "Confirmed", updatedAt: 1 }],
    chatDeletions: [], chatFeed: { epoch: "a".repeat(32), sequence },
  } }));
  const peer = { client: { request, status: "connected", on: () => () => {}, onStatusChange: () => () => {} }, scope, release: () => {} } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [] });
  clients.push(client);
  await client.warmWorkspace(scope);
  expect((await client.chatSnapshot("retained")).cloudReadAt).toEqual({ [folder]: 1000 });

  now = 2000;
  await client.chatSnapshot([folder]);
  await settle();
  expect((await client.chatSnapshot("retained")).cloudReadAt).toEqual({ [folder]: 2000 });

  now = 3000;
  sequence = 1;
  await client.chatSnapshot([folder]);
  await settle();
  expect((await client.chatSnapshot("retained")).cloudReadAt).toEqual({ [folder]: 2000 });
});

it("shows the chat row a change notification carries before any list read completes", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  const emitted: Array<Record<string, unknown>> = [];
  client.on("DB_CHANGED", message => emitted.push(message as unknown as Record<string, unknown>));
  await client.warmWorkspace(scope);
  fixture.hold();
  // A read started before the change is still in flight; its older reply must not undo the delta.
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "chat", folder: scope.root, title: "From the delta", updatedAt: 2 }] });
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["From the delta"]);
  fixture.held[0]!("Older read");
  await settle();
  expect(titles(await client.chatSnapshot([folder]))).toEqual(["From the delta"]);
  // Clients see scoped identities only, never the worker's native rows.
  const change = emitted.find(message => message.chatChangeSource === "delta")!;
  expect(change).toMatchObject({ kinds: ["chats"], cloudWorkspace: folder });
  expect(change).not.toHaveProperty("chats");
  expect(typeof change.chatChangeAt).toBe("number");

  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats", "workspaces"], chatDeletions: ["chat"] });
  const snapshot = await client.chatSnapshot([folder]);
  expect(titles(snapshot)).toEqual([]);
  expect(snapshot.chatDeletions).toEqual([expect.stringContaining("chat")]);
});

it("keeps a missed change from an in-flight catch-up read when a delta for another chat lands first", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const held: Array<(chats: unknown[]) => void> = [];
  let immediate = true;
  const handlers = new Map<string, (message: unknown) => void>();
  const row = (id: string, title: string, updatedAt: number) => ({ id, folder: scope.root, title, updatedAt });
  const request = vi.fn(async (message: Record<string, unknown>) => {
    if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
    const reply = (chats: unknown[]) => ({ type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats, chatDeletions: [] } });
    if (immediate) return reply([row("a", "A before", 1), row("b", "B before", 1)]);
    return new Promise(resolve => held.push(chats => resolve(reply(chats))));
  });
  const peer = { client: { request, status: "connected", onStatusChange: () => () => {},
    on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } },
  scope, release: () => {} } as unknown as CloudPeer;
  const client = new WorkspaceRuntimeClient({ open: async () => peer, workspaces: () => [] });
  clients.push(client);
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  immediate = false;
  // The catch-up read is in flight (as after a reconnect) when a delta for A arrives.
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [row("a", "A from the delta", 3)] });
  // Its reply carries B's change missed while offline, and an older A.
  held[0]!([row("a", "A before", 1), row("b", "B missed offline", 2)]);
  await settle();
  const byId = Object.fromEntries(((await client.chatSnapshot([folder])).chats as Array<{ id: string; title: string }>).map(chat => [chat.id.split(":").at(-1), chat.title]));
  expect(byId).toEqual({ a: "A from the delta", b: "B missed offline" });
});

it("reads again instead of applying a reply older than a delta it can no longer re-apply", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [] });
  clients.push(client);
  client.on("DB_CHANGED", () => {});
  await client.warmWorkspace(scope);
  fixture.hold();
  await client.chatSnapshot([folder]);
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "chat", folder: scope.root, title: "Delta 0", updatedAt: 2 }] });
  // More notifications than are kept: the first delta can no longer be re-applied over the held reply.
  for (let index = 1; index <= 256; index++)
    handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: `other-${index}`, folder: scope.root, title: "Other", updatedAt: 2 }] });
  fixture.held[0]!("Older read");
  // The client itself asks for a recovery read rather than trusting the stale reply.
  await vi.waitFor(() => expect(fixture.held).toHaveLength(2));
  const titlesById = (snapshot: Record<string, unknown>) => Object.fromEntries((snapshot.chats as Array<{ id: string; title: string }>).map(chat => [chat.id.split(":").at(-1), chat.title]));
  // "retained" reads the copy without starting another read of its own.
  expect(titlesById(await client.chatSnapshot("retained")).chat).toBe("Delta 0");
  expect(fixture.held).toHaveLength(2);
});

it("times a change notification without rows by the read it starts, and does not count that read's publication as a change", async () => {
  // Every clock read moves time on, as a real clock does between the read start and the subscription's handler.
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => ++now);
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const readHistory = vi.fn(async () => ({ chats: [], chatDeletions: [] }));
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [], readHistory });
  clients.push(client);
  const windows: ChatSyncWindow[] = [];
  const metrics = new ChatSyncMetrics(window => windows.push(window), () => now);
  const off = subscribeChatSnapshots({ bridge: client, onSnapshot: () => {}, onError: () => {}, onLocalReadinessChange: () => {}, metrics });
  await client.warmWorkspace(scope);
  await settle();
  fixture.hold();
  // A message-only change: the notification carries no chat rows, so only the read it starts can show it.
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats", "messages"] });
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  now += 50;
  fixture.held[0]!("After the change");
  await vi.waitFor(async () => expect(titles(await client.chatSnapshot("retained"))).toEqual(["After the change"]));
  await settle();
  metrics.flush();
  off();
  const window = windows.find(entry => entry.changes > 0)!;
  expect(window).toMatchObject({ changes: 1, deltaChanges: 0, expiredChanges: 0 });
  expect(window.rereads).toBeGreaterThan(0);
  // Closed by that read's reply, about 50 ms later, not left open until some later change.
  expect(window.changeToApplyMsMax).toBeGreaterThanOrEqual(50);
  expect(window.changeToApplyMsMax).toBeLessThan(80);
});

it("a re-read publication after a delta opens no change of its own", async () => {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => ++now);
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  const handlers = new Map<string, (message: unknown) => void>();
  (fixture.peer.client as unknown as { on: unknown }).on = (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); };
  const readHistory = vi.fn(async () => ({ chats: [], chatDeletions: [] }));
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [], readHistory });
  clients.push(client);
  const windows: ChatSyncWindow[] = [];
  const metrics = new ChatSyncMetrics(window => windows.push(window), () => now);
  const off = subscribeChatSnapshots({ bridge: client, onSnapshot: () => {}, onError: () => {}, onLocalReadinessChange: () => {}, metrics });
  await client.warmWorkspace(scope);
  await settle();
  fixture.hold();
  handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "chat", folder: scope.root, title: "From the delta", updatedAt: 2 }] });
  await vi.waitFor(() => expect(fixture.held).toHaveLength(1));
  await settle();
  // The repair read lands long after the delta painted.
  now += 30_000;
  fixture.held[0]!("From the delta");
  await settle();
  await settle();
  metrics.flush();
  const window = windows.find(entry => entry.changes > 0)!;
  expect(window).toMatchObject({ changes: 1, deltaChanges: 1, expiredChanges: 0 });
  expect(window.changeToApplyMsMax).toBeLessThan(100);
  // Nothing is left open for a later window to report; ending the subscription would forget it, so check first.
  now += 60_000;
  const later = metrics.pullStarted();
  metrics.pullSettled(later, "applied", new Map([[folder, later]]));
  metrics.flush();
  expect(windows.at(-1)?.changeToApplyMsMax).toBe(0);
  off();
});

it("counts a teammate-view event for a mirror-only workspace without timing it", async () => {
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => ++now);
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const readHistory = vi.fn(async () => ({ chats: [{ id: "chat", folder: scope.root, title: "Mirror", updatedAt: 1 }], chatDeletions: [] }));
  const client = new WorkspaceRuntimeClient({ open: vi.fn(), readHistory, historyRoot: () => scope.root, workspaces: () => [] });
  clients.push(client);
  await client.warmHistoryWorkspace(scope);
  const windows: ChatSyncWindow[] = [];
  const metrics = new ChatSyncMetrics(window => windows.push(window), () => now);
  const off = subscribeChatSnapshots({ bridge: client, onSnapshot: () => {}, onError: () => {}, onLocalReadinessChange: () => {}, metrics });
  await settle();
  // The reader event invalidates the mirror; no read tied to it will publish, so nothing must wait open for one.
  client.refreshHistoryWorkspace(scope);
  await settle();
  now += CHAT_SYNC_PENDING_EXPIRY_MS;
  metrics.flush();
  expect(windows.find(entry => entry.mirrorChanges > 0)).toMatchObject({ mirrorChanges: 1, changes: 0, expiredChanges: 0, changeToApplyMsMax: 0 });
  off();
});

it("shows a refreshed mirror rather than a retired worker's older copy", async () => {
  vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
  const fixture = peerWithHeldReads();
  let identity = "first-generation";
  const readHistory = vi.fn(async () => ({ chats: [{ id: "chat", folder: scope.root, title: "Mirror after", updatedAt: 2 }], chatDeletions: [] }));
  const client = new WorkspaceRuntimeClient({ open: async () => fixture.peer, workspaces: () => [], readHistory,
    historyRoot: () => scope.root, identity: () => identity });
  clients.push(client);
  await client.warmWorkspace(scope);
  expect(titles(await client.chatSnapshot("retained"))).toEqual(["Opened"]);
  // The placement changes while access remains: the worker connection retires and the mirror is read again.
  identity = "second-generation";
  client.pruneCloudConnections();
  await client.warmHistoryWorkspace(scope);
  expect(readHistory).toHaveBeenCalled();
  expect(titles(await client.chatSnapshot("retained"))).toEqual(["Mirror after"]);
});

describe("worker copy versus mirror", () => {
  /** A worker whose chats.list replies the test sets, and a mirror the test sets, over one workspace. */
  async function fixture() {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    const state = { worker: [{ id: "chat", folder: scope.root, title: "Worker", updatedAt: 1 }] as unknown[], workerDeleted: [] as string[],
      mirror: [] as unknown[], mirrorDeleted: [] as string[], hold: undefined as Promise<void> | undefined };
    const request = vi.fn(async (message: Record<string, unknown>) => {
      if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
      const reply = { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: structuredClone(state.worker), chatDeletions: [...state.workerDeleted] } };
      await state.hold;
      return reply;
    });
    const peer = () => ({ client: { request, status: "connected", on: () => () => {}, onStatusChange: () => () => {} }, scope, release: () => {} } as unknown as CloudPeer);
    let identity = "first";
    const readHistory = vi.fn(async () => ({ chats: structuredClone(state.mirror), chatDeletions: [...state.mirrorDeleted] }));
    const client = new WorkspaceRuntimeClient({ open: async () => peer(), workspaces: () => [], readHistory, historyRoot: () => scope.root, identity: () => identity });
    clients.push(client);
    const shown = async () => titles(await client.chatSnapshot("retained"));
    const entry = () => (client as unknown as { peers: Map<string, unknown> }).peers.get(folder);
    const retire = () => (client as unknown as { retirePeer(entry: unknown): void }).retirePeer(entry());
    return { state, client, shown, retire, setIdentity: (next: string) => { identity = next; } };
  }

  it("keeps a mirror that replaced a retired worker through later invalidations", async () => {
    const f = await fixture();
    f.state.worker = [{ id: "chat", folder: scope.root, title: "Worker", updatedAt: 1 }, { id: "gone", folder: scope.root, title: "Gone", updatedAt: 1 }];
    await f.client.warmWorkspace(scope);
    f.setIdentity("second");
    f.client.pruneCloudConnections();
    f.state.mirror = [{ id: "chat", folder: scope.root, title: "Mirror", updatedAt: 2 }];
    f.state.mirrorDeleted = ["gone"];
    await f.client.warmHistoryWorkspace(scope);
    expect(await f.shown()).toEqual(["Mirror"]);
    // An invalidation (a reader event here; any other workspace's activity too) must not bring the retired rows back.
    f.client.refreshHistoryWorkspace(scope);
    expect(await f.shown()).toEqual(["Mirror"]);
  });

  it("keeps a worker copy newer than an earlier mirror read when that worker retires", async () => {
    const f = await fixture();
    f.state.mirror = [{ id: "chat", folder: scope.root, title: "Older mirror", updatedAt: 1 }];
    await f.client.warmHistoryWorkspace(scope);
    f.state.worker = [{ id: "chat", folder: scope.root, title: "Newer worker", updatedAt: 2 }];
    await f.client.warmWorkspace(scope);
    expect(await f.shown()).toEqual(["Newer worker"]);
    f.retire();
    expect(await f.shown()).toEqual(["Newer worker"]);
  });

  it("does not show a retired copy again while a new worker's first read is pending", async () => {
    const f = await fixture();
    await f.client.warmWorkspace(scope);
    f.setIdentity("second");
    f.client.pruneCloudConnections();
    f.state.mirror = [{ id: "chat", folder: scope.root, title: "Mirror", updatedAt: 2 }];
    await f.client.warmHistoryWorkspace(scope);
    let release!: () => void;
    f.state.hold = new Promise(resolve => { release = resolve; });
    f.state.worker = [{ id: "chat", folder: scope.root, title: "New worker", updatedAt: 3 }];
    const opening = f.client.warmWorkspace(scope);
    await settle();
    expect(await f.shown()).toEqual(["Mirror"]);
    release();
    await opening;
    expect(await f.shown()).toEqual(["New worker"]);
  });
});

describe("worker copy versus mirror, under concurrency", () => {
  it("does not let a discarded mirror read make an older cached list the newest", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    let mirror = [{ id: "chat", folder: scope.root, title: "Older mirror", updatedAt: 1 }];
    let hold: Promise<void> | undefined = undefined;
    const readHistory = vi.fn(async () => { const reply = { chats: structuredClone(mirror), chatDeletions: [] }; await hold; return reply; });
    const fixtureWorker = peerWithHeldReads();
    const client = new WorkspaceRuntimeClient({ open: async () => fixtureWorker.peer, workspaces: () => [], readHistory, historyRoot: () => scope.root });
    clients.push(client);
    await client.warmHistoryWorkspace(scope);
    await client.warmWorkspace(scope); // the worker confirms "Opened", newer than the mirror
    (client as unknown as { retirePeer(entry: unknown): void }).retirePeer((client as unknown as { peers: Map<string, unknown> }).peers.get(folder));
    expect(titles(await client.chatSnapshot("retained"))).toEqual(["Opened"]);
    // A mirror refresh is superseded by an invalidation of the same workspace before its reply lands.
    let release!: () => void;
    hold = new Promise(resolve => { release = resolve; });
    mirror = [{ id: "chat", folder: scope.root, title: "Newest mirror", updatedAt: 3 }];
    client.refreshHistoryWorkspace(scope);
    const refreshing = client.warmHistoryWorkspace(scope).catch(() => {});
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    client.refreshHistoryWorkspace(scope);
    release();
    await refreshing;
    await settle();
    expect(titles(await client.chatSnapshot("retained"))).not.toEqual(["Older mirror"]);
  });

  it("does not let a discarded mirror reply identical to the cached list win either", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    const mirror = [{ id: "chat", folder: scope.root, title: "Older mirror", updatedAt: 1 }];
    let hold: Promise<void> | undefined = undefined;
    const readHistory = vi.fn(async () => { const reply = { chats: structuredClone(mirror), chatDeletions: [] }; await hold; return reply; });
    const fixtureWorker = peerWithHeldReads();
    const client = new WorkspaceRuntimeClient({ open: async () => fixtureWorker.peer, workspaces: () => [], readHistory, historyRoot: () => scope.root });
    clients.push(client);
    await client.warmHistoryWorkspace(scope);
    await client.warmWorkspace(scope);
    (client as unknown as { retirePeer(entry: unknown): void }).retirePeer((client as unknown as { peers: Map<string, unknown> }).peers.get(folder));
    let release!: () => void;
    hold = new Promise(resolve => { release = resolve; });
    client.refreshHistoryWorkspace(scope);
    const refreshing = client.warmHistoryWorkspace(scope).catch(() => {});
    await vi.waitFor(() => expect(readHistory).toHaveBeenCalledTimes(2));
    client.refreshHistoryWorkspace(scope); // the same content comes back, but this read is superseded
    release();
    await refreshing;
    await settle();
    expect(titles(await client.chatSnapshot("retained"))).toEqual(["Opened"]);
  });

  it("keeps a mirror's deletions while an early push lands on a new worker that has not read yet", async () => {
    vi.spyOn(RuntimeClient.prototype, "request").mockRejectedValue(new Error("Local engine is not running"));
    const handlers = new Map<string, (message: unknown) => void>();
    let worker = [{ id: "chat", folder: scope.root, title: "First", updatedAt: 1 }, { id: "retired", folder: scope.root, title: "Retired", updatedAt: 1 }];
    let hold: Promise<void> | undefined = undefined;
    const request = vi.fn(async (message: Record<string, unknown>) => {
      if (message.op !== "chats.list") return { type: "WORKSPACE_RESPONSE", op: message.op, result: {} };
      const reply = { type: "WORKSPACE_RESPONSE", op: "chats.list", result: { chats: structuredClone(worker), chatDeletions: [], chatFeed: { epoch: "run", sequence: 1 } } };
      await hold;
      return reply;
    });
    const peer = () => ({ client: { request, status: "connected", onStatusChange: () => () => {},
      on: (type: string, handler: (message: unknown) => void) => { handlers.set(type, handler); return () => handlers.delete(type); } }, scope, release: () => {} } as unknown as CloudPeer);
    let identity = "first";
    const readHistory = vi.fn(async () => ({ chats: [{ id: "chat", folder: scope.root, title: "Second", updatedAt: 2 }], chatDeletions: ["retired"] }));
    const client = new WorkspaceRuntimeClient({ open: async () => peer(), workspaces: () => [], readHistory, historyRoot: () => scope.root, identity: () => identity });
    clients.push(client);
    client.on("DB_CHANGED", () => {});
    await client.warmWorkspace(scope);
    identity = "second";
    client.pruneCloudConnections();
    await client.warmHistoryWorkspace(scope);
    expect(titles(await client.chatSnapshot("retained"))).toEqual(["Second"]);
    let release!: () => void;
    hold = new Promise(resolve => { release = resolve; });
    worker = [{ id: "chat", folder: scope.root, title: "Third", updatedAt: 3 }];
    const opening = client.warmWorkspace(scope);
    await vi.waitFor(() => expect(handlers.has("DB_CHANGED")).toBe(true));
    handlers.get("DB_CHANGED")!({ type: "DB_CHANGED", kinds: ["chats"], chats: [{ id: "new", folder: scope.root, title: "New row", updatedAt: 4 }], chatFeed: { epoch: "run", sequence: 2 } });
    expect(titles(await client.chatSnapshot("retained"))).not.toContain("Retired");
    release();
    await opening;
    expect(titles(await client.chatSnapshot("retained")).sort()).toEqual(["New row", "Third"]);
  });
});
