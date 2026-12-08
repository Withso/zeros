import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG_FOCUS_REFRESH_MS, CATALOG_HINT_COALESCE_MS, CATALOG_HINT_DETAIL_LIMIT, catalogFocusRefreshDue, catalogMembershipKey, catalogRefreshDelayMs, watchCloudCatalogEvents } from "../cloud-catalog-events";

afterEach(() => { vi.useRealTimers(); });

function fakeListen() {
  const handlers = new Map<string, (payload: unknown) => void>();
  const listen = vi.fn(async (name: string, handler: (payload: unknown) => void) => { handlers.set(name, handler); return () => handlers.delete(name); });
  return { listen, emit: (name: string, payload: unknown) => handlers.get(name)?.(payload), handlers };
}

it("R1 catalog-events-v1: 15 min safety read only while the stream announces it; today's 30 s / 2 s otherwise", () => {
  expect(catalogRefreshDelayMs(true, false)).toBe(900_000);
  expect(catalogRefreshDelayMs(true, true)).toBe(900_000);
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
  // One rename of a project with 17 attached workspaces, as measured on Alpha.
  for (let i = 0; i < 17; i++) {
    f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: String(i), change: "document" });
    await vi.advanceTimersByTimeAsync(10);
  }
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
  expect(catalogRefreshDelayMs(watch.active(), false)).toBe(900_000);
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
    expect(catalogFocusRefreshDue(true, undefined, 0)).toBe(false);
    expect(catalogFocusRefreshDue(true, 1_000, 1_000 + CATALOG_FOCUS_REFRESH_MS - 1)).toBe(false);
    expect(catalogFocusRefreshDue(true, 1_000, 1_000 + CATALOG_FOCUS_REFRESH_MS)).toBe(true);
  });
});

describe("catalog hints read only the workspaces they name", () => {
  async function watching() {
    vi.useFakeTimers();
    const f = fakeListen(), refresh = vi.fn(async () => {}), workspaces = vi.fn(async (_targets: Array<{ organizationId: string; workspaceId: string }>) => {});
    const watch = watchCloudCatalogEvents(f.listen, { refresh, workspaces, modeChanged: () => {} });
    await vi.advanceTimersByTimeAsync(0);
    f.emit("cloud-catalog-stream", { catalogEvents: true });
    await vi.advanceTimersByTimeAsync(0);
    refresh.mockClear();
    const hint = (workspaceId: string, change = "lifecycle") => f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId, change });
    return { f, watch, refresh, workspaces, hint };
  }

  it("a burst about one workspace reads it once, never the whole list", async () => {
    const { refresh, workspaces, hint, watch } = await watching();
    hint("a"); hint("a", "pull_request"); hint("a", "document");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(refresh).not.toHaveBeenCalled();
    expect(workspaces).toHaveBeenCalledExactlyOnceWith([{ organizationId: "org", workspaceId: "a" }]);
    hint("new", "created");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(workspaces).toHaveBeenLastCalledWith([{ organizationId: "org", workspaceId: "new" }]);
    expect(refresh).not.toHaveBeenCalled();
    watch.stop();
  });

  it("reads the whole list for a deletion, a burst wider than the detail limit, or a detail read that fails", async () => {
    const { refresh, workspaces, hint, watch } = await watching();
    hint("a"); hint("gone", "deleted");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(refresh).toHaveBeenCalledTimes(1); expect(workspaces).not.toHaveBeenCalled();
    for (let i = 0; i <= CATALOG_HINT_DETAIL_LIMIT; i++) hint(String(i), "document");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(refresh).toHaveBeenCalledTimes(2); expect(workspaces).not.toHaveBeenCalled();
    workspaces.mockRejectedValueOnce(new Error("404"));
    hint("hidden");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(workspaces).toHaveBeenCalledTimes(1); expect(refresh).toHaveBeenCalledTimes(3);
    watch.stop();
  });

  it("hints that arrive during a detail read give one trailing read of only those workspaces", async () => {
    const { refresh, workspaces, hint, watch } = await watching();
    let release!: () => void;
    workspaces.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    hint("a");
    await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    hint("b"); hint("b");
    await vi.advanceTimersByTimeAsync(5 * CATALOG_HINT_COALESCE_MS);
    expect(workspaces).toHaveBeenCalledTimes(1);
    release(); await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
    expect(workspaces).toHaveBeenCalledTimes(2);
    expect(workspaces).toHaveBeenLastCalledWith([{ organizationId: "org", workspaceId: "b" }]);
    expect(refresh).not.toHaveBeenCalled();
    watch.stop();
  });

  it("a stream ready (a possible gap) still reads the whole list and settles the pending hints with it", async () => {
    const { f, refresh, workspaces, hint, watch } = await watching();
    hint("a");
    f.emit("cloud-catalog-stream", { catalogEvents: false });
    f.emit("cloud-catalog-stream", { catalogEvents: true });
    await vi.advanceTimersByTimeAsync(5 * CATALOG_HINT_COALESCE_MS);
    expect(refresh).toHaveBeenCalledTimes(1); expect(workspaces).not.toHaveBeenCalled();
    watch.stop();
  });
});

// #1742: a push that moves only the upstream reaches every Mac as a pull_request hint, with or without a relay peer.
it("refreshes the hinted workspace's Git refs on each pull_request hint, and only while the stream is active", async () => {
  vi.useFakeTimers();
  const f = fakeListen(), gitRefs = vi.fn(), workspaces = vi.fn(async () => {});
  const watch = watchCloudCatalogEvents(f.listen, { refresh: async () => {}, workspaces, gitRefs, modeChanged: () => {} });
  await vi.advanceTimersByTimeAsync(0);
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request" });
  expect(gitRefs).not.toHaveBeenCalled();
  f.emit("cloud-catalog-stream", { catalogEvents: true });
  await vi.advanceTimersByTimeAsync(0);
  for (const change of ["document", "lifecycle", "created"])
    f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change });
  expect(gitRefs).not.toHaveBeenCalled();
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request" });
  expect(gitRefs.mock.calls).toEqual([[{ organizationId: "org", workspaceId: "ws" }]]);
  // The document read still follows the burst.
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(workspaces).toHaveBeenCalledWith([{ organizationId: "org", workspaceId: "ws" }]);
  watch.stop();
});

// AUTH_EVENTS_CATALOG_SCOPE: no workspace document carries the upstream, so an upstream-only move reads Git refs only.
it("reads only Git refs for a pull_request hint marked detail:false, and still reads the document for an unmarked one", async () => {
  vi.useFakeTimers();
  const f = fakeListen(), gitRefs = vi.fn(), workspaces = vi.fn(async () => {}), refresh = vi.fn(async () => {});
  const watch = watchCloudCatalogEvents(f.listen, { refresh, workspaces, gitRefs, modeChanged: () => {} });
  f.emit("cloud-catalog-stream", { catalogEvents: true });
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  refresh.mockClear();
  for (let i = 0; i < 3; i++) f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request", detail: false });
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS * 3);
  expect(gitRefs).toHaveBeenCalledTimes(3);
  expect(workspaces).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request", detail: false });
  f.emit("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request" });
  await vi.advanceTimersByTimeAsync(CATALOG_HINT_COALESCE_MS);
  expect(workspaces.mock.calls).toEqual([[[{ organizationId: "org", workspaceId: "ws" }]]]);
  expect(gitRefs).toHaveBeenCalledTimes(5);
  watch.stop();
});
