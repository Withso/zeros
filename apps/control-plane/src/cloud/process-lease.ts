import { randomUUID } from "node:crypto";
import type pg from "pg";
import { withSystemTx, type Tx } from "../db.js";

/** A dead process stops counting this long after its last renewal, by the database clock. */
export const PROCESS_LEASE_TTL_MS = 45_000;
/** Three renewals per TTL: a process survives two missed renewals before its connections stop counting. */
export const PROCESS_LEASE_RENEW_MS = 15_000;
/** A failed renewal is retried this soon, not at the next tick. */
export const PROCESS_LEASE_RETRY_MS = 2_000;
/** How long a dead row stays before another process deletes it and clears what it held (housekeeping only: readers
 * already stopped counting it at expiry). */
export const PROCESS_LEASE_SWEEP_GRACE_MS = 60_000;

/** SQL: the process lease named by `column` is live by the database clock. Readers combine it with the holder's own
 * columns; a lease that lapsed counts as dead even before any sweep. */
export const processLeaseLive = (column: string) =>
  `EXISTS (SELECT 1 FROM cloud_control_plane_leases l WHERE l.process_id=${column} AND l.expires_at>clock_timestamp())`;

/** A table whose rows a process holds. `process` names the holding process (indexed where not NULL), `key` the
 * connection within it, `clear` the assignments that end a hold. `repoint` ($1 the new lease, $2 the live keys) moves
 * this process's live connections to a new lease after the old one was lost, whether or not a sweep cleared them. */
export type ProcessLeaseHolder = { table: string; process: string; key: string; clear: string; repoint: string };
export const DEVICE_PRESENCE_HOLDER: ProcessLeaseHolder = { table: "local_command_devices", process: "presence_process_id",
  key: "presence_stream_id", clear: "presence_process_id=NULL,presence_stream_id=NULL",
  repoint: `UPDATE local_command_devices SET presence_process_id=$1,presence_stream_id=liveness_stream_id
    WHERE liveness_stream_id=ANY($2::uuid[]) AND revoked_at IS NULL` };

type Options = { ttlMs?: number; renewMs?: number; retryMs?: number; graceMs?: number;
  /** Renewals between reconciliations of this process's rows against its holds. */
  reconcileEvery?: number;
  /** Rows per holder a sweep clears in one transaction; the rest wait for the next sweep. */
  sweepBatch?: number; sweepLockTimeoutMs?: number;
  now?: () => number; logger?: Pick<Console, "warn"> };

/**
 * This process's lease: connections it holds in memory stay live without per-connection writes while it renews one
 * row. Only changes are persisted: a hold's start and end by its owner, a dead process's holds by a sweep.
 *
 * Takeover is decided by the row, never by a process's clock: renewal requires `expires_at > now()` and a sweep takes
 * only rows past `expires_at + grace`, so a process paused past its TTL can never renew a row another process swept,
 * and a sweep can never take a renewed row. Renewal runs alone in its own statement on a pool no request shares; a sweep
 * (only when a dead row exists) and a reconciliation run after it in their own transactions, and their failures never
 * reach it. A process that finds its lease gone starts a new one and moves its live holds to it in one transaction,
 * so its streams stay open; between the loss and the move they read as unreachable, never the reverse.
 */
export class ProcessLease {
  private id: string | null = null;
  /** Local time just before the last renewal that succeeded: the database set expires_at at or after it. */
  private renewedAt = 0;
  /** Live keys, registered before their row is written so a reconciliation never clears a hold being opened. */
  private readonly holds = new Set<string>();
  private reconcileDue = false;
  private renewals = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private ticking: Promise<void> | undefined;
  private readonly ttlMs: number; private readonly renewMs: number; private readonly retryMs: number;
  private readonly graceMs: number; private readonly reconcileEvery: number; private readonly sweepBatch: number;
  private readonly sweepLockTimeoutMs: number;
  private readonly now: () => number;

