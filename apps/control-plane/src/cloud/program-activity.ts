import type pg from "pg";
import { withSystemTx } from "../db.js";
import { sql } from "../sql-fragment.js";
import { CLOUD_V2_LIVE_ACCESS_SQL } from "./workspace-access.js";

// Completed turns count too. Neither a heartbeat nor the program itself
// moves this deadline, and an observation from a previous boot cannot extend it.
const lastAgent = sql`, (SELECT max(g.progress_at) FROM cloud_v2_agent_progress g
  WHERE g.workspace_id=w.id AND g.worker_boot_id=w.worker_boot_id)`;
const eligible = (progress: boolean) => sql`coalesce(greatest(w.running_at,w.machine_person_activity_at${progress ? lastAgent : sql``}),w.created_at)
  > statement_timestamp() - interval '24 hours' AND ${CLOUD_V2_LIVE_ACCESS_SQL}`;
export const withoutActiveProgram = (progress: boolean) => sql` AND NOT (${eligible(progress)} AND EXISTS (
  SELECT 1 FROM cloud_v2_program_activity a
  WHERE a.workspace_id=w.id AND a.worker_boot_id=w.worker_boot_id
    AND a.active_at > statement_timestamp() - interval '5 minutes'))`;

export async function recordProgramActivity(pool: pg.Pool, workspace: string, boot: string, progress = false) {
  await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_program_activity AS prior
      (workspace_id,worker_boot_id,active_at)
    SELECT w.id,w.worker_boot_id,statement_timestamp() FROM cloud_v2_workspaces w
    WHERE w.id=$1 AND w.state='running' AND w.worker_boot_id=$2 AND ${eligible(progress).text}
    ON CONFLICT (workspace_id) DO UPDATE SET worker_boot_id=excluded.worker_boot_id,active_at=excluded.active_at
    WHERE prior.worker_boot_id<>excluded.worker_boot_id OR excluded.active_at>=prior.active_at+interval '45 seconds'`,
    [workspace, boot]));
}
