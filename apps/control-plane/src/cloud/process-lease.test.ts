import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Result = { rows: unknown[] } | Error;
// Each transaction runs against a scripted connection: `answer` decides every statement's result.
let answer: (text: string, values: unknown[]) => Result | Promise<Result> = () => ({ rows: [] });
const statements: Array<{ text: string; values: unknown[] }> = [];
vi.mock("../db.js", () => ({
  withSystemTx: async (_pool: unknown, fn: (tx: { query: (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) =>
    fn({ query: async (text: string, values: unknown[] = []) => {
      statements.push({ text, values });
      const result = await answer(text, values);
      if (result instanceof Error) throw result;
      return result;
    } }),
}));
const { DEVICE_PRESENCE_HOLDER, ProcessLease } = await import("./process-lease.js");

const kind = (text: string) => text.startsWith("SET LOCAL") ? "set" : text.includes("INSERT INTO cloud_control_plane_leases") ? "insert"
  : text.includes("renewed AS") ? "renew" : text.includes("FOR UPDATE SKIP LOCKED") && text.includes("cloud_control_plane_leases") ? "sweep"
  : text.includes("liveness_stream_id=ANY") ? "repoint" : text.includes("AS key") ? "reconcile"
  : text.includes("least(expires_at") ? "expire" : "other";
let clock = 0;
const lease = (options: ConstructorParameters<typeof ProcessLease>[2] = {}) => new ProcessLease({} as pg.Pool, [DEVICE_PRESENCE_HOLDER],
  { ttlMs: 45_000, renewMs: 15_000, retryMs: 2_000, now: () => clock, logger: { warn: vi.fn() }, ...options });
const ran = (name: string) => statements.filter(({ text }) => kind(text) === name).length;
const kinds = () => statements.map(({ text }) => kind(text)).filter(name => name !== "set");
const of = (name: string) => statements.filter(({ text }) => kind(text) === name);
const renewed = { rows: [{ renewed: true, dead: false }] };
const confirmed = (l: InstanceType<typeof ProcessLease>, key: string) => { const hold = l.hold(key); hold.confirm(); return hold; };

beforeEach(() => { vi.useFakeTimers(); clock = 0; statements.length = 0; answer = () => renewed; });
afterEach(() => { vi.useRealTimers(); });

describe("renewal", () => {
  it("keeps its id through failures below the TTL, retrying within seconds rather than at the next tick", async () => {
    const l = lease(), id = await l.acquire(); confirmed(l, "a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? new Error("busy") : { rows: [] };
    clock += 15_000; await vi.advanceTimersByTimeAsync(15_000);
    expect(ran("renew")).toBe(1);
    expect(l.current).toBe(id);
    clock += 2_000; await vi.advanceTimersByTimeAsync(2_000);
    expect(ran("renew")).toBe(2);
    answer = () => renewed;
    clock += 2_000; await vi.advanceTimersByTimeAsync(2_000);
    expect(ran("renew")).toBe(3);
    expect(l.current).toBe(id);
    l.close();
  });

  it("gives up the id once failures pass the TTL, then starts a new lease, moves its holds and reconciles at once", async () => {
    const l = lease(), id = await l.acquire(); confirmed(l, "a"); confirmed(l, "b");
    await vi.advanceTimersByTimeAsync(0);
    answer = () => new Error("down");
    clock += 46_000; await l.tick();
    expect(l.current).toBeNull();
    statements.length = 0;
    answer = () => ({ rows: [] });
    await l.tick();
    expect(l.current).not.toBeNull();
    expect(l.current).not.toBe(id);
    expect(kinds()).toEqual(["insert", "repoint", "reconcile", "repoint"]);
    l.close();
  });

  it("replaces a lease the database no longer renews, moves its holds in the same transaction and reconciles at once", async () => {
    const l = lease(), id = await l.acquire(); confirmed(l, "a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? { rows: [{ renewed: false, dead: false }] } : { rows: [] };
    await l.tick();
    expect(l.current).not.toBe(id);
    expect(kinds()).toEqual(["renew", "insert", "repoint", "reconcile", "repoint"]);
    l.close();
  });

  it("moves only confirmed holds to a new lease, and never clears a pending one", async () => {
    const l = lease(); await l.acquire(); confirmed(l, "a"); l.hold("b");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? { rows: [{ renewed: false, dead: false }] } : { rows: [] };
    await l.tick();
    for (const { values } of of("repoint")) expect(values[1]).toEqual(["a"]);
    expect([...(of("reconcile")[0]!.values[1] as string[])].sort()).toEqual(["a", "b"]);
    l.close();
  });

  it("renews again at once when a tick outlasted the interval, but never loops on a failing renewal", async () => {
    const l = lease({ reconcileEvery: 1 }); await l.acquire(); confirmed(l, "a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => { if (kind(text) === "reconcile") clock += 16_000; return kind(text) === "renew" ? renewed : { rows: [] }; };
    await l.tick();
    answer = text => kind(text) === "renew" ? renewed : { rows: [] };
    await vi.advanceTimersByTimeAsync(0);
    expect(ran("renew")).toBe(2);
    statements.length = 0;
    answer = text => kind(text) === "renew" ? new Error("down") : { rows: [] };
    clock += 16_000; await l.tick(); await vi.advanceTimersByTimeAsync(0);
    expect(ran("renew")).toBe(1);
    l.close();
  });

  it("rejects acquire when no lease can be written", async () => {
    answer = () => new Error("down");
    await expect(lease().acquire()).rejects.toThrow("process lease unavailable");
  });
});

describe("sweep and reconciliation", () => {
  it("sweeps only when the renewal reports a dead lease, and a failed sweep never touches the renewal", async () => {
    const l = lease(), id = await l.acquire(); confirmed(l, "a");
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

  it("caps every sweep and reconciliation statement, never the renewal", async () => {
    const l = lease({ reconcileEvery: 1, maintenanceTimeoutMs: 1_500 }); await l.acquire(); confirmed(l, "a");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    answer = text => kind(text) === "renew" ? { rows: [{ renewed: true, dead: true }] } : kind(text) === "sweep" ? { rows: [{ process_id: "dead" }] } : { rows: [] };
    await l.tick();
    const caps = statements.filter(({ text }) => text === "SET LOCAL statement_timeout='1500ms'").length;
    expect(caps).toBe(2);
    expect(statements[0]!.text).toContain("renewed AS");
    l.close();
  });

  it("reconciles once every few renewals, and again at once after a failure or an orphan", async () => {
    const l = lease({ reconcileEvery: 4 }); await l.acquire(); confirmed(l, "a");
    // acquire() replaced (a reconciliation outside the count) and hold() was renewal 1.
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    await l.tick(); await l.tick();
    expect(ran("reconcile")).toBe(0);
    answer = text => kind(text) === "reconcile" ? new Error("busy") : renewed;
    await l.tick();
    expect(ran("reconcile")).toBe(1);
    answer = text => kind(text) === "reconcile" ? { rows: [] } : renewed;
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    l.orphan(); await l.tick();
    expect(ran("reconcile")).toBe(3);
    l.close();
  });

  it("puts every confirmed hold back under the current lease on each pass, whatever moved it away", async () => {
    const l = lease({ reconcileEvery: 1 }); const id = await l.acquire(); confirmed(l, "a"); l.hold("b");
    await vi.advanceTimersByTimeAsync(0); statements.length = 0;
    await l.tick();
    expect(kinds()).toEqual(["renew", "reconcile", "repoint"]);
    expect(of("repoint")[0]!.values).toEqual([id, ["a"]]);
    l.close();
  });

  it("queues another pass when one clears a full batch", async () => {
    const l = lease({ reconcileEvery: 100, sweepBatch: 2 }); await l.acquire(); confirmed(l, "a");
    await vi.advanceTimersByTimeAsync(0);
    l.orphan(); statements.length = 0;
    answer = text => kind(text) === "reconcile" ? { rows: [{ key: "x" }, { key: "y" }] } : renewed;
    await l.tick();
    expect(ran("reconcile")).toBe(1);
    answer = text => kind(text) === "reconcile" ? { rows: [{ key: "z" }] } : renewed;
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    await l.tick();
    expect(ran("reconcile")).toBe(2);
    l.close();
  });

  it("moves back a key confirmed again while its row was being reconciled away, and a pending one once it is confirmed", async () => {
    const l = lease({ reconcileEvery: 100 }); const id = await l.acquire();
    confirmed(l, "a").release(); confirmed(l, "keep");
    await vi.advanceTimersByTimeAsync(0); l.orphan(); statements.length = 0;
    answer = text => {
      if (kind(text) === "reconcile") { confirmed(l, "a"); return { rows: [{ key: "a" }] }; }
      return renewed;
    };
    await l.tick();
    expect(kinds()).toEqual(["renew", "reconcile", "repoint", "repoint"]);
    expect(of("repoint")[1]!.values).toEqual([id, ["a"]]);

    let pending: ReturnType<typeof l.hold> | undefined;
    l.orphan(); statements.length = 0;
    answer = text => {
      if (kind(text) === "reconcile") { pending = l.hold("b"); return { rows: [{ key: "b" }] }; }
      return renewed;
    };
    await l.tick();
    expect(kinds()).toEqual(["renew", "reconcile", "repoint"]);
    expect(of("repoint")[0]!.values[1]).not.toContain("b");
    pending!.confirm(); statements.length = 0;
    answer = text => kind(text) === "reconcile" ? { rows: [] } : renewed;
    await l.tick();
    expect(of("repoint")[0]!.values[1]).toContain("b");
    l.close();
  });
});

describe("shutdown", () => {
  it("expires the lease a tick in flight wrote, after which hold and tick are inert", async () => {
    const l = lease();
    let insert!: () => void;
    answer = text => kind(text) === "insert" ? new Promise<Result>(resolve => { insert = () => resolve({ rows: [] }); }) : { rows: [] };
    const first = l.hold("a");
    await vi.advanceTimersByTimeAsync(0);
    const expired = l.expire();
    let done = false; void expired.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    insert(); await expired;
    const id = of("insert")[0]!.values[0];
    expect(of("expire").map(({ values }) => values[0])).toEqual([id]);
    expect(l.current).toBeNull();
    statements.length = 0;
    first.confirm(); l.hold("b").confirm(); l.orphan();
    await l.tick(); clock += 60_000; await vi.advanceTimersByTimeAsync(60_000);
    expect(statements).toEqual([]);
    await expect(l.acquire()).rejects.toThrow("process lease unavailable");
  });
});

describe("deploy drain", () => {
  it("keeps renewing with nothing held and reconciles nothing until it expires", async () => {
    const l = lease({ reconcileEvery: 1 }); await l.acquire();
    const hold = confirmed(l, "a"); await vi.advanceTimersByTimeAsync(0);
    l.drain();
    // The stream ends for the drain: its hold goes, its row stays for the Mac's reopen elsewhere.
    hold.release(); statements.length = 0;
    clock += 45_000; await vi.advanceTimersByTimeAsync(45_000);
    expect(kinds()).toEqual(["renew", "renew", "renew"]);
    // Even a reconciliation asked for waits: the drained streams' rows are left for their Macs' reopens.
    l.orphan(); statements.length = 0;
    clock += 30_000; await vi.advanceTimersByTimeAsync(30_000);
    expect(kinds()).toEqual(["renew", "renew"]);
    await l.expire();
    expect(ran("expire")).toBe(1);
    statements.length = 0;
    clock += 60_000; await vi.advanceTimersByTimeAsync(60_000);
    expect(statements).toEqual([]);
  });
});

describe("idle", () => {
  it("stops renewing once nothing is held, and renews at once when something is held again", async () => {
    const l = lease(); await l.acquire();
    const hold = confirmed(l, "a"); await vi.advanceTimersByTimeAsync(0);
    hold.release(); await l.tick(); statements.length = 0;
    clock += 60_000; await vi.advanceTimersByTimeAsync(60_000);
    expect(ran("renew")).toBe(0);
    l.hold("b"); await vi.advanceTimersByTimeAsync(0);
    expect(ran("renew")).toBe(1);
    l.close();
  });
});
