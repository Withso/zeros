import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_DETAIL_MAX, CATALOG_FOCUS_REFRESH_MS, CATALOG_HINT_COALESCE_MS, CatalogRepair, catalogFocusRefreshDue, catalogFoldersToPrune,
  catalogMembershipKey, catalogRefreshDelayMs, watchCloudCatalogEvents } from "../cloud-catalog-events";

afterEach(() => { vi.useRealTimers(); });

function fakeListen() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const listen = vi.fn(async (name: string, handler: (payload: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); });
  return { listen, emit: (name: string, payload: unknown) => handlers.get(name)?.(payload), handlers };
}

it("R1 catalog-events-v1: 60 s fallback only while the stream announces it; today's 30 s / 2 s otherwise", () => {
  expect(catalogRefreshDelayMs(true, false)).toBe(60_000);
  expect(catalogRefreshDelayMs(true, true)).toBe(60_000);
  expect(catalogRefreshDelayMs(false, false)).toBe(30_000);
  expect(catalogRefreshDelayMs(false, true)).toBe(2_000);
});

it("R1 catalog-events-v1: a catalog change refreshes only while the stream is active; ready refreshes once; loss restores timers", async () => {
  vi.useFakeTimers();
  const f = fakeListen(), onRefresh = vi.fn(async () => {}), onModeChange = vi.fn();
  const watch = watchCloudCatalogEvents(f.listen, { refresh: onRefresh, modeChanged: onModeChange });
  await Promise.resolve(); await Promise.resolve();
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "document" });
  expect(onRefresh).not.toHaveBeenCalled();
  f.emit("cloud-catalog-stream", { catalogEvents: true });
  expect(watch.active()).toBe(true); expect(onModeChange).toHaveBeenCalledTimes(1); expect(onRefresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "lifecycle" });
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(onRefresh).toHaveBeenCalledTimes(2);
  f.emit("cloud-catalog-changed", { organizationId: 7 });
  expect(onRefresh).toHaveBeenCalledTimes(2);
  f.emit("cloud-catalog-stream", { catalogEvents: false });
  expect(watch.active()).toBe(false); expect(onModeChange).toHaveBeenCalledTimes(2);
  watch.stop(); expect(f.handlers.size).toBe(0);
});

const changed = (f: ReturnType<typeof fakeListen>) => f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "document" });
async function active(refresh: () => Promise<void>) {
  vi.useFakeTimers();
  const f = fakeListen();
  const watch = watchCloudCatalogEvents(f.listen, { refresh, modeChanged: () => {} });
  await vi.advanceTimersByTimeAsync(0);
  f.emit("cloud-catalog-stream", { catalogEvents: true });
  await vi.advanceTimersByTimeAsync(0);
  return { f, watch };
}

