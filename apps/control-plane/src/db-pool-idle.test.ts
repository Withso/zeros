import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPool } from "./db.js";

/** A pg client that connects without a server, so pg-pool's own idle, lifetime and LIFO logic runs under a fake clock. */
function fakeClients() {
  const opened: FakeClient[] = [];
  class FakeClient extends EventEmitter {
    ended = false;
    // pg-pool keeps a released client only while the driver reports it usable.
    _queryable = true;
    _ending = false;
    constructor() { super(); opened.push(this); }
    connect(callback: (error?: Error) => void) { process.nextTick(callback); }
    isConnected() { return !this.ended; }
    end(callback?: () => void) { this.ended = true; this._queryable = false; this._ending = true; this.emit("end"); callback?.(); return Promise.resolve(); }
  }
  return { opened, FakeClient };
}

type Workload = "api" | "worker";
function pool(workload: Workload) {
  const clients = fakeClients();
  const created = createPool("postgres://runtime@database.test/zeros", { workload });
  (created as unknown as { Client: unknown }).Client = clients.FakeClient;
  return { pool: created, ...clients };
}

describe("pool connections across scheduler ticks", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each<Workload>(["worker", "api"])("a 60 s tick cadence on the %s pool opens one connection in ten minutes", async workload => {
    const { pool: subject, opened } = pool(workload);
    for (let tick = 0; tick < 10; tick++) {
      const client = await subject.connect();
      client.release();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(opened).toHaveLength(1);
    await subject.end();
  });

  it("hands the most recently released connection out first, so a burst's extra connection closes one idle timeout after the burst", async () => {
    const { pool: subject, opened } = pool("worker");
    const [first, second] = await Promise.all([subject.connect(), subject.connect()]);
    first.release();
    second.release();
    expect(opened).toHaveLength(2);

    for (let tick = 0; tick < 3; tick++) {
      await vi.advanceTimersByTimeAsync(60_000);
      const client = await subject.connect();
      expect(client).toBe(second);
      client.release();
    }
    expect(opened.map(client => client.ended)).toEqual([true, false]);
    expect(subject.totalCount).toBe(1);
    await subject.end();
  });

  it("still rotates the hot connection at its ten-minute lifetime", async () => {
    const { pool: subject, opened } = pool("worker");
    for (let tick = 0; tick < 21; tick++) {
      const client = await subject.connect();
      client.release();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(opened).toHaveLength(3);
    await subject.end();
  });

  it("leaves the LISTEN and lock pools' idle handling as it was", () => {
    for (const workload of ["listener", "advisory-lock", "retirement-lock"] as const) {
      const options = (createPool("postgres://runtime@database.test/zeros", { workload }) as unknown as { options: { idleTimeoutMillis?: number } }).options;
      expect(options.idleTimeoutMillis, workload).toBe(10_000);
    }
  });
});
