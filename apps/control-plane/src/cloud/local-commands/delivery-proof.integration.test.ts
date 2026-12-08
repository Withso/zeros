import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool } from "../../db.js";
import { resetMigratedTestDatabase } from "../../test-database.js";
import { CloudLocalCommandSignals, deviceSignal } from "./signals.js";
import { localCommandsFixture, localDeviceStream } from "./test-fixture.js";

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

  it("ends a stream whose session is revoked while its LISTEN session is deaf, within the proof window", { timeout: 20_000 }, async () => {
    const listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-device-proof-route" });
    const sessions: pg.PoolClient[] = [];
    listener.on("acquire", client => sessions.push(client));
    vi.spyOn(console, "info").mockImplementation(() => {});
    const f = await localCommandsFixture(pool, { push: true, proofMs: 300, listenerPool: listener });
    let stream: Awaited<ReturnType<typeof localDeviceStream>> | undefined;
    try {
      const mac = await f.register(randomUUID());
      await f.signals.start();
      await vi.waitFor(() => expect(f.signals.delivering()).toBe(true), { timeout: 2_000 });
      stream = await localDeviceStream(f, mac);
      await stream.event("ready");
      await sessions.at(-1)!.query("UNLISTEN *");
      // Its zeros_sign_in hint is lost; losing proof wakes the stream to reread, which finds the revocation.
      await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=clock_timestamp() WHERE provider_session_id=$1",
        [f.owner.authentication.sessionId]);
      const started = Date.now();
      expect(await stream.event("revoked")).toEqual({ code: "session_revoked" });
      // The window (three beats) and the spread of stream wakes (at most one beat).
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally { await stream?.close(); await f.signals.close(); await listener.end(); }
  });
});
