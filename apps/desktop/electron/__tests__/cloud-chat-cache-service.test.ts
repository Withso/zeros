import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CloudChatCacheStore } from "../cloud-chat-cache/store";
import { CloudChatCacheService, CloudCacheAccessLost, type CloudChatCacheSource } from "../cloud-chat-cache/service";
import type { CloudCacheRange, CloudCachePending } from "../../shared/cloud-chat-cache";

const owner = JSON.stringify(["https://api.example.test", "viewer-a"]);
const otherOwner = JSON.stringify(["https://api.example.test", "viewer-b"]);
const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", chatId: "chat" };
const row = (index: number, text = `row ${index}`) => ({ index, msgId: `m-${index}`, kind: "text", createdAt: 1,
  payload: JSON.stringify({ id: `m-${index}`, kind: "text", role: "agent", text, createdAt: 1 }) });
const page = (revision = 1): CloudCacheRange => ({ revision, messageCount: 1, fromIndex: 0, toIndex: 1, rows: [row(0)] });
const receipts = (queueRevision = 1): CloudCachePending => ({ queueRevision, epoch: "2", items: [{
  receipt: { workspaceId: target.workspaceId, chatId: target.chatId, userMessageId: "pending-1", sequence: "1", epoch: "2",
    acceptedAt: "2026-11-12T12:00:00.000Z", workspaceState: "stopped" }, state: "queued", cancelRequested: false,
  payload: { chatId: target.chatId, userMessageId: "pending-1", agentId: "codex", prompt: [{ type: "text", text: "saved prompt" }], startedAt: 1 },
}] });
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });
function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function fixture(proven?: (key: { owner: string; organizationId: string; workspaceId: string; chatId: string }) => Promise<number | undefined>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-chat-cache-service-"));
  const store = new CloudChatCacheStore(directory);
  let identity: { owner: string; session: string } | null = { owner, session: "a" };
  const source: CloudChatCacheSource = {
    workspace: vi.fn(async () => ({ organizationId: target.organizationId, id: target.workspaceId })),
    range: vi.fn(async (_target, fromIndex, toIndex) => ({ ...page(), fromIndex, toIndex, rows: toIndex ? [row(0)] : [] })),
    since: vi.fn(async (_target, revision) => ({ resync: false, fromRevision: revision, revision, messageCount: 1, rows: [] })),
    pending: vi.fn(async () => receipts()),
  };
  const service = new CloudChatCacheService({ store, source, identity: () => identity, ...(proven ? { proven } : {}) });
  cleanups.push(() => { service.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const binding = service.bind(1, owner, "renderer-1");
  return { store, service, source, binding,
    switchTo: (next: typeof identity) => { identity = next; service.sessionChanged(); },
  };
}

describe("main cloud cache admission and refresh", () => {
  it("a second forget also cancels a queued refresh (generations advance on every forget)", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page(1));
    f.service.forget(1, f.binding, target);
    f.store.putRange(key, page(1));
    const first = held<void>(), started = held<void>();
    vi.mocked(f.source.since).mockImplementationOnce(async () => { started.resolve(); await first.promise;
      return { resync: false, fromRevision: 1, revision: 2, messageCount: 2, rows: [row(1)] }; });
    const older = f.service.refresh(1, f.binding, target, 200, { revision: 2, messageCount: 2 });
    await started.promise;
    const newer = f.service.refresh(1, f.binding, target, 200, { revision: 3, messageCount: 3 });
    f.service.forget(1, f.binding, target);
    first.resolve();
    await expect(older).rejects.toThrow("changed");
    await expect(newer).rejects.toThrow("changed");
    expect(f.store.metadata(key)).toBeNull();
  });

  it("a queued refresh is released as soon as its binding is cancelled, not when its predecessor settles", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page(1));
    const started = held<void>();
    // The predecessor ignores cancellation and never settles: only the release can end the queued refresh.
    vi.mocked(f.source.since).mockImplementationOnce(async () => { started.resolve(); return new Promise(() => {}); });
    void f.service.refresh(1, f.binding, target, 200, { revision: 2, messageCount: 2 }).catch(() => {});
    await started.promise;
    const newer = f.service.refresh(1, f.binding, target, 200, { revision: 3, messageCount: 3 });
    f.service.unbind(1, f.binding);
    await expect(newer).rejects.toThrow("changed");
    expect(f.store.metadata(key)?.revision).toBe(1);
  });

  it("a queued newer-revision refresh never recreates a chat forgotten while it waited", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page(1));
    const first = held<void>(), started = held<void>();
    vi.mocked(f.source.since).mockImplementationOnce(async () => { started.resolve(); await first.promise;
      return { resync: false, fromRevision: 1, revision: 2, messageCount: 2, rows: [row(1)] }; });
    const older = f.service.refresh(1, f.binding, target, 200, { revision: 2, messageCount: 2 });
    await started.promise;
    const newer = f.service.refresh(1, f.binding, target, 200, { revision: 3, messageCount: 3 });
    f.service.forget(1, f.binding, target);
    first.resolve();
    await expect(older).rejects.toThrow("changed");
    await expect(newer).rejects.toThrow("changed");
    expect(f.source.since).toHaveBeenCalledTimes(1);
    expect(f.store.metadata(key)).toBeNull();
  });

  it("a refresh for a newer known revision never joins a flight started for an older one", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page(1));
    const first = held<void>(), started = held<void>();
    vi.mocked(f.source.since).mockImplementationOnce(async () => { started.resolve(); await first.promise;
      return { resync: false, fromRevision: 1, revision: 2, messageCount: 2, rows: [row(1)] }; })
      .mockImplementationOnce(async () => ({ resync: false, fromRevision: 2, revision: 3, messageCount: 3, rows: [row(2)] }));
    const older = f.service.refresh(1, f.binding, target, 200, { revision: 2, messageCount: 2 });
    await started.promise;
    const newer = f.service.refresh(1, f.binding, target, 200, { revision: 3, messageCount: 3 });
    first.resolve();
    expect((await older).range.revision).toBe(2);
    expect((await newer).range.revision).toBe(3);
    expect(f.source.since).toHaveBeenCalledTimes(2);
  });

  it("a Team-shared chat whose revision matches opens with its senders and zero requests", async () => {
    const f = fixture(), key = { owner, ...target }, alice = { userId: "44444444-4444-4444-8444-444444444444" };
    const prompt = { index: 0, msgId: "p", kind: "text", createdAt: 1, payload: JSON.stringify({ id: "p", kind: "text", role: "user", text: "Hi", createdAt: 1 }) };
    f.store.putRange(key, { revision: 5, messageCount: 1, fromIndex: 0, toIndex: 1, rows: [prompt], senders: { p: alice } });
    const hit = await f.service.refresh(1, f.binding, target, 200, { revision: 5, messageCount: 1 });
    expect(hit.range.senders).toEqual({ p: alice });
    for (const fn of [f.source.workspace, f.source.range, f.source.since, f.source.pending]) expect(fn).not.toHaveBeenCalled();
  });

  it("a chat whose chats.list revision matches the cache opens with no network read; a changed one continues once", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page(3));
    const counts = () => [f.source.workspace, f.source.range, f.source.since, f.source.pending].map(fn => vi.mocked(fn).mock.calls.length);
    const hit = await f.service.refresh(1, f.binding, target, 200, { revision: 3, messageCount: 1 });
    expect(hit).toEqual({ range: page(3), replaced: false, cached: true });
    expect(counts()).toEqual([0, 0, 0, 0]);
    vi.mocked(f.source.since).mockImplementationOnce(async () => ({ resync: false, fromRevision: 3, revision: 4, messageCount: 2, rows: [row(1)] }));
    const changed = await f.service.refresh(1, f.binding, target, 200, { revision: 4, messageCount: 2 });
    expect(changed.range.rows).toEqual([row(0), row(1)]);
    // The chats.list read that carried the revision already proved access: one continuation, no workspace read.
    expect(counts()).toEqual([0, 0, 1, 0]);
  });

  it("keeps receipt snapshots separately from history and joins their refresh across windows", async () => {
    const f = fixture(); f.store.putRange({ owner, ...target }, page());
    const pending = held<CloudCachePending>(), started = held<void>();
    vi.mocked(f.source.pending).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const secondBinding = f.service.bind(2, owner, "renderer-2");
    const first = f.service.refreshPending(1, f.binding, target);
    const second = f.service.refreshPending(2, secondBinding, target);
    await started.promise;
    expect(f.service.readPending(1, f.binding, target)).toBeNull();
    f.service.release(1);
    pending.resolve(receipts(4));
    await expect(first).rejects.toThrow("changed");
    expect(await second).toEqual(receipts(4));
    expect(f.service.readPending(2, secondBinding, target)).toEqual(receipts(4));
    expect(f.source.pending).toHaveBeenCalledTimes(1);
    expect(f.service.read(2, secondBinding, target, 200)?.rows).toEqual([row(0)]);
  });

  it("does not resurrect forgotten or retired receipt snapshots from a late reply", async () => {
    for (const retire of [false, true]) {
      const f = fixture(); f.store.putRange({ owner, ...target }, page());
      const pending = held<CloudCachePending>(), started = held<void>();
      vi.mocked(f.source.pending).mockImplementation(async () => { started.resolve(); return pending.promise; });
      const refresh = f.service.refreshPending(1, f.binding, target);
      await started.promise;
      if (retire) f.service.retireOwner(owner, "a"); else f.service.forget(1, f.binding, target);
      pending.resolve(receipts());
      await expect(refresh).rejects.toThrow("changed");
      expect(f.store.readPending({ owner, ...target })).toBeNull();
    }
  });

  it("preserves the last receipt snapshot on an old server or transient failure and erases confirmed access loss", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page()); f.store.putPending(key, receipts());
    vi.mocked(f.source.pending).mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new CloudCacheAccessLost());
    expect(await f.service.refreshPending(1, f.binding, target)).toBeNull();
    expect(f.service.readPending(1, f.binding, target)).toEqual(receipts());
    await expect(f.service.refreshPending(1, f.binding, target)).rejects.toThrow();
    expect(f.service.readPending(1, f.binding, target)).toEqual(receipts());
    await expect(f.service.refreshPending(1, f.binding, target)).rejects.toBeInstanceOf(CloudCacheAccessLost);
    expect(f.service.readPending(1, f.binding, target)).toBeNull();
    expect(f.service.read(1, f.binding, target, 200)).toBeNull();
  });

  it("returns a durable cached window before a held server refresh completes", async () => {
    const f = fixture();
    f.store.putRange({ owner, ...target }, page());
    const pending = held<Awaited<ReturnType<CloudChatCacheSource["since"]>>>(), started = held<void>();
    vi.mocked(f.source.since).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const refresh = f.service.refresh(1, f.binding, target, 200);
    await started.promise;
    expect(f.service.read(1, f.binding, target, 200)?.rows).toEqual([row(0)]);
    pending.resolve({ resync: false, fromRevision: 1, revision: 2, messageCount: 1, rows: [row(0, "edited")] });
    expect((await refresh).range.rows).toEqual([row(0, "edited")]);
    expect(f.store.readTail({ owner, ...target })?.revision).toBe(2);
  });

  it("pages saved history offline only within the exact revision and contiguous segment", () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, { revision: 5, messageCount: 12, fromIndex: 0, toIndex: 4,
      rows: [row(0), row(1), row(2), row(3)] });
    f.store.putRange(key, { revision: 5, messageCount: 12, fromIndex: 6, toIndex: 12,
      rows: [row(6), row(7), row(8), row(9), row(10), row(11)] });
    expect(f.service.readBefore(1, f.binding, target, 5, "m-9", 3)?.rows).toEqual([row(6), row(7), row(8)]);
    expect(f.service.readBefore(1, f.binding, target, 4, "m-9", 3)).toBeNull();
    expect(f.service.readBefore(1, f.binding, target, 5, "m-6", 3)).toBeNull();
    expect(f.service.readBefore(1, f.binding, target, 5, "missing", 3)).toBeNull();
    expect(f.service.readBefore(1, f.binding, target, 5, "m-0", 3)?.rows).toEqual([]);
    expect(f.source.workspace).not.toHaveBeenCalled();
    expect(f.source.range).not.toHaveBeenCalled();
    expect(f.source.since).not.toHaveBeenCalled();
  });

  it("caches a requested older live range only when the server still has the saved revision", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, { revision: 7, messageCount: 5, fromIndex: 3, toIndex: 5, rows: [row(3), row(4)] });
    vi.mocked(f.source.range).mockImplementation(async (_target, fromIndex, toIndex) => ({
      revision: 7, messageCount: 5, fromIndex, toIndex, rows: Array.from({ length: toIndex - fromIndex }, (_, i) => row(fromIndex + i)),
    }));
    expect((await f.service.refreshBefore(1, f.binding, target, "m-3", 2))?.rows).toEqual([row(1), row(2)]);
    expect(f.source.range).toHaveBeenCalledWith(key, 1, 3, expect.anything());
    expect(f.service.readBefore(1, f.binding, target, 7, "m-3", 2)?.rows).toEqual([row(1), row(2)]);
    vi.mocked(f.source.range).mockResolvedValue({ revision: 8, messageCount: 5, fromIndex: 0, toIndex: 1, rows: [row(0, "changed")] });
    expect(await f.service.refreshBefore(1, f.binding, target, "m-1", 2)).toBeNull();
    expect(f.store.metadata(key)?.revision).toBe(7);
    expect(f.service.readBefore(1, f.binding, target, 7, "m-1", 2)).toBeNull();
  });

  it("a history resync retires a receipt refresh begun under the previous lineage", async () => {
    const f = fixture(), key = { owner, ...target };
    f.store.putRange(key, page());
    const pending = held<CloudCachePending>(), started = held<void>();
    vi.mocked(f.source.pending).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const refresh = f.service.refreshPending(1, f.binding, target);
    await started.promise;
    vi.mocked(f.source.since).mockResolvedValue({ resync: true, revision: 2, messageCount: 1 });
    vi.mocked(f.source.range).mockResolvedValue(page(2));
    await f.service.refresh(1, f.binding, target, 200);
    pending.resolve(receipts());
    await expect(refresh).rejects.toThrow("changed");
    expect(f.store.readPending(key)).toBeNull();
    expect(f.store.metadata(key)?.revision).toBe(2);
  });

  it("derives the account from main and refuses a renderer choosing another owner", () => {
    const f = fixture();
    f.store.putRange({ owner: otherOwner, ...target }, page());
    expect(() => f.service.bind(2, otherOwner, "renderer-2")).toThrow();
    expect(f.service.read(1, f.binding, target, 200)).toBeNull();
  });

  it("rejects a response across A to B to A even when the original account session returns", async () => {
    const f = fixture(), pending = held<CloudCacheRange>(), started = held<void>();
    vi.mocked(f.source.range).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const refresh = f.service.refresh(1, f.binding, target, 200);
    await started.promise;
    f.switchTo({ owner: otherOwner, session: "b" }); f.switchTo({ owner, session: "a" });
    const next = f.service.bind(1, owner, "renderer-2");
    pending.resolve({ ...page(), fromIndex: 0, toIndex: 0, rows: [] });
    await expect(refresh).rejects.toThrow("changed");
    expect(f.service.read(1, next, target, 200)).toBeNull();
    expect(f.source.range).toHaveBeenCalledTimes(1);
  });

  it("joins duplicate passive refreshes and does not return cache rows as a failed authoritative read", async () => {
    const f = fixture(), pending = held<never>(), started = held<void>();
    f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.workspace).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const first = f.service.refresh(1, f.binding, target, 200);
    const second = f.service.refresh(1, f.binding, target, 200);
    expect(second).toBe(first);
    await started.promise;
    f.service.forget(1, f.binding, target);
    pending.resolve({ organizationId: target.organizationId, id: target.workspaceId } as never);
    await expect(first).rejects.toThrow("changed");
    expect(f.service.read(1, f.binding, target, 200)).toBeNull();
  });

  it("keeps offline data on a network failure but erases it on confirmed loss of access", async () => {
    const f = fixture(); f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.workspace).mockRejectedValueOnce(new Error("offline"));
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toThrow();
    expect(f.service.read(1, f.binding, target, 200)).not.toBeNull();
    vi.mocked(f.source.workspace).mockRejectedValueOnce(new CloudCacheAccessLost());
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toBeInstanceOf(CloudCacheAccessLost);
    expect(f.service.read(1, f.binding, target, 200)).toBeNull();
  });

  it("never stores a workspace's history under a different organization", async () => {
    const f = fixture();
    vi.mocked(f.source.workspace).mockResolvedValue({ id: target.workspaceId, organizationId: "33333333-3333-4333-8333-333333333333" });
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toThrow();
    // An older control plane's probe reply is checked by the workspace read before the page is asked for or stored.
    expect(f.source.range).toHaveBeenCalledTimes(1);
    expect(f.service.read(1, f.binding, target, 200)).toBeNull();
  });

  it("replaces a resynced lineage atomically: the confirmed snapshot stays until the replacement commits", async () => {
    const f = fixture(); f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.since).mockResolvedValue({ resync: true, revision: 4, messageCount: 2 });
    vi.mocked(f.source.range).mockImplementation(async (_target, fromIndex, toIndex) => {
      expect(f.store.readTail({ owner, ...target })?.rows).toEqual([row(0)]);
      return { revision: 4, messageCount: 2, fromIndex, toIndex, rows: [row(0, "replacement"), row(1)] };
    });
    const reply = await f.service.refresh(1, f.binding, target, 200);
    expect(reply.range.rows).toEqual([row(0, "replacement"), row(1)]);
    expect(reply.replaced).toBe(true);
    expect(f.source.range).toHaveBeenCalledTimes(1);
  });

  it("a failed replacement read after a resync keeps the confirmed snapshot readable offline", async () => {
    const f = fixture(); f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.since).mockResolvedValue({ resync: true, revision: 4, messageCount: 2 });
    vi.mocked(f.source.range).mockRejectedValue(new Error("offline"));
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toThrow();
    expect(f.service.read(1, f.binding, target, 200)?.rows).toEqual([row(0)]);
  });

  it("retiring a parked account removes only that viewing account and fences its old replies", () => {
    const f = fixture();
    f.store.putRange({ owner, ...target }, page()); f.store.putRange({ owner: otherOwner, ...target }, page());
    f.service.retireOwner(otherOwner);
    expect(f.store.readTail({ owner: otherOwner, ...target })).toBeNull();
    expect(f.service.read(1, f.binding, target, 200)).not.toBeNull();
    f.service.retireOwner(owner);
    expect(() => f.service.read(1, f.binding, target, 200)).toThrow("changed");
    expect(f.store.readTail({ owner, ...target })).toBeNull();
  });

  it("a late retirement of an older sign-in preserves the replacement session's cache", () => {
    const f = fixture();
    f.store.putRange({ owner, ...target }, page());
    f.switchTo({ owner, session: "a-new" });
    const next = f.service.bind(1, owner, "renderer-new");
    expect(f.service.read(1, next, target, 200)).toBeNull();
    f.store.putRange({ owner, ...target }, page(2));
    f.service.retireOwner(owner, "a");
    expect(f.service.read(1, next, target, 200)?.revision).toBe(2);
    f.service.retireOwner(owner, "a-new");
    expect(() => f.service.read(1, next, target, 200)).toThrow("changed");
    expect(f.store.readTail({ owner, ...target })).toBeNull();
  });

  it("a late denial cannot erase a later successful refresh after forget", async () => {
    const f = fixture(), started = held<void>();
    let reject!: (error: Error) => void;
    const old = new Promise<never>((_resolve, fail) => { reject = fail; });
    vi.mocked(f.source.workspace).mockImplementationOnce(async () => { started.resolve(); return old; });
    const first = f.service.refresh(1, f.binding, target, 200);
    await started.promise;
    f.service.forget(1, f.binding, target);
    expect((await f.service.refresh(1, f.binding, target, 200)).range.rows).toEqual([row(0)]);
    reject(new CloudCacheAccessLost());
    await expect(first).rejects.toThrow("changed");
    expect(f.service.read(1, f.binding, target, 200)?.rows).toEqual([row(0)]);
  });

  it("fences every window that joins a refresh when its own binding changes", async () => {
    const f = fixture(), pending = held<Awaited<ReturnType<CloudChatCacheSource["since"]>>>(), started = held<void>();
    f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.since).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const secondBinding = f.service.bind(2, owner, "renderer-2");
    const first = f.service.refresh(1, f.binding, target, 200);
    const second = f.service.refresh(2, secondBinding, target, 200);
    const secondResult = expect(second).rejects.toThrow("changed");
    await started.promise;
    f.service.bind(2, owner, "replacement-renderer-2");
    pending.resolve({ resync: false, fromRevision: 1, revision: 2, messageCount: 1, rows: [row(0, "new")] });
    expect((await first).range.rows).toEqual([row(0, "new")]);
    await secondResult;
    expect(f.source.since).toHaveBeenCalledTimes(1);
  });

  it("keeps a shared refresh alive while another window still needs its result", async () => {
    const f = fixture(), pending = held<Awaited<ReturnType<CloudChatCacheSource["since"]>>>(), started = held<void>();
    f.store.putRange({ owner, ...target }, page());
    vi.mocked(f.source.since).mockImplementation(async () => { started.resolve(); return pending.promise; });
    const secondBinding = f.service.bind(2, owner, "renderer-2");
    const first = f.service.refresh(1, f.binding, target, 200);
    const firstResult = expect(first).rejects.toThrow("changed");
    const second = f.service.refresh(2, secondBinding, target, 200);
    await started.promise;
    f.service.release(1);
    pending.resolve({ resync: false, fromRevision: 1, revision: 2, messageCount: 1, rows: [row(0, "new")] });
    expect((await second).range.rows).toEqual([row(0, "new")]);
    await firstResult;
    expect(f.source.since).toHaveBeenCalledTimes(1);
  });

  it("a superseded window-size read cannot erase the next successful read", async () => {
    const f = fixture(), started = held<void>();
    let reject!: (error: Error) => void;
    const old = new Promise<never>((_resolve, fail) => { reject = fail; });
    vi.mocked(f.source.workspace).mockImplementationOnce(async () => { started.resolve(); return old; });
    const first = f.service.refresh(1, f.binding, target, 50);
    const firstResult = expect(first).rejects.toThrow("changed");
    await started.promise;
    expect((await f.service.refresh(1, f.binding, target, 200)).range.rows).toEqual([row(0)]);
    reject(new CloudCacheAccessLost());
    await firstResult;
    expect(f.service.read(1, f.binding, target, 200)?.rows).toEqual([row(0)]);
  });
});

