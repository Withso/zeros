import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPool, withSystemTx, withUserTx } from "./db.js";

const url = process.env.TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const PREPARED = `SELECT name, generic_plans + custom_plans AS plans FROM pg_prepared_statements WHERE statement = $1`;

database("prepared plans on the server's own connections", () => {
  it("plans a parameterized RLS statement once per connection and reuses it across transactions", async () => {
    const pool = createPool(url!, { workload: "api", maxConnections: 1 });
    const statement = "SELECT count(*)::int AS n FROM organization_members m WHERE m.user_id = $1";
    try {
      for (let index = 0; index < 8; index++)
        await withUserTx(pool, randomUUID(), tx => tx.query(statement, [randomUUID()]));
      const { rows } = await withSystemTx(pool, tx => tx.query(PREPARED, [statement]));
      // One statement on that connection served all eight transactions.
      expect(rows).toEqual([{ name: expect.stringMatching(/^zeros_[0-9a-f]{24}$/), plans: "8" }]);
    } finally {
      await pool.end();
    }
  });

  it("keeps an explicit-column statement working after a migration widens its table", async () => {
    const admin = createPool(url!, { maxConnections: 1 });
    const pool = createPool(url!, { workload: "api", maxConnections: 1 });
    const table = `prepared_widen_${randomUUID().replaceAll("-", "")}`;
    try {
      await admin.query(`CREATE TABLE ${table} (id int PRIMARY KEY, a text); GRANT SELECT ON ${table} TO zeros_app; INSERT INTO ${table} VALUES (1, 'x')`);
      const read = () => withSystemTx(pool, tx => tx.query<{ a: string }>(`SELECT a FROM ${table} WHERE id = $1`, [1]));
      for (let index = 0; index < 6; index++) expect((await read()).rows).toEqual([{ a: "x" }]);
      await admin.query(`ALTER TABLE ${table} ADD COLUMN b text`);
      expect((await read()).rows).toEqual([{ a: "x" }]);
    } finally {
      await admin.query(`DROP TABLE IF EXISTS ${table}`);
      await Promise.all([admin.end(), pool.end()]);
    }
  });

  it("discards a connection whose cached plan a migration invalidated, so the next transaction re-prepares", async () => {
    const admin = createPool(url!, { maxConnections: 1 });
    const pool = createPool(url!, { workload: "api", maxConnections: 1 });
    const table = `prepared_retype_${randomUUID().replaceAll("-", "")}`;
    try {
      await admin.query(`CREATE TABLE ${table} (id int PRIMARY KEY, a text); GRANT SELECT ON ${table} TO zeros_app; INSERT INTO ${table} VALUES (1, 'x')`);
      const read = () => withSystemTx(pool, async tx => ({
        pid: (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid,
        rows: (await tx.query(`SELECT a FROM ${table} WHERE id = $1`, [1])).rows,
      }));
      const before = await read();
      await admin.query(`ALTER TABLE ${table} ALTER COLUMN a TYPE varchar(10)`);
      await expect(read()).rejects.toMatchObject({ code: "0A000" });
      const after = await read();
      expect(after.rows).toEqual([{ a: "x" }]);
      expect(after.pid).not.toBe(before.pid);
    } finally {
      await admin.query(`DROP TABLE IF EXISTS ${table}`);
      await Promise.all([admin.end(), pool.end()]);
    }
  });
});
