import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";
import { SqlFragment, sql } from "../sql-fragment.js";
import { CLOUD_V2_LIVE_ACCESS_SQL } from "./workspace-access.js";

/** A machine stops this long after its last activity, once its worker has said that nothing is going on. */
export const CLOUD_V2_QUIET_STOP_MS = 5 * 60_000;
/** Without that word: an older worker, one that works, one still cloning, or lost reports. A worker at work
 * repeats itself every five minutes, so two of its reports may get lost before a stop. */
export const CLOUD_V2_IDLE_STOP_MS = 15 * 60_000;
/** quiet-report-v1: this worker's "idle" also counts a person's own work on the machine, and new work after it is
 * told within a minute. Only then may its word shorten the time. */
export const QUIET_REPORT_FEATURE = "quiet-report-v1";

const SAID_QUIET = sql`EXISTS (SELECT 1 FROM cloud_v2_machine_activity q
  WHERE q.workspace_id=w.id AND q.quiet_boot_id=w.worker_boot_id)`;
/** `before` is the moment CLOUD_V2_IDLE_STOP_MS ago. */
export const inactiveSince = (before: SqlFragment) => sql`(coalesce(active_at, updated_at) < ${before}
  OR coalesce(active_at, updated_at) < ${before}::timestamptz + ${SqlFragment.integer(CLOUD_V2_IDLE_STOP_MS - CLOUD_V2_QUIET_STOP_MS, 0, CLOUD_V2_IDLE_STOP_MS)} * interval '1 millisecond'
    AND ${SAID_QUIET})`;
/** Written only when the word is new, so a pulse that repeats it changes nothing. `proof` admits the current boot. */
export const quietReport = (workspaceId: SqlFragment, proof: SqlFragment) => sql`INSERT INTO cloud_v2_machine_activity AS prior (workspace_id,quiet_boot_id)
  SELECT w.id,w.worker_boot_id FROM cloud_v2_workspaces w WHERE w.id=${workspaceId} AND ${proof} AND w.state='running'
  ON CONFLICT (workspace_id) DO UPDATE SET quiet_boot_id=excluded.quiet_boot_id WHERE prior.quiet_boot_id IS DISTINCT FROM excluded.quiet_boot_id`;
export const workReport = (tx: Tx, workspaceId: string) =>
  tx.query("UPDATE cloud_v2_machine_activity SET quiet_boot_id=NULL WHERE workspace_id=$1 AND quiet_boot_id IS NOT NULL", [workspaceId]);

// Completed turns count too. Neither a heartbeat nor the program itself
// moves this deadline, and an observation from a previous boot cannot extend it.
const lastAgent = sql`, (SELECT max(g.progress_at) FROM cloud_v2_agent_progress g
  WHERE g.workspace_id=w.id AND g.worker_boot_id=w.worker_boot_id)`;
const eligible = (progress: boolean) => sql`coalesce(greatest(w.running_at,w.machine_person_activity_at${progress ? lastAgent : sql``}),w.created_at)
  > statement_timestamp() - interval '24 hours' AND ${CLOUD_V2_LIVE_ACCESS_SQL}`;
export const withoutActiveProgram = (progress: boolean) => sql` AND NOT (${eligible(progress)} AND EXISTS (
  SELECT 1 FROM cloud_v2_machine_activity a
  WHERE a.workspace_id=w.id AND a.program_boot_id=w.worker_boot_id
    AND a.program_at > statement_timestamp() - interval '5 minutes'))`;

export async function recordProgramActivity(pool: pg.Pool, workspace: string, boot: string, progress = false) {
  await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_machine_activity AS prior
      (workspace_id,program_boot_id,program_at)
    SELECT w.id,w.worker_boot_id,statement_timestamp() FROM cloud_v2_workspaces w
    WHERE w.id=$1 AND w.state='running' AND w.worker_boot_id=$2 AND ${eligible(progress).text}
    ON CONFLICT (workspace_id) DO UPDATE SET program_boot_id=excluded.program_boot_id,program_at=excluded.program_at
    WHERE prior.program_boot_id IS DISTINCT FROM excluded.program_boot_id OR excluded.program_at>=prior.program_at+interval '45 seconds'`,
    [workspace, boot]));
}