describe("identity from the reply the refresh needed anyway", () => {
  const identity = { id: target.workspaceId, organizationId: target.organizationId };
  function verified() {
    const f = fixture();
    vi.mocked(f.source.range).mockImplementation(async (_target, fromIndex, toIndex) => ({ ...page(), fromIndex, toIndex, rows: toIndex ? [row(0)] : [], workspace: identity }));
    vi.mocked(f.source.since).mockImplementation(async (_target, revision) => ({ resync: false, fromRevision: revision, revision, messageCount: 1, rows: [], workspace: identity }));
    vi.mocked(f.source.pending).mockImplementation(async () => ({ ...receipts(), workspace: identity }));
    const requests = () => [f.source.workspace, f.source.range, f.source.since, f.source.pending].reduce((sum, fn) => sum + vi.mocked(fn).mock.calls.length, 0);
    return { ...f, requests };
  }
  const key = { owner, ...target };

  it("refreshes a warm chat with exactly one request and no workspace read", async () => {
    const f = verified();
    f.store.putRange(key, page(1));
    await f.service.refresh(1, f.binding, target, 200);
    expect(f.source.since).toHaveBeenCalledTimes(1); expect(f.requests()).toBe(1);
  });

  it("fills a cold chat with only its range reads and no workspace read", async () => {
    const f = verified();
    const { range } = await f.service.refresh(1, f.binding, target, 200);
    expect(range.rows).toHaveLength(1);
    expect(f.source.range).toHaveBeenCalledTimes(2); expect(f.requests()).toBe(2);
  });

  it("reads receipts without a workspace read, and not at all when this Mac proves the stored revision current", async () => {
    const f = verified();
    f.store.putRange(key, page(1));
    await f.service.refreshPending(1, f.binding, target);
    expect(f.requests()).toBe(1);
    expect(await f.service.refreshPending(1, f.binding, target, 1)).toMatchObject({ queueRevision: 1 });
    expect(f.requests()).toBe(1);
    await f.service.refreshPending(1, f.binding, target, 2);
    expect(f.source.pending).toHaveBeenCalledTimes(2); expect(f.source.workspace).not.toHaveBeenCalled();
  });

  it("reads receipts when nothing is stored even with a proven revision", async () => {
    const f = verified();
    f.store.putRange(key, page(1));
    await f.service.refreshPending(1, f.binding, target, 1);
    expect(f.source.pending).toHaveBeenCalledTimes(1);
  });

  it("refuses a reply authorized for another organization with today's error and stores nothing", async () => {
    const f = verified();
    vi.mocked(f.source.range).mockImplementation(async (_target, fromIndex, toIndex) => ({ ...page(), fromIndex, toIndex, rows: toIndex ? [row(0)] : [],
      workspace: { ...identity, organizationId: "33333333-3333-4333-8333-333333333333" } }));
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toMatchObject({ stage: "service_workspace" });
    expect(f.store.metadata(key)).toBeNull(); expect(f.source.workspace).not.toHaveBeenCalled();
    vi.mocked(f.source.pending).mockImplementation(async () => ({ ...receipts(), workspace: { ...identity, id: "44444444-4444-4444-8444-444444444444" } }));
    await expect(f.service.refreshPending(1, f.binding, target)).rejects.toMatchObject({ stage: "service_workspace" });
    expect(f.store.readPending(key)).toBeNull();
  });

  it("forgets the workspace when its history read reports lost access, as the workspace read did", async () => {
    const f = verified();
    f.store.putRange(key, page(1));
    vi.mocked(f.source.since).mockRejectedValueOnce(new CloudCacheAccessLost());
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toBeInstanceOf(CloudCacheAccessLost);
    expect(f.store.metadata(key)).toBeNull(); expect(f.source.workspace).not.toHaveBeenCalled();
  });
});

