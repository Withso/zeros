import type pg from "pg";
import { withSystemTx } from "../db.js";
import { WISHES_FORGOTTEN } from "./adding.js";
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
  WISHES_FORGOTTEN,
  ...HANDOVERS_FORGOTTEN,
];

/** What goes with a deleted account. Its row in `users` stays, so nothing here goes by itself. What GitHub access is still to be
 * taken back stays until it is (github-revocations.ts), and who had asked for it for the 30 days above. */
export async function eraseComputersOf(tx: pg.PoolClient, userId: string): Promise<void> {
  for (const table of ["agent_handovers", "agent_handover_lookups", "remote_machine_wishes", "remote_machine_people", "remote_github_off", "local_command_devices", "cloud_v2_device_machines"])
    await tx.query(`DELETE FROM ${table} WHERE user_id=$1`, [userId]);
  await tx.query("DELETE FROM remote_machines WHERE owner_user_id=$1", [userId]);
  await tx.query("DELETE FROM remote_usage_months WHERE user_id=$1", [userId]);
  // Keep the organization's room and totals. A new ticket and matching signed report must restore the reader.
  await tx.query("UPDATE remote_usage_rooms SET registered_by=NULL, claim=NULL WHERE registered_by=$1", [userId]);
  await tx.query("UPDATE remote_usage_rooms SET pending_by=NULL, pending_room_id=NULL, pending_slot=NULL WHERE pending_by=$1", [userId]);
  // That commands ran stays in a workspace that others keep, without the names of this person's computers.
  await tx.query("UPDATE local_command_requests SET target_name=NULL,default_mac_name=NULL,result_summary=result_summary-'mac'-'connectedMacs' WHERE sender_user_id=$1", [userId]);
}

/** Accounts deleted while this didn't go with them yet. */
async function eraseLeftBehind(pool: pg.Pool): Promise<void> {
  const { rows } = await withSystemTx(pool, tx => tx.query<{ id: string }>(`SELECT id FROM users u WHERE auth_status='deleted'
    AND (EXISTS (SELECT 1 FROM local_command_devices WHERE user_id=u.id) OR EXISTS (SELECT 1 FROM cloud_v2_device_machines WHERE user_id=u.id)
      OR EXISTS (SELECT 1 FROM remote_machines WHERE owner_user_id=u.id)
      OR EXISTS (SELECT 1 FROM remote_usage_months WHERE user_id=u.id)
      OR EXISTS (SELECT 1 FROM remote_usage_rooms WHERE registered_by=u.id OR pending_by=u.id))`));
  for (const { id } of rows) await withSystemTx(pool, tx => eraseComputersOf(tx, id));
}

/** One that fails holds up no other, and is told once all were tried. `handovers`: whether agents hand work on (CLOUD_V2_AGENT_HANDOVERS). */
export async function purgeRemoved(pool: pg.Pool, handovers = true): Promise<void> {
  const done = await Promise.allSettled([eraseLeftBehind(pool), ...[...REMOVED, ...(handovers ? [] : [HANDOVERS_ENDED])].map(statement => withSystemTx(pool, tx => tx.query(statement)))]);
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
