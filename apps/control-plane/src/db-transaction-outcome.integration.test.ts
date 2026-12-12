import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RequestDatabaseTiming } from "./database-timing.js";
import { withSystemTx } from "./db.js";
import { observeBackgroundDatabaseTiming } from "./request-timing.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("helper transaction outcomes", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1 }); });
  afterAll(() => pool.end());

  const outcome = async (work: (tx: pg.PoolClient) => Promise<unknown>) => {
    const observed: RequestDatabaseTiming[] = [];
    const stop = observeBackgroundDatabaseTiming(value => { observed.push(value); });
    let returned = false;
    try { await withSystemTx(pool, work); returned = true; } catch { /* The outcome is what is observed. */ } finally { stop(); }
    const spans = observed.flatMap(value => value.spans).filter(span => span.kind === "transaction");
    return { returned, failed: spans.map(span => span.failed) };
  };

  it("reports a COMMIT that Postgres ended as a ROLLBACK as failed, without changing what the caller sees", async () => {
    expect(await outcome(tx => tx.query("SELECT 1"))).toEqual({ returned: true, failed: [false] });
    // A statement error the callback swallows aborts the transaction; its COMMIT then answers ROLLBACK without an error.
    expect(await outcome(tx => tx.query("SELECT 1/0").catch(() => undefined))).toEqual({ returned: true, failed: [true] });
    expect(await outcome(async () => { throw new Error("refused"); })).toEqual({ returned: false, failed: [true] });
  });
});
