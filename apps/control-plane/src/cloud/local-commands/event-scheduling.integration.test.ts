import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "../../db.js";
import { CloudLocalCommandSignals } from "./signals.js";

// Event scheduling (WORKER_EVENT_SCHEDULING) lets local-command maintenance read at rest every 10 minutes while the
// signals' LISTEN session is proven to hear: every request write must notify, and losing proof must reach maintenance.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("local-command maintenance event scheduling with PostgreSQL", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 }); });
  afterAll(() => pool.end());

  it("keeps the request trigger notifying on every insert, update and delete", async () => {
    const { rows } = await pool.query<{ enabled: boolean; row: boolean; insert: boolean; update: boolean; delete: boolean; function: string }>(
      `SELECT t.tgenabled IN ('O','A') AS enabled, (t.tgtype & 1) = 1 AS row, (t.tgtype & 4) <> 0 AS insert,
         (t.tgtype & 16) <> 0 AS update, (t.tgtype & 8) <> 0 AS delete, t.tgfoid::regproc::text AS function
       FROM pg_trigger t WHERE t.tgrelid = 'local_command_requests'::regclass AND t.tgname = 'local_command_request_notify'`);
    expect(rows).toEqual([{ enabled: true, row: true, insert: true, update: true, delete: true, function: "notify_local_command_request" }]);
    expect((await pool.query<{ body: string }>("SELECT prosrc AS body FROM pg_proc WHERE proname = 'notify_local_command_request'")).rows[0]?.body)
      .toContain("pg_notify('zeros_local_commands'");
  });

  it("reports its LISTEN session's connect and loss", async () => {
    const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-local-command-scheduling" });
    const signals = new CloudLocalCommandSignals(listener, { deliveryProof: { pool, intervalMs: 300 } }), changed = vi.fn();
    signals.sessionChanged(changed);
    try {
      void signals.start();
      await vi.waitFor(() => { expect(signals.delivering()).toBe(true); expect(changed).toHaveBeenCalledOnce(); });
      await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'zeros-local-command-scheduling'");
      await vi.waitFor(() => expect(changed.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 3_000 });
      await vi.waitFor(() => { expect(signals.delivering()).toBe(true); expect(changed.mock.calls.length).toBeGreaterThanOrEqual(3); }, { timeout: 5_000 });
    } finally {
      await signals.close(); await listener.end();
    }
  });

  it("reports losing proof when its LISTEN session goes deaf with its socket up, and proof again once replaced", async () => {
    const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-local-command-deaf" });
    const sessions: pg.PoolClient[] = [];
    listener.on("acquire", client => sessions.push(client));
    vi.spyOn(console, "info").mockImplementation(() => {});
    const signals = new CloudLocalCommandSignals(listener, { deliveryProof: { pool, intervalMs: 300 } }), changed = vi.fn();
    signals.sessionChanged(changed);
    try {
      void signals.start();
      await vi.waitFor(() => { expect(signals.delivering()).toBe(true); expect(changed).toHaveBeenCalledOnce(); });
      await sessions.at(-1)!.query("UNLISTEN *");
      // Within the window (three beats): maintenance returns to its minute reads; the session itself is still up.
      await vi.waitFor(() => { expect(signals.delivering()).toBe(false); expect(changed).toHaveBeenCalledTimes(2); }, { timeout: 1_500 });
      await vi.waitFor(() => expect(signals.delivering()).toBe(true), { timeout: 5_000 });
      expect(sessions.length).toBe(2);
    } finally {
      vi.restoreAllMocks(); await signals.close(); await listener.end();
    }
  });
});
