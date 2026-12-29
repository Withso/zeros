import type pg from "pg";
import { withSystemTx } from "../../db.js";
import { hashCloudV2Token } from "../tokens.js";
import type { CloudV2AuthorityReply, CloudV2ContextReason } from "../contract.js";
import type { AuthorityBarrier } from "./authority-barrier.js";
import { revokeStaleBackgroundTurns } from "./background-turn.js";

const MAX_WIRE_MS = 86_400_000;

/** R2 worker pull. The barrier supplies freshness, scanning at most once per AUTHORITY_BARRIER_MS when known boots pull. Query the database on authority changes or worker-requested context checks. */
export class AuthorityPull {
  constructor(private readonly pool: pg.Pool, readonly barrier: AuthorityBarrier, private readonly agentProgress = false) {}

  async reply(token: string, bootId: string, input: { acked: string; contextIds: readonly string[]; check?: true | undefined }, sharedFollowUps = false): Promise<CloudV2AuthorityReply | null> {
    const arrived = this.barrier.mark();
    if (!this.barrier.has(token, bootId) && !await this.barrier.admit(token, bootId, arrived)) return null;
    // A pull that tracks new contexts is answered from a scan that started after it arrived: that scan's extension
    // reaches the new rows before the reply grants them anything.
    await (input.check ? this.barrier.after(arrived) : this.barrier.refresh());
    const state = this.barrier.lookup(token, bootId);
    if (!state) return null;
    const acked = BigInt(input.acked);
    if (acked > state.acked && acked <= state.sequence && await this.acknowledge(token, bootId, acked))
      this.barrier.acknowledged(token, bootId, acked);
    // The boot's stored acknowledgement counts too (a new boot starts acknowledged; a worker may not know that yet).
    const pending = (acked > state.acked ? acked : state.acked) < state.sequence;
    const read = (pending || input.check) && input.contextIds.length
      ? await this.ended(token, bootId, input.contextIds, input.check === true, sharedFollowUps) : { ended: [], persistedMs: Infinity };
    // Never more than the rows persist: the scan's minimum for the boot, and the listed rows read just now (which
    // also covers a scan that failed before reaching a new row).
    const untilMs = Math.min(state.untilMs, read.persistedMs);
    // The barrier's monotonic clock has sub-millisecond precision and the wire carries whole milliseconds: the age
    // rounds up and the horizon down, and an age the contract cannot carry is not offered as freshness.
    const ageMs = Math.ceil(state.ageMs), representable = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= MAX_WIRE_MS;
    return { sequence: state.sequence.toString(), fresh: state.fresh && !pending && representable, ageMs: representable ? ageMs : MAX_WIRE_MS,
      untilMs: Number.isNaN(untilMs) ? -MAX_WIRE_MS : Math.max(-MAX_WIRE_MS, Math.min(MAX_WIRE_MS, Math.floor(untilMs))), ended: read.ended };
  }

  private async acknowledge(token: string, bootId: string, acked: bigint): Promise<boolean> {
    const result = await withSystemTx(this.pool, tx => tx.query(`UPDATE cloud_v2_execution_boots b SET authority_acked_sequence=$3::bigint
      FROM cloud_v2_workspaces w WHERE w.id=b.workspace_id AND w.worker_token_hash=$1 AND w.worker_boot_id=$2::uuid AND b.boot_id=$2::uuid
        AND b.authority_mode='message-authority-v1' AND b.replaced_by IS NULL AND $3::bigint>b.authority_acked_sequence
        AND $3::bigint<=coalesce((SELECT max(e.id) FROM cloud_v2_authority_events e WHERE e.workspace_id=b.workspace_id),0)`,
    [hashCloudV2Token(token), bootId, acked.toString()]));
    return result.rowCount === 1;
  }

  private async ended(token: string, bootId: string, ids: readonly string[], checkDeadlines: boolean, sharedFollowUps: boolean): Promise<{ ended: Array<{ contextId: string; reason: CloudV2ContextReason }>; persistedMs: number }> {
    const rows = await withSystemTx(this.pool, async tx => {
      const tokenHash = hashCloudV2Token(token);
      if (checkDeadlines) await revokeStaleBackgroundTurns(tx, tokenHash, bootId, ids, sharedFollowUps, this.agentProgress);
      return (await tx.query<{ id: string; state: string; reason: CloudV2ContextReason | null; worker_boot_id: string; left_ms: number }>(
        `SELECT c.id,c.state,c.reason,c.worker_boot_id,extract(epoch FROM (c.expires_at-clock_timestamp()))*1000 AS left_ms
         FROM cloud_v2_execution_contexts c JOIN cloud_v2_workspaces w ON w.id=c.workspace_id
         WHERE w.worker_token_hash=$1 AND w.worker_boot_id=$2::uuid AND c.id=ANY($3::uuid[])`, [tokenHash, bootId, ids])).rows;
    });
    const found = new Map(rows.map(row => [row.id, row]));
    let persistedMs = Infinity;
    const ended = ids.flatMap(id => {
      const row = found.get(id);
      if (!row) return [{ contextId: id, reason: "worker_changed" as const }];
      if (row.worker_boot_id !== bootId.toLowerCase()) return [{ contextId: id, reason: "worker_changed" as const }];
      if (row.state === "active") { persistedMs = Math.min(persistedMs, Number(row.left_ms)); return []; }
      return [{ contextId: id, reason: row.reason ?? "access_revoked" }];
    });
    return { ended, persistedMs };
  }
}
