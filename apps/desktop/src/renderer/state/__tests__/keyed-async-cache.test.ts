import { describe, expect, it, vi } from "vitest";

import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("KeyedAsyncCache", () => {
  it("keeps a reopened owner's pending slot when a forgotten request finishes", async () => {
    const cache = new KeyedAsyncCache<string>();
    const oldResponse = deferred<string>();
    const newResponse = deferred<string>();
    const oldFlight = cache.load("owner", () => oldResponse.promise);
    await Promise.resolve();
    cache.forget("owner");
    const fetchCurrent = vi.fn(() => newResponse.promise);
    const newFlight = cache.load("owner", fetchCurrent);
    await Promise.resolve();
    oldResponse.resolve("deleted owner");
    await oldFlight;
    const shared = cache.load("owner", fetchCurrent);
    newResponse.resolve("current owner");
    await Promise.all([newFlight, shared]);
    expect(fetchCurrent).toHaveBeenCalledTimes(1);
    expect(shared).toBe(newFlight);
    expect(cache.peekSnapshot("owner").data).toBe("current owner");
  });

  it("forgets a removed owner without resurrecting its late response or queued refresh", async () => {
    const cache = new KeyedAsyncCache<string>();
    const response = deferred<string>(); const fetch = vi.fn(() => response.promise);
    const flight = cache.load("deleted", fetch);
    await Promise.resolve(); cache.invalidate("deleted");
    const queued = cache.load("deleted", fetch).catch(() => undefined);
    cache.forget("deleted"); response.resolve("old content");
    await Promise.all([flight, queued]);
    expect(cache.peekSnapshot("deleted").data).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    await cache.load("deleted", async () => "new owner");
    expect(cache.peekSnapshot("deleted").data).toBe("new owner");
  });
  it("restores an exact-key snapshot synchronously without resetting its freshness", async () => {
    const updatedAt = Date.now() - 29 * 60_000;
    const initialSnapshot = vi.fn((key: string) =>
      key === "saved" ? { data: "previous", updatedAt } : undefined,
    );
    const cache = new KeyedAsyncCache<string>({ initialSnapshot });
    const snapshot = cache.getSnapshot("saved");
    expect(snapshot).toMatchObject({ data: "previous", loading: false, updatedAt });
    expect(cache.getSnapshot("saved")).toBe(snapshot);
    expect(initialSnapshot).toHaveBeenCalledOnce();
    expect(cache.getSnapshot("other").data).toBeUndefined();
    const fetcher = vi.fn(async () => "fresh");
    await cache.load("saved", fetcher, { maxAgeMs: 30 * 60_000 });
    expect(fetcher).not.toHaveBeenCalled();
    const pending = cache.load("saved", fetcher, { maxAgeMs: 28 * 60_000 });
    expect(cache.getSnapshot("saved")).toMatchObject({ data: "previous", refreshing: true });
    await pending;
    expect(cache.getSnapshot("saved").data).toBe("fresh");
  });

  it("evicts inactive LRU payloads when a byte-style weight budget is exceeded", async () => {
    const cache = new KeyedAsyncCache<string>({
      maxEntries: 10,
      maxWeight: 5,
      weightOf: (value) => value.length,
    });

    await cache.load("first", async () => "aaaa");
    await cache.load("second", async () => "bbbb");

    expect(cache.keys()).toEqual(["second"]);
    expect(cache.peekSnapshot("first").data).toBeUndefined();
    expect(cache.peekSnapshot("second").data).toBe("bbbb");
  });

  it("does not remeasure unchanged data for loading or invalidation snapshots", async () => {
    const weightOf = vi.fn((value: { bytes: number }) => value.bytes);
    const cache = new KeyedAsyncCache<{ bytes: number }>({
      maxWeight: 100,
      weightOf,
    });
    const value = { bytes: 4 };
    cache.setData("design", value);

    cache.invalidate("design");
    const request = deferred<{ bytes: number }>();
    const refresh = cache.load("design", () => request.promise, {
      force: true,
    });

    expect(weightOf).toHaveBeenCalledTimes(1);
    request.resolve(value);
    await refresh;
    expect(weightOf).toHaveBeenCalledTimes(1);
  });

  it("pins retained viewers beyond a payload budget and prunes when ownership ends", async () => {
    const cache = new KeyedAsyncCache<string>({ maxEntries: 96, maxWeight: 8, weightOf: (value) => value.length });
    const releaseFirst = cache.subscribe("visible", () => {});
    const releaseSecond = cache.subscribe("retained", () => {});
    cache.setData("visible", "aaaaaaaa");
    cache.setData("retained", "bbbbbbbb");
    cache.invalidate("visible");
    const pending = deferred<string>();
    const refresh = cache.load("visible", () => pending.promise);
    expect(cache.peekSnapshot("visible").data).toBe("aaaaaaaa");
    expect(cache.peekSnapshot("retained").data).toBe("bbbbbbbb");
    pending.resolve("cccccccc");
    await refresh;
    expect(cache.peekSnapshot("visible").data).toBe("cccccccc");
    expect(cache.peekSnapshot("retained").data).toBe("bbbbbbbb");
    releaseSecond();
    expect(cache.keys()).toEqual(["visible"]);
    releaseFirst();
  });

  it("can retain the newest oversized snapshot for an instant prefetched navigation", async () => {
    const cache = new KeyedAsyncCache<string>({
      maxEntries: 3, maxWeight: 5, weightOf: (value) => value.length,
      retainNewest: true,
    });
    const fetcher = vi.fn(async () => "oversized");
    await cache.load("large", fetcher);
    await expect(cache.load("large", fetcher, { maxAgeMs: 60_000 })).resolves.toBe("oversized");
    expect(fetcher).toHaveBeenCalledOnce();
    cache.invalidate("large");
    expect(cache.peekSnapshot("large").data).toBe("oversized");
    cache.setData("next", "small");
    expect(cache.keys()).toEqual(["large", "next"]);
    cache.setData("new-large", "replacement");
    expect(cache.keys()).toEqual(["next", "new-large"]);
    expect(cache.peekSnapshot("next").data).toBe("small");
  });

  it("does not evict the normal warm set for a single oversized hover", () => {
    const cache = new KeyedAsyncCache<string>({ maxEntries: 6, maxWeight: 6, weightOf: (value) => value.length, retainNewest: true });
    cache.setData("a", "aaa");
    cache.setData("b", "bbb");
    cache.setData("huge", "oversized");
    expect(cache.peekSnapshot("a").data).toBe("aaa");
    expect(cache.peekSnapshot("b").data).toBe("bbb");
    expect(cache.peekSnapshot("huge").data).toBe("oversized");
    cache.setData("next-huge", "replacement");
    expect(cache.keys()).toEqual(["a", "b", "next-huge"]);
  });

  it("keeps one recent prefetch warm when retained viewers exceed the soft budget", () => {
    const cache = new KeyedAsyncCache<string>({ maxEntries: 3, maxWeight: 5, weightOf: (value) => value.length, retainNewest: true });
    const release = cache.subscribe("visible", () => {});
    cache.setData("visible", "oversized");
    cache.setData("prefetch", "next file");
    expect(cache.peekSnapshot("prefetch").data).toBe("next file");
    cache.setData("newer-prefetch", "new file");
    expect(cache.peekSnapshot("visible").data).toBe("oversized");
    expect(cache.peekSnapshot("prefetch").data).toBeUndefined();
    expect(cache.peekSnapshot("newer-prefetch").data).toBe("new file");
    release();
    expect(cache.keys()).toEqual(["newer-prefetch"]);
  });

  it("returns stable snapshots and deduplicates concurrent reads", async () => {
    const cache = new KeyedAsyncCache<string>();
    const request = deferred<string>();
    const fetcher = vi.fn(() => request.promise);

    const initial = cache.getSnapshot("repo-a");
    expect(cache.getSnapshot("repo-a")).toBe(initial);

    const first = cache.load("repo-a", fetcher);
    const second = cache.load("repo-a", fetcher);
    expect(fetcher).toHaveBeenCalledTimes(0);

    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(1);
    request.resolve("ready");
    await expect(Promise.all([first, second])).resolves.toEqual([
      "ready",
      "ready",
    ]);
    expect(cache.getSnapshot("repo-a").data).toBe("ready");
  });

  it("peekSnapshot reads without creating an entry or touching LRU order", () => {
    const cache = new KeyedAsyncCache<string>(2);
    // Peeking an unknown key returns the shared initial snapshot and does NOT
    // create a retained entry (so it can't evict live keys during a render).
    const cold = cache.peekSnapshot("ghost");
    expect(cold).toMatchObject({ data: undefined, loading: true });
    expect(cache.keys()).toEqual([]);

    // Fill the cache to its bound with two subscribed (retained) keys.
    cache.setData("a", "A");
    cache.subscribe("a", () => {});
    cache.setData("b", "B");
    cache.subscribe("b", () => {});
    expect(new Set(cache.keys())).toEqual(new Set(["a", "b"]));

    // Peeking many times must not create a 3rd entry nor evict "a"/"b".
    for (let i = 0; i < 10; i++) {
      cache.peekSnapshot("a");
      cache.peekSnapshot("z");
    }
    expect(new Set(cache.keys())).toEqual(new Set(["a", "b"]));
    expect(cache.peekSnapshot("a").data).toBe("A");
  });

  it("keeps cached data visible while a forced refresh is pending", async () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("repo-a", "cached");
    const request = deferred<string>();

    const refresh = cache.load("repo-a", () => request.promise, {
      force: true,
    });
    const pending = cache.getSnapshot("repo-a");
    expect(pending).toMatchObject({
      data: "cached",
      loading: false,
      refreshing: true,
    });

    request.resolve("fresh");
    await refresh;
    expect(cache.getSnapshot("repo-a")).toMatchObject({
      data: "fresh",
      loading: false,
      refreshing: false,
    });
  });

  it("does not let an older read overwrite an optimistic write", async () => {
    const cache = new KeyedAsyncCache<string>();
    const request = deferred<string>();
    const read = cache.load("settings", () => request.promise);
    cache.setData("settings", "written");

    request.resolve("stale-read");
    await read;
    expect(cache.getSnapshot("settings").data).toBe("written");
  });

  it("notifies mounted consumers on invalidation without clearing confirmed data", () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("settings", "confirmed");
    const before = cache.getSnapshot("settings");
    const listener = vi.fn();
    const unsubscribe = cache.subscribe("settings", listener);

    cache.invalidate("settings");

    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot("settings")).not.toBe(before);
    expect(cache.getSnapshot("settings").data).toBe("confirmed");
    expect(cache.getSnapshot("settings").invalidationVersion).toBe(
      before.invalidationVersion + 1,
    );
    unsubscribe();
  });

  it("queues one authoritative refresh when invalidated during a read", async () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("settings", "cached");
    const first = deferred<string>();
    const second = deferred<string>();
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const initialRead = cache.load("settings", fetcher, { force: true });
    await Promise.resolve();
    cache.invalidate("settings");
    const forcedA = cache.load("settings", fetcher, { force: true });
    const forcedB = cache.load("settings", fetcher, { force: true });

    first.resolve("old");
    await initialRead;
    expect(cache.getSnapshot("settings")).toMatchObject({
      data: "cached",
      refreshing: true,
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    second.resolve("new");
    await expect(Promise.all([forcedA, forcedB])).resolves.toEqual([
      "new",
      "new",
    ]);
    expect(cache.getSnapshot("settings").data).toBe("new");
  });

  it("queues another generation when invalidated during a follow-up read", async () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("settings", "cached");
    const first = deferred<string>();
    const second = deferred<string>();
    const third = deferred<string>();
    const fetcher = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);

    const initial = cache.load("settings", fetcher, { force: true });
    await Promise.resolve();
    cache.invalidate("settings");
    const firstFollowUp = cache.load("settings", fetcher);
    first.resolve("first-stale");
    await initial;
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));

    cache.invalidate("settings");
    const finalFollowUp = cache.load("settings", fetcher);
    second.resolve("second-stale");
    await firstFollowUp;
    expect(cache.getSnapshot("settings").data).toBe("cached");
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));

    third.resolve("authoritative");
    await expect(finalFollowUp).resolves.toBe("authoritative");
    expect(cache.getSnapshot("settings")).toMatchObject({
      data: "authoritative",
      refreshing: false,
    });
  });

  it("deduplicates repeated forced callers when no newer invalidation exists", async () => {
    const cache = new KeyedAsyncCache<string>();
    const request = deferred<string>();
    const fetcher = vi.fn(() => request.promise);

    const first = cache.load("settings", fetcher, { force: true });
    const second = cache.load("settings", fetcher, { force: true });
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledTimes(1);

    request.resolve("ready");
    await expect(Promise.all([first, second])).resolves.toEqual([
      "ready",
      "ready",
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("cancels a queued invalidation refresh after an authoritative write", async () => {
    const cache = new KeyedAsyncCache<string>();
    const request = deferred<string>();
    const fetcher = vi.fn(() => request.promise);

    const read = cache.load("settings", fetcher);
    await Promise.resolve();
    cache.invalidate("settings");
    const queued = cache.load("settings", fetcher);
    cache.setData("settings", "written");

    request.resolve("old");
    await read;
    await expect(queued).resolves.toBe("written");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot("settings").data).toBe("written");
  });

  it("keeps an owed read owed through changes to the held value, one request at a time", async () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("workspace", "confirmed");
    const version = () => cache.peekSnapshot("workspace").invalidationVersion;
    cache.patchData("workspace", "changed");
    expect(version()).toBe(0);
    expect(cache.owesRead("workspace")).toBe(false);
    // Nobody shows the key, so nothing reads it yet.
    cache.invalidate("workspace");
    cache.patchData("workspace", "changed while stale");
    expect(cache.owesRead("workspace")).toBe(true);
    const answers = [deferred<string>(), deferred<string>()];
    const fetcher = vi.fn(() => answers[fetcher.mock.calls.length - 1]!.promise);
    const load = () => cache.load("workspace", fetcher, { maxAgeMs: 60_000 });
    const first = load();
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledOnce();
    const settled = vi.fn();
    const settling = cache.settled("workspace").then(settled);
    const before = version();
    cache.patchData("workspace", "changed during the read");
    cache.patchData("workspace", "changed again");
    expect(version()).toBe(before + 2);
    expect(cache.peekSnapshot("workspace")).toMatchObject({ data: "changed again", loading: false, refreshing: true });
    const next = [load(), load()];
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledOnce();
    answers[0]!.resolve("older");
    await first;
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(cache.peekSnapshot("workspace").data).toBe("changed again");
    expect(cache.owesRead("workspace")).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    answers[1]!.resolve("everything");
    await expect(Promise.all(next)).resolves.toEqual(["everything", "everything"]);
    await settling;
    expect(cache.peekSnapshot("workspace")).toMatchObject({ data: "everything", refreshing: false });
    expect(cache.owesRead("workspace")).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("retains a successful snapshot when background refresh fails", async () => {
    const cache = new KeyedAsyncCache<string>();
    cache.setData("settings", "saved");

    await expect(
      cache.load(
        "settings",
        async () => {
          throw new Error("offline");
        },
        { force: true },
      ),
    ).rejects.toThrow("offline");

    expect(cache.getSnapshot("settings")).toMatchObject({
      data: "saved",
      loading: false,
      refreshing: false,
      error: expect.objectContaining({ message: "offline" }),
    });
  });

  it("reads again after a failed refresh of an invalidated value, however recent that value is", async () => {
    const cache = new KeyedAsyncCache<string>();
    const load = (fetcher: () => Promise<string>) => cache.load("key", fetcher, { maxAgeMs: 60_000 });
    await load(async () => "before");
    cache.invalidate("key");
    const listener = vi.fn();
    cache.subscribe("key", listener);
    await expect(load(() => Promise.reject(new Error("offline")))).rejects.toThrow("offline");
    // The old value stays on screen, and the failure asks nobody to try at once.
    expect(cache.getSnapshot("key")).toMatchObject({ data: "before", refreshing: false, invalidationVersion: 1 });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(cache.owesRead("key")).toBe(true);

    await expect(load(async () => "after")).resolves.toBe("after");
    expect(cache.owesRead("key")).toBe(false);
    // Now it is confirmed, and recent again.
    await expect(load(async () => "again")).resolves.toBe("after");
  });

  it("keeps a recent value that nobody invalidated when a forced refresh fails", async () => {
    const cache = new KeyedAsyncCache<string>();
    await cache.load("key", async () => "before");
    await expect(cache.load("key", () => Promise.reject(new Error("offline")), { force: true })).rejects.toThrow("offline");
    await expect(cache.load("key", async () => "after", { maxAgeMs: 60_000 })).resolves.toBe("before");
  });

  it("does not make a value old again when the read that failed was already overtaken", async () => {
    const cache = new KeyedAsyncCache<string>();
    await cache.load("key", async () => "before");
    cache.invalidate("key");
    const slow = deferred<string>();
    const read = cache.load("key", () => slow.promise);
    cache.setData("key", "written");
    slow.reject(new Error("offline"));
    await expect(read).rejects.toThrow("offline");
    await expect(cache.load("key", async () => "after", { maxAgeMs: 60_000 })).resolves.toBe("written");
  });

  it("evicts the least-recent inactive key at its retention bound", () => {
    const cache = new KeyedAsyncCache<string>(2);
    cache.setData("old", "a");
    cache.setData("recent", "b");
    cache.setData("new", "c");

    expect(cache.keys()).toEqual(["recent", "new"]);
  });

  it("returns to its hard bound after a concurrent prefetch burst settles", async () => {
    const cache = new KeyedAsyncCache<string>(1);

    await Promise.all([
      cache.load("first", async () => "a"),
      cache.load("second", async () => "b"),
    ]);

    expect(cache.keys()).toEqual(["second"]);
  });

  it("keeps a new request attached when every older cache entry is subscribed", async () => {
    const cache = new KeyedAsyncCache<string>(1);
    const unsubscribeOld = cache.subscribe("old", () => {});
    cache.setData("old", "retained");
    const request = deferred<string>();

    const load = cache.load("new", () => request.promise);
    const listener = vi.fn();
    const unsubscribeNew = cache.subscribe("new", listener);
    expect(cache.keys()).toEqual(["old", "new"]);

    request.resolve("ready");
    await expect(load).resolves.toBe("ready");
    expect(cache.getSnapshot("new")).toMatchObject({
      data: "ready",
      loading: false,
      refreshing: false,
    });
    expect(listener).toHaveBeenCalledOnce();

    unsubscribeOld();
    expect(cache.keys()).toEqual(["new"]);
    unsubscribeNew();
  });

  it("returns to its hard bound when a retained subscriber leaves", () => {
    const cache = new KeyedAsyncCache<string>(1);
    const unsubscribeOld = cache.subscribe("old", () => {});
    cache.setData("old", "a");
    const unsubscribeNew = cache.subscribe("new", () => {});
    cache.setData("new", "b");
    expect(cache.keys()).toHaveLength(2);

    unsubscribeOld();
    expect(cache.keys()).toEqual(["new"]);
    unsubscribeNew();
  });
});
