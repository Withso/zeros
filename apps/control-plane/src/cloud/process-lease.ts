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

/** SQL: the process lease named by `column` (qualify it: the lease table has its own `process_id`) is live by the database clock. Readers combine it with the holder's own
 * columns; a lease that lapsed counts as dead even before any sweep. */
export const processLeaseLive = (column: string) =>
  `EXISTS (SELECT 1 FROM cloud_control_plane_leases l WHERE l.process_id=${column} AND l.expires_at>clock_timestamp())`;

/** A table whose rows a process holds. `process` names the holding process (indexed where not NULL), `key` the
 * connection within it, `clear` the assignments that end a hold. `repoint` ($1 this process's lease, $2 its confirmed
 * keys) puts those connections' rows under the lease wherever they are not already, and leaves a row alone once its
 * connection was superseded (another stream, a revocation). */
export type ProcessLeaseHolder = { table: string; process: string; key: string; clear: string; repoint: string };
export const DEVICE_PRESENCE_HOLDER: ProcessLeaseHolder = { table: "local_command_devices", process: "presence_process_id",
  key: "presence_stream_id", clear: "presence_process_id=NULL,presence_stream_id=NULL",
  repoint: `UPDATE local_command_devices SET presence_process_id=$1,presence_stream_id=liveness_stream_id
    WHERE liveness_stream_id=ANY($2::uuid[]) AND revoked_at IS NULL
      AND (presence_process_id IS DISTINCT FROM $1 OR presence_stream_id IS DISTINCT FROM liveness_stream_id)` };
/** A relay app client's runtime admission (CLOUD_V2_RELAY_CLIENT_LEASE). Ending a hold keeps the row, which then
 * expires by its own time: the next admission marks unknown activity, exactly as after a missed renewal. Client ids
 * are per connection, so a confirmed key names one row. */
export const RELAY_CLIENT_HOLDER: ProcessLeaseHolder = { table: "cloud_worker_runtime_clients", process: "process_id",
  key: "client_id", clear: "process_id=NULL",
  repoint: "UPDATE cloud_worker_runtime_clients SET process_id=$1 WHERE client_id=ANY($2::uuid[]) AND process_id IS DISTINCT FROM $1" };
/** Every lease sweeps and reconciles every holder, whichever of them its process uses. */
export const PROCESS_LEASE_HOLDERS: readonly ProcessLeaseHolder[] = [DEVICE_PRESENCE_HOLDER, RELAY_CLIENT_HOLDER];

/** A connection's hold: `confirm` once its row is written under the lease, `release` when it ends (or was never held). */
export type ProcessLeaseHold = { confirm(): void; release(): void };
const INERT: ProcessLeaseHold = { confirm() {}, release() {} };

type Options = { ttlMs?: number; renewMs?: number; retryMs?: number; graceMs?: number;
  /** Renewals between reconciliations of this process's rows against its holds. */
  reconcileEvery?: number;
  /** Rows per holder a sweep or reconciliation clears in one transaction; a full batch queues another pass. */
  sweepBatch?: number; sweepLockTimeoutMs?: number;
  /** Per-statement cap on a sweep or reconciliation, so neither delays the next renewal for long. */
  maintenanceTimeoutMs?: number;
  now?: () => number; logger?: Pick<Console, "warn"> };

/**
 * This process's lease: connections it holds in memory stay live without per-connection writes while it renews one
 * row. Only changes are persisted: a hold's start and end by its owner, a dead process's holds by a sweep.
 *
 * Takeover is decided by the row, never by a process's clock: renewal requires `expires_at > now()` and a sweep takes
 * only rows past `expires_at + grace`, so a process paused past its TTL can never renew a row another process swept,
 * and a sweep can never take a renewed row. Renewal runs alone in its own statement on a pool no request shares; a sweep
 * (only when a dead row exists) and a reconciliation run after it in their own capped transactions, and their failures
 * never reach it. A process that finds its lease gone starts a new one and moves its confirmed holds to it in one
 * transaction, then reconciles at once; between the loss and the move they read as unreachable, never the reverse.
 * Reconciliation is two-way: it clears this process's rows that no hold names, and puts every confirmed hold's row
 * back under the current lease, whatever moved it away (an open that committed under the old lease, a lost move).
 */