describe("a control plane that does not name the workspace in its replies", () => {
  const key = { owner, ...target };
  it("stores and returns nothing from a history reply until the workspace read succeeds", async () => {
    const f = fixture();
    f.store.putRange(key, page(1));
    const detail = held<{ id: string; organizationId: string }>(), asked = held<void>();
    vi.mocked(f.source.since).mockResolvedValue({ resync: false, fromRevision: 1, revision: 2, messageCount: 2, rows: [row(1)] });
    vi.mocked(f.source.workspace).mockImplementationOnce(async () => { asked.resolve(); return detail.promise; });
    let settled = false;
    const refresh = f.service.refresh(1, f.binding, target, 200).finally(() => { settled = true; });
    await asked.promise; await new Promise(resolve => setTimeout(resolve, 5));
    expect(settled).toBe(false); expect(f.store.metadata(key)?.revision).toBe(1);
    detail.resolve({ id: target.workspaceId, organizationId: target.organizationId });
    expect((await refresh).range.revision).toBe(2);
    expect(f.source.workspace).toHaveBeenCalledTimes(1);
  });

  it("stores nothing when that workspace read refuses, and keeps today's errors", async () => {
    const f = fixture();
    f.store.putRange(key, page(1));
    vi.mocked(f.source.since).mockResolvedValue({ resync: false, fromRevision: 1, revision: 2, messageCount: 2, rows: [row(1)] });
    vi.mocked(f.source.workspace).mockResolvedValueOnce({ id: target.workspaceId, organizationId: "33333333-3333-4333-8333-333333333333" });
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toMatchObject({ stage: "service_workspace" });
    expect(f.store.metadata(key)?.revision).toBe(1);
    vi.mocked(f.source.workspace).mockRejectedValueOnce(new CloudCacheAccessLost());
    await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toBeInstanceOf(CloudCacheAccessLost);
    expect(f.store.metadata(key)).toBeNull();
  });

  it("stores and returns no receipts until the workspace read succeeds", async () => {
    const f = fixture();
    const detail = held<{ id: string; organizationId: string }>(), asked = held<void>();
    vi.mocked(f.source.workspace).mockImplementationOnce(async () => { asked.resolve(); return detail.promise; });
    let settled = false;
    const pending = f.service.refreshPending(1, f.binding, target).finally(() => { settled = true; });
    await asked.promise; await new Promise(resolve => setTimeout(resolve, 5));
    expect(settled).toBe(false); expect(f.store.readPending(key)).toBeNull();
    expect(f.source.pending).toHaveBeenCalledTimes(1);
    detail.resolve({ id: target.workspaceId, organizationId: target.organizationId });
    expect(await pending).toMatchObject({ queueRevision: 1 });
  });
});

