import type { Tx } from "../db.js";

/** Record a displaced machine under the workspace lock, including late recovery cleanup. */
export async function keepCloudV2Machine(tx: Tx, workspaceId: string, sandboxId: string, reason: "restore" | "rebuild" | "recovery"): Promise<void> {
  if (reason !== "recovery") {
    await tx.query(`INSERT INTO cloud_v2_kept_machines (workspace_id, sandbox_id, reason)
      SELECT id, lost_work_machine, 'legacy' FROM cloud_v2_workspaces WHERE id=$1 AND lost_work_machine IS NOT NULL
      ON CONFLICT (workspace_id, sandbox_id) DO NOTHING`, [workspaceId]);
    await tx.query(`UPDATE cloud_v2_workspaces SET lost_work_machine=$2 WHERE id=$1`, [workspaceId, sandboxId]);
    await tx.query(`DELETE FROM cloud_v2_tokens WHERE workspace_id=$1 AND kind='proxy'`, [workspaceId]);
  }
  await tx.query(`INSERT INTO cloud_v2_kept_machines (workspace_id, sandbox_id, reason)
    VALUES ($1, $2, $3) ON CONFLICT (workspace_id, sandbox_id) DO NOTHING`, [workspaceId, sandboxId, reason]);
}
