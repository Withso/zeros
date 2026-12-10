import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPool, withSystemTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { PUBLISHER_READER_GRACE_MS, SecurityEventPublisher } from "./security-events.js";
import { startWorkerNotifications } from "./worker-notifications.js";
import { WorkerWakeSource } from "./worker-scheduler.js";

/** Every write that makes the security publisher's or WorkOS queue's work due, or due sooner, notifies their channel:
 * event scheduling relies on these triggers to let the deadline read wait the safety interval. */
const WAKE_TRIGGERS: Record<string, { table: string; channel: string }> = {
  security_publication_available: { table: "security_events", channel: "zeros_security_publication_work" },
  account_command_deadline_changed: { table: "workos_command_outbox", channel: "zeros_account_maintenance_work" },
  account_organization_provisioned: { table: "workos_organization_links", channel: "zeros_account_maintenance_work" },
  account_security_mail_deadline_changed: { table: "security_notification_outbox", channel: "zeros_account_maintenance_work" },
  account_deletion_deadline_changed: { table: "deletion_requests", channel: "zeros_account_maintenance_work" },
};

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("event scheduling with PostgreSQL", () => {
  let pool: pg.Pool, listener: pg.Pool;
  const stops: (() => Promise<void>)[] = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4, statement_timeout: 10_000 }); });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    listener = createPool(process.env.TEST_DATABASE_URL!, { maxConnections: 1, keepAlive: true, applicationName: "zeros-event-scheduling" });
  });
  afterEach(async () => { for (const stop of stops.splice(0).reverse()) await stop(); await listener.end(); vi.restoreAllMocks(); });
  afterAll(() => pool.end());

  /** The publisher with a 300 ms base fallback (as WORKER_POLL_INTERVALS_MS allows) and the given safety interval;
   * `proofMs`: LISTEN health is also proven by a deliveryProof beat at that interval. */
  async function start(safetyMs: number, proofMs?: number) {
    const wakes = Object.assign(new WorkerWakeSource(), { safetyMs });
    const reads = vi.fn();
    const counted = new Proxy(pool, { get(target, key, receiver) {
      if (key === "connect") return async () => { const client = await target.connect(); reads(); return client; };
      return Reflect.get(target, key, receiver);
    } });
    const publisher = new SecurityEventPublisher(counted, { error: vi.fn() }, { intervalMs: 300, wakes });
    stops.push(startWorkerNotifications(listener, { security: () => publisher.notify() }, { warn: vi.fn() }, wakes,
      proofMs ? { pool, intervalMs: proofMs } : undefined));
    stops.push(publisher.start());
    await vi.waitFor(() => expect(wakes.healthy()).toBe(true));
    // The ready wake waits out the reader grace like any other, then publishes or reads once: let it settle.
    await new Promise(resolve => setTimeout(resolve, PUBLISHER_READER_GRACE_MS + 500));
    return { wakes, reads };
  }
  const delivered = async () => (await withSystemTx(pool, tx => tx.query<{ delivered: boolean }>(
    "SELECT delivery_sequence IS NOT NULL AS delivered FROM security_events ORDER BY sequence DESC LIMIT 1"))).rows[0]?.delivered;
  const insert = () => withSystemTx(pool, tx => tx.query(
    "INSERT INTO security_events(kind, provider_session_id, expires_at) VALUES ('session.revoked', 'event-scheduling', now() + interval '1 day')"));

  it("keeps every wake trigger present, enabled and row-level on its channel", async () => {
    const { rows } = await pool.query<{ name: string; table: string; enabled: boolean; row: boolean; channel: string }>(
      `SELECT t.tgname AS name, c.relname AS table, t.tgenabled IN ('O','A') AS enabled, (t.tgtype & 1) = 1 AS row,
         (array_remove(string_to_array(encode(t.tgargs, 'escape'), chr(92) || '000'), ''))[1] AS channel
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = ANY($1) AND NOT t.tgisinternal`, [Object.keys(WAKE_TRIGGERS)]);
    expect(Object.fromEntries(rows.map(row => [row.name, { table: row.table, channel: row.channel, live: row.enabled && row.row }])))
      .toEqual(Object.fromEntries(Object.entries(WAKE_TRIGGERS).map(([name, value]) => [name, { ...value, live: true }])));
  });

  it("stays idle between hints while LISTEN is up, and publishes a committed event once no reader has within its grace", async () => {
    const { reads } = await start(60_000);
    reads.mockClear();
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(reads).not.toHaveBeenCalled();
    await insert();
    await vi.waitFor(async () => expect(await delivered()).toBe(true), { timeout: 2_000 });
  });

  it("with deliveryProof, polls again within the proof window of LISTEN going deaf with its socket up, and publishes", async () => {
    const sessions: pg.PoolClient[] = [];
    listener.on("acquire", client => sessions.push(client));
    const { wakes, reads } = await start(60_000, 300);
    reads.mockClear();
    await new Promise(resolve => setTimeout(resolve, 1_000));
    // Beats go through the query pool, so only the publisher's reads are idle here.
    const idle = reads.mock.calls.length;
    await sessions.at(-1)!.query("UNLISTEN *");
    await vi.waitFor(() => expect(wakes.healthy()).toBe(false), { timeout: 1_500 });
    await insert();
    await vi.waitFor(async () => expect(await delivered()).toBe(true), { timeout: 3_000 });
    expect(reads.mock.calls.length).toBeGreaterThan(idle);
    await vi.waitFor(() => expect(wakes.healthy()).toBe(true), { timeout: 5_000 });
  });

  it("publishes an event committed while LISTEN is down", async () => {
    const { wakes, reads } = await start(60_000);
    // Drop the LISTEN session; the event committed while it is down sends no hint this process hears.
    await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'zeros-event-scheduling'");
    await vi.waitFor(() => expect(wakes.healthy()).toBe(false), { timeout: 2_000 });
    reads.mockClear();
    await insert();
    await vi.waitFor(async () => expect(await delivered()).toBe(true), { timeout: 3_000 });
    expect(reads).toHaveBeenCalled();
  });
});
