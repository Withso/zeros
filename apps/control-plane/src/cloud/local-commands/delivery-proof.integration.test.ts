import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "../../db.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { CloudLocalCommandSignals, deviceSignal } from "./signals.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("device pushes (CLOUD_V2_DEVICE_EVENTS_PUSH) with a deaf LISTEN session", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, statement_timeout: 4000 });
    await resetMigratedTestDatabase(pool);
  });
  afterAll(() => pool.end());

  it("stops trusting pushes within two beats without ending a stream, wakes every stream, and trusts them again once replaced", async () => {
    const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-device-proof" });
    const sessions: pg.PoolClient[] = [];
    listener.on("acquire", client => sessions.push(client));
    vi.spyOn(console, "info").mockImplementation(() => {});
    const signals = new CloudLocalCommandSignals(listener, { signIn: true, deliveryProof: { pool, intervalMs: 300 } });
    const user = "44444444-4444-4444-8444-444444444444", device = "11111111-1111-4111-8111-111111111111";
    try {
      await signals.start();
      await vi.waitFor(() => expect(signals.delivering()).toBe(true), { timeout: 2_000 });
      // A stream waiting for its device's hint is woken when proof is lost: it rereads, and is not closed.
      const waiting = signals.wait(deviceSignal(user, device), 5_000, new AbortController().signal);
      await sessions.at(-1)!.query("UNLISTEN *");
      await vi.waitFor(() => expect(signals.delivering()).toBe(false), { timeout: 1_500 });
      expect(signals.healthy()).toBe(true);
      await waiting.wait;
      expect(waiting.woken()).toBe(true);
      await vi.waitFor(() => expect(signals.delivering()).toBe(true), { timeout: 5_000 });
      expect(sessions.length).toBe(2);
      // Hints reach streams again on the replacement session.
      const woken = signals.wait(deviceSignal(user, device), 5_000, new AbortController().signal);
      await pool.query("SELECT pg_notify('zeros_local_commands', json_build_object('userId',$1::uuid,'deviceId',$2::uuid)::text)", [user, device]);
      await woken.wait;
      expect(woken.woken()).toBe(true);
    } finally { await signals.close(); await listener.end(); }
  });
});