export class ProcessLease {
  private id: string | null = null;
  /** Local time just before the last renewal that succeeded: the database set expires_at at or after it. */
  private renewedAt = 0;
  /** Keys registered before their row is written: never cleared, never moved, until confirmed or released. */
  private readonly pending = new Set<string>();
  /** Keys whose row was written under the lease: moved to a new lease and repaired by reconciliation. */
  private readonly confirmed = new Set<string>();
  private reconcileDue = false;
  private closed = false;
  private draining = false;
  private renewals = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private ticking: Promise<void> | undefined;
  private readonly ttlMs: number; private readonly renewMs: number; private readonly retryMs: number;
  private readonly graceMs: number; private readonly reconcileEvery: number; private readonly sweepBatch: number;
  private readonly sweepLockTimeoutMs: number; private readonly maintenanceTimeoutMs: number;
  private readonly now: () => number;

  /** `pool` should serve only this lease, so a busy request pool cannot delay a renewal past the TTL. */
  constructor(private readonly pool: pg.Pool, private readonly holders: readonly ProcessLeaseHolder[], private readonly options: Options = {}) {
    this.ttlMs = options.ttlMs ?? PROCESS_LEASE_TTL_MS; this.renewMs = options.renewMs ?? PROCESS_LEASE_RENEW_MS;
    this.retryMs = options.retryMs ?? PROCESS_LEASE_RETRY_MS; this.graceMs = options.graceMs ?? PROCESS_LEASE_SWEEP_GRACE_MS;
    this.reconcileEvery = options.reconcileEvery ?? 4; this.sweepBatch = options.sweepBatch ?? 1_000;
    this.sweepLockTimeoutMs = options.sweepLockTimeoutMs ?? 1_000; this.maintenanceTimeoutMs = options.maintenanceTimeoutMs ?? 2_000;
    this.now = options.now ?? (() => performance.now());
  }

  /** The current lease id, renewed or replaced as needed. Rejects only when no lease can be written. */
  async acquire(): Promise<string> {
    if (this.id && this.now() - this.renewedAt < this.ttlMs - this.renewMs) return this.id;
    await this.tick();
    if (!this.id) throw new Error("process lease unavailable");
    return this.id;
  }

  /** Keeps the lease renewed while `key` is held. Register before writing the row, confirm once it is written. */
  hold(key: string): ProcessLeaseHold {
    if (this.closed) return INERT;
    this.pending.add(key);
    if (!this.timer) { this.schedule(); void this.tick(); }
    return {
      confirm: () => { if (this.pending.delete(key)) this.confirmed.add(key); },
      release: () => { this.pending.delete(key); this.confirmed.delete(key); },
    };
  }

  /** A released key whose row its owner could not clear: the next renewal reconciles. Nothing is dropped. */
  orphan(): void { if (this.closed) return; this.reconcileDue = true; if (!this.timer) this.schedule(); }

  /** One renewal, then any sweep and reconciliation; tests drive it directly. */
  tick(): Promise<void> {
    if (this.closed) return this.ticking ?? Promise.resolve();
    this.ticking ??= this.run().finally(() => {
      this.ticking = undefined;
      if (this.closed) return;
      if (!this.held && !this.reconcileDue && !this.retry && !this.draining) { this.stopTimer(); return; }
      // A tick that outlasted the interval swallowed that interval's renewal: renew now rather than a period late.
      if (this.id && !this.retry && this.now() - this.renewedAt >= this.renewMs) void this.tick();
    });
    return this.ticking;
  }

  /** A deploy drain (CLOUD_V2_DEPLOY_DRAIN): the lease keeps renewing, held or not, until `expire`, and reconciles
   * nothing, so a stream that ended for the drain stays reachable on its row until its Mac reopens on another process. */
  drain(): void {
    if (this.closed || this.draining) return;
    this.draining = true;
    if (this.id) this.schedule();
  }

  /** Stops renewing for good; the row expires on its own. */
  close(): void { this.closed = true; this.stopTimer(); clearTimeout(this.retry); this.retry = undefined; this.pending.clear(); this.confirmed.clear(); }

