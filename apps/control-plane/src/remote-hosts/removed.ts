import type pg from "pg";
import { withSystemTx } from "../db.js";
import { HANDOVERS_ENDED, HANDOVERS_FORGOTTEN } from "./handovers.js";

const LONG_AGO = "clock_timestamp()-interval '30 days'";
/** What stays of something that was removed, and who asked for GitHub access: 30 days. What hangs on a row goes with it. */
const REMOVED = [
  `DELETE FROM remote_machines WHERE released_at<${LONG_AGO}`,
  // That a command ran there stays, without the computer's name.
  `WITH gone AS (DELETE FROM cloud_v2_device_machines WHERE revoked_at<${LONG_AGO} RETURNING user_id,id)
    UPDATE local_command_requests r SET target_name=NULL,result_summary=r.result_summary-'mac' FROM gone
    WHERE r.sender_user_id=gone.user_id AND r.target_machine_id=gone.id`,
  `DELETE FROM cloud_v2_file_links l USING cloud_v2_workspaces w WHERE w.id IN (l.source_workspace_id,l.destination_workspace_id)
    AND w.state='deleted' AND w.updated_at<${LONG_AGO}`,
  `DELETE FROM remote_github_access WHERE created_at<${LONG_AGO}`,
  ...HANDOVERS_FORGOTTEN,
];

/** One that fails holds up no other, and is told once all were tried. `handovers`: whether agents hand work on (CLOUD_V2_AGENT_HANDOVERS). */
export async function purgeRemoved(pool: pg.Pool, handovers = true): Promise<void> {
  const done = await Promise.allSettled([...REMOVED, ...(handovers ? [] : [HANDOVERS_ENDED])].map(statement => withSystemTx(pool, tx => tx.query(statement))));
  if (done.some(result => result.status === "rejected")) throw new Error("Removed computers could not be erased");
}

/** Whether or not connected computers are switched on: switched off, what was removed before still goes in time. */
export function startRemovedPurge(pool: pg.Pool, handovers: boolean, everyMs = 60 * 60_000): () => Promise<void> {
  let running: Promise<void> | undefined;
  const run = () => { running ??= purgeRemoved(pool, handovers).catch(() => console.error("[remote-machines] purge_unavailable")).finally(() => { running = undefined; }); };
  run();
  const timer = setInterval(run, everyMs);
  timer.unref();
  return async () => { clearInterval(timer); await running; };
}
