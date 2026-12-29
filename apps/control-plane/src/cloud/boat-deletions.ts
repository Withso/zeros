import type pg from "pg";
import { withSystemTx } from "../db.js";
import type { BoatCloudV2Compute, BoatDeletion, BoatMachine } from "./boat.js";

// Only status reads. A slow purge never permits another DELETE or a machine start.
type Reader = Pick<BoatCloudV2Compute, "deletionOperation">;
type Claim = { operation_id: string; sandbox_id: string; status: BoatDeletion["status"]; checks: number; overdue: boolean; alerted: boolean };

export class CloudV2DeletionReceipts {
  constructor(private readonly pool: pg.Pool, private readonly warn: (message: string) => void = console.warn) {}

  async record(op: BoatDeletion, machine: BoatMachine): Promise<void> {
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ alerted: boolean }>(
      `INSERT INTO cloud_v2_deletion_receipts
        (operation_id,sandbox_id,workspace_id,org_id,kind,status,stage,expected_by,requested_at,completed_at,next_check_at,alerted_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
         CASE WHEN $6 <> 'completed' THEN now() + interval '5 minutes' END,
         CASE WHEN $6 = 'blocked' OR ($6 <> 'completed' AND $9 < now() - interval '24 hours') THEN now() END)
       ON CONFLICT (operation_id) DO NOTHING RETURNING alerted_at IS NOT NULL AS alerted`,
      [op.id, op.targetId, "workspaceId" in machine ? machine.workspaceId : null, "organizationId" in machine ? machine.organizationId : null,
        machine.kind, op.status, op.stage ?? null, op.expectedBy ?? null, op.requestedAt, op.completedAt]));
    if (rows[0]?.alerted) this.alert(op.id, op.status);
  }

  private alert(id: string, status: string): void {
    this.warn(`[cloud-v2] Boat deletion ${status === "blocked" ? "blocked" : "overdue"} operation=${id}`);
  }

  async sweep(reader: Reader): Promise<void> {
    // Advance the schedule before any network I/O. Other workers can take the
    // next portion immediately. A crash leaves this portion due on its next turn.
    const { rows } = await withSystemTx(this.pool, tx => tx.query<Claim>(
      `WITH due AS (
         SELECT operation_id FROM cloud_v2_deletion_receipts WHERE next_check_at <= now()
         ORDER BY next_check_at,operation_id LIMIT 20 FOR UPDATE SKIP LOCKED
       )
       UPDATE cloud_v2_deletion_receipts d SET checks=checks+1, next_check_at=now()+
         CASE checks WHEN 0 THEN interval '15 minutes' WHEN 1 THEN interval '30 minutes' ELSE interval '1 hour' END
       FROM due WHERE d.operation_id=due.operation_id
       RETURNING d.operation_id,sandbox_id,status,checks,requested_at < now()-interval '24 hours' AS overdue,alerted_at IS NOT NULL AS alerted`));
    for (let i = 0; i < rows.length; i += 4) {
      await Promise.all(rows.slice(i, i + 4).map(row => this.check(reader, row)));
    }
  }

  private async check(reader: Reader, row: Claim): Promise<void> {
    // null means a confirmed 404. A timeout or malformed reply leaves the last status intact.
    const operation = await reader.deletionOperation(row.operation_id, row.sandbox_id).catch(() => undefined);
    const status = operation === null ? "unknown" : operation?.status ?? row.status;
    const done = status === "unknown" || status === "completed";
    const alert = !done && !row.alerted && (status === "blocked" || row.overdue);
    const { rowCount } = await withSystemTx(this.pool, tx => tx.query(
      `UPDATE cloud_v2_deletion_receipts SET status=$3, last_checked_at=now(),
         stage=CASE WHEN $4 THEN stage ELSE $5 END, expected_by=CASE WHEN $4 THEN expected_by ELSE $6 END,
         completed_at=$7, next_check_at=CASE WHEN $8 THEN NULL ELSE next_check_at END,
         alerted_at=CASE WHEN $9 THEN now() ELSE alerted_at END
       WHERE operation_id=$1 AND checks=$2`,
      [row.operation_id, row.checks, status, operation === undefined, operation?.stage ?? null, operation?.expectedBy ?? null,
        operation?.completedAt ?? null, done, alert]));
    if (rowCount && alert) this.alert(row.operation_id, status);
  }

  start(reader: Reader): () => Promise<void> {
    let running: Promise<void> | undefined;
    const timer = setInterval(() => {
      running ??= this.sweep(reader).catch(() => this.warn("[cloud-v2] Boat deletion scan failed"))
        .finally(() => { running = undefined; });
    }, 60_000);
    timer.unref();
    return async () => { clearInterval(timer); await running; };
  }
}