describe("a refresh cancelled while its reply is checked", () => {
  const key = { owner, ...target }, named = { id: target.workspaceId, organizationId: target.organizationId };
  // Forget lands a few microtasks after the reply settles: after the caller's own check, while it awaits verify.
  const forgetAfter = (f: ReturnType<typeof fixture>, settled: Promise<unknown>, ticks: number) => {
    let chain: Promise<unknown> = settled;
    for (let i = 0; i < ticks; i++) chain = chain.then(() => undefined);
    void chain.then(() => f.service.forget(1, f.binding, target));
  };
  it.each([1, 2, 3, 4])("never writes a forgotten chat back from a cold refresh (forget after %i microtasks)", async ticks => {
    const f = fixture();
    vi.mocked(f.source.range).mockImplementation((_target, fromIndex, toIndex) => {
      const reply = Promise.resolve({ ...page(), fromIndex, toIndex, rows: toIndex ? [row(0)] : [], workspace: named });
      if (toIndex) forgetAfter(f, reply, ticks);
      return reply;
    });
    await f.service.refresh(1, f.binding, target, 200).catch(() => {});
    expect(f.store.readTail(key, 200)).toBeNull();
  });
  it.each([1, 2, 3, 4])("never writes forgotten receipts back (forget after %i microtasks)", async ticks => {
    const f = fixture();
    f.store.putRange(key, page(1));
    vi.mocked(f.source.pending).mockImplementation(() => {
      const reply = Promise.resolve({ ...receipts(), workspace: named });
      forgetAfter(f, reply, ticks);
      return reply;
    });
    await f.service.refreshPending(1, f.binding, target).catch(() => {});
    expect(f.store.readPending(key)).toBeNull();
  });
  it.each([1, 2, 3, 4])("never writes a forgotten older page back (forget after %i microtasks)", async ticks => {
    const f = fixture();
    f.store.putRange(key, { revision: 1, messageCount: 2, fromIndex: 1, toIndex: 2, rows: [row(1)] });
    vi.mocked(f.source.range).mockImplementation((_target, fromIndex, toIndex) => {
      const reply = Promise.resolve({ revision: 1, messageCount: 2, fromIndex, toIndex, rows: [row(0)], workspace: named });
      forgetAfter(f, reply, ticks);
      return reply;
    });
    await f.service.refreshBefore(1, f.binding, target, "m-1", 1).catch(() => {});
    expect(f.store.readTail(key, 200)).toBeNull();
  });
});

