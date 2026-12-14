import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool, withSystemStatement, withSystemTx } from "./db.js";
import { createDatabaseTimingReporter } from "./database-timing.js";
import { countDatabaseWireQuery, countDatabaseWireSession, DATABASE_WIRE_MAX_ORIGINS, observeDatabaseWireActivity,
  takeDatabaseWireCensus } from "./database-wire-census.js";
import { sql } from "./sql-fragment.js";

afterEach(() => { takeDatabaseWireCensus(); vi.restoreAllMocks(); });

function autocommitLoop(client: object, times: number) {
  for (let index = 0; index < times; index++) countDatabaseWireQuery(client, "zeros-workers", "LISTEN private_channel", false);
}

describe("database wire census", () => {
  it("counts a transaction per BEGIN or statement outside a block, the way Postgres counts commits", () => {
    const client = {};
    countDatabaseWireQuery(client, "zeros-workers", "BEGIN; SET LOCAL ROLE zeros_app; SELECT set_config('app.system','on',true)", true);
    countDatabaseWireQuery(client, "zeros-workers", { text: "SELECT $1", values: ["private-value"] }, true);
    countDatabaseWireQuery(client, "zeros-workers", "SAVEPOINT s; ROLLBACK TO SAVEPOINT s", true);
    countDatabaseWireQuery(client, "zeros-workers", "ROLLBACK TO SAVEPOINT s", true);
    countDatabaseWireQuery(client, "zeros-workers", "COMMIT", true);
    countDatabaseWireQuery(client, "zeros-workers", "BEGIN; SELECT 1\n; COMMIT", true);
    countDatabaseWireQuery(client, "zeros-workers", "START TRANSACTION", true);
    countDatabaseWireQuery(client, "zeros-workers", "ROLLBACK", true);
    countDatabaseWireQuery(client, "zeros-workers", "SELECT 1", true);
    countDatabaseWireSession("zeros-workers");
    expect(takeDatabaseWireCensus()).toEqual({ droppedOrigins: 0,
      pools: { "zeros-workers": { sessions: 1, transactions: 4, helper: 4, other: {} } } });
    expect(takeDatabaseWireCensus()).toBeUndefined();
  });

  it("names the calling code of a transaction outside the helpers, never its SQL or values", () => {
    autocommitLoop({}, 3);
    const census = takeDatabaseWireCensus();
    expect(census?.pools["zeros-workers"]).toEqual({ sessions: 0, transactions: 3, helper: 0,
      other: { "database-wire-census.test:autocommitLoop": 3 } });
    expect(JSON.stringify(census)).not.toContain("private");
  });

  it("bounds pool labels and origins, counting what it could not name", () => {
    countDatabaseWireQuery({}, "Private Name", "SELECT 1", true);
    const names = Array.from({ length: DATABASE_WIRE_MAX_ORIGINS + 2 }, (_, index) => `origin${index}`);
    for (const name of names) {
      const run = { [name]: () => countDatabaseWireQuery({}, "zeros-workers", "SELECT 1", false) }[name]!;
      run();
    }
    const census = takeDatabaseWireCensus()!;
    expect(census.pools.other).toEqual({ sessions: 0, transactions: 1, helper: 1, other: {} });
    expect(Object.keys(census.pools["zeros-workers"]!.other)).toHaveLength(DATABASE_WIRE_MAX_ORIGINS);
    expect(census.pools["zeros-workers"]!.transactions).toBe(DATABASE_WIRE_MAX_ORIGINS + 2);
    expect(census.droppedOrigins).toBe(2);
  });

  it("starts the reporter's window on the first count and carries the census on the first timing line", () => {
    vi.useFakeTimers();
    const log = vi.fn(), reporter = createDatabaseTimingReporter({ log, intervalMs: 1000, maxLineBytes: 1_000, wire: takeDatabaseWireCensus });
    const stop = observeDatabaseWireActivity(reporter.arm);
    try {
      autocommitLoop({}, 2);
      for (let index = 0; index < 12; index++) reporter.observe({ version: 1, scope: "transaction-helpers-and-provider-locks",
        method: "GET", route: `/v1/route-${index}/:id`, status: 200, client: "other", droppedSpans: 0,
        spans: [{ kind: "transaction", offsetMs: 0, durationMs: 1, purpose: null, failed: false }] });
      vi.advanceTimersByTime(1000);
      const lines = log.mock.calls.map(call => call[0] as string).filter(line => line.startsWith("[database] timing "));
      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(1_000);
      const reports = lines.map(line => JSON.parse(line.slice("[database] timing ".length)));
      expect(reports[0].wire.pools["zeros-workers"]).toMatchObject({ transactions: 2, other: { "database-wire-census.test:autocommitLoop": 2 } });
      expect(reports.slice(1).every(report => report.wire === undefined)).toBe(true);
      // A window with only wire counts (no helper transaction, no request) still reports.
      log.mockClear();
      autocommitLoop({}, 1);
      vi.advanceTimersByTime(1000);
      expect(log.mock.calls.map(call => JSON.parse((call[0] as string).slice("[database] timing ".length)))).toEqual([
        expect.objectContaining({ series: [], wire: expect.objectContaining({ pools: expect.objectContaining({ "zeros-workers": expect.objectContaining({ transactions: 1 }) }) }) })]);
    } finally { stop(); vi.useRealTimers(); }
  });
});

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
suite("database wire census on a real pool", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = createPool(process.env.TEST_DATABASE_URL!, { workload: "worker", applicationName: "zeros-workers" }); });
  afterAll(async () => pool.end());

  async function healthProbe() { await pool.query("SELECT 1"); }
  async function manualListen() {
    const client = await pool.connect();
    try { await client.query("BEGIN; LISTEN census_probe; COMMIT"); await client.query("UNLISTEN census_probe"); }
    finally { client.release(true); }
  }

  it("counts helper transactions by number and every other transaction by its calling code", async () => {
    takeDatabaseWireCensus();
    await withSystemTx(pool, tx => tx.query("SELECT 1"));
    await withSystemStatement(pool, sql`SELECT 1`);
    await healthProbe();
    await manualListen();
    const census = takeDatabaseWireCensus()!;
    expect(census.pools["zeros-workers"]).toEqual({ sessions: expect.any(Number), transactions: 5, helper: 2, other: {
      "database-wire-census.test:healthProbe": 1, "database-wire-census.test:manualListen": 2 } });
    expect(census.pools["zeros-workers"]!.sessions).toBeGreaterThanOrEqual(1);
  });
});
