import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { executionFixture } from "./execution/test-fixture.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("recovery's LISTEN session under event scheduling (WORKER_EVENT_SCHEDULING)", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 }); });
  afterAll(() => pool.end());

  // Recovery's scan at rest reads this session's healthy(); recovery.test covers the wake and the minute scans it then runs.
  it("trusts the lifecycle session only while it is proven to hear, not while it is deaf with its socket up",
    { timeout: 30_000 }, async () => {
      // A pool of its own, so the deaf session is this test's alone; the shared beat runs at 300 ms via the session cache.
      const listener = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, application_name: `recovery-wakes-${randomUUID().slice(0, 8)}` });
      const sessions: pg.PoolClient[] = [];
      listener.on("acquire", client => sessions.push(client));
      vi.spyOn(console, "info").mockImplementation(() => {});
      const f = await executionFixture(pool, { teamOwnership: true, lifecycle: true, workerEventScheduling: true, listenerPool: listener,
        workerSessionCache: "shadow", workerSessionHeartbeatMs: 300 });
      try {
        const changes = f.cp.lifecycleChanges!;
        await vi.waitFor(() => expect(changes.healthy()).toBe(true), { timeout: 5_000 });
        await sessions.at(-1)!.query("UNLISTEN *");
        await vi.waitFor(() => expect(changes.healthy()).toBe(false), { timeout: 1_500 });
        expect(changes.listening()).toBe(true);
        // Replaced, it is proven again and replays.
        await vi.waitFor(() => expect(changes.healthy()).toBe(true), { timeout: 5_000 });
        expect(sessions.length).toBeGreaterThan(1);
      } finally { vi.restoreAllMocks(); await f.close(); await listener.end(); }
    });
});