it("stores nothing when replies name no workspace and the detail read refuses (Team workspace with no Creator)", async () => {
  const f = fixture(), key = { owner, ...target };
  const refused = Object.assign(new Error("Cloud cache transport unavailable."), { stage: "source_http_4xx" });
  vi.mocked(f.source.workspace).mockRejectedValue(refused);
  await expect(f.service.refresh(1, f.binding, target, 200)).rejects.toMatchObject({ stage: "source_http_4xx" });
  expect(f.store.metadata(key)).toBeNull();
  f.store.putRange(key, page(1));
  await expect(f.service.refreshPending(1, f.binding, target)).rejects.toMatchObject({ stage: "source_http_4xx" });
  expect(f.store.readPending(key)).toBeNull();
  expect(f.source.range).toHaveBeenCalledTimes(1); expect(f.source.pending).toHaveBeenCalledTimes(1);
});

describe("one history read per change, whichever path announces it", () => {
  /** The cache holds revision 1; the change to announce is revision 2, read by one held messages.since. */
  const change = (f: ReturnType<typeof fixture>) => {
    const key = { owner, ...target };
    f.store.putRange(key, page(1));
    const release = held<void>(), started = held<void>();
    vi.mocked(f.source.since).mockImplementation(async (_target, revision) => {
      started.resolve(); await release.promise;
      return { resync: false, fromRevision: revision, revision: Math.max(revision, 2), messageCount: revision < 2 ? 2 : 1, rows: revision < 2 ? [row(1)] : [] };
    });
    return { key, release, started };
  };
  it("a relay-driven read first, then the stream's notice for the same revision: one messages.since", async () => {
    const f = fixture(), c = change(f);
    const relay = f.service.refresh(1, f.binding, target, 200);
    await c.started.promise;
    const stream = f.service.refresh(1, f.binding, target, 200, undefined, 2);
    c.release.resolve();
    await Promise.all([relay, stream]);
    expect(f.source.since).toHaveBeenCalledTimes(1);
    expect((await stream).range.revision).toBe(2);
  });
  it("the stream's notice first, then a relay-driven read: one messages.since", async () => {
    const f = fixture(), c = change(f);
    const stream = f.service.refresh(1, f.binding, target, 200, undefined, 2);
    await c.started.promise;
    const relay = f.service.refresh(1, f.binding, target, 200);
    c.release.resolve();
    await Promise.all([relay, stream]);
    expect(f.source.since).toHaveBeenCalledTimes(1);
  });
  it("a notice newer than the read in flight waits for it, then reads once more instead of taking its older answer", async () => {
    const f = fixture(), c = change(f);
    const relay = f.service.refresh(1, f.binding, target, 200);
    await c.started.promise;
    const stream = f.service.refresh(1, f.binding, target, 200, undefined, 3);
    vi.mocked(f.source.since).mockImplementationOnce(async (_target, revision) =>
      ({ resync: false, fromRevision: revision, revision: 3, messageCount: 3, rows: [row(2)] }));
    c.release.resolve();
    expect((await relay).range.revision).toBe(2);
    expect((await stream).range.revision).toBe(3);
    expect(f.source.since).toHaveBeenCalledTimes(2);
  });
  it("a notice at or below the stored revision reads nothing; one above a finished read reads once more", async () => {
    const f = fixture(), c = change(f);
    c.release.resolve();
    await f.service.refresh(1, f.binding, target, 200, undefined, 2);
    expect(f.source.since).toHaveBeenCalledTimes(1);
    expect(await f.service.refresh(1, f.binding, target, 200, undefined, 2)).toMatchObject({ cached: true });
    expect(await f.service.refresh(1, f.binding, target, 200, undefined, 1)).toMatchObject({ cached: true });
    expect(f.source.since).toHaveBeenCalledTimes(1);
    vi.mocked(f.source.since).mockImplementationOnce(async (_target, revision) =>
      ({ resync: false, fromRevision: revision, revision: 3, messageCount: 3, rows: [row(2)] }));
    expect((await f.service.refresh(1, f.binding, target, 200, undefined, 3)).range.revision).toBe(3);
    expect(f.source.since).toHaveBeenCalledTimes(2);
  });
});

