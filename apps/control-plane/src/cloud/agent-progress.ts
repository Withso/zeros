import type pg from "pg";
import { withSystemTx } from "../db.js";
import { sql } from "../sql-fragment.js";
import { CLOUD_V2_LIVE_ACCESS } from "./workspace-access.js";

// p is the live prompt in both the machine deadline and the execution deadline.
// A new delivery, even of the same message, cannot inherit an older observation.
export const freshAgentProgress = sql`NOT p.cancel_requested AND NOT p.awaiting_input AND EXISTS (
  SELECT 1 FROM cloud_v2_agent_progress g
  WHERE g.workspace_id=p.workspace_id AND g.user_message_id=p.user_message_id
    AND g.worker_boot_id=p.worker_boot_id AND g.delivery_id=p.delivery_id
    AND g.progress_at > statement_timestamp() - interval '30 minutes')`;

/** The event time travels with a retry. Never refresh it from the time the retry arrived. */
export async function recordAgentProgress(pool: pg.Pool, workspace: string, boot: string, delivery: string, at: number) {
  await withSystemTx(pool, tx => tx.query(`INSERT INTO cloud_v2_agent_progress AS prior
      (workspace_id,user_message_id,worker_boot_id,delivery_id,progress_at)
    SELECT w.id,p.user_message_id,p.worker_boot_id,p.delivery_id,$4::timestamptz
    FROM cloud_v2_workspaces w JOIN cloud_v2_prompt_outbox p ON p.workspace_id=w.id
    JOIN cloud_v2_prompt_chats c ON c.workspace_id=p.workspace_id AND c.chat_id=p.chat_id
    WHERE w.id=$1 AND w.state='running' AND w.worker_boot_id=$2 AND ${CLOUD_V2_LIVE_ACCESS}
      AND p.worker_boot_id=$2 AND p.delivery_id=$3 AND p.access_epoch=w.access_epoch AND p.epoch=c.epoch
      AND p.state IN ('dispatching','accepted') AND NOT p.cancel_requested AND NOT p.awaiting_input
      AND $4 BETWEEN statement_timestamp()-interval '30 minutes' AND statement_timestamp()+interval '5 seconds'
    ON CONFLICT (workspace_id,user_message_id) DO UPDATE SET
      worker_boot_id=excluded.worker_boot_id,delivery_id=excluded.delivery_id,progress_at=excluded.progress_at
    WHERE prior.delivery_id<>excluded.delivery_id OR prior.worker_boot_id<>excluded.worker_boot_id
      OR excluded.progress_at>=prior.progress_at+interval '1 minute'`, [workspace, boot, delivery, new Date(at)]));
}
