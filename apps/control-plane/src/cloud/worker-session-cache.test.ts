import { describe, expect, it, vi } from "vitest";
import { CLOUD_ENVIRONMENT_RELOAD_CHANNEL } from "./environment-store.js";
import { knownDigest, WORKER_SESSION_CACHE_INPUTS, WORKER_SESSION_CHANNEL, WORKER_SESSION_MAX_AGE_MS, WORKER_SESSION_TRIGGER_TABLES,
  WorkerSessionCache, WorkerSessionDelivery, workerSessionHint, workerSessionKey, workerSessionMismatch,
  type CachedWorkerSession } from "./worker-session-cache.js";
import type { CloudV2WorkerSession } from "./store.js";

const workspaceId = "11111111-1111-4111-8111-111111111111", organizationId = "22222222-2222-4222-8222-222222222222";
const creator = "33333333-3333-4333-8333-333333333333", owner = "44444444-4444-4444-8444-444444444444";
const session: CachedWorkerSession = { id: workspaceId, organizationId, creatorUserId: creator, state: "running", executionMode: "legacy",
  accessEpoch: "3", loginRevision: "7" };
const scopes = { workspaceId, organizationId, userIds: [creator, owner] };

function harness(options: { maxEntries?: number; maxAgeMs?: number } = {}) {
  let now = 1_000, healthy = true;
  const lines: string[] = [];
  const cache = new WorkerSessionCache({ mode: "on", healthy: () => healthy, monotonic: () => now, log: line => lines.push(line), ...options });
  const load = (key: string, known = "k", remainingMs: number | null = null) => {
    const started = cache.begin();
    cache.store(key, started, { session, known, scopes, remainingMs });
  };
  return { cache, load, lines, advance: (ms: number) => { now += ms; }, setHealthy: (value: boolean) => { healthy = value; } };
}

