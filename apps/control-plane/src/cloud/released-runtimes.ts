import type pg from "pg";
import { withSystemStatement } from "../db.js";
import { sql, SqlFragment } from "../sql-fragment.js";

const EVERY_MS = 60 * 60_000, RETRY_MS = 60_000;

/** Notes that this version is the current one now. Servers of one release write the same line: the first time stays,
 * the last time only moves forward, and a block is never lifted here. */
export async function recordReleasedRuntime(pool: pg.Pool, sha256: string): Promise<void> {
  await withSystemStatement(pool, sql`INSERT INTO cloud_v2_released_runtimes AS known (sha256)
    VALUES (${SqlFragment.text(sha256, /^[0-9a-f]{64}$/)})
    ON CONFLICT (sha256) DO UPDATE SET last_current_at=greatest(known.last_current_at,excluded.last_current_at)`, { timeoutMs: 5_000 });
}

/** Writes at the server's start and once an hour, always behind it. After a failure it tries again in a minute. */
export function startReleasedRuntime(pool: pg.Pool, sha256: string, logger: Pick<Console, "warn"> = console): () => Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined, stopped = false, running: Promise<void>;
  const run = () => {
    running = recordReleasedRuntime(pool, sha256).then(() => EVERY_MS, () => {
      logger.warn("[cloud-v2] released runtime not recorded");
      return RETRY_MS;
    }).then(wait => { if (!stopped) { timer = setTimeout(run, wait); timer.unref(); } });
  };
  run();
  return async () => { stopped = true; clearTimeout(timer); await running; };
}
