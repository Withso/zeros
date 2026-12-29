import { createHmac, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type pg from "pg";
import { z } from "zod";
import { withSystemTx } from "../db.js";
import type { DriveSettings } from "./settings.js";

const snapshot = z.strictObject({
  org: z.uuid().lowercase(),
  observed: z.int().positive(),
  drives: z
    .array(z.strictObject({ drive: z.uuid().lowercase(), used: z.int().nonnegative() }))
    .min(1)
    .refine((rows) => new Set(rows.map((r) => r.drive)).size === rows.length),
});

// The room receives only the usage subkey. It can never mint a machine ticket.
export function usageRoutes(pool: pg.Pool, settings: DriveSettings) {
  const app = new Hono();
  const key = createHmac("sha256", settings.key).update("drive-usage-key-v1").digest();
  app.post("/drive/usage", bodyLimit({ maxSize: 8 * 1024 * 1024 }), async (c) => {
    const proof = c.req.header("X-Drive-Proof");
    if (!proof || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return c.body(null, 403);
    const body = await c.req.text();
    const digest = createHmac("sha256", key).update("drive-usage-v1.").update(body).digest("base64url");
    if (!timingSafeEqual(Buffer.from(digest), Buffer.from(proof))) return c.body(null, 403);
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      return c.body(null, 400);
    }
    const parsed = snapshot.safeParse(value);
    if (!parsed.success || Math.abs(Date.now() - parsed.data.observed) > 300000) return c.body(null, 400);
    const { org, observed, drives } = parsed.data;
    const count = await withSystemTx(
      pool,
      async (tx) =>
        (
          await tx.query(
            `
      WITH checked AS MATERIALIZED (
        SELECT d.id,CASE WHEN d.deleted_at IS NULL THEN s.used ELSE 0 END AS bytes
        FROM unnest($2::uuid[],$3::bigint[]) s(id,used) JOIN drives d ON d.id=s.id AND d.org_id=$1
      )
      SELECT record_usage($1,'storage_bytes',id,bytes,$4) FROM checked
      WHERE (SELECT count(*) FROM checked)=cardinality($2::uuid[])
      ORDER BY id`,
            [org, drives.map((r) => r.drive), drives.map((r) => r.used), new Date(observed)],
          )
        ).rowCount,
    );
    return c.body(null, count === drives.length ? 204 : 403);
  });
  return app;
}