it("R1 catalog-events-v1: a burst of hints is one refresh after a short delay, however many arrive", async () => {
  const refresh = vi.fn(async () => {});
  const { f } = await active(refresh);
  refresh.mockClear();
  for (let i = 0; i < 40; i++) { changed(f); await vi.advanceTimersByTimeAsync(10); }
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(10 * CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("R1 catalog-events-v1: hints during a held read give one trailing refresh, a short delay after it ends", async () => {
  let release!: () => void;
  const refresh = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const { f } = await active(refresh);
  expect(refresh).toHaveBeenCalledTimes(1);            // the ready refresh, still held
  for (let i = 0; i < 25; i++) changed(f);
  await vi.advanceTimersByTimeAsync(5 * CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(1);             // single in flight
  release(); await vi.advanceTimersByTimeAsync(0);
  expect(refresh).toHaveBeenCalledTimes(1);             // not immediately
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
  release(); await vi.advanceTimersByTimeAsync(10 * CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("R1 catalog-events-v1: stop (owner switch or teardown) cancels a pending trailing refresh, even one queued behind a held read", async () => {
  let release!: () => void;
  const refresh = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
  const { f, watch } = await active(refresh);
  changed(f);
  watch.stop();
  release(); await vi.advanceTimersByTimeAsync(10 * CATALOG_HINT_COALESCE_MS);
  expect(refresh).toHaveBeenCalledTimes(1);
  // A new owner's watcher starts clean and its stream ready refreshes once.
  const next = await active(vi.fn(async () => {}));
  changed(next.f); changed(next.f);
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(f.handlers.size).toBe(0);
});

it("R1 catalog-events-v1: a renderer that subscribes after main announced the stream asks for the current state (no 30 s fallback)", async () => {
  vi.useFakeTimers();
  const f = fakeListen(), refresh = vi.fn(async () => {}), modeChanged = vi.fn();
  let answer!: (value: { catalogEvents: boolean }) => void;
  const query = vi.fn(() => new Promise<{ catalogEvents: boolean }>(resolve => { answer = resolve; }));
  const watch = watchCloudCatalogEvents(f.listen, { refresh, modeChanged }, query);
  await vi.advanceTimersByTimeAsync(0);
  expect(query).toHaveBeenCalledOnce();
  answer({ catalogEvents: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(watch.active()).toBe(true); expect(modeChanged).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(1);
  expect(catalogRefreshDelayMs(watch.active(), false)).toBe(60_000);
  watch.stop();
  // An event that arrives before the answer wins; a failed query changes nothing.
  const g = fakeListen();
  let late!: (value: { catalogEvents: boolean }) => void;
  const second = watchCloudCatalogEvents(g.listen, { refresh: vi.fn(async () => {}), modeChanged: () => {} }, () => new Promise(resolve => { late = resolve; }));
  await vi.advanceTimersByTimeAsync(0);
  g.emit("cloud-catalog-stream", { catalogEvents: true });
  g.emit("cloud-catalog-stream", { catalogEvents: false });
  late({ catalogEvents: true }); await vi.advanceTimersByTimeAsync(0);
  expect(second.active()).toBe(false);
  const third = watchCloudCatalogEvents(fakeListen().listen, { refresh: vi.fn(async () => {}), modeChanged: () => {} }, () => Promise.reject(new Error("no native")));
  await vi.advanceTimersByTimeAsync(0);
  expect(third.active()).toBe(false);
  second.stop(); third.stop();
});

describe("launch: catalog refresh triggers", () => {
  it("an identical account reply does not re-list; a changed membership does", () => {
    const me = (organizations: unknown[]) => ({ user: { id: "u" }, organizations });
    const a = me([{ id: "org-a", role: "member" }]);
    expect(catalogMembershipKey(a)).toBe(catalogMembershipKey(me([{ id: "org-a", role: "member" }])));
    expect(catalogMembershipKey(a)).not.toBe(catalogMembershipKey(me([{ id: "org-a", role: "admin" }])));
    expect(catalogMembershipKey(a)).not.toBe(catalogMembershipKey(me([])));
    expect(catalogMembershipKey(null)).toBeNull();
  });
  it("focus re-reads only without pushed events or after a long gap", () => {
    expect(catalogFocusRefreshDue(false, 1_000, 1_001)).toBe(true);
    expect(catalogFocusRefreshDue(true, undefined, 0)).toBe(true);
    expect(catalogFocusRefreshDue(true, 1_000, 1_000 + CATALOG_FOCUS_REFRESH_MS - 1)).toBe(false);
    expect(catalogFocusRefreshDue(true, 1_000, 1_000 + CATALOG_FOCUS_REFRESH_MS)).toBe(true);
  });
});

describe("targeted catalog hints", () => {
  type Target = { organizationId: string; workspaceId: string; hintedAt: number };
  async function watching(detail: (targets: Target[]) => Promise<boolean>, query?: () => Promise<{ catalogEvents?: unknown }>) {
    vi.useFakeTimers();
    const f = fakeListen(), refresh = vi.fn(async () => {});
    const watch = watchCloudCatalogEvents(f.listen, { refresh, modeChanged: () => {}, detail }, query);
    await vi.advanceTimersByTimeAsync(0);
    if (!query) f.emit("cloud-catalog-stream", { catalogEvents: true, stream: 1 });
    await vi.advanceTimersByTimeAsync(0);
    refresh.mockClear();
    return { f, watch, refresh };
  }
  const hint = (f: ReturnType<typeof fakeListen>, workspaceId: string, change = "document") =>
    f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId, change });

  it("reads only the workspaces a burst of hints named, each once, instead of re-listing", async () => {
    const detail = vi.fn(async (_targets: Target[]) => true);
    const { f, refresh } = await watching(detail);
    hint(f, "a"); hint(f, "b", "pull_request"); hint(f, "a", "lifecycle");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(detail).toHaveBeenCalledOnce();
    expect(detail.mock.calls[0]![0].map(({ workspaceId }) => workspaceId).sort()).toEqual(["a", "b"]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("re-lists for a created or deleted workspace, or when a targeted read cannot answer", async () => {
    const detail = vi.fn(async (_targets: Target[]) => false);
    const { f, refresh } = await watching(detail);
    hint(f, "a");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(detail).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledOnce();
    hint(f, "new", "created"); hint(f, "a");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(detail).toHaveBeenCalledOnce(); expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("keeps every hint that arrives during a read for one trailing read", async () => {
    let release!: (value: boolean) => void;
    const detail = vi.fn((_targets: Target[]) => new Promise<boolean>(resolve => { release = resolve; }));
    const { f } = await watching(detail);
    hint(f, "a");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    hint(f, "a"); hint(f, "c");
    release(true); await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(detail).toHaveBeenCalledTimes(2);
    expect(detail.mock.calls[1]![0].map(({ workspaceId }) => workspaceId).sort()).toEqual(["a", "c"]);
  });

  it("repairs with a full read whenever a new stream is ready, even with the same feature flag", async () => {
    const { f, refresh } = await watching(vi.fn(async (_targets: Target[]) => true));
    f.emit("cloud-catalog-stream", { catalogEvents: true, stream: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).not.toHaveBeenCalled();
    f.emit("cloud-catalog-stream", { catalogEvents: true, stream: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("re-lists once for a burst naming more workspaces than a few reads should cover", async () => {
    const detail = vi.fn(async (_targets: Target[]) => true);
    const { f, refresh } = await watching(detail);
    for (let index = 0; index <= CATALOG_DETAIL_MAX; index++) hint(f, `w${index}`);
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(detail).not.toHaveBeenCalled(); expect(refresh).toHaveBeenCalledOnce();
  });

  it("gives each workspace's read the time its latest hint arrived", async () => {
    const detail = vi.fn(async (_targets: Target[]) => true);
    const { f } = await watching(detail);
    const first = Date.now(); hint(f, "a");
    await vi.advanceTimersByTimeAsync(400);
    const second = Date.now(); hint(f, "b");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    const times = Object.fromEntries(detail.mock.calls[0]![0].map(target => [target.workspaceId, target.hintedAt]));
    expect(times).toEqual({ a: first, b: second });
  });

  it("repairs on the first stream restart a late-subscribing renderer sees", async () => {
    const { f, refresh } = await watching(vi.fn(async (_targets: Target[]) => true), async () => ({ catalogEvents: true, stream: 4 }));
    await vi.advanceTimersByTimeAsync(0);
    refresh.mockClear();
    f.emit("cloud-catalog-stream", { catalogEvents: true, stream: 5 });
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("catalog repair", () => {
  it("stays pending until a list that started after it succeeds, and follows quickly unless the last read failed", () => {
    const repair = new CatalogRepair();
    expect(repair.delay(60_000)).toBe(60_000);
    repair.request(1_000);
    expect(repair.notBefore).toBe(1_000);
    repair.settled(900, true);                     // a list that started before the request
    expect(repair.pending).toBe(true); expect(repair.delay(60_000)).toBe(CATALOG_HINT_COALESCE_MS);
    repair.settled(1_200, false);                  // a failed read: back to the usual schedule, still pending
    expect(repair.pending).toBe(true); expect(repair.delay(60_000)).toBe(60_000);
    repair.settled(1_300, true);
    expect(repair.pending).toBe(false); expect(repair.delay(60_000)).toBe(60_000);
  });

  it("prunes after a targeted read only what that read found unreadable, never by omission", () => {
    const states: Record<string, "other" | "missing" | "readable" | "unreadable"> = { a: "readable", b: "missing", c: "unreadable", local: "other" };
    const state = (folder: string) => states[folder]!;
    expect(catalogFoldersToPrune(["a", "b", "c", "local"], state, { only: new Set(["a"]), listComplete: true })).toEqual([]);
    expect(catalogFoldersToPrune(["a", "b", "c", "local"], state, { only: new Set(["a", "c"]), listComplete: true })).toEqual(["c"]);
    expect(catalogFoldersToPrune(["a", "b", "c", "local"], state, { listComplete: true })).toEqual(["b", "c"]);
    expect(catalogFoldersToPrune(["a", "b", "c", "local"], state, { listComplete: false })).toEqual(["c"]);
  });
});
