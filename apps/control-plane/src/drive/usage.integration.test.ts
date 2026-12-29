import { createHmac, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, it, expect } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withSystemTx } from "../db.js";
import { organizationUsage } from "../organization-usage.js";
import { DriveRemovals } from "./removals.js";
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
  it("rejects invalid reports and keeps only valid Drives in a mixed report", async () => {
    const row = { drive: drives[0], used: 5 };
    expect((await send([row], Date.now(), false)).status).toBe(403);
    expect((await send([row, row])).status).toBe(400);
    expect((await send([row], Date.now() - 600000)).status).toBe(400);
    await pool.query("UPDATE drives SET org_id=$1 WHERE id=$2", [other, drives[1]]);
    const unknown = randomUUID();
    const response = await send([row, { drive: drives[1], used: 20 }, { drive: unknown, used: 30 }]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ unknown: [drives[1], unknown] });
    expect((await size()).storageBytes).toBe(5n);
  });
  it("ends reporting for a deleted organization", async () => {
    await pool.query("UPDATE organizations SET deleted_at=now() WHERE id=$1", [org]);
    expect((await send([{ drive: drives[0], used: 10 }])).status).toBe(410);
  });
  it("releases and recharges an offline Drive through the outbox without another save", async () => {
    const harness = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
    const h = await harness.start();
    const config = { key: Buffer.from(harness.key.secretKey), origin: (await h.url()).replace(/\/$/, "") };
    let sends = 0;
    const job = new DriveRemovals(pool, config, async (url, opts) => {
      if (++sends === 1) throw Error("lost delivery");
      return fetch(url, opts);
    });
    const drive = drives[0]!;
    try {
      const { revision } = (await pool.query("SELECT nextval('drive_revision')::int revision")).rows[0];
      const options = { org, limit: 1000, revision };
      const c = await harness.connect(h, drive, "mac", options);
      c.send("save", { entries: [harness.entry("one", "x".repeat(1000))] });
      await c.next("answers");
      c.close();
      await h.inspect(drive).trigger(Date.now() + 70000);
      const account = h.organization(org);
      expect((await account.trigger(Date.now()))[0].drives[0].used).toBe(1000);
      await pool.query("DELETE FROM cloud_projects WHERE id=$1", [drive]);
      job.notify();
      const waiting = async () =>
        (await pool.query("SELECT 1 FROM drive_space_events WHERE drive_id=$1", [drive])).rowCount;
      await expect.poll(waiting, { timeout: 5000 }).toBe(0);
      expect(sends).toBe(2);
      expect((await h.upgrade(drive, harness.ticket(drive, "mac", options))).status).toBe(403);
      expect((await account.trigger(Date.now() + 310000)).at(-1).drives[0].used).toBe(0);
      const second = await harness.connect(h, drives[1], "mac", options);
      second.send("save", { entries: [harness.entry("other", "z".repeat(1000))] });
      const newHead = (await second.next("answers")).answers[0].newest;
      expect(newHead.bytes).toBe(1000);
      await pool.query("INSERT INTO cloud_projects(id,org_id,name,level) VALUES($1,$2,'restored','organization')", [
        drive,
        org,
      ]);
      await pool.query("UPDATE drives SET project_id=id,deleted_at=NULL,purge_after=NULL WHERE id=$1", [drive]);
      job.notify();
      // Restore waits for capacity without polling a full organization every second.
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT 1 FROM drive_space_events WHERE drive_id=$1 AND due_at>now()+interval '20 seconds'",
                [drive],
              )
            ).rowCount,
          { timeout: 4000 },
        )
        .toBe(1);
      expect(
        (await h.upgrade(drive, harness.ticket(drive, "mac", { ...options, revision: revision + 5 }))).status,
      ).toBe(403);
      second.send("save", {
        entries: [{ operation: "delete", fileId: newHead.file_id, base: newHead.id, saveId: randomUUID() }],
      });
      await second.next("answers");
      await pool.query("UPDATE drive_space_events SET due_at=now() WHERE drive_id=$1", [drive]);
      job.notify();
      await expect.poll(waiting, { timeout: 5000 }).toBe(0);
      expect((await account.trigger(Date.now() + 620000)).at(-1).drives).toContainEqual({ drive, used: 1000 });
      second.send("save", { entries: [harness.entry("over", "1")] });
      expect((await second.next("answers")).answers[0].code).toBe("full");
      second.close();
    } finally {
      await job.stop();
      await h.close();
    }
  }, 15000);
});