  /** Shutdown: ends the lease now, so what it held stops counting at once instead of after the TTL. A tick in flight
   * finishes first, so no lease it writes outlives this. */
  async expire(): Promise<void> {
    this.close();
    await this.ticking?.catch(() => {});
    const id = this.id; this.id = null;
    if (id) await withSystemTx(this.pool, tx => tx.query(
      "UPDATE cloud_control_plane_leases SET expires_at=least(expires_at,clock_timestamp()) WHERE process_id=$1", [id]));
  }

  get current(): string | null { return this.id; }

  private get held(): number { return this.pending.size + this.confirmed.size; }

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
    if (this.id && !this.draining && (this.reconcileDue || ++this.renewals % this.reconcileEvery === 0)) {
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

  /** A new lease, with every confirmed hold moved to it in the same transaction; a reconciliation follows at once for
   * whatever the move could not see (a hold confirmed while it ran). */
  private async replace(started: number): Promise<boolean> {
    const id = randomUUID(), keys = [...this.confirmed];
    await withSystemTx(this.pool, async tx => {
      await tx.query("INSERT INTO cloud_control_plane_leases(process_id,expires_at) VALUES($1,clock_timestamp()+$2*interval '1 millisecond')", [id, this.ttlMs]);
      if (keys.length) for (const holder of this.holders) await tx.query(holder.repoint, [id, keys]);
    });
    this.id = id; this.renewedAt = started; this.renewals = 0; this.reconcileDue = true;
    return false;
  }

  private async capped(tx: Tx): Promise<void> {
    await tx.query(`SET LOCAL statement_timeout='${Math.max(1, Math.floor(this.maintenanceTimeoutMs))}ms'`);
    await tx.query(`SET LOCAL lock_timeout='${Math.max(1, Math.floor(this.sweepLockTimeoutMs))}ms'`);
  }

  /** Clears the holds of dead leases in bounded batches, skipping rows another transaction has locked; a dead lease
   * row is deleted once nothing references it. Any process may run it at the same time as another. */
  private async sweep(): Promise<void> {
    await withSystemTx(this.pool, async tx => {
      await this.capped(tx);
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

  /** Two-way: clears this process's rows that no hold names (a close that failed, a hold released before its row was
   * cleared), and puts every confirmed hold's row under the current lease. A key held again while this ran is moved
   * back once it is confirmed. A full batch queues another pass at the next renewal. */
  private async reconcile(): Promise<void> {
    const id = this.id!, live = [...this.pending, ...this.confirmed], confirmed = [...this.confirmed];
    const cleared: string[] = [];
    let full = false;
    await withSystemTx(this.pool, async tx => {
      await this.capped(tx);
      for (const holder of this.holders) {
        const { rows } = await tx.query<{ key: string }>(`UPDATE ${holder.table} t SET ${holder.clear}
          FROM (SELECT ctid,${holder.key} AS key FROM ${holder.table} WHERE ${holder.process}=$1 AND NOT (${holder.key}=ANY($2::uuid[]))
            LIMIT $3 FOR UPDATE SKIP LOCKED) stale WHERE t.ctid=stale.ctid RETURNING stale.key`, [id, live, this.sweepBatch]);
        cleared.push(...rows.map(row => row.key));
        if (rows.length >= this.sweepBatch) full = true;
      }
      if (confirmed.length) for (const holder of this.holders) await tx.query(holder.repoint, [id, confirmed]);
    });
    if (full) this.reconcileDue = true;
    const raced = cleared.filter(key => this.pending.has(key) || this.confirmed.has(key));
    if (!raced.length || this.id !== id || this.closed) return;
    const now = raced.filter(key => this.confirmed.has(key));
    if (now.length < raced.length) this.reconcileDue = true;
    if (now.length) await withSystemTx(this.pool, async tx => {
      for (const holder of this.holders) await tx.query(holder.repoint, [id, now]);
    });
  }

  private retrySoon(): void {
    if (this.retry || this.closed) return;
    this.retry = setTimeout(() => { this.retry = undefined; void this.tick(); }, this.retryMs);
    this.retry.unref?.();
  }

  private warn(what: string, error: unknown): void {
    this.options.logger?.warn(`[process-lease] ${what}: ${error instanceof Error ? error.message : String(error)}`);
  }

  private schedule(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => { void this.tick(); }, this.renewMs);
    this.timer.unref?.();
  }

  private stopTimer(): void { clearInterval(this.timer); this.timer = undefined; }
}
