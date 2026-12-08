import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Each transaction runs against a scripted connection: `answer` decides every statement's result.
let answer: (text: string, values: unknown[]) => { rows: unknown[] } | Error = () => ({ rows: [] });
const statements: string[] = [];
vi.mock("../db.js", () => ({
  withSystemTx: async (_pool: unknown, fn: (tx: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
    fn({ query: async (text: string, values: unknown[] = []) => {
      statements.push(text);
      const result = answer(text, values);
      if (result instanceof Error) throw result;
      return result;
    } }),
}));
const { DEVICE_PRESENCE_HOLDER, ProcessLease } = await import("./process-lease.js");

const kind = (text: string) => text.includes("INSERT INTO cloud_control_plane_leases") ? "insert"
  : text.includes("renewed AS") ? "renew" : text.includes("FOR UPDATE SKIP LOCKED") && text.includes("cloud_control_plane_leases") ? "sweep"
  : text.includes("liveness_stream_id=ANY") ? "repoint" : text.includes("AS key") ? "reconcile" : "other";
let clock = 0;
const lease = (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => new ProcessLease({} as pg.Pool, [DEVICE_PRESENCE_HOLDER],
  { ttlMs: 45_000, renewMs: 15_000, retryMs: 2_000, now: () => clock, logger: { warn: vi.fn() }, ...options });
const ran = (name: string) => statements.filter(text => kind(text) === name).length;

beforeEach(() => { vi.useFakeTimers(); clock = 0; statements.length = 0; answer = () => ({ rows: [{ renewed: true, dead: false }] }); });
afterEach(() => { vi.useRealTimers(); });

describe("renewal", () => {
  it("keeps its id through failures below the TTL, retrying within seconds rather than at the next tick", async () => {
    const l = lease(), id = await l.acquire(); l.hold("a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? new Error("busy") : { rows: [] };
    clock += 15_000; await vi.advanceTimersByTimeAsync(15_000);
    expect(ran("renew")).toBe(1);
    expect(l.current).toBe(id);
    clock += 2_000; await vi.advanceTimersByTimeAsync(2_000);
    expect(ran("renew")).toBe(2);
    answer = () => ({ rows: [{ renewed: true, dead: false }] });
    clock += 2_000; await vi.advanceTimersByTimeAsync(2_000);
    expect(ran("renew")).toBe(3);
    expect(l.current).toBe(id);
    l.close();
  });

  it("gives up the id once failures pass the TTL, then starts a new lease and moves its holds to it", async () => {
    const l = lease(), id = await l.acquire(); l.hold("a"); l.hold("b");
    await vi.advanceTimersByTimeAsync(0);
    answer = () => new Error("down");
    clock += 46_000; await l.tick();
    expect(l.current).toBeNull();
    statements.length = 0;
    answer = () => ({ rows: [] });
    await l.tick();
    expect(l.current).not.toBeNull();
    expect(l.current).not.toBe(id);
    expect(statements.map(kind)).toEqual(["insert", "repoint"]);
    l.close();
  });

  it("replaces a lease the database no longer renews and moves its holds in the same transaction", async () => {
    const l = lease(), id = await l.acquire(); l.hold("a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? { rows: [{ renewed: false, dead: false }] } : { rows: [] };
    await l.tick();
    expect(l.current).not.toBe(id);
    expect(statements.map(kind)).toEqual(["renew", "insert", "repoint"]);
    l.close();
  });

  it("rejects acquire when no lease can be written", async () => {
    answer = () => new Error("down");
    await expect(lease().acquire()).rejects.toThrow("process lease unavailable");
  });
});

describe("sweep and reconciliation", () => {
  it("sweeps only when the renewal reports a dead lease, and a failed sweep never touches the renewal", async () => {
    const l = lease(), id = await l.acquire(); l.hold("a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    await l.tick();
    expect(ran("sweep")).toBe(0);
    answer = text => kind(text) === "renew" ? { rows: [{ renewed: true, dead: true }] } : kind(text) === "sweep" ? new Error("lock timeout") : { rows: [] };
    clock += 15_000; await l.tick();
    expect(ran("sweep")).toBe(1);
    expect(l.current).toBe(id);
    expect(await l.acquire()).toBe(id);
    l.close();
  });

  it("reconciles once every few renewals, and again at once after a failure or an orphan", async () => {
    const l = lease({ reconcileEvery: 4 }); await l.acquire(); l.hold("a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0; // acquire() and hold() were runs 1 and 2.
    await l.tick();
    expect(ran("reconcile")).toBe(0);
    answer = text => kind(text) === "reconcile" ? new Error("busy") : { rows: [{ renewed: true, dead: false }] };
    await l.tick();
    expect(ran("reconcile")).toBe(1);
    answer = text => kind(text) === "reconcile" ? { rows: [] } : { rows: [{ renewed: true, dead: false }] };
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    l.orphan(); await l.tick();
    expect(ran("reconcile")).toBe(3);
    l.close();
  });

  it("moves back a key that was held again while its row was being reconciled away", async () => {
    const l = lease({ reconcileEvery: 1 }); await l.acquire();
    const release = l.hold("a"); await vi.advanceTimersByTimeAsync(0); release();
    statements.length = 0;
    answer = text => {
      if (kind(text) === "reconcile") { l.hold("a"); return { rows: [{ key: "a" }] }; }
      return { rows: [{ renewed: true, dead: false }] };
    };
    await l.tick();
    expect(statements.map(kind)).toEqual(["renew", "reconcile", "repoint"]);
    l.close();
  });
});

describe("idle", () => {
  it("stops renewing once nothing is held, and renews at once when something is held again", async () => {
    const l = lease(); await l.acquire();
    const release = l.hold("a"); await vi.advanceTimersByTimeAsync(0);
    release(); await l.tick(); statements.length = 0;
    clock += 60_000; await vi.advanceTimersByTimeAsync(60_000);
    expect(ran("renew")).toBe(0);
    l.hold("b"); await vi.advanceTimersByTimeAsync(0);
    expect(ran("renew")).toBe(1);
    l.close();
  });
});