  /** `pool` should serve only this lease, so a busy request pool cannot delay a renewal past the TTL. */
  constructor(private readonly pool: pg.Pool, private readonly holders: readonly ProcessLeaseHolder[], private readonly options: Options = {}) {
    this.ttlMs = options.ttlMs ?? PROCESS_LEASE_TTL_MS; this.renewMs = options.renewMs ?? PROCESS_LEASE_RENEW_MS;
    this.retryMs = options.retryMs ?? PROCESS_LEASE_RETRY_MS; this.graceMs = options.graceMs ?? PROCESS_LEASE_SWEEP_GRACE_MS;
    this.reconcileEvery = options.reconcileEvery ?? 4; this.sweepBatch = options.sweepBatch ?? 1_000;
    this.sweepLockTimeoutMs = options.sweepLockTimeoutMs ?? 1_000; this.now = options.now ?? (() => performance.now());
  }

  /** The current lease id, renewed or replaced as needed. Rejects only when no lease can be written. */
  async acquire(): Promise<string> {
    if (this.id && this.now() - this.renewedAt < this.ttlMs - this.renewMs) return this.id;
    await this.tick();
    if (!this.id) throw new Error("process lease unavailable");
    return this.id;
  }

  /** Keeps the lease renewed while `key` is held. Register before writing the row; returns the release. */
  hold(key: string): () => void {
    this.holds.add(key);
    if (!this.timer) { this.schedule(); void this.tick(); }
    return () => { this.holds.delete(key); };
  }

  /** A released key whose row its owner could not clear: the next renewal reconciles. Nothing is dropped. */
  orphan(): void { this.reconcileDue = true; if (!this.timer) this.schedule(); }

  /** One renewal, then any sweep and reconciliation; tests drive it directly. */
  tick(): Promise<void> {
    this.ticking ??= this.run().finally(() => {
      this.ticking = undefined;
      if (!this.holds.size && !this.reconcileDue && !this.retry) this.stopTimer();
    });
    return this.ticking;
  }

  /** Stops renewing; the row expires on its own. */
  close(): void { this.stopTimer(); clearTimeout(this.retry); this.retry = undefined; this.holds.clear(); }

  /** Shutdown: ends the lease now, so what it held stops counting at once instead of after the TTL. */
  async expire(): Promise<void> {
    const id = this.id; this.close(); this.id = null;
    if (id) await withSystemTx(this.pool, tx => tx.query(
      "UPDATE cloud_control_plane_leases SET expires_at=least(expires_at,clock_timestamp()) WHERE process_id=$1", [id]));
  }

  get current(): string | null { return this.id; }

  private async run(): Promise<void> {
    let dead = false;
    try { dead = await this.renew(); }
    catch (error) {
      this.warn("renewal failed", error);
      if (this.id && this.now() - this.renewedAt >= this.ttlMs) this.id = null;
      this.retrySoon();
      return;
    }
    if (dead) {
      try { await this.sweep(); } catch (error) { this.warn("sweep failed", error); }
    }
    if (this.id && (this.reconcileDue || ++this.renewals % this.reconcileEvery === 0)) {
      this.reconcileDue = false;
      try { await this.reconcile(); } catch (error) { this.reconcileDue = true; this.warn("reconciliation failed", error); }
    }
  }

  /** Renews the lease in a statement of its own, or replaces a lost one. Returns whether any dead lease awaits a sweep. */
  private async renew(): Promise<boolean> {
    const id = this.id, started = this.now();
    if (!id) return this.replace(started);
    const { rows } = await withSystemTx(this.pool, tx => tx.query<{ renewed: boolean; dead: boolean }>(`WITH
      renewed AS (UPDATE cloud_control_plane_leases SET expires_at=clock_timestamp()+$2*interval '1 millisecond'
        WHERE process_id=$1 AND expires_at>clock_timestamp() RETURNING 1)
      SELECT EXISTS (SELECT 1 FROM renewed) AS renewed,
        EXISTS (SELECT 1 FROM cloud_control_plane_leases WHERE expires_at<clock_timestamp()-$3*interval '1 millisecond') AS dead`,
    [id, this.ttlMs, this.graceMs]));
    if (rows[0]?.renewed) { this.renewedAt = started; return rows[0].dead; }
    return this.replace(started);
  }

