import type pg from "pg";
import { withSystemTx } from "../db.js";
import type { CloudV2WorkerBinding } from "./store.js";

const interval = 5 * 60_000;

/** Shared by HTTP and relay on this server. The database enforces the interval
 * across servers and checks that the period still belongs to this boot. */
export class CloudAwakeObservations {
  private readonly recent = new Map<string, number>();

  constructor(private readonly pool: pg.Pool, private readonly warn: (message: string) => void = console.warn) {}

  seen({ workspaceId, bootId, accessEpoch, workerTokenHash }: CloudV2WorkerBinding): void {
    const key = [workspaceId, bootId, accessEpoch, workerTokenHash].join("/");
    const now = Date.now();
    if ((this.recent.get(key) ?? 0) > now) return;
    this.recent.delete(key);
    this.recent.set(key, now + interval);
    if (this.recent.size > 4096) this.recent.delete(this.recent.keys().next().value!);

    // The connection may have been revoked since this worker answered.
    void withSystemTx(this.pool, tx => tx.query(
      `SELECT cloud_awake_seen(id,worker_boot_id) FROM cloud_v2_workspaces
        WHERE id=$1 AND worker_boot_id=$2 AND access_epoch=$3 AND worker_token_hash=decode($4,'hex')
          AND state='running' AND archived_at IS NULL`, [workspaceId, bootId, accessEpoch, workerTokenHash]))
      .catch(() => { this.warn("[cloud-v2] could not record worker reply"); });
  }

  stopped(workspaceId: string, sandboxId: string, at: Date): void {
    void withSystemTx(this.pool, tx => tx.query("SELECT cloud_awake_stopped($1,$2,$3)", [workspaceId, sandboxId, at]))
      .catch(() => { this.warn("[cloud-v2] could not record machine stop"); });
  }
}
