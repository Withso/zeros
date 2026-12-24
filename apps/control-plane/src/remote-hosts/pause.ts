import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import type { RemoteAccessPause } from "./machine-contract.js";

/** The computers, the app and this server say it by the same name. A 503, so one that doesn't know the name asks again and gives up nothing. */
export const remoteAccessPaused = () => new HttpError(503, "remote-access-paused", "Zeros has paused connections between computers. Nothing was removed.");
/** For a statement that reads more than this: asked once, not for each row. */
export const PAUSED = "(SELECT remote_access_paused())";
export async function requireNotPaused(tx: Tx): Promise<void> {
  if ((await tx.query<{ paused: boolean }>(`SELECT ${PAUSED} AS paused`)).rows[0]!.paused) throw remoteAccessPaused();
}

const PATH = "/v1/remote-hosts/pause";
const Change = z.strictObject({ paused: z.boolean(), reason: z.string().trim().min(1).max(200).nullable() });

/** The switch itself, for a platform owner. `paused`: by this switch. `byServer`: by the server's own setting, which only a deploy ends. */
export function createRemotePauseRoutes(pool: pg.Pool): Hono {
  const app = new Hono();
  const owner = async (tx: Tx, userId: string) => {
    if (!(await tx.query("SELECT 1 FROM users WHERE id=$1 AND staff_role='platform_owner' AND auth_status='active' AND deleted_at IS NULL", [userId])).rowCount)
      throw new HttpError(404, "not_found", "Not found");
  };
  const state = async (tx: Tx): Promise<RemoteAccessPause> => {
    const { rows: [row] } = await tx.query<{ paused: boolean | null; by_server: boolean; changed_at: Date | null; changed_by: string | null; reason: string | null }>(`
      SELECT p.paused, coalesce(current_setting('app.remote_access_paused', true),'')='1' AS by_server, p.changed_at, u.display_name AS changed_by, p.reason
      FROM (SELECT 1) one LEFT JOIN remote_access_pause p ON true LEFT JOIN users u ON u.id=p.changed_by`);
    return { paused: row!.paused ?? false, byServer: row!.by_server, changedAt: row!.changed_at?.toISOString() ?? null, changedBy: row!.changed_by, reason: row!.reason };
  };
  app.onError((error, c) => error instanceof HttpError
    ? c.json({ error: { code: error.code, message: error.message } }, error.status) : c.json({ error: { code: "unavailable", message: "Try again" } }, 503));
  app.use(PATH, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  app.get(PATH, rateLimit("remote-access-pause-read", 60, 60_000), async c => c.json(await withSystemTx(pool, async tx => {
    await owner(tx, c.get("user").id);
    return state(tx);
  })));
  app.put(PATH, rateLimit("remote-access-pause", 30, 60_000), async c => {
    const change = Change.safeParse(await boundedJson(c.req.raw, 1024, AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)])).catch(() => null));
    return c.json(await withSystemTx(pool, async tx => {
      await owner(tx, c.get("user").id);
      if (!change.success) throw new HttpError(400, "invalid_request", "Invalid request");
      // Pressed twice, it keeps who paused it first and since when.
      await tx.query(`INSERT INTO remote_access_pause AS p (paused,changed_by,reason) VALUES ($1,$2,$3) ON CONFLICT (singleton) DO UPDATE
        SET paused=excluded.paused, changed_at=clock_timestamp(), changed_by=excluded.changed_by, reason=excluded.reason WHERE p.paused<>excluded.paused`,
      [change.data.paused, c.get("user").id, change.data.reason]);
      return state(tx);
    }));
  });
  return app;
}
