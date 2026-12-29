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
    const rows = await withSystemTx(
      pool,
      async (tx) =>
        (
          await tx.query<{ drive: string; known: boolean }>(
            `
      SELECT s.id AS drive,d.id IS NOT NULL AS known,
        CASE WHEN d.id IS NOT NULL THEN record_usage(o.id,'storage_bytes',d.id,
          CASE WHEN d.deleted_at IS NULL THEN s.used ELSE 0 END,$4) END
      FROM organizations o CROSS JOIN unnest($2::uuid[],$3::bigint[]) s(id,used)
      LEFT JOIN drives d ON d.id=s.id AND d.org_id=$1
      WHERE o.id=$1 AND o.deleted_at IS NULL ORDER BY s.id`,
            [org, drives.map((r) => r.drive), drives.map((r) => r.used), new Date(observed)],
          )
        ).rows,
    );
    if (!rows.length) return c.body(null, 410);
    const missing = new Set(rows.filter((r) => !r.known).map((r) => r.drive));
    return missing.size
      ? c.json({ unknown: drives.map((r) => r.drive).filter((id) => missing.has(id)) })
      : c.body(null, 204);
  });
  return app;
}