describe("a relaunch reads only the chats the account stream says changed", () => {
  const chat = (index: number) => ({ ...target, chatId: `chat-${index}` });
  it("an unchanged cache answers every chat's refresh with zero history requests", async () => {
    const revisions = new Map(Array.from({ length: 50 }, (_, index) => [`chat-${index}`, 4]));
    const f = fixture(async key => revisions.get(key.chatId));
    for (let index = 0; index < 50; index++) f.store.putRange({ owner, ...chat(index) }, page(4));
    const refreshed = await Promise.all(Array.from({ length: 50 }, (_, index) => f.service.refresh(1, f.binding, chat(index), 200)));
    expect(refreshed.every(result => result.cached === true && result.range.revision === 4)).toBe(true);
    expect(f.source.since).not.toHaveBeenCalled();
    expect(f.source.range).not.toHaveBeenCalled();
    expect(f.service.outcomes().get("without_known")).toBeUndefined();
  });
  it("a chat the stream names newer reads once; one it cannot prove reads as before", async () => {
    const f = fixture(async key => key.chatId === "chat-0" ? 5 : undefined);
    f.store.putRange({ owner, ...chat(0) }, page(4));
    f.store.putRange({ owner, ...chat(1) }, page(4));
    vi.mocked(f.source.since).mockImplementation(async (_target, revision) =>
      ({ resync: false, fromRevision: revision, revision: 5, messageCount: 2, rows: [row(1)] }));
    expect((await f.service.refresh(1, f.binding, chat(0), 200)).range.revision).toBe(5);
    expect((await f.service.refresh(1, f.binding, chat(1), 200)).range.revision).toBe(5);
    expect(f.source.since).toHaveBeenCalledTimes(2);
  });
  it("a restored chats.list revision older than the cache does not force a read the stream proves unneeded", async () => {
    const f = fixture(async () => 4);
    f.store.putRange({ owner, ...chat(0) }, page(4));
    expect(await f.service.refresh(1, f.binding, chat(0), 200, { revision: 3, messageCount: 1 })).toMatchObject({ cached: true });
    expect(f.source.since).not.toHaveBeenCalled();
  });
  it("a chats.list revision newer than the cache still reads, whatever the stream says", async () => {
    const f = fixture(async () => 4);
    f.store.putRange({ owner, ...chat(0) }, page(4));
    vi.mocked(f.source.since).mockImplementation(async (_target, revision) =>
      ({ resync: false, fromRevision: revision, revision: 6, messageCount: 2, rows: [row(1)] }));
    expect((await f.service.refresh(1, f.binding, chat(0), 200, { revision: 6, messageCount: 2 })).range.revision).toBe(6);
    expect(f.source.since).toHaveBeenCalledTimes(1);
  });
});