describe("worker session cache", () => {
  it("serves a quiet read for the same known set until a notice for any of its scopes", () => {
    for (const scope of [{ workspaceId }, { organizationId }, { userId: creator }, { userId: owner }]) {
      const h = harness();
      h.load("a");
      expect(h.cache.peek("a", "k")?.session).toEqual(session);
      expect(h.cache.peek("a", "other")).toBeUndefined();
      h.cache.invalidate(scope);
      expect(h.cache.peek("a", "k")).toBeUndefined();
    }
  });

  it("leaves entries of other scopes in place", () => {
    const h = harness();
    h.load("a");
    h.cache.invalidate({ workspaceId: "55555555-5555-4555-8555-555555555555" });
    expect(h.cache.peek("a", "k")).toBeDefined();
  });

  it("keeps nothing from a load that overlapped an invalidation of its scopes or a flush", () => {
    for (const interrupt of [(c: WorkerSessionCache) => c.invalidate({ userId: owner }), (c: WorkerSessionCache) => c.flush()]) {
      const h = harness();
      const started = h.cache.begin();
      interrupt(h.cache);
      h.cache.store("a", started, { session, known: "k", scopes, remainingMs: null });
      expect(h.cache.peek("a", "k")).toBeUndefined();
      expect(h.cache.counters.stale).toBe(1);
    }
  });

  it("serves nothing and drops everything while the LISTEN session is down, and keeps no load across it", () => {
    const h = harness();
    h.load("a");
    h.setHealthy(false);
    expect(h.cache.peek("a", "k")).toBeUndefined();
    expect(h.cache.size).toBe(0);
    const started = h.cache.begin();
    h.cache.store("b", started, { session, known: "k", scopes, remainingMs: null });
    expect(h.cache.size).toBe(0);
    h.setHealthy(true);
    expect(h.cache.peek("b", "k")).toBeUndefined();
  });

  it("ends an entry at its clock boundary or the age limit, whichever is first", () => {
    const h = harness();
    h.load("a", "k", 2_000);
    h.advance(1_999);
    expect(h.cache.peek("a", "k")).toBeDefined();
    h.advance(1);
    expect(h.cache.peek("a", "k")).toBeUndefined();
    h.load("b");
    h.advance(WORKER_SESSION_MAX_AGE_MS - 1);
    expect(h.cache.peek("b", "k")).toBeDefined();
    h.advance(1);
    expect(h.cache.peek("b", "k")).toBeUndefined();
    // A boundary already reached when the read returns keeps nothing.
    h.load("c", "k", 0);
    expect(h.cache.size).toBe(0);
  });

  it("measures the boundary from the load's start, so a slow read cannot stretch it", () => {
    const h = harness();
    const started = h.cache.begin();
    h.advance(500);
    h.cache.store("a", started, { session, known: "k", scopes, remainingMs: 1_000 });
    h.advance(500);
    expect(h.cache.peek("a", "k")).toBeUndefined();
  });

  it("re-checks an entry held across a wait", () => {
    const h = harness();
    h.load("a");
    const entry = h.cache.peek("a", "k")!;
    expect(h.cache.still("a", entry)).toBe(true);
    h.cache.invalidate({ workspaceId });
    expect(h.cache.still("a", entry)).toBe(false);
    h.load("a");
    // A reload of the same key is a new entry: the old wait's answer still reads again.
    expect(h.cache.still("a", entry)).toBe(false);
  });

  it("matches any known set for an active workspace, whose reload never reads pins", () => {
    const h = harness();
    h.load("a", "*");
    expect(h.cache.peek("a", knownDigest(["x"]))).toBeDefined();
  });

  it("bounds the number of entries, evicting the oldest first", () => {
    const h = harness({ maxEntries: 2 });
    h.load("a"); h.load("b"); h.load("c");
    expect(h.cache.peek("a", "k")).toBeUndefined();
    expect(h.cache.peek("b", "k")).toBeDefined();
    expect(h.cache.peek("c", "k")).toBeDefined();
  });

  it("counts every outcome and logs a mismatch with its reason, never the token", () => {
    const h = harness();
    const token = "zeros-worker-synthetic-token";
    const key = workerSessionKey(token, "BOOT");
    expect(key).not.toContain(token);
    expect(key.endsWith(":boot")).toBe(true);
    h.load(key);
    h.cache.peek(key, "k");
    h.cache.mismatch(workspaceId, "refused");
    expect(h.cache.counters).toMatchObject({ hits: 1, loads: 1, mismatches: 1 });
    expect(h.lines).toEqual([`[cloud-v2] worker-session-cache mismatch {"workspaceId":"${workspaceId}","reason":"refused"}`]);
    expect(h.lines.join("")).not.toContain(token);
  });

  it("names what a live read disagrees on", () => {
    const live = { ...session, name: "n" } as unknown as CloudV2WorkerSession;
    expect(workerSessionMismatch(session, live, 0)).toBeNull();
    expect(workerSessionMismatch(session, null, 0)).toBe("refused");
    expect(workerSessionMismatch(session, { ...live, accessEpoch: "4", state: "stopping" } as CloudV2WorkerSession, 0)).toBe("fields:accessEpoch,state");
    expect(workerSessionMismatch(session, { ...live, executionTransitionId: "t" } as CloudV2WorkerSession, 0)).toBe("fields:executionTransitionId");
    expect(workerSessionMismatch(session, live, 1)).toBe("updates");
  });

  it("parses hints, flushing on anything it does not recognize", () => {
    expect(workerSessionHint(WORKER_SESSION_CHANNEL, `w:${workspaceId}`)).toEqual({ workspaceId });
    expect(workerSessionHint(WORKER_SESSION_CHANNEL, `o:${organizationId}`)).toEqual({ organizationId });
    expect(workerSessionHint(WORKER_SESSION_CHANNEL, `u:${creator}`)).toEqual({ userId: creator });
    expect(workerSessionHint(CLOUD_ENVIRONMENT_RELOAD_CHANNEL, workspaceId)).toEqual({ workspaceId });
    for (const payload of [undefined, "", "w:", "x:" + workspaceId, `w:${workspaceId}x`, "{}"])
      expect(workerSessionHint(WORKER_SESSION_CHANNEL, payload)).toBe("flush");
    expect(workerSessionHint(CLOUD_ENVIRONMENT_RELOAD_CHANNEL, "w:" + workspaceId)).toBe("flush");
    expect(workerSessionHint("zeros_other", `w:${workspaceId}`)).toBe("flush");
    expect(workerSessionHint(WORKER_SESSION_CHANNEL, `h:${creator}`)).toEqual({ heartbeat: creator });
    expect(workerSessionHint(WORKER_SESSION_CHANNEL, "h:not-a-uuid")).toBe("flush");
    expect(workerSessionHint(CLOUD_ENVIRONMENT_RELOAD_CHANNEL, `h:${creator}`)).toBe("flush");
  });

  it("digests known ids without regard to order, case or repeats", () => {
    expect(knownDigest(["B", "a", "a"])).toBe(knownDigest(["a", "b"]));
    expect(knownDigest([])).not.toBe(knownDigest(["a"]));
  });

  it("an empty invalidation flushes", () => {
    const h = harness();
    h.load("a");
    const flush = vi.spyOn(h.cache, "flush");
    h.cache.invalidate({});
    expect(flush).toHaveBeenCalled();
    expect(h.cache.size).toBe(0);
  });

  it("stores nothing unless the expiry is finite", () => {
    const h = harness({ maxAgeMs: Infinity });
    h.load("a", "k", null);
    expect(h.cache.size).toBe(0);
    expect(h.cache.counters.stale).toBe(1);
    const nan = harness();
    nan.load("a", "k", Number.NaN);
    expect(nan.cache.size).toBe(0);
  });

  it("keeps the scope index exact across replacement, eviction, expiry and drop", () => {
    const h = harness({ maxEntries: 2 });
    h.load("a", "k", 50);
    h.load("a", "k");
    h.load("b");
    h.load("c");
    expect(h.cache.peek("a", "k")).toBeUndefined();
    const index = (h.cache as unknown as { byScope: Map<string, Set<string>> }).byScope;
    expect([...index.get(`w:${workspaceId}`)!].sort()).toEqual(["b", "c"]);
    h.cache.drop("b");
    h.advance(WORKER_SESSION_MAX_AGE_MS);
    expect(h.cache.peek("c", "k")).toBeUndefined();
    expect(index.size).toBe(0);
  });

  it("answers 10,000 non-matching notices against a full cache in well under 100 ms", () => {
    const h = harness();
    for (let i = 0; i < 4096; i += 1) {
      const started = h.cache.begin();
      const id = `${i.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
      h.cache.store(`k${i}`, started, { session, known: "k", remainingMs: null,
        scopes: { workspaceId: id, organizationId: id, userIds: [id] } });
    }
    expect(h.cache.size).toBe(4096);
    const started = performance.now();
    for (let i = 0; i < 10_000; i += 1) h.cache.invalidate({ workspaceId: `ffffffff-0000-4000-8000-${i.toString().padStart(12, "0")}` });
    expect(performance.now() - started).toBeLessThan(100);
    expect(h.cache.size).toBe(4096);
  });

  it("forgets invalidation marks older than any load it could still store, and flushes past the cap", () => {
    const h = harness();
    const moved = (h.cache as unknown as { moved: Map<string, unknown> }).moved;
    for (let i = 0; i < 10; i += 1) h.cache.invalidate({ workspaceId: `${i.toString().padStart(8, "0")}-0000-4000-8000-000000000000` });
    expect(moved.size).toBe(10);
    h.advance(30_001);
    h.cache.invalidate({ workspaceId });
    expect([...moved.keys()]).toEqual([`w:${workspaceId}`]);
    const flush = vi.spyOn(h.cache, "flush");
    for (let i = 0; i <= 100_000; i += 1) h.cache.invalidate({ userId: `00000000-0000-4000-8000-${i.toString().padStart(12, "0")}` });
    expect(flush).toHaveBeenCalledTimes(1);
    expect(moved.size).toBeLessThanOrEqual(100_000);
  });

  it("proves delivery only while this process's heartbeat arrived within two intervals", () => {
    let now = 0;
    const delivery = new WorkerSessionDelivery(15_000, () => now);
    expect(delivery.delivered()).toBe(false);
    expect(delivery.arrived()).toBe(true);
    expect(delivery.delivered()).toBe(true);
    now += 15_000;
    expect(delivery.arrived()).toBe(false);
    now += 30_000;
    expect(delivery.delivered()).toBe(true);
    now += 1;
    expect(delivery.delivered()).toBe(false);
    expect(delivery.arrived()).toBe(true);
    delivery.reset();
    expect(delivery.delivered()).toBe(false);
  });

  it("requires a trigger on every table the cached reads filter or join on", () => {
    expect(WORKER_SESSION_TRIGGER_TABLES).toEqual(Object.keys(WORKER_SESSION_CACHE_INPUTS).filter(table => table !== "cloud_environment_versions"));
  });
});
