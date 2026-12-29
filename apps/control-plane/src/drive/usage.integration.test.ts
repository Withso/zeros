import { createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, it, expect } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withSystemTx } from "../db.js";
import { organizationUsage } from "../organization-usage.js";
import { usageRoutes } from "./usage.js";

describe.skipIf(!process.env.TEST_DATABASE_URL)("signed Drive usage", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const org = randomUUID(),
    other = randomUUID(),
    key = randomBytes(32);
  const app = usageRoutes(pool, { key, origin: "https://example.invalid" });
  const send = async (rows: object[], observed = Date.now(), sign = true) => {
    const body = JSON.stringify({ org, observed, drives: rows });
    const { signedUsage } = await import(new URL("../../../drive-rooms/src/usage.ts", import.meta.url).href);
    const secret = createHmac("sha256", key).update("drive-usage-key-v1").digest("base64url");
    const proof = sign ? await signedUsage(secret, body) : "invalid";
    return app.request("/drive/usage", { method: "POST", headers: { "X-Drive-Proof": proof }, body });
  };
  const size = () => withSystemTx(pool, (tx) => organizationUsage(tx, org, new Date(0), new Date(0)));
  afterAll(() => pool.end());
  const drives = Array.from({ length: 50 }, () => randomUUID());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) VALUES($1,'owner@example.test')", [org]);
    await pool.query(
      "INSERT INTO organizations(id,name,slug,created_by) VALUES($1,'one','one',$1),($2,'two','two',$1)",
      [org, other],
    );
    await pool.query(
      `WITH added AS (INSERT INTO cloud_projects(id,org_id,name,level)
      SELECT id,$1,id::text,'organization' FROM unnest($2::uuid[]) id RETURNING id)
      INSERT INTO drives(id,org_id,kind,project_id) SELECT id,$1,'project',id FROM added`,
      [org, drives],
    );
  });
  it("records one sample per Drive, ignores stale deliveries and reports zero on deletion", async () => {
    const now = Date.now();
    const rows = drives.map((drive) => ({ drive, used: 20 }));
    expect((await send(rows, now)).status).toBe(204);
    expect((await size()).storageBytes).toBe(1000n);
    await pool.query("DELETE FROM cloud_projects WHERE id=$1", [drives[0]]);
    expect((await send(rows, now + 100)).status).toBe(204);
    expect(
      (
        await send(
          rows.map((row) => ({ ...row, used: 300 })),
          now - 1,
        )
      ).status,
    ).toBe(204);
    expect((await size()).storageBytes).toBe(980n);
  });
  it("rejects forged, duplicate, old and cross-organization reports without a partial charge", async () => {
    const row = { drive: drives[0], used: 5 };
    expect((await send([row], Date.now(), false)).status).toBe(403);
    expect((await send([row, row])).status).toBe(400);
    expect((await send([row], Date.now() - 600000)).status).toBe(400);
    await pool.query("UPDATE drives SET org_id=$1 WHERE id=$2", [other, drives[1]]);
    expect((await send([row, { drive: drives[1], used: 20 }])).status).toBe(403);
    expect((await size()).storageBytes).toBe(0n);
  });
});