describe("a cold chat fills in one tail read where the server answers it", () => {
  const identity = { id: target.workspaceId, organizationId: target.organizationId };
  const rows = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => row(from + i));
  /** A 12-row chat at revision 9, answered by both the two-read path and the tail option. */
  function chat(tail: boolean, named = true) {
    const f = fixture();
    const workspace = named ? { workspace: identity } : {};
    vi.mocked(f.source.range).mockImplementation(async (_target, fromIndex, toIndex) =>
      ({ revision: 9, messageCount: 12, fromIndex, toIndex, rows: rows(fromIndex, toIndex), ...workspace }));
    const answer = vi.fn<NonNullable<CloudChatCacheSource["tail"]>>(async (_target, limit) => {
      if (!tail) return null;
      const fromIndex = Math.max(0, 12 - limit);
      return { revision: 9, messageCount: 12, fromIndex, toIndex: 12, rows: rows(fromIndex, 12), ...workspace };
    });
    f.source.tail = answer;
    const requests = () => [f.source.workspace, f.source.range, f.source.since, f.source.pending, answer]
      .reduce((sum, fn) => sum + vi.mocked(fn).mock.calls.length, 0);
    return { ...f, tail: answer, requests };
  }

  it("makes one request and stores the same rows, order and revision as the two-read path", async () => {
    for (const limit of [5, 12, 200]) {
      const one = chat(true), two = chat(false), key = { owner, ...target };
      const tail = await one.service.refresh(1, one.binding, target, limit);
      const pair = await two.service.refresh(1, two.binding, target, limit);
      expect(one.tail).toHaveBeenCalledExactlyOnceWith(key, limit, expect.anything());
      expect(one.requests()).toBe(1); expect(one.source.range).not.toHaveBeenCalled();
      expect(two.requests()).toBe(3); expect(two.source.range).toHaveBeenCalledTimes(2);
      expect(tail).toEqual(pair);
      expect(tail.range).toMatchObject({ revision: 9, messageCount: 12, fromIndex: Math.max(0, 12 - limit), toIndex: 12 });
      expect(one.store.readTail(key, 500)).toEqual(two.store.readTail(key, 500));
      expect(one.store.metadata(key)).toEqual(two.store.metadata(key));
      expect(one.service.outcomes()).toEqual(two.service.outcomes());
    }
  });

  it("an empty chat fills in one request", async () => {
    const f = fixture();
    f.source.tail = vi.fn(async () => ({ revision: 2, messageCount: 0, fromIndex: 0, toIndex: 0, rows: [], workspace: identity }));
    const { range } = await f.service.refresh(1, f.binding, target, 200);
    expect(range).toMatchObject({ revision: 2, messageCount: 0, rows: [] });
    expect(f.source.tail).toHaveBeenCalledTimes(1); expect(f.source.range).not.toHaveBeenCalled();
    expect(f.store.metadata({ owner, ...target })).toEqual({ revision: 2, messageCount: 0 });
  });

  it("falls back to the probe and page reads when the server refuses the option", async () => {
    const f = chat(false);
    const { range } = await f.service.refresh(1, f.binding, target, 5);
    expect(f.tail).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.source.range).mock.calls.map(([, from, to]) => [from, to])).toEqual([[0, 0], [7, 12]]);
    expect(range).toMatchObject({ revision: 9, fromIndex: 7, toIndex: 12, rows: rows(7, 12) });
  });

  it("checks the workspace before storing a tail reply that names none, and refuses one naming another organization", async () => {
    const f = chat(true, false);
    await f.service.refresh(1, f.binding, target, 5);
    expect(f.source.workspace).toHaveBeenCalledTimes(1); expect(f.requests()).toBe(2);
    const g = fixture();
    g.source.tail = vi.fn(async () => ({ revision: 1, messageCount: 1, fromIndex: 0, toIndex: 1, rows: [row(0)],
      workspace: { id: target.workspaceId, organizationId: "33333333-3333-4333-8333-333333333333" } }));
    await expect(g.service.refresh(1, g.binding, target, 200)).rejects.toMatchObject({ stage: "service_workspace" });
    expect(g.store.metadata({ owner, ...target })).toBeNull();
  });

  it("refuses a tail reply that is not the chat's latest page", async () => {
    for (const reply of [
      { revision: 9, messageCount: 12, fromIndex: 6, toIndex: 11, rows: rows(6, 11) },
      { revision: 9, messageCount: 12, fromIndex: 8, toIndex: 12, rows: rows(8, 12) },
    ]) {
      const f = fixture();
      f.source.tail = vi.fn(async () => ({ ...reply, workspace: identity }));
      await expect(f.service.refresh(1, f.binding, target, 5)).rejects.toMatchObject({ stage: "service_page_moved" });
      expect(f.store.metadata({ owner, ...target })).toBeNull();
    }
  });

  it("a stored chat still continues with messages.since, and a resync replaces it with one page read", async () => {
    const f = chat(true), key = { owner, ...target };
    f.store.putRange(key, page(1));
    await f.service.refresh(1, f.binding, target, 200);
    expect(f.source.since).toHaveBeenCalledTimes(1); expect(f.tail).not.toHaveBeenCalled();
    vi.mocked(f.source.since).mockResolvedValueOnce({ resync: true, revision: 9, messageCount: 12, workspace: identity });
    const { replaced, range } = await f.service.refresh(1, f.binding, target, 200);
    expect(replaced).toBe(true); expect(range.rows).toEqual(rows(0, 12));
    expect(f.source.range).toHaveBeenCalledExactlyOnceWith(key, 0, 12, expect.anything());
    expect(f.tail).not.toHaveBeenCalled();
  });

  it("keeps each owner's and organization's cache key: Personal and organization workspaces fill under their own key", async () => {
    const personal = { organizationId: "44444444-4444-4444-8444-444444444444", workspaceId: "55555555-5555-4555-8555-555555555555", chatId: "chat" };
    const f = fixture();
    vi.mocked(f.source.workspace).mockImplementation(async key => ({ id: key.workspaceId, organizationId: key.organizationId }));
    const tail = vi.fn<NonNullable<CloudChatCacheSource["tail"]>>(async () => ({ revision: 3, messageCount: 1, fromIndex: 0, toIndex: 1, rows: [row(0)] }));
    f.source.tail = tail;
    for (const each of [target, personal]) await f.service.refresh(1, f.binding, each, 200);
    expect(tail.mock.calls.map(([key]) => key)).toEqual([{ owner, ...target }, { owner, ...personal }]);
    expect(f.service.list(1, f.binding, null).items).toEqual(expect.arrayContaining([target, personal]));
    expect(f.store.metadata({ owner: otherOwner, ...target })).toBeNull();
    expect(f.store.metadata({ owner, ...target })).toEqual({ revision: 3, messageCount: 1 });
    expect(f.store.metadata({ owner, ...personal })).toEqual({ revision: 3, messageCount: 1 });
  });
});
