import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx } from "./db.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { SECURITY_EVENT_DELAY_SQL } from "./security-events.js";

/** The publisher's previous delay query, a scan of every event, kept here as the reference. */
const SCAN = "SELECT extract(epoch FROM (min(CASE WHEN delivery_sequence IS NULL THEN now() ELSE expires_at END)-now()))*1000 AS delay_ms FROM security_events";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("security event publisher delay", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2, statement_timeout: 10_000 }); });
  afterAll(() => pool.end());
  beforeEach(() => resetMigratedTestDatabase(pool));

  const both = () => withSystemTx(pool, async tx => {
    const read = async (sql: string) => (await tx.query<{ delay_ms: string | null }>(sql)).rows[0]?.delay_ms ?? null;
    return { indexed: await read(SECURITY_EVENT_DELAY_SQL), scan: await read(SCAN) };
  });
  const insert = (sessionId: string, expiresIn: string, delivered: number | null) => withSystemTx(pool, tx => tx.query(
    `INSERT INTO security_events(kind, provider_session_id, expires_at, delivery_sequence) VALUES ('session.revoked', $1, now() + $2::interval, $3)`,
    [sessionId, expiresIn, delivered]));

  it("answers exactly as the scan did with no events, only delivered events, and a pending one", async () => {
    expect(await both()).toEqual({ indexed: null, scan: null });
    await insert("delivered-late", "20 days", 1);
    await insert("delivered-soon", "2 days", 2);
    const delivered = await both();
    expect(delivered.indexed).not.toBeNull();
    expect(Number(delivered.indexed)).toBeCloseTo(Number(delivered.scan), 3);
    expect(Number(delivered.indexed)).toBeGreaterThan(24 * 3600 * 1000);
    await insert("pending", "30 days", null);
    // Numerically equal (the publisher reads it with Number); the two queries format zero differently.
    const pending = await both();
    expect([Number(pending.indexed), Number(pending.scan)]).toEqual([0, 0]);
  });
});
