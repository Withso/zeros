import type pg from "pg";
import { withSystemTx } from "../db.js";
import { sql } from "../sql-fragment.js";
import { CLOUD_V2_LIVE_ACCESS_SQL } from "./workspace-access.js";

// Neither worker heartbeats nor activity in a program move the person's deadline.
const eligible = sql`coalesce(greatest(w.running_at,w.machine_person_activity_at),w.created_at)
  > statement_timestamp() - interval '24 hours' AND ${CLOUD_V2_LIVE_ACCESS_SQL}`;
export const withoutActiveProgram = sql` AND NOT (${eligible} AND EXISTS (
  SELECT 1 FROM cloud_v2_program_activity a
  WHERE a.workspace_id=w.id AND a.worker_boot_id=w.worker_boot_id
    AND a.active_at > statement_timestamp() - interval '5 minutes'))`;

export async function recordProgramActivity(pool: pg.Pool, workspace: string, boot: string) {
  await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_program_activity AS prior
      (workspace_id,worker_boot_id,active_at)
    SELECT w.id,w.worker_boot_id,statement_timestamp() FROM cloud_v2_workspaces w
    WHERE w.id=$1 AND w.state='running' AND w.worker_boot_id=$2 AND ${eligible.text}
    ON CONFLICT (workspace_id) DO UPDATE SET worker_boot_id=excluded.worker_boot_id,active_at=excluded.active_at
    WHERE prior.worker_boot_id<>excluded.worker_boot_id OR excluded.active_at>=prior.active_at+interval '45 seconds'`,
    [workspace, boot]));
}
