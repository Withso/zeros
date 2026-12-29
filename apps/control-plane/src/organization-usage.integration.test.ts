import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withSystemTx, withUserTx } from "./db.js";
import { organizationUsage, recordUsage, type UsageObservation } from "./organization-usage.js";
import { resetMigratedTestDatabase } from "./test-database.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const HOUR = 3_600_000;
const start = Math.floor(Date.now() / HOUR) * HOUR - 3 * HOUR;
const at = (hours: number) => new Date(start + hours * HOUR);

database("organization usage", () => {
  let pool: pg.Pool;
  const org = randomUUID(), other = randomUUID(), person = randomUUID(), a = randomUUID(), b = randomUUID();
  const messages = (amount: number, observedAt = at(0), scope = a, orgId = org) =>
    ({ orgId, kind: "connection_messages" as const, scope, amount, observedAt });
  const storage = (amount: number, observedAt = at(0), scope = a, orgId = org) =>
    ({ orgId, kind: "storage_bytes" as const, scope, amount, observedAt });
  const write = (entry: UsageObservation) => withSystemTx(pool, tx => recordUsage(tx, entry));
  const read = (from = at(0), until = at(2)) =>
    withSystemTx(pool, tx => organizationUsage(tx, org, from, until), { consistentRead: true });
  const count = async () => (await pool.query("SELECT count(*)::int AS n FROM organization_usage")).rows[0].n;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL }); });
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) VALUES($1,'owner@example.test')", [person]);
    await pool.query(`INSERT INTO organizations(id,slug,name,created_by)
      VALUES($1,'first','First',$3),($2,'second','Second',$3)`, [org, other, person]);
  });

  it("keeps the largest total per counter and UTC hour across retries, resets and concurrent reports", async () => {
    expect(await read()).toEqual({ connectionMessages: 0n, storageBytes: 0n });
    await Promise.all([write(messages(11, at(0.25))), write(messages(8, at(0.5))), write(messages(11, at(0.25)))]);
    await write(messages(4, at(0.75), b));
    await write(messages(2, at(1)));
    await write(messages(64, at(2)));
    await write(messages(100, at(1), a, other));
    expect(await count()).toBe(5);
    expect((await read()).connectionMessages).toBe(17n);
    expect((await read(at(1), at(2))).connectionMessages).toBe(2n);
    expect((await read(at(2), at(2))).connectionMessages).toBe(0n);
  });

  it("sums the newest report for each drive independent of the message window, including deletion", async () => {
    await write(storage(100));
    await Promise.all([write(storage(20, at(1.75))), write(storage(50, at(1.25)))]);
    await write(storage(1000, at(0.5)));
    await write(storage(3, at(2), b));
    await write(storage(999, at(2), a, other));
    await write(messages(8));
    expect(await count()).toBe(5);
    expect(await read(at(0), at(1))).toEqual({ storageBytes: 23n, connectionMessages: 8n });
    await write(storage(0, at(2.5)));
    await write(storage(9, at(2.25)));
    await write(storage(0, at(2.5)));
    expect((await read()).storageBytes).toBe(3n);
  });

  it("retains exact sums above the safe input limit", async () => {
    for (const scope of [a, b]) {
      await write(storage(Number.MAX_SAFE_INTEGER, at(0), scope));
      await write(messages(Number.MAX_SAFE_INTEGER, at(0), scope));
    }
    expect(await read()).toEqual({ storageBytes: 18014398509481982n, connectionMessages: 18014398509481982n });
  });

  it("rejects unsafe amounts, invalid dates and partial or reversed message hours", async () => {
    for (const n of [-1, 0.01, NaN, Infinity, 2 ** 53, 2 ** 53 + 1]) await expect(write(messages(n))).rejects.toThrow(RangeError);
    await expect(write(storage(1, new Date(NaN)))).rejects.toThrow(RangeError);
    for (const [from, until] of [[at(0.1), at(1)], [at(0), at(1.5)], [at(1), at(0)], [new Date(NaN), at(0)]] as const)
      await expect(read(from, until)).rejects.toThrow(RangeError);
    expect(await count()).toBe(0);
  });

  it("checks time and amount in the database even on direct function calls", async () => {
    for (const amount of ["-1", "1.5", "9007199254740992", "NaN", "Infinity", null]) {
      await expect(withSystemTx(pool, tx => tx.query(
        "SELECT record_usage($1,'storage_bytes',$2,$3,now())", [org, a, amount]))).rejects.toMatchObject({ code: "22023" });
    }
    for (const entry of [messages(1), storage(1)]) {
      await expect(write({ ...entry, observedAt: new Date(Date.now() + 360_000) })).rejects.toMatchObject({ code: "22023" });
    }
    await expect(withSystemTx(pool, tx => tx.query(
      "SELECT record_usage($1,'unknown',$2,1,now())", [org, a]))).rejects.toMatchObject({ code: "22023" });
    expect(await count()).toBe(0);
  });

  it("allows exactly five minutes of skew and refuses any more without replacing the value", async () => {
    const report = (extra: number) => withSystemTx(pool, tx => tx.query(
      `SELECT record_usage($1,'storage_bytes',$2,7,statement_timestamp()+interval '5 minutes'+$3*interval '1 second')`,
      [org, a, extra]));
    await report(0);
    await expect(report(1)).rejects.toMatchObject({ code: "22023" });
    expect((await read()).storageBytes).toBe(7n);
  });

  it("closes message hours 48 hours after their end in UTC, including the first late report", async () => {
    const report = (hours: number) => withSystemTx(pool, async tx => {
      await tx.query("SET LOCAL TIME ZONE 'Asia/Kathmandu'");
      await tx.query(`SELECT record_usage($1,'connection_messages',$2,7,
        date_trunc('hour',statement_timestamp(),'UTC') - $3 * interval '1 hour')`, [org, a, hours]);
    });
    await report(48);
    await expect(report(49)).rejects.toMatchObject({ code: "22023" });
    expect(await count()).toBe(1);
    expect((await pool.query("SELECT extract(epoch FROM hour_start)::bigint % 3600 AS offset_s FROM organization_usage")).rows[0].offset_s).toBe("0");
  });

  it("requires system context even for empty reads and grants no table writes to the app", async () => {
    await expect(withUserTx(pool, person, tx => organizationUsage(tx, org, at(0), at(1)))).rejects.toMatchObject({ code: "42501" });
    await expect(withUserTx(pool, person, tx => recordUsage(tx, messages(1)))).rejects.toMatchObject({ code: "42501" });
    await write(messages(1));
    expect((await withUserTx(pool, person, tx => tx.query("SELECT * FROM organization_usage"))).rowCount).toBe(0);
    for (const statement of ["INSERT INTO organization_usage SELECT * FROM organization_usage",
      "UPDATE organization_usage SET amount=0", "DELETE FROM organization_usage", "TRUNCATE organization_usage"]) {
      await expect(withSystemTx(pool, tx => tx.query(statement))).rejects.toMatchObject({ code: "42501" });
    }
    await write(storage(3));
    await write(messages(2, at(0), a, other));
    await pool.query("DELETE FROM organizations WHERE id=$1", [org]);
    expect(await count()).toBe(1);
    expect(await read()).toEqual({ storageBytes: 0n, connectionMessages: 0n });
  });
});