  /** A new lease, with every live hold moved to it in the same transaction. */
  private async replace(started: number): Promise<boolean> {
    const id = randomUUID(), keys = [...this.holds];
    await withSystemTx(this.pool, async tx => {
      await tx.query("INSERT INTO cloud_control_plane_leases(process_id,expires_at) VALUES($1,clock_timestamp()+$2*interval '1 millisecond')", [id, this.ttlMs]);
      if (keys.length) for (const holder of this.holders) await tx.query(holder.repoint, [id, keys]);
    });
    this.id = id; this.renewedAt = started; this.renewals = 0;
    return false;
  }

  /** Clears the holds of dead leases in bounded batches, skipping rows another transaction has locked; a dead lease
   * row is deleted once nothing references it. Any process may run it at the same time as another. */
  private async sweep(): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await tx.query(`SET LOCAL lock_timeout='${Math.max(1, Math.floor(this.sweepLockTimeoutMs))}ms'`);
      const dead = (await tx.query<{ process_id: string }>(`SELECT process_id FROM cloud_control_plane_leases
        WHERE expires_at<clock_timestamp()-$1*interval '1 millisecond' ORDER BY expires_at LIMIT 16 FOR UPDATE SKIP LOCKED`,
      [this.graceMs])).rows.map(row => row.process_id);
      if (!dead.length) return;
      for (const holder of this.holders) await this.clear(tx, holder, dead);
      const unreferenced = this.holders.map(holder => `NOT EXISTS (SELECT 1 FROM ${holder.table} t WHERE t.${holder.process}=l.process_id)`);
      await tx.query(`DELETE FROM cloud_control_plane_leases l WHERE l.process_id=ANY($1::uuid[]) AND ${unreferenced.join(" AND ")}`, [dead]);
    });
  }

  private clear(tx: Tx, holder: ProcessLeaseHolder, dead: readonly string[]) {
    return tx.query(`WITH batch AS (SELECT ctid FROM ${holder.table} WHERE ${holder.process}=ANY($1::uuid[]) LIMIT $2 FOR UPDATE SKIP LOCKED)
      UPDATE ${holder.table} t SET ${holder.clear} FROM batch WHERE t.ctid=batch.ctid`, [dead, this.sweepBatch]);
  }

  /** Clears this process's rows that no live hold names: a close that failed, or a hold released before its row was
   * cleared. A key held again while this ran is moved back. */
  private async reconcile(): Promise<void> {
    const id = this.id!, keys = [...this.holds];
    const cleared: string[] = [];
    await withSystemTx(this.pool, async tx => {
      for (const holder of this.holders) {
        const { rows } = await tx.query<{ key: string }>(`UPDATE ${holder.table} t SET ${holder.clear}
          FROM (SELECT ctid,${holder.key} AS key FROM ${holder.table} WHERE ${holder.process}=$1 AND NOT (${holder.key}=ANY($2::uuid[]))
            LIMIT $3 FOR UPDATE SKIP LOCKED) stale WHERE t.ctid=stale.ctid RETURNING stale.key`, [id, keys, this.sweepBatch]);
        cleared.push(...rows.map(row => row.key));
      }
    });
    const raced = cleared.filter(key => this.holds.has(key));
    if (raced.length && this.id === id) await withSystemTx(this.pool, async tx => {
      for (const holder of this.holders) await tx.query(holder.repoint, [id, raced]);
    });
  }

  private retrySoon(): void {
    if (this.retry) return;
    this.retry = setTimeout(() => { this.retry = undefined; void this.tick(); }, this.retryMs);
    this.retry.unref?.();
  }

  private warn(what: string, error: unknown): void {
    this.options.logger?.warn(`[process-lease] ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.renewMs);
    this.timer.unref?.();
  }

  private stopTimer(): void { clearInterval(this.timer); this.timer = undefined; }
}
